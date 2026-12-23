use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};

use super::audit::{append_group, AuditOutcome};
use super::caller::{AdminDenial, Candidate};
use super::handle::WriterTurn;
use super::{Db, Listing, Tx};
use crate::domain::{
    AccessToken, AdminAudit, GroupAction, GroupChanges, GroupId, GroupTarget, LibraryId, UserId,
};
use crate::http::routes::Needs;
use crate::limits::MAX_GROUPS;

pub enum GroupDenial {
    Unauthenticated,
    Unauthorized,
    Missing,
    Conflict,
    Stale,
    TooMany,
}

impl From<AdminDenial> for GroupDenial {
    fn from(value: AdminDenial) -> Self {
        match value {
            AdminDenial::Unauthenticated => Self::Unauthenticated,
            AdminDenial::Unauthorized => Self::Unauthorized,
        }
    }
}

struct Binding {
    id: GroupId,
    library: LibraryId,
    owner: UserId,
    membership: bool,
}

/// A live transaction, not an actor-ID capability. Its complete lock plan is
/// fixed before taking positive authority rows, including list membership.
pub struct GroupGuard {
    tx: Tx,
    audit: AdminAudit,
    target: GroupTarget,
    session: Candidate,
    groups: Vec<Binding>,
    role_locked: bool,
}

pub async fn deny_group(db: Db<'_>, audit: &AdminAudit, target: GroupTarget) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    append_group(&mut tx, audit, target, AuditOutcome::Denied).await?;
    tx.commit().await
}

async fn group_turn(
    db: Db<'_>,
    caller: &AccessToken,
    group: GroupId,
) -> sqlx::Result<Option<WriterTurn>> {
    let mut conn = db.acquire().await?;
    let Some(session) = Candidate::discover(&mut conn, caller).await? else {
        return Ok(None);
    };
    let library: Option<LibraryId> =
        sqlx::query_scalar("select library_id from groups where id=$1")
            .bind(group)
            .fetch_optional(&mut *conn)
            .await?;
    drop(conn);
    let Some(library) = library else {
        return Ok(None);
    };
    db.store().turn(library, session.user()).await.map(Some)
}

