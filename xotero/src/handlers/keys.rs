use axum::{
    extract::{Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use sha2::{Digest, Sha256};

use super::caller::{caller, holder, presented_access, presented_bearer, refused, sealed};
use crate::domain::{
    Access, AccessToken, AdminAudit, ApiKeyId, CreateKey, KeyAction, TokenKind, UserId,
};
use crate::error::database_failure;
use crate::http::middleware::{buffered_body, row, BodyError};
use crate::store::{Db, KeyRecord};
use crate::{store, AppState};

fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn failure() -> Response {
    tracing::error!("key management operation failed");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

async fn denied(
    db: Db<'_>,
    audit: &AdminAudit,
    action: KeyAction,
    target: Option<ApiKeyId>,
    status: StatusCode,
) -> Response {
    match store::deny_key(db, audit, action, target).await {
        Ok(()) => status.into_response(),
        Err(error) => database_failure(&error, failure),
    }
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct NewKey {
    #[serde(flatten)]
    record: KeyRecord,
    #[cfg_attr(test, ts(type = "ApiKey"))]
    token: String,
}

enum Proof {
    Admin(AccessToken),
    Manager(AccessToken),
    OwnKey([u8; 32]),
}

fn denial_status(denial: store::AdminDenial) -> StatusCode {
    match denial {
        store::AdminDenial::Unauthenticated => StatusCode::UNAUTHORIZED,
        store::AdminDenial::Unauthorized => StatusCode::FORBIDDEN,
    }
}

pub(crate) async fn manage(State(state): State<AppState>, request: Request) -> Response {
    let access = presented_access(request.headers()).is_some();
    sealed(handle(&state, request).await, access)
}

async fn handle(state: &AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Some(route) = row(&parts.extensions) else {
        return failure();
    };
    let path: Vec<_> = parts.uri.path().split('/').collect();
    let (action, admin, raw_user, raw_key, current) = match (parts.method.clone(), path.as_slice())
    {
        (Method::GET, ["", "v1", "me", "keys"]) => (KeyAction::List, false, None, None, false),
        (Method::POST, ["", "v1", "me", "keys"]) => (KeyAction::Create, false, None, None, false),
        (Method::DELETE, ["", "v1", "me", "keys", "current"]) => {
            (KeyAction::Revoke, false, None, None, true)
        }
        (Method::DELETE, ["", "v1", "me", "keys", key]) => {
            (KeyAction::Revoke, false, None, Some(*key), false)
        }
        (Method::GET, ["", "v1", "admin", "users", user, "keys"]) => {
            (KeyAction::List, true, Some(*user), None, false)
        }
        (Method::DELETE, ["", "v1", "admin", "users", user, "keys", key]) => {
            (KeyAction::Revoke, true, Some(*user), Some(*key), false)
        }
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    };
    let db = state.store.on(holder(&parts.headers));
    let mut audit = match store::admin_audit(db).await {
        Ok(audit) => audit,
        Err(error) => return database_failure(&error, failure),
    };
    let mut target = None;
    if let Some(raw) = raw_key {
        target = match ApiKeyId::parse(raw) {
            Some(key) => Some(key),
            None => return denied(db, &audit, action, target, StatusCode::BAD_REQUEST).await,
        };
    }
    if let Some(raw) = raw_user {
        audit.subject = match UserId::parse(raw) {
            Some(user) => Some(user),
            None => return denied(db, &audit, action, target, StatusCode::BAD_REQUEST).await,
        };
    }
    let key = presented_bearer(&parts.headers).filter(|token| !token.starts_with(Access::PREFIX));
    let proof = if current {
        let other = presented_bearer(&parts.headers).map_or(route.unsigned, |_| route.other);
        key.map(|token| Proof::OwnKey(digest(token)))
            .ok_or(refused(other))
    } else if admin {
        caller(&parts.headers, route).map(Proof::Admin)
    } else {
        caller(&parts.headers, route).map(Proof::Manager)
    };
    let proof = match proof {
        Ok(proof) => proof,
        Err(status) => return denied(db, &audit, action, target, status).await,
    };
    let guard = match &proof {
        Proof::Admin(caller) => store::admin_key_guard(db, caller, &mut audit, target).await,
        Proof::Manager(proof) => store::key_guard(db, proof, &mut audit, target, None).await,
        Proof::OwnKey(hash) => store::own_key_guard(db, hash, &mut audit).await,
    };
    let guard = match guard {
        Ok(Ok(guard)) => guard,
        Ok(Err(reason)) => return denied(db, &audit, action, target, denial_status(reason)).await,
        Err(error) => return database_failure(&error, failure),
    };
    match action {
        KeyAction::List => match guard.list().await {
            Ok(Some(keys)) => Json(keys).into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(error) => database_failure(&error, failure),
        },
        KeyAction::Revoke => match guard.revoke().await {
            Ok(true) => StatusCode::NO_CONTENT.into_response(),
            Ok(false) => StatusCode::NOT_FOUND.into_response(),
            Err(error) => database_failure(&error, failure),
        },
        KeyAction::Create => {
            if let Err(error) = guard.admit().await {
                return database_failure(&error, failure);
            }
            let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, route.body)
                .await
            {
                Ok(bytes) => bytes,
                Err(BodyError::Rejected(status)) => {
                    return denied(db, &audit, action, target, status).await
                }
                Err(busy) => return busy.into_response(),
            };
            let input: CreateKey = match serde_json::from_slice::<CreateKey>(&bytes) {
                Ok(input) if input.valid(time::OffsetDateTime::now_utc()) => input,
                _ => return denied(db, &audit, action, target, StatusCode::BAD_REQUEST).await,
            };
            let Proof::Manager(proof) = &proof else {
                return failure();
            };
            let guard = match store::key_guard(db, proof, &mut audit, target, Some(input)).await {
                Ok(Ok(guard)) => guard,
                Ok(Err(reason)) => {
                    return denied(db, &audit, action, target, denial_status(reason)).await
                }
                Err(error) => return database_failure(&error, failure),
            };
            let mut random = [0u8; 32];
            if getrandom::fill(&mut random).is_err() {
                return failure();
            }
            let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
            match guard.issue(&digest(&token)).await {
                Ok(record) => (StatusCode::CREATED, Json(NewKey { record, token })).into_response(),
                Err(error) => database_failure(&error, failure),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_names_each_library_once_with_both_flags() {
        let library = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        let scope = format!(r#"{{"library":"{library}","write":false,"files":true}}"#);
        let valid = format!(r#"{{"name":"Named","libraries":[{scope}]}}"#);
        let parsed: CreateKey = serde_json::from_str(&valid).unwrap();
        assert!(parsed.valid(time::OffsetDateTime::UNIX_EPOCH));
        let twice: CreateKey = serde_json::from_str(&format!(
            r#"{{"name":"Named","libraries":[{scope},{scope}]}}"#
        ))
        .unwrap();
        assert!(!twice.valid(time::OffsetDateTime::UNIX_EPOCH));
        let none: CreateKey = serde_json::from_str(r#"{"name":"Named","libraries":[]}"#).unwrap();
        assert!(none.valid(time::OffsetDateTime::UNIX_EPOCH));
        for body in [
            r#"{"name":"Missing"}"#.to_owned(),
            valid.replace(r#""files":true"#, r#""files":true,"notes":true"#),
            valid.replace(r#","files":true"#, ""),
            valid.replace(r#""write":false"#, r#""write":false,"write":true"#),
            valid.replace(r#""write":false"#, r#""write":null"#),
            valid.replace(library, "1"),
            valid.replace(r#""name":"Named""#, r#""name":"Named","userID":"1""#),
        ] {
            assert!(serde_json::from_str::<CreateKey>(&body).is_err(), "{body}");
        }
    }
}
