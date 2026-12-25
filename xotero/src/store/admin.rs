use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};

use super::{Db, Listing, Tx};

use super::audit::{append_admin, AuditOutcome};
use super::caller::{AdminDenial, Candidate};
use super::lock_plan::{LockPlan, Mode};
use crate::domain::{
    AccessToken, AdminAction, AdminAudit, ApiKeyId, ExternalIdentity, SetInstanceAdmin, UpdateUser,
    UserId,
};

/// Only this constructor can produce a transaction carrying live instance
/// authority. Admission drops it before reading a body; mutation obtains a new
/// guard, keeping validation, mutation and audit in one transaction.
pub struct AdminGuard {
    pub(super) tx: Tx,
    pub(super) actor: UserId,
    pub(super) audit: AdminAudit,
    pub(super) target_key_locked: bool,
}

pub async fn admin_guard(
    db: Db<'_>,
    caller: &AccessToken,
    audit: &mut AdminAudit,
) -> sqlx::Result<Result<AdminGuard, AdminDenial>> {
    admin_guard_with_key(db, caller, audit, None).await
}

pub(super) async fn admin_guard_with_key(
    db: Db<'_>,
    caller: &AccessToken,
    audit: &mut AdminAudit,
    target_key: Option<ApiKeyId>,
) -> sqlx::Result<Result<AdminGuard, AdminDenial>> {
    let mut tx = db.begin().await?;
    let mut plan = LockPlan::new();
    plan.instance(&mut tx).await?;
    let candidate = Candidate::discover(&mut tx, caller).await?;
    let Some(candidate) = candidate else {
        return Ok(Err(AdminDenial::Unauthenticated));
    };
    plan.admin_users(&mut tx, candidate.user(), audit.subject)
        .await?;
    if !plan.session(&mut tx, &candidate).await? {
        return Ok(Err(AdminDenial::Unauthenticated));
    }
    let mut target_key_locked = false;
    if let Some(target) = target_key {
        target_key_locked = plan.key(&mut tx, target, Mode::Update).await?;
    }
    if let Err(denial) = candidate.validate(&mut tx, caller, audit).await? {
        return Ok(Err(denial));
    }
    if !administers(&mut tx, candidate.user()).await? {
        return Ok(Err(AdminDenial::Unauthorized));
    }
    Ok(Ok(AdminGuard {
        tx,
        actor: candidate.user(),
        audit: audit.clone(),
        target_key_locked,
    }))
}

pub async fn administers(conn: &mut PgConnection, user: UserId) -> sqlx::Result<bool> {
    sqlx::query_scalar("select exists(select 1 from instance_admins where user_id=$1)")
        .bind(user)
        .fetch_one(conn)
        .await
}

pub enum AdminMutation {
    Update(UpdateUser),
    Role(SetInstanceAdmin),
    Link(ExternalIdentity),
    Unlink(ExternalIdentity),
}

pub enum AdminResult {
    Changed,
    Missing,
    Conflict,
}

pub async fn admin_audit(db: Db<'_>) -> sqlx::Result<AdminAudit> {
    Ok(AdminAudit {
        request_id: sqlx::query_scalar("select gen_random_uuid()::text")
            .fetch_one(&mut *db.acquire().await?)
            .await?,
        actor: None,
        subject: None,
    })
}

pub async fn deny_admin(db: Db<'_>, action: AdminAction, audit: &AdminAudit) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    append_admin(&mut tx, (audit, action, AuditOutcome::Denied)).await?;
    tx.commit().await
}

impl AdminGuard {
    pub async fn admit(self) -> sqlx::Result<()> {
        self.tx.commit().await
    }

    pub async fn list(mut self) -> sqlx::Result<Listing> {
        let mut users = Listing::new();
        sqlx::query(
            "select u.id,u.username,u.display_name,u.disabled_at is not null as disabled, \
             p.library_id,exists(select 1 from instance_admins a where a.user_id=u.id) as admin \
             from users u left join personal_libraries p on p.user_id=u.id \
             order by u.created_at,u.id",
        )
        .try_map(|row: PgRow| {
            users.add(&json!({
                "userID":row.try_get::<UserId,_>("id")?,
                "libraryID":row.try_get::<Option<crate::domain::LibraryId>,_>("library_id")?,
                "username":row.try_get::<String,_>("username")?,
                "displayName":row.try_get::<String,_>("display_name")?,
                "disabled":row.try_get::<bool,_>("disabled")?,
                "instanceAdmin":row.try_get::<bool,_>("admin")?,
            }));
            Ok(())
        })
        .fetch_all(&mut *self.tx)
        .await?;
        self.audit(None, AdminAction::List, AuditOutcome::Success)
            .await?;
        self.tx.commit().await?;
        Ok(users)
    }

