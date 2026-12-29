use sqlx::{AssertSqlSafe, PgConnection, Row};

use super::retirements::{reclaim, retire, Reclaim};
use super::Db;
use crate::domain::{Digest, LibraryAccess, LibraryId, RecordId, RequestContext, UploadId};
use crate::http::routes::Needs;
use crate::limits::MAX_FILES_DELETED;
use crate::s3::{UPLOAD_BODY_SECONDS, UPLOAD_KEEP_SECONDS, UPLOAD_SETTLE_MARGIN_SECONDS};
use crate::sync::model::Millis;

const MILLIS: &str = "(extract(epoch from expires_at) * 1000)::bigint";

/// Call only inside a transaction, after all library/authority/object locks.
/// Sort actual advisory IDs so hash collisions serialize rather than deadlock.
pub(super) async fn lock_blob_keys(conn: &mut PgConnection, keys: &[&str]) -> sqlx::Result<()> {
    let ids: Vec<i32> = sqlx::query_scalar(
        "select distinct hashtext(key) as id from unnest($1::text[]) as key order by id",
    )
    .bind(keys)
    .fetch_all(&mut *conn)
    .await?;
    for id in ids {
        // Two-int namespace is disjoint from single-bigint identity locks.
        sqlx::query("select pg_advisory_xact_lock(1481593922, $1)")
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

pub(super) async fn lock_library_files(
    conn: &mut PgConnection,
    library: LibraryId,
) -> sqlx::Result<Option<Vec<String>>> {
    let keys: Vec<String> = sqlx::query_scalar(
        "select distinct sha256 from files where library_id = $1 order by sha256 limit $2",
    )
    .bind(library)
    .bind(MAX_FILES_DELETED as i64 + 1)
    .fetch_all(&mut *conn)
    .await?;
    if keys.len() > MAX_FILES_DELETED {
        return Ok(None);
    }
    let locked: Vec<&str> = keys.iter().map(String::as_str).collect();
    lock_blob_keys(conn, &locked).await?;
    Ok(Some(keys))
}

pub(super) async fn remove_library_files(
    conn: &mut PgConnection,
    library: LibraryId,
    keys: &[String],
) -> sqlx::Result<()> {
    sqlx::query("delete from files where library_id = $1")
        .bind(library)
        .execute(&mut *conn)
        .await?;
    for key in keys {
        retire(conn, key).await?;
    }
    Ok(())
}

async fn access(
    conn: &mut PgConnection,
    library: LibraryId,
    context: &RequestContext,
) -> sqlx::Result<Option<LibraryAccess>> {
    let user = context.principal.user_id;
    super::library_access(conn, user, context.api_key_id, library).await
}

pub enum Asked {
    Missing,
    Denied,
    Present,
    Deleting { seconds: i64 },
    Issued(UploadId),
}

pub async fn ask_upload(
    db: Db<'_>,
    library: LibraryId,
    context: &RequestContext,
    needs: Needs,
    digest: &Digest,
    size: u32,
    expires: Millis,
) -> sqlx::Result<Asked> {
    let mut tx = db.begin().await?;
    let Some(access) = access(&mut tx, library, context).await? else {
        return Ok(Asked::Missing);
    };
    if !access.allows(needs) {
        return Ok(Asked::Denied);
    }
    lock_blob_keys(&mut tx, &[digest.key()]).await?;
    let present: bool = sqlx::query_scalar(
        "select exists (select 1 from files \
         where library_id = $1 and sha256 = $2 and not missing)",
    )
    .bind(library)
    .bind(digest.key())
    .fetch_one(&mut *tx)
    .await?;
    if present {
        return Ok(Asked::Present);
    }
    if let Reclaim::Deleting { seconds } = reclaim(&mut tx, digest.key()).await? {
        return Ok(Asked::Deleting { seconds });
    }
    let upload = sqlx::query_scalar(
        "insert into uploads (expires_at, size, account_id, library_id, sha256) \
         values (timestamptz 'epoch' + $1 * interval '1 millisecond', $2, $3, $4, $5) \
         returning id",
    )
    .bind(expires.0 as f64)
    .bind(i64::from(size))
    .bind(context.principal.user_id)
    .bind(library)
    .bind(digest.key())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Asked::Issued(upload))
}

pub enum Pending {
    Missing,
    Denied,
    Finished(Millis),
    Waiting { digest: Digest, size: u64 },
}

pub async fn pending_upload(
    db: Db<'_>,
    library: LibraryId,
    context: &RequestContext,
    needs: Needs,
    upload: UploadId,
) -> sqlx::Result<Pending> {
    let mut conn = db.acquire().await?;
    let row = sqlx::query(AssertSqlSafe(format!(
        "select sha256, size, finished, {MILLIS} as expires, \
                clock_timestamp() < expires_at as kept, \
                clock_timestamp() < expires_at + $4 * interval '1 second' as open \
         from uploads where id = $1 and account_id = $2 and library_id = $3"
    )))
    .bind(upload)
    .bind(context.principal.user_id)
    .bind(library)
    .bind(f64::from(UPLOAD_BODY_SECONDS))
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Pending::Missing);
    };
    let Some(access) = access(&mut conn, library, context).await? else {
        return Ok(Pending::Missing);
    };
    if !access.allows(needs) {
        return Ok(Pending::Denied);
    }
    let finished: bool = row.try_get("finished")?;
    let live: bool = row.try_get(if finished { "kept" } else { "open" })?;
    if !live {
        return Ok(Pending::Missing);
    }
    if finished {
        return Ok(Pending::Finished(Millis(row.try_get("expires")?)));
    }
    let digest: String = row.try_get("sha256")?;
    let size: i64 = row.try_get("size")?;
    match (Digest::parse(&digest), u64::try_from(size)) {
        (Some(digest), Ok(size)) => Ok(Pending::Waiting { digest, size }),
        _ => Err(sqlx::Error::Protocol(
            "an upload that this version cannot read".into(),
        )),
    }
}

