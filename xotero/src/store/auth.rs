use std::future::Future;

use sqlx::{PgPool, Postgres, Row, Transaction};

use super::audit::{append_password_change, append_session, AuditOutcome, SessionAction};
use super::identity::principal_from_row;
use crate::domain::{
    AccessToken, AuthorizationCode, CodeChallenge, DeviceToken, Principal, RefreshToken, SessionId,
    UserId,
};
use crate::password::PasswordHash;

const ACCESS_SECONDS: i64 = 10 * 60;
const REFRESH_SECONDS: i64 = 24 * 60 * 60;
const REMEMBERED_REFRESH_SECONDS: i64 = 30 * 24 * 60 * 60;
const FAILURES_BEFORE_LOCK: i32 = 5;
const LOCK_SECONDS: i64 = 15 * 60;
const REUSE_GRACE_SECONDS: i64 = 30;
pub const DEVICE_SECONDS: i64 = 180 * 24 * 60 * 60;
const DEVICES_PER_USER: i64 = 32;

pub struct Pair {
    pub access: AccessToken,
    pub refresh: RefreshToken,
}

pub struct Lifetimes {
    pub access: i64,
    pub refresh: i64,
    pub remember: bool,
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
            remember,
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

const CODE_SECONDS: i64 = 60;

pub struct Device<'a> {
    pub presented: Option<&'a DeviceToken>,
    pub fresh: &'a DeviceToken,
}

pub struct CodeGrant<'a> {
    pub code: &'a AuthorizationCode,
    pub redirect_uri: &'a str,
    pub challenge: &'a CodeChallenge,
}

async fn count_failure(tx: &mut Transaction<'_, Postgres>, user: UserId) -> sqlx::Result<()> {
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
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn count_device_failure(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    device: i64,
) -> sqlx::Result<()> {
    let failures: Option<i32> = sqlx::query_scalar(
        "update trusted_devices set failures = failures + 1 \
         where id = $1 and user_id = $2 returning failures",
    )
    .bind(device)
    .bind(user.get())
    .fetch_optional(&mut **tx)
    .await?;
    match failures {
        None => count_failure(tx, user).await,
        Some(failures) if failures >= FAILURES_BEFORE_LOCK => {
            sqlx::query("delete from trusted_devices where id = $1")
                .bind(device)
                .execute(&mut **tx)
                .await?;
            Ok(())
        }
        Some(_) => Ok(()),
    }
}

async fn trusted_device<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    user: UserId,
    presented: Option<&DeviceToken>,
) -> sqlx::Result<Option<i64>> {
    sqlx::query_scalar(
        "select id from trusted_devices \
         where token_hash = $2 and user_id = $1 and expires_at > clock_timestamp()",
    )
    .bind(user.get())
    .bind(
        presented
            .map(DeviceToken::digest)
            .as_ref()
            .map(<[u8; 32]>::as_slice),
    )
    .fetch_optional(executor)
    .await
}

async fn renew_device(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    device: i64,
    stored: Option<String>,
) -> sqlx::Result<bool> {
    let owner: Option<i64> = sqlx::query_scalar(
        "select id from users where id = $1 and password_hash = $2 and disabled_at is null \
         for share",
    )
    .bind(user.get())
    .bind(stored)
    .fetch_optional(&mut **tx)
    .await?;
    if owner.is_none() {
        return Ok(false);
    }
    Ok(sqlx::query(
        "update trusted_devices set failures = 0, last_used_at = clock_timestamp(), \
         expires_at = clock_timestamp() + $3 * interval '1 second' \
         where id = $1 and user_id = $2 and failures < $4 \
           and expires_at > clock_timestamp()",
    )
    .bind(device)
    .bind(user.get())
    .bind(DEVICE_SECONDS)
    .bind(FAILURES_BEFORE_LOCK)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1)
}

