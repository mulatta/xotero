use std::cmp::Ordering;

use serde_json::{Map, Number, Value};
use sqlx::{PgConnection, PgExecutor};

use super::Db;

use crate::domain::{Capped, GroupId, LibraryAccess, LibraryId};
use crate::envelope::LibraryKind;

use super::mutation_authority::Permission;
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

pub(super) async fn remove_member_last_pages(
    conn: &mut PgConnection,
    group_id: GroupId,
    item_key: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "delete from setting s using group_memberships m, personal_libraries p
         where m.group_id = $1 and p.user_id = m.user_id and s.library_id = p.library_id
           and s.key = 'lastPageIndex_g' || $1 || '_' || $2",
    )
    .bind(group_id.get())
    .bind(item_key)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn settings(db: Db<'_>, library_id: LibraryId, since: i64) -> sqlx::Result<(i64, Value)> {
    sqlx::query_as(
        "select l.version, coalesce((
             select jsonb_object_agg(key, jsonb_build_object('value', value, 'version', version))
             from setting where library_id = l.id and ($2 = 0 or version > $2)
         ), '{}'::jsonb) from library l where l.id = $1",
    )
    .bind(library_id.get())
    .bind(since)
    .fetch_one(&mut *db.acquire().await?)
    .await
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
    Invalid(String),
}

