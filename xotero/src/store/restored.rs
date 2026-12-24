use sqlx::{AssertSqlSafe, Connection, PgConnection, Row};

use super::retirements::due;
use crate::domain::{Digest, LibraryId, RecordId};
use crate::s3::PAGE;

pub async fn forget_uploads(conn: &mut PgConnection) -> sqlx::Result<()> {
    let mut tx = conn.begin().await?;
    sqlx::query("delete from uploads").execute(&mut *tx).await?;
    sqlx::query(AssertSqlSafe(format!(
        "update blob_retirements set not_before = {}, mark = null, quiet_until = null",
        due()
    )))
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

#[derive(Clone)]
pub struct Stored {
    pub digest: Digest,
    pub size: i64,
}

pub async fn stored_files(
    conn: &mut PgConnection,
    after: Option<&Stored>,
) -> sqlx::Result<Vec<Stored>> {
    let rows = sqlx::query(
        "select distinct sha256, size from files \
         where $1::text is null or (sha256, size) > ($1, $2) \
         order by sha256, size limit $3",
    )
    .bind(after.map(|stored| stored.digest.key()))
    .bind(after.map(|stored| stored.size))
    .bind(PAGE as i64)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            let digest: String = row.try_get("sha256")?;
            Ok(Stored {
                digest: Digest::parse(&digest)
                    .ok_or_else(|| sqlx::Error::Protocol("a file without a digest".into()))?,
                size: row.try_get("size")?,
            })
        })
        .collect()
}

pub struct Missing {
    pub library: LibraryId,
    pub attachment: RecordId,
    pub digest: String,
    pub cell: Option<String>,
}

pub async fn mark_files(
    conn: &mut PgConnection,
    checked: &[(Stored, bool)],
) -> sqlx::Result<Vec<Missing>> {
    let digests: Vec<&str> = checked.iter().map(|(file, _)| file.digest.key()).collect();
    let sizes: Vec<i64> = checked.iter().map(|(file, _)| file.size).collect();
    let missing: Vec<bool> = checked.iter().map(|(_, held)| !held).collect();
    sqlx::query(
        "update files f set missing = c.missing \
         from unnest($1::text[], $2::bigint[], $3::boolean[]) as c (sha256, size, missing) \
         where f.sha256 = c.sha256 and f.size = c.size and f.missing <> c.missing",
    )
    .bind(&digests)
    .bind(&sizes)
    .bind(&missing)
    .execute(&mut *conn)
    .await?;
    let rows = sqlx::query(
        "select f.library_id, f.attachment_id, f.sha256, c.value \
         from files f left join cells c on c.library_id = f.library_id \
              and c.record_id = f.attachment_id and c.field = 'file' \
         where f.missing and f.sha256 = any($1) \
         order by f.sha256, f.library_id, f.attachment_id",
    )
    .bind(&digests)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Missing {
                library: row.try_get("library_id")?,
                attachment: row.try_get("attachment_id")?,
                digest: row.try_get("sha256")?,
                cell: row.try_get("value")?,
            })
        })
        .collect()
}

pub async fn queue_unnamed(conn: &mut PgConnection, keys: &[Digest]) -> sqlx::Result<u64> {
    let keys: Vec<&str> = keys.iter().map(Digest::key).collect();
    let mut tx = conn.begin().await?;
    let unnamed: Vec<String> = sqlx::query_scalar(
        "select key from unnest($1::text[]) as key where not exists \
         (select 1 from files where sha256 = key and not missing)",
    )
    .bind(&keys)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query(AssertSqlSafe(format!(
        "insert into blob_retirements (blob_key, not_before) \
         select key, {} from unnest($1::text[]) as key on conflict (blob_key) do nothing",
        due()
    )))
    .bind(&unnamed)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(unnamed.len() as u64)
}

pub async fn end_access(conn: &mut PgConnection, passwords_too: bool) -> sqlx::Result<()> {
    let mut tx = conn.begin().await?;
    for ending in [
        "update sessions set revoked_at = clock_timestamp() where revoked_at is null",
        "update api_keys set revoked_at = clock_timestamp() where revoked_at is null",
        "delete from invitations where accepted_at is null",
        "delete from authorization_codes",
        "delete from trusted_devices",
    ] {
        sqlx::query(ending).execute(&mut *tx).await?;
    }
    if passwords_too {
        sqlx::query("update users set password_hash = null where password_hash is not null")
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await
}

pub struct Group {
    pub name: String,
    pub library: LibraryId,
    pub members: Vec<(String, String)>,
}

pub struct Roles {
    pub last_change: Option<String>,
    pub accounts: Vec<String>,
    pub administrators: Vec<String>,
    pub disabled: Vec<String>,
    pub groups: Vec<Group>,
}

pub async fn roles(conn: &mut PgConnection) -> sqlx::Result<Roles> {
    let last_change = sqlx::query_scalar(
        "select to_char(greatest( \
             (select max(occurred_at) from audit_events), \
             (select to_timestamp(max(time_ms) / 1000.0) from library where time_ms > 0) \
         ) at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
    )
    .fetch_one(&mut *conn)
    .await?;
    let named = |condition: &str| {
        AssertSqlSafe(format!(
            "select username from users u where {condition} order by lower(username)"
        ))
    };
    let accounts = sqlx::query_scalar(named("true"))
        .fetch_all(&mut *conn)
        .await?;
    let administrators = sqlx::query_scalar(named(
        "exists (select 1 from instance_admins a where a.user_id = u.id)",
    ))
    .fetch_all(&mut *conn)
    .await?;
    let disabled = sqlx::query_scalar(named("disabled_at is not null"))
        .fetch_all(&mut *conn)
        .await?;
    let rows = sqlx::query(
        "select g.name, g.library_id, \
                array_agg(u.username order by lower(u.username)) as usernames, \
                array_agg(m.role order by lower(u.username)) as roles \
         from groups g join group_memberships m on m.group_id = g.id \
         join users u on u.id = m.user_id \
         group by g.id order by g.name, g.id",
    )
    .fetch_all(conn)
    .await?;
    let groups = rows
        .iter()
        .map(|row| {
            let usernames: Vec<String> = row.try_get("usernames")?;
            let roles: Vec<String> = row.try_get("roles")?;
            Ok(Group {
                name: row.try_get("name")?,
                library: row.try_get("library_id")?,
                members: usernames.into_iter().zip(roles).collect(),
            })
        })
        .collect::<sqlx::Result<_>>()?;
    Ok(Roles {
        last_change,
        accounts,
        administrators,
        disabled,
        groups,
    })
}