    async fn audit(
        &mut self,
        target: Option<UserId>,
        action: AdminAction,
        outcome: AuditOutcome,
    ) -> sqlx::Result<()> {
        self.audit.subject = target;
        append_admin(&mut self.tx, (&self.audit, action, outcome)).await
    }

    pub async fn mutate(
        mut self,
        target: Option<UserId>,
        mutation: AdminMutation,
    ) -> sqlx::Result<AdminResult> {
        // The invariant core already records this exact action, including
        // missing/noop/conflict. Do not append a second unlink event.
        if let AdminMutation::Unlink(identity) = mutation {
            let target =
                target.ok_or_else(|| sqlx::Error::Protocol("admin target required".into()))?;
            let outcome = self
                .reduce(target, "unlink-identity", Some(&identity))
                .await?;
            let result = match outcome.as_str() {
                "success" | "noop" => AdminResult::Changed,
                "missing" => AdminResult::Missing,
                "conflict" => AdminResult::Conflict,
                _ => return Err(sqlx::Error::Protocol("invalid authority outcome".into())),
            };
            self.tx.commit().await?;
            return Ok(result);
        }
        let action = match &mutation {
            AdminMutation::Update(_) => AdminAction::Update,
            AdminMutation::Role(_) => AdminAction::Role,
            AdminMutation::Link(_) => AdminAction::Link,
            AdminMutation::Unlink(_) => AdminAction::Unlink,
        };
        // A failed uniqueness check must roll back the mutation, but its safe
        // denial event must survive. Unexpected SQL/audit errors abort
        // the whole transaction and are never logged with failing row contents.
        sqlx::query("savepoint admin_mutation")
            .execute(&mut *self.tx)
            .await?;
        let result = self.apply(target, mutation).await;
        let (result, outcome) = match result {
            Err(sqlx::Error::Database(ref error)) if error.is_unique_violation() => {
                sqlx::query("rollback to savepoint admin_mutation")
                    .execute(&mut *self.tx)
                    .await?;
                (AdminResult::Conflict, AuditOutcome::Denied)
            }
            Err(error) => return Err(error),
            Ok(result) => result,
        };
        self.audit(target, action, outcome).await?;
        self.tx.commit().await?;
        Ok(result)
    }

