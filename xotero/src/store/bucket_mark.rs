use sqlx::postgres::PgRow;
use sqlx::{AssertSqlSafe, Connection, PgConnection, Row};

use super::Db;
use crate::s3::{BucketMark, S3Error, Storage};

pub struct Behind {
    pub database: i64,
    pub bucket: i64,
}

impl std::fmt::Display for Behind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "The database is behind its bucket, as it is after a restore from a backup. The mark \
             in the bucket is {}, and the database has {}. Run xotero restored before the \
             server starts.",
            self.bucket, self.database
        )
    }
}

enum State {
    Unread,
    Due,
    Left { quiet: String },
}

pub struct MarkKeeper {
    state: State,
}

pub enum Fault {
    Database(sqlx::Error),
    Bucket(S3Error),
}

impl From<sqlx::Error> for Fault {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

impl From<S3Error> for Fault {
    fn from(error: S3Error) -> Self {
        Self::Bucket(error)
    }
}

impl MarkKeeper {
    pub fn new() -> Self {
        Self {
            state: State::Unread,
        }
    }

    pub fn has_read(&self) -> bool {
        !matches!(self.state, State::Unread)
    }

    pub async fn keep(&mut self, db: Db<'_>, storage: &Storage) -> Result<(), Behind> {
        match self.step(db, storage).await {
            Ok(None) => {}
            Ok(Some(behind)) => return Err(behind),
            Err(Fault::Database(error)) => tracing::warn!(%error, "count the mark of the bucket"),
            Err(Fault::Bucket(error)) => tracing::warn!(%error, "reach the mark in the bucket"),
        }
        Ok(())
    }

    async fn step(&mut self, db: Db<'_>, storage: &Storage) -> Result<Option<Behind>, Fault> {
        if !self.has_read() {
            let mark = storage.read_mark().await?.readable();
            let position = position(&mut *db.acquire().await?).await?;
            match mark {
                Some(mark) if mark.database != position.database => tracing::warn!(
                    "the bucket has the mark of another database; each database needs a bucket \
                     of its own"
                ),
                Some(mark) if mark.number > position.number => {
                    return Ok(Some(Behind {
                        database: position.number,
                        bucket: mark.number,
                    }));
                }
                None if position.number > 0 => tracing::warn!(
                    "the bucket has no mark of this database; if either was restored from a \
                     backup, stop the server and run xotero restored"
                ),
                _ => {}
            }
            self.state = State::Due;
        }
        if let State::Left { quiet } = &self.state {
            let row = sqlx::query(AssertSqlSafe(format!(
                "select {MARK}, pg_current_snapshot()::text as snapshot from instance"
            )))
            .fetch_one(&mut *db.acquire().await?)
            .await?;
            if row.try_get::<String, _>("snapshot")? == *quiet {
                storage.write_mark(mark(&row)?).await?;
                return Ok(None);
            }
        }
        self.state = State::Due;
        let mut tx = db.begin().await?;
        sqlx::query(DURABLE).execute(&mut *tx).await?;
        let row = sqlx::query(AssertSqlSafe(format!(
            "update instance set bucket_mark = bucket_mark + 1 \
             returning {MARK}, \
                       pg_current_snapshot()::text as snapshot, \
                       pg_current_xact_id()::text::bigint as own"
        )))
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        storage.write_mark(mark(&row)?).await?;
        let own: i64 = row.try_get("own")?;
        if row.try_get::<String, _>("snapshot")? == alone_at(own) {
            self.state = State::Left {
                quiet: alone_at(own + 1),
            };
        }
        Ok(None)
    }
}

fn mark(row: &PgRow) -> sqlx::Result<BucketMark> {
    Ok(BucketMark {
        database: row.try_get("id")?,
        number: row.try_get("bucket_mark")?,
        served_ms: Some(row.try_get("now_ms")?),
    })
}

fn alone_at(transaction: i64) -> String {
    format!("{transaction}:{transaction}:")
}

const MARK: &str = "id::text, bucket_mark, \
                    (extract(epoch from clock_timestamp()) * 1000)::bigint as now_ms";
const DURABLE: &str = "select set_config('synchronous_commit', 'on', true) \
                       where current_setting('synchronous_commit') = 'off'";

pub struct Position {
    pub database: String,
    pub number: i64,
    pub now_ms: i64,
}

pub async fn position(conn: &mut PgConnection) -> sqlx::Result<Position> {
    let row = sqlx::query(AssertSqlSafe(format!("select {MARK} from instance")))
        .fetch_one(conn)
        .await?;
    Ok(Position {
        database: row.try_get("id")?,
        number: row.try_get("bucket_mark")?,
        now_ms: row.try_get("now_ms")?,
    })
}

pub async fn begin_epoch(conn: &mut PgConnection, mark: i64) -> sqlx::Result<()> {
    let mut tx = conn.begin().await?;
    sqlx::query("update instance set epoch = gen_random_uuid(), bucket_mark = $1")
        .bind(mark)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}
