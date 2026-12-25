use std::time::{Duration, Instant};

use sqlx::{AssertSqlSafe, PgConnection, Row};

use super::bucket_mark::{foreign_mark, Fault, ForeignMark};
use super::Db;

use crate::s3::{
    DeleteAnswer, Storage, DELETE_MARGIN_SECONDS, DELETE_URL_SECONDS, UPLOAD_BODY_SECONDS,
    UPLOAD_POLICY_SECONDS, UPLOAD_SETTLE_MARGIN_SECONDS,
};

use super::files::lock_blob_keys;

type Micros = i64;

const SECOND: Micros = 1_000_000;
const QUIET_AFTER_SIGNING: Micros = (DELETE_URL_SECONDS + DELETE_MARGIN_SECONDS) as Micros * SECOND;
const REFUSED_RETRY: Micros = 60 * SECOND;
const READING_LASTS: Duration = Duration::from_secs(DELETE_URL_SECONDS as u64);
const PAGE: i64 = 32;

fn micros(column: &str) -> String {
    format!("(extract(epoch from {column}) * 1000000)::bigint")
}

fn timestamp(parameter: &str) -> String {
    format!("(timestamptz 'epoch' + {parameter}::bigint * interval '1 microsecond')")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Retirement {
    Queued { not_before: Micros },
    Marked { token: i64, quiet: Micros },
}

#[derive(Debug, PartialEq, Eq)]
enum Settled {
    Unchanged,
    Cleared,
    Now(Retirement),
}

struct Sending {
    token: i64,
    earlier: Option<Micros>,
    url: String,
}

impl Retirement {
    fn retired(self, due: Micros) -> Self {
        match self {
            Self::Queued { not_before } => Self::Queued {
                not_before: not_before.max(due),
            },
            marked @ Self::Marked { .. } => marked,
        }
    }

    fn due(self, now: Micros) -> bool {
        match self {
            Self::Queued { not_before } => not_before <= now,
            Self::Marked { quiet, .. } => quiet < now,
        }
    }

    fn earlier(self) -> Option<Micros> {
        match self {
            Self::Queued { .. } => None,
            Self::Marked { quiet, .. } => Some(quiet),
        }
    }

    fn marked(self, token: i64, signed_at: Micros) -> Self {
        let quiet = signed_at + QUIET_AFTER_SIGNING;
        Self::Marked {
            token,
            quiet: self.earlier().map_or(quiet, |earlier| earlier.max(quiet)),
        }
    }

    fn settled(self, send: &Sending, answer: DeleteAnswer, now: Micros) -> Settled {
        let Self::Marked { token, .. } = self else {
            return Settled::Unchanged;
        };
        if token != send.token || answer == DeleteAnswer::Unknown {
            return Settled::Unchanged;
        }
        match send.earlier.filter(|earlier| now <= *earlier) {
            Some(earlier) => Settled::Now(Self::Marked {
                token,
                quiet: earlier,
            }),
            None if answer == DeleteAnswer::Deleted => Settled::Cleared,
            None => Settled::Now(Self::Queued {
                not_before: now + REFUSED_RETRY,
            }),
        }
    }
}

async fn clock(conn: &mut PgConnection) -> sqlx::Result<Micros> {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "select {}",
        micros("clock_timestamp()")
    )))
    .fetch_one(conn)
    .await
}

