use axum::{
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};

use crate::translation::zotero::Refusal;

#[derive(Clone, Copy, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "code", rename_all = "snake_case")]
pub(crate) enum Problem {
    Malformed,
    EpochChanged,
    Denied,
    ClientTooOld { lowest: u32 },
    DeleteCopy,
    FileTooLarge,
    NotUploaded,
    FileMissing,
    FileChanged,
    TooManyWords,
    TextTooSlow,
    Identifier,
    TranslationMissing,
    TranslationBusy,
    TranslationSlow,
    TranslationRefused { rule: Refusal },
}

impl Problem {
    pub(crate) fn at(self, status: StatusCode) -> Response {
        (status, Json(self)).into_response()
    }
}

pub(crate) fn server_error(context: &str, error: sqlx::Error) -> Response {
    database_failure(&error, || {
        tracing::error!(%error, context, "database error");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

pub(crate) fn repeatable_error(context: &str, error: sqlx::Error) -> Response {
    let unreachable = match &error {
        sqlx::Error::Io(_) | sqlx::Error::PoolClosed | sqlx::Error::WorkerCrashed => true,
        sqlx::Error::Database(database) => database
            .code()
            .is_some_and(|code| UNREACHABLE.iter().any(|class| code.starts_with(class))),
        _ => false,
    };
    if unreachable {
        tracing::warn!(%error, context, "database unreachable");
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
        )
            .into_response();
    }
    server_error(context, error)
}

const QUERY_CANCELED: &str = "57014";
const LOCK_NOT_AVAILABLE: &str = "55P03";
const DEADLOCK_DETECTED: &str = "40P01";
const UNREACHABLE: [&str; 3] = ["08", "53", "57P"];

pub(crate) fn database_failure(
    error: &sqlx::Error,
    otherwise: impl FnOnce() -> Response,
) -> Response {
    match error {
        sqlx::Error::PoolTimedOut => tracing::warn!(%error, "database connection unavailable"),
        sqlx::Error::Database(database)
            if matches!(
                database.code().as_deref(),
                Some(QUERY_CANCELED | LOCK_NOT_AVAILABLE)
            ) =>
        {
            tracing::warn!(%error, "database deadline exceeded");
        }
        sqlx::Error::Database(database)
            if database.code().as_deref() == Some(DEADLOCK_DETECTED) =>
        {
            tracing::warn!(%error, "database deadlock");
        }
        _ => return otherwise(),
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, "1")],
    )
        .into_response()
}
