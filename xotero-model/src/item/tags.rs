use serde_json::{Map, Value};

use super::{Facts, TagRefusal};
use crate::php::{numeric, php_int, php_string, scalar, PHP_TRIM};
use crate::relations;
use crate::validation::{unexpected, Failure, Place, Rejection};

const MAX_TAG_CHARS: usize = 255;

pub(super) struct Tags;

impl Tags {
    pub(super) fn parse(value: &Value) -> Result<(), Rejection> {
        let Value::Array(tags) = value else {
            return Err(Rejection::Item("'tags' property must be an array"));
        };
        for tag in tags {
            let Value::Object(tag) = tag else {
                return Err(Rejection::Item("Tag must be an object"));
            };
            for (name, value) in tag {
                match name.as_str() {
                    "tag" if !scalar(value) => return Err(Rejection::Item("Invalid tag name")),
                    "tag" => {}
                    "type" if value.is_object() => {
                        unexpected(value, || Place::TagType)?;
                    }
                    "type" if !numeric(value) => {
                        return Err(Rejection::Input(format!(
                            "Invalid tag type '{}'",
                            php_string(value)
                        )));
                    }
                    "type" => {}
                    _ => {
                        return Err(Rejection::Input(format!("Invalid tag property '{name}'")));
                    }
                }
            }
            if tag.is_empty() {
                return Err(Rejection::Item("Tag object is empty"));
            }
        }
        Ok(())
    }
}

pub(super) fn stored_tags(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tag| {
            let name = php_string(&tag["tag"]).trim_matches(PHP_TRIM).to_owned();
            if name.is_empty() {
                return None;
            }
            let mut stored = Map::new();
            stored.insert("tag".into(), name.into());
            let kind = tag.get("type").map_or(0, php_int);
            if kind != 0 {
                stored.insert("type".into(), kind.into());
            }
            Some(Value::Object(stored))
        })
        .collect()
}

impl Facts<'_> {
    pub(super) fn tag_saving(&self, fields: &Map<String, Value>) -> Option<TagRefusal> {
        let image = self.new && self.embedded_image();
        let tags = fields.get("tags").and_then(Value::as_array);
        if image && tags.is_some_and(|tags| !tags.is_empty()) {
            return Some(TagRefusal::Failure(Failure::EmbeddedImageTags));
        }
        let long = tags.into_iter().flatten().find_map(|tag| {
            tag["tag"]
                .as_str()
                .filter(|name| name.chars().count() > MAX_TAG_CHARS)
        });
        if let Some(name) = long {
            return Some(TagRefusal::TooLong(name.to_owned()));
        }
        let relations = fields.get("relations").and_then(Value::as_object);
        if image && relations.is_some_and(|relations| !relations.is_empty()) {
            return Some(TagRefusal::Failure(Failure::EmbeddedImageRelations));
        }
        relations::object_failure(relations).map(TagRefusal::Failure)
    }
}
