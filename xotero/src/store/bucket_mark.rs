use sqlx::postgres::PgRow;
use sqlx::{AssertSqlSafe, Connection, PgConnection, Row};

use super::Db;
use crate::s3::{BucketMark, LeftMark, S3Error, Seen, Storage, Write};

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

pub enum Whose<'a> {
    Own(&'a BucketMark),
    Foreign(ForeignMark),
    Nobody,
}

impl<'a> Whose<'a> {
    pub fn of(left: &'a LeftMark, database: &str) -> Self {
        let theirs = match left {
            LeftMark::Mark(mark) if mark.database == database => return Self::Own(mark),
            LeftMark::Mark(mark) => Some(mark.database.clone()),
            LeftMark::Unreadable => None,
            LeftMark::Nothing => return Self::Nobody,
        };
        Self::Foreign(ForeignMark {
            ours: database.to_owned(),
            theirs,
        })
    }
}

#[derive(PartialEq)]
pub struct ForeignMark {
    ours: String,
    theirs: Option<String>,
}

const CHECK: &str = "Check the name of the bucket. Run xotero restored --take-over-bucket only if \
                     no other installation uses it.";
const WILL_DELETE: &str = "The collector deletes every file in the bucket that this database does \
                           not name, also the files of another installation, about an hour after \
                           this command. Check the name of the bucket. If it is wrong, set the \
                           right one and run this command again before that hour is over.";
pub const UNMARKED_FOR_THE_COLLECTOR: &str =
    "The bucket has no mark. The collector did not look for late uploads. A server that serves \
     leaves a mark within a minute.";
const REFUSED: &str = "The bucket refused the mark of this server, because the mark in the bucket \
                       changed after the server had read it. The server leaves that mark alone.";

impl std::fmt::Display for ForeignMark {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.theirs {
            Some(theirs) => write!(
                formatter,
                "The mark in this bucket is of another database. It names {theirs:?}."
            )?,
            None => write!(
                formatter,
                "The mark in this bucket cannot be read, so it may be of another database."
            )?,
        }
        write!(formatter, " This database is {:?}.", self.ours)
    }
}

fn deletes_nothing(waiting: i64) -> String {
    format!(
        "Until that mark is replaced, the collector of this database deletes nothing from the \
         bucket. Keys that wait for their delete: {waiting}."
    )
}

impl ForeignMark {
    pub fn at_the_server(&self, waiting: i64) -> String {
        format!(
            "{self} The server goes on and leaves that mark alone. {} A restore of this database \
             is not noticed until then. If another installation uses this bucket, it can still \
             delete a file that both have. {CHECK}",
            deletes_nothing(waiting)
        )
    }

    pub fn at_the_collector(&self, waiting: i64) -> String {
        format!(
            "{self} {} The collector did not look for late uploads. {CHECK}",
            deletes_nothing(waiting)
        )
    }

    pub fn stops_the_command(&self, waiting: i64) -> String {
        format!(
            "{self} Stopped. Nothing was changed. {} With --take-over-bucket this command has the \
             collector delete every file in the bucket that this database does not name, also the \
             files of another installation. {CHECK}",
            deletes_nothing(waiting)
        )
    }

    pub fn taken_over(&self) -> String {
        format!(
            "{self} --take-over-bucket replaces that mark. It is only for a bucket that no other \
             installation uses. {WILL_DELETE}"
        )
    }
}

pub fn unmarked_for_the_command() -> String {
    format!(
        "This bucket has no mark, so this command cannot tell whether another installation uses \
         it. {WILL_DELETE}"
    )
}

enum State {
    Unread,
    Foreign(ForeignMark),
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
        let (left, seen) = storage.read_mark().await?;
        let row = sqlx::query(AssertSqlSafe(format!(
            "select {MARK}, pg_current_snapshot()::text as snapshot from instance"
        )))
        .fetch_one(&mut *db.acquire().await?)
        .await?;
        let own = mark(&row)?;
        let starts = matches!(self.state, State::Unread | State::Foreign(_));
        match Whose::of(&left, &own.database) {
            Whose::Foreign(foreign) => {
                if !matches!(&self.state, State::Foreign(known) if *known == foreign) {
                    let waiting = db.run(waiting_deletes).await?;
                    tracing::warn!("{}", foreign.at_the_server(waiting));
                }
                self.state = State::Foreign(foreign);
                return Ok(None);
            }
            Whose::Own(mark) if starts && mark.number > own.number => {
                return Ok(Some(Behind {
                    database: own.number,
                    bucket: mark.number,
                }));
            }
            Whose::Nobody if starts && own.number > 0 => tracing::warn!(
                "the bucket has no mark of this database; if either was restored from a \
                 backup, stop the server and run xotero restored"
            ),
            Whose::Own(_) | Whose::Nobody => {}
        }
        if let State::Left { quiet } = &self.state {
            if row.try_get::<String, _>("snapshot")? == *quiet {
                self.write(storage, &seen, own).await?;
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
        if self.write(storage, &seen, mark(&row)?).await? == Write::Refused {
            return Ok(None);
        }
        let own: i64 = row.try_get("own")?;
        if row.try_get::<String, _>("snapshot")? == alone_at(own) {
            self.state = State::Left {
                quiet: alone_at(own + 1),
            };
        }
        Ok(None)
    }

    async fn write(
        &mut self,
        storage: &Storage,
        seen: &Seen,
        mark: BucketMark,
    ) -> Result<Write, S3Error> {
        let written = storage.write_mark(seen, mark).await?;
        if written == Write::Refused {
            tracing::warn!("{REFUSED}");
            self.state = State::Unread;
        }
        Ok(written)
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

pub async fn foreign_mark(db: Db<'_>, storage: &Storage) -> Result<Option<ForeignMark>, Fault> {
    let (left, _) = storage.read_mark().await?;
    let own = db.run(position).await?;
    Ok(match Whose::of(&left, &own.database) {
        Whose::Foreign(foreign) => Some(foreign),
        Whose::Own(_) | Whose::Nobody => None,
    })
}

pub async fn waiting_deletes(conn: &mut PgConnection) -> sqlx::Result<i64> {
    sqlx::query_scalar("select count(*) from blob_retirements")
        .fetch_one(conn)
        .await
}

pub async fn begin_epoch(conn: &mut PgConnection, mark: i64) -> sqlx::Result<()> {
    let mut tx = conn.begin().await?;
    sqlx::query("update instance set epoch = gen_random_uuid(), bucket_mark = $1")
        .bind(mark)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}
