use axum::{
    body::Bytes,
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{Map, Value};

use super::caller::Refused;
use super::sync::malformed;
use crate::domain::{Digest, LibraryId, RecordId, RequestContext, UploadId};
use crate::error::{repeatable_error, Problem};
use crate::http::routes::Route;
use crate::s3::{DOWNLOAD_URL_SECONDS, UPLOAD_POLICY_SECONDS};
use crate::store::{self, Asked, Found, Held, Holder, Pending, Texted};
use crate::sync::model::Millis;
use crate::AppState;

pub(crate) const MAX_QUERY: usize = 256;
pub(crate) const MAX_RESULTS: usize = 1_000;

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
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "UploadRequest"))]
#[serde(deny_unknown_fields)]
pub(crate) struct Ask {
    #[cfg_attr(test, ts(type = "Sha256"))]
    sha256: String,
    size: u64,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(untagged)]
pub(crate) enum Upload {
    Present {
        #[cfg_attr(test, ts(type = "true"))]
        present: bool,
    },
    Issued {
        upload: UploadId,
        form: SignedForm,
        #[cfg_attr(test, ts(type = "Timestamp"))]
        expires: String,
    },
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct SignedForm {
    url: String,
    #[cfg_attr(test, ts(type = "Record<string, string>"))]
    fields: Map<String, Value>,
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
        return Problem::FileTooLarge.at(StatusCode::PAYLOAD_TOO_LARGE);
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
        Ok(Asked::Denied) => Refused::Denied.into_response(),
        Ok(Asked::Present) => Json(Upload::Present { present: true }).into_response(),
        Ok(Asked::Deleting { seconds }) => later(seconds),
        Ok(Asked::Issued(upload)) => {
            let fields = form
                .fields
                .into_iter()
                .map(|(name, value)| (name, Value::String(value)))
                .collect();
            Json(Upload::Issued {
                upload,
                form: SignedForm {
                    url: form.url,
                    fields,
                },
                expires: instant(expires),
            })
            .into_response()
        }
        Err(error) => repeatable_error("ask for an upload", error),
    }
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct FinishedUpload {
    #[cfg_attr(test, ts(type = "true"))]
    finished: bool,
    #[cfg_attr(test, ts(type = "Timestamp"))]
    expires: String,
}

fn finished(expires: Millis) -> Response {
    Json(FinishedUpload {
        finished: true,
        expires: instant(expires),
    })
    .into_response()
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
            Ok(Pending::Denied) => return Refused::Denied.into_response(),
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
        Ok(Ok(false)) => return Problem::NotUploaded.at(StatusCode::CONFLICT),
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

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Download {
    url: String,
    #[cfg_attr(test, ts(type = "Timestamp"))]
    expires: String,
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
            Ok(Held::Denied) => return Refused::Denied.into_response(),
            Ok(Held::Lost) => return Problem::FileMissing.at(StatusCode::NOT_FOUND),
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
            Json(Download {
                url,
                expires: instant(expires),
            }),
        )
            .into_response(),
        Err(error) => {
            tracing::error!(%error, "sign a download");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct TextOf {
    #[cfg_attr(test, ts(type = "Sha256"))]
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
        Ok(Texted::Denied) => Refused::Denied.into_response(),
        Ok(Texted::Changed) => Problem::FileChanged.at(StatusCode::CONFLICT),
        Ok(Texted::TooManyWords) => Problem::TooManyWords.at(StatusCode::UNPROCESSABLE_ENTITY),
        Ok(Texted::TooSlow) => Problem::TextTooSlow.at(StatusCode::UNPROCESSABLE_ENTITY),
        Ok(Texted::Stored) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => repeatable_error("store the text of a file", error),
    }
}

#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct Search {
    q: String,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Matches {
    attachments: Vec<RecordId>,
    more: bool,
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
        Ok(Found::Denied) => Refused::Denied.into_response(),
        Ok(Found::Attachments { ids, more }) => Json(Matches {
            attachments: ids,
            more,
        })
        .into_response(),
        Err(error) => repeatable_error("search the texts of files", error),
    }
}