async fn load(conn: &mut PgConnection, key: &str) -> sqlx::Result<Option<Retirement>> {
    let row = sqlx::query(AssertSqlSafe(format!(
        "select {} as not_before, mark, {} as quiet \
         from blob_retirements where blob_key = $1 for update",
        micros("not_before"),
        micros("quiet_until"),
    )))
    .bind(key)
    .fetch_optional(conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    match (
        row.try_get::<Option<i64>, _>("not_before")?,
        row.try_get::<Option<i64>, _>("mark")?,
        row.try_get::<Option<i64>, _>("quiet")?,
    ) {
        (Some(not_before), None, None) => Ok(Some(Retirement::Queued { not_before })),
        (None, Some(token), Some(quiet)) => Ok(Some(Retirement::Marked { token, quiet })),
        _ => Err(sqlx::Error::Protocol(
            "a retirement that is neither queued nor marked".into(),
        )),
    }
}

async fn store(
    conn: &mut PgConnection,
    key: &str,
    retirement: Option<Retirement>,
) -> sqlx::Result<()> {
    let (not_before, mark, quiet) = match retirement {
        None => {
            sqlx::query("delete from blob_retirements where blob_key = $1")
                .bind(key)
                .execute(conn)
                .await?;
            return Ok(());
        }
        Some(Retirement::Queued { not_before }) => (Some(not_before), None, None),
        Some(Retirement::Marked { token, quiet }) => (None, Some(token), Some(quiet)),
    };
    sqlx::query(AssertSqlSafe(format!(
        "insert into blob_retirements (blob_key, not_before, mark, quiet_until) \
         values ($1, {}, $3, {}) \
         on conflict (blob_key) do update set not_before = excluded.not_before, \
             mark = excluded.mark, quiet_until = excluded.quiet_until",
        timestamp("$2"),
        timestamp("$4"),
    )))
    .bind(key)
    .bind(not_before)
    .bind(mark)
    .bind(quiet)
    .execute(conn)
    .await?;
    Ok(())
}

pub(super) fn due() -> String {
    format!(
        "(select clock_timestamp() + (greatest(max_issued_presign_ttl, {}) + {}) \
          * interval '1 second' from storage_policy where singleton)",
        UPLOAD_POLICY_SECONDS + UPLOAD_BODY_SECONDS,
        UPLOAD_SETTLE_MARGIN_SECONDS,
    )
}

pub(super) async fn retire(conn: &mut PgConnection, key: &str) -> sqlx::Result<()> {
    let current = load(conn, key).await?;
    let due: Micros = sqlx::query_scalar(AssertSqlSafe(format!("select {}", micros(&due()))))
        .fetch_one(&mut *conn)
        .await?;
    let next = current.map_or(Retirement::Queued { not_before: due }, |current| {
        current.retired(due)
    });
    store(conn, key, Some(next)).await
}

async fn referenced(conn: &mut PgConnection, key: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "select exists (select 1 from files where sha256 = $1 and not missing) \
             or exists (select 1 from uploads where sha256 = $1)",
    )
    .bind(key)
    .fetch_one(conn)
    .await
}

enum Marking {
    Unread,
    Skipped,
    Released,
    Marked(Sending),
}

async fn mark(
    db: Db<'_>,
    storage: &Storage,
    key: &str,
    read_at: Option<Instant>,
) -> sqlx::Result<Marking> {
    let mut tx = db.begin().await?;
    lock_blob_keys(&mut tx, &[key]).await?;
    let Some(current) = load(&mut tx, key).await? else {
        return Ok(Marking::Skipped);
    };
    if !current.due(clock(&mut tx).await?) {
        return Ok(Marking::Skipped);
    }
    let referenced = referenced(&mut tx, key).await?;
    if read_at.is_none_or(|read_at| read_at.elapsed() >= READING_LASTS) {
        return Ok(Marking::Unread);
    }
    if referenced {
        store(&mut tx, key, None).await?;
        tx.commit().await?;
        return Ok(Marking::Released);
    }
    let url = storage.sign_delete(key);
    let row = sqlx::query(AssertSqlSafe(format!(
        "select nextval('blob_retirement_marks') as token, {} as signed_at",
        micros("clock_timestamp()"),
    )))
    .fetch_one(&mut *tx)
    .await?;
    let token: i64 = row.try_get("token")?;
    let marked = current.marked(token, row.try_get("signed_at")?);
    store(&mut tx, key, Some(marked)).await?;
    tx.commit().await?;
    Ok(Marking::Marked(Sending {
        token,
        earlier: current.earlier(),
        url,
    }))
}