pub async fn finish_upload(db: Db<'_>, upload: UploadId) -> sqlx::Result<Option<Millis>> {
    let mut conn = db.acquire().await?;
    let finished: Option<i64> = sqlx::query_scalar(AssertSqlSafe(format!(
        "update uploads set finished = true, \
                expires_at = greatest(expires_at + $2 * interval '1 second', \
                                      clock_timestamp() + $3 * interval '1 second') \
         where id = $1 and not finished \
           and clock_timestamp() < expires_at + $4 * interval '1 second' \
         returning {MILLIS}"
    )))
    .bind(upload)
    .bind(f64::from(
        UPLOAD_BODY_SECONDS + UPLOAD_SETTLE_MARGIN_SECONDS,
    ))
    .bind(f64::from(UPLOAD_KEEP_SECONDS))
    .bind(f64::from(UPLOAD_BODY_SECONDS))
    .fetch_optional(&mut *conn)
    .await?;
    if finished.is_some() {
        return Ok(finished.map(Millis));
    }
    let again: Option<i64> = sqlx::query_scalar(AssertSqlSafe(format!(
        "select {MILLIS} from uploads \
         where id = $1 and finished and clock_timestamp() < expires_at"
    )))
    .bind(upload)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(again.map(Millis))
}

pub enum Held {
    Missing,
    Denied,
    Lost,
    File {
        digest: String,
        content_type: String,
    },
}

