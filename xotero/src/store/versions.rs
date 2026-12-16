use serde_json::{Map, Value};
use sqlx::postgres::{PgExecutor, PgRow};
use sqlx::Row;

use super::Db;

use crate::domain::LibraryId;

pub(crate) fn version_map(rows: Vec<PgRow>, key_col: &str) -> Value {
    let mut map = Map::new();
    for row in rows {
        map.insert(row.get(key_col), Value::from(row.get::<i64, _>("version")));
    }
    Value::Object(map)
}

pub async fn current_version<'e>(
    executor: impl PgExecutor<'e>,
    library_id: LibraryId,
) -> sqlx::Result<i64> {
    let row = sqlx::query("select version from library where id = $1")
        .bind(library_id.get())
        .fetch_one(executor)
        .await?;
    Ok(row.get("version"))
}

pub async fn deleted(db: Db<'_>, library_id: LibraryId, since: i64) -> sqlx::Result<Value> {
    let rows = sqlx::query("select kind, key from deletion where library_id = $1 and version > $2")
        .bind(library_id.get())
        .bind(since)
        .fetch_all(&mut *db.acquire().await?)
        .await?;
    let (mut collections, mut searches, mut items, mut settings, mut tags) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for row in rows {
        let key: String = row.get("key");
        match row.get::<String, _>("kind").as_str() {
            "collection" => collections.push(Value::from(key)),
            "search" => searches.push(Value::from(key)),
            "setting" => settings.push(Value::from(key)),
            "tag" => tags.push(Value::from(key)),
            _ => items.push(Value::from(key)),
        }
    }
    Ok(serde_json::json!({
        "collections": collections,
        "searches": searches,
        "items": items,
        "settings": settings,
        "tags": tags,
    }))
}
