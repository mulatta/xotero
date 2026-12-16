use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

use crate::key::ObjectKey;
use crate::php::{gettype, pcre_subject, truthy, PHP_TRIM};
use crate::relations::{self, COLLECTION};
use crate::validation::{deleted, renamed, required, Failure, Rejection};

const MAX_NAME_CHARS: usize = 255;
const EXCERPT_CHARS: usize = 50;

#[derive(Debug)]
pub struct CollectionChange {
    fields: Map<String, Value>,
    saving: Option<Failure>,
}

impl CollectionChange {
    pub fn parse(
        mut fields: Map<String, Value>,
        stored: Option<&Value>,
        replace: bool,
    ) -> Result<Self, Rejection> {
        renamed(&fields, "collection")?;
        if stored.is_none() || replace {
            required(&fields, &["name"])?;
        }
        for (name, value) in &fields {
            check(name, value)?;
        }
        fields.retain(|name, value| {
            !(value.is_null()
                && matches!(
                    name.as_str(),
                    "collectionKey" | "collectionVersion" | "parentCollection"
                ))
        });
        for (name, value) in fields.iter_mut() {
            match name.as_str() {
                "name" => {
                    if let Value::String(text) = value {
                        *text = stored_name(text)?;
                    }
                }
                "parentCollection" => *value = parent_key(value)?,
                "relations" => {
                    *value = Value::Object(match value {
                        Value::Object(objects) => relations::stored(objects),
                        _ => Map::new(),
                    });
                }
                "deleted" => *value = Value::Bool(truthy(value)),
                _ => {}
            }
        }
        let saving = relations::object_failure(fields.get("relations").and_then(Value::as_object));
        Ok(Self { fields, saving })
    }

    pub fn into_parts(self) -> (Map<String, Value>, Option<Failure>) {
        (self.fields, self.saving)
    }
}

fn check(name: &str, value: &Value) -> Result<(), Rejection> {
    match name {
        "key" | "version" | "collectionKey" | "collectionVersion" => Ok(()),
        "name" => {
            let Value::String(text) = value else {
                return Err(Rejection::Input("'name' must be a string".into()));
            };
            if text.is_empty() {
                return Err(Rejection::Input("Collection name cannot be empty".into()));
            }
            if text.chars().count() > MAX_NAME_CHARS {
                return Err(Rejection::CollectionNameTooLong(
                    text.chars().take(EXCERPT_CHARS).collect(),
                ));
            }
            Ok(())
        }
        "parent" => Err(Rejection::Input(
            "'parent' property is now 'parentCollection'".into(),
        )),
        "parentCollection" if !value.is_string() && truthy(value) => {
            Err(Rejection::Invalid(gettype(value)))
        }
        "parentCollection" => Ok(()),
        "relations" => COLLECTION.check(value),
        "deleted" => deleted(value),
        _ => Err(Rejection::Input(format!("Invalid property '{name}'"))),
    }
}

fn stored_name(sent: &str) -> Result<String, Rejection> {
    let name: String = sent.trim_matches(PHP_TRIM).nfc().collect();
    if name.is_empty() {
        return Err(Rejection::BlankCollectionName);
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(Rejection::StoredCollectionNameTooLong(name));
    }
    Ok(name)
}

