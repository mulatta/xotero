use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::PathBuf;

use serde_json::Value;

struct ItemType {
    name: String,
    fields: Vec<(String, Option<String>)>,
    creator_types: Vec<(String, bool)>,
}

fn text<'a>(value: &'a Value, key: &str, context: &str) -> &'a str {
    let name = value[key]
        .as_str()
        .unwrap_or_else(|| panic!("{context}: '{key}' is not a string"));
    if !name.starts_with(|c: char| c.is_ascii_alphabetic())
        || !name.chars().all(|c| c.is_ascii_alphanumeric())
    {
        panic!("{context}: '{name}' is not an ASCII name");
    }
    name
}

fn list<'a>(value: &'a Value, key: &str, context: &str) -> &'a [Value] {
    value[key]
        .as_array()
        .unwrap_or_else(|| panic!("{context}: '{key}' is not an array"))
}

fn item_types(schema: &Value) -> Vec<ItemType> {
    list(schema, "itemTypes", "schema")
        .iter()
        .map(|item_type| {
            let name = text(item_type, "itemType", "item type");
            ItemType {
                name: name.to_owned(),
                fields: list(item_type, "fields", name)
                    .iter()
                    .map(|field| {
                        let base = field
                            .get("baseField")
                            .map(|_| text(field, "baseField", name).to_owned());
                        (text(field, "field", name).to_owned(), base)
                    })
                    .collect(),
                creator_types: list(item_type, "creatorTypes", name)
                    .iter()
                    .map(|creator| {
                        let primary = match creator.get("primary") {
                            None => false,
                            Some(Value::Bool(primary)) => *primary,
                            Some(_) => panic!("{name}: 'primary' is not a boolean"),
                        };
                        (text(creator, "creatorType", name).to_owned(), primary)
                    })
                    .collect(),
            }
        })
        .collect()
}

fn variant(name: &str) -> String {
    let mut chars = name.chars();
    chars
        .next()
        .map(|first| first.to_ascii_uppercase())
        .into_iter()
        .chain(chars)
        .collect()
}

fn arms(out: &mut String, signature: &str, types: &[ItemType], body: impl Fn(&ItemType) -> String) {
    writeln!(
        out,
        "    pub const fn {signature} {{\n        match self {{"
    )
    .unwrap();
    for item_type in types {
        writeln!(
            out,
            "            Self::{} => {},",
            variant(&item_type.name),
            body(item_type)
        )
        .unwrap();
    }
    out.push_str("        }\n    }\n\n");
}

fn slice(items: impl Iterator<Item = String>) -> String {
    format!("&[{}]", items.collect::<Vec<_>>().join(", "))
}

fn lookup(out: &mut String, ty: &str, names: &BTreeSet<&str>) {
    writeln!(
        out,
        "impl {ty} {{\n    pub fn from_name(name: &str) -> Option<Self> {{\n        match name {{"
    )
    .unwrap();
    for name in names {
        writeln!(out, "            {name:?} => Some(Self({name:?})),").unwrap();
    }
    out.push_str("            _ => None,\n        }\n    }\n}\n\n");
}

fn generate(types: &[ItemType]) -> String {
    let mut out = String::from("named! {\n    pub enum ItemType {\n");
    for item_type in types {
        writeln!(
            out,
            "        {} = {:?},",
            variant(&item_type.name),
            item_type.name
        )
        .unwrap();
    }
    out.push_str("    }\n}\n\nimpl ItemType {\n");
    arms(&mut out, "fields(self) -> &'static [Field]", types, |t| {
        slice(
            t.fields
                .iter()
                .map(|(field, _)| format!("Field({field:?})")),
        )
    });
    arms(
        &mut out,
        "base_mappings(self) -> &'static [BaseMapping]",
        types,
        |t| {
            slice(t.fields.iter().filter_map(|(field, base)| {
                let base = base.as_ref()?;
                Some(format!(
                    "BaseMapping {{ field: Field({field:?}), base: Field({base:?}) }}"
                ))
            }))
        },
    );
    arms(
        &mut out,
        "creator_types(self) -> &'static [CreatorType]",
        types,
        |t| {
            slice(
                t.creator_types
                    .iter()
                    .map(|(name, _)| format!("CreatorType({name:?})")),
            )
        },
    );
    arms(
        &mut out,
        "primary_creator_type(self) -> Option<CreatorType>",
        types,
        |t| {
            t.creator_types
                .iter()
                .find(|(_, primary)| *primary)
                .map_or("None".to_owned(), |(name, _)| {
                    format!("Some(CreatorType({name:?}))")
                })
        },
    );
    out.push_str("}\n\n");
    let fields = types
        .iter()
        .flat_map(|t| &t.fields)
        .flat_map(|(field, base)| [Some(field), base.as_ref()])
        .flatten()
        .map(String::as_str)
        .collect();
    lookup(&mut out, "Field", &fields);
    let creator_types = types
        .iter()
        .flat_map(|t| &t.creator_types)
        .map(|(name, _)| name.as_str())
        .collect();
    lookup(&mut out, "CreatorType", &creator_types);
    out
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=XOTERO_SCHEMA");
    let path = std::env::var_os("XOTERO_SCHEMA").expect("XOTERO_SCHEMA names the pinned schema");
    println!("cargo:rerun-if-changed={}", PathBuf::from(&path).display());
    let bytes = std::fs::read(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", PathBuf::from(&path).display()));
    let schema: Value = serde_json::from_slice(&bytes).expect("the pinned schema is JSON");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    std::fs::write(out.join("item_types.rs"), generate(&item_types(&schema)))
        .expect("write the generated item types");
}
