use std::{borrow::Cow, collections::HashMap};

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
         where f.library_id = $1 and f.version > $2 and o.item_type = 'attachment'",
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
         where f.library_id = $1 and f.item_key = $2 and o.item_type = 'attachment' \
         and o.data->>'linkMode' is distinct from 'linked_url'",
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
    let content = item["content"].as_str().unwrap_or_default();
    upsert_fulltext(&mut tx, library_id, key, content, item, version).await?;
    tx.commit().await?;
    Ok(Outcome::Done(FulltextItemWrite::Written(version)))
}

#[derive(Default, serde::Serialize)]
pub struct FulltextBatchReport {
    successful: Map<String, Value>,
    success: Map<String, Value>,
    unchanged: Map<String, Value>,
    failed: Map<String, Value>,
}

pub async fn write_fulltext(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    batch: Vec<Value>,
    expected: i64,
) -> sqlx::Result<Outcome<(i64, FulltextBatchReport)>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    if super::mutation_authority::lock_mutation_authority(&mut tx, &proof)
        .await?
        .is_none()
    {
        return Ok(Outcome::Denied);
    }
    let current = match no_change(&mut tx, library_id, Some(expected)).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    let keys: Vec<&str> = batch
        .iter()
        .filter_map(|item| item.get("key").and_then(Value::as_str))
        .filter(|key| !key.is_empty() && !key.contains('\0'))
        .collect();
    let existing: HashMap<String, bool> = if keys.is_empty() {
        HashMap::new()
    } else {
        sqlx::query_as(
            "select key, item_type is not distinct from 'attachment' \
             from object where library_id = $1 and kind = 'item' and key = any($2)",
        )
        .bind(library_id.get())
        .bind(&keys)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect()
    };
    let mut report = FulltextBatchReport::default();
    let mut version = current;
    for (index, item) in batch.iter().enumerate() {
        let key = item.get("key").filter(|key| !key.is_null());
        match batch_content(&existing, library_id, index, key, item) {
            Ok((key, content)) => {
                version += 1;
                upsert_fulltext(&mut tx, library_id, key, &content, item, version).await?;
                report
                    .successful
                    .insert(index.to_string(), serde_json::json!({ "key": key }));
                report.success.insert(index.to_string(), Value::from(key));
            }
            Err((code, message)) => {
                let mut failure = serde_json::json!({ "code": code, "message": message });
                if let Some(key) = key.filter(|key| key.as_str() != Some("")) {
                    failure["key"] = key.clone();
                }
                report.failed.insert(index.to_string(), failure);
            }
        }
    }
    if version != current {
        sqlx::query("update library set version = $2 where id = $1")
            .bind(library_id.get())
            .bind(version)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Outcome::Done((version, report)))
}

fn batch_content<'a>(
    existing: &HashMap<String, bool>,
    library_id: LibraryId,
    index: usize,
    key: Option<&'a Value>,
    item: &'a Value,
) -> Result<(&'a str, Cow<'a, str>), (u16, String)> {
    if !item.is_object() {
        return Err((
            400,
            format!(
                "Invalid value for index {index} in uploaded data; expected JSON full-text object"
            ),
        ));
    }
    let key = key.ok_or_else(|| (400, "Item key not provided".into()))?;
    let key = key
        .as_str()
        .ok_or_else(|| (400, "Invalid item key".into()))?;
    match existing.get(key) {
        Some(true) => {}
        Some(false) => {
            return Err((
                400,
                "Full-text content can only be added for attachments".into(),
            ));
        }
        None if key.as_bytes().windows(8).any(|part| {
            part.iter()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
        }) =>
        {
            let key = key
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;");
            return Err((
                400,
                format!("Item {}/{key} not found in library", library_id.get()),
            ));
        }
        None => return Err((500, "An error occurred".into())),
    }
    let content = match item.get("content") {
        None | Some(Value::Null | Value::Bool(false)) => Cow::Borrowed(""),
        Some(Value::Bool(true)) => Cow::Borrowed("1"),
        Some(Value::String(content)) => Cow::Borrowed(content.as_str()),
        Some(Value::Number(number)) => Cow::Owned(number.to_string()),
        Some(Value::Array(_)) => Cow::Borrowed("Array"),
        Some(Value::Object(_)) => return Err((400, "Invalid full-text content".into())),
    };
    Ok((key, content))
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

fn clean_content(content: &str) -> Cow<'_, str> {
    let strip = |ch| matches!(ch, '\x00'..='\x08' | '\x0b'..='\x1f' | '\x7f');
    let Some(first) = content.find(strip) else {
        return Cow::Borrowed(content);
    };
    let mut cleaned = String::with_capacity(content.len() - 1);
    cleaned.push_str(&content[..first]);
    cleaned.extend(content[first..].chars().filter(|&ch| !strip(ch)));
    Cow::Owned(cleaned)
}

async fn upsert_fulltext(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    content: &str,
    item: &Value,
    version: i64,
) -> sqlx::Result<()> {
    let content = clean_content(content);
    let count = |name: &str| match &item[name] {
        Value::Number(value) => value
            .as_i64()
            .or_else(|| value.as_f64().map(|value| value as i64))
            .unwrap_or_default(),
        Value::String(value) => value
            .trim()
            .parse::<i64>()
            .or_else(|_| value.trim().parse::<f64>().map(|value| value as i64))
            .unwrap_or_default(),
        Value::Bool(value) => i64::from(*value),
        Value::Array(values) => i64::from(!values.is_empty()),
        Value::Object(_) => 1,
        Value::Null => 0,
    };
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
    .bind(content.as_ref())
    .bind(count("indexedChars"))
    .bind(count("totalChars"))
    .bind(count("indexedPages"))
    .bind(count("totalPages"))
    .bind(version)
    .execute(conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_ascii_controls_except_tab_and_lf() {
        let controls: String = (0..32).map(char::from).collect();
        let content = format!("앞{controls}\u{007f}뒤\u{0085}é 😀");
        assert_eq!(clean_content(&content), "앞\t\n뒤\u{0085}é 😀");
    }

    #[test]
    fn borrows_content_that_needs_no_changes() {
        let content = "앞\té\n뒤😀";
        assert!(matches!(clean_content(content), Cow::Borrowed(value) if value == content));
    }
}
