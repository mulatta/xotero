use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::domain::{ApiKeyId, Credential, LibraryId, NewAccount, Permissions, Principal, UserId};
use crate::password::PasswordHash;

pub(super) fn principal_from_row(row: &PgRow) -> sqlx::Result<Principal> {
    let raw_user_id = row.get::<i64, _>("user_id");
    let user_id = UserId::new(raw_user_id)
        .ok_or_else(|| sqlx::Error::Protocol(format!("invalid user ID {raw_user_id}")))?;
    let raw_library_id = row.get::<i64, _>("library_id");
    let library_id = LibraryId::new(raw_library_id)
        .ok_or_else(|| sqlx::Error::Protocol(format!("invalid library ID {raw_library_id}")))?;
    Ok(Principal {
        user_id,
        username: row.get("username"),
        display_name: row.get("display_name"),
        library_id,
    })
}

pub(super) async fn create_personal_account(
    connection: &mut sqlx::PgConnection,
    input: impl Into<NewAccount>,
) -> sqlx::Result<(i64, i64)> {
    let NewAccount {
        username,
        display_name,
        credential,
    } = input.into();
    let password_hash = match &credential {
        Credential::Password(hash) => Some(hash.as_str()),
        Credential::External(_) => None,
    };
    let library: i64 =
        sqlx::query_scalar("insert into library(version,kind) values(0,'personal') returning id")
            .fetch_one(&mut *connection)
            .await?;
    let user: i64 = sqlx::query_scalar(
        "insert into users(username,display_name,password_hash) values($1,$2,$3) returning id",
    )
    .bind(username)
    .bind(display_name)
    .bind(password_hash)
    .fetch_one(&mut *connection)
    .await?;
    sqlx::query("insert into personal_libraries(user_id,library_id) values($1,$2)")
        .bind(user)
        .bind(library)
        .execute(&mut *connection)
        .await?;
    if let Credential::External(identity) = credential {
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
    let (id, _) = create_personal_account(&mut tx, input).await?;
    let user_id =
        UserId::new(id).ok_or_else(|| sqlx::Error::Protocol("invalid generated user ID".into()))?;
    sqlx::query("insert into instance_admins(user_id) values($1)")
        .bind(user_id.get())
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
    let id: Option<i64> = sqlx::query_scalar(
        "update users set password_hash=$2, failed_logins=0, locked_until=null \
         where lower(username)=lower($1) returning id",
    )
    .bind(username)
    .bind(hash.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    let Some(id) = id else {
        return Ok(None);
    };
    let user_id =
        UserId::new(id).ok_or_else(|| sqlx::Error::Protocol(format!("invalid user ID {id}")))?;
    sqlx::query(
        "update sessions set revoked_at=clock_timestamp() where user_id=$1 and revoked_at is null",
    )
    .bind(user_id.get())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "select xotero_append_audit(null,$1,'authority.set-password',\
         'success',gen_random_uuid())",
    )
    .bind(user_id.get())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(user_id))
}

pub async fn recovery_principal<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    user_id: UserId,
) -> sqlx::Result<Option<Principal>> {
    let row = sqlx::query(
        "select u.id as user_id, u.username, u.display_name, pl.library_id \
         from users u \
         join personal_libraries pl on pl.user_id = u.id \
         join library l on l.id = pl.library_id and l.kind = pl.library_kind \
         where u.id = $1 and u.disabled_at is null and l.kind = 'personal'",
    )
    .bind(user_id.get())
    .fetch_optional(executor)
    .await?;
    row.as_ref().map(principal_from_row).transpose()
}

pub(super) const LIVE_KEY: &str =
    "k.revoked_at is null and (k.expires_at is null or k.expires_at>clock_timestamp())";

pub async fn authenticate_api_key<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    token_hash: &[u8],
) -> sqlx::Result<Option<(ApiKeyId, Principal, Permissions)>> {
    let row = sqlx::query(&format!(
        "select k.id as api_key_id, u.id as user_id, u.username, u.display_name, pl.library_id, \
                p.library, p.notes, p.write, p.files \
         from api_keys k \
         join users u on u.id = k.user_id \
         join personal_libraries pl on pl.user_id = u.id \
         join library l on l.id = pl.library_id and l.kind = pl.library_kind \
         join api_key_user_permissions p on p.api_key_id = k.id \
         where k.token_hash = $1 and {LIVE_KEY} \
           and u.disabled_at is null and l.kind = 'personal'",
    ))
    .bind(token_hash)
    .fetch_optional(executor)
    .await?;
    row.as_ref()
        .map(|row| {
            let raw_api_key_id = row.get::<i64, _>("api_key_id");
            let api_key_id = ApiKeyId::new(raw_api_key_id).ok_or_else(|| {
                sqlx::Error::Protocol(format!("invalid API key ID {raw_api_key_id}"))
            })?;
            Ok((
                api_key_id,
                principal_from_row(row)?,
                Permissions {
                    library: row.get("library"),
                    notes: row.get("notes"),
                    write: row.get("write"),
                    files: row.get("files"),
                },
            ))
        })
        .transpose()
}
