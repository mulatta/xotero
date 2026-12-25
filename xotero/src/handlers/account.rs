use axum::{
    extract::{
        rejection::{PathRejection, QueryRejection},
        Path, Query, Request, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::auth::{busy, presented_device, Verifier};
use super::caller::{listed, private, session, Refused};
use crate::domain::{AccessToken, SessionId};
use crate::error::{internal_error, server_error};
use crate::http::middleware::{buffered_body, row};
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

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct PasswordRecord {
    #[cfg_attr(test, ts(type = "Timestamp"))]
    changed_at: String,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ChangeRequest {
    current_password: String,
    new_password: String,
}

fn message(status: StatusCode, text: &str) -> Response {
    (status, Json(json!({ "error": text }))).into_response()
}

fn holder(token: &AccessToken) -> Holder {
    Holder::credential(token.as_str().as_bytes())
}

fn named(id: Result<Path<String>, PathRejection>) -> Option<SessionId> {
    id.ok().and_then(|Path(id)| SessionId::parse(&id))
}

pub(crate) async fn sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    private(match session(&state, &headers).await {
        Err(error) => server_error("authenticate session", &error),
        Ok(Err(refused)) => refused.into_response(),
        Ok(Ok(token)) => match store::listed_sessions(state.store.on(holder(&token)), &token).await
        {
            Ok(Some(sessions)) => listed(sessions),
            Ok(None) => Refused::Dead.into_response(),
            Err(error) => server_error("list sessions", &error),
        },
    })
}

pub(crate) async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<String>, PathRejection>,
    ending: Result<Query<Ending>, QueryRejection>,
) -> Response {
    let target = named(id);
    private(match (session(&state, &headers).await, ending) {
        (Err(error), _) => server_error("authenticate session", &error),
        (Ok(Err(refused)), _) => refused.into_response(),
        (Ok(Ok(_)), Err(_)) => message(StatusCode::BAD_REQUEST, "Invalid query"),
        (Ok(Ok(token)), Ok(Query(ending))) => {
            let delete_copy = matches!(ending.copy, Some(Copy::Delete));
            let db = state.store.on(holder(&token));
            match store::revoke_own_session(db, &token, target, delete_copy).await {
                Ok(Revocation::Revoked) => StatusCode::NO_CONTENT.into_response(),
                Ok(Revocation::Missing) => StatusCode::NOT_FOUND.into_response(),
                Ok(Revocation::Unauthenticated) => Refused::Dead.into_response(),
                Err(error) => server_error("revoke session", &error),
            }
        }
    })
}

pub(crate) async fn withdraw_copy_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<String>, PathRejection>,
) -> Response {
    let target = named(id);
    private(match session(&state, &headers).await {
        Err(error) => server_error("authenticate session", &error),
        Ok(Err(refused)) => refused.into_response(),
        Ok(Ok(token)) => {
            let db = state.store.on(holder(&token));
            match store::withdraw_copy_order(db, &token, target).await {
                Ok(Withdrawal::Withdrawn) => StatusCode::NO_CONTENT.into_response(),
                Ok(Withdrawal::Delivered) => message(
                    StatusCode::CONFLICT,
                    "The device already received the order",
                ),
                Ok(Withdrawal::Missing) => StatusCode::NOT_FOUND.into_response(),
                Ok(Withdrawal::Unauthenticated) => Refused::Dead.into_response(),
                Err(error) => server_error("withdraw copy order", &error),
            }
        }
    })
}

pub(crate) async fn password(State(state): State<AppState>, headers: HeaderMap) -> Response {
    private(match session(&state, &headers).await {
        Err(error) => server_error("authenticate session", &error),
        Ok(Err(refused)) => refused.into_response(),
        Ok(Ok(token)) => {
            let db = state.store.on(holder(&token));
            match store::password_changed_at(db, &token).await {
                Ok(Some(changed_at)) => Json(PasswordRecord { changed_at }).into_response(),
                Ok(None) => Refused::Dead.into_response(),
                Err(error) => server_error("read password time", &error),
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
        return internal_error("a route without its row");
    };
    let token = match session(state, &parts.headers).await {
        Ok(Ok(token)) => token,
        Ok(Err(refused)) => return refused.into_response(),
        Err(error) => return server_error("authenticate session", &error),
    };
    let db = state.store.on(holder(&token));
    let bytes = match buffered_body(body, &parts.headers, route.body).await {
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
        Ok(PasswordChange::Unauthenticated) => Refused::Dead.into_response(),
        Err(error) => server_error("change password", &error),
    }
}
