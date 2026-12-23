use axum::{
    extract::{rejection::QueryRejection, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::json;

use super::auth::{busy, failure, presented_device, Verifier};
use super::caller::refused;
use crate::domain::{Access, AccessToken, SessionId, TokenKind};
use crate::http::headers::singleton;
use crate::http::middleware::{buffered_body, row};
use crate::http::routes::Route;
use crate::password::Password;
use crate::store::{self, Holder, PasswordChange, Revocation, Verification, Withdrawal};
use crate::AppState;

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum Copy {
    Delete,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct Ending {
    #[cfg_attr(test, ts(optional))]
    copy: Option<Copy>,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ChangeRequest {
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
    Missing(StatusCode),
    Ended,
    Foreign(StatusCode),
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::Missing(status) => {
                (status, [(header::WWW_AUTHENTICATE, "Bearer")]).into_response()
            }
            Self::Ended => invalid_token(),
            Self::Foreign(status) => status.into_response(),
        }
    }
}

fn access_token(headers: &HeaderMap, route: &Route) -> Result<AccessToken, Refusal> {
    let foreign = Refusal::Foreign(refused(route.other));
    if headers.contains_key(header::AUTHORIZATION) {
        let token = singleton(headers, "authorization")
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, token)| token.trim_start_matches(' '))
            .filter(|token| token.starts_with(Access::PREFIX))
            .ok_or(foreign)?;
        return AccessToken::parse(token).ok_or(Refusal::Ended);
    }
    if headers.contains_key(header::COOKIE) {
        return Err(foreign);
    }
    Err(Refusal::Missing(refused(route.unsigned)))
}

fn holder(token: &AccessToken) -> Holder {
    Holder::credential(token.as_str().as_bytes())
}

pub(crate) async fn sessions(
    State(state): State<AppState>,
    Extension(route): Extension<&'static Route>,
    headers: HeaderMap,
) -> Response {
    private(match access_token(&headers, route) {
        Err(refusal) => refusal.into_response(),
        Ok(token) => match store::listed_sessions(state.store.on(holder(&token)), &token).await {
            Ok(Some(sessions)) => Json(sessions).into_response(),
            Ok(None) => invalid_token(),
            Err(error) => failure("list sessions", &error),
        },
    })
}

pub(crate) async fn revoke(
    State(state): State<AppState>,
    Extension(route): Extension<&'static Route>,
    headers: HeaderMap,
    Path(id): Path<String>,
    ending: Result<Query<Ending>, QueryRejection>,
) -> Response {
    let target = SessionId::parse(&id);
    private(match (access_token(&headers, route), ending) {
        (Err(refusal), _) => refusal.into_response(),
        (Ok(_), Err(_)) => message(StatusCode::BAD_REQUEST, "Invalid query"),
        (Ok(token), Ok(Query(ending))) => {
            let delete_copy = matches!(ending.copy, Some(Copy::Delete));
            let db = state.store.on(holder(&token));
            match store::revoke_own_session(db, &token, target, delete_copy).await {
                Ok(Revocation::Revoked) => StatusCode::NO_CONTENT.into_response(),
                Ok(Revocation::Missing) => StatusCode::NOT_FOUND.into_response(),
                Ok(Revocation::Unauthenticated) => invalid_token(),
                Err(error) => failure("revoke session", &error),
            }
        }
    })
}

pub(crate) async fn withdraw_copy_order(
    State(state): State<AppState>,
    Extension(route): Extension<&'static Route>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let target = SessionId::parse(&id);
    private(match access_token(&headers, route) {
        Err(refusal) => refusal.into_response(),
        Ok(token) => {
            let db = state.store.on(holder(&token));
            match store::withdraw_copy_order(db, &token, target).await {
                Ok(Withdrawal::Withdrawn) => StatusCode::NO_CONTENT.into_response(),
                Ok(Withdrawal::Delivered) => message(
                    StatusCode::CONFLICT,
                    "The device already received the order",
                ),
                Ok(Withdrawal::Missing) => StatusCode::NOT_FOUND.into_response(),
                Ok(Withdrawal::Unauthenticated) => invalid_token(),
                Err(error) => failure("withdraw copy order", &error),
            }
        }
    })
}

pub(crate) async fn change_password(State(state): State<AppState>, request: Request) -> Response {
    private(change(&state, request).await)
}

async fn change(state: &AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Some(route) = row(&parts.extensions) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let token = match access_token(&parts.headers, route) {
        Ok(token) => token,
        Err(refusal) => return refusal.into_response(),
    };
    let db = state.store.on(holder(&token));
    match db
        .run(async |conn| store::authenticate_access_token(conn, &token).await)
        .await
    {
        Ok(Some(_)) => {}
        Ok(None) => return invalid_token(),
        Err(error) => return failure("authenticate session", &error),
    }
    let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, route.body).await {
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
    let Some(verifier) = Verifier::acquire().await else {
        return busy();
    };
    let current = input.current_password;
    let presented = presented_device(&parts.headers);
    let outcome = store::change_password(db, &token, presented.as_ref(), |stored| async move {
        if !verifier.matches(current, stored).await {
            return Verification::Mismatched;
        }
        match verifier.hash(replacement).await {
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