async fn trust_device(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    fresh: &DeviceToken,
) -> sqlx::Result<()> {
    sqlx::query(
        "delete from trusted_devices \
         where user_id = $1 and expires_at <= clock_timestamp()",
    )
    .bind(user.get())
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "insert into trusted_devices (user_id, token_hash, expires_at) \
         values ($1, $2, clock_timestamp() + $3 * interval '1 second')",
    )
    .bind(user.get())
    .bind(fresh.digest().as_slice())
    .bind(DEVICE_SECONDS)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "delete from trusted_devices where id in \
         (select id from trusted_devices where user_id = $1 \
          order by last_used_at desc, id desc offset $2)",
    )
    .bind(user.get())
    .bind(DEVICES_PER_USER)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn admit<'a, F>(
    pool: &PgPool,
    username: &str,
    device: Device<'a>,
    verify: impl FnOnce(Option<String>) -> F,
) -> sqlx::Result<Option<(Transaction<'static, Postgres>, UserId, &'a DeviceToken)>>
where
    F: Future<Output = bool>,
{
    let presented = device.presented.map(DeviceToken::digest);
    let account: Option<(i64, Option<String>, Option<i64>)> = sqlx::query_as(
        "select u.id, u.password_hash, \
                (select d.id from trusted_devices d \
                 where d.token_hash = $2 and d.user_id = u.id \
                   and d.expires_at > clock_timestamp()) \
         from users u where lower(u.username) = lower($1)",
    )
    .bind(username)
    .bind(presented.as_ref().map(<[u8; 32]>::as_slice))
    .fetch_optional(pool)
    .await?;
    let stored = account.as_ref().and_then(|(_, hash, _)| hash.clone());
    let verified = verify(stored.clone()).await;
    let mut tx = pool.begin().await?;
    let Some((raw_user, _, trusted)) = account else {
        append_session(&mut tx, SessionAction::Login, None, AuditOutcome::Denied).await?;
        tx.commit().await?;
        return Ok(None);
    };
    let user = user_id(raw_user)?;
    if !verified {
        match trusted {
            Some(device) => count_device_failure(&mut tx, user, device).await?,
            None => count_failure(&mut tx, user).await?,
        }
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
    let admitted = match (trusted, device.presented) {
        (Some(id), Some(presented)) => renew_device(&mut tx, user, id, stored)
            .await?
            .then_some(presented),
        _ => {
            let open = sqlx::query(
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
            if open {
                trust_device(&mut tx, user, device.fresh).await?;
            }
            open.then_some(device.fresh)
        }
    };
    let Some(cookie) = admitted else {
        append_session(
            &mut tx,
            SessionAction::Login,
            Some(user),
            AuditOutcome::Denied,
        )
        .await?;
        tx.commit().await?;
        return Ok(None);
    };
    Ok(Some((tx, user, cookie)))
}

async fn open_session(
    tx: &mut Transaction<'static, Postgres>,
    user: UserId,
    remember: bool,
    pair: &Pair,
) -> sqlx::Result<(i64, Lifetimes)> {
    sqlx::query(
        "delete from sessions where user_id = $1 \
         and (revoked_at is not null or expires_at <= clock_timestamp())",
    )
    .bind(user.get())
    .execute(&mut **tx)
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
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("insert into refresh_tokens (token_hash, session_id) values ($1, $2)")
        .bind(pair.refresh.digest().as_slice())
        .bind(session)
        .execute(&mut **tx)
        .await?;
    Ok((session, lifetimes))
}

pub async fn password_login<'a, F>(
    pool: &PgPool,
    username: &str,
    remember: bool,
    pair: &Pair,
    device: Device<'a>,
    verify: impl FnOnce(Option<String>) -> F,
) -> sqlx::Result<Option<(Lifetimes, &'a DeviceToken)>>
where
    F: Future<Output = bool>,
{
    let Some((mut tx, user, cookie)) = admit(pool, username, device, verify).await? else {
        return Ok(None);
    };
    let (_, lifetimes) = open_session(&mut tx, user, remember, pair).await?;
    append_session(
        &mut tx,
        SessionAction::Login,
        Some(user),
        AuditOutcome::Success,
    )
    .await?;
    tx.commit().await?;
    Ok(Some((lifetimes, cookie)))
}

pub async fn authorize_login<'a, F>(
    pool: &PgPool,
    username: &str,
    remember: bool,
    grant: CodeGrant<'_>,
    device: Device<'a>,
    verify: impl FnOnce(Option<String>) -> F,
) -> sqlx::Result<Option<&'a DeviceToken>>
where
    F: Future<Output = bool>,
{
    let Some((mut tx, user, cookie)) = admit(pool, username, device, verify).await? else {
        return Ok(None);
    };
    sqlx::query("delete from authorization_codes where expires_at <= clock_timestamp()")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into authorization_codes \
         (code_hash, user_id, remember, redirect_uri, code_challenge, expires_at) \
         values ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 second')",
    )
    .bind(grant.code.digest().as_slice())
    .bind(user.get())
    .bind(remember)
    .bind(grant.redirect_uri)
    .bind(grant.challenge.as_str())
    .bind(CODE_SECONDS)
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
    Ok(Some(cookie))
}

