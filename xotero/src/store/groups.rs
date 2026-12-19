use sqlx::Row;

use super::Db;

use crate::domain::{ApiKeyId, GroupId, LibraryAccess, LibraryId, Permissions, UserId};

pub struct GroupGrant {
    pub group_id: Option<GroupId>,
    pub library: bool,
    pub write: bool,
}

pub async fn api_key_group_grants(
    db: Db<'_>,
    api_key_id: ApiKeyId,
) -> sqlx::Result<Vec<GroupGrant>> {
    let rows = sqlx::query(
        "select null::bigint as group_id, library, write \
         from api_key_all_groups_permissions where api_key_id = $1 \
         union all \
         select group_id, library, write \
         from api_key_group_permissions where api_key_id = $1 \
         order by group_id nulls first",
    )
    .bind(api_key_id.get())
    .fetch_all(&mut *db.acquire().await?)
    .await?;
    rows.into_iter()
        .map(|row| {
            let group_id = row
                .get::<Option<i64>, _>("group_id")
                .map(|raw| {
                    GroupId::new(raw)
                        .ok_or_else(|| sqlx::Error::Protocol(format!("invalid group ID {raw}")))
                })
                .transpose()?;
            Ok(GroupGrant {
                group_id,
                library: row.get("library"),
                write: row.get("write"),
            })
        })
        .collect::<sqlx::Result<Vec<_>>>()
}

pub enum GroupLibraryResolution {
    Missing,
    Denied,
    Allowed(LibraryAccess),
}

pub async fn resolve_group_library<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    group_id: GroupId,
    user_id: UserId,
    api_key_id: Option<ApiKeyId>,
    static_permissions: Option<Permissions>,
) -> sqlx::Result<GroupLibraryResolution> {
    resolve_group_library_with_grants(
        executor,
        group_id,
        user_id,
        api_key_id,
        static_permissions,
        (true, true),
    )
    .await
}

pub(super) async fn resolve_group_library_with_grants<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    group_id: GroupId,
    user_id: UserId,
    api_key_id: Option<ApiKeyId>,
    static_permissions: Option<Permissions>,
    grant_rows: (bool, bool),
) -> sqlx::Result<GroupLibraryResolution> {
    let row = sqlx::query(
        "select g.library_id, g.library_editing, g.file_editing, membership.role, \
                coalesce(all_grant.library, false) as all_library, \
                coalesce(all_grant.write, false) as all_write, \
                coalesce(explicit_grant.library, false) as explicit_library, \
                coalesce(explicit_grant.write, false) as explicit_write, \
                coalesce(explicit_grant.policy_limited, false) as policy_limited \
         from groups g \
         join library l on l.id = g.library_id and l.kind = g.library_kind \
         join users owner_user \
           on owner_user.id = g.owner_user_id and owner_user.disabled_at is null \
         left join group_memberships membership \
           on membership.group_id = g.id and membership.user_id = $2 \
         left join api_key_all_groups_permissions all_grant \
           on all_grant.api_key_id = $3 and $4 \
         left join api_key_group_permissions explicit_grant \
           on explicit_grant.api_key_id = $3 and explicit_grant.group_id = g.id and $5 \
         where g.id = $1",
    )
    .bind(group_id.get())
    .bind(user_id.get())
    .bind(api_key_id.map(ApiKeyId::get))
    .bind(grant_rows.0)
    .bind(grant_rows.1)
    .fetch_optional(executor)
    .await?;
    let Some(row) = row else {
        return Ok(GroupLibraryResolution::Missing);
    };
    let Some(role) = row.get::<Option<String>, _>("role") else {
        return Ok(GroupLibraryResolution::Denied);
    };
    let static_library = static_permissions.is_some_and(|permissions| permissions.library);
    let static_write = static_permissions.is_some_and(|permissions| permissions.write);
    let all_library = static_library || row.get::<bool, _>("all_library");
    let all_write = static_write || row.get::<bool, _>("all_write");
    let explicit_library = row.get::<bool, _>("explicit_library");
    if !all_library && !explicit_library {
        return Ok(GroupLibraryResolution::Denied);
    }
    let policy_write = matches!(role.as_str(), "owner" | "admin")
        || (role == "member" && row.get::<String, _>("library_editing") == "members");
    let write = (explicit_library
        && row.get::<bool, _>("explicit_write")
        && (!row.get::<bool, _>("policy_limited") || policy_write))
        || (all_library && all_write && policy_write);
    let is_admin = matches!(role.as_str(), "owner" | "admin");
    let file_write = write
        && match row.get::<String, _>("file_editing").as_str() {
            "members" => true,
            "admins" => is_admin,
            _ => false,
        };
    let raw_library_id = row.get::<i64, _>("library_id");
    let library_id = LibraryId::new(raw_library_id).ok_or_else(|| {
        sqlx::Error::Protocol(format!("invalid group library ID {raw_library_id}"))
    })?;
    Ok(GroupLibraryResolution::Allowed(LibraryAccess {
        library_id,
        group_id: Some(group_id),
        permissions: Permissions {
            library: true,
            notes: true,
            write,
            files: true,
        },
        is_admin,
        file_write,
    }))
}
