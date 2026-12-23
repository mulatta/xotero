use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use tokio::time::Instant;

use crate::domain::{LibraryId, RecordId, RequestContext};
use crate::error::{repeatable_error, Problem};
use crate::store::{self, Holder, Items};
use crate::translation::client::{Failure, Format, EXPORT_RECORDS, EXPORT_VALUES};
use crate::translation::identifier::Identifier;
use crate::translation::zotero::{self, Item};
use crate::AppState;

fn failed(failure: Failure) -> Response {
    match failure {
        Failure::Missing => Problem::TranslationMissing.at(StatusCode::SERVICE_UNAVAILABLE),
        Failure::Busy => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            Json(Problem::TranslationBusy),
        )
            .into_response(),
        Failure::Slow => {
            tracing::warn!("a translation process did not answer in time");
            Problem::TranslationSlow.at(StatusCode::GATEWAY_TIMEOUT)
        }
        Failure::Refused(refusal) => {
            tracing::warn!(
                rule = refusal.name(),
                "the answer of a translation process was refused"
            );
            Problem::TranslationRefused { rule: refusal }.at(StatusCode::BAD_GATEWAY)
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
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct Lookup {
    identifier: String,
}

pub(crate) async fn lookup(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    body: Bytes,
) -> Response {
    let Ok(Lookup { identifier }) = serde_json::from_slice(&body) else {
        return Problem::Malformed.at(StatusCode::BAD_REQUEST);
    };
    let Some(identifier) = Identifier::parse(&identifier) else {
        return Problem::Identifier.at(StatusCode::BAD_REQUEST);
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
        return Problem::Malformed.at(StatusCode::BAD_REQUEST);
    }
    let deadline = Instant::now() + state.store.acquire_timeout();
    let account = context.principal.user_id;
    match state.translation.files_slot(account, deadline).await {
        Ok(slot) => found(slot.convert(file).await),
        Err(failure) => failed(failure),
    }
}

#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct Export {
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
        return Problem::Malformed.at(StatusCode::BAD_REQUEST);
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
