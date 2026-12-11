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

pub(crate) fn database_failure(
    error: &sqlx::Error,
    otherwise: impl FnOnce() -> Response,
) -> Response {
    if !matches!(error, sqlx::Error::PoolTimedOut) {
        return otherwise();
    }
    tracing::warn!(%error, "database connection unavailable");
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, "1")],
    )
        .into_response()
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
