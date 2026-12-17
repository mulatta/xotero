use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};

use crate::s3;

pub(crate) fn server_error(context: &str, error: sqlx::Error) -> Response {
    database_failure(&error, || {
        tracing::error!(%error, context, "database error");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

const QUERY_CANCELED: &str = "57014";
const LOCK_NOT_AVAILABLE: &str = "55P03";
const DEADLOCK_DETECTED: &str = "40P01";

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

impl IntoResponse for crate::store::TooMany {
    fn into_response(self) -> Response {
        (StatusCode::PAYLOAD_TOO_LARGE, self.0).into_response()
    }
}

pub(crate) fn listing_error(status: StatusCode, mut headers: HeaderMap) -> Response {
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    (
        status,
        headers,
        r#"{"error":"Unsupported API combination"}"#,
    )
        .into_response()
}

pub(crate) fn s3_error(context: &str, error: s3::S3Error) -> Response {
    tracing::error!(%error, context, "object storage error");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}
