use sqlx::PgConnection;

use super::caller::Candidate;
use crate::domain::{ApiKeyId, GroupId, LibraryId, UserId};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Step {
    Start,
    Instance,
    Libraries,
    Groups,
    Users,
    Administrators,
    Ownership,
    Identities,
    Session,
    Keys,
    Memberships,
    Grants,
}

#[derive(Clone, Copy)]
pub(super) enum Mode {
    Share,
    Update,
}

impl Mode {
    pub(super) fn update_if(update: bool) -> Self {
        if update {
            Self::Update
        } else {
            Self::Share
        }
    }
}

pub(super) struct LockPlan(Step);

impl LockPlan {
    pub(super) fn new() -> Self {
        Self(Step::Start)
    }

    fn reach(&mut self, step: Step) -> sqlx::Result<()> {
        if step < self.0 {
            return Err(sqlx::Error::Protocol(format!(
                "a lock of {step:?} after one of {:?}",
                self.0
            )));
        }
        self.0 = step;
        Ok(())
    }

    pub(super) async fn instance(&mut self, conn: &mut PgConnection) -> sqlx::Result<()> {
        self.reach(Step::Instance)?;
        sqlx::query("select xotero_lock_instance_authority()")
            .execute(conn)
            .await?;
        Ok(())
    }

    pub(super) async fn admin_users(
        &mut self,
        conn: &mut PgConnection,
        actor: UserId,
        subject: Option<UserId>,
    ) -> sqlx::Result<()> {
        self.reach(Step::Libraries)?;
        sqlx::query("select xotero_lock_admin_users($1,$2)")
            .bind(actor)
            .bind(subject)
            .execute(conn)
            .await?;
        self.reach(Step::Identities)
    }

    pub(super) async fn libraries(
        &mut self,
        conn: &mut PgConnection,
        sorted: &[LibraryId],
    ) -> sqlx::Result<()> {
        self.reach(Step::Libraries)?;
        sqlx::query("select id from library where id=any($1) order by id for share")
            .bind(sorted)
            .fetch_all(conn)
            .await?;
        Ok(())
    }

    pub(super) async fn library(
        &mut self,
        conn: &mut PgConnection,
        library: LibraryId,
        mode: Mode,
    ) -> sqlx::Result<bool> {
        self.reach(Step::Libraries)?;
        let query = match mode {
            Mode::Update => "select id from library where id=$1 for update",
            Mode::Share => "select id from library where id=$1 for share",
        };
        Ok(sqlx::query(query)
            .bind(library)
            .fetch_optional(conn)
            .await?
            .is_some())
    }

    pub(super) async fn groups_of(
        &mut self,
        conn: &mut PgConnection,
        libraries: &[LibraryId],
    ) -> sqlx::Result<Vec<(GroupId, LibraryId, UserId)>> {
        self.reach(Step::Groups)?;
        sqlx::query_as(
            "select id,library_id,owner_user_id from groups where library_id=any($1) \
             order by id for share",
        )
        .bind(libraries)
        .fetch_all(conn)
        .await
    }

    pub(super) async fn group(
        &mut self,
        conn: &mut PgConnection,
        group: GroupId,
        mode: Mode,
    ) -> sqlx::Result<Option<(LibraryId, UserId)>> {
        self.reach(Step::Groups)?;
        let query = match mode {
            Mode::Update => "select library_id,owner_user_id from groups where id=$1 for update",
            Mode::Share => "select library_id,owner_user_id from groups where id=$1 for share",
        };
        sqlx::query_as(query).bind(group).fetch_optional(conn).await
    }

    pub(super) async fn users(
        &mut self,
        conn: &mut PgConnection,
        sorted: &[UserId],
    ) -> sqlx::Result<Vec<UserId>> {
        self.reach(Step::Users)?;
        sqlx::query_scalar("select id from users where id=any($1) order by id for share")
            .bind(sorted)
            .fetch_all(conn)
            .await
    }

    pub(super) async fn administrator(
        &mut self,
        conn: &mut PgConnection,
        user: UserId,
    ) -> sqlx::Result<bool> {
        self.reach(Step::Administrators)?;
        Ok(
            sqlx::query("select user_id from instance_admins where user_id=$1 for share")
                .bind(user)
                .fetch_optional(conn)
                .await?
                .is_some(),
        )
    }

    pub(super) async fn ownership(
        &mut self,
        conn: &mut PgConnection,
        user: UserId,
        library: LibraryId,
    ) -> sqlx::Result<bool> {
        self.reach(Step::Ownership)?;
        Ok(sqlx::query(
            "select user_id from personal_libraries where user_id=$1 and library_id=$2 for share",
        )
        .bind(user)
        .bind(library)
        .fetch_optional(conn)
        .await?
        .is_some())
    }

    pub(super) async fn session(
        &mut self,
        conn: &mut PgConnection,
        candidate: &Candidate,
    ) -> sqlx::Result<bool> {
        self.reach(Step::Session)?;
        candidate.lock_identity(conn).await
    }

    pub(super) async fn key(
        &mut self,
        conn: &mut PgConnection,
        key: ApiKeyId,
        mode: Mode,
    ) -> sqlx::Result<bool> {
        self.reach(Step::Keys)?;
        let query = match mode {
            Mode::Update => "select id from api_keys where id=$1 for update",
            Mode::Share => "select id from api_keys where id=$1 for share",
        };
        Ok(sqlx::query(query)
            .bind(key)
            .fetch_optional(conn)
            .await?
            .is_some())
    }

    pub(super) async fn memberships_of(
        &mut self,
        conn: &mut PgConnection,
        user: UserId,
        groups: &[GroupId],
    ) -> sqlx::Result<Vec<GroupId>> {
        self.reach(Step::Memberships)?;
        sqlx::query_scalar(
            "select group_id from group_memberships \
             where user_id=$1 and group_id=any($2) order by group_id for share",
        )
        .bind(user)
        .bind(groups)
        .fetch_all(conn)
        .await
    }

    pub(super) async fn members(
        &mut self,
        conn: &mut PgConnection,
        group: GroupId,
        mode: Mode,
    ) -> sqlx::Result<Vec<UserId>> {
        self.reach(Step::Memberships)?;
        let query = match mode {
            Mode::Update => {
                "select user_id from group_memberships where group_id=$1 order by user_id for update"
            }
            Mode::Share => {
                "select user_id from group_memberships where group_id=$1 order by user_id for share"
            }
        };
        sqlx::query_scalar(query).bind(group).fetch_all(conn).await
    }

    pub(super) async fn grants(
        &mut self,
        conn: &mut PgConnection,
        library: LibraryId,
    ) -> sqlx::Result<()> {
        self.reach(Step::Grants)?;
        sqlx::query(
            "select api_key_id from api_key_libraries where library_id=$1 \
             order by api_key_id for update",
        )
        .bind(library)
        .execute(conn)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{LockPlan, Step};

    #[test]
    fn a_step_is_reached_again_or_after_an_earlier_one_and_never_before() {
        let mut plan = LockPlan::new();
        for step in [Step::Libraries, Step::Libraries, Step::Users, Step::Keys] {
            assert!(plan.reach(step).is_ok(), "{step:?}");
        }
        for step in [Step::Session, Step::Users, Step::Instance] {
            let refused = plan.reach(step).expect_err("a step before the keys");
            assert!(refused.to_string().contains("Keys"), "{step:?}: {refused}");
        }
        assert!(plan.reach(Step::Memberships).is_ok());
    }
}