fn parent_key(value: &Value) -> Result<Value, Rejection> {
    match value {
        Value::String(text) if truthy(value) => match ObjectKey::parse(pcre_subject(text)) {
            Some(_) => Ok(value.clone()),
            None => Err(Rejection::MalformedParentCollectionKey(text.clone())),
        },
        _ => Ok(Value::Bool(false)),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::validation::{Departure, Reference, RejectionClass};

    #[derive(Clone, Copy, Debug)]
    enum Mode {
        New,
        Patch,
        Put,
    }

    fn stored() -> Value {
        json!({"name": "Stored", "parentCollection": false, "relations": {}})
    }

    fn attempt(mode: Mode, body: &Value) -> Result<CollectionChange, Rejection> {
        let stored = stored();
        let stored = match mode {
            Mode::New => None,
            Mode::Patch | Mode::Put => Some(&stored),
        };
        let fields = body.as_object().expect("a body object").clone();
        CollectionChange::parse(fields, stored, matches!(mode, Mode::Put))
    }

    fn rejection(mode: Mode, body: &Value) -> Rejection {
        let change = attempt(mode, body);
        let saving = change
            .as_ref()
            .ok()
            .and_then(|change| change.saving.clone());
        match (change, saving) {
            (Err(rejection), _) => rejection,
            (Ok(_), Some(failure)) => Rejection::Failure(failure),
            (Ok(change), None) => panic!("{mode:?} {body} was accepted: {:?}", change.fields),
        }
    }

    const URI: &str = "http://zotero.org/users/1/collections/ABCD2345";

    #[test]
    fn writes_the_dataserver_rejects_answer_its_class_and_text() {
        use Mode::{New, Patch, Put};
        use RejectionClass::{InvalidInput, TooLong};
        let long = "c".repeat(256);
        let excerpt = "c".repeat(50);
        let wide = "é".repeat(256);
        let wide_excerpt = "é".repeat(50);
        let cases = [
            (
                New,
                json!({}),
                InvalidInput,
                "'name' property not provided".to_owned(),
            ),
            (
                New,
                json!({"name": null}),
                InvalidInput,
                "'name' property not provided".into(),
            ),
            (
                Put,
                json!({"parentCollection": false}),
                InvalidInput,
                "'name' property not provided".into(),
            ),
            (
                Patch,
                json!({"name": null}),
                InvalidInput,
                "'name' must be a string".into(),
            ),
            (
                New,
                json!({"name": 5}),
                InvalidInput,
                "'name' must be a string".into(),
            ),
            (
                New,
                json!({"name": ["a"]}),
                InvalidInput,
                "'name' must be a string".into(),
            ),
            (
                New,
                json!({"name": ""}),
                InvalidInput,
                "Collection name cannot be empty".into(),
            ),
            (
                New,
                json!({"name": long}),
                TooLong,
                format!("Collection name '{excerpt}…' too long"),
            ),
            (
                Patch,
                json!({"name": wide}),
                TooLong,
                format!("Collection name '{wide_excerpt}…' too long"),
            ),
            (
                New,
                json!({"invented": 1, "name": 5}),
                InvalidInput,
                "Invalid property 'invented'".into(),
            ),
            (
                New,
                json!({"name": 5, "invented": 1}),
                InvalidInput,
                "'name' must be a string".into(),
            ),
            (
                New,
                json!({"invented": 1}),
                InvalidInput,
                "'name' property not provided".into(),
            ),
            (
                New,
                json!({"collectionKey": "ABCD2345"}),
                InvalidInput,
                "'collectionKey' property is now 'key'".into(),
            ),
            (
                Patch,
                json!({"collectionVersion": 3}),
                InvalidInput,
                "'collectionVersion' property is now 'version'".into(),
            ),
            (
                Patch,
                json!({"parent": "ABCD2345"}),
                InvalidInput,
                "'parent' property is now 'parentCollection'".into(),
            ),
            (
                Patch,
                json!({"parentCollection": true}),
                InvalidInput,
                "'parentCollection' must be a collection key or FALSE (boolean)".into(),
            ),
            (
                Patch,
                json!({"parentCollection": 5}),
                InvalidInput,
                "'parentCollection' must be a collection key or FALSE (integer)".into(),
            ),
            (
                Patch,
                json!({"parentCollection": 1.5}),
                InvalidInput,
                "'parentCollection' must be a collection key or FALSE (double)".into(),
            ),
            (
                Patch,
                json!({"parentCollection": ["ABCD2345"]}),
                InvalidInput,
                "'parentCollection' must be a collection key or FALSE (array)".into(),
            ),
            (
                Patch,
                json!({"parentCollection": {}}),
                InvalidInput,
                "'parentCollection' must be a collection key or FALSE (object)".into(),
            ),
            (
                Patch,
                json!({"relations": null}),
                InvalidInput,
                "'relations' property must be an object".into(),
            ),
            (
                Patch,
                json!({"relations": [URI]}),
                InvalidInput,
                "'relations' property must be an object".into(),
            ),
            (
                Patch,
                json!({"relations": {"dc:relation": URI}}),
                InvalidInput,
                "Unsupported predicate 'dc:relation'".into(),
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": "http://zotero.org/users/1/items/ABCD2345"}}),
                InvalidInput,
                "'relations' values currently must be Zotero collection URIs".into(),
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": ["http://zotero\norg/users/1/collections/ABCD2345"]}}),
                InvalidInput,
                "'relations' values currently must be Zotero collection URIs".into(),
            ),
            (
                Patch,
                json!({"deleted": true, "name": ""}),
                InvalidInput,
                "Collection name cannot be empty".into(),
            ),
            (
                Patch,
                json!({"searchKey": "ABCD2345"}),
                InvalidInput,
                "Invalid property 'searchKey'".into(),
            ),
        ];
        for (mode, body, class, message) in cases {
            let rejection = rejection(mode, &body);
            assert_eq!(rejection.class(), class, "{mode:?} {body}");
            assert_eq!(rejection.departure(), None, "{mode:?} {body}");
            assert_eq!(rejection.message(), message, "{mode:?} {body}");
        }
    }

    #[test]
    fn a_long_name_names_its_excerpt_unless_it_spans_lines() {
        let excerpt = "c".repeat(50);
        let long = rejection(Mode::New, &json!({"name": "c".repeat(256)}));
        assert_eq!(
            long.reference(),
            Some(Reference::Value(format!("{excerpt}…")))
        );
        let lines = rejection(
            Mode::New,
            &json!({"name": format!("a\n{}", "c".repeat(255))}),
        );
        assert_eq!(lines.class(), RejectionClass::TooLong);
        assert_eq!(lines.reference(), None);
        let fits = attempt(Mode::New, &json!({"name": format!("{} ", "c".repeat(255))}));
        assert!(
            fits.is_err(),
            "the dataserver measures the name before the trim"
        );
    }

    #[test]
    fn writes_the_dataserver_fails_on_answer_400_under_the_departure() {
        use Mode::{New, Patch};
        let cases = [
            (
                New,
                json!({"name": "x", "parentCollection": "abcd2345"}),
                Departure::MalformedParentCollectionKey,
                "'abcd2345' is not a valid collection key",
            ),
            (
                Patch,
                json!({"parentCollection": "ABCD2345 "}),
                Departure::MalformedParentCollectionKey,
                "'ABCD2345 ' is not a valid collection key",
            ),
            (
                Patch,
                json!({"parentCollection": "ABCD23450"}),
                Departure::MalformedParentCollectionKey,
                "'ABCD23450' is not a valid collection key",
            ),
            (
                Patch,
                json!({"deleted": "yes"}),
                Departure::DataserverFailure,
                "'deleted' must be a boolean",
            ),
            (
                Patch,
                json!({"deleted": 2}),
                Departure::DataserverFailure,
                "'deleted' must be a boolean",
            ),
            (
                Patch,
                json!({"deleted": null}),
                Departure::DataserverFailure,
                "'deleted' must be a boolean",
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": [["x"]]}}),
                Departure::DataserverFailure,
                "Unexpected array in property 'relations'",
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": {"a": URI}}}),
                Departure::DataserverFailure,
                "Unexpected object in property 'relations'",
            ),
            (
                Patch,
                json!({"relations": {"mendeleyDB:remoteFolderUUID": [{}]}}),
                Departure::DataserverFailure,
                "Unexpected object in property 'relations'",
            ),
        ];
        for (mode, body, departure, message) in cases {
            let rejection = rejection(mode, &body);
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
            assert_eq!(rejection.departure(), Some(departure), "{body}");
            assert_eq!(rejection.message(), message, "{body}");
        }
    }

    #[test]
    fn a_relation_object_fails_after_the_other_checks() {
        let body = json!({"relations": {"owl:sameAs": {"a": URI}}, "parentCollection": 5});
        let rejection = rejection(Mode::Patch, &body);
        assert_eq!(rejection.departure(), None);
        let change = attempt(
            Mode::Patch,
            &json!({"relations": {"owl:sameAs": {"a": URI}}}),
        )
        .expect("refused only on save");
        assert!(change.saving.is_some());
    }

    #[test]
    fn accepted_writes_store_what_the_dataserver_stores() {
        use Mode::{New, Patch, Put};
        let cases = [
            (
                New,
                json!({"name": " \tTrimmed\n"}),
                json!({"name": "Trimmed"}),
            ),
            (
                New,
                json!({"name": "\u{a0}Kept\u{a0}"}),
                json!({"name": "\u{a0}Kept\u{a0}"}),
            ),
            (
                Patch,
                json!({"name": "Renamed"}),
                json!({"name": "Renamed"}),
            ),
            (
                Put,
                json!({"name": "Replaced"}),
                json!({"name": "Replaced"}),
            ),
            (
                New,
                json!({"name": "x", "parentCollection": null}),
                json!({"name": "x"}),
            ),
            (Patch, json!({"parentCollection": null}), json!({})),
            (
                New,
                json!({"name": "x", "parentCollection": "ABCD2345"}),
                json!({"name": "x", "parentCollection": "ABCD2345"}),
            ),
            (
                Patch,
                json!({"parentCollection": "ABCD2345\n"}),
                json!({"parentCollection": "ABCD2345\n"}),
            ),
            (
                Patch,
                json!({"parentCollection": false}),
                json!({"parentCollection": false}),
            ),
            (
                Patch,
                json!({"parentCollection": 0}),
                json!({"parentCollection": false}),
            ),
            (
                Patch,
                json!({"parentCollection": 0.0}),
                json!({"parentCollection": false}),
            ),
            (
                Patch,
                json!({"parentCollection": ""}),
                json!({"parentCollection": false}),
            ),
            (
                Patch,
                json!({"parentCollection": "0"}),
                json!({"parentCollection": false}),
            ),
            (
                Patch,
                json!({"parentCollection": []}),
                json!({"parentCollection": false}),
            ),
            (Patch, json!({"relations": []}), json!({"relations": {}})),
            (Patch, json!({"relations": {}}), json!({"relations": {}})),
            (
                Patch,
                json!({"relations": {"owl:sameAs": [URI, URI]}}),
                json!({"relations": {"owl:sameAs": URI}}),
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": [], "mendeleyDB:remoteFolderUUID": 5}}),
                json!({"relations": {"mendeleyDB:remoteFolderUUID": "5"}}),
            ),
            (
                Patch,
                json!({"relations": {"owl:sameAs": "http://zotero.org/groups/2/publications/collections/ABCD2345\n"}}),
                json!({"relations": {"owl:sameAs": "http://zotero.org/groups/2/publications/collections/ABCD2345\n"}}),
            ),
            (Patch, json!({"deleted": 1}), json!({"deleted": true})),
            (Patch, json!({"deleted": true}), json!({"deleted": true})),
            (Patch, json!({"deleted": 0}), json!({"deleted": false})),
            (Patch, json!({"deleted": false}), json!({"deleted": false})),
            (
                Patch,
                json!({"collectionKey": null, "collectionVersion": null, "name": "x"}),
                json!({"name": "x"}),
            ),
            (
                New,
                json!({"parentCollection": "ABCD2345", "name": "x", "deleted": 0}),
                json!({"parentCollection": "ABCD2345", "name": "x", "deleted": false}),
            ),
        ];
        for (mode, body, expected) in cases {
            let change = attempt(mode, &body)
                .unwrap_or_else(|rejection| panic!("{mode:?} {body}: {}", rejection.message()));
            assert_eq!(change.saving, None, "{mode:?} {body}");
            let fields = Value::Object(change.into_parts().0);
            assert_eq!(fields, expected, "{mode:?} {body}");
            assert_eq!(
                fields.as_object().unwrap().keys().collect::<Vec<_>>(),
                expected.as_object().unwrap().keys().collect::<Vec<_>>(),
                "{mode:?} {body}"
            );
        }
    }

    #[test]
    fn names_are_stored_composed_after_the_trim() {
        let composed = "\u{d55c}\u{ae00} Caf\u{e9}";
        for (mode, name) in [
            (
                Mode::New,
                " \u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af} Cafe\u{301}\t",
            ),
            (Mode::New, composed),
            (
                Mode::Patch,
                "\u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af} Cafe\u{301}",
            ),
            (Mode::Put, "\u{d55c}\u{1100}\u{1173}\u{11af} Caf\u{e9}"),
        ] {
            let change = attempt(mode, &json!({"name": name})).expect("a valid name");
            assert_eq!(change.into_parts().0["name"], composed, "{mode:?} {name:?}");
        }
    }

    #[test]
    fn a_name_longer_than_the_limit_once_composed_is_refused_as_the_dataserver_does() {
        let sent = format!("{}a", "\u{fb2c}".repeat(85));
        let stored: String = sent.nfc().collect();
        assert_eq!(stored.chars().count(), 256);
        for mode in [Mode::New, Mode::Patch, Mode::Put] {
            let rejection = rejection(mode, &json!({"name": sent}));
            assert_eq!(rejection.class(), RejectionClass::TooLong, "{mode:?}");
            assert_eq!(rejection.departure(), None, "{mode:?}");
            assert_eq!(rejection.reference(), None, "{mode:?}");
            assert_eq!(
                rejection.message(),
                format!("Collection '{stored}' too long")
            );
        }
    }

    #[test]
    fn a_name_that_is_blank_after_the_trim_is_refused_under_its_departure() {
        for (mode, name) in [(Mode::New, "  "), (Mode::Patch, "\t\n"), (Mode::Put, " ")] {
            let rejection = rejection(mode, &json!({"name": name}));
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{mode:?}");
            assert_eq!(
                rejection.departure(),
                Some(Departure::BlankCollectionName),
                "{mode:?}"
            );
            assert_eq!(rejection.message(), "Collection name cannot be empty");
        }
    }

    #[test]
    fn a_nested_array_under_an_external_predicate_is_refused_under_its_departure() {
        for objects in [json!([[URI], [URI]]), json!(["x", []])] {
            let body = json!({"relations": {"mendeleyDB:remoteFolderUUID": objects}});
            let rejection = rejection(Mode::Patch, &body);
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
            assert_eq!(
                rejection.departure(),
                Some(Departure::NestedRelationValue),
                "{body}"
            );
            assert_eq!(
                rejection.message(),
                "Unexpected array in property 'relations'"
            );
        }
    }

    #[test]
    fn the_name_limit_counts_the_name_as_sent() {
        let name = "e\u{301}".repeat(128);
        assert_eq!(
            rejection(Mode::New, &json!({"name": name})).class(),
            RejectionClass::TooLong
        );
    }
}
