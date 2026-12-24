use sqlx::postgres::PgRow;
use sqlx::{AssertSqlSafe, Row};

use crate::domain::{ApiKeyId, LibraryId, NewAccount, Principal, UserId};
use crate::password::PasswordHash;

pub(super) fn principal_from_row(row: &PgRow) -> sqlx::Result<Principal> {
    Ok(Principal {
        user_id: row.try_get("user_id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        library_id: row.try_get("library_id")?,
    })
}

pub(super) async fn create_personal_account(
    connection: &mut sqlx::PgConnection,
    input: NewAccount,
) -> sqlx::Result<(UserId, LibraryId)> {
    let NewAccount {
        username,
        display_name,
        password,
        identity,
    } = input;
    let library: LibraryId =
        sqlx::query_scalar("insert into library(kind) values('personal') returning id")
            .fetch_one(&mut *connection)
            .await?;
    let user: UserId = sqlx::query_scalar(
        "insert into users(username,display_name,password_hash) values($1,$2,$3) returning id",
    )
    .bind(username)
    .bind(display_name)
    .bind(password.as_str())
    .fetch_one(&mut *connection)
    .await?;
    sqlx::query("insert into personal_libraries(user_id,library_id) values($1,$2)")
        .bind(user)
        .bind(library)
        .execute(&mut *connection)
        .await?;
    if let Some(identity) = identity {
        sqlx::query("insert into external_identities(issuer,subject,user_id) values($1,$2,$3)")
            .bind(identity.issuer)
            .bind(identity.subject)
            .bind(user)
            .execute(&mut *connection)
            .await?;
    }
    Ok((user, library))
}

pub async fn administrator_initialized(connection: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("select exists(select 1 from bootstrap_state where name='instance-admin')")
        .fetch_one(connection)
        .await
}

pub async fn initialize_administrator(
    connection: &mut sqlx::PgConnection,
    input: NewAccount,
) -> sqlx::Result<Option<UserId>> {
    use super::audit::append_initial_administrator;

    let mut tx = sqlx::Connection::begin(connection).await?;
    sqlx::query("select xotero_lock_instance_authority()")
        .fetch_one(&mut *tx)
        .await?;
    if administrator_initialized(&mut tx).await? {
        return Ok(None);
    }
    let (user_id, _) = create_personal_account(&mut tx, input).await?;
    sqlx::query("insert into instance_admins(user_id) values($1)")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into bootstrap_state(name) values ('identity'), ('instance-admin') on conflict do nothing",
    )
    .execute(&mut *tx)
    .await?;
    append_initial_administrator(&mut tx, user_id).await?;
    tx.commit().await?;
    Ok(Some(user_id))
}

pub async fn set_password(
    connection: &mut sqlx::PgConnection,
    username: &str,
    hash: &PasswordHash,
) -> sqlx::Result<Option<UserId>> {
    let mut tx = sqlx::Connection::begin(connection).await?;
    let user_id: Option<UserId> = sqlx::query_scalar(
        "update users set password_hash=$2, failed_logins=0, locked_until=null \
         where lower(username)=lower($1) returning id",
    )
    .bind(username)
    .bind(hash.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    let Some(user_id) = user_id else {
        return Ok(None);
    };
    sqlx::query(
        "update sessions set revoked_at=clock_timestamp() where user_id=$1 and revoked_at is null",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("delete from trusted_devices where user_id=$1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "select xotero_append_audit(null,$1,'authority.set-password',\
         'success',gen_random_uuid())",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(user_id))
}

pub(super) const LIVE_KEY: &str =
    "k.revoked_at is null and (k.expires_at is null or k.expires_at>clock_timestamp())";

const KEY_USE_SECONDS: i64 = 10 * 60;

async fn live_key<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    token_hash: &[u8],
) -> sqlx::Result<Option<PgRow>> {
    sqlx::query(AssertSqlSafe(format!(
        "select k.id as api_key_id, u.id as user_id, u.username, u.display_name, pl.library_id, \
                k.last_used_at > clock_timestamp() - $2 * interval '1 second' as noted \
         from api_keys k \
         join users u on u.id = k.user_id \
         join personal_libraries pl on pl.user_id = u.id \
         join library l on l.id = pl.library_id and l.kind = pl.library_kind \
         where k.token_hash = $1 and {LIVE_KEY} \
           and u.disabled_at is null and l.kind = 'personal'",
    )))
    .bind(token_hash)
    .bind(KEY_USE_SECONDS)
    .fetch_optional(executor)
    .await
}

fn key_from_row(row: &PgRow) -> sqlx::Result<(ApiKeyId, Principal)> {
    Ok((row.try_get("api_key_id")?, principal_from_row(row)?))
}

pub async fn authenticate_api_key<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    token_hash: &[u8],
) -> sqlx::Result<Option<(ApiKeyId, Principal)>> {
    live_key(executor, token_hash)
        .await?
        .as_ref()
        .map(key_from_row)
        .transpose()
}

pub async fn use_api_key(
    conn: &mut sqlx::PgConnection,
    token_hash: &[u8],
) -> sqlx::Result<Option<(ApiKeyId, Principal)>> {
    let Some(row) = live_key(&mut *conn, token_hash).await? else {
        return Ok(None);
    };
    let (key, principal) = key_from_row(&row)?;
    if row.try_get::<Option<bool>, _>("noted")? != Some(true) {
        let noted = sqlx::query(
            "update api_keys set last_used_at = clock_timestamp() where id = \
             (select id from api_keys where id = $1 for no key update skip locked)",
        )
        .bind(key)
        .execute(conn)
        .await;
        if let Err(error) = noted {
            tracing::warn!(%error, "note the use of an API key");
        }
    }
    Ok(Some((key, principal)))
}
