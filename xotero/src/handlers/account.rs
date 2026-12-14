use axum::{
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;

use super::auth::{failure, verify};
use crate::domain::{Access, AccessToken, SessionId, TokenKind};
use crate::http::headers::singleton;
use crate::http::middleware::buffered_body;
use crate::password::{self, Password};
use crate::store::{self, PasswordChange, Revocation, Verification};
use crate::AppState;

pub(crate) const SESSIONS_PATH: &str = "/xotero/me/sessions";
pub(crate) const SESSION_PATH: &str = "/xotero/me/sessions/{id}";
pub(crate) const PASSWORD_PATH: &str = "/xotero/me/password";
const BODY_LIMIT: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChangeRequest {
    current_password: String,
    new_password: String,
}

fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn message(status: StatusCode, text: &str) -> Response {
    (status, Json(json!({ "error": text }))).into_response()
}

fn invalid_token() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, r#"Bearer error="invalid_token""#)],
    )
        .into_response()
}

enum Refusal {
    Missing,
    Ended,
    Foreign,
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::Missing => (
                StatusCode::UNAUTHORIZED,
                [(header::WWW_AUTHENTICATE, "Bearer")],
            )
                .into_response(),
            Self::Ended => invalid_token(),
            Self::Foreign => StatusCode::FORBIDDEN.into_response(),
        }
    }
}

fn access_token(headers: &HeaderMap) -> Result<AccessToken, Refusal> {
    if headers.contains_key("zotero-api-key") {
        return Err(Refusal::Foreign);
    }
    if headers.contains_key(header::AUTHORIZATION) {
        let token = singleton(headers, "authorization")
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, token)| token.trim_start_matches(' '))
            .filter(|token| token.starts_with(Access::PREFIX))
            .ok_or(Refusal::Foreign)?;
        return AccessToken::parse(token).ok_or(Refusal::Ended);
    }
    if headers.contains_key(header::COOKIE) {
        return Err(Refusal::Foreign);
    }
    Err(Refusal::Missing)
}

pub(crate) async fn sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    private(match access_token(&headers) {
        Err(refusal) => refusal.into_response(),
        Ok(token) => match store::live_sessions(&state.pool, &token).await {
            Ok(Some(sessions)) => Json(sessions).into_response(),
            Ok(None) => invalid_token(),
            Err(error) => failure("list sessions", &error),
        },
    })
}

pub(crate) async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let target = id.parse().ok().and_then(SessionId::new);
    private(match access_token(&headers) {
        Err(refusal) => refusal.into_response(),
        Ok(token) => match store::revoke_own_session(&state.pool, &token, target).await {
            Ok(Revocation::Revoked) => StatusCode::NO_CONTENT.into_response(),
            Ok(Revocation::Missing) => StatusCode::NOT_FOUND.into_response(),
            Ok(Revocation::Unauthenticated) => invalid_token(),
            Err(error) => failure("revoke session", &error),
        },
    })
}

pub(crate) async fn change_password(State(state): State<AppState>, request: Request) -> Response {
    private(change(&state, request).await)
}

async fn hash(password: Password) -> Option<password::PasswordHash> {
    tokio::task::spawn_blocking(move || password::hash(&password).ok())
        .await
        .ok()
        .flatten()
}

async fn change(state: &AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let token = match access_token(&parts.headers) {
        Ok(token) => token,
        Err(refusal) => return refusal.into_response(),
    };
    match store::authenticate_access_token(&state.pool, &token).await {
        Ok(Some(_)) => {}
        Ok(None) => return invalid_token(),
        Err(error) => return failure("authenticate session", &error),
    }
    let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, BODY_LIMIT).await {
        Ok(bytes) => bytes,
        Err(refusal) => return refusal.into_response(),
    };
    let Ok(input) = serde_json::from_slice::<ChangeRequest>(&bytes) else {
        return message(StatusCode::BAD_REQUEST, "Invalid request body");
    };
    let replacement = match Password::parse(input.new_password) {
        Ok(password) => password,
        Err(reason) => return message(StatusCode::BAD_REQUEST, &reason.to_string()),
    };
    let current = input.current_password;
    let outcome = store::change_password(&state.pool, &token, |stored| async move {
        if !verify(current, stored).await {
            return Verification::Mismatched;
        }
        match hash(replacement).await {
            Some(hash) => Verification::Matched(hash),
            None => Verification::Failed,
        }
    })
    .await;
    match outcome {
        Ok(PasswordChange::Changed) => StatusCode::NO_CONTENT.into_response(),
        Ok(PasswordChange::Refused) => message(StatusCode::FORBIDDEN, "Invalid current password"),
        Ok(PasswordChange::Unauthenticated) => invalid_token(),
        Err(error) => failure("change password", &error),
    }
}
