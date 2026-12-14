use std::sync::LazyLock;

use axum::{
    extract::{rejection::JsonRejection, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;

use crate::domain::{AccessToken, InvitationToken, RefreshToken};
use crate::error::database_failure;
use crate::store::{self, Pair, Renewal};
use crate::{password, AppState};

pub(crate) const LOGIN_PATH: &str = "/xotero/auth/login";
pub(crate) const REFRESH_PATH: &str = "/xotero/auth/refresh";
pub(crate) const LOGOUT_PATH: &str = "/xotero/auth/logout";
pub(crate) const ACCEPT_PATH: &str = "/xotero/auth/accept";

static VERIFIERS: LazyLock<Semaphore> = LazyLock::new(|| {
    Semaphore::new(std::thread::available_parallelism().map_or(1, std::num::NonZero::get))
});

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginRequest {
    username: String,
    password: String,
    #[serde(default)]
    remember: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct RefreshRequest {
    refresh_token: String,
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

fn failure(context: &'static str, error: &sqlx::Error) -> Response {
    database_failure(error, || {
        tracing::error!(context, "session store failed");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

fn new_pair() -> std::io::Result<Pair> {
    Ok(Pair {
        access: AccessToken::issue()?,
        refresh: RefreshToken::issue()?,
    })
}

fn issued(pair: &Pair, lifetimes: &store::Lifetimes) -> Response {
    Json(json!({
        "accessToken": pair.access.as_str(),
        "accessTokenExpiresIn": lifetimes.access,
        "refreshToken": pair.refresh.as_str(),
        "refreshTokenExpiresIn": lifetimes.refresh,
    }))
    .into_response()
}

async fn verify(candidate: String, stored: Option<String>) -> bool {
    let Ok(_permit) = VERIFIERS.acquire().await else {
        return false;
    };
    tokio::task::spawn_blocking(move || password::matches(&candidate, stored.as_deref()))
        .await
        .unwrap_or(false)
}

async fn hash(password: password::Password) -> Option<password::PasswordHash> {
    let _permit = VERIFIERS.acquire().await.ok()?;
    tokio::task::spawn_blocking(move || password::hash(&password).ok())
        .await
        .ok()
        .flatten()
}

pub(crate) async fn login(
    State(state): State<AppState>,
    request: Result<Json<LoginRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = request else {
        return malformed();
    };
    let Ok(pair) = new_pair() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let candidate = request.password;
    match store::password_login(
        &state.pool,
        &request.username,
        request.remember,
        &pair,
        |stored| verify(candidate, stored),
    )
    .await
    {
        Ok(Some(lifetimes)) => issued(&pair, &lifetimes),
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
    match store::refresh_session(&state.pool, &presented, &pair).await {
        Ok(Renewal::Renewed(lifetimes)) => issued(&pair, &lifetimes),
        Ok(Renewal::Racing) => error(StatusCode::CONFLICT, "Refresh token already used"),
        Ok(Renewal::Refused) => refresh_refused(),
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
    match store::logout_session(&state.pool, &presented).await {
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
    match store::invitation_open(&state.pool, &token).await {
        Ok(true) => {}
        Ok(false) => return invitation_refused(),
        Err(error) => return failure("check invitation", &error),
    }
    let Some(hash) = hash(password).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match store::accept_invitation(&state.pool, &token, hash).await {
        Ok(Some(_)) => StatusCode::NO_CONTENT.into_response(),
        Ok(None) => invitation_refused(),
        Err(error) => failure("accept invitation", &error),
    }
}
