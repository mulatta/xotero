use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};

use super::audit::{append_group, AuditOutcome};
use super::caller::{AdminDenial, Candidate};
use super::handle::WriterTurn;
use super::lock_plan::{LockPlan, Mode};
use super::{Db, Listing, Tx};
use crate::domain::{
    AccessToken, AdminAudit, GroupAction, GroupChanges, GroupId, GroupTarget, LibraryId, Role,
    UserId,
};
use crate::http::routes::Needs;
use crate::limits::MAX_GROUPS;
use crate::sync::parse::Print;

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

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Member {
    #[serde(rename = "userID")]
    user_id: UserId,
    #[serde(rename = "displayName")]
    display_name: String,
    role: Role,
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
    .try_map(|row: PgRow| {
        Ok(Binding {
            id: row.try_get("id")?,
            library: row.try_get("library_id")?,
            owner: row.try_get("owner_user_id")?,
            membership: false,
        })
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
    let mut plan = LockPlan::new();
    let changes = target.action.mutation();
    for library in libraries {
        let changed = changes && groups.iter().any(|g| g.library == library);
        complete &= plan
            .library(&mut tx, library, Mode::update_if(changed))
            .await?;
    }
    for group in &groups {
        let locked = plan
            .group(&mut tx, group.id, Mode::update_if(changes))
            .await?;
        complete &= locked == Some((group.library, group.owner));
    }
    let mut users = vec![session.user()];
    users.extend(groups.iter().map(|g| g.owner));
    users.extend(target.owner);
    users.extend(target.member);
    users.sort_unstable();
    users.dedup();
    // Missing requested owners are handled as404 after authenticating. Missing
    // actor/group owners cannot contribute positive evidence.
    let locked_users = plan.users(&mut tx, &users).await?;
    complete &= locked_users.contains(&session.user())
        && groups.iter().all(|g| locked_users.contains(&g.owner));
    let role_locked = target.admin && plan.administrator(&mut tx, session.user()).await?;
    let mapping = plan
        .ownership(&mut tx, session.user(), session.library())
        .await?;
    let identity = plan.session(&mut tx, &session).await?;
    let mut guard = GroupGuard {
        tx,
        audit: audit.clone(),
        target,
        session,
        groups,
        role_locked,
    };
    let members_change = matches!(
        target.action,
        GroupAction::Delete
            | GroupAction::SetMember
            | GroupAction::RemoveMember
            | GroupAction::TransferOwner
    );
    for group in &mut guard.groups {
        let members = plan
            .members(&mut guard.tx, group.id, Mode::update_if(members_change))
            .await?;
        group.membership = members.contains(&guard.session.user());
        complete &= members.contains(&group.owner);
    }
    if matches!(target.action, GroupAction::Delete) {
        for group in &guard.groups {
            plan.grants(&mut guard.tx, group.library).await?;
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

fn role_allows(needs: Needs, role: Option<Role>, on_self: bool) -> bool {
    match needs {
        Needs::Member => role.is_some(),
        Needs::Manager => matches!(role, Some(Role::Owner | Role::Admin)),
        Needs::Owner => role == Some(Role::Owner),
        Needs::OwnerOrSelf => role == Some(Role::Owner) || (role.is_some() && on_self),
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
    member: Option<UserId>,
    needs: Needs,
) -> sqlx::Result<bool> {
    let role: Option<Role> =
        sqlx::query_scalar("select role from group_memberships where group_id=$1 and user_id=$2")
            .bind(group)
            .bind(user)
            .fetch_optional(conn)
            .await?;
    Ok(role_allows(needs, role, member == Some(user)))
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
            if current.try_get::<LibraryId, _>("library_id")? != group.library
                || current.try_get::<UserId, _>("owner_user_id")? != group.owner
                || !current.try_get::<bool, _>("enabled")?
            {
                return Ok(Err(GroupDenial::Conflict));
            }
            if !self.target.admin {
                let role: Option<Role> = current.try_get("role")?;
                let on_self = self.target.member == Some(self.session.user());
                let allowed = group.membership
                    && match self.target.needs {
                        Needs::Nothing => {
                            matches!(self.target.action, GroupAction::List) && role.is_some()
                        }
                        needs => role_allows(needs, role, on_self),
                    };
                if !allowed {
                    return Ok(Err(match self.target.action {
                        GroupAction::ListMembers => GroupDenial::Missing,
                        _ => GroupDenial::Unauthorized,
                    }));
                }
            }
            if let Some(expected) = self.target.expected {
                if expected != current.try_get::<i64, _>("version")? {
                    return Ok(Err(GroupDenial::Stale));
                }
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
        .try_map(|row: PgRow| {
            each(row.try_get(0)?);
            Ok(())
        })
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

    pub async fn members(mut self) -> sqlx::Result<Listing> {
        let mut members = Listing::new();
        sqlx::query(
            "select m.user_id,u.display_name,m.role from group_memberships m \
             join users u on u.id=m.user_id where m.group_id=$1 order by m.created_at,m.user_id",
        )
        .bind(self.target.id)
        .try_map(|row: PgRow| {
            members.add(&Member {
                user_id: row.try_get("user_id")?,
                display_name: row.try_get("display_name")?,
                role: row.try_get("role")?,
            });
            Ok(())
        })
        .fetch_all(&mut *self.tx)
        .await?;
        self.finish(AuditOutcome::Success).await?;
        Ok(members)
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
            Ok(Some(result)) => result,
            Ok(None) => return self.conflict().await,
            Err(sqlx::Error::Database(error))
                if matches!(
                    error.code().as_deref(),
                    Some("23503" | "23505" | "23514" | "22003")
                ) =>
            {
                return self.conflict().await;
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

    async fn conflict<T>(mut self) -> sqlx::Result<Result<T, GroupDenial>> {
        sqlx::query("rollback to savepoint group_mutation")
            .execute(&mut *self.tx)
            .await?;
        self.finish(AuditOutcome::Denied).await?;
        Ok(Err(GroupDenial::Conflict))
    }

    async fn create(
        &mut self,
        changes: &GroupChanges,
    ) -> sqlx::Result<Option<(LibraryId, AuditOutcome)>> {
        let (Some(group), Some(owner)) = (self.target.created, self.target.owner) else {
            return Err(sqlx::Error::Protocol(
                "group creation needs an id and an owner".into(),
            ));
        };
        let fingerprint = fingerprint(changes, owner);
        let first = sqlx::query(
            "insert into group_creations(group_id,account_id,fingerprint) values($1,$2,$3) \
             on conflict(group_id) do nothing",
        )
        .bind(group)
        .bind(self.session.user())
        .bind(fingerprint)
        .execute(&mut *self.tx)
        .await?
        .rows_affected()
            != 0;
        if !first {
            let made: Option<LibraryId> = sqlx::query_scalar(
                "select g.library_id from group_creations c join groups g on g.id=c.group_id \
                 where c.group_id=$1 and c.account_id=$2 and c.fingerprint=$3",
            )
            .bind(group)
            .bind(self.session.user())
            .bind(fingerprint)
            .fetch_optional(&mut *self.tx)
            .await?;
            return Ok(made.map(|library| (library, AuditOutcome::Noop)));
        }
        let library: LibraryId =
            sqlx::query_scalar("insert into library(kind) values('group') returning id")
                .fetch_one(&mut *self.tx)
                .await?;
        sqlx::query(
            "insert into groups(id,library_id,owner_user_id,name,description,url, \
             library_editing,file_editing) values($1,$2,$3,$4,coalesce($5,''), \
             coalesce($6,''),coalesce($7,'members'),coalesce($8,'members'))",
        )
        .bind(group)
        .bind(library)
        .bind(owner)
        .bind(&changes.name)
        .bind(&changes.description)
        .bind(&changes.url)
        .bind(&changes.library_editing)
        .bind(&changes.file_editing)
        .execute(&mut *self.tx)
        .await?;
        sqlx::query("insert into group_memberships(group_id,user_id,role) values($1,$2,'owner')")
            .bind(group)
            .bind(owner)
            .execute(&mut *self.tx)
            .await?;
        Ok(Some((library, AuditOutcome::Success)))
    }

    async fn apply(
        &mut self,
        changes: GroupChanges,
        file_keys: &[String],
    ) -> sqlx::Result<Option<(Option<Value>, AuditOutcome)>> {
        Ok(Some(match self.target.action {
            GroupAction::Create => {
                let Some((library, outcome)) = self.create(&changes).await? else {
                    return Ok(None);
                };
                let group = self.target.created;
                self.target.id = group;
                (Some(json!({"groupID":group,"libraryID":library})), outcome)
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
                    | GroupAction::ListMembers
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
            GroupAction::List | GroupAction::Read | GroupAction::ListMembers => {
                return Err(sqlx::Error::Protocol("unexpected group mutation".into()));
            }
        }))
    }
}

fn fingerprint(changes: &GroupChanges, owner: UserId) -> [u8; 16] {
    let mut print = Print::of("group");
    for text in [
        &changes.name,
        &changes.description,
        &changes.url,
        &changes.library_editing,
        &changes.file_editing,
    ] {
        print.part(text.as_deref().unwrap_or_default().as_bytes());
    }
    print.part(owner.to_string().as_bytes());
    print.done()
}
