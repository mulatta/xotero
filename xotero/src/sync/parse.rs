use std::cell::Cell;
use std::collections::HashSet;

use sha2::{Digest as _, Sha256};

use super::model::{
    Body, Change, Creation, Creator, Field, FileRef, Kind, Needs, Rename, Rule, Sent, Stored,
    Target, Unfit, Value, Write, FILE, PARENT, TEXT, TRASHED,
};
use super::schema;
use crate::domain::{CommandId, Digest, Epoch, RecordId};
use crate::limits::{
    MAX_COMMANDS, MAX_COMMAND_BYTES, MAX_COMMAND_CELLS, MAX_CONTENT_TYPE, MAX_FILE, MAX_NAME,
    MAX_NAMES_AND_CELLS,
};

pub struct Batch {
    pub epoch: Epoch,
    pub commands: Vec<Sent>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Unread {
    Malformed,
    TooLarge,
}

thread_local! {
    static BUDGET: Cell<usize> = const { Cell::new(0) };
    static OVER: Cell<bool> = const { Cell::new(false) };
}

fn charge<E: serde::de::Error>() -> Result<(), E> {
    let left = BUDGET.with(|budget| {
        let left = budget.get().checked_sub(1);
        budget.set(left.unwrap_or(0));
        left
    });
    match left {
        Some(_) => Ok(()),
        None => {
            OVER.with(|over| over.set(true));
            Err(E::custom("more names and cells than a request may hold"))
        }
    }
}

pub fn batch(body: &[u8]) -> Result<Batch, Unread> {
    BUDGET.with(|budget| budget.set(MAX_NAMES_AND_CELLS));
    OVER.with(|over| over.set(false));
    let raw: RawBatch = serde_json::from_slice(body).map_err(|_| {
        if OVER.with(Cell::get) {
            Unread::TooLarge
        } else {
            Unread::Malformed
        }
    })?;
    let commands = raw
        .commands
        .0
        .into_iter()
        .map(sent)
        .collect::<Result<_, _>>()?;
    Ok(Batch {
        epoch: raw.epoch,
        commands,
    })
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBatch {
    epoch: Epoch,
    commands: Commands,
}

struct Commands(Vec<Raw>);

impl<'de> serde::Deserialize<'de> for Commands {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Commands;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a list of commands")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut list: A,
            ) -> Result<Commands, A::Error> {
                let mut commands = Vec::new();
                while let Some(command) = list.next_element::<Raw>()? {
                    if commands.len() == MAX_COMMANDS {
                        OVER.with(|over| over.set(true));
                        return Err(serde::de::Error::custom(
                            "more commands than a request may hold",
                        ));
                    }
                    charge()?;
                    commands.push(command);
                }
                Ok(Commands(commands))
            }
        }
        deserializer.deserialize_seq(Visitor)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Raw {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default, deserialize_with = "given")]
    item: Option<String>,
    #[serde(default, deserialize_with = "given")]
    note: Option<String>,
    #[serde(default, deserialize_with = "given")]
    attachment: Option<String>,
    #[serde(default, deserialize_with = "given")]
    annotation: Option<String>,
    #[serde(default, deserialize_with = "given")]
    collection: Option<String>,
    #[serde(default, deserialize_with = "given")]
    record: Option<String>,
    #[serde(default, deserialize_with = "given")]
    other: Option<String>,
    #[serde(default, deserialize_with = "given")]
    parent: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    field: Option<String>,
    #[serde(default, deserialize_with = "given")]
    tag: Option<String>,
    #[serde(default, deserialize_with = "second_cell")]
    to: Option<String>,
    #[serde(default, deserialize_with = "given")]
    to_base: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    value: Option<Value>,
    #[serde(default, deserialize_with = "given")]
    text: Option<String>,
    #[serde(default, deserialize_with = "given")]
    present: Option<bool>,
    #[serde(default, deserialize_with = "given")]
    trashed: Option<bool>,
    #[serde(default, deserialize_with = "given")]
    color: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    base: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    values: Option<Values>,
    #[serde(default, deserialize_with = "given")]
    sha256: Option<String>,
    #[serde(default, deserialize_with = "given")]
    size: Option<u64>,
    #[serde(default, deserialize_with = "given")]
    filename: Option<String>,
    #[serde(default, deserialize_with = "given")]
    content_type: Option<String>,
}

pub fn given<'de, T: serde::Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn second_cell<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    charge()?;
    <String as serde::Deserialize>::deserialize(deserializer).map(Some)
}

