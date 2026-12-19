use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::json;
use tokio::time::Instant;

use crate::domain::{LibraryId, RecordId, RequestContext};
use crate::error::repeatable_error;
use crate::store::{self, Holder, Items};
use crate::translation::client::{Failure, Format, EXPORT_RECORDS, EXPORT_VALUES};
use crate::translation::identifier::Identifier;
use crate::translation::zotero::{self, Item};
use crate::AppState;

fn coded(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "code": code }))).into_response()
}

fn failed(failure: Failure) -> Response {
    match failure {
        Failure::Missing => coded(StatusCode::SERVICE_UNAVAILABLE, "translation_missing"),
        Failure::Busy => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            Json(json!({ "code": "translation_busy" })),
        )
            .into_response(),
        Failure::Slow => {
            tracing::warn!("a translation process did not answer in time");
            coded(StatusCode::GATEWAY_TIMEOUT, "translation_slow")
        }
        Failure::Refused(refusal) => {
            tracing::warn!(
                rule = refusal.name(),
                "the answer of a translation process was refused"
            );
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({"code": "translation_refused", "rule": refusal.name()})),
            )
                .into_response()
        }
    }
}

fn found(items: Result<Vec<Item>, Failure>) -> Response {
    match items {
        Ok(items) => (
            [(header::CONTENT_TYPE, "application/json")],
            zotero::answer(&items),
        )
            .into_response(),
        Err(failure) => failed(failure),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    identifier: String,
}

pub(crate) async fn lookup(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    body: Bytes,
) -> Response {
    let Ok(Lookup { identifier }) = serde_json::from_slice(&body) else {
        return coded(StatusCode::BAD_REQUEST, "malformed");
    };
    let Some(identifier) = Identifier::parse(&identifier) else {
        return coded(StatusCode::BAD_REQUEST, "identifier");
    };
    let deadline = Instant::now() + state.store.acquire_timeout();
    let account = context.principal.user_id;
    match state.translation.lookup_slot(account, deadline).await {
        Ok(slot) => found(slot.lookup(&identifier).await),
        Err(failure) => failed(failure),
    }
}

pub(crate) async fn convert(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    file: Bytes,
) -> Response {
    if file.is_empty() || std::str::from_utf8(&file).is_err() {
        return coded(StatusCode::BAD_REQUEST, "malformed");
    }
    let deadline = Instant::now() + state.store.acquire_timeout();
    let account = context.principal.user_id;
    match state.translation.files_slot(account, deadline).await {
        Ok(slot) => found(slot.convert(file).await),
        Err(failure) => failed(failure),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Export {
    records: Vec<RecordId>,
    format: Format,
}

pub(crate) async fn export(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path(library): Path<String>,
    body: Bytes,
) -> Response {
    let Some(library) = LibraryId::parse(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(Export { records, format }) = serde_json::from_slice(&body) else {
        return coded(StatusCode::BAD_REQUEST, "malformed");
    };
    if records.len() > EXPORT_RECORDS {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let deadline = Instant::now() + state.store.acquire_timeout();
    let account = context.principal.user_id;
    let slot = match state.translation.files_slot(account, deadline).await {
        Ok(slot) => slot,
        Err(failure) => return failed(failure),
    };
    let db = state.store.on(Holder::of(&context));
    let items = match store::read_items(db, library, &context, &records, EXPORT_VALUES).await {
        Ok(Items::Found(items)) => items,
        Ok(Items::TooLarge) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Ok(Items::Missing) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return repeatable_error("read items for an export", error),
    };
    let text = if items.is_empty() {
        Ok(String::new())
    } else {
        slot.export(format, zotero::export(&items)).await
    };
    match text {
        Ok(text) => ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response(),
        Err(failure) => failed(failure),
    }
}
