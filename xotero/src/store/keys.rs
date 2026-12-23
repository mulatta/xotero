use sqlx::{types::Json, Row};

use super::{Db, Tx};

use super::admin::admin_guard_with_key;
use super::audit::{append_key, AuditOutcome};
use super::caller::{AdminDenial, Candidate};
use crate::domain::{
    AccessToken, AdminAudit, ApiKeyId, CreateKey, GroupId, KeyAction, KeyLibrary, LibraryId, UserId,
};

pub async fn deny_key(
    db: Db<'_>,
    audit: &AdminAudit,
    action: KeyAction,
    key: Option<ApiKeyId>,
) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    append_key(&mut tx, audit, action, key, AuditOutcome::Denied).await?;
    tx.commit().await
}

pub struct KeyGuard {
    tx: Tx,
    audit: AdminAudit,
    user: UserId,
    target: Option<ApiKeyId>,
    target_locked: bool,
    creation: Option<CreateKey>,
}

pub async fn admin_key_guard(
    db: Db<'_>,
    caller: &AccessToken,
    audit: &mut AdminAudit,
    key: Option<ApiKeyId>,
) -> sqlx::Result<Result<KeyGuard, AdminDenial>> {
    let guard = match admin_guard_with_key(db, caller, audit, key).await? {
        Ok(guard) => guard,
        Err(denial) => return Ok(Err(denial)),
    };
    let user = audit
        .subject
        .ok_or_else(|| sqlx::Error::Protocol("key subject required".into()))?;
    Ok(Ok(KeyGuard {
        tx: guard.tx,
        audit: guard.audit,
        user,
        target: key,
        target_locked: guard.target_key_locked,
        creation: None,
    }))
}