impl<'de> serde::Deserialize<'de> for Value {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Value;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a text or a list of creators")
            }

            fn visit_str<E>(self, text: &str) -> Result<Value, E> {
                Ok(Value::Text(text.to_owned()))
            }

            fn visit_string<E>(self, text: String) -> Result<Value, E> {
                Ok(Value::Text(text))
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut list: A,
            ) -> Result<Value, A::Error> {
                let mut creators = Vec::new();
                while let Some(creator) = list.next_element::<Creator>()? {
                    charge()?;
                    creators.push(creator);
                }
                Ok(Value::Creators(creators))
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

struct Values(Vec<(String, Value)>);

impl<'de> serde::Deserialize<'de> for Values {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Values;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("the first values of a record")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Values, A::Error> {
                let mut values = Vec::new();
                while let Some(entry) = map.next_entry::<String, Value>()? {
                    charge()?;
                    values.push(entry);
                }
                Ok(Values(values))
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

pub struct Print(Sha256);

impl Print {
    pub fn of(kind: &str) -> Self {
        let mut print = Self(Sha256::new());
        print.part(kind.as_bytes());
        print
    }

    pub fn part(&mut self, bytes: &[u8]) {
        self.0.update((bytes.len() as u64).to_be_bytes());
        self.0.update(bytes);
    }

    pub fn done(self) -> [u8; 16] {
        let digest = self.0.finalize();
        let mut print = [0; 16];
        print.copy_from_slice(&digest[..16]);
        print
    }
}

fn need<T>(slot: Option<T>) -> Result<T, Unread> {
    slot.ok_or(Unread::Malformed)
}

fn canonical(value: &Value) -> Result<String, Unread> {
    match value {
        Value::Text(text) => serde_json::to_string(text),
        Value::Creators(creators) => serde_json::to_string(creators),
    }
    .map_err(|_| Unread::Malformed)
}

fn record(text: &str) -> Result<RecordId, Rule> {
    RecordId::parse(text).ok_or(Rule::Record)
}

fn base(text: Option<String>) -> Result<Option<CommandId>, Rule> {
    text.map(|text| CommandId::parse(&text).ok_or(Rule::Base))
        .transpose()
}

pub fn name(text: &str) -> Result<(), Rule> {
    if text.is_empty() || text.chars().any(char::is_control) {
        return Err(Rule::Field);
    }
    (text.len() <= MAX_NAME).then_some(()).ok_or(Rule::Limit)
}

fn two_names(tag: &str, to: &str) -> Result<(), Rule> {
    name(tag)?;
    name(to)?;
    (tag != to).then_some(()).ok_or(Rule::Field)
}

fn change(field: Field, value: Stored, sent_base: Option<String>) -> Result<Change, Rule> {
    Ok(Change {
        field,
        value,
        base: base(sent_base)?,
    })
}

fn kind_of(name: &str) -> Option<Kind> {
    Kind::ALL.into_iter().find(|kind| kind.name() == name)
}

const ITEMS: &[Kind] = &[Kind::Item];
const NOTES: &[Kind] = &[Kind::Note];
const ATTACHMENTS: &[Kind] = &[Kind::Attachment];
const ANNOTATIONS: &[Kind] = &[Kind::Annotation];
const COLLECTIONS: &[Kind] = &[Kind::Collection];
const MOVABLE: &[Kind] = &[Kind::Note, Kind::Attachment, Kind::Collection];

fn only(kind: Kind) -> &'static [Kind] {
    match kind {
        Kind::Item => ITEMS,
        Kind::Note => NOTES,
        Kind::Attachment => ATTACHMENTS,
        Kind::Annotation => ANNOTATIONS,
        Kind::Collection => COLLECTIONS,
    }
}

fn named(kind: &str, raw: &Raw) -> (Vec<CommandId>, Vec<RecordId>) {
    let created = kind.strip_suffix(".create");
    let parent = raw.parent.as_ref().and_then(Option::as_deref);
    let records = [
        ("item", &raw.item),
        ("note", &raw.note),
        ("attachment", &raw.attachment),
        ("annotation", &raw.annotation),
        ("collection", &raw.collection),
        ("record", &raw.record),
        ("other", &raw.other),
    ]
    .into_iter()
    .filter(|(key, _)| Some(*key) != created)
    .filter_map(|(_, held)| held.as_deref())
    .chain(parent)
    .filter_map(RecordId::parse)
    .collect();
    let bases = [&raw.base, &raw.to_base]
        .into_iter()
        .filter_map(|held| held.as_ref()?.as_deref())
        .filter_map(CommandId::parse)
        .collect();
    (bases, records)
}

fn sent(mut raw: Raw) -> Result<Sent, Unread> {
    let id = std::mem::take(&mut raw.id);
    let kind = std::mem::take(&mut raw.kind);
    let (bases, records) = named(&kind, &raw);
    let mut print = Print::of(&kind);
    let body = shape(&kind, &mut raw, &mut print)?;
    let Raw {
        id: _,
        kind: _,
        item: None,
        note: None,
        attachment: None,
        annotation: None,
        collection: None,
        record: None,
        other: None,
        parent: None,
        field: None,
        tag: None,
        to: None,
        to_base: None,
        value: None,
        text: None,
        present: None,
        trashed: None,
        color: None,
        base: None,
        values: None,
        sha256: None,
        size: None,
        filename: None,
        content_type: None,
    } = raw
    else {
        return Err(Unread::Malformed);
    };
    Ok(Sent {
        id,
        fingerprint: print.done(),
        body: body.map_err(|rule| Unfit {
            rule,
            bases,
            records,
        }),
    })
}

fn named_record(raw: &mut Raw, kind: Kind) -> &mut Option<String> {
    match kind {
        Kind::Item => &mut raw.item,
        Kind::Note => &mut raw.note,
        Kind::Attachment => &mut raw.attachment,
        Kind::Annotation => &mut raw.annotation,
        Kind::Collection => &mut raw.collection,
    }
}

fn text(slot: &mut Option<String>, print: &mut Print) -> Result<String, Unread> {
    let text = need(slot.take())?;
    print.part(text.as_bytes());
    Ok(text)
}

fn flag(slot: &mut Option<bool>, print: &mut Print) -> Result<bool, Unread> {
    let flag = need(slot.take())?;
    print.part(&[u8::from(flag)]);
    Ok(flag)
}

pub const COMMANDS: [(&str, &str); 20] = [
    ("item", "create"),
    ("item", "set"),
    ("item", "tag"),
    ("item", "retag"),
    ("item", "collect"),
    ("item", "link"),
    ("note", "create"),
    ("note", "set_text"),
    ("attachment", "create"),
    ("attachment", "set"),
    ("attachment", "set_file"),
    ("annotation", "create"),
    ("annotation", "set"),
    ("collection", "create"),
    ("collection", "set"),
    ("record", "trash"),
    ("record", "move"),
    ("record", "purge"),
    ("tag", "color"),
    ("tag", "recolor"),
];

fn listed(kind: &str) -> Option<(&'static str, &'static str)> {
    let named = kind.split_once('.')?;
    COMMANDS.into_iter().find(|command| *command == named)
}

fn shape(kind: &str, raw: &mut Raw, print: &mut Print) -> Result<Result<Body, Rule>, Unread> {
    let (subject, verb) = listed(kind).ok_or(Unread::Malformed)?;
    match (kind_of(subject), subject, verb) {
        (Some(kind), _, "create") => {
            let id = text(named_record(raw, kind), print)?;
            let parent = if kind.parents().is_empty() {
                None
            } else {
                let parent = need(raw.parent.take())?;
                print.part(parent.as_deref().unwrap_or("").as_bytes());
                parent
            };
            let mut values = Vec::new();
            for (name, value) in need(raw.values.take())?.0 {
                let json = canonical(&value)?;
                values.push((name, value, json));
            }
            let mut order: Vec<usize> = (0..values.len()).collect();
            order.sort_by(|a, b| values[*a].0.cmp(&values[*b].0));
            for index in order {
                print.part(values[index].0.as_bytes());
                print.part(values[index].2.as_bytes());
            }
            Ok(creation(kind, &id, parent, values))
        }
        (Some(kind), _, "set") if kind != Kind::Note => {
            let id = text(named_record(raw, kind), print)?;
            let field = text(&mut raw.field, print)?;
            let value = need(raw.value.take())?;
            let json = canonical(&value)?;
            print.part(json.as_bytes());
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                let form = schema::form(kind, &field).ok_or(Rule::Field)?;
                schema::bytes(form, &value)?;
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: only(kind),
                    },
                    Field::listed(&field),
                    Stored::json(json),
                    base(sent_base)?,
                    None,
                ))
            })())
        }
        (Some(Kind::Note), _, "set_text") => {
            let id = text(&mut raw.note, print)?;
            let value = Value::Text(need(raw.text.take())?);
            let json = canonical(&value)?;
            print.part(json.as_bytes());
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                schema::bytes(schema::Form::NoteText, &value)?;
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: NOTES,
                    },
                    Field::listed(TEXT),
                    Stored::json(json),
                    base(sent_base)?,
                    None,
                ))
            })())
        }
        (Some(Kind::Attachment), _, "set_file") => {
            let id = text(&mut raw.attachment, print)?;
            let sha256 = text(&mut raw.sha256, print)?;
            let size = need(raw.size.take())?;
            print.part(&size.to_be_bytes());
            let filename = text(&mut raw.filename, print)?;
            let content_type = text(&mut raw.content_type, print)?;
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                let digest = Digest::parse(&sha256).ok_or(Rule::Value)?;
                let typed = content_type.bytes().all(|byte| byte.is_ascii_graphic());
                if filename.is_empty()
                    || filename.chars().any(char::is_control)
                    || content_type.is_empty()
                    || !typed
                {
                    return Err(Rule::Value);
                }
                if size == 0
                    || size > MAX_FILE
                    || filename.len() > MAX_NAME
                    || content_type.len() > MAX_CONTENT_TYPE
                {
                    return Err(Rule::Limit);
                }
                let quoted = |text: &str| serde_json::to_string(text).map_err(|_| Rule::Value);
                let value = format!(
                    r#"{{"content_type":{},"filename":{},"sha256":"{}","size":{size}}}"#,
                    quoted(&content_type)?,
                    quoted(&filename)?,
                    digest.key(),
                );
                Ok(Body::Write(Write {
                    target: Target::Record {
                        id: record(&id)?,
                        kinds: ATTACHMENTS,
                    },
                    field: Field::listed(FILE),
                    value: Stored::json(value),
                    base: base(sent_base)?,
                    needs: None,
                    file: Some(FileRef {
                        digest,
                        size,
                        content_type,
                    }),
                }))
            })())
        }
        (Some(Kind::Item), _, "tag") => {
            let id = text(&mut raw.item, print)?;
            let tag = text(&mut raw.tag, print)?;
            let present = flag(&mut raw.present, print)?;
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                name(&tag)?;
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: ITEMS,
                    },
                    Field::tag(&tag),
                    Stored::flag(present),
                    base(sent_base)?,
                    None,
                ))
            })())
        }
        (Some(Kind::Item), _, "retag") => {
            let id = text(&mut raw.item, print)?;
            let tag = text(&mut raw.tag, print)?;
            let to = text(&mut raw.to, print)?;
            let sent_base = need(raw.base.take())?;
            let sent_to_base = need(raw.to_base.take())?;
            Ok((|| {
                two_names(&tag, &to)?;
                Ok(Body::Rename(Rename {
                    target: Target::Record {
                        id: record(&id)?,
                        kinds: ITEMS,
                    },
                    changes: [
                        change(Field::tag(&tag), Stored::flag(false), sent_base)?,
                        change(Field::tag(&to), Stored::flag(true), sent_to_base)?,
                    ],
                }))
            })())
        }
        (Some(Kind::Item), _, "collect") => {
            let id = text(&mut raw.item, print)?;
            let collection = text(&mut raw.collection, print)?;
            let present = flag(&mut raw.present, print)?;
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                let collection = record(&collection)?;
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: ITEMS,
                    },
                    Field::collection(collection),
                    Stored::flag(present),
                    base(sent_base)?,
                    present.then_some(Needs::Collection(collection)),
                ))
            })())
        }
        (Some(Kind::Item), _, "link") => {
            let id = text(&mut raw.item, print)?;
            let other = text(&mut raw.other, print)?;
            let present = flag(&mut raw.present, print)?;
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                let (id, other) = (record(&id)?, record(&other)?);
                if id == other {
                    return Err(Rule::Record);
                }
                let (low, high) = (id.min(other), id.max(other));
                Ok(write(
                    Target::Record {
                        id: low,
                        kinds: ITEMS,
                    },
                    Field::link(high),
                    Stored::flag(present),
                    base(sent_base)?,
                    present.then_some(Needs::Item(high)),
                ))
            })())
        }
        (None, "record", "trash") => {
            let id = text(&mut raw.record, print)?;
            let trashed = flag(&mut raw.trashed, print)?;
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: &Kind::ALL,
                    },
                    Field::listed(TRASHED),
                    Stored::flag(trashed),
                    base(sent_base)?,
                    None,
                ))
            })())
        }
        (None, "record", "move") => {
            let id = text(&mut raw.record, print)?;
            let parent = need(raw.parent.take())?;
            print.part(parent.as_deref().unwrap_or("").as_bytes());
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                let parent = parent.as_deref().map(record).transpose()?;
                Ok(write(
                    Target::Record {
                        id: record(&id)?,
                        kinds: MOVABLE,
                    },
                    Field::listed(PARENT),
                    Stored::parent(parent),
                    base(sent_base)?,
                    parent.map(Needs::Parent),
                ))
            })())
        }
        (None, "record", "purge") => {
            let id = text(&mut raw.record, print)?;
            let digest = need(need(raw.base.take())?)?;
            Ok((|| {
                Ok(Body::Purge {
                    record: record(&id)?,
                    digest: hex(&digest).ok_or(Rule::Base)?,
                })
            })())
        }
        (None, "tag", "recolor") => {
            let tag = text(&mut raw.tag, print)?;
            let to = text(&mut raw.to, print)?;
            let color = need(need(raw.color.take())?)?;
            let json = serde_json::to_string(&color).map_err(|_| Unread::Malformed)?;
            print.part(json.as_bytes());
            let sent_base = need(raw.base.take())?;
            let sent_to_base = need(raw.to_base.take())?;
            Ok((|| {
                two_names(&tag, &to)?;
                if !hex_color(&color) {
                    return Err(Rule::Value);
                }
                Ok(Body::Rename(Rename {
                    target: Target::Library,
                    changes: [
                        change(Field::color(&tag), Stored::json("null"), sent_base)?,
                        change(Field::color(&to), Stored::json(json), sent_to_base)?,
                    ],
                }))
            })())
        }
        (None, "tag", "color") => {
            let tag = text(&mut raw.tag, print)?;
            let color = need(raw.color.take())?;
            let json = serde_json::to_string(&color).map_err(|_| Unread::Malformed)?;
            print.part(json.as_bytes());
            let sent_base = need(raw.base.take())?;
            Ok((|| {
                name(&tag)?;
                if !color.as_deref().is_none_or(hex_color) {
                    return Err(Rule::Value);
                }
                Ok(write(
                    Target::Library,
                    Field::color(&tag),
                    Stored::json(json),
                    base(sent_base)?,
                    None,
                ))
            })())
        }
        _ => Err(Unread::Malformed),
    }
}