async fn settle(
    db: Db<'_>,
    key: &str,
    send: &Sending,
    answer: DeleteAnswer,
) -> sqlx::Result<Settled> {
    let mut tx = db.begin().await?;
    lock_blob_keys(&mut tx, &[key]).await?;
    let Some(current) = load(&mut tx, key).await? else {
        return Ok(Settled::Unchanged);
    };
    let settled = current.settled(send, answer, clock(&mut tx).await?);
    match &settled {
        Settled::Unchanged => return Ok(settled),
        Settled::Cleared => store(&mut tx, key, None).await?,
        Settled::Now(next) => store(&mut tx, key, Some(*next)).await?,
    }
    tx.commit().await?;
    Ok(settled)
}

pub struct Collected {
    pub complete: bool,
    pub foreign: Option<ForeignMark>,
}

pub async fn collect_retired_blobs(
    db: Db<'_>,
    storage: &Storage,
    timeout: Duration,
) -> Result<Collected, Fault> {
    let cutoff = clock(&mut *db.acquire().await?).await?;
    let mut after: Option<(Micros, String)> = None;
    let mut read_at = None;
    let mut complete = true;
    loop {
        let rows = sqlx::query(AssertSqlSafe(format!(
            "select {} as due, blob_key from blob_retirements \
             where coalesce(not_before, quiet_until) <= {} \
               and ($2::bigint is null or (coalesce(not_before, quiet_until), blob_key) > ({}, $3)) \
             order by coalesce(not_before, quiet_until), blob_key limit {PAGE}",
            micros("coalesce(not_before, quiet_until)"),
            timestamp("$1"),
            timestamp("$2"),
        )))
        .bind(cutoff)
        .bind(after.as_ref().map(|(due, _)| *due))
        .bind(after.as_ref().map(|(_, key)| key.as_str()))
        .fetch_all(&mut *db.acquire().await?)
        .await?;
        if rows.is_empty() {
            return Ok(Collected {
                complete,
                foreign: None,
            });
        }
        for row in rows {
            let key: String = row.try_get("blob_key")?;
            after = Some((row.try_get("due")?, key.clone()));
            let marking = loop {
                match mark(db, storage, &key, read_at).await? {
                    Marking::Unread => read_at = Some(Instant::now()),
                    marking => break marking,
                }
                let foreign = foreign_mark(db, storage).await?;
                if foreign.is_some() {
                    return Ok(Collected { complete, foreign });
                }
            };
            let Marking::Marked(send) = marking else {
                continue;
            };
            let answer = storage.send_delete(&key, &send.url, timeout).await;
            if settle(db, &key, &send, answer).await? != Settled::Cleared {
                tracing::warn!(key, ?answer, "retired object delete stays marked or queued");
                complete = false;
            }
        }
    }
}

pub(super) enum Reclaim {
    Free,
    Deleting { seconds: i64 },
}

pub(super) async fn reclaim(conn: &mut PgConnection, key: &str) -> sqlx::Result<Reclaim> {
    let Some(current) = load(conn, key).await? else {
        return Ok(Reclaim::Free);
    };
    if let Retirement::Marked { quiet, .. } = current {
        let now = clock(conn).await?;
        if !current.due(now) {
            return Ok(Reclaim::Deleting {
                seconds: (quiet - now) / SECOND + 1,
            });
        }
    }
    store(conn, key, None).await?;
    Ok(Reclaim::Free)
}

const PAST_CUTOFF: &str = "expires_at <= clock_timestamp() \
     and (finished or expires_at + $1 * interval '1 second' <= clock_timestamp())";

