use serde_json::{Map, Value};

use crate::php::php_string;
use crate::validation::{unexpected, Failure, Place, Rejection, Shape};

pub(crate) struct Relations {
    predicates: &'static [&'static str],
    objects: &'static str,
    message: &'static str,
}

pub(crate) const ITEM: Relations = Relations {
    predicates: &[
        "owl:sameAs",
        "dc:replaces",
        "dc:relation",
        "mendeleyDB:documentUUID",
        "mendeleyDB:remoteDocumentUUID",
        "mendeleyDB:fileHash",
        "mendeleyDB:annotationUUID",
        "mendeleyDB:relatedDocumentUUID",
        "mendeleyDB:relatedRemoteDocumentUUID",
        "mendeleyDB:relatedFileHash",
        "mendeleyDB:notebookUUID",
    ],
    objects: "items/",
    message: "'relations' values currently must be Zotero item URIs",
};

pub(crate) const COLLECTION: Relations = Relations {
    predicates: &["owl:sameAs", "mendeleyDB:remoteFolderUUID"],
    objects: "collections/",
    message: "'relations' values currently must be Zotero collection URIs",
};

impl Relations {
    pub(crate) fn check(&self, value: &Value) -> Result<(), Rejection> {
        let relations = match value {
            Value::Object(relations) => relations,
            Value::Array(values) if values.is_empty() => return Ok(()),
            _ => {
                return Err(Rejection::Input(
                    "'relations' property must be an object".into(),
                ))
            }
        };
        for (predicate, object) in relations {
            if !self.predicates.contains(&predicate.as_str()) {
                return Err(Rejection::Input(format!(
                    "Unsupported predicate '{predicate}'"
                )));
            }
            if predicate.starts_with("mendeleyDB:") {
                if object
                    .as_array()
                    .is_some_and(|objects| objects.iter().any(Value::is_array))
                {
                    return Err(Rejection::NestedRelationValue);
                }
                continue;
            }
            let uris: Vec<&Value> = match object {
                Value::String(_) => vec![object],
                Value::Array(uris) => uris.iter().collect(),
                Value::Object(uris) => uris.values().collect(),
                Value::Null | Value::Bool(_) | Value::Number(_) => Vec::new(),
            };
            for uri in uris {
                unexpected(uri, || Place::Element("relations"))?;
                if !uri.as_str().is_some_and(|uri| self.is_uri(uri)) {
                    return Err(Rejection::Input(self.message.into()));
                }
            }
        }
        Ok(())
    }

    fn is_uri(&self, uri: &str) -> bool {
        let Some(rest) = uri.strip_prefix("http://zotero") else {
            return false;
        };
        let mut chars = rest.chars();
        if chars.next().is_none_or(|dot| dot == '\n') {
            return false;
        }
        let Some(rest) = chars.as_str().strip_prefix("org/") else {
            return false;
        };
        let Some(rest) = rest
            .strip_prefix("users/")
            .or_else(|| rest.strip_prefix("groups/"))
        else {
            return false;
        };
        let Some((id, rest)) = rest.split_once('/') else {
            return false;
        };
        let rest = rest.strip_prefix("publications/").unwrap_or(rest);
        let Some(key) = rest.strip_prefix(self.objects) else {
            return false;
        };
        let key = key.strip_suffix('\n').unwrap_or(key);
        !id.is_empty()
            && id.bytes().all(|byte| byte.is_ascii_digit())
            && key.len() == 8
            && key
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
    }
}

pub(crate) fn stored(relations: &Map<String, Value>) -> Map<String, Value> {
    let mut stored = Map::new();
    for (predicate, object) in relations {
        let objects: Vec<Value> = match object {
            Value::Array(objects) => objects.iter().map(relation_object).collect(),
            object => vec![relation_object(object)],
        };
        let mut unique: Vec<Value> = Vec::new();
        for object in objects {
            if !unique.contains(&object) {
                unique.push(object);
            }
        }
        match unique.len() {
            0 => {}
            1 => {
                stored.insert(predicate.clone(), unique.remove(0));
            }
            _ => {
                stored.insert(predicate.clone(), Value::Array(unique));
            }
        }
    }
    stored
}

fn relation_object(object: &Value) -> Value {
    match object {
        Value::Array(_) | Value::Object(_) => object.clone(),
        other => php_string(other).into(),
    }
}

pub(crate) fn object_failure(relations: Option<&Map<String, Value>>) -> Option<Failure> {
    let object = relations
        .into_iter()
        .flatten()
        .any(|(_, object)| match object {
            Value::Object(_) => true,
            Value::Array(objects) => objects.iter().any(Value::is_object),
            _ => false,
        });
    object.then_some(Failure::Unexpected {
        shape: Shape::Object,
        place: Place::Element("relations"),
    })
}