enum Issuer<'p> {
    Caller(Candidate, &'p AccessToken),
    Key(&'p [u8; 32]),
}

pub async fn key_guard(
    db: Db<'_>,
    caller: &AccessToken,
    audit: &mut AdminAudit,
    target: Option<ApiKeyId>,
    creation: Option<CreateKey>,
) -> sqlx::Result<Result<KeyGuard, AdminDenial>> {
    let mut tx = db.begin().await?;
    let Some(candidate) = Candidate::discover(&mut tx, caller).await? else {
        return Ok(Err(AdminDenial::Unauthenticated));
    };
    let binding = (None, candidate.user(), candidate.library());
    let issuer = Issuer::Caller(candidate, caller);
    guard(tx, issuer, binding, audit, target, creation).await
}

pub async fn own_key_guard(
    db: Db<'_>,
    hash: &[u8; 32],
    audit: &mut AdminAudit,
) -> sqlx::Result<Result<KeyGuard, AdminDenial>> {
    let mut tx = db.begin().await?;
    let Some((key, principal)) = super::authenticate_api_key(&mut *tx, hash).await? else {
        return Ok(Err(AdminDenial::Unauthenticated));
    };
    let binding = (Some(key), principal.user_id, principal.library_id);
    guard(tx, Issuer::Key(hash), binding, audit, Some(key), None).await
}

async fn guard(
    mut tx: Tx,
    issuer: Issuer<'_>,
    (key, user, library): (Option<ApiKeyId>, UserId, LibraryId),
    audit: &mut AdminAudit,
    target: Option<ApiKeyId>,
    creation: Option<CreateKey>,
) -> sqlx::Result<Result<KeyGuard, AdminDenial>> {
    // Requested scopes determine a complete lock plan before taking any row
    // locks. A changed group binding is denied, never chased after a wait.
    let requested: Vec<LibraryId> = creation
        .as_ref()
        .map(|input| input.libraries.iter().map(|scope| scope.library).collect())
        .unwrap_or_default();
    type Binding = (GroupId, LibraryId, UserId);
    let groups: Vec<Binding> = sqlx::query_as(
        "select id,library_id,owner_user_id from groups where library_id=any($1) order by id",
    )
    .bind(&requested)
    .fetch_all(&mut *tx)
    .await?;
    let mut libraries = requested.clone();
    libraries.push(library);
    libraries.sort_unstable();
    libraries.dedup();
    sqlx::query("select id from library where id=any($1) order by id for share")
        .bind(&libraries)
        .fetch_all(&mut *tx)
        .await?;
    let locked_groups: Vec<Binding> = sqlx::query_as(
        "select id,library_id,owner_user_id from groups where library_id=any($1) \
         order by id for share",
    )
    .bind(&requested)
    .fetch_all(&mut *tx)
    .await?;
    if groups != locked_groups {
        return Ok(Err(AdminDenial::Unauthorized));
    }
    let mut users = vec![user];
    users.extend(groups.iter().map(|(_, _, owner)| *owner));
    users.sort_unstable();
    users.dedup();
    sqlx::query("select id from users where id=any($1) order by id for share")
        .bind(&users)
        .fetch_all(&mut *tx)
        .await?;
    let ownership = sqlx::query(
        "select user_id from personal_libraries \
         where user_id=$1 and library_id=$2 for share",
    )
    .bind(user)
    .bind(library)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    if !ownership {
        return Ok(Err(AdminDenial::Unauthenticated));
    }
    let identified = match &issuer {
        Issuer::Caller(candidate, _) => candidate.lock_identity(&mut tx).await?,
        Issuer::Key(_) => true,
    };
    if !identified {
        return Ok(Err(AdminDenial::Unauthenticated));
    }
    let mut keys: Vec<ApiKeyId> = key.into_iter().chain(target).collect();
    keys.sort_unstable();
    keys.dedup();
    let mut target_locked = false;
    for id in keys {
        let query = if target == Some(id) {
            "select id from api_keys where id=$1 for update"
        } else {
            "select id from api_keys where id=$1 for share"
        };
        let locked = sqlx::query(query)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if target == Some(id) {
            target_locked = locked;
        }
    }
    let member_of: Vec<GroupId> = groups.iter().map(|(group, _, _)| *group).collect();
    let memberships: Vec<GroupId> = sqlx::query_scalar(
        "select group_id from group_memberships \
         where user_id=$1 and group_id=any($2) order by group_id for share",
    )
    .bind(user)
    .bind(&member_of)
    .fetch_all(&mut *tx)
    .await?;
    // Session validation may itself wait, so the permission reads below are
    // fresh.
    match &issuer {
        Issuer::Caller(candidate, caller) => {
            if let Err(denial) = candidate.validate(&mut tx, caller, audit).await? {
                return Ok(Err(denial));
            }
        }
        Issuer::Key(hash) => {
            let current = super::authenticate_api_key(&mut *tx, *hash).await?;
            if !current.is_some_and(|(id, principal)| {
                Some(id) == key && principal.user_id == user && principal.library_id == library
            }) {
                return Ok(Err(AdminDenial::Unauthenticated));
            }
            audit.actor = Some(user);
        }
    }
    audit.subject = Some(user);
    if let Some(input) = &creation {
        let reachable = |requested: LibraryId| {
            requested == library
                || groups
                    .iter()
                    .any(|(group, of, _)| *of == requested && memberships.contains(group))
        };
        if !input.libraries.iter().all(|scope| reachable(scope.library)) {
            return Ok(Err(AdminDenial::Unauthorized));
        }
    }
    Ok(Ok(KeyGuard {
        tx,
        audit: audit.clone(),
        user,
        target,
        target_locked,
        creation,
    }))
}

fn rfc3339(micros: i64) -> sqlx::Result<String> {
    time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(micros) * 1000)
        .ok()
        .and_then(|at| {
            at.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .ok_or_else(|| sqlx::Error::Protocol("unformattable key time".into()))
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KeyRecord {
    id: ApiKeyId,
    name: String,
    #[cfg_attr(test, ts(type = "Timestamp"))]
    created_at: String,
    #[cfg_attr(test, ts(type = "Timestamp | null"))]
    revoked_at: Option<String>,
    #[cfg_attr(test, ts(type = "Timestamp | null"))]
    expires_at: Option<String>,
    #[cfg_attr(test, ts(type = "Timestamp | null"))]
    last_used_at: Option<String>,
    libraries: Vec<KeyLibrary>,
}

impl KeyGuard {
    pub async fn admit(self) -> sqlx::Result<()> {
        self.tx.commit().await
    }

    async fn metadata(&mut self, key: Option<ApiKeyId>) -> sqlx::Result<Vec<KeyRecord>> {
        let rows = sqlx::query(
            "select k.id,k.name,(extract(epoch from k.created_at)*1000000)::bigint as created_at, \
             (extract(epoch from k.revoked_at)*1000000)::bigint as revoked_at, \
             (extract(epoch from k.expires_at)*1000000)::bigint as expires_at, \
             (extract(epoch from k.last_used_at)*1000000)::bigint as last_used_at, \
             (select coalesce(jsonb_agg(jsonb_build_object( \
                 'library',l.library_id,'write',l.write,'files',l.files) order by l.library_id), \
                 '[]') from api_key_libraries l where l.api_key_id=k.id) as libraries \
             from api_keys k \
             where k.user_id=$1 and ($2::uuid is null or k.id=$2) order by k.created_at,k.id",
        )
        .bind(self.user)
        .bind(key)
        .fetch_all(&mut *self.tx)
        .await?;
        rows.iter()
            .map(|row| {
                Ok(KeyRecord {
                    id: row.get("id"),
                    name: row.get("name"),
                    created_at: rfc3339(row.get("created_at"))?,
                    revoked_at: row
                        .get::<Option<i64>, _>("revoked_at")
                        .map(rfc3339)
                        .transpose()?,
                    expires_at: row
                        .get::<Option<i64>, _>("expires_at")
                        .map(rfc3339)
                        .transpose()?,
                    last_used_at: row
                        .get::<Option<i64>, _>("last_used_at")
                        .map(rfc3339)
                        .transpose()?,
                    libraries: row.get::<Json<_>, _>("libraries").0,
                })
            })
            .collect()
    }

    pub async fn list(mut self) -> sqlx::Result<Option<Vec<KeyRecord>>> {
        let exists: bool = sqlx::query_scalar("select exists(select 1 from users where id=$1)")
            .bind(self.user)
            .fetch_one(&mut *self.tx)
            .await?;
        let metadata = if exists {
            Some(self.metadata(None).await?)
        } else {
            None
        };
        let outcome = if exists {
            AuditOutcome::Success
        } else {
            AuditOutcome::Denied
        };
        append_key(&mut self.tx, &self.audit, KeyAction::List, None, outcome).await?;
        self.tx.commit().await?;
        Ok(metadata)
    }

    pub async fn issue(mut self, hash: &[u8; 32]) -> sqlx::Result<KeyRecord> {
        let input = self
            .creation
            .take()
            .ok_or_else(|| sqlx::Error::Protocol("validated creation required".into()))?;
        let expires_at = input
            .expiry
            .resolve(time::OffsetDateTime::now_utc())
            .map(|at| at.format(&time::format_description::well_known::Rfc3339))
            .transpose()
            .map_err(|_| sqlx::Error::Protocol("unformattable key expiry".into()))?;
        let key: ApiKeyId = sqlx::query_scalar(
            "insert into api_keys(user_id,name,token_hash,expires_at) \
             values($1,$2,$3,$4::timestamptz) returning id",
        )
        .bind(self.user)
        .bind(input.name)
        .bind(hash.as_slice())
        .bind(expires_at)
        .fetch_one(&mut *self.tx)
        .await?;
        for scope in input.libraries {
            sqlx::query(
                "insert into api_key_libraries(api_key_id,library_id,write,files) \
                 values($1,$2,$3,$4)",
            )
            .bind(key)
            .bind(scope.library)
            .bind(scope.write)
            .bind(scope.files)
            .execute(&mut *self.tx)
            .await?;
        }
        let result = self
            .metadata(Some(key))
            .await?
            .pop()
            .ok_or_else(|| sqlx::Error::Protocol("issued key missing".into()))?;
        append_key(
            &mut self.tx,
            &self.audit,
            KeyAction::Create,
            Some(key),
            AuditOutcome::Success,
        )
        .await?;
        self.tx.commit().await?;
        Ok(result)
    }

    pub async fn revoke(mut self) -> sqlx::Result<bool> {
        let key = self
            .target
            .ok_or_else(|| sqlx::Error::Protocol("key target required".into()))?;
        let revoked: Option<bool> = sqlx::query_scalar(
            "select revoked_at is not null from api_keys k where id=$1 and user_id=$2 and $3",
        )
        .bind(key)
        .bind(self.user)
        .bind(self.target_locked)
        .fetch_optional(&mut *self.tx)
        .await?;
        let outcome = match revoked {
            Some(false) => {
                sqlx::query("update api_keys set revoked_at=clock_timestamp() where id=$1")
                    .bind(key)
                    .execute(&mut *self.tx)
                    .await?;
                AuditOutcome::Success
            }
            Some(true) => AuditOutcome::Noop,
            None => AuditOutcome::Denied,
        };
        append_key(
            &mut self.tx,
            &self.audit,
            KeyAction::Revoke,
            Some(key),
            outcome,
        )
        .await?;
        self.tx.commit().await?;
        Ok(revoked.is_some())
    }
}