pub async fn exchange_code(
    pool: &PgPool,
    grant: CodeGrant<'_>,
    pair: &Pair,
) -> sqlx::Result<Option<Lifetimes>> {
    let code = grant.code.digest();
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "select c.user_id, c.remember, c.session_id, \
                c.redirect_uri = $2 and c.code_challenge = $3 \
                and c.expires_at > clock_timestamp() as presentable, \
                u.disabled_at is null as enabled \
         from authorization_codes c join users u on u.id = c.user_id \
         where c.code_hash = $1 for update of c",
    )
    .bind(code.as_slice())
    .bind(grant.redirect_uri)
    .bind(grant.challenge.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    if !row.get::<bool, _>("presentable") {
        return Ok(None);
    }
    let user = user_id(row.get("user_id"))?;
    if let Some(session) = row.get::<Option<i64>, _>("session_id") {
        sqlx::query(
            "update sessions set revoked_at = clock_timestamp() \
             where id = $1 and revoked_at is null",
        )
        .bind(session)
        .execute(&mut *tx)
        .await?;
        append_session(
            &mut tx,
            SessionAction::Reuse,
            Some(user),
            AuditOutcome::Denied,
        )
        .await?;
        tx.commit().await?;
        return Ok(None);
    }
    if !row.get::<bool, _>("enabled") {
        return Ok(None);
    }
    let (session, lifetimes) = open_session(&mut tx, user, row.get("remember"), pair).await?;
    sqlx::query("update authorization_codes set session_id = $2 where code_hash = $1")
        .bind(code.as_slice())
        .bind(session)
        .execute(&mut *tx)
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
        refresh: remaining,
        ..granted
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
    .inspect(|found| {
        if let Some((_, principal)) = found {
            crate::http::log::authenticated(principal.user_id);
        }
    })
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

const RFC3339_UTC: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    pub id: i64,
    pub created_at: String,
    pub expires_at: String,
    pub remember: bool,
    pub method: String,
    pub current: bool,
}

pub async fn live_sessions(
    pool: &PgPool,
    token: &AccessToken,
) -> sqlx::Result<Option<Vec<LiveSession>>> {
    let Some((caller, principal)) = authenticate_access_token(pool, token).await? else {
        return Ok(None);
    };
    let rows = sqlx::query(&format!(
        "select id, remember, method, \
                to_char(created_at at time zone 'UTC', {RFC3339_UTC}) as created_at, \
                to_char(expires_at at time zone 'UTC', {RFC3339_UTC}) as expires_at \
         from sessions where user_id = $1 \
           and revoked_at is null and expires_at > clock_timestamp() \
         order by id"
    ))
    .bind(principal.user_id.get())
    .fetch_all(pool)
    .await?;
    Ok(Some(
        rows.iter()
            .map(|row| {
                let id: i64 = row.get("id");
                LiveSession {
                    id,
                    created_at: row.get("created_at"),
                    expires_at: row.get("expires_at"),
                    remember: row.get("remember"),
                    method: row.get("method"),
                    current: id == caller.get(),
                }
            })
            .collect(),
    ))
}

pub enum Revocation {
    Revoked,
    Missing,
    Unauthenticated,
}

