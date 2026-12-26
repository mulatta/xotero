use super::bucket_mark::{position, Behind, Fault, ForeignMark, Whose};
use super::restored::queue_unnamed;
use super::Db;
use crate::domain::Digest;
use crate::s3::Storage;

pub enum Looked {
    Queued(u64),
    Behind(Behind),
    Foreign(ForeignMark),
    Unmarked,
}

pub async fn queue_late_objects(db: Db<'_>, storage: &Storage) -> Result<Looked, Fault> {
    let (left, _) = storage.read_mark().await?;
    let own = position(&mut *db.acquire().await?).await?;
    let mark = match Whose::of(&left, &own.database) {
        Whose::Own(mark) => mark,
        Whose::Foreign(foreign) => return Ok(Looked::Foreign(foreign)),
        Whose::Nobody => return Ok(Looked::Unmarked),
    };
    if mark.number > own.number {
        return Ok(Looked::Behind(Behind {
            database: own.number,
            bucket: mark.number,
        }));
    }
    let mut queued = 0;
    let mut token = None;
    loop {
        let listed = storage.list(token).await?;
        let mut late = Vec::new();
        for digest in unknown(db, &listed.keys).await? {
            if storage.holds_from(&own.database, &digest).await? {
                late.push(digest);
            }
        }
        if !late.is_empty() {
            queued += queue_unnamed(&mut *db.acquire().await?, &late).await?;
        }
        token = listed.next;
        if token.is_none() {
            return Ok(Looked::Queued(queued));
        }
    }
}

async fn unknown(db: Db<'_>, keys: &[Digest]) -> sqlx::Result<Vec<Digest>> {
    let keys: Vec<&str> = keys.iter().map(Digest::key).collect();
    let unknown: Vec<String> = sqlx::query_scalar(
        "select key from unnest($1::text[]) as key \
         where not exists (select 1 from files where sha256 = key) \
           and not exists (select 1 from uploads where sha256 = key) \
           and not exists (select 1 from blob_retirements where blob_key = key)",
    )
    .bind(&keys)
    .fetch_all(&mut *db.acquire().await?)
    .await?;
    Ok(unknown
        .iter()
        .filter_map(|key| Digest::parse(key))
        .collect())
}
