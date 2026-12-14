use sqlx::PgPool;

use super::audit::{append_invitation, InvitationAction};
use super::identity::create_personal_account;
use crate::domain::{Credential, InvitationToken, NewAccount, UserId};
use crate::password::PasswordHash;

pub struct Invited {
    pub expires_at: String,
}

pub async fn invite(
    connection: &mut sqlx::PgConnection,
    username: &str,
    display_name: &str,
    token: &InvitationToken,
) -> sqlx::Result<Option<Invited>> {
    let mut tx = sqlx::Connection::begin(connection).await?;
    sqlx::query("select xotero_lock_instance_authority()")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "delete from invitations where accepted_at is null and expires_at <= clock_timestamp()",
    )
    .execute(&mut *tx)
    .await?;
    let invited: Option<(String, String)> = sqlx::query_as(
        "insert into invitations(token_hash, username, display_name) \
         select $1, $2, $3 \
         where not exists(select 1 from users where lower(username) = lower($2)) \
         on conflict ((lower(username))) where accepted_at is null do nothing \
         returning id::text, \
                   to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
    )
    .bind(token.digest().as_slice())
    .bind(username)
    .bind(display_name)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((invitation, expires_at)) = invited else {
        return Ok(None);
    };
    append_invitation(&mut tx, InvitationAction::Invite, None, &invitation).await?;
    tx.commit().await?;
    Ok(Some(Invited { expires_at }))
}

pub async fn invitation_open(pool: &PgPool, token: &InvitationToken) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "select exists(select 1 from invitations where token_hash = $1 \
         and accepted_at is null and expires_at > clock_timestamp())",
    )
    .bind(token.digest().as_slice())
    .fetch_one(pool)
    .await
}

pub async fn accept_invitation(
    pool: &PgPool,
    token: &InvitationToken,
    password: PasswordHash,
) -> sqlx::Result<Option<UserId>> {
    let mut tx = pool.begin().await?;
    sqlx::query("select xotero_lock_instance_authority()")
        .execute(&mut *tx)
        .await?;
    let claimed: Option<(String, String, String)> = sqlx::query_as(
        "update invitations set accepted_at = statement_timestamp() \
         where token_hash = $1 and accepted_at is null and expires_at > statement_timestamp() \
         returning id::text, username, display_name",
    )
    .bind(token.digest().as_slice())
    .fetch_optional(&mut *tx)
    .await?;
    let Some((invitation, username, display_name)) = claimed else {
        return Ok(None);
    };
    let (user, _) = create_personal_account(
        &mut tx,
        NewAccount {
            username,
            display_name,
            credential: Credential::Password(password),
        },
    )
    .await?;
    let user = UserId::new(user)
        .ok_or_else(|| sqlx::Error::Protocol("invalid generated user ID".into()))?;
    append_invitation(&mut tx, InvitationAction::Accept, Some(user), &invitation).await?;
    tx.commit().await?;
    Ok(Some(user))
}
