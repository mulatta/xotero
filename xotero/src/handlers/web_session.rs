use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{
        header::{ORIGIN, SET_COOKIE, VARY},
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode,
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::MethodRouter,
    Extension, Json, Router,
};
use sha2::{Digest, Sha256};
use tower_http::cors::CorsLayer;

use crate::error::database_failure;
use crate::{config::Config, domain::RequestContext};
use crate::{store, AppState};

pub(crate) const WEB_API_PREFIX: &str = "/xotero/web/api";
pub(crate) const WEB_CONFIG_PATH: &str = "/xotero/web/config";

const BROWSER: &str = "__Host-xotero-browser";
const SESSION: &str = "__Host-xotero-session";

pub(crate) fn singleton<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok().filter(|v| !v.is_empty())?;
    values.next().is_none().then_some(value)
}

pub(super) fn cookie(headers: &HeaderMap, name: &str) -> Result<Option<String>, ()> {
    let mut found = None;
    for value in headers.get_all("cookie") {
        for entry in value.to_str().map_err(|_| ())?.split(';') {
            if let Some((key, value)) = entry.trim().split_once('=') {
                if key == name {
                    if found.is_some() || !valid_token(value) {
                        return Err(());
                    }
                    found = Some(value.to_owned());
                }
            }
        }
    }
    Ok(found)
}

fn valid_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

pub(crate) fn session_proof(
    headers: &HeaderMap,
    origin: &str,
    mutation: bool,
) -> Result<crate::domain::WebSessionProof, StatusCode> {
    let (Ok(Some(token)), Ok(Some(browser))) = (cookie(headers, SESSION), cookie(headers, BROWSER))
    else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    let csrf = if mutation {
        if singleton(headers, "origin") != Some(origin) {
            return Err(StatusCode::FORBIDDEN);
        }
        Some(digest(
            singleton(headers, "x-xotero-csrf").ok_or(StatusCode::FORBIDDEN)?,
        ))
    } else {
        None
    };
    Ok(crate::domain::WebSessionProof {
        token: digest(&token),
        browser: digest(&browser),
        csrf,
        origin: origin.to_owned(),
    })
}

