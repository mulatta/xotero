use sqlx::PgConnection;

use super::web_sessions::{AdminDenial, SessionCandidate};
use crate::domain::{AdminAudit, Caller, SessionId, UserId};

// Callers lock users and personal libraries before the identity.
pub(super) enum Candidate {
    Cookie(SessionCandidate),
    Login {
        session: SessionId,
        user: i64,
        library: i64,
    },
}

impl Candidate {
    pub(super) async fn discover(
        conn: &mut PgConnection,
        caller: &Caller,
    ) -> sqlx::Result<Option<Self>> {
        Ok(match caller {
            Caller::Cookie(proof) => SessionCandidate::discover(conn, proof)
                .await?
                .map(Self::Cookie),
            Caller::Login(token) => super::authenticate_access_token(&mut *conn, token)
                .await?
                .map(|(session, principal)| Self::Login {
                    session,
                    user: principal.user_id.get(),
                    library: principal.library_id.get(),
                }),
        })
    }

    pub(super) fn user(&self) -> i64 {
        match self {
            Self::Cookie(candidate) => candidate.user(),
            Self::Login { user, .. } => *user,
        }
    }

    pub(super) fn library(&self) -> i64 {
        match self {
            Self::Cookie(candidate) => candidate.library(),
            Self::Login { library, .. } => *library,
        }
    }

    pub(super) fn key(&self) -> Option<i64> {
        match self {
            Self::Cookie(candidate) => Some(candidate.key),
            Self::Login { .. } => None,
        }
    }

    pub(super) async fn lock_identity(&self, conn: &mut PgConnection) -> sqlx::Result<bool> {
        match self {
            Self::Cookie(candidate) => candidate.lock_identity(conn).await,
            Self::Login { session, .. } => {
                Ok(sqlx::query("select id from sessions where id=$1 for share")
                    .bind(session.get())
                    .fetch_optional(conn)
                    .await?
                    .is_some())
            }
        }
    }

    pub(super) async fn validate(
        &self,
        conn: &mut PgConnection,
        caller: &Caller,
        audit: &mut AdminAudit,
    ) -> sqlx::Result<Result<(), AdminDenial>> {
        match (self, caller) {
            (Self::Cookie(candidate), Caller::Cookie(proof)) => {
                candidate.validate(conn, proof, audit).await
            }
            _ => self.validate_locked(conn, caller, audit).await,
        }
    }

    pub(super) async fn validate_locked(
        &self,
        conn: &mut PgConnection,
        caller: &Caller,
        audit: &mut AdminAudit,
    ) -> sqlx::Result<Result<(), AdminDenial>> {
        match (self, caller) {
            (Self::Cookie(candidate), Caller::Cookie(proof)) => {
                candidate.validate_locked(conn, proof, audit).await
            }
            (
                Self::Login {
                    session,
                    user,
                    library,
                },
                Caller::Login(token),
            ) => {
                let current = super::authenticate_access_token(&mut *conn, token).await?;
                if !current.is_some_and(|(id, principal)| {
                    id == *session
                        && principal.user_id.get() == *user
                        && principal.library_id.get() == *library
                }) {
                    return Ok(Err(AdminDenial::Unauthenticated));
                }
                audit.actor = UserId::new(*user);
                Ok(Ok(()))
            }
            _ => Ok(Err(AdminDenial::Unauthenticated)),
        }
    }
}