pub async fn held_file(
    db: Db<'_>,
    library: LibraryId,
    context: &RequestContext,
    needs: Needs,
    attachment: RecordId,
) -> sqlx::Result<Held> {
    let mut conn = db.acquire().await?;
    let Some(access) = access(&mut conn, library, context).await? else {
        return Ok(Held::Missing);
    };
    if !access.allows(needs) {
        return Ok(Held::Denied);
    }
    let row = sqlx::query(
        "select sha256, content_type, missing from files \
         where library_id = $1 and attachment_id = $2",
    )
    .bind(library)
    .bind(attachment)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Held::Missing);
    };
    if row.try_get("missing")? {
        return Ok(Held::Lost);
    }
    Ok(Held::File {
        digest: row.try_get("sha256")?,
        content_type: row.try_get("content_type")?,
    })
}

pub enum Texted {
    Missing,
    Denied,
    Changed,
    TooManyWords,
    TooSlow,
    Stored,
}

const PROGRAM_LIMIT_EXCEEDED: &str = "54000";
const QUERY_CANCELED: &str = "57014";
const TEXT_INDEX_MILLIS: i64 = 5_000;

pub async fn put_text(
    db: Db<'_>,
    library: LibraryId,
    context: &RequestContext,
    needs: Needs,
    attachment: RecordId,
    digest: &Digest,
    text: &str,
) -> sqlx::Result<Texted> {
    let mut tx = db.begin().await?;
    let Some(access) = access(&mut tx, library, context).await? else {
        return Ok(Texted::Missing);
    };
    if !access.allows(needs) {
        return Ok(Texted::Denied);
    }
    let held: Option<String> = sqlx::query_scalar(
        "select sha256 from files where library_id = $1 and attachment_id = $2 for share",
    )
    .bind(library)
    .bind(attachment)
    .fetch_optional(&mut *tx)
    .await?;
    match held {
        None => return Ok(Texted::Missing),
        Some(held) if held != digest.key() => return Ok(Texted::Changed),
        Some(_) => {}
    }
    sqlx::query(
        "select set_config('statement_timeout', \
                least($1, nullif(setting::bigint, 0))::text, true) \
         from pg_settings where name = 'statement_timeout'",
    )
    .bind(TEXT_INDEX_MILLIS)
    .execute(&mut *tx)
    .await?;
    let stored = sqlx::query(
        "insert into file_text (library_id, attachment_id, sha256, words) \
         values ($1, $2, $3, to_tsvector('simple', $4)) \
         on conflict (library_id, attachment_id) do update \
         set sha256 = excluded.sha256, words = excluded.words",
    )
    .bind(library)
    .bind(attachment)
    .bind(digest.key())
    .bind(text)
    .execute(&mut *tx)
    .await;
    match stored {
        Ok(_) => {
            tx.commit().await?;
            Ok(Texted::Stored)
        }
        Err(sqlx::Error::Database(error)) => match error.code().as_deref() {
            Some(PROGRAM_LIMIT_EXCEEDED) => Ok(Texted::TooManyWords),
            Some(QUERY_CANCELED) => Ok(Texted::TooSlow),
            _ => Err(sqlx::Error::Database(error)),
        },
        Err(error) => Err(error),
    }
}

pub enum Found {
    Missing,
    Denied,
    Attachments { ids: Vec<RecordId>, more: bool },
}

pub async fn search_text(
    db: Db<'_>,
    library: LibraryId,
    context: &RequestContext,
    needs: Needs,
    words: &str,
    most: usize,
) -> sqlx::Result<Found> {
    let mut conn = db.acquire().await?;
    let Some(access) = access(&mut conn, library, context).await? else {
        return Ok(Found::Missing);
    };
    if !access.allows(needs) {
        return Ok(Found::Denied);
    }
    let mut ids: Vec<RecordId> = sqlx::query_scalar(
        "select attachment_id from file_text \
         where library_id = $1 and words @@ websearch_to_tsquery('simple', $2) limit $3",
    )
    .bind(library)
    .bind(words)
    .bind(most as i64 + 1)
    .fetch_all(&mut *conn)
    .await?;
    let more = ids.len() > most;
    ids.truncate(most);
    Ok(Found::Attachments { ids, more })
}
