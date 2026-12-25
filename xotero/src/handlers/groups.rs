use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;

use super::caller::{self, holder, private, Refused};
use crate::domain::{GroupId, UserId};
use crate::error::{internal_error, server_error};
use crate::http::headers::{header_value, singleton};
use crate::http::middleware::{buffered_body, row};
use crate::store::Db;
use crate::{store, AppState};

use crate::domain::{GroupAction, GroupChanges, GroupRole, GroupTarget};

fn group_denial(denial: store::GroupDenial) -> Response {
    match denial {
        store::GroupDenial::Unauthenticated => Refused::Dead.into_response(),
        store::GroupDenial::Unauthorized => Refused::Denied.into_response(),
        store::GroupDenial::Missing => StatusCode::NOT_FOUND.into_response(),
        store::GroupDenial::Conflict => StatusCode::CONFLICT.into_response(),
        store::GroupDenial::Stale => StatusCode::PRECONDITION_FAILED.into_response(),
        store::GroupDenial::TooMany => StatusCode::INSUFFICIENT_STORAGE.into_response(),
    }
}

async fn deny_management(
    db: Db<'_>,
    audit: &crate::domain::AdminAudit,
    target: GroupTarget,
    answer: impl IntoResponse,
) -> Response {
    match store::deny_group(db, audit, target).await {
        Ok(()) => answer.into_response(),
        Err(error) => server_error("manage groups", &error),
    }
}