    async fn apply(
        &mut self,
        target: Option<UserId>,
        mutation: AdminMutation,
    ) -> sqlx::Result<(AdminResult, AuditOutcome)> {
        let target = target.ok_or_else(|| sqlx::Error::Protocol("admin target required".into()))?;
        let row = sqlx::query(
            "select display_name,disabled_at is not null as disabled from users where id=$1",
        )
        .bind(target)
        .fetch_optional(&mut *self.tx)
        .await?;
        let Some(row) = row else {
            return Ok((AdminResult::Missing, AuditOutcome::Denied));
        };
        let name: String = row.try_get("display_name")?;
        let was_disabled: bool = row.try_get("disabled")?;
        let changed = match mutation {
            AdminMutation::Update(input) => {
                if input.disabled == Some(true) {
                    let owns: bool = sqlx::query_scalar(
                        "select exists(select 1 from groups where owner_user_id=$1)",
                    )
                    .bind(target)
                    .fetch_one(&mut *self.tx)
                    .await?;
                    if owns {
                        return Ok((AdminResult::Conflict, AuditOutcome::Denied));
                    }
                    match self.reduce(target, "disable-user", None).await?.as_str() {
                        "conflict" => return Ok((AdminResult::Conflict, AuditOutcome::Denied)),
                        "success" => self.revoke_access(target).await?,
                        _ => {}
                    }
                }
                if input.disabled == Some(false) && !self.has_sign_in_method(target).await? {
                    return Ok((AdminResult::Conflict, AuditOutcome::Denied));
                }
                let changed = input
                    .display_name
                    .as_ref()
                    .is_some_and(|wanted| wanted != &name)
                    || input
                        .disabled
                        .is_some_and(|disabled| disabled != was_disabled);
                sqlx::query(
                    "update users set display_name=coalesce($2,display_name), \
                     disabled_at=case when $3=false then null else disabled_at end where id=$1",
                )
                .bind(target)
                .bind(input.display_name)
                .bind(input.disabled)
                .execute(&mut *self.tx)
                .await?;
                changed
            }
            AdminMutation::Role(input) => {
                if input.enabled {
                    if was_disabled || !self.has_sign_in_method(target).await? {
                        return Ok((AdminResult::Conflict, AuditOutcome::Denied));
                    }
                    sqlx::query(
                        "insert into instance_admins(user_id) values($1) on conflict do nothing",
                    )
                    .bind(target)
                    .execute(&mut *self.tx)
                    .await?
                    .rows_affected()
                        != 0
                } else {
                    match self.reduce(target, "revoke-admin", None).await?.as_str() {
                        "conflict" => return Ok((AdminResult::Conflict, AuditOutcome::Denied)),
                        "success" => true,
                        "noop" => false,
                        _ => return Err(sqlx::Error::Protocol("invalid authority outcome".into())),
                    }
                }
            }
            AdminMutation::Link(identity) => {
                let mapped: Option<UserId> = sqlx::query_scalar(
                    "select user_id from external_identities where issuer=$1 and subject=$2",
                )
                .bind(&identity.issuer)
                .bind(&identity.subject)
                .fetch_optional(&mut *self.tx)
                .await?;
                match mapped {
                    Some(user) if user != target => {
                        return Ok((AdminResult::Conflict, AuditOutcome::Denied))
                    }
                    Some(_) => false,
                    None => {
                        sqlx::query("insert into external_identities(issuer,subject,user_id) values($1,$2,$3)")
                            .bind(identity.issuer).bind(identity.subject).bind(target)
                            .execute(&mut *self.tx).await?;
                        true
                    }
                }
            }
            AdminMutation::Unlink(_) => {
                return Err(sqlx::Error::Protocol("unexpected unlink".into()))
            }
        };
        Ok((
            AdminResult::Changed,
            if changed {
                AuditOutcome::Success
            } else {
                AuditOutcome::Noop
            },
        ))
    }

    async fn has_sign_in_method(&mut self, target: UserId) -> sqlx::Result<bool> {
        sqlx::query_scalar("select xotero_has_sign_in_method($1)")
            .bind(target)
            .fetch_one(&mut *self.tx)
            .await
    }

    // Key validity follows live user state, so without an explicit
    // revocation a later re-enable would revive them.
    async fn revoke_access(&mut self, target: UserId) -> sqlx::Result<()> {
        sqlx::query("delete from authorization_codes where user_id=$1")
            .bind(target)
            .execute(&mut *self.tx)
            .await?;
        sqlx::query(
            "update api_keys set revoked_at=clock_timestamp() \
             where user_id=$1 and revoked_at is null",
        )
        .bind(target)
        .execute(&mut *self.tx)
        .await?;
        sqlx::query(
            "update sessions set delete_copy=true, \
             revoked_at=coalesce(revoked_at,clock_timestamp()) \
             where user_id=$1 and remember and not delete_copy",
        )
        .bind(target)
        .execute(&mut *self.tx)
        .await?;
        Ok(())
    }

    async fn reduce(
        &mut self,
        target: UserId,
        change: &str,
        identity: Option<&ExternalIdentity>,
    ) -> sqlx::Result<String> {
        sqlx::query_scalar(
            "select xotero_change_authority($1,$2::authority_change,$3,$4,$5,$6::uuid)::text",
        )
        .bind(target)
        .bind(change)
        .bind(identity.map(|i| i.issuer.as_str()))
        .bind(identity.map(|i| i.subject.as_str()))
        .bind(self.actor)
        .bind(&self.audit.request_id)
        .fetch_one(&mut *self.tx)
        .await
    }
}