pub async fn group_guard(
    db: Db<'_>,
    caller: &AccessToken,
    audit: &mut AdminAudit,
    mut target: GroupTarget,
) -> sqlx::Result<Result<GroupGuard, GroupDenial>> {
    let turn = match target.id.filter(|_| target.action.mutation()) {
        Some(group) => group_turn(db, caller, group).await?,
        None => None,
    };
    let mut tx = match turn {
        Some(turn) => db.store().begin_turn(turn).await?,
        None => db.begin().await?,
    };
    let Some(session) = Candidate::discover(&mut tx, caller).await? else {
        append_group(&mut tx, audit, target, AuditOutcome::Denied).await?;
        tx.commit().await?;
        return Ok(Err(GroupDenial::Unauthenticated));
    };
    if matches!(target.action, GroupAction::Create) && !target.admin {
        target.owner = Some(session.user());
    }
    let groups: Vec<Binding> = sqlx::query(
        "select id,library_id,owner_user_id from groups g where \
         ($1::uuid is not null and id=$1) or \
         ($2 and ($3 or exists(select 1 from group_memberships m \
                              where m.group_id=g.id and m.user_id=$4))) order by id limit $5",
    )
    .bind(target.id)
    .bind(matches!(target.action, GroupAction::List))
    .bind(target.admin)
    .bind(session.user())
    .bind(MAX_GROUPS as i64 + 1)
    .map(|row: PgRow| Binding {
        id: row.get("id"),
        library: row.get("library_id"),
        owner: row.get("owner_user_id"),
        membership: false,
    })
    .fetch_all(&mut *tx)
    .await?;
    if groups.len() > MAX_GROUPS {
        return Ok(Err(GroupDenial::TooMany));
    }
    let mut libraries = vec![session.library()];
    libraries.extend(groups.iter().map(|g| g.library));
    libraries.sort_unstable();
    libraries.dedup();
    let mut complete = true;
    for library in libraries {
        let query = if target.action.mutation() && groups.iter().any(|g| g.library == library) {
            "select id from library where id=$1 for update"
        } else {
            "select id from library where id=$1 for share"
        };
        complete &= sqlx::query(query)
            .bind(library)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
    }
    for group in &groups {
        let query = if target.action.mutation() {
            "select library_id,owner_user_id from groups where id=$1 for update"
        } else {
            "select library_id,owner_user_id from groups where id=$1 for share"
        };
        let locked = sqlx::query(query)
            .bind(group.id)
            .fetch_optional(&mut *tx)
            .await?;
        complete &= locked.is_some_and(|row| {
            row.get::<LibraryId, _>("library_id") == group.library
                && row.get::<UserId, _>("owner_user_id") == group.owner
        });
    }
    let mut users = vec![session.user()];
    users.extend(groups.iter().map(|g| g.owner));
    users.extend(target.owner);
    users.extend(target.member);
    users.sort_unstable();
    users.dedup();
    // Missing requested owners are handled as404 after authenticating. Missing
    // actor/group owners cannot contribute positive evidence.
    let locked_users: Vec<UserId> =
        sqlx::query_scalar("select id from users where id=any($1) order by id for share")
            .bind(&users)
            .fetch_all(&mut *tx)
            .await?;
    complete &= locked_users.contains(&session.user())
        && groups.iter().all(|g| locked_users.contains(&g.owner));
    let role_locked = if target.admin {
        sqlx::query("select user_id from instance_admins where user_id=$1 for share")
            .bind(session.user())
            .fetch_optional(&mut *tx)
            .await?
            .is_some()
    } else {
        false
    };
    let mapping = sqlx::query(
        "select user_id from personal_libraries where user_id=$1 and library_id=$2 for share",
    )
    .bind(session.user())
    .bind(session.library())
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    let identity = session.lock_identity(&mut tx).await?;
    let mut guard = GroupGuard {
        tx,
        audit: audit.clone(),
        target,
        session,
        groups,
        role_locked,
    };
    for group in &mut guard.groups {
        let query = if matches!(
            target.action,
            GroupAction::Delete
                | GroupAction::SetMember
                | GroupAction::RemoveMember
                | GroupAction::TransferOwner
        ) {
            "select user_id from group_memberships where group_id=$1 order by user_id for update"
        } else {
            "select user_id from group_memberships where group_id=$1 order by user_id for share"
        };
        let members: Vec<UserId> = sqlx::query_scalar(query)
            .bind(group.id)
            .fetch_all(&mut *guard.tx)
            .await?;
        group.membership = members.contains(&guard.session.user());
        complete &= members.contains(&group.owner);
    }
    if matches!(target.action, GroupAction::Delete) {
        for group in &guard.groups {
            sqlx::query(
                "select api_key_id from api_key_libraries where library_id=$1 \
                 order by api_key_id for update",
            )
            .bind(group.library)
            .execute(&mut *guard.tx)
            .await?;
        }
    }
    let session_result = guard
        .session
        .validate(&mut guard.tx, caller, &mut guard.audit)
        .await?;
    audit.actor = guard.audit.actor;
    let result = if !mapping || !identity {
        Err(GroupDenial::Unauthenticated)
    } else if let Err(denial) = session_result {
        Err(denial.into())
    } else if !complete {
        Err(GroupDenial::Conflict)
    } else if target
        .owner
        .or(target.member)
        .is_some_and(|owner| !locked_users.contains(&owner))
    {
        Err(GroupDenial::Missing)
    } else {
        guard.authorized().await?
    };
    if let Err(denial) = result {
        guard.finish(AuditOutcome::Denied).await?;
        return Ok(Err(denial));
    }
    Ok(Ok(guard))
}

fn role_allows(needs: Needs, role: Option<&str>) -> bool {
    match needs {
        Needs::Member => role.is_some(),
        Needs::Manager => matches!(role, Some("owner" | "admin")),
        Needs::Owner => role == Some("owner"),
        Needs::Nothing
        | Needs::SignedIn
        | Needs::Reach
        | Needs::Files
        | Needs::Commands
        | Needs::WriteFiles => false,
    }
}

pub async fn group_allows(
    conn: &mut PgConnection,
    user: UserId,
    group: Option<GroupId>,
    needs: Needs,
) -> sqlx::Result<bool> {
    let role: Option<String> =
        sqlx::query_scalar("select role from group_memberships where group_id=$1 and user_id=$2")
            .bind(group)
            .bind(user)
            .fetch_optional(conn)
            .await?;
    Ok(role_allows(needs, role.as_deref()))
}