pub async fn revoke_own_session(
    pool: &PgPool,
    token: &AccessToken,
    target: Option<SessionId>,
) -> sqlx::Result<Revocation> {
    let mut tx = pool.begin().await?;
    let Some((caller, principal)) = authenticate_access_token(&mut *tx, token).await? else {
        return Ok(Revocation::Unauthenticated);
    };
    let Some(target) = target else {
        return Ok(Revocation::Missing);
    };
    let user = principal.user_id;
    sqlx::query("select id from users where id = $1 for share")
        .bind(user.get())
        .execute(&mut *tx)
        .await?;
    let mut sessions = [caller.get(), target.get()];
    sessions.sort_unstable();
    sqlx::query(
        "select id from sessions where id = any($1) and user_id = $2 order by id for update",
    )
    .bind(&sessions[..])
    .bind(user.get())
    .execute(&mut *tx)
    .await?;
    let current = authenticate_access_token(&mut *tx, token).await?;
    if current.map(|(session, _)| session) != Some(caller) {
        return Ok(Revocation::Unauthenticated);
    }
    let live: Option<bool> = sqlx::query_scalar(
        "select revoked_at is null and expires_at > clock_timestamp() \
         from sessions where id = $1 and user_id = $2",
    )
    .bind(target.get())
    .bind(user.get())
    .fetch_optional(&mut *tx)
    .await?;
    match live {
        None => Ok(Revocation::Missing),
        Some(false) => Ok(Revocation::Revoked),
        Some(true) => {
            sqlx::query("update sessions set revoked_at = clock_timestamp() where id = $1")
                .bind(target.get())
                .execute(&mut *tx)
                .await?;
            append_session(
                &mut tx,
                SessionAction::Logout,
                Some(user),
                AuditOutcome::Success,
            )
            .await?;
            tx.commit().await?;
            Ok(Revocation::Revoked)
        }
    }
}

pub enum Verification {
    Matched(PasswordHash),
    Mismatched,
    Failed,
}

pub enum PasswordChange {
    Changed,
    Refused,
    Unauthenticated,
}

pub async fn change_password<F>(
    pool: &PgPool,
    token: &AccessToken,
    presented: Option<&DeviceToken>,
    verify: impl FnOnce(Option<String>) -> F,
) -> sqlx::Result<PasswordChange>
where
    F: Future<Output = Verification>,
{
    let Some((_, principal)) = authenticate_access_token(pool, token).await? else {
        return Ok(PasswordChange::Unauthenticated);
    };
    let user = principal.user_id;
    let stored: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("select password_hash from users where id = $1")
            .bind(user.get())
            .fetch_optional(pool)
            .await?
            .flatten();
    let replacement = match verify(stored.clone()).await {
        Verification::Matched(hash) => Some(hash),
        Verification::Mismatched => None,
        Verification::Failed => {
            return Err(sqlx::Error::Protocol("password hashing failed".into()));
        }
    };
    let mut tx = pool.begin().await?;
    sqlx::query("select id from users where id = $1 for no key update")
        .bind(user.get())
        .execute(&mut *tx)
        .await?;
    let current = authenticate_access_token(&mut *tx, token).await?;
    if !current.is_some_and(|(_, principal)| principal.user_id == user) {
        return Ok(PasswordChange::Unauthenticated);
    }
    let trusted = trusted_device(&mut *tx, user, presented).await?;
    let changed = match (replacement, trusted) {
        (Some(hash), Some(device)) => {
            renew_device(&mut tx, user, device, stored.clone()).await?
                && sqlx::query(
                    "update users set password_hash = $3 \
                     where id = $1 and password_hash = $2 and disabled_at is null",
                )
                .bind(user.get())
                .bind(stored)
                .bind(hash.as_str())
                .execute(&mut *tx)
                .await?
                .rows_affected()
                    == 1
        }
        (Some(hash), None) => {
            sqlx::query(
                "update users set password_hash = $3, failed_logins = 0, locked_until = null \
                 where id = $1 and password_hash = $2 and disabled_at is null \
                   and (locked_until is null or locked_until <= clock_timestamp())",
            )
            .bind(user.get())
            .bind(stored)
            .bind(hash.as_str())
            .execute(&mut *tx)
            .await?
            .rows_affected()
                == 1
        }
        (None, Some(device)) => {
            count_device_failure(&mut tx, user, device).await?;
            false
        }
        (None, None) => {
            count_failure(&mut tx, user).await?;
            false
        }
    };
    if changed {
        sqlx::query("delete from trusted_devices where user_id = $1 and id is distinct from $2")
            .bind(user.get())
            .bind(trusted)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "update sessions set revoked_at = clock_timestamp() \
             where user_id = $1 and revoked_at is null",
        )
        .bind(user.get())
        .execute(&mut *tx)
        .await?;
    }
    append_password_change(
        &mut tx,
        user,
        if changed {
            AuditOutcome::Success
        } else {
            AuditOutcome::Denied
        },
    )
    .await?;
    tx.commit().await?;
    Ok(if changed {
        PasswordChange::Changed
    } else {
        PasswordChange::Refused
    })
}
