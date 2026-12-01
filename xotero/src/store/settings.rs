use std::cmp::Ordering;

use serde_json::{Map, Value};
use sqlx::{PgConnection, PgExecutor, PgPool, Row};

use crate::domain::LibraryId;

use super::{guarded_version, no_change, Outcome};

pub(super) async fn remove_personal_last_page(
    conn: &mut PgConnection,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<()> {
    sqlx::query("delete from setting where library_id = $1 and key = 'lastPageIndex_u_' || $2")
        .bind(library_id.get())
        .bind(item_key)
        .execute(conn)
        .await?;
    Ok(())
}

pub async fn settings(pool: &PgPool, library_id: LibraryId) -> sqlx::Result<Value> {
    let rows = sqlx::query("select key, version, value from setting where library_id = $1")
        .bind(library_id.get())
        .fetch_all(pool)
        .await?;
    let mut map = Map::new();
    for row in rows {
        let value: Value = row.get("value");
        map.insert(
            row.get("key"),
            serde_json::json!({ "value": value, "version": row.get::<i64, _>("version") }),
        );
    }
    Ok(Value::Object(map))
}

pub(crate) async fn setting<'e>(
    conn: impl PgExecutor<'e>,
    library_id: LibraryId,
    key: &str,
) -> sqlx::Result<Option<(i64, Value)>> {
    sqlx::query_as("select version, value from setting where library_id = $1 and key = $2")
        .bind(library_id.get())
        .bind(key)
        .fetch_optional(conn)
        .await
}

pub(crate) enum SettingEdit {
    Put {
        value: Value,
        expected: Option<i64>,
        body_version_sign: Ordering,
    },
    Delete,
}

pub(crate) enum SettingEditResult {
    Done(i64),
    Stale(i64),
    Missing,
    VersionRequired,
    Denied,
}

pub(crate) async fn edit_setting(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    key: &str,
    edit: SettingEdit,
) -> sqlx::Result<SettingEditResult> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    let Some(access) = super::mutation_authority::lock_mutation_authority(&mut tx, &proof).await?
    else {
        return Ok(SettingEditResult::Denied);
    };
    let current = setting(&mut *tx, library_id, key).await?;
    if matches!(edit, SettingEdit::Delete) && current.is_none() {
        return Ok(SettingEditResult::Missing);
    }
    if super::mutation_authority::protected_setting(access, key) {
        return Ok(SettingEditResult::Denied);
    }

    match (&edit, &current) {
        (SettingEdit::Put { expected: None, .. }, Some(_)) => {
            return Ok(SettingEditResult::VersionRequired);
        }
        (
            SettingEdit::Put {
                expected: Some(expected),
                ..
            },
            Some((version, _)),
        ) if expected < version => {
            return Ok(SettingEditResult::Stale(*version));
        }
        (
            SettingEdit::Put {
                expected,
                body_version_sign,
                ..
            },
            None,
        ) => {
            if expected.is_some_and(|version| version > 0) || *body_version_sign == Ordering::Less {
                let version = super::current_version(&mut *tx, library_id).await?;
                return Ok(SettingEditResult::Stale(version));
            }
            if *body_version_sign == Ordering::Greater {
                return Ok(SettingEditResult::Missing);
            }
        }
        (SettingEdit::Put { value, .. }, Some((_, stored))) if value == stored => {
            let version = super::current_version(&mut *tx, library_id).await?;
            return Ok(SettingEditResult::Done(version));
        }
        _ => {}
    }

    let version = match guarded_version(&mut tx, library_id, None).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(SettingEditResult::Stale(current)),
        Outcome::Denied => return Ok(SettingEditResult::Denied),
    };
    match edit {
        SettingEdit::Put { value, .. } => {
            save_setting(&mut tx, library_id, key, version, &value).await?;
            sqlx::query(
                "delete from deletion where library_id = $1 and kind = 'setting' and key = $2",
            )
            .bind(library_id.get())
            .bind(key)
            .execute(&mut *tx)
            .await?;
        }
        SettingEdit::Delete => remove_setting(&mut tx, library_id, key, version).await?,
    }
    tx.commit().await?;
    Ok(SettingEditResult::Done(version))
}

async fn save_setting(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    version: i64,
    value: &Value,
) -> sqlx::Result<()> {
    sqlx::query(
        "insert into setting (library_id, key, version, value) values ($1, $2, $3, $4) \
         on conflict (library_id, key) do update set version = $3, value = $4",
    )
    .bind(library_id.get())
    .bind(key)
    .bind(version)
    .bind(value)
    .execute(conn)
    .await?;
    Ok(())
}

async fn remove_setting(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    version: i64,
) -> sqlx::Result<()> {
    sqlx::query("delete from setting where library_id = $1 and key = $2")
        .bind(library_id.get())
        .bind(key)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "insert into deletion (library_id, kind, key, version) values ($1, 'setting', $2, $3) \
         on conflict (library_id, kind, key) do update set version = $3",
    )
    .bind(library_id.get())
    .bind(key)
    .bind(version)
    .execute(conn)
    .await?;
    Ok(())
}

/// Store a `{key: {value}}` settings object.
pub async fn write_settings(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    body: Value,
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    let Some(access) = super::mutation_authority::lock_mutation_authority(&mut tx, &proof).await?
    else {
        return Ok(Outcome::Denied);
    };
    if body.as_object().is_some_and(|entries| {
        entries
            .keys()
            .any(|key| super::mutation_authority::protected_setting(access, key))
    }) {
        return Ok(Outcome::Denied);
    }
    if body.as_object().is_none_or(|m| m.is_empty()) {
        return no_change(&mut tx, library_id, expected).await;
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    if let Value::Object(entries) = body {
        for (key, entry) in entries {
            let value = entry.get("value").cloned().unwrap_or(entry);
            save_setting(&mut tx, library_id, &key, version, &value).await?;
        }
    }
    tx.commit().await?;
    Ok(Outcome::Done(version))
}

/// Delete the named settings, recording each in the deletion log so `/deleted`
/// can propagate the removal. Returns the new library version or a conflict.
pub async fn delete_settings(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    keys: &[String],
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    let Some(access) = super::mutation_authority::lock_mutation_authority(&mut tx, &proof).await?
    else {
        return Ok(Outcome::Denied);
    };
    if keys
        .iter()
        .any(|key| super::mutation_authority::protected_setting(access, key))
    {
        return Ok(Outcome::Denied);
    }
    if keys.is_empty() {
        return no_change(&mut tx, library_id, expected).await;
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    for key in keys {
        remove_setting(&mut tx, library_id, key, version).await?;
    }
    tx.commit().await?;
    Ok(Outcome::Done(version))
}
