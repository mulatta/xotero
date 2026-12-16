use std::collections::HashMap;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header::CONTENT_TYPE, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Value};

use crate::error::server_error;
use crate::http::access::{request_access, request_holder, request_library};
use crate::http::headers::{
    conflict, required_version_header, since_of, versioned_json, versioned_no_content,
};
use crate::{store, AppState};

pub(crate) async fn fulltext_index() -> Response {
    Json(json!({ "status": "indexed" })).into_response()
}

/// `GET /fulltext?format=versions&since=N` → `{itemKey: version}` for content
/// changed after `since`, so the client downloads only what it lacks.
pub(crate) async fn fulltext_versions(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let since = since_of(&params);
    // Always 200 + map (never 304); see `read` — a 304 here loops the client.
    let current = match state
        .store
        .on(request_holder())
        .run(async |conn| store::current_version(conn, request_library()).await)
        .await
    {
        Ok(current) => current,
        Err(error) => return server_error("fulltext versions", error),
    };
    match store::fulltext_versions(state.store.on(request_holder()), request_library(), since).await
    {
        Ok(value) => versioned_json(current, value),
        Err(error) => server_error("fulltext versions", error),
    }
}

/// `GET /items/<key>/fulltext` → the item's content object, with the row's
/// version in `Last-Modified-Version` (the client stores it to skip re-fetching).
pub(crate) async fn fulltext_item(
    State(state): State<AppState>,
    Path((_id, key)): Path<(String, String)>,
) -> Response {
    match store::fulltext_item(state.store.on(request_holder()), request_library(), &key).await {
        Ok(Some((version, data))) => versioned_json(version, data),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => server_error("fulltext item", error),
    }
}

pub(crate) async fn fulltext_item_put(
    State(state): State<AppState>,
    Path((_id, key)): Path<(String, String)>,
    Extension(context): Extension<crate::domain::RequestContext>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let item = fulltext_put_payload(&headers, &body);
    match store::write_fulltext_item(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context: &context,
            config: &state.config,
        },
        &key,
        item.as_ref(),
    )
    .await
    {
        Ok(store::Outcome::Done(store::FulltextItemWrite::Written(version))) => {
            versioned_no_content(version)
        }
        Ok(store::Outcome::Done(store::FulltextItemWrite::Missing)) => {
            StatusCode::NOT_FOUND.into_response()
        }
        Ok(store::Outcome::Done(store::FulltextItemWrite::Invalid)) => {
            StatusCode::BAD_REQUEST.into_response()
        }
        Ok(store::Outcome::Conflict(current)) => conflict(current),
        Ok(store::Outcome::Denied) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => server_error("fulltext item write", error),
    }
}

fn has_json_content_type(headers: &HeaderMap) -> bool {
    matches!(
        headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/json" | "application/json; charset=UTF-8")
    )
}

fn fulltext_put_payload(headers: &HeaderMap, body: &[u8]) -> Option<Value> {
    if !has_json_content_type(headers) {
        return None;
    }
    let mut item: Value = serde_json::from_slice(body).ok()?;
    let content = item.get_mut("content")?;
    *content = match content {
        Value::String(_) => return Some(item),
        Value::Number(number) => Value::String(number.to_string()),
        Value::Bool(value) => Value::String(if *value { "1" } else { "" }.into()),
        _ => return None,
    };
    Some(item)
}

/// `POST /fulltext` — store a batch of extracted content, returning the per-index
/// result map the client reads to mark each item synced (or `412` if stale).
pub(crate) async fn fulltext_write(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !has_json_content_type(&headers) {
        return (
            StatusCode::BAD_REQUEST,
            "Content-Type must be application/json",
        )
            .into_response();
    }
    let expected = match required_version_header(&headers) {
        Ok(v) => v,
        Err(rejection) => return rejection.into_response(),
    };
    let batch: Vec<Value> = match serde_json::from_slice(&body) {
        Ok(batch) => batch,
        Err(error) => {
            tracing::warn!(%error, "malformed fulltext body");
            return StatusCode::BAD_REQUEST.into_response();
        }
    };
    if batch.len() > 10 {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            "Cannot add full text for more than 10 items at a time",
        )
            .into_response();
    }
    match store::write_fulltext(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context: &context,
            config: &state.config,
        },
        batch,
        expected,
    )
    .await
    {
        Ok(store::Outcome::Done((version, report))) => versioned_json(version, report),
        Ok(store::Outcome::Conflict(current)) => conflict(current),
        Ok(store::Outcome::Denied) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => server_error("fulltext write", error),
    }
}
