use serde_json::{Map, Value};

use super::EXCERPT_CHARS;
use crate::item_type::{CreatorType, ItemType};
use crate::php::{isset, php_string, unicode_trim, PHP_TRIM};
use crate::validation::{unexpected, Place, Rejection};

const MAX_CREATOR_CHARS: usize = 255;
const MAX_CREATOR_BYTES: usize = 255;

pub(super) struct Creators;

impl Creators {
    pub(super) fn parse(value: &Value, item_type: ItemType, new: bool) -> Result<(), Rejection> {
        let Value::Array(creators) = value else {
            return Err(Rejection::Item("'creators' property must be an array"));
        };
        for creator in creators {
            let Some(creator) = creator
                .as_object()
                .filter(|creator| isset(creator.get("creatorType")))
            else {
                return Err(Rejection::Item("creator object must contain 'creatorType'"));
            };
            let set = |name: &str| isset(creator.get(name));
            let mut blank = true;
            for name in ["name", "firstName", "lastName"] {
                let Some(value) = creator.get(name).filter(|value| !value.is_null()) else {
                    continue;
                };
                unexpected(value, || Place::Creator(name))?;
                if !php_string(value).trim_matches(PHP_TRIM).is_empty() {
                    blank = false;
                    break;
                }
            }
            if blank {
                if creators.len() == 1 && new {
                    continue;
                }
                return Err(Rejection::Item(
                    "creator object must contain 'firstName'/'lastName' or 'name'",
                ));
            }
            for (name, value) in creator {
                match name.as_str() {
                    "creatorType" => Self::creator_type(value, item_type)?,
                    "firstName" if !set("lastName") => {
                        return Err(Rejection::Item(
                            "'lastName' creator field must be set if 'firstName' is set",
                        ));
                    }
                    "lastName" if !set("firstName") => {
                        return Err(Rejection::Item(
                            "'firstName' creator field must be set if 'lastName' is set",
                        ));
                    }
                    "firstName" | "lastName" if set("name") => {
                        return Err(Rejection::Input(format!(
                            "'{name}' and 'name' creator fields are mutually exclusive"
                        )));
                    }
                    "firstName" | "lastName" => {}
                    "name" if set("firstName") => {
                        return Err(Rejection::Item(
                            "'firstName' and 'name' creator fields are mutually exclusive",
                        ));
                    }
                    "name" if set("lastName") => {
                        return Err(Rejection::Item(
                            "'lastName' and 'name' creator fields are mutually exclusive",
                        ));
                    }
                    "name" => {}
                    _ => {
                        return Err(Rejection::Input(format!(
                            "Invalid creator property '{name}'"
                        )));
                    }
                }
            }
        }
        Ok(())
    }

    fn creator_type(value: &Value, item_type: ItemType) -> Result<(), Rejection> {
        unexpected(value, || Place::Creator("creatorType"))?;
        let Some(kind) = value.as_str().and_then(CreatorType::from_name) else {
            return Err(Rejection::Input(format!(
                "'{}' is not a valid creator type",
                php_string(value)
            )));
        };
        if kind.name() != "author" && !item_type.creator_types().contains(&kind) {
            return Err(Rejection::Input(format!(
                "'{}' is not a valid creator type for item type '{}'",
                kind.name(),
                item_type.name()
            )));
        }
        Ok(())
    }

    pub(super) fn store(value: &Value) -> Result<(), Rejection> {
        for creator in value.as_array().into_iter().flatten() {
            for name in ["name", "firstName", "lastName"] {
                if creator.get(name).is_some_and(Value::is_object) {
                    unexpected(&creator[name], || Place::Creator(name))?;
                }
            }
            let text = |name: &str| {
                let text = creator.get(name).map(php_string).unwrap_or_default();
                unicode_trim(&text).to_owned()
            };
            let (first, last) = if isset(creator.get("name")) {
                (String::new(), text("name"))
            } else {
                (text("firstName"), text("lastName"))
            };
            if first.is_empty() && last.is_empty() {
                break;
            }
            if first.chars().count() > MAX_CREATOR_CHARS || last.chars().count() > MAX_CREATOR_CHARS
            {
                let name = if first.len() > MAX_CREATOR_BYTES {
                    first
                } else {
                    last
                };
                return Err(Rejection::CreatorTooLong(
                    name.chars().take(EXCERPT_CHARS).collect(),
                ));
            }
        }
        Ok(())
    }
}

pub(super) fn stored_creators(value: &Value) -> Vec<Value> {
    let mut stored = Vec::new();
    for creator in value.as_array().into_iter().flatten() {
        let text = |name: &str| {
            let text = creator.get(name).map(php_string).unwrap_or_default();
            Value::from(unicode_trim(&text))
        };
        let kind = match creator.get("creatorType") {
            Some(Value::String(kind)) => CreatorType::from_name(kind)
                .map_or_else(|| kind.as_str().into(), |kind| kind.name().into()),
            kind => kind.cloned().unwrap_or_default(),
        };
        let mut entry = Map::new();
        entry.insert("creatorType".into(), kind);
        if isset(creator.get("name")) {
            entry.insert("name".into(), text("name"));
        } else {
            entry.insert("firstName".into(), text("firstName"));
            entry.insert("lastName".into(), text("lastName"));
        }
        if entry.values().skip(1).all(|name| name == "") {
            break;
        }
        stored.push(Value::Object(entry));
    }
    stored
}