async fn random_token() -> std::io::Result<String> {
    use tokio::io::AsyncReadExt;
    let mut bytes = [0u8; 32];
    tokio::fs::File::open("/dev/urandom")
        .await?
        .read_exact(&mut bytes)
        .await?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn set_cookie(
    response: &mut Response,
    separate_origin: bool,
    name: &str,
    token: &str,
    lifetime: u32,
) {
    let same_site = if separate_origin { "None" } else { "Lax" };
    let value = format!(
        "{name}={token}; Secure; HttpOnly; SameSite={same_site}; Path=/; Max-Age={lifetime}"
    );
    // Names and attributes are constants; tokens are locally generated hex.
    if let Ok(value) = HeaderValue::from_str(&value) {
        response.headers_mut().append(SET_COOKIE, value);
    }
}

pub(crate) fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

pub(crate) async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

pub(crate) fn failure() -> Response {
    // SQLx errors may contain failing rows or identity claims. Never log them.
    tracing::error!("Web session operation failed");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

pub(crate) fn browser_routes(
    routes: Router<AppState>,
    state: &AppState,
    methods: &[Method],
    login: bool,
) -> Router<AppState> {
    if !state.config.separate_web_origin() {
        return routes;
    }
    let origin = HeaderValue::from_str(&state.config.web_origin).expect("validated UI origin");
    let mut headers = vec![
        "content-type",
        "x-xotero-csrf",
        "zotero-api-version",
        "zotero-schema-version",
        "if-modified-since-version",
        "if-unmodified-since-version",
        "if-none-match",
        "if-match",
    ];
    if login {
        headers.push("authorization");
    }
    let cors = CorsLayer::new()
        .allow_origin([origin.clone()])
        .allow_methods(methods.to_vec())
        .allow_headers(
            headers
                .into_iter()
                .map(HeaderName::from_static)
                .collect::<Vec<_>>(),
        )
        .expose_headers(
            [
                "link",
                "total-results",
                "last-modified-version",
                "etag",
                "zotero-schema-version",
            ]
            .map(HeaderName::from_static),
        )
        .allow_credentials(true)
        .max_age(std::time::Duration::from_secs(600));
    routes
        .layer(cors)
        .layer(middleware::from_fn_with_state(origin, require_ui_origin))
}

async fn require_ui_origin(
    State(origin): State<HeaderValue>,
    req: Request,
    next: Next,
) -> Response {
    let mut origins = req.headers().get_all("origin").iter();
    if origins.next() != Some(&origin) || origins.next().is_some() {
        return private((StatusCode::FORBIDDEN, [(VARY, "Origin")]).into_response());
    }
    next.run(req).await
}

pub(crate) fn group_management_cors(
    route: MethodRouter<AppState>,
    state: &AppState,
    cors: CorsLayer,
) -> MethodRouter<AppState> {
    if !state.config.separate_web_origin() {
        return route;
    }
    let origin = HeaderValue::from_str(&state.config.web_origin).expect("validated UI origin");
    route
        .options(|| async { StatusCode::METHOD_NOT_ALLOWED })
        .route_layer(cors.allow_origin([origin]).allow_credentials(true))
        .route_layer(middleware::from_fn_with_state(
            state.config.clone(),
            require_group_management_origin,
        ))
}

async fn require_group_management_origin(
    State(config): State<Arc<Config>>,
    req: Request,
    next: Next,
) -> Response {
    let origin = singleton(req.headers(), ORIGIN.as_str());
    let allowed = match origin {
        Some(origin) => origin == config.api_origin || origin == config.web_origin,
        None => !req.headers().contains_key(ORIGIN),
    };
    if !allowed {
        return private((StatusCode::FORBIDDEN, [(VARY, "Origin")]).into_response());
    }
    if req.method() == Method::OPTIONS && origin != Some(config.web_origin.as_str()) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    next.run(req).await
}

fn same_origin(state: &AppState, headers: &HeaderMap) -> bool {
    singleton(headers, "origin") == Some(state.config.web_origin.as_str())
}

async fn forbidden(state: &AppState, action: store::WebSessionAction) -> Response {
    match store::deny_web_session(&state.pool, action).await {
        Ok(()) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => database_failure(&error, failure),
    }
}

pub(crate) async fn config(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
) -> Json<serde_json::Value> {
    let (scheme, authority) = state
        .config
        .api_origin
        .split_once("://")
        .expect("configured web origin includes a scheme");
    let streaming_url = match (state.config.streaming, scheme) {
        (true, "https") => format!("wss://{authority}{}", crate::stream::PATH),
        (true, "http") => format!("ws://{authority}{}", crate::stream::PATH),
        _ => String::new(),
    };
    Json(serde_json::json!({
        "userID": context.principal.user_id.get(),
        "streamingApiUrl": streaming_url,
        "apiKey": "",
        "apiConfig": {
            "apiAuthorityPart": authority,
            "apiScheme": scheme,
            "apiPath": format!("{}/", WEB_API_PREFIX.trim_start_matches('/')),
            "credentials": if state.config.separate_web_origin() { "include" } else { "same-origin" }
        },
    }))
}

pub(crate) async fn challenge(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let browser = match cookie(&headers, BROWSER) {
        Ok(Some(browser)) => browser,
        Ok(None) => match random_token().await {
            Ok(token) => token,
            Err(_) => return failure(),
        },
        Err(()) => return forbidden(&state, store::WebSessionAction::Login).await,
    };
    let csrf = match random_token().await {
        Ok(token) => token,
        Err(_) => return failure(),
    };
    if let Err(error) = store::create_web_challenge(
        &state.pool,
        &digest(&browser),
        &digest(&csrf),
        &state.config.web_origin,
    )
    .await
    {
        return database_failure(&error, failure);
    }
    let mut response = Json(serde_json::json!({"csrfToken":csrf})).into_response();
    set_cookie(
        &mut response,
        state.config.separate_web_origin(),
        BROWSER,
        &browser,
        28800,
    );
    private(response)
}

pub(crate) async fn login(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !same_origin(&state, &headers) {
        return forbidden(&state, store::WebSessionAction::Login).await;
    }
    let claims = singleton(&headers, "x-xotero-oidc-issuer")
        .zip(singleton(&headers, "x-xotero-oidc-subject"));
    let (Some((issuer, subject)), Some(challenge), Ok(Some(browser)), Ok(previous)) = (
        claims,
        singleton(&headers, "x-xotero-csrf").filter(|v| valid_token(v)),
        cookie(&headers, BROWSER),
        cookie(&headers, SESSION),
    ) else {
        return forbidden(&state, store::WebSessionAction::Login).await;
    };
    let (Ok(token), Ok(csrf), Ok(credential)) = (
        random_token().await,
        random_token().await,
        random_token().await,
    ) else {
        return failure();
    };
    let previous = previous.as_deref().map(digest);
    let result = store::complete_web_login(
        &state.pool,
        store::WebLogin {
            browser: &digest(&browser),
            challenge: &digest(challenge),
            previous: previous.as_ref(),
            issuer,
            subject,
            origin: &state.config.web_origin,
            token: &digest(&token),
            csrf: &digest(&csrf),
            credential: &digest(&credential),
        },
    )
    .await;
    match result {
        Ok(Some(user)) => {
            let mut response =
                Json(serde_json::json!({"csrfToken":csrf,"userID":user})).into_response();
            set_cookie(
                &mut response,
                state.config.separate_web_origin(),
                SESSION,
                &token,
                28800,
            );
            set_cookie(
                &mut response,
                state.config.separate_web_origin(),
                BROWSER,
                &browser,
                28800,
            );
            private(response)
        }
        Ok(None) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => database_failure(&error, failure),
    }
}

pub(crate) async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !same_origin(&state, &headers) {
        return forbidden(&state, store::WebSessionAction::Logout).await;
    }
    let (Ok(Some(browser)), Ok(Some(token)), Some(csrf)) = (
        cookie(&headers, BROWSER),
        cookie(&headers, SESSION),
        singleton(&headers, "x-xotero-csrf").filter(|v| valid_token(v)),
    ) else {
        return forbidden(&state, store::WebSessionAction::Logout).await;
    };
    match store::logout_web_session(
        &state.pool,
        &digest(&browser),
        &digest(&token),
        &digest(csrf),
        &state.config.web_origin,
    )
    .await
    {
        Ok(true) => {
            let mut response = StatusCode::NO_CONTENT.into_response();
            set_cookie(
                &mut response,
                state.config.separate_web_origin(),
                SESSION,
                "",
                0,
            );
            private(response)
        }
        Ok(false) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => database_failure(&error, failure),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_and_challenge_cookies_follow_the_ui_origin_policy() {
        for (split, same_site) in [(true, "None"), (false, "Lax")] {
            for (name, value, age) in [
                (SESSION, "fixture", 28800),
                (BROWSER, "fixture", 28800),
                (SESSION, "", 0),
            ] {
                let mut response = StatusCode::OK.into_response();
                set_cookie(&mut response, split, name, value, age);
                assert_eq!(response.headers()[SET_COOKIE].to_str().unwrap(),
                    format!("{name}={value}; Secure; HttpOnly; SameSite={same_site}; Path=/; Max-Age={age}"));
            }
        }
    }
}
