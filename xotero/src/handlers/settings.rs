use std::{cmp::Ordering, collections::HashMap};

use axum::{
    body::Bytes,
    extract::{Path, Query, RawQuery, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};

use crate::domain::Capped;
use crate::error::server_error;
use crate::http::access::{request_access, request_holder, request_library};
use crate::http::headers::{
    conflict, csv_of, current_headers, optional_version_header, since_of, version_headers,
    versioned_json, versioned_no_content,
};
use crate::query::Params;
use crate::store::{SettingEdit, SettingEditResult};
use crate::{store, AppState};

pub(crate) async fn setting_read(
    State(state): State<AppState>,
    Path((_id, key)): Path<(String, String)>,
) -> Response {
    let db = state.store.on(request_holder());
    match db
        .run(async |conn| store::setting(conn, request_library(), &key).await)
        .await
    {
        Ok(Some((version, value))) => {
            versioned_json(version, json!({ "value": value, "version": version }))
        }
        Ok(None) => setting_error(StatusCode::NOT_FOUND, "Setting not found"),
        Err(error) => server_error("setting read", error),
    }
}

pub(crate) async fn setting_write(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    Path((_id, key)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(mut body) = serde_json::from_slice::<Map<String, Value>>(&body) else {
        return setting_error(StatusCode::BAD_REQUEST, "Expected a setting object");
    };
    let Some(value) = body.remove("value") else {
        return setting_error(StatusCode::BAD_REQUEST, "Setting value required");
    };
    let header_version = headers
        .get("if-unmodified-since-version")
        .and_then(|version| version.to_str().ok())
        .and_then(parse_setting_version)
        .map(|(version, _)| version);
    if headers.contains_key("if-unmodified-since-version") && header_version.is_none() {
        return setting_error(
            StatusCode::BAD_REQUEST,
            "Invalid If-Unmodified-Since-Version",
        );
    }
    let (body_version, body_version_sign) = match body.remove("version") {
        None | Some(Value::Null) => (None, Ordering::Equal),
        Some(version) => {
            let parsed = match version {
                Value::Number(version) => parse_setting_version(&version.to_string()),
                Value::String(version) => parse_setting_version(&version),
                _ => None,
            };
            let Some((version, sign)) = parsed else {
                return setting_error(StatusCode::BAD_REQUEST, "Invalid setting version");
            };
            (Some(version), sign)
        }
    };
    if matches!((header_version, body_version), (Some(header), Some(body)) if header != body) {
        return setting_error(
            StatusCode::BAD_REQUEST,
            "If-Unmodified-Since-Version and setting version must match",
        );
    }
    apply_setting_edit(
        &state,
        &context,
        &key,
        SettingEdit::Put {
            value,
            expected: header_version.or(body_version),
            body_version_sign,
        },
    )
    .await
}

fn parse_setting_version(input: &str) -> Option<(i64, Ordering)> {
    let input = input.trim_matches(|c: char| c.is_ascii_whitespace() || c == '\x0b');
    if let Ok(version) = input.parse::<i64>() {
        return Some((version, version.cmp(&0)));
    }
    let version = input
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())?;
    Some((version as i64, version.partial_cmp(&0.0)?))
}

pub(crate) async fn setting_delete(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    Path((_id, key)): Path<(String, String)>,
) -> Response {
    apply_setting_edit(&state, &context, &key, SettingEdit::Delete).await
}

async fn apply_setting_edit(
    state: &AppState,
    context: &crate::domain::RequestContext,
    key: &str,
    edit: SettingEdit,
) -> Response {
    match store::edit_setting(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context,
            config: &state.config,
        },
        key,
        edit,
    )
    .await
    {
        Ok(SettingEditResult::Done(version)) => versioned_no_content(version),
        Ok(SettingEditResult::Stale(version)) => (
            StatusCode::PRECONDITION_FAILED,
            version_headers(version),
            Json(json!({ "error": "Setting version does not match" })),
        )
            .into_response(),
        Ok(SettingEditResult::Missing) => setting_error(StatusCode::NOT_FOUND, "Setting not found"),
        Ok(SettingEditResult::VersionRequired) => setting_error(
            StatusCode::PRECONDITION_REQUIRED,
            "If-Unmodified-Since-Version or setting version required",
        ),
        Ok(SettingEditResult::Denied) => {
            setting_error(StatusCode::FORBIDDEN, "Setting write denied")
        }
        Ok(SettingEditResult::Invalid(message)) => setting_error(StatusCode::BAD_REQUEST, &message),
        Err(error) => server_error("setting edit", error),
    }
}

fn setting_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

pub(crate) async fn settings_read(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = Params::parse(raw.as_deref());
    let mut cursors = params.all("since");
    cursors.retain(|value| !value.is_empty());
    let since = match cursors.as_slice() {
        [] => Some(0),
        [value] => parse_setting_version(value).map(|(version, _)| version),
        _ => None,
    };
    let Some(since) = since else {
        return (
            StatusCode::BAD_REQUEST,
            "Invalid value for 'since' parameter",
        )
            .into_response();
    };
    match store::settings(state.store.on(request_holder()), request_library(), since).await {
        Ok((current, value)) => versioned_json(current, value),
        Err(error) => server_error("settings", error),
    }
}

pub(crate) async fn settings_write(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let expected = match optional_version_header(&headers) {
        Ok(version) => version,
        Err(message) => return setting_error(StatusCode::BAD_REQUEST, message),
    };
    let value: Capped<Map<String, Value>, 270> =
        serde_json::from_slice(&body).unwrap_or(Capped::Within(Map::new()));
    match store::write_settings(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context: &context,
            config: &state.config,
        },
        value,
        expected,
    )
    .await
    {
        Ok(Ok(store::Outcome::Done(version))) => versioned_no_content(version),
        Ok(Ok(store::Outcome::Conflict(current))) => conflict(current),
        Ok(Ok(store::Outcome::Denied)) => StatusCode::FORBIDDEN.into_response(),
        Ok(Err(store::SettingsRefusal::Invalid(message))) => {
            setting_error(StatusCode::BAD_REQUEST, &message)
        }
        Ok(Err(store::SettingsRefusal::TooMany(too_many))) => too_many.into_response(),
        Err(error) => server_error("settings write", error),
    }
}

/// `DELETE /settings?settingKey=k1,k2` — remove the named settings under the
/// version guard and record them in the deletion log. (Reusing settings_write
/// here was a no-op: a DELETE has no body, so it deleted nothing yet returned
/// 204 and the setting persisted.)
pub(crate) async fn settings_delete(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let expected = match optional_version_header(&headers) {
        Ok(version) => version,
        Err(message) => return setting_error(StatusCode::BAD_REQUEST, message),
    };
    let keys = csv_of(&params, "settingKey");
    match store::delete_settings(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context: &context,
            config: &state.config,
        },
        &keys,
        expected,
    )
    .await
    {
        Ok(store::Outcome::Done(version)) => versioned_no_content(version),
        Ok(store::Outcome::Conflict(current)) => conflict(current),
        Ok(store::Outcome::Denied) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => server_error("settings delete", error),
    }
}

pub(crate) async fn deleted(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let since = since_of(&params);
    match store::deleted(state.store.on(request_holder()), request_library(), since).await {
        Ok(value) => match current_headers(&state).await {
            Ok(headers) => (headers, Json(value)).into_response(),
            Err(error) => server_error("deleted version", error),
        },
        Err(error) => server_error("deleted", error),
    }
}