fn write(
    target: Target,
    field: Field,
    value: Stored,
    base: Option<CommandId>,
    needs: Option<Needs>,
) -> Body {
    Body::Write(Write {
        target,
        field,
        value,
        base,
        needs,
        file: None,
    })
}

fn creation(
    kind: Kind,
    id: &str,
    parent: Option<String>,
    values: Vec<(String, Value, String)>,
) -> Result<Body, Rule> {
    let id = record(id)?;
    let parent = parent.as_deref().map(record).transpose()?;
    if kind == Kind::Annotation && parent.is_none() {
        return Err(Rule::Parent);
    }
    if values.len() > MAX_COMMAND_CELLS {
        return Err(Rule::Limit);
    }
    let mut bytes = 0;
    let mut names = HashSet::new();
    let mut cells = Vec::with_capacity(values.len());
    for (name, value, json) in values {
        let form = schema::form(kind, &name).ok_or(Rule::Field)?;
        bytes += schema::bytes(form, &value)?;
        if !names.insert(name.clone()) {
            return Err(Rule::Field);
        }
        cells.push((Field::listed(&name), Stored::json(json)));
    }
    if bytes > MAX_COMMAND_BYTES {
        return Err(Rule::Limit);
    }
    Ok(Body::Create(Creation {
        record: id,
        kind,
        parent,
        cells,
    }))
}

