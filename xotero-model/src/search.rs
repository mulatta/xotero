use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

use crate::php::{gettype, isset, truthy, PHP_TRIM};
use crate::validation::{deleted, renamed, required, Failure, Rejection};

const MAX_NAME_CHARS: usize = 255;
const CONDITION_FIELDS: [(&str, usize); 3] = [("condition", 50), ("operator", 25), ("value", 255)];

#[derive(Debug)]
pub struct SearchChange {
    fields: Map<String, Value>,
}

impl SearchChange {
    pub fn parse(
        mut fields: Map<String, Value>,
        stored: Option<&Value>,
        replace: bool,
    ) -> Result<Self, Rejection> {
        renamed(&fields, "search")?;
        if stored.is_none() || replace {
            required(&fields, &["name", "conditions"])?;
        }
        for (name, value) in &fields {
            check(name, value)?;
        }
        fields.retain(|name, value| {
            !(value.is_null() && matches!(name.as_str(), "searchKey" | "searchVersion"))
        });
        for (name, value) in fields.iter_mut() {
            match name.as_str() {
                "name" => {
                    if let Value::String(text) = value {
                        *text = stored_name(text)?;
                    }
                }
                "conditions" => {
                    if let Value::Array(conditions) = value {
                        for condition in conditions {
                            *condition = stored_condition(condition);
                        }
                    }
                }
                "deleted" => *value = Value::Bool(truthy(value)),
                _ => {}
            }
        }
        Ok(Self { fields })
    }

    pub fn into_fields(self) -> Map<String, Value> {
        self.fields
    }
}

fn stored_name(sent: &str) -> Result<String, Rejection> {
    let name: String = sent.trim_matches(PHP_TRIM).nfc().collect();
    if name.is_empty() {
        return Err(Rejection::Failure(Failure::UnnamedSearch));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(Rejection::Failure(Failure::SearchNameTooLong));
    }
    Ok(name)
}

fn check(name: &str, value: &Value) -> Result<(), Rejection> {
    match name {
        "key" | "version" | "searchKey" | "searchVersion" => Ok(()),
        "name" => {
            let Value::String(text) = value else {
                return Err(Rejection::Input("'name' must be a string".into()));
            };
            if text.is_empty() {
                return Err(Rejection::Input("Search name cannot be empty".into()));
            }
            if text.chars().count() > MAX_NAME_CHARS {
                return Err(Rejection::SearchNameTooLong);
            }
            Ok(())
        }
        "conditions" => check_conditions(value),
        "deleted" => deleted(value),
        _ => Err(Rejection::Input(format!("Invalid property '{name}'"))),
    }
}

fn check_conditions(value: &Value) -> Result<(), Rejection> {
    let Value::Array(conditions) = value else {
        return Err(Rejection::Input(format!(
            "'conditions' must be an array ({})",
            gettype(value)
        )));
    };
    if conditions.is_empty() {
        return Err(Rejection::Input("'conditions' cannot be empty".into()));
    }
    for condition in conditions {
        let condition = condition.as_object();
        let missing = CONDITION_FIELDS
            .iter()
            .find(|(name, _)| !isset(condition.and_then(|condition| condition.get(*name))));
        if let Some((name, _)) = missing {
            return Err(Rejection::Input(format!(
                "'{name}' property not provided for search condition"
            )));
        }
        for (name, value) in condition.into_iter().flatten() {
            let Value::String(text) = value else {
                return Err(Rejection::Input(format!("'{name}' must be a string")));
            };
            let Some((field, max)) = CONDITION_FIELDS.iter().find(|(field, _)| field == name)
            else {
                return Err(Rejection::Input(format!(
                    "Invalid property '{name}' for search condition"
                )));
            };
            if text.is_empty() && *field != "value" {
                return Err(Rejection::Input(format!("Search {field} cannot be empty")));
            }
            if text.len() > *max {
                return Err(Rejection::Input(format!(
                    "Search {field} cannot be longer than {max} characters"
                )));
            }
        }
    }
    Ok(())
}