impl GroupGuard {
    async fn authorized(&mut self) -> sqlx::Result<Result<(), GroupDenial>> {
        if self.target.admin && !self.role_locked {
            return Ok(Err(GroupDenial::Unauthorized));
        }
        if self.target.id.is_some() && self.groups.is_empty() {
            return Ok(Err(GroupDenial::Missing));
        }
        if let Some(owner) = self.target.owner.or(self
            .target
            .member
            .filter(|_| matches!(self.target.action, GroupAction::SetMember)))
        {
            let enabled: Option<bool> =
                sqlx::query_scalar("select disabled_at is null from users where id=$1")
                    .bind(owner)
                    .fetch_optional(&mut *self.tx)
                    .await?;
            match enabled {
                None => return Ok(Err(GroupDenial::Missing)),
                Some(false) => return Ok(Err(GroupDenial::Conflict)),
                Some(true) => {}
            }
        }
        for group in &self.groups {
            let current = sqlx::query(
                "select g.version,g.library_id,g.owner_user_id,u.disabled_at is null as enabled, \
                 (select role from group_memberships where group_id=g.id and user_id=$2) as role \
                 from groups g join users u on u.id=g.owner_user_id where g.id=$1",
            )
            .bind(group.id)
            .bind(self.session.user())
            .fetch_optional(&mut *self.tx)
            .await?;
            let Some(current) = current else {
                return Ok(Err(GroupDenial::Missing));
            };
            if current.get::<LibraryId, _>("library_id") != group.library
                || current.get::<UserId, _>("owner_user_id") != group.owner
                || !current.get::<bool, _>("enabled")
            {
                return Ok(Err(GroupDenial::Conflict));
            }
            if !self.target.admin {
                let role: Option<String> = current.get("role");
                let allowed = group.membership
                    && match self.target.needs {
                        Needs::Nothing => {
                            matches!(self.target.action, GroupAction::List) && role.is_some()
                        }
                        needs => role_allows(needs, role.as_deref()),
                    };
                if !allowed {
                    return Ok(Err(GroupDenial::Unauthorized));
                }
            }
            if self
                .target
                .expected
                .is_some_and(|expected| expected != current.get::<i64, _>("version"))
            {
                return Ok(Err(GroupDenial::Stale));
            }
            if self
                .target
                .member
                .is_some_and(|member| member == group.owner)
            {
                return Ok(Err(GroupDenial::Conflict));
            }
            if matches!(self.target.action, GroupAction::TransferOwner) {
                if let Some(owner) = self.target.owner {
                    let member: bool = sqlx::query_scalar(
                        "select exists(select 1 from group_memberships where group_id=$1 and user_id=$2)",
                    )
                    .bind(group.id)
                    .bind(owner)
                    .fetch_one(&mut *self.tx)
                    .await?;
                    if !member {
                        return Ok(Err(GroupDenial::Conflict));
                    }
                }
            }
        }
        Ok(Ok(()))
    }

    async fn finish(mut self, outcome: AuditOutcome) -> sqlx::Result<()> {
        append_group(&mut self.tx, &self.audit, self.target, outcome).await?;
        self.tx.commit().await
    }

    pub async fn admit(self) -> sqlx::Result<()> {
        self.tx.commit().await
    }

    async fn metadata(&mut self, mut each: impl FnMut(Value) + Send) -> sqlx::Result<()> {
        let ids: Vec<_> = self.groups.iter().map(|g| g.id).collect();
        sqlx::query(
            "select jsonb_build_object('groupID',id,'libraryID',library_id, \
             'ownerUserID',owner_user_id,'version',version,'name',name, \
             'description',description,'url',url,'libraryEditing',library_editing, \
             'fileEditing',file_editing) from groups where id=any($1) \
             order by created_at,id",
        )
        .bind(ids)
        .map(|row: PgRow| each(row.get(0)))
        .fetch_all(&mut *self.tx)
        .await?;
        Ok(())
    }

    pub async fn read(mut self) -> sqlx::Result<Option<Value>> {
        let mut found = None;
        self.metadata(|group| found = Some(group)).await?;
        self.finish(AuditOutcome::Success).await?;
        Ok(found)
    }