fn metadata_version(headers: &HeaderMap) -> Result<i64, StatusCode> {
    if !headers.contains_key("if-match") {
        return Err(StatusCode::PRECONDITION_REQUIRED);
    }
    let value = singleton(headers, "if-match")
        .and_then(|value| value.strip_prefix('"'))
        .and_then(|value| value.strip_suffix('"'))
        .filter(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0);
    value.ok_or(StatusCode::BAD_REQUEST)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GroupCreation {
    #[serde(rename = "groupID")]
    id: GroupId,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    url: String,
    #[serde(default, rename = "libraryEditing")]
    library_editing: Option<String>,
    #[serde(default, rename = "fileEditing")]
    file_editing: Option<String>,
    #[serde(default, rename = "ownerUserID")]
    owner: Option<UserId>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MembershipChange {
    role: GroupRole,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OwnershipChange {
    #[serde(rename = "ownerUserID")]
    owner: UserId,
}

pub(crate) fn group_input(
    action: GroupAction,
    admin: bool,
    bytes: &[u8],
) -> Result<(GroupChanges, Option<GroupId>, Option<UserId>), StatusCode> {
    let invalid = || StatusCode::BAD_REQUEST;
    let (changes, created, owner) = match action {
        GroupAction::Create => {
            let input: GroupCreation = serde_json::from_slice(bytes).map_err(|_| invalid())?;
            // Option alone accepts explicit null. Create has optional defaults,
            // but null and ownerUserID on the ordinary route are never defaults.
            let raw: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
            if raw
                .as_object()
                .is_none_or(|object| object.values().any(Value::is_null))
                || (!admin && raw.get("ownerUserID").is_some())
                || input.name.trim().is_empty()
                || input.name.contains('\0')
                || input.description.contains('\0')
                || input.url.contains('\0')
            {
                return Err(invalid());
            }
            let owner = match (admin, input.owner) {
                (true, Some(owner)) => Some(owner),
                (true, None) => return Err(invalid()),
                (false, _) => None,
            };
            (
                GroupChanges {
                    name: Some(input.name),
                    description: Some(input.description),
                    url: Some(input.url),
                    library_editing: input.library_editing,
                    file_editing: input.file_editing,
                },
                Some(input.id),
                owner,
            )
        }
        GroupAction::Update => (
            serde_json::from_slice::<GroupChanges>(bytes).map_err(|_| invalid())?,
            None,
            None,
        ),
        GroupAction::Delete => {
            if !bytes.is_empty() {
                return Err(invalid());
            }
            return Ok((GroupChanges::default(), None, None));
        }
        GroupAction::List
        | GroupAction::Read
        | GroupAction::ListMembers
        | GroupAction::SetMember
        | GroupAction::RemoveMember
        | GroupAction::TransferOwner => return Err(invalid()),
    };
    if !changes.valid() {
        return Err(invalid());
    }
    Ok((changes, created, owner))
}

pub(crate) async fn manage(
    State(state): State<AppState>,
    request: axum::extract::Request,
) -> Response {
    private(manage_request(&state, request).await)
}

async fn manage_request(state: &AppState, request: axum::extract::Request) -> Response {
    use axum::http::Method;
    let (parts, body) = request.into_parts();
    let Some(row) = row(&parts.extensions) else {
        return internal_error("a route without its row");
    };
    let segments: Vec<_> = parts.uri.path().split('/').collect();
    let (admin, route) = match segments.as_slice() {
        ["", "v1", "groups", rest @ ..] => (false, rest),
        ["", "v1", "admin", "groups", rest @ ..] => (true, rest),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    let action = match (&parts.method, route) {
        (&Method::GET, []) => GroupAction::List,
        (&Method::GET, [_]) => GroupAction::Read,
        (&Method::GET, [_, "members"]) => GroupAction::ListMembers,
        (&Method::POST, []) => GroupAction::Create,
        (&Method::PATCH, [_]) => GroupAction::Update,
        (&Method::DELETE, [_]) => GroupAction::Delete,
        (&Method::PUT, [_, "members", _]) => GroupAction::SetMember,
        (&Method::DELETE, [_, "members", _]) => GroupAction::RemoveMember,
        (&Method::POST, [_, "owner"]) => GroupAction::TransferOwner,
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    };
    let db = state.store.on(holder(&parts.headers));
    let mut audit = match store::admin_audit(db).await {
        Ok(audit) => audit,
        Err(error) => return server_error("manage groups", &error),
    };
    let mut target = GroupTarget {
        admin,
        action,
        needs: row.needs,
        id: None,
        created: None,
        owner: None,
        member: None,
        role: None,
        expected: None,
    };
    let raw_id = route.first();
    let raw_member = match route {
        [_, "members", member] => Some(member),
        _ => None,
    };
    target.id = raw_id.and_then(|id| GroupId::parse(id));
    target.member = raw_member.and_then(|member| UserId::parse(member));
    let caller = match caller::session(state, &parts.headers).await {
        Ok(Ok(caller)) => caller,
        Ok(Err(refused)) => return deny_management(db, &audit, target, refused).await,
        Err(error) => return server_error("manage groups", &error),
    };
    if raw_id.is_some() != target.id.is_some() || raw_member.is_some() != target.member.is_some() {
        return deny_management(db, &audit, target, StatusCode::BAD_REQUEST).await;
    }
    if action.mutation() && !matches!(action, GroupAction::Create) {
        target.expected = match metadata_version(&parts.headers) {
            Ok(version) => Some(version),
            Err(status) => return deny_management(db, &audit, target, status).await,
        };
    }
    let guard = match store::group_guard(db, &caller, &mut audit, target).await {
        Ok(Ok(guard)) => guard,
        Ok(Err(denial)) => return group_denial(denial),
        Err(error) => return server_error("manage groups", &error),
    };
    if !action.mutation() {
        let listed = match action {
            GroupAction::List => guard.list().await,
            GroupAction::ListMembers => guard.members().await,
            _ => {
                return match guard.read().await {
                    Ok(Some(group)) => {
                        let mut headers = HeaderMap::new();
                        headers.insert("etag", header_value(&format!("\"{}\"", group["version"])));
                        (headers, Json(group)).into_response()
                    }
                    Ok(None) => StatusCode::NOT_FOUND.into_response(),
                    Err(error) => server_error("manage groups", &error),
                };
            }
        };
        return match listed {
            Ok(entries) => {
                let mut headers = HeaderMap::new();
                headers.insert(
                    "total-results",
                    header_value(&entries.entries().to_string()),
                );
                (headers, caller::listed(entries)).into_response()
            }
            Err(error) => server_error("manage groups", &error),
        };
    }
    if let Err(error) = guard.admit().await {
        return server_error("manage groups", &error);
    }
    let bytes = match buffered_body(body, &parts.headers, row.body).await {
        Ok(bytes) => bytes,
        Err(status) => return deny_management(db, &audit, target, status).await,
    };
    let changes = match action {
        GroupAction::SetMember => {
            let Ok(input) = serde_json::from_slice::<MembershipChange>(&bytes) else {
                return deny_management(db, &audit, target, StatusCode::BAD_REQUEST).await;
            };
            target.role = Some(input.role);
            GroupChanges::default()
        }
        GroupAction::TransferOwner => {
            let Ok(input) = serde_json::from_slice::<OwnershipChange>(&bytes) else {
                return deny_management(db, &audit, target, StatusCode::BAD_REQUEST).await;
            };
            target.owner = Some(input.owner);
            GroupChanges::default()
        }
        GroupAction::RemoveMember => {
            if !bytes.is_empty() {
                return deny_management(db, &audit, target, StatusCode::BAD_REQUEST).await;
            }
            GroupChanges::default()
        }
        GroupAction::Create
        | GroupAction::Update
        | GroupAction::Delete
        | GroupAction::List
        | GroupAction::Read
        | GroupAction::ListMembers => match group_input(action, admin, &bytes) {
            Ok((changes, created, owner)) => {
                target.created = created;
                target.owner = owner;
                changes
            }
            Err(status) => return deny_management(db, &audit, target, status).await,
        },
    };
    let guard = match store::group_guard(db, &caller, &mut audit, target).await {
        Ok(Ok(guard)) => guard,
        Ok(Err(denial)) => return group_denial(denial),
        Err(error) => return server_error("manage groups", &error),
    };
    match guard.mutate(&caller, changes).await {
        Ok(Ok(Some(created))) => (StatusCode::CREATED, Json(created)).into_response(),
        Ok(Ok(None)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(denial)) => group_denial(denial),
        Err(error) => server_error("manage groups", &error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn membership_input_rejects_owner_duplicate_and_unknown_roles() {
        for input in [
            r#"{"role":{"admin":null}}"#,
            r#"{"role":{"member":null}}"#,
            r#"{"role":"owner"}"#,
            r#"{"role":null}"#,
            r#"{"role":"admin","role":"member"}"#,
            r#"{"role":"admin","userID":2}"#,
            r#"{"role":"ADMIN"}"#,
        ] {
            assert!(serde_json::from_str::<MembershipChange>(input).is_err());
        }
        for input in [r#"{"role":"member"}"#, r#"{"role":"admin"}"#] {
            assert!(serde_json::from_str::<MembershipChange>(input).is_ok());
        }
        for input in [
            r#"{"ownerUserID":true}"#,
            r#"{"ownerUserID":null}"#,
            r#"{"ownerUserID":"00000000-0000-0000-0000-000000000002","ownerUserID":"00000000-0000-0000-0000-000000000003"}"#,
            r#"{"ownerUserID":"00000000-0000-0000-0000-000000000002","role":"owner"}"#,
        ] {
            assert!(serde_json::from_str::<OwnershipChange>(input).is_err());
        }
    }

    #[test]
    fn metadata_precondition_rejects_weak_multiple_and_nonpositive_versions() {
        let mut headers = HeaderMap::new();
        assert_eq!(
            metadata_version(&headers),
            Err(StatusCode::PRECONDITION_REQUIRED)
        );
        for value in [
            "1",
            "*",
            "W/\"1\"",
            "\"0\"",
            "\"-1\"",
            "\"1\", \"2\"",
            "\"+1\"",
        ] {
            headers.insert("if-match", value.parse().unwrap());
            assert_eq!(metadata_version(&headers), Err(StatusCode::BAD_REQUEST));
        }
        headers.insert("if-match", "\"7\"".parse().unwrap());
        assert_eq!(metadata_version(&headers), Ok(7));
        headers.append("if-match", "\"7\"".parse().unwrap());
        assert_eq!(metadata_version(&headers), Err(StatusCode::BAD_REQUEST));
    }

    #[test]
    fn metadata_input_rejects_owner_mutation_duplicate_and_null_fields() {
        for bytes in [
            r#"{}"#,
            r#"{"name":null}"#,
            r#"{"description":null}"#,
            r#"{"name":"a","name":"b"}"#,
            r#"{"ownerUserID":"00000000-0000-0000-0000-000000000001"}"#,
            r#"{"libraryReading":"all"}"#,
            r#"{"libraryEditing":"none"}"#,
            r#"{"fileEditing":"all"}"#,
            r#"{"fileEditing":null}"#,
        ] {
            assert!(group_input(GroupAction::Update, false, bytes.as_bytes()).is_err());
        }
        assert!(group_input(GroupAction::Update, false, br#"{"description":""}"#).is_ok());
    }

    #[test]
    fn creation_requires_owner_only_on_explicit_admin_route() {
        let owner = br#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private","ownerUserID":"00000000-0000-0000-0000-000000000001"}"#;
        assert!(group_input(GroupAction::Create, true, owner).is_ok());
        assert!(group_input(GroupAction::Create, false, owner).is_err());
        assert!(group_input(
            GroupAction::Create,
            true,
            br#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private"}"#
        )
        .is_err());
        for bytes in [
            r#"{"groupID":"00000000-0000-0000-0000-000000000009","name":" "}"#,
            r#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private","fileEditing":null}"#,
            r#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private","ownerUserID":null}"#,
            r#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private","name":"Duplicate"}"#,
        ] {
            assert!(group_input(GroupAction::Create, false, bytes.as_bytes()).is_err());
        }
        assert!(group_input(
            GroupAction::Create,
            false,
            br#"{"groupID":"00000000-0000-0000-0000-000000000009","name":"Private"}"#
        )
        .is_ok());
    }
}