fn stored_condition(condition: &Value) -> Value {
    let text = |name: &str| condition[name].as_str().unwrap_or_default();
    let (name, mode) = split_mode(text("condition"));
    let stored = |text: &str| if text == "0" { "" } else { text }.to_owned();
    let name = match stored(mode).as_str() {
        "" => name.to_owned(),
        mode => format!("{name}/{mode}"),
    };
    let mut stored_condition = Map::new();
    stored_condition.insert("condition".into(), name.into());
    stored_condition.insert("operator".into(), stored(text("operator")).into());
    stored_condition.insert("value".into(), stored(text("value")).into());
    Value::Object(stored_condition)
}

/// `Zotero_Searches::updateFromJSON` splits the mode off with `/(.+)\/(.+)/`, whose `.` stops at a newline.
fn split_mode(condition: &str) -> (&str, &str) {
    for line in condition.split('\n') {
        let slash = line
            .rmatch_indices('/')
            .map(|(slash, _)| slash)
            .find(|slash| *slash > 0 && slash + 1 < line.len());
        if let Some(slash) = slash {
            return (&line[..slash], &line[slash + 1..]);
        }
    }
    (condition, "")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::validation::{Departure, RejectionClass};

    #[derive(Clone, Copy, Debug)]
    enum Mode {
        New,
        Patch,
        Put,
    }

    fn attempt(mode: Mode, body: &Value) -> Result<SearchChange, Rejection> {
        let stored = json!({
            "name": "Stored",
            "conditions": [{"condition": "tag", "operator": "is", "value": "stored"}]
        });
        let stored = match mode {
            Mode::New => None,
            Mode::Patch | Mode::Put => Some(&stored),
        };
        let fields = body.as_object().expect("a body object").clone();
        SearchChange::parse(fields, stored, matches!(mode, Mode::Put))
    }

    fn rejection(mode: Mode, body: &Value) -> Rejection {
        match attempt(mode, body) {
            Err(rejection) => rejection,
            Ok(change) => panic!("{mode:?} {body} was accepted: {:?}", change.fields),
        }
    }

    fn conditions(condition: Value) -> Value {
        json!({"name": "x", "conditions": [condition]})
    }

    fn tag(field: &str, value: Value) -> Value {
        let mut condition = json!({"condition": "tag", "operator": "is", "value": "x"});
        condition[field] = value;
        conditions(condition)
    }

    fn with_name(mut body: Value, name: &str) -> Value {
        body["name"] = name.into();
        body
    }

    #[test]
    fn writes_the_dataserver_rejects_answer_its_class_and_text() {
        use Mode::{New, Patch, Put};
        use RejectionClass::{InvalidInput, TooLong};
        let condition = json!({"condition": "tag", "operator": "is", "value": "x"});
        let cases = [
            (New, json!({}), InvalidInput, "'name' property not provided"),
            (
                New,
                json!({"name": "x"}),
                InvalidInput,
                "'conditions' property not provided",
            ),
            (
                Put,
                json!({"name": "x", "conditions": null}),
                InvalidInput,
                "'conditions' property not provided",
            ),
            (
                New,
                json!({"conditions": [condition]}),
                InvalidInput,
                "'name' property not provided",
            ),
            (
                Patch,
                json!({"conditions": null}),
                InvalidInput,
                "'conditions' must be an array (NULL)",
            ),
            (
                Patch,
                json!({"conditions": {"0": condition}}),
                InvalidInput,
                "'conditions' must be an array (object)",
            ),
            (
                Patch,
                json!({"conditions": "tag"}),
                InvalidInput,
                "'conditions' must be an array (string)",
            ),
            (
                Patch,
                json!({"conditions": []}),
                InvalidInput,
                "'conditions' cannot be empty",
            ),
            (
                Patch,
                json!({"conditions": ["tag"]}),
                InvalidInput,
                "'condition' property not provided for search condition",
            ),
            (
                Patch,
                json!({"conditions": [{"operator": "is", "value": "x"}]}),
                InvalidInput,
                "'condition' property not provided for search condition",
            ),
            (
                Patch,
                json!({"conditions": [{"condition": "tag", "value": "x"}]}),
                InvalidInput,
                "'operator' property not provided for search condition",
            ),
            (
                Patch,
                tag("value", Value::Null),
                InvalidInput,
                "'value' property not provided for search condition",
            ),
            (
                Patch,
                tag("value", json!(5)),
                InvalidInput,
                "'value' must be a string",
            ),
            (
                Patch,
                tag("operator", json!(true)),
                InvalidInput,
                "'operator' must be a string",
            ),
            (
                Patch,
                tag("extra", json!(1)),
                InvalidInput,
                "'extra' must be a string",
            ),
            (
                Patch,
                tag("extra", json!("y")),
                InvalidInput,
                "Invalid property 'extra' for search condition",
            ),
            (
                Patch,
                tag("condition", json!("")),
                InvalidInput,
                "Search condition cannot be empty",
            ),
            (
                Patch,
                tag("condition", json!("é".repeat(26))),
                InvalidInput,
                "Search condition cannot be longer than 50 characters",
            ),
            (
                Patch,
                tag("operator", json!("")),
                InvalidInput,
                "Search operator cannot be empty",
            ),
            (
                Patch,
                tag("operator", json!("o".repeat(26))),
                InvalidInput,
                "Search operator cannot be longer than 25 characters",
            ),
            (
                Patch,
                tag("value", json!("é".repeat(128))),
                InvalidInput,
                "Search value cannot be longer than 255 characters",
            ),
            (
                Patch,
                json!({"name": 5}),
                InvalidInput,
                "'name' must be a string",
            ),
            (
                Patch,
                json!({"name": null}),
                InvalidInput,
                "'name' must be a string",
            ),
            (
                Patch,
                json!({"name": ""}),
                InvalidInput,
                "Search name cannot be empty",
            ),
            (
                Patch,
                json!({"name": "s".repeat(256)}),
                TooLong,
                "Search name cannot be longer than 255 characters",
            ),
            (
                Patch,
                json!({"invented": 1}),
                InvalidInput,
                "Invalid property 'invented'",
            ),
            (
                Patch,
                json!({"relations": {}}),
                InvalidInput,
                "Invalid property 'relations'",
            ),
            (
                Patch,
                json!({"parentCollection": false}),
                InvalidInput,
                "Invalid property 'parentCollection'",
            ),
            (
                Patch,
                json!({"searchKey": "ABCD2345"}),
                InvalidInput,
                "'searchKey' property is now 'key'",
            ),
            (
                Patch,
                json!({"searchVersion": 1}),
                InvalidInput,
                "'searchVersion' property is now 'version'",
            ),
            (
                Patch,
                json!({"invented": 1, "name": 5}),
                InvalidInput,
                "Invalid property 'invented'",
            ),
        ];
        for (mode, body, class, message) in cases {
            let rejection = rejection(mode, &body);
            assert_eq!(rejection.class(), class, "{mode:?} {body}");
            assert_eq!(rejection.departure(), None, "{mode:?} {body}");
            assert_eq!(rejection.reference(), None, "{mode:?} {body}");
            assert_eq!(rejection.message(), message, "{mode:?} {body}");
        }
    }

    #[test]
    fn writes_the_dataserver_fails_on_answer_400_under_the_departure() {
        use Mode::{New, Patch};
        let cases = [
            (
                Patch,
                json!({"deleted": "yes"}),
                "'deleted' must be a boolean",
            ),
            (
                Patch,
                json!({"deleted": null}),
                "'deleted' must be a boolean",
            ),
            (
                Patch,
                json!({"name": " \t"}),
                "Name not provided for saved search",
            ),
            (
                New,
                with_name(tag("value", json!("x")), "\n"),
                "Name not provided for saved search",
            ),
        ];
        for (mode, body, message) in cases {
            let rejection = rejection(mode, &body);
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
            assert_eq!(
                rejection.departure(),
                Some(Departure::DataserverFailure),
                "{body}"
            );
            assert_eq!(rejection.message(), message, "{body}");
        }
    }

    #[test]
    fn accepted_writes_store_what_the_dataserver_stores() {
        use Mode::{New, Patch, Put};
        let cases = [
            (
                New,
                json!({
                    "conditions": [{"value": "x", "operator": "is", "condition": "tag"}],
                    "name": " Trimmed\n"
                }),
                json!({
                    "conditions": [{"condition": "tag", "operator": "is", "value": "x"}],
                    "name": "Trimmed"
                }),
            ),
            (
                Patch,
                json!({"name": "Renamed"}),
                json!({"name": "Renamed"}),
            ),
            (
                Put,
                tag("value", json!("")),
                json!({
                    "name": "x",
                    "conditions": [{"condition": "tag", "operator": "is", "value": ""}]
                }),
            ),
            (
                Patch,
                json!({"conditions": [
                    {"condition": "title/regexp", "operator": "0", "value": "0"},
                    {"condition": "tag/0", "operator": "is", "value": "y"},
                    {"condition": "a/b/c", "operator": "is", "value": "z"},
                    {"condition": "/lead", "operator": "is", "value": "z"},
                    {"condition": "trail/", "operator": "is", "value": "z"},
                    {"condition": "first\nsecond/mode", "operator": "is", "value": "z"}
                ]}),
                json!({"conditions": [
                    {"condition": "title/regexp", "operator": "", "value": ""},
                    {"condition": "tag", "operator": "is", "value": "y"},
                    {"condition": "a/b/c", "operator": "is", "value": "z"},
                    {"condition": "/lead", "operator": "is", "value": "z"},
                    {"condition": "trail/", "operator": "is", "value": "z"},
                    {"condition": "second/mode", "operator": "is", "value": "z"}
                ]}),
            ),
            (Patch, json!({"deleted": 1}), json!({"deleted": true})),
            (Patch, json!({"deleted": 0}), json!({"deleted": false})),
            (
                Patch,
                json!({"searchKey": null, "searchVersion": null, "name": "x"}),
                json!({"name": "x"}),
            ),
        ];
        for (mode, body, expected) in cases {
            let change = attempt(mode, &body)
                .unwrap_or_else(|rejection| panic!("{mode:?} {body}: {}", rejection.message()));
            let fields = Value::Object(change.into_fields());
            assert_eq!(fields, expected, "{mode:?} {body}");
            assert_eq!(
                serde_json::to_string(&fields).unwrap(),
                serde_json::to_string(&expected).unwrap(),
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
            let change =
                attempt(mode, &with_name(tag("value", json!("x")), name)).expect("a valid name");
            assert_eq!(change.into_fields()["name"], composed, "{mode:?} {name:?}");
        }
    }

    #[test]
    fn a_name_longer_than_the_limit_once_composed_fails_as_the_dataserver_does() {
        let sent = format!(" {}a", "\u{fb2c}".repeat(85));
        for (mode, body) in [
            (Mode::New, with_name(tag("value", json!("x")), &sent)),
            (Mode::Patch, json!({"name": sent})),
        ] {
            let rejection = rejection(mode, &body);
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{mode:?}");
            assert_eq!(
                rejection.departure(),
                Some(Departure::DataserverFailure),
                "{mode:?}"
            );
            assert_eq!(
                rejection.message(),
                "Search name cannot be longer than 255 characters"
            );
        }
    }

    #[test]
    fn the_name_limit_counts_the_name_as_sent() {
        let name = "e\u{301}".repeat(128);
        assert_eq!(
            rejection(Mode::New, &with_name(tag("value", json!("x")), &name)).class(),
            RejectionClass::TooLong
        );
    }
}
