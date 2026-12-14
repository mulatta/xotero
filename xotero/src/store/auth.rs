use std::future::Future;

use sqlx::{PgPool, Row};

use super::audit::{append_session, AuditOutcome, SessionAction};
use super::identity::principal_from_row;
use crate::domain::{AccessToken, Principal, RefreshToken, SessionId, UserId};

const ACCESS_SECONDS: i64 = 10 * 60;
const REFRESH_SECONDS: i64 = 24 * 60 * 60;
const REMEMBERED_REFRESH_SECONDS: i64 = 30 * 24 * 60 * 60;
const FAILURES_BEFORE_LOCK: i32 = 5;
const LOCK_SECONDS: i64 = 15 * 60;
const REUSE_GRACE_SECONDS: i64 = 30;

pub struct Pair {
    pub access: AccessToken,
    pub refresh: RefreshToken,
}

pub struct Lifetimes {
    pub access: i64,
    pub refresh: i64,
}

impl Lifetimes {
    fn of(remember: bool) -> Self {
        Self {
            access: ACCESS_SECONDS,
            refresh: if remember {
                REMEMBERED_REFRESH_SECONDS
            } else {
                REFRESH_SECONDS
            },
        }
    }
}

pub enum Renewal {
    Renewed(Lifetimes),
    Racing,
    Refused,
}

fn user_id(raw: i64) -> sqlx::Result<UserId> {
    UserId::new(raw).ok_or_else(|| sqlx::Error::Protocol(format!("invalid user ID {raw}")))
}

pub async fn password_login<F>(
    pool: &PgPool,
    username: &str,
    remember: bool,
    pair: &Pair,
    verify: impl FnOnce(Option<String>) -> F,
) -> sqlx::Result<Option<Lifetimes>>
where
    F: Future<Output = bool>,
{
    let account: Option<(i64, Option<String>)> =
        sqlx::query_as("select id, password_hash from users where lower(username) = lower($1)")
            .bind(username)
            .fetch_optional(pool)
            .await?;
    let stored = account.as_ref().and_then(|(_, hash)| hash.clone());
    let verified = verify(stored.clone()).await;
    let mut tx = pool.begin().await?;
    let Some((raw_user, _)) = account else {
        append_session(&mut tx, SessionAction::Login, None, AuditOutcome::Denied).await?;
        tx.commit().await?;
        return Ok(None);
    };
    let user = user_id(raw_user)?;
    if !verified {
        sqlx::query(
            "update users set \
             failed_logins = case when failed_logins + 1 >= $2 then 0 \
                                  else failed_logins + 1 end, \
             locked_until = case when failed_logins + 1 >= $2 \
                                 then clock_timestamp() + $3 * interval '1 second' \
                                 else locked_until end \
             where id = $1 and (locked_until is null or locked_until <= clock_timestamp())",
        )
        .bind(user.get())
        .bind(FAILURES_BEFORE_LOCK)
        .bind(LOCK_SECONDS)
        .execute(&mut *tx)
        .await?;
        append_session(
            &mut tx,
            SessionAction::Login,
            Some(user),
            AuditOutcome::Denied,
        )
        .await?;
        tx.commit().await?;
        return Ok(None);
    }
    let admitted = sqlx::query(
        "update users set failed_logins = 0, locked_until = null \
         where id = $1 and password_hash = $2 and disabled_at is null \
           and (locked_until is null or locked_until <= clock_timestamp())",
    )
    .bind(user.get())
    .bind(stored)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    if !admitted {
        append_session(
            &mut tx,
            SessionAction::Login,
            Some(user),
            AuditOutcome::Denied,
        )
        .await?;
        tx.commit().await?;
        return Ok(None);
    }
    sqlx::query(
        "delete from sessions where user_id = $1 \
         and (revoked_at is not null or expires_at <= clock_timestamp())",
    )
    .bind(user.get())
    .execute(&mut *tx)
    .await?;
    let lifetimes = Lifetimes::of(remember);
    let session: i64 = sqlx::query_scalar(
        "insert into sessions \
         (user_id, method, remember, expires_at, access_hash, access_expires_at) \
         values ($1, 'password', $2, clock_timestamp() + $3 * interval '1 second', \
                 $4, clock_timestamp() + $5 * interval '1 second') \
         returning id",
    )
    .bind(user.get())
    .bind(remember)
    .bind(lifetimes.refresh)
    .bind(pair.access.digest().as_slice())
    .bind(lifetimes.access)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("insert into refresh_tokens (token_hash, session_id) values ($1, $2)")
        .bind(pair.refresh.digest().as_slice())
        .bind(session)
        .execute(&mut *tx)
        .await?;
    append_session(
        &mut tx,
        SessionAction::Login,
        Some(user),
        AuditOutcome::Success,
    )
    .await?;
    tx.commit().await?;
    Ok(Some(lifetimes))
}

