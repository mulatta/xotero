use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{rejection::JsonRejection, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::device_name::DeviceName;
use crate::domain::{
    AccessToken, AuthorizationCode, CodeVerifier, DeviceToken, InvitationToken, RefreshToken,
};
use crate::error::{database_failure, Problem};
use crate::http::headers::singleton;
use crate::http::routes::{self, Id};
use crate::store::{self, Holder, Pair, Renewal};
use crate::{password, AppState};

pub(crate) const ACCEPT_PATH: &str = routes::path(Id::AcceptPage);
const DEVICE_COOKIE: &str = "xotero_device";
const DEVICE_COOKIE_PATH: &str = "/v1";

static VERIFIERS: LazyLock<Semaphore> = LazyLock::new(|| {
    Semaphore::new(std::thread::available_parallelism().map_or(1, std::num::NonZero::get))
});
pub(crate) const VERIFIER_WAIT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginRequest {
    username: String,
    password: String,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    remember: bool,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct RefreshRequest {
    #[cfg_attr(test, ts(type = "RefreshToken"))]
    refresh_token: String,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tokens<'a> {
    #[cfg_attr(test, ts(type = "AccessToken"))]
    access_token: &'a str,
    access_token_expires_in: i64,
    #[cfg_attr(test, ts(type = "RefreshToken"))]
    refresh_token: &'a str,
    refresh_token_expires_in: i64,
    remember: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AcceptRequest {
    token: String,
    password: String,
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn malformed() -> Response {
    error(StatusCode::BAD_REQUEST, "Invalid request body")
}

fn login_refused() -> Response {
    error(StatusCode::UNAUTHORIZED, "Invalid username or password")
}

fn refresh_refused() -> Response {
    error(StatusCode::UNAUTHORIZED, "Invalid refresh token")
}

fn invitation_refused() -> Response {
    error(StatusCode::UNAUTHORIZED, "Invalid or expired invitation")
}

pub(crate) async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) fn failure(context: &'static str, error: &sqlx::Error) -> Response {
    database_failure(error, || {
        tracing::error!(context, "session store failed");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

pub(crate) fn form_fields(body: &[u8]) -> Option<HashMap<String, String>> {
    let pairs: Vec<(String, String)> = serde_urlencoded::from_bytes(body).ok()?;
    let mut fields = HashMap::with_capacity(pairs.len());
    for (name, value) in pairs {
        if fields.insert(name, value).is_some() {
            return None;
        }
    }
    Some(fields)
}

fn new_pair() -> std::io::Result<Pair> {
    Ok(Pair {
        access: AccessToken::issue()?,
        refresh: RefreshToken::issue()?,
    })
}

fn issued(pair: &Pair, lifetimes: &store::Lifetimes) -> Response {
    Json(Tokens {
        access_token: pair.access.as_str(),
        access_token_expires_in: lifetimes.access,
        refresh_token: pair.refresh.as_str(),
        refresh_token_expires_in: lifetimes.refresh,
        remember: lifetimes.remember,
    })
    .into_response()
}

fn device_name(headers: &HeaderMap) -> Option<DeviceName> {
    DeviceName::of(singleton(headers, "user-agent")?)
}

pub(crate) fn presented_device(headers: &HeaderMap) -> Option<DeviceToken> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter(|(name, _)| *name == DEVICE_COOKIE)
        .find_map(|(_, value)| DeviceToken::parse(value))
}

pub(crate) fn trusted(mut response: Response, device: &DeviceToken) -> Response {
    let cookie = format!(
        "{DEVICE_COOKIE}={}; Path={DEVICE_COOKIE_PATH}; Max-Age={}; HttpOnly; Secure; \
         SameSite=Strict",
        device.as_str(),
        store::DEVICE_SECONDS,
    );
    let Ok(cookie) = HeaderValue::from_str(&cookie) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    response
}

pub(crate) struct Verifier {
    _permit: SemaphorePermit<'static>,
}

impl Verifier {
    pub(crate) async fn acquire() -> Option<Self> {
        let permit = tokio::time::timeout(VERIFIER_WAIT, VERIFIERS.acquire()).await;
        Some(Self {
            _permit: permit.ok()?.ok()?,
        })
    }

    pub(crate) async fn matches(&self, candidate: String, stored: Option<String>) -> bool {
        tokio::task::spawn_blocking(move || password::matches(&candidate, stored.as_deref()))
            .await
            .unwrap_or(false)
    }

    pub(crate) async fn hash(self, password: password::Password) -> Option<password::PasswordHash> {
        tokio::task::spawn_blocking(move || password::hash(&password).ok())
            .await
            .ok()
            .flatten()
    }
}

pub(crate) fn busy() -> Response {
    let retry_after = [(header::RETRY_AFTER, VERIFIER_WAIT.as_secs().to_string())];
    (StatusCode::SERVICE_UNAVAILABLE, retry_after).into_response()
}

pub(crate) async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Result<Json<LoginRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = request else {
        return malformed();
    };
    let (Ok(pair), Ok(fresh)) = (new_pair(), DeviceToken::issue()) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let presented = presented_device(&headers);
    let Some(verifier) = Verifier::acquire().await else {
        return busy();
    };
    let candidate = request.password;
    match store::password_login(
        state.store.on(Holder::Anonymous),
        &request.username,
        request.remember,
        device_name(&headers).as_ref(),
        &pair,
        store::Device {
            presented: presented.as_ref(),
            fresh: &fresh,
        },
        |stored| async move { verifier.matches(candidate, stored).await },
    )
    .await
    {
        Ok(Some((lifetimes, device))) => trusted(issued(&pair, &lifetimes), device),
        Ok(None) => login_refused(),
        Err(error) => failure("password login", &error),
    }
}

pub(crate) async fn refresh(
    State(state): State<AppState>,
    request: Result<Json<RefreshRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = request else {
        return malformed();
    };
    let Some(presented) = RefreshToken::parse(&request.refresh_token) else {
        return refresh_refused();
    };
    let Ok(pair) = new_pair() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match store::refresh_session(state.store.on(Holder::Anonymous), &presented, &pair).await {
        Ok(Renewal::Renewed(lifetimes)) => issued(&pair, &lifetimes),
        Ok(Renewal::Racing) => error(StatusCode::CONFLICT, "Refresh token already used"),
        Ok(Renewal::Refused) => refresh_refused(),
        Ok(Renewal::DeleteCopy) => {
            let mut body = json!(Problem::DeleteCopy);
            body["error"] = json!("Invalid refresh token");
            (StatusCode::UNAUTHORIZED, Json(body)).into_response()
        }
        Err(error) => failure("refresh session", &error),
    }
}

pub(crate) async fn logout(
    State(state): State<AppState>,
    request: Result<Json<RefreshRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = request else {
        return malformed();
    };
    let Some(presented) = RefreshToken::parse(&request.refresh_token) else {
        return StatusCode::NO_CONTENT.into_response();
    };
    match store::logout_session(state.store.on(Holder::Anonymous), &presented).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => failure("log out session", &error),
    }
}

pub(crate) async fn accept(
    State(state): State<AppState>,
    request: Result<Json<AcceptRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = request else {
        return malformed();
    };
    let password = match password::Password::parse(request.password) {
        Ok(password) => password,
        Err(reason) => return error(StatusCode::BAD_REQUEST, &reason.to_string()),
    };
    let Some(token) = InvitationToken::parse(&request.token) else {
        return invitation_refused();
    };
    match store::invitation_open(state.store.on(Holder::Anonymous), &token).await {
        Ok(true) => {}
        Ok(false) => return invitation_refused(),
        Err(error) => return failure("check invitation", &error),
    }
    let Some(verifier) = Verifier::acquire().await else {
        return busy();
    };
    let Some(hash) = verifier.hash(password).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match store::accept_invitation(state.store.on(Holder::Anonymous), &token, hash).await {
        Ok(Some(_)) => StatusCode::NO_CONTENT.into_response(),
        Ok(None) => invitation_refused(),
        Err(error) => failure("accept invitation", &error),
    }
}

fn grant_error(code: &str) -> Response {
    error(StatusCode::BAD_REQUEST, code)
}

pub(crate) const GRANT: [&str; 4] = ["grant_type", "code", "code_verifier", "redirect_uri"];

pub(crate) async fn token(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(fields) = form_fields(&body) else {
        return grant_error("invalid_request");
    };
    let [grant_type, code, verifier, redirect_uri] = GRANT.map(|name| fields.get(name));
    match grant_type.map(String::as_str) {
        Some("authorization_code") => {}
        Some(_) => return grant_error("unsupported_grant_type"),
        None => return grant_error("invalid_request"),
    }
    let (Some(code), Some(verifier), Some(redirect_uri)) = (code, verifier, redirect_uri) else {
        return grant_error("invalid_request");
    };
    let (Some(code), Some(verifier)) = (
        AuthorizationCode::parse(code),
        CodeVerifier::parse(verifier),
    ) else {
        return grant_error("invalid_grant");
    };
    let Ok(pair) = new_pair() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let grant = store::CodeGrant {
        code: &code,
        redirect_uri,
        challenge: &verifier.challenge(),
    };
    let device = device_name(&headers);
    let db = state.store.on(Holder::Anonymous);
    match store::exchange_code(db, grant, device.as_ref(), &pair).await {
        Ok(Some(lifetimes)) => issued(&pair, &lifetimes),
        Ok(None) => grant_error("invalid_grant"),
        Err(error) => failure("exchange code", &error),
    }
}
