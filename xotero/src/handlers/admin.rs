use axum::{
    extract::{Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};

use super::caller::{self, holder, listed, private, Refused};
use crate::domain::{
    AdminAction, AdminAudit, ExternalIdentity, SetInstanceAdmin, UpdateUser, UserId,
};
use crate::error::{internal_error, server_error};
use crate::http::middleware::{buffered_body, row};
use crate::store::Db;
use crate::{store, AppState};

async fn deny(
    db: Db<'_>,
    event: (AdminAction, &AdminAudit),
    answer: impl IntoResponse,
) -> Response {
    match store::deny_admin(db, event.0, event.1).await {
        Ok(()) => answer.into_response(),
        Err(error) => server_error("administer users", &error),
    }
}

fn decode<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, StatusCode> {
    serde_json::from_slice(body).map_err(|_| StatusCode::BAD_REQUEST)
}

fn parse(action: AdminAction, body: &[u8]) -> Result<store::AdminMutation, StatusCode> {
    match action {
        AdminAction::Update => {
            let input: UpdateUser = decode(body)?;
            if input.display_name.is_none() && input.disabled.is_none() {
                return Err(StatusCode::BAD_REQUEST);
            }
            Ok(store::AdminMutation::Update(input))
        }
        AdminAction::Role => decode::<SetInstanceAdmin>(body).map(store::AdminMutation::Role),
        AdminAction::Link => decode::<ExternalIdentity>(body).map(store::AdminMutation::Link),
        AdminAction::Unlink => decode::<ExternalIdentity>(body).map(store::AdminMutation::Unlink),
        AdminAction::List => Err(StatusCode::BAD_REQUEST),
    }
}

pub(crate) async fn users(State(state): State<AppState>, request: Request) -> Response {
    private(handle(&state, request).await)
}

async fn handle(state: &AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Some(route) = row(&parts.extensions) else {
        return internal_error("a route without its row");
    };
    let path: Vec<_> = parts.uri.path().split('/').collect();
    let (action, raw_target) = match (parts.method.clone(), path.as_slice()) {
        (Method::GET, ["", "v1", "admin", "users"]) => (AdminAction::List, None),
        (Method::PATCH, ["", "v1", "admin", "users", id]) => (AdminAction::Update, Some(*id)),
        (Method::PUT, ["", "v1", "admin", "users", id, "instance-admin"]) => {
            (AdminAction::Role, Some(*id))
        }
        (Method::POST, ["", "v1", "admin", "users", id, "identities"]) => {
            (AdminAction::Link, Some(*id))
        }
        (Method::DELETE, ["", "v1", "admin", "users", id, "identities"]) => {
            (AdminAction::Unlink, Some(*id))
        }
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    };
    let db = state.store.on(holder(&parts.headers));
    let mut audit = match store::admin_audit(db).await {
        Ok(audit) => audit,
        Err(error) => return server_error("administer users", &error),
    };
    audit.subject = raw_target.and_then(UserId::parse);
    let caller = match caller::session(state, &parts.headers).await {
        Ok(Ok(caller)) => caller,
        Ok(Err(refused)) => return deny(db, (action, &audit), refused).await,
        Err(error) => return server_error("administer users", &error),
    };
    if raw_target.is_some() != audit.subject.is_some() {
        return deny(db, (action, &audit), StatusCode::BAD_REQUEST).await;
    }
    let guard = match store::admin_guard(db, &caller, &mut audit).await {
        Ok(Ok(guard)) => guard,
        Ok(Err(denial)) => return deny(db, (action, &audit), Refused::from(denial)).await,
        Err(error) => return server_error("administer users", &error),
    };
    if matches!(action, AdminAction::List) {
        return match guard.list().await {
            Ok(users) => listed(users),
            Err(error) => server_error("administer users", &error),
        };
    }
    if let Err(error) = guard.admit().await {
        return server_error("administer users", &error);
    }
    // Admission precedes even the first body poll, but is not authorization for
    // a later mutation. No locks or database transaction span body collection.
    let bytes = match buffered_body(body, &parts.headers, route.body).await {
        Ok(bytes) => bytes,
        Err(status) => return deny(db, (action, &audit), status).await,
    };
    let mutation = match parse(action, &bytes) {
        Ok(mutation) => mutation,
        Err(status) => return deny(db, (action, &audit), status).await,
    };
    let guard = match store::admin_guard(db, &caller, &mut audit).await {
        Ok(Ok(guard)) => guard,
        Ok(Err(denial)) => return deny(db, (action, &audit), Refused::from(denial)).await,
        Err(error) => return server_error("administer users", &error),
    };
    match guard.mutate(audit.subject, mutation).await {
        Ok(store::AdminResult::Changed) => StatusCode::NO_CONTENT.into_response(),
        Ok(store::AdminResult::Missing) => StatusCode::NOT_FOUND.into_response(),
        Ok(store::AdminResult::Conflict) => StatusCode::CONFLICT.into_response(),
        Err(error) => server_error("administer users", &error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_rejects_unknown_duplicate_null_and_wrong_types() {
        for body in [
            r#"{}"#,
            r#"{"unknown":true}"#,
            r#"{"disabled":null}"#,
            r#"{"displayName":null}"#,
            r#"{"disabled":"true"}"#,
            r#"{"disabled":true,"disabled":false}"#,
            r#"{"displayName":" "}"#,
        ] {
            assert!(matches!(
                parse(AdminAction::Update, body.as_bytes()),
                Err(StatusCode::BAD_REQUEST)
            ));
        }
    }
}
