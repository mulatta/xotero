use axum::{
    body::Bytes,
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};

use super::sync::malformed;
use crate::domain::{Digest, LibraryId, RecordId, RequestContext, UploadId};
use crate::error::repeatable_error;
use crate::http::middleware::denied;
use crate::http::routes::Route;
use crate::s3::{DOWNLOAD_URL_SECONDS, UPLOAD_POLICY_SECONDS};
use crate::store::{self, Asked, Found, Held, Holder, Pending, Texted};
use crate::sync::model::Millis;
use crate::AppState;

const MAX_QUERY: usize = 256;
const MAX_RESULTS: usize = 1_000;

fn coded(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "code": code }))).into_response()
}

fn later(seconds: i64) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, seconds.to_string())],
    )
        .into_response()
}

fn instant(at: Millis) -> String {
    at.moment()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Ask {
    sha256: String,
    size: u64,
}

pub(crate) async fn ask_upload(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Extension(route): Extension<&'static Route>,
    Path(library): Path<String>,
    body: Bytes,
) -> Response {
    let Some(library) = LibraryId::parse(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(ask) = serde_json::from_slice::<Ask>(&body) else {
        return malformed();
    };
    let Some(digest) = Digest::parse(&ask.sha256) else {
        return malformed();
    };
    if ask.size == 0 {
        return malformed();
    }
    let Ok(size) = u32::try_from(ask.size) else {
        return coded(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large");
    };
    let expires = Millis(Millis::clock().0 + i64::from(UPLOAD_POLICY_SECONDS) * 1000);
    let form = match state
        .storage
        .sign_upload(&digest, size, expires.moment())
        .await
    {
        Ok(form) => form,
        Err(error) => {
            tracing::error!(%error, "sign an upload");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let db = state.store.on(Holder::of(&context));
    match store::ask_upload(db, library, &context, route.needs, &digest, size, expires).await {
        Ok(Asked::Missing) => StatusCode::NOT_FOUND.into_response(),
        Ok(Asked::Denied) => denied(),
        Ok(Asked::Present) => Json(json!({ "present": true })).into_response(),
        Ok(Asked::Deleting { seconds }) => later(seconds),
        Ok(Asked::Issued(upload)) => {
            let fields: Map<String, Value> = form
                .fields
                .into_iter()
                .map(|(name, value)| (name, Value::String(value)))
                .collect();
            Json(json!({
                "upload": upload,
                "form": {"url": form.url, "fields": fields},
                "expires": instant(expires),
            }))
            .into_response()
        }
        Err(error) => repeatable_error("ask for an upload", error),
    }
}

fn finished(expires: Millis) -> Response {
    Json(json!({"finished": true, "expires": instant(expires)})).into_response()
}

pub(crate) async fn finish_upload(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Extension(route): Extension<&'static Route>,
    Path((library, upload)): Path<(String, String)>,
) -> Response {
    let (Some(library), Some(upload)) = (LibraryId::parse(&library), UploadId::parse(&upload))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let db = state.store.on(Holder::of(&context));
    let (digest, size) =
        match store::pending_upload(db, library, &context, route.needs, upload).await {
            Ok(Pending::Missing) => return StatusCode::NOT_FOUND.into_response(),
            Ok(Pending::Denied) => return denied(),
            Ok(Pending::Finished(expires)) => return finished(expires),
            Ok(Pending::Waiting { digest, size }) => (digest, size),
            Err(error) => return repeatable_error("read an upload", error),
        };
    let held = tokio::time::timeout(
        state.config.upload_timeout,
        state.storage.holds(&digest, size),
    )
    .await;
    match held {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return coded(StatusCode::CONFLICT, "not_uploaded"),
        Ok(Err(error)) => {
            tracing::warn!(%error, "head of an upload");
            return later(1);
        }
        Err(_) => {
            tracing::warn!("head of an upload timed out");
            return later(1);
        }
    }
    match store::finish_upload(db, upload).await {
        Ok(Some(expires)) => finished(expires),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => repeatable_error("finish an upload", error),
    }
}

const SERVED: [&str; 7] = [
    "application/epub+zip",
    "application/pdf",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
    "text/plain",
];

pub(crate) async fn download(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Extension(route): Extension<&'static Route>,
    Path((library, attachment)): Path<(String, String)>,
) -> Response {
    let (Some(library), Some(attachment)) =
        (LibraryId::parse(&library), RecordId::parse(&attachment))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let db = state.store.on(Holder::of(&context));
    let (digest, content_type) =
        match store::held_file(db, library, &context, route.needs, attachment).await {
            Ok(Held::Missing) => return StatusCode::NOT_FOUND.into_response(),
            Ok(Held::Denied) => return denied(),
            Ok(Held::Lost) => return coded(StatusCode::NOT_FOUND, "file_missing"),
            Ok(Held::File {
                digest,
                content_type,
            }) => (digest, content_type),
            Err(error) => return repeatable_error("read a file", error),
        };
    let served = SERVED
        .iter()
        .find(|listed| **listed == content_type)
        .copied()
        .unwrap_or("application/octet-stream");
    let expires = Millis(Millis::clock().0 + i64::from(DOWNLOAD_URL_SECONDS) * 1000);
    match state.storage.sign_download(&digest, served).await {
        Ok(url) => (
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({"url": url, "expires": instant(expires)})),
        )
            .into_response(),
        Err(error) => {
            tracing::error!(%error, "sign a download");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TextOf {
    sha256: String,
}

pub(crate) async fn put_text(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Extension(route): Extension<&'static Route>,
    Path((library, attachment)): Path<(String, String)>,
    named: Result<Query<TextOf>, QueryRejection>,
    body: Bytes,
) -> Response {
    let (Some(library), Some(attachment)) =
        (LibraryId::parse(&library), RecordId::parse(&attachment))
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(digest) = named.ok().and_then(|named| Digest::parse(&named.sha256)) else {
        return malformed();
    };
    let Some(text) = std::str::from_utf8(&body)
        .ok()
        .filter(|text| !text.contains('\0'))
    else {
        return malformed();
    };
    let db = state.store.on(Holder::of(&context));
    match store::put_text(
        db,
        library,
        &context,
        route.needs,
        attachment,
        &digest,
        text,
    )
    .await
    {
        Ok(Texted::Missing) => StatusCode::NOT_FOUND.into_response(),
        Ok(Texted::Denied) => denied(),
        Ok(Texted::Changed) => coded(StatusCode::CONFLICT, "file_changed"),
        Ok(Texted::TooManyWords) => coded(StatusCode::UNPROCESSABLE_ENTITY, "too_many_words"),
        Ok(Texted::TooSlow) => coded(StatusCode::UNPROCESSABLE_ENTITY, "text_too_slow"),
        Ok(Texted::Stored) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => repeatable_error("store the text of a file", error),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Search {
    q: String,
}

pub(crate) async fn search(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Extension(route): Extension<&'static Route>,
    Path(library): Path<String>,
    asked: Result<Query<Search>, QueryRejection>,
) -> Response {
    let Some(library) = LibraryId::parse(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(Query(Search { q })) = asked
        .ok()
        .filter(|asked| !asked.q.trim().is_empty() && asked.q.len() <= MAX_QUERY)
    else {
        return malformed();
    };
    let db = state.store.on(Holder::of(&context));
    match store::search_text(db, library, &context, route.needs, &q, MAX_RESULTS).await {
        Ok(Found::Missing) => StatusCode::NOT_FOUND.into_response(),
        Ok(Found::Denied) => denied(),
        Ok(Found::Attachments { ids, more }) => {
            Json(json!({"attachments": ids, "more": more})).into_response()
        }
        Err(error) => repeatable_error("search the texts of files", error),
    }
}
