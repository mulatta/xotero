use std::fmt;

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
    FileUnreadable,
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

struct Cause<'a>(&'a sqlx::Error);

impl fmt::Display for Cause<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.0 {
            // The message and the detail of PostgreSQL can hold values of a user.
            sqlx::Error::Database(database) => {
                write!(f, "SQLSTATE {}", database.code().unwrap_or_default())?;
                if let Some(constraint) = database.constraint() {
                    write!(f, ", constraint {constraint}")?;
                }
                if let Some(table) = database.table() {
                    write!(f, ", table {table}")?;
                }
                Ok(())
            }
            sqlx::Error::Io(error) => write!(f, "connection lost, {}", error.kind()),
            sqlx::Error::Protocol(reason) => f.write_str(reason),
            sqlx::Error::ColumnDecode { index, .. } => write!(f, "column {index} is unreadable"),
            sqlx::Error::ColumnNotFound(_)
            | sqlx::Error::RowNotFound
            | sqlx::Error::PoolClosed
            | sqlx::Error::WorkerCrashed
            | sqlx::Error::BeginFailed => write!(f, "{}", self.0),
            _ => f.write_str("another error of the database client"),
        }
    }
}

pub(crate) fn internal_error(cause: &str) -> Response {
    tracing::error!(cause, "internal error");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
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
    server_error(context, &error)
}

const QUERY_CANCELED: &str = "57014";
const LOCK_NOT_AVAILABLE: &str = "55P03";
const DEADLOCK_DETECTED: &str = "40P01";
const UNREACHABLE: [&str; 3] = ["08", "53", "57P"];

pub(crate) fn server_error(context: &str, error: &sqlx::Error) -> Response {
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
        _ => {
            tracing::error!(context, cause = %Cause(error), "database error");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, "1")],
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const SECRET: &str = "a value of the user";

    fn logged(answer: impl FnOnce() -> Response) -> String {
        let (read, write) = std::io::pipe().unwrap();
        let log = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(Arc::new(write))
            .finish();
        let answer = tracing::subscriber::with_default(log, answer);
        assert_eq!(answer.status(), StatusCode::INTERNAL_SERVER_ERROR);
        std::io::read_to_string(read).unwrap()
    }

    #[test]
    fn a_500_without_a_sqlstate_names_its_cause_and_no_value() {
        for (error, cause) in [
            (
                sqlx::Error::Protocol("password hashing failed".into()),
                "password hashing failed",
            ),
            (
                sqlx::Error::ColumnDecode {
                    index: "version".into(),
                    source: SECRET.into(),
                },
                "column version is unreadable",
            ),
            (
                sqlx::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::ConnectionReset,
                    SECRET,
                )),
                "connection reset",
            ),
            (sqlx::Error::RowNotFound, "no rows returned"),
            (
                sqlx::Error::Decode(SECRET.into()),
                "another error of the database client",
            ),
        ] {
            let log = logged(|| server_error("change password", &error));
            assert!(log.contains("ERROR"), "{log}");
            assert!(log.contains("change password"), "{log}");
            assert!(log.contains(cause), "{log}");
            assert!(!log.contains(SECRET), "{log}");
        }
        let log = logged(|| internal_error("no random bytes"));
        assert!(
            log.contains("ERROR") && log.contains("no random bytes"),
            "{log}"
        );
    }
}
