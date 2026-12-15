use serde_json::{Map, Value};
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

use crate::metadata::{LINK_MODES, SCHEMA};

/// A Zotero object key: exactly 8 chars from a base32 alphabet (digits 2-9 and
/// A-Z without the ambiguous `0`/`1`/`O`). The client rejects anything else
/// ("key is not valid") and queues it, so reject a malformed key at the API
/// boundary rather than let it sync and break the client. Object keys only —
/// settings keys are arbitrary names handled on a separate path.
pub fn valid_object_key(key: &str) -> bool {
    key.len() == 8
        && key
            .bytes()
            .all(|b| b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ".contains(&b))
}

pub fn is_embedded_image(data: &Value) -> bool {
    data["itemType"] == "attachment" && data["linkMode"] == "embedded_image"
}

pub enum Rejection {
    Item(&'static str),
    InvalidItemField(&'static str, Value),
    InvalidDate(&'static str, Value),
    Invalid(&'static str),
}

fn field_value(value: Value) -> String {
    match value {
        Value::String(text) => text,
        Value::Number(number) => number.to_string(),
        Value::Bool(true) => "1".into(),
        _ => String::new(),
    }
}

impl Rejection {
    pub fn message(self) -> String {
        match self {
            Self::Item(message) => message.into(),
            Self::InvalidItemField(field, value) => {
                format!("'{}' is not a valid {field}", field_value(value))
            }
            Self::InvalidDate(field, value) => {
                let value = field_value(value);
                format!(
                    "'{field}' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format ({value})"
                )
            }
            Self::Invalid(kind) => {
                format!("'parentCollection' must be a collection key or FALSE ({kind})")
            }
        }
    }
}

pub fn parent_type_refusal(fields: &Map<String, Value>) -> Option<Rejection> {
    let kind = match fields.get("parentCollection")? {
        Value::Null | Value::Bool(false) | Value::String(_) => return None,
        Value::Bool(true) => "boolean",
        Value::Number(number) if number.is_f64() => "double",
        Value::Number(_) => "integer",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    };
    Some(Rejection::Invalid(kind))
}

pub fn validate_item_type(data: &mut Value, complete: bool) -> Result<(), Rejection> {
    match data.get("itemType") {
        None | Some(Value::Null) if complete => {
            return Err(Rejection::Item("'itemType' property not provided"));
        }
        Some(Value::String(name)) if !SCHEMA.has_item_type(name) => {
            return Err(Rejection::InvalidItemField(
                "itemType",
                data["itemType"].take(),
            ));
        }
        None | Some(Value::String(_)) => {}
        Some(_) => return Err(Rejection::Item("'itemType' must be a string")),
    }
    Ok(())
}

pub fn normalize_link_mode(
    data: &mut Value,
    previous: Option<&Value>,
    replace: bool,
) -> Result<(), Rejection> {
    if data["itemType"] == "attachment"
        && data["linkMode"].is_null()
        && (replace || previous.is_none_or(|item| item["linkMode"].is_null()))
    {
        return Err(Rejection::Item("'linkMode' property not provided"));
    }
    if let Some(mode) = data.get_mut("linkMode") {
        let Some(name) = mode.as_str().and_then(|name| {
            LINK_MODES
                .iter()
                .find(|valid| valid.eq_ignore_ascii_case(name))
        }) else {
            return Err(Rejection::InvalidItemField("linkMode", mode.take()));
        };
        if *mode != *name {
            *mode = Value::from(*name);
        }
        if let Some(item) = previous {
            if item["itemType"] == "attachment" && *mode != item["linkMode"] {
                return Err(Rejection::Item("Cannot change attachment linkMode"));
            }
        }
    }
    Ok(())
}

pub fn validate_item_collections(
    fields: &Value,
    previous: Option<&Value>,
    replace: bool,
) -> Result<(), Rejection> {
    match fields.get("parentItem") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Null)
            if !replace && previous.is_some_and(|item| item["parentItem"].is_string()) => {}
        _ => {
            return Err(Rejection::Item(
                "Child items cannot be assigned to collections",
            ))
        }
    }
    for item in previous.into_iter().chain([fields]) {
        if item["itemType"] == "annotation" {
            return Err(Rejection::Item("Annotation must have a parent item"));
        }
        if is_embedded_image(item) {
            return Err(Rejection::Item(
                "Cannot change parent item of embedded-image attachment",
            ));
        }
    }
    Ok(())
}

pub fn item_date(value: &str) -> Option<String> {
    let sql = format_description!("[year]-[month]-[day] [hour]:[minute]:[second]");
    let utc = format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");
    let offset = format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory][optional [:]][offset_minute]"
    );
    let date = match value.as_bytes().get(10)? {
        b' ' => UtcDateTime::parse(value, sql).ok()?,
        b'T' if value.ends_with('Z') => UtcDateTime::parse(value, utc).ok()?,
        b'T' => OffsetDateTime::parse(value, offset)
            .ok()?
            .checked_to_utc()?,
        _ => return None,
    };
    date.format(utc).ok()
}
