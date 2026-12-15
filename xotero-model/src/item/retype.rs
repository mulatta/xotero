use serde_json::{Map, Value};

use super::field_value;
use crate::item_type::{CreatorType, Field, ItemType};

pub fn retype(fields: &mut Map<String, Value>, from: ItemType, to: ItemType) {
    let mut carried = Vec::new();
    fields.retain(|name, value| {
        let Some(field) = Field::from_name(name) else {
            return true;
        };
        if to.fields().contains(&field) {
            return true;
        }
        let target = base_of(from, field).and_then(|base| field_for_base(to, base));
        if let (Some(target), Some(_)) = (target, field_value(value)) {
            carried.push((target, value.clone()));
        }
        false
    });
    for (target, value) in carried {
        let slot = fields.entry(target.name()).or_insert(Value::Null);
        if field_value(slot).is_none() {
            *slot = value;
        }
    }
    if let Some(Value::Array(creators)) = fields.get_mut("creators") {
        for kind in creators
            .iter_mut()
            .filter_map(|creator| creator.get_mut("creatorType"))
        {
            let valid = kind
                .as_str()
                .and_then(CreatorType::from_name)
                .is_some_and(|kind| to.creator_types().contains(&kind));
            if !valid {
                *kind = "contributor".into();
            }
        }
    }
}

fn is_base_field(field: Field) -> bool {
    ItemType::ALL.iter().any(|kind| {
        kind.base_mappings()
            .iter()
            .any(|mapping| mapping.base == field)
    })
}

fn base_of(item_type: ItemType, field: Field) -> Option<Field> {
    if !item_type.fields().contains(&field) {
        return None;
    }
    if is_base_field(field) {
        return Some(field);
    }
    item_type
        .base_mappings()
        .iter()
        .find(|mapping| mapping.field == field)
        .map(|mapping| mapping.base)
}

fn field_for_base(item_type: ItemType, base: Field) -> Option<Field> {
    item_type
        .base_mappings()
        .iter()
        .find(|mapping| mapping.base == base)
        .map(|mapping| mapping.field)
        .or_else(|| (is_base_field(base) && item_type.fields().contains(&base)).then_some(base))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_type_change_clears_carries_and_resets_like_set_type() {
        for (from, to, stored, expected) in [
            (
                ItemType::Book,
                ItemType::Thesis,
                json!({
                    "itemType": "book", "title": "Kept", "publisher": "Press", "edition": "2",
                    "numPages": "10", "series": "", "tags": [],
                    "creators": [
                        {"creatorType": "author", "name": "A"},
                        {"creatorType": "editor", "firstName": "E", "lastName": "D"},
                        {"creatorType": "translator", "name": "T"}
                    ]
                }),
                json!({
                    "itemType": "book", "title": "Kept", "numPages": "10", "series": "",
                    "tags": [], "university": "Press",
                    "creators": [
                        {"creatorType": "author", "name": "A"},
                        {"creatorType": "contributor", "firstName": "E", "lastName": "D"},
                        {"creatorType": "contributor", "name": "T"}
                    ]
                }),
            ),
            (
                ItemType::Book,
                ItemType::Case,
                json!({"itemType": "book", "title": "Roe", "publisher": "", "volume": "3"}),
                json!({"itemType": "book", "caseName": "Roe", "reporterVolume": "3"}),
            ),
            (
                ItemType::Case,
                ItemType::Report,
                json!({"caseName": "Roe", "court": "Supreme", "reporter": "U.S."}),
                json!({"title": "Roe"}),
            ),
        ] {
            let mut fields = stored.as_object().unwrap().clone();
            retype(&mut fields, from, to);
            assert_eq!(Value::Object(fields), expected, "{from:?} to {to:?}");
        }
    }
}