pub(crate) async fn edit_setting(
    store: &super::Store,
    proof: super::MutationProof<'_>,
    key: &str,
    edit: SettingEdit,
) -> sqlx::Result<SettingEditResult> {
    let library_id = proof.access.library_id;
    let mut tx = proof.begin(store).await?;
    let Some((access, _)) = tx.lock_authority(Permission::LibraryWrite).await? else {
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
        _ => {}
    }
    if let SettingEdit::Put { value, .. } = &edit {
        if let Err(message) = check_setting(key, value, library_kind(access)) {
            return Ok(SettingEditResult::Invalid(message));
        }
        if current.as_ref().is_some_and(|(_, stored)| stored == value) {
            let version = super::current_version(&mut *tx, library_id).await?;
            return Ok(SettingEditResult::Done(version));
        }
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

pub enum SettingsRefusal {
    Invalid(String),
    TooMany(super::TooMany),
}

pub async fn write_settings(
    store: &super::Store,
    proof: super::MutationProof<'_>,
    body: Capped<Map<String, Value>, 270>,
    expected: Option<i64>,
) -> sqlx::Result<Result<Outcome<i64>, SettingsRefusal>> {
    let library_id = proof.access.library_id;
    let mut tx = proof.begin(store).await?;
    let Some((access, _)) = tx.lock_authority(Permission::LibraryWrite).await? else {
        return Ok(Ok(Outcome::Denied));
    };
    if let Capped::Within(entries) = &body {
        if entries
            .keys()
            .any(|key| super::mutation_authority::protected_setting(access, key))
        {
            return Ok(Ok(Outcome::Denied));
        }
        if entries.is_empty() {
            return no_change(&mut tx, library_id, expected).await.map(Ok);
        }
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Ok(Outcome::Conflict(current))),
        Outcome::Denied => return Ok(Ok(Outcome::Denied)),
    };
    let Capped::Within(entries) = body else {
        return Ok(Err(SettingsRefusal::TooMany(super::TooMany(
            "Cannot add more than 270 settings at a time",
        ))));
    };
    let library = library_kind(access);
    let mut values = Vec::with_capacity(entries.len());
    for (key, entry) in entries {
        match bulk_value(&key, entry, library) {
            Ok(value) => values.push((key, value)),
            Err(message) => return Ok(Err(SettingsRefusal::Invalid(message))),
        }
    }
    values.sort_unstable_by(|(left, _), (right, _)| left.cmp(right));
    for (key, value) in values {
        save_setting(&mut tx, library_id, &key, version, &value).await?;
    }
    tx.commit().await?;
    Ok(Ok(Outcome::Done(version)))
}

fn bulk_value(name: &str, entry: Value, library: LibraryKind) -> Result<Value, String> {
    let Value::Object(mut entry) = entry else {
        return Err(format!(
            "Invalid property '{name}'; expected JSON setting object"
        ));
    };
    let value = entry
        .remove("value")
        .filter(|value| !value.is_null())
        .ok_or_else(|| "'value' property not provided".to_owned())?;
    check_setting(name, &value, library)?;
    Ok(value)
}

fn library_kind(access: LibraryAccess) -> LibraryKind {
    match access.group_id {
        Some(_) => LibraryKind::Group,
        None => LibraryKind::User,
    }
}

pub async fn delete_settings(
    store: &super::Store,
    proof: super::MutationProof<'_>,
    keys: &[String],
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let library_id = proof.access.library_id;
    let mut tx = proof.begin(store).await?;
    let Some((access, _)) = tx.lock_authority(Permission::LibraryWrite).await? else {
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
    let mut ordered: Vec<&String> = keys.iter().collect();
    ordered.sort_unstable();
    for key in ordered {
        remove_setting(&mut tx, library_id, key, version).await?;
    }
    tx.commit().await?;
    Ok(Outcome::Done(version))
}

const MAX_VALUE_LENGTH: usize = 30000;

#[derive(Clone, Copy)]
enum Kind {
    String,
    Boolean,
    Integer,
    Object,
    NonEmptyArray,
    PageIndex,
}

const NAMED: [(&str, Kind); 6] = [
    ("attachmentRenameTemplate", Kind::String),
    ("autoRenameFiles", Kind::Boolean),
    ("autoRenameFilesFileTypes", Kind::String),
    ("feeds", Kind::Object),
    ("tagColors", Kind::NonEmptyArray),
    ("readerCustomThemes", Kind::NonEmptyArray),
];

struct ItemSetting {
    base: &'static str,
    personal_items: bool,
    kind: Kind,
    user_library_only: bool,
}

const PER_ITEM: [ItemSetting; 3] = [
    ItemSetting {
        base: "lastPageIndex",
        personal_items: true,
        kind: Kind::PageIndex,
        user_library_only: true,
    },
    ItemSetting {
        base: "lastRead",
        personal_items: false,
        kind: Kind::Integer,
        user_library_only: true,
    },
    ItemSetting {
        base: "lastReadAloudPosition",
        personal_items: true,
        kind: Kind::Object,
        user_library_only: false,
    },
];

fn check_setting(name: &str, value: &Value, library: LibraryKind) -> Result<(), String> {
    let (kind, user_library_only) =
        rule(name).ok_or_else(|| format!("Invalid setting '{name}'"))?;
    check_value(kind, value)?;
    if user_library_only && library == LibraryKind::Group {
        let base = name.split('_').next().unwrap_or(name);
        return Err(format!("{base} can only be set in user library"));
    }
    Ok(())
}

fn rule(name: &str) -> Option<(Kind, bool)> {
    if let Some((_, kind)) = NAMED.iter().find(|(named, _)| *named == name) {
        return Some((*kind, false));
    }
    let (base, rest) = name.split_once('_')?;
    let setting = PER_ITEM.iter().find(|setting| setting.base == base)?;
    let (library, item) = rest.split_once('_')?;
    let library_ok = (setting.personal_items && library == "u")
        || library
            .strip_prefix('g')
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
    let item_ok = item.len() == 8
        && item
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    (library_ok && item_ok).then_some((setting.kind, setting.user_library_only))
}

fn check_value(kind: Kind, value: &Value) -> Result<(), String> {
    let length = match value {
        Value::String(text) => text.chars().count(),
        other => php_json_length(other),
    };
    if length > MAX_VALUE_LENGTH {
        return Err(format!(
            "'value' cannot be longer than {MAX_VALUE_LENGTH} characters"
        ));
    }
    let problem = match (kind, value) {
        (Kind::Object, Value::Object(_)) | (Kind::Boolean, Value::Bool(_)) => None,
        (Kind::Object, _) => Some("'value' must be an object"),
        (Kind::Boolean, _) => Some("'value' must be a boolean"),
        (Kind::NonEmptyArray, Value::Array(items)) if items.is_empty() => {
            Some("'value' array cannot be empty")
        }
        (Kind::NonEmptyArray, Value::Array(_)) => None,
        (Kind::NonEmptyArray, _) => Some("'value' must be an array"),
        (Kind::Integer, Value::Number(number)) if number.is_i64() => None,
        (Kind::Integer, _) => Some("'value' must be an integer"),
        (Kind::PageIndex, Value::Number(number)) => page_fraction(number),
        (Kind::PageIndex | Kind::String, Value::String(text)) if text.is_empty() => {
            Some("'value' cannot be empty")
        }
        (Kind::PageIndex | Kind::String, Value::String(_)) => None,
        (Kind::PageIndex, _) => Some("'value' must be an integer, string, or decimal"),
        (Kind::String, _) => Some("'value' must be a string"),
    };
    problem.map_or(Ok(()), |message| Err(message.to_owned()))
}

fn page_fraction(number: &Number) -> Option<&'static str> {
    if number.as_i64().is_some() {
        return None;
    }
    let fraction = number.as_f64()?;
    if !(0.0..=100.0).contains(&fraction) {
        Some("Decimal value must be between 0 and 100")
    } else if (fraction * 10.0).round() / 10.0 != fraction {
        Some("Decimal value must be to one decimal place")
    } else {
        None
    }
}

// dataserver measures non-string values with PHP json_encode, which escapes '/' and every non-ASCII character.
fn php_json_length(value: &Value) -> usize {
    match value {
        Value::String(text) => php_string_length(text),
        Value::Array(items) => {
            2 + items.len().saturating_sub(1) + items.iter().map(php_json_length).sum::<usize>()
        }
        Value::Object(entries) => {
            2 + entries.len().saturating_sub(1)
                + entries
                    .iter()
                    .map(|(key, value)| php_string_length(key) + 1 + php_json_length(value))
                    .sum::<usize>()
        }
        other => other.to_string().len(),
    }
}

fn php_string_length(text: &str) -> usize {
    2 + text
        .chars()
        .map(|c| match c {
            '"' | '\\' | '/' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
            '\0'..='\u{1f}' => 6,
            c if c.is_ascii() => 1,
            c => 6 * c.len_utf16(),
        })
        .sum::<usize>()
}