    pub async fn list(mut self) -> sqlx::Result<Listing> {
        let mut groups = Listing::new();
        self.metadata(|group| groups.add(&group)).await?;
        self.finish(AuditOutcome::Success).await?;
        Ok(groups)
    }

    pub async fn mutate(
        mut self,
        caller: &AccessToken,
        changes: GroupChanges,
    ) -> sqlx::Result<Result<Option<Value>, GroupDenial>> {
        let mut file_keys = Vec::<String>::new();
        if matches!(self.target.action, GroupAction::Delete) {
            let group = &self.groups[0];
            match super::files::lock_library_files(&mut self.tx, group.library).await? {
                Some(keys) => file_keys = keys,
                None => {
                    self.finish(AuditOutcome::Denied).await?;
                    return Ok(Err(GroupDenial::TooMany));
                }
            }
        }
        // Expiry is time-sensitive even when all durable rows are locked.
        // This method requests no earlier lock after the object/blob set.
        if let Err(denial) = self
            .session
            .validate(&mut self.tx, caller, &mut self.audit)
            .await?
        {
            self.finish(AuditOutcome::Denied).await?;
            return Ok(Err(denial.into()));
        }
        if let Err(denial) = self.authorized().await? {
            self.finish(AuditOutcome::Denied).await?;
            return Ok(Err(denial));
        }
        sqlx::query("savepoint group_mutation")
            .execute(&mut *self.tx)
            .await?;
        let (result, outcome) = match self.apply(changes, &file_keys).await {
            Ok(result) => result,
            Err(sqlx::Error::Database(error))
                if matches!(
                    error.code().as_deref(),
                    Some("23503" | "23505" | "23514" | "22003")
                ) =>
            {
                sqlx::query("rollback to savepoint group_mutation")
                    .execute(&mut *self.tx)
                    .await?;
                self.finish(AuditOutcome::Denied).await?;
                return Ok(Err(GroupDenial::Conflict));
            }
            Err(error) => return Err(error),
        };
        // Allocation may wait on an explicit-ID uniqueness contender. New rows
        // remain private until this final clock-sensitive proof and audit commit.
        if matches!(
            self.target.action,
            GroupAction::Create
                | GroupAction::SetMember
                | GroupAction::RemoveMember
                | GroupAction::TransferOwner
        ) {
            if let Err(denial) = self
                .session
                .validate(&mut self.tx, caller, &mut self.audit)
                .await?
            {
                sqlx::query("rollback to savepoint group_mutation")
                    .execute(&mut *self.tx)
                    .await?;
                if matches!(self.target.action, GroupAction::Create) {
                    self.target.id = None;
                }
                self.finish(AuditOutcome::Denied).await?;
                return Ok(Err(denial.into()));
            }
        }
        self.finish(outcome).await?;
        Ok(Ok(result))
    }

