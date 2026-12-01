use std::collections::HashSet;

use serde_json::{Map, Value};
use sqlx::{PgConnection, PgPool, Row};

use crate::domain::LibraryId;

use super::{guarded_version, no_change, version_map, Outcome};

/// `{itemKey: version}` for full-text content changed after `since`. The version
/// is the row's own (the library version at which it last changed), so it equals
/// the per-item download's `Last-Modified-Version` and the client skips
/// re-downloading content it already holds.
pub async fn fulltext_versions(
    pool: &PgPool,
    library_id: LibraryId,
    since: i64,
) -> sqlx::Result<Value> {
    let rows = sqlx::query(
        "select f.item_key, f.version from fulltext f \
         join object o on o.library_id = f.library_id and o.kind = 'item' and o.key = f.item_key \
         where f.library_id = $1 and f.version > $2",
    )
    .bind(library_id.get())
    .bind(since)
    .fetch_all(pool)
    .await?;
    Ok(version_map(rows, "item_key"))
}

/// Full-text content for one item as `(row_version, {content, indexedChars, …})`.
pub async fn fulltext_item(
    pool: &PgPool,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<Option<(i64, Value)>> {
    let row = sqlx::query(
        "select f.content, f.indexed_chars, f.total_chars, f.indexed_pages, f.total_pages, f.version \
         from fulltext f \
         join object o on o.library_id = f.library_id and o.kind = 'item' and o.key = f.item_key \
         where f.library_id = $1 and f.item_key = $2",
    )
    .bind(library_id.get())
    .bind(item_key)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|r| {
        let mut data = Map::new();
        data.insert("content".into(), Value::from(r.get::<String, _>("content")));
        for (name, column) in [
            ("indexedChars", "indexed_chars"),
            ("totalChars", "total_chars"),
            ("indexedPages", "indexed_pages"),
            ("totalPages", "total_pages"),
        ] {
            let count = r.get::<i64, _>(column);
            if count != 0 {
                data.insert(name.into(), Value::from(count));
            }
        }
        (r.get::<i64, _>("version"), Value::Object(data))
    }))
}

pub enum FulltextItemWrite {
    Missing,
    Invalid,
    Written(i64),
}

pub async fn write_fulltext_item(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    key: &str,
    item: Option<&Value>,
) -> sqlx::Result<Outcome<FulltextItemWrite>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    if super::mutation_authority::lock_mutation_authority(&mut tx, &proof)
        .await?
        .is_none()
    {
        return Ok(Outcome::Denied);
    }
    let indexable: bool = sqlx::query_scalar(
        "select exists (select 1 from object where library_id = $1 and kind = 'item' \
         and key = $2 and item_type = 'attachment' \
         and data->>'linkMode' is distinct from 'linked_url')",
    )
    .bind(library_id.get())
    .bind(key)
    .fetch_one(&mut *tx)
    .await?;
    if !indexable {
        return Ok(Outcome::Done(FulltextItemWrite::Missing));
    }
    let Some(item) = item else {
        return Ok(Outcome::Done(FulltextItemWrite::Invalid));
    };
    let version = match guarded_version(&mut tx, library_id, None).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    upsert_fulltext(&mut tx, library_id, key, item, version).await?;
    tx.commit().await?;
    Ok(Outcome::Done(FulltextItemWrite::Written(version)))
}

#[derive(Default)]
pub struct FulltextBatchReport {
    pub successful: Map<String, Value>,
    pub failed: Map<String, Value>,
}

pub async fn write_fulltext(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    batch: Vec<Value>,
    expected: Option<i64>,
) -> sqlx::Result<Outcome<(i64, FulltextBatchReport)>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    if super::mutation_authority::lock_mutation_authority(&mut tx, &proof)
        .await?
        .is_none()
    {
        return Ok(Outcome::Denied);
    }
    let keys: Vec<&str> = batch
        .iter()
        .map(|item| item.get("key").and_then(Value::as_str).unwrap_or_default())
        .collect();
    let existing: HashSet<String> = if keys.iter().any(|key| !key.is_empty()) {
        sqlx::query_scalar::<_, String>(
            "select key from object where library_id = $1 and kind = 'item' and key = any($2)",
        )
        .bind(library_id.get())
        .bind(&keys)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect()
    } else {
        HashSet::new()
    };
    let mut report = FulltextBatchReport::default();
    let mut writable = Vec::new();
    for (index, (key, item)) in keys.into_iter().zip(&batch).enumerate() {
        let message = if key.is_empty() {
            "Item key not provided"
        } else if !existing.contains(key) {
            "Item not found in library"
        } else {
            writable.push((index, key, item));
            continue;
        };
        report.failed.insert(
            index.to_string(),
            serde_json::json!({ "key": key, "code": 400, "message": message }),
        );
    }
    if writable.is_empty() {
        return Ok(match no_change(&mut tx, library_id, expected).await? {
            Outcome::Done(version) => Outcome::Done((version, report)),
            Outcome::Conflict(current) => Outcome::Conflict(current),
            Outcome::Denied => Outcome::Denied,
        });
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    for (index, key, item) in writable {
        upsert_fulltext(&mut tx, library_id, key, item, version).await?;
        report
            .successful
            .insert(index.to_string(), serde_json::json!({ "key": key }));
    }
    tx.commit().await?;
    Ok(Outcome::Done((version, report)))
}

pub(super) async fn remove_fulltext(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
) -> sqlx::Result<()> {
    sqlx::query("delete from fulltext where library_id = $1 and item_key = $2")
        .bind(library_id.get())
        .bind(key)
        .execute(conn)
        .await?;
    Ok(())
}

async fn upsert_fulltext(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    item: &Value,
    version: i64,
) -> sqlx::Result<()> {
    let content = item
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let count = |name: &str| item.get(name).and_then(Value::as_i64).unwrap_or(0);
    sqlx::query(
        "insert into fulltext \
         (library_id, item_key, content, indexed_chars, total_chars, \
          indexed_pages, total_pages, version) \
         values ($1, $2, $3, $4, $5, $6, $7, $8) \
         on conflict (library_id, item_key) \
         do update set content = $3, indexed_chars = $4, total_chars = $5, \
            indexed_pages = $6, total_pages = $7, version = $8",
    )
    .bind(library_id.get())
    .bind(key)
    .bind(content)
    .bind(count("indexedChars"))
    .bind(count("totalChars"))
    .bind(count("indexedPages"))
    .bind(count("totalPages"))
    .bind(version)
    .execute(conn)
    .await?;
    Ok(())
}