fn hex_color(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|digits| {
        digits.len() == 6
            && digits
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn hex(text: &str) -> Option<[u8; 32]> {
    let mut bytes = [0; 32];
    if text.len() != 64 {
        return None;
    }
    for (index, pair) in text.as_bytes().chunks(2).enumerate() {
        let [high, low] = [pair[0], pair[1]].map(|digit| match digit {
            b'0'..=b'9' => Some(digit - b'0'),
            b'a'..=b'f' => Some(digit - b'a' + 10),
            _ => None,
        });
        bytes[index] = high? << 4 | low?;
    }
    Some(bytes)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) const EPOCH: &str = "00000000-0000-4000-8000-0000000000e1";
    const ITEM: &str = "0193a1b2-0000-7000-8000-000000000001";
    const ID: &str = "0193a1b2-0000-7000-8000-0000000000c1";

    pub(crate) fn one(command: serde_json::Value) -> Result<Sent, Unread> {
        let body = json!({"epoch": EPOCH, "commands": [command]}).to_string();
        batch(body.as_bytes()).map(|mut batch| batch.commands.remove(0))
    }

    pub(crate) fn known_keys() -> Vec<String> {
        crate::contract::keys_of::<Raw>()
    }

    pub(crate) fn batch_keys() -> Vec<String> {
        crate::contract::keys_of::<RawBatch>()
    }

    fn rule(command: serde_json::Value) -> Option<Rule> {
        let sent = one(command).expect("the command is read");
        sent.body.err().map(|unfit| unfit.rule)
    }

    fn set(field: &str, value: serde_json::Value) -> serde_json::Value {
        json!({"id": ID, "type": "item.set", "item": ITEM, "field": field, "value": value, "base": null})
    }

    fn retag() -> serde_json::Value {
        json!({"id": ID, "type": "item.retag", "item": ITEM, "tag": "ice", "to": "snow", "base": null, "to_base": null})
    }

    fn recolor() -> serde_json::Value {
        json!({"id": ID, "type": "tag.recolor", "tag": "ice", "to": "snow", "color": "#ff8800", "base": null, "to_base": null})
    }

    fn with(
        mut command: serde_json::Value,
        key: &str,
        value: serde_json::Value,
    ) -> serde_json::Value {
        command[key] = value;
        command
    }

    #[test]
    fn a_request_that_is_not_of_this_api_fails_as_a_whole() {
        for body in [
            json!({"commands": []}),
            json!({"epoch": "E1", "commands": []}),
            json!({"epoch": EPOCH, "commands": [], "more": 1}),
            json!({"epoch": EPOCH, "commands": [{"id": ID}]}),
            json!({"epoch": EPOCH, "commands": [{"id": ID, "type": "item.fly", "item": ITEM}]}),
            json!({"epoch": EPOCH, "commands": [{"id": ID, "type": "attachment.set_file", "attachment": ITEM}]}),
            json!({"epoch": EPOCH, "commands": [set("title", json!(7))]}),
            json!({"epoch": EPOCH, "commands": [{"id": ID, "type": "item.set", "item": ITEM, "field": "title", "value": "A"}]}),
            json!({"epoch": EPOCH, "commands": [{"id": ID, "type": "item.tag", "item": ITEM, "tag": "a", "present": true, "base": null, "field": "title"}]}),
            json!({"epoch": EPOCH, "commands": [with(retag(), "to", json!(null))]}),
            json!({"epoch": EPOCH, "commands": [with(retag(), "to_base", json!(7))]}),
            json!({"epoch": EPOCH, "commands": [with(recolor(), "color", json!(null))]}),
        ] {
            assert_eq!(
                batch(body.to_string().as_bytes()).err(),
                Some(Unread::Malformed),
                "{body}"
            );
        }
        assert_eq!(batch(b"{").err(), Some(Unread::Malformed));
    }

    #[test]
    fn a_key_that_holds_null_is_a_key_of_the_command() {
        let tagged = json!({"id": ID, "type": "item.tag", "item": ITEM, "tag": "ice", "present": true, "base": null});
        let author = |more: &str| {
            let mut creator = json!({"role": "author", "family": "Doe"});
            creator[more] = json!(null);
            set("creators", json!([creator]))
        };
        for (command, key) in [
            (retag(), "present"),
            (retag(), "color"),
            (retag(), "parent"),
            (recolor(), "item"),
            (recolor(), "value"),
            (tagged.clone(), "to"),
            (tagged.clone(), "to_base"),
            (tagged.clone(), "field"),
            (tagged.clone(), "values"),
            (tagged, "size"),
        ] {
            assert_eq!(one(command.clone()).err(), None, "{command}");
            let more = with(command, key, json!(null));
            assert_eq!(one(more).err(), Some(Unread::Malformed), "{key}");
        }
        assert_eq!(
            rule(set(
                "creators",
                json!([{"role": "author", "family": "Doe"}])
            )),
            None
        );
        for key in ["given", "name", "role"] {
            assert_eq!(one(author(key)).err(), Some(Unread::Malformed), "{key}");
        }
        for (key, whole) in [("base", retag()), ("to_base", retag()), ("base", recolor())] {
            assert_eq!(rule(with(whole, key, json!(null))), None, "{key}");
        }
        for (whole, texts) in [
            (retag(), ["item", "tag", "to"]),
            (recolor(), ["tag", "to", "color"]),
        ] {
            for (key, value) in texts.map(|key| (key, json!(null))) {
                let unread = one(with(whole.clone(), key, value)).err();
                assert_eq!(unread, Some(Unread::Malformed), "{key}");
            }
            for key in texts.into_iter().chain(["base", "to_base"]) {
                let unread = one(with(whole.clone(), key, json!(7))).err();
                assert_eq!(unread, Some(Unread::Malformed), "{key}");
            }
        }
    }

    #[test]
    fn a_command_that_breaks_a_rule_is_read_and_names_the_rule() {
        assert_eq!(rule(set("title", json!("A title"))), None);
        assert_eq!(
            rule(set("colour of the cover", json!("red"))),
            Some(Rule::Field)
        );
        assert_eq!(rule(set("purged", json!("true"))), Some(Rule::Field));
        assert_eq!(rule(set("type", json!("book"))), None);
        assert_eq!(rule(set("type", json!("scroll"))), Some(Rule::Value));
        assert_eq!(rule(set("title", json!([]))), Some(Rule::Value));
        assert_eq!(
            rule(set(
                "creators",
                json!([{"role": "author", "family": "Doe", "given": "Jane"}, {"role": "editor", "name": "An institute"}])
            )),
            None
        );
        assert_eq!(
            rule(set(
                "creators",
                json!([{"role": "author", "name": "A", "family": "B"}])
            )),
            Some(Rule::Value)
        );
        assert_eq!(
            rule(set("creators", json!([{"role": "singer", "name": "A"}]))),
            Some(Rule::Value)
        );
        let mut other = set("title", json!("A"));
        other["item"] = json!("not an id");
        assert_eq!(rule(other), Some(Rule::Record));
        let mut based = set("title", json!("A"));
        based["base"] = json!("yesterday");
        assert_eq!(rule(based), Some(Rule::Base));
        assert_eq!(
            rule(
                json!({"id": ID, "type": "tag.color", "tag": "to read", "color": "red", "base": null})
            ),
            Some(Rule::Value)
        );
        assert_eq!(
            rule(
                json!({"id": ID, "type": "tag.color", "tag": "to read", "color": "#ff8800", "base": null})
            ),
            None
        );
        assert_eq!(
            rule(
                json!({"id": ID, "type": "item.link", "item": ITEM, "other": ITEM, "present": true, "base": null})
            ),
            Some(Rule::Record)
        );
        assert_eq!(
            rule(
                json!({"id": ID, "type": "annotation.create", "annotation": ITEM, "parent": null, "values": {}})
            ),
            Some(Rule::Parent)
        );
        assert_eq!(
            rule(json!({"id": ID, "type": "record.purge", "record": ITEM, "base": "abc"})),
            Some(Rule::Base)
        );
    }

    #[test]
    fn a_value_at_its_limit_is_read_and_one_byte_more_is_refused() {
        let text = |bytes: usize| json!("a".repeat(bytes));
        assert_eq!(rule(set("title", text(64 * 1024))), None);
        assert_eq!(rule(set("title", text(64 * 1024 + 1))), Some(Rule::Limit));
        let note = |bytes: usize| json!({"id": ID, "type": "note.set_text", "note": ITEM, "text": "a".repeat(bytes), "base": null});
        assert_eq!(rule(note(2 * 1024 * 1024)), None);
        assert_eq!(rule(note(2 * 1024 * 1024 + 1)), Some(Rule::Limit));
        let escape = format!("{}u00e9", '\\');
        let escaped = format!("\"{}\"", escape.repeat(32 * 1024));
        let body = format!(
            r#"{{"epoch":"{EPOCH}","commands":[{{"id":"{ID}","type":"item.set","item":"{ITEM}","field":"title","value":{escaped},"base":null}}]}}"#
        );
        assert!(batch(body.as_bytes()).unwrap().commands[0].body.is_ok());
        let creators = |count: usize| {
            json!((0..count)
                .map(|_| json!({"role": "author", "name": "A"}))
                .collect::<Vec<_>>())
        };
        assert_eq!(rule(set("creators", creators(5_000))), None);
        assert_eq!(rule(set("creators", creators(5_001))), Some(Rule::Limit));
        let tag = |bytes: usize| json!({"id": ID, "type": "item.tag", "item": ITEM, "tag": "a".repeat(bytes), "present": true, "base": null});
        assert_eq!(rule(tag(1024)), None);
        assert_eq!(rule(tag(1025)), Some(Rule::Limit));
    }

    #[test]
    fn a_request_stops_at_its_counts() {
        let tag = |n: usize| json!({"id": ID, "type": "item.tag", "item": ITEM, "tag": format!("t{n}"), "present": true, "base": null});
        let read = |commands: Vec<serde_json::Value>| {
            batch(
                json!({"epoch": EPOCH, "commands": commands})
                    .to_string()
                    .as_bytes(),
            )
            .map(|batch| batch.commands.len())
        };
        assert_eq!(read((0..100).map(tag).collect()), Ok(100));
        assert_eq!(read((0..101).map(tag).collect()), Err(Unread::TooLarge));
        let names = |count: usize| {
            let creators: Vec<_> = (0..count)
                .map(|_| json!({"role": "author", "name": "A"}))
                .collect();
            (0..5).map(|_| set("creators", json!(creators))).collect()
        };
        assert_eq!(read(names(3_999)), Ok(5));
        assert_eq!(read(names(4_000)), Err(Unread::TooLarge));
        let with = |left: usize, more: Vec<serde_json::Value>| {
            let mut commands = names(3_999);
            commands[0]["value"]
                .as_array_mut()
                .unwrap()
                .truncate(3_999 - left);
            commands.extend(more);
            read(commands)
        };
        assert_eq!(with(2, vec![tag(0), tag(1)]), Ok(7));
        assert_eq!(with(2, vec![tag(0), tag(1), tag(2)]), Err(Unread::TooLarge));
        for two_cells in [retag(), recolor()] {
            assert_eq!(with(2, vec![two_cells.clone()]), Ok(6), "{two_cells}");
            assert_eq!(
                with(1, vec![two_cells.clone()]),
                Err(Unread::TooLarge),
                "{two_cells}"
            );
            assert_eq!(
                with(2, vec![two_cells.clone(), tag(0)]),
                Err(Unread::TooLarge),
                "{two_cells}"
            );
        }
    }

    #[test]
    fn the_fingerprint_tells_another_cell_or_value_and_ignores_the_base() {
        let print = |command: serde_json::Value| one(command).unwrap().fingerprint;
        let first = print(set("title", json!("A")));
        let mut based = set("title", json!("A"));
        based["base"] = json!(ID);
        assert_eq!(print(based), first);
        assert_ne!(print(set("title", json!("B"))), first);
        assert_ne!(print(set("abstract", json!("A"))), first);
        let mut other = set("title", json!("A"));
        other["item"] = json!("0193a1b2-0000-7000-8000-000000000002");
        assert_ne!(print(other), first);
        let created = |values: serde_json::Value| {
            print(json!({"id": ID, "type": "item.create", "item": ITEM, "values": values}))
        };
        assert_eq!(
            created(json!({"title": "A", "date": "2020"})),
            created(json!({"date": "2020", "title": "A"}))
        );
    }

    #[test]
    fn the_fingerprint_of_a_rename_tells_both_names_and_the_colour_and_ignores_both_bases() {
        let print = |command: serde_json::Value| one(command).unwrap().fingerprint;
        for whole in [retag(), recolor()] {
            let first = print(whole.clone());
            let based = with(
                with(whole.clone(), "base", json!(ID)),
                "to_base",
                json!(ITEM),
            );
            assert_eq!(print(based), first);
            for key in ["tag", "to"] {
                assert_ne!(print(with(whole.clone(), key, json!("hail"))), first);
            }
            let back = with(with(whole, "tag", json!("snow")), "to", json!("ice"));
            assert_ne!(print(back), first);
        }
        let other = with(
            retag(),
            "item",
            json!("0193a1b2-0000-7000-8000-000000000002"),
        );
        assert_ne!(print(other), print(retag()));
        let blue = with(recolor(), "color", json!("#0000ff"));
        assert_ne!(print(blue), print(recolor()));
    }

    #[test]
    fn a_rename_names_two_tags_that_differ_and_two_bases() {
        for (key, value, expected) in [
            ("to", json!("ice"), Rule::Field),
            ("to", json!(""), Rule::Field),
            ("tag", json!("a\nb"), Rule::Field),
            ("tag", json!("a".repeat(MAX_NAME + 1)), Rule::Limit),
            ("to", json!("a".repeat(MAX_NAME + 1)), Rule::Limit),
            ("base", json!("one"), Rule::Base),
            ("to_base", json!("one"), Rule::Base),
        ] {
            for whole in [retag(), recolor()] {
                assert_eq!(rule(whole.clone()), None);
                let command = with(whole, key, value.clone());
                assert_eq!(rule(command), Some(expected), "{key} {value}");
            }
        }
        let longest = json!("a".repeat(MAX_NAME));
        assert_eq!(rule(with(retag(), "to", longest)), None);
        assert_eq!(
            rule(with(retag(), "item", json!("one"))),
            Some(Rule::Record)
        );
        for colour in ["red", "#FF8800", "#ff880"] {
            assert_eq!(
                rule(with(recolor(), "color", json!(colour))),
                Some(Rule::Value),
                "{colour}"
            );
        }
    }

    #[test]
    fn two_names_are_one_when_their_decoded_texts_have_the_same_bytes() {
        let read = |tag: &str, to: &str| {
            let body = format!(
                r#"{{"epoch":"{EPOCH}","commands":[{{"id":"{ID}","type":"item.retag","item":"{ITEM}","tag":"{tag}","to":"{to}","base":null,"to_base":null}}]}}"#
            );
            let sent = batch(body.as_bytes()).expect("read").commands.remove(0);
            sent.body.err().map(|unfit| unfit.rule)
        };
        let escape = |code: &str| format!("{}u{code}", '\\');
        let i = format!("{}ce", escape("0069"));
        assert_eq!(read(&i, "ice"), Some(Rule::Field));
        assert_eq!(read("\u{e9}", &escape("00e9")), Some(Rule::Field));
        assert_eq!(read("Ice", "ice"), None);
        assert_eq!(read("ice", "ice "), None);
        let combined = format!("e{}", escape("0301"));
        assert_eq!(read(&escape("00e9"), &combined), None);
    }

    fn file(change: impl Fn(&mut serde_json::Value)) -> serde_json::Value {
        let mut command = json!({"id": ID, "type": "attachment.set_file", "attachment": ITEM,
            "sha256": "ab".repeat(32), "size": 12, "filename": "A paper.pdf",
            "content_type": "application/pdf", "base": null});
        change(&mut command);
        command
    }

    #[test]
    fn a_file_command_becomes_a_write_of_the_cell_file_with_one_fixed_value() {
        let sent = one(file(|_| {})).expect("the command is read");
        let Ok(Body::Write(write)) = sent.body else {
            panic!("a file command is a write");
        };
        assert_eq!(write.field.as_str(), FILE);
        assert_eq!(
            write.value.as_str(),
            format!(
                r#"{{"content_type":"application/pdf","filename":"A paper.pdf","sha256":"{}","size":12}}"#,
                "ab".repeat(32)
            )
        );
        let named = write.file.expect("the file of the command");
        assert_eq!(named.digest.key(), "ab".repeat(32));
        assert_eq!(
            (named.size, named.content_type.as_str()),
            (12, "application/pdf")
        );
        let other = one(file(|command| command["size"] = json!(13))).expect("read");
        assert_ne!(other.fingerprint, sent.fingerprint);
    }

    #[test]
    fn a_file_command_names_a_digest_a_size_a_filename_and_a_type_within_their_limits() {
        for (field, value, expected) in [
            ("sha256", json!("AB".repeat(32)), Rule::Value),
            ("sha256", json!("ab".repeat(31)), Rule::Value),
            ("filename", json!(""), Rule::Value),
            ("filename", json!("a\nb"), Rule::Value),
            ("filename", json!("a".repeat(MAX_NAME + 1)), Rule::Limit),
            ("content_type", json!(""), Rule::Value),
            (
                "content_type",
                json!("text/plain; charset=utf-8"),
                Rule::Value,
            ),
            (
                "content_type",
                json!("a".repeat(MAX_CONTENT_TYPE + 1)),
                Rule::Limit,
            ),
            ("size", json!(MAX_FILE + 1), Rule::Limit),
            ("attachment", json!("one"), Rule::Record),
            ("base", json!("one"), Rule::Base),
        ] {
            let command = file(|command| command[field] = value.clone());
            assert_eq!(rule(command), Some(expected), "{field} {value}");
        }
        assert_eq!(
            rule(file(|command| command["size"] = json!(MAX_FILE))),
            None
        );
        assert_eq!(
            rule(file(|command| command["size"] = json!(0))),
            Some(Rule::Limit)
        );
        for (field, value) in [
            ("size", json!("12")),
            ("size", json!(-1)),
            ("size", json!(1.5)),
        ] {
            let command = file(|command| command[field] = value.clone());
            assert_eq!(
                one(command).err(),
                Some(Unread::Malformed),
                "{field} {value}"
            );
        }
        let mut short = file(|_| {});
        short.as_object_mut().unwrap().remove("filename");
        assert_eq!(one(short).err(), Some(Unread::Malformed));
    }
}
