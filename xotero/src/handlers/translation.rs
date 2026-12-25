use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};

use crate::domain::{LibraryId, RecordId, RequestContext};
use crate::error::{repeatable_error, Problem};
use crate::limits::EXPORT_RECORDS;
use crate::store::{self, Holder, Items};
use crate::translation::client::{Failure, FilesSlot, Format, LookupSlot};
use crate::translation::identifier::Identifier;
use crate::translation::zotero::{self, Found};
use crate::AppState;

pub(crate) fn failed(failure: Failure) -> Response {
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
        Failure::Unreadable => Problem::FileUnreadable.at(StatusCode::UNPROCESSABLE_ENTITY),
        Failure::Refused(refusal) => {
            tracing::warn!(
                rule = refusal.name(),
                "the answer of a translation process was refused"
            );
            Problem::TranslationRefused { rule: refusal }.at(StatusCode::BAD_GATEWAY)
        }
    }
}

fn answered(found: Result<Found, Failure>) -> Response {
    match found {
        Ok(found) => (
            [(header::CONTENT_TYPE, "application/json")],
            zotero::answer(found),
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

pub(crate) async fn lookup(slot: Option<Extension<Arc<LookupSlot>>>, body: Bytes) -> Response {
    let Ok(Lookup { identifier }) = serde_json::from_slice(&body) else {
        return Problem::Malformed.at(StatusCode::BAD_REQUEST);
    };
    let Some(identifier) = Identifier::parse(&identifier) else {
        return Problem::Identifier.at(StatusCode::BAD_REQUEST);
    };
    let Some(Extension(slot)) = slot else {
        return failed(Failure::Missing);
    };
    answered(slot.lookup(&identifier).await)
}

pub(crate) async fn convert(slot: Option<Extension<Arc<FilesSlot>>>, file: Bytes) -> Response {
    if file.is_empty() || std::str::from_utf8(&file).is_err() {
        return Problem::Malformed.at(StatusCode::BAD_REQUEST);
    }
    let Some(Extension(slot)) = slot else {
        return failed(Failure::Missing);
    };
    answered(slot.convert(file).await)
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
    slot: Option<Extension<Arc<FilesSlot>>>,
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
    let Some(Extension(slot)) = slot else {
        return failed(Failure::Missing);
    };
    let db = state.store.on(Holder::of(&context));
    let items = match store::read_items(db, library, &context, &records).await {
        Ok(Items::Found(items)) => items,
        Ok(Items::TooLarge) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Ok(Items::Missing) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return repeatable_error("read items for an export", error),
    };
    let text = if items.is_empty() {
        Ok(String::new())
    } else {
        let sent = zotero::export(&items);
        drop(items);
        slot.export(format, sent).await
    };
    match text {
        Ok(text) => ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response(),
        Err(failure) => failed(failure),
    }
}
