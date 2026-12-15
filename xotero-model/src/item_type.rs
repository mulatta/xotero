#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Field(&'static str);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CreatorType(&'static str);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BaseMapping {
    pub field: Field,
    pub base: Field,
}

impl Field {
    pub const fn name(self) -> &'static str {
        self.0
    }
}

impl CreatorType {
    pub const fn name(self) -> &'static str {
        self.0
    }
}

include!(concat!(env!("OUT_DIR"), "/item_types.rs"));

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::metadata::SCHEMA;

    const SNAPSHOT_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/schema.snapshot");
    const SNAPSHOT: &str = include_str!("../schema.snapshot");
    const UPDATE: &str = "XOTERO_UPDATE_SCHEMA_SNAPSHOT";

    fn snapshot() -> BTreeSet<String> {
        let mut lines = BTreeSet::from([format!("version {}", SCHEMA.version)]);
        for item_type in ItemType::ALL {
            let name = item_type.name();
            lines.insert(name.to_owned());
            for field in item_type.fields() {
                let base = item_type
                    .base_mappings()
                    .iter()
                    .find(|mapping| mapping.field == *field)
                    .map_or(String::new(), |mapping| {
                        format!(" base {}", mapping.base.name())
                    });
                lines.insert(format!("{name} field {}{base}", field.name()));
            }
            let primary = item_type.primary_creator_type();
            for creator_type in item_type.creator_types() {
                let mark = if Some(*creator_type) == primary {
                    " primary"
                } else {
                    ""
                };
                lines.insert(format!("{name} creator {}{mark}", creator_type.name()));
            }
        }
        lines
    }

    #[test]
    fn generated_tables_match_the_snapshot() {
        let generated = snapshot();
        if std::env::var_os(UPDATE).is_some() {
            let text: String = generated.iter().map(|line| format!("{line}\n")).collect();
            std::fs::write(SNAPSHOT_PATH, text).expect("write the schema snapshot");
            return;
        }
        let held: BTreeSet<String> = SNAPSHOT.lines().map(str::to_owned).collect();
        let changes: Vec<String> = generated
            .difference(&held)
            .map(|line| format!("+ {line}"))
            .chain(held.difference(&generated).map(|line| format!("- {line}")))
            .collect();
        assert!(
            changes.is_empty(),
            "the pinned schema differs from {SNAPSHOT_PATH} (+ added, - removed):\n{}\n\
             Read the difference, then accept it with \
             `{UPDATE}=1 cargo test -p xotero-model generated_tables_match_the_snapshot`.",
            changes.join("\n")
        );
    }

    #[test]
    fn names_round_trip() {
        for item_type in ItemType::ALL {
            assert_eq!(ItemType::from_name(item_type.name()), Some(*item_type));
            for field in item_type.fields() {
                assert_eq!(Field::from_name(field.name()), Some(*field));
            }
            for mapping in item_type.base_mappings() {
                assert_eq!(Field::from_name(mapping.base.name()), Some(mapping.base));
            }
            for creator_type in item_type.creator_types() {
                assert_eq!(
                    CreatorType::from_name(creator_type.name()),
                    Some(*creator_type)
                );
            }
        }
    }

    #[test]
    fn names_are_exact() {
        assert_eq!(ItemType::from_name("book"), Some(ItemType::Book));
        assert_eq!(
            ItemType::from_name("tvBroadcast"),
            Some(ItemType::TvBroadcast)
        );
        for name in ["Book", "BOOK", " book", "", "website"] {
            assert_eq!(ItemType::from_name(name), None, "{name:?}");
        }
        assert_eq!(Field::from_name("DOI").map(Field::name), Some("DOI"));
        assert_eq!(
            Field::from_name("authority").map(Field::name),
            Some("authority")
        );
        for name in ["doi", "Title", "itemType", "dateAdded", ""] {
            assert_eq!(Field::from_name(name), None, "{name:?}");
        }
        assert_eq!(CreatorType::from_name("Author"), None);
    }

    #[test]
    fn base_mappings_name_fields_of_the_type() {
        let case = ItemType::Case;
        assert!(case.base_mappings().contains(&BaseMapping {
            field: Field("caseName"),
            base: Field("title"),
        }));
        for item_type in ItemType::ALL {
            for mapping in item_type.base_mappings() {
                assert!(item_type.fields().contains(&mapping.field));
            }
        }
    }

    #[test]
    fn tables_agree_with_the_runtime_schema() {
        for item_type in ItemType::ALL {
            let name = item_type.name();
            assert_eq!(
                SCHEMA.primary_creator_type(name),
                item_type.primary_creator_type().map(CreatorType::name),
                "{name}"
            );
            if *item_type == ItemType::Annotation {
                continue;
            }
            let fields = SCHEMA.item_type_fields(Some(name), None).unwrap();
            let fields: Vec<_> = fields
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["field"].as_str().unwrap())
                .collect();
            let generated: Vec<_> = item_type.fields().iter().map(|f| f.name()).collect();
            assert_eq!(fields, generated, "{name}");
        }
    }
}