    async fn apply(
        &mut self,
        changes: GroupChanges,
        file_keys: &[String],
    ) -> sqlx::Result<(Option<Value>, AuditOutcome)> {
        Ok(match self.target.action {
            GroupAction::Create => {
                let owner = self
                    .target
                    .owner
                    .ok_or_else(|| sqlx::Error::Protocol("group creation owner required".into()))?;
                let library: LibraryId =
                    sqlx::query_scalar("insert into library(kind) values('group') returning id")
                        .fetch_one(&mut *self.tx)
                        .await?;
                let group: GroupId = sqlx::query_scalar(
                    "insert into groups(library_id,owner_user_id,name,description,url, \
                     library_editing,file_editing) values($1,$2,$3,coalesce($4,''), \
                     coalesce($5,''),coalesce($6,'members'),coalesce($7,'members')) \
                     returning id",
                )
                .bind(library)
                .bind(owner)
                .bind(&changes.name)
                .bind(&changes.description)
                .bind(&changes.url)
                .bind(&changes.library_editing)
                .bind(&changes.file_editing)
                .fetch_one(&mut *self.tx)
                .await?;
                sqlx::query(
                    "insert into group_memberships(group_id,user_id,role) values($1,$2,'owner')",
                )
                .bind(group)
                .bind(owner)
                .execute(&mut *self.tx)
                .await?;
                self.target.id = Some(group);
                (
                    Some(json!({"groupID":group,"libraryID":library})),
                    AuditOutcome::Success,
                )
            }
            GroupAction::Update => {
                let changed = sqlx::query(
                    "update groups set name=coalesce($2,name),description=coalesce($3,description), \
                     url=coalesce($4,url),library_editing=coalesce($5,library_editing), \
                     file_editing=coalesce($6,file_editing),version=version+1, \
                     updated_at=clock_timestamp() where id=$1 and \
                     (name,description,url,library_editing,file_editing) is distinct from \
                     (coalesce($2,name),coalesce($3,description),coalesce($4,url), \
                      coalesce($5,library_editing),coalesce($6,file_editing))",
                )
                .bind(self.target.id)
                .bind(changes.name)
                .bind(changes.description)
                .bind(changes.url)
                .bind(changes.library_editing)
                .bind(changes.file_editing)
                .execute(&mut *self.tx)
                .await?
                .rows_affected();
                (
                    None,
                    if changed == 0 {
                        AuditOutcome::Noop
                    } else {
                        AuditOutcome::Success
                    },
                )
            }
            GroupAction::Delete => {
                let group = &self.groups[0];
                let library = group.library;
                super::files::remove_library_files(&mut self.tx, library, file_keys).await?;
                sqlx::query("delete from groups where id=$1")
                    .bind(group.id)
                    .execute(&mut *self.tx)
                    .await?;
                sqlx::query("delete from library where id=$1")
                    .bind(library)
                    .execute(&mut *self.tx)
                    .await?;
                (None, AuditOutcome::Success)
            }
            GroupAction::SetMember | GroupAction::RemoveMember | GroupAction::TransferOwner => {
                let group = &self.groups[0];
                let changed = match self.target.action {
                    GroupAction::SetMember => {
                        let role = self.target.role.ok_or_else(|| {
                            sqlx::Error::Protocol("membership role required".into())
                        })?;
                        sqlx::query(
                            "insert into group_memberships(group_id,user_id,role) values($1,$2,$3) \
                             on conflict(group_id,user_id) do update set role=excluded.role \
                             where group_memberships.role is distinct from excluded.role",
                        )
                        .bind(group.id)
                        .bind(self.target.member)
                        .bind(role.as_str())
                        .execute(&mut *self.tx)
                        .await?
                        .rows_affected() != 0
                    }
                    GroupAction::RemoveMember => {
                        sqlx::query(
                            "delete from group_memberships where group_id=$1 and user_id=$2",
                        )
                        .bind(group.id)
                        .bind(self.target.member)
                        .execute(&mut *self.tx)
                        .await?
                        .rows_affected()
                            != 0
                    }
                    GroupAction::TransferOwner => {
                        let owner = self.target.owner.ok_or_else(|| {
                            sqlx::Error::Protocol("transfer owner required".into())
                        })?;
                        if owner == group.owner {
                            false
                        } else {
                            // The one-owner index is immediate; the owner FK is
                            // deferred. Demote before promotion, in one transaction.
                            sqlx::query(
                                "update group_memberships set role='admin' where group_id=$1 and user_id=$2",
                            )
                            .bind(group.id)
                            .bind(group.owner)
                            .execute(&mut *self.tx)
                            .await?;
                            sqlx::query(
                                "update group_memberships set role='owner' where group_id=$1 and user_id=$2",
                            )
                            .bind(group.id)
                            .bind(owner)
                            .execute(&mut *self.tx)
                            .await?;
                            sqlx::query("update groups set owner_user_id=$2 where id=$1")
                                .bind(group.id)
                                .bind(owner)
                                .execute(&mut *self.tx)
                                .await?;
                            true
                        }
                    }
                    GroupAction::List
                    | GroupAction::Read
                    | GroupAction::Create
                    | GroupAction::Update
                    | GroupAction::Delete => {
                        return Err(sqlx::Error::Protocol("unexpected transition".into()));
                    }
                };
                if changed {
                    sqlx::query(
                        "update groups set version=version+1,updated_at=clock_timestamp() where id=$1",
                    )
                    .bind(group.id)
                    .execute(&mut *self.tx)
                    .await?;
                }
                (
                    None,
                    if changed {
                        AuditOutcome::Success
                    } else {
                        AuditOutcome::Noop
                    },
                )
            }
            GroupAction::List | GroupAction::Read => {
                return Err(sqlx::Error::Protocol("unexpected group mutation".into()));
            }
        })
    }
}
