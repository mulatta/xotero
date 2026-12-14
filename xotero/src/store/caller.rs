use sqlx::PgConnection;

use crate::domain::{AccessToken, AdminAudit, SessionId, UserId};

pub enum AdminDenial {
    Unauthenticated,
    Unauthorized,
}

// Callers lock users and personal libraries before the identity.
pub(super) struct Candidate {
    session: SessionId,
    user: i64,
    library: i64,
}

impl Candidate {
    pub(super) async fn discover(
        conn: &mut PgConnection,
        token: &AccessToken,
    ) -> sqlx::Result<Option<Self>> {
        Ok(super::authenticate_access_token(&mut *conn, token)
            .await?
            .map(|(session, principal)| Self {
                session,
                user: principal.user_id.get(),
                library: principal.library_id.get(),
            }))
    }

    pub(super) fn user(&self) -> i64 {
        self.user
    }

    pub(super) fn library(&self) -> i64 {
        self.library
    }

    pub(super) async fn lock_identity(&self, conn: &mut PgConnection) -> sqlx::Result<bool> {
        Ok(sqlx::query("select id from sessions where id=$1 for share")
            .bind(self.session.get())
            .fetch_optional(conn)
            .await?
            .is_some())
    }

    pub(super) async fn validate(
        &self,
        conn: &mut PgConnection,
        token: &AccessToken,
        audit: &mut AdminAudit,
    ) -> sqlx::Result<Result<(), AdminDenial>> {
        let current = super::authenticate_access_token(&mut *conn, token).await?;
        if !current.is_some_and(|(id, principal)| {
            id == self.session
                && principal.user_id.get() == self.user
                && principal.library_id.get() == self.library
        }) {
            return Ok(Err(AdminDenial::Unauthenticated));
        }
        audit.actor = UserId::new(self.user);
        Ok(Ok(()))
    }
}