pub async fn refresh_session(
    pool: &PgPool,
    presented: &RefreshToken,
    pair: &Pair,
) -> sqlx::Result<Renewal> {
    let presented = presented.digest();
    let mut tx = pool.begin().await?;
    let session: Option<i64> =
        sqlx::query_scalar("select session_id from refresh_tokens where token_hash = $1")
            .bind(presented.as_slice())
            .fetch_optional(&mut *tx)
            .await?;
    let Some(session) = session else {
        return Ok(Renewal::Refused);
    };
    let row = sqlx::query(
        "select s.user_id, s.remember, \
                s.revoked_at is null and s.expires_at > clock_timestamp() \
                and u.disabled_at is null as live \
         from sessions s join users u on u.id = s.user_id \
         where s.id = $1 for update of s",
    )
    .bind(session)
    .fetch_one(&mut *tx)
    .await?;
    if !row.get::<bool, _>("live") {
        return Ok(Renewal::Refused);
    }
    let (spent, racing): (bool, bool) = sqlx::query_as(
        "select spent_at is not null, \
                coalesce(spent_at > clock_timestamp() - $2 * interval '1 second', false) \
         from refresh_tokens where token_hash = $1",
    )
    .bind(presented.as_slice())
    .bind(REUSE_GRACE_SECONDS)
    .fetch_one(&mut *tx)
    .await?;
    if racing {
        return Ok(Renewal::Racing);
    }
    if spent {
        sqlx::query("update sessions set revoked_at = clock_timestamp() where id = $1")
            .bind(session)
            .execute(&mut *tx)
            .await?;
        let user = user_id(row.get("user_id"))?;
        append_session(
            &mut tx,
            SessionAction::Reuse,
            Some(user),
            AuditOutcome::Denied,
        )
        .await?;
        tx.commit().await?;
        return Ok(Renewal::Refused);
    }
    let granted = Lifetimes::of(row.get("remember"));
    sqlx::query("update refresh_tokens set spent_at = clock_timestamp() where token_hash = $1")
        .bind(presented.as_slice())
        .execute(&mut *tx)
        .await?;
    sqlx::query("insert into refresh_tokens (token_hash, session_id) values ($1, $2)")
        .bind(pair.refresh.digest().as_slice())
        .bind(session)
        .execute(&mut *tx)
        .await?;
    let remaining: i64 = sqlx::query_scalar(
        "update sessions set access_hash = $2, \
         access_expires_at = clock_timestamp() + $3 * interval '1 second' \
         where id = $1 \
         returning floor(extract(epoch from expires_at - clock_timestamp()))::bigint",
    )
    .bind(session)
    .bind(pair.access.digest().as_slice())
    .bind(granted.access)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "delete from refresh_tokens where session_id = $1 \
         and spent_at <= clock_timestamp() - $2 * interval '1 second'",
    )
    .bind(session)
    .bind(granted.refresh)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Renewal::Renewed(Lifetimes {
        access: granted.access,
        refresh: remaining,
    }))
}

pub async fn logout_session(pool: &PgPool, presented: &RefreshToken) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    let user: Option<i64> = sqlx::query_scalar(
        "update sessions set revoked_at = clock_timestamp() \
         where id = (select session_id from refresh_tokens where token_hash = $1) \
           and revoked_at is null \
         returning user_id",
    )
    .bind(presented.digest().as_slice())
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(user) = user {
        append_session(
            &mut tx,
            SessionAction::Logout,
            Some(user_id(user)?),
            AuditOutcome::Success,
        )
        .await?;
    }
    tx.commit().await
}

const LIVE_SESSION: &str = "\
    select s.id as session_id, u.id as user_id, u.username, u.display_name, pl.library_id \
    from sessions s \
    join users u on u.id = s.user_id \
    join personal_libraries pl on pl.user_id = u.id \
    join library l on l.id = pl.library_id and l.kind = pl.library_kind \
    where s.revoked_at is null and s.expires_at > clock_timestamp() \
      and u.disabled_at is null and l.kind = 'personal'";

fn session_from_row(row: &sqlx::postgres::PgRow) -> sqlx::Result<(SessionId, Principal)> {
    let raw = row.get::<i64, _>("session_id");
    let session = SessionId::new(raw)
        .ok_or_else(|| sqlx::Error::Protocol(format!("invalid session ID {raw}")))?;
    Ok((session, principal_from_row(row)?))
}

pub async fn authenticate_access_token<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    token: &AccessToken,
) -> sqlx::Result<Option<(SessionId, Principal)>> {
    sqlx::query(&format!(
        "{LIVE_SESSION} and s.access_hash = $1 and s.access_expires_at > clock_timestamp()"
    ))
    .bind(token.digest().as_slice())
    .fetch_optional(executor)
    .await?
    .as_ref()
    .map(session_from_row)
    .transpose()
}

pub async fn session_principal<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    session: SessionId,
) -> sqlx::Result<Option<Principal>> {
    sqlx::query(&format!("{LIVE_SESSION} and s.id = $1"))
        .bind(session.get())
        .fetch_optional(executor)
        .await?
        .as_ref()
        .map(|row| session_from_row(row).map(|(_, principal)| principal))
        .transpose()
}