pub async fn queue_abandoned_uploads(db: Db<'_>) -> sqlx::Result<()> {
    let open = f64::from(UPLOAD_BODY_SECONDS + UPLOAD_SETTLE_MARGIN_SECONDS);
    loop {
        let rows = sqlx::query(AssertSqlSafe(format!(
            "select id, sha256 from uploads where {PAST_CUTOFF} order by expires_at, id limit $2"
        )))
        .bind(open)
        .bind(PAGE)
        .fetch_all(&mut *db.acquire().await?)
        .await?;
        if rows.is_empty() {
            return Ok(());
        }
        let ids: Vec<crate::domain::Uuid> = rows
            .iter()
            .map(|row| row.try_get("id"))
            .collect::<sqlx::Result<_>>()?;
        let mut keys: Vec<String> = rows
            .iter()
            .map(|row| row.try_get("sha256"))
            .collect::<sqlx::Result<_>>()?;
        keys.sort_unstable();
        keys.dedup();
        let locked: Vec<&str> = keys.iter().map(String::as_str).collect();
        let mut tx = db.begin().await?;
        lock_blob_keys(&mut tx, &locked).await?;
        let mut gone: Vec<String> = sqlx::query_scalar(AssertSqlSafe(format!(
            "delete from uploads where id = any($2) and {PAST_CUTOFF} returning sha256"
        )))
        .bind(open)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
        gone.sort_unstable();
        gone.dedup();
        for key in &gone {
            retire(&mut tx, key).await?;
        }
        tx.commit().await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUEUED: Retirement = Retirement::Queued { not_before: 100 };
    const MARKED: Retirement = Retirement::Marked {
        token: 7,
        quiet: 500,
    };

    fn send(token: i64, earlier: Option<Micros>) -> Sending {
        Sending {
            token,
            earlier,
            url: String::new(),
        }
    }

    #[test]
    fn retiring_extends_a_queued_wait_and_leaves_a_mark() {
        assert_eq!(QUEUED.retired(50), QUEUED);
        assert_eq!(QUEUED.retired(300), Retirement::Queued { not_before: 300 });
        assert_eq!(MARKED.retired(900), MARKED);
    }

    #[test]
    fn a_queued_key_is_due_at_its_wait_and_a_mark_after_its_quiet_time() {
        assert!(!QUEUED.due(99));
        assert!(QUEUED.due(100));
        assert!(!MARKED.due(500));
        assert!(MARKED.due(501));
    }

    #[test]
    fn a_mark_lasts_past_signing_and_never_ends_before_an_earlier_mark() {
        assert_eq!(
            QUEUED.marked(8, 1_000),
            Retirement::Marked {
                token: 8,
                quiet: 1_000 + QUIET_AFTER_SIGNING,
            }
        );
        let late = Retirement::Marked {
            token: 7,
            quiet: i64::from(u32::MAX),
        };
        assert_eq!(
            late.marked(8, 0),
            Retirement::Marked {
                token: 8,
                quiet: i64::from(u32::MAX),
            }
        );
        assert_eq!(QUEUED.earlier(), None);
        assert_eq!(MARKED.earlier(), Some(500));
    }

    #[test]
    fn an_answer_settles_only_its_own_mark_after_every_earlier_quiet_time() {
        let own = send(7, None);
        assert_eq!(
            MARKED.settled(&own, DeleteAnswer::Deleted, 10),
            Settled::Cleared
        );
        assert_eq!(
            MARKED.settled(&own, DeleteAnswer::Refused, 10),
            Settled::Now(Retirement::Queued {
                not_before: 10 + REFUSED_RETRY,
            })
        );
        assert_eq!(
            MARKED.settled(&own, DeleteAnswer::Unknown, 10),
            Settled::Unchanged
        );
        assert_eq!(
            MARKED.settled(&send(6, None), DeleteAnswer::Deleted, 10),
            Settled::Unchanged
        );
        assert_eq!(
            QUEUED.settled(&own, DeleteAnswer::Deleted, 10),
            Settled::Unchanged
        );
        let after_earlier = send(7, Some(400));
        for answer in [DeleteAnswer::Deleted, DeleteAnswer::Refused] {
            assert_eq!(
                MARKED.settled(&after_earlier, answer, 400),
                Settled::Now(Retirement::Marked {
                    token: 7,
                    quiet: 400,
                })
            );
        }
        assert_eq!(
            MARKED.settled(&after_earlier, DeleteAnswer::Deleted, 401),
            Settled::Cleared
        );
    }
}
