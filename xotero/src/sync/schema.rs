use super::model::{Creator, Kind, Rule, Value, TEXT};
use crate::limits::{MAX_CREATORS, MAX_CREATORS_BYTES, MAX_NOTE, MAX_VALUE};

pub const ITEM_TYPES: [&str; 14] = [
    "article",
    "book",
    "chapter",
    "conference",
    "dataset",
    "document",
    "manuscript",
    "patent",
    "preprint",
    "presentation",
    "report",
    "software",
    "thesis",
    "webpage",
];

pub const CREATOR_ROLES: [&str; 4] = ["author", "contributor", "editor", "translator"];

const ITEM_TEXT: [&str; 26] = [
    "DOI",
    "ISBN",
    "ISSN",
    "PMID",
    "abstract",
    "accessed",
    "archive",
    "callNumber",
    "citationKey",
    "date",
    "edition",
    "extra",
    "institution",
    "issue",
    "language",
    "number",
    "pages",
    "place",
    "publication",
    "publisher",
    "rights",
    "series",
    "shortTitle",
    "title",
    "url",
    "volume",
];

const ATTACHMENT_TEXT: [&str; 3] = ["accessed", "title", "url"];

const ANNOTATION_TEXT: [&str; 7] = [
    "color", "comment", "order", "page", "position", "text", "type",
];

const COLLECTION_TEXT: [&str; 1] = ["name"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Form {
    Text,
    ItemType,
    Creators,
    NoteText,
}

pub fn fields(kind: Kind) -> impl Iterator<Item = (&'static str, Form)> {
    let (formed, text): (&[(&str, Form)], &[&str]) = match kind {
        Kind::Item => (
            &[("type", Form::ItemType), ("creators", Form::Creators)],
            &ITEM_TEXT,
        ),
        Kind::Note => (&[(TEXT, Form::NoteText)], &[]),
        Kind::Attachment => (&[], &ATTACHMENT_TEXT),
        Kind::Annotation => (&[], &ANNOTATION_TEXT),
        Kind::Collection => (&[], &COLLECTION_TEXT),
    };
    let text = text.iter().map(|name| (*name, Form::Text));
    formed.iter().copied().chain(text)
}

pub fn form(kind: Kind, field: &str) -> Option<Form> {
    fields(kind).find_map(|(name, form)| (name == field).then_some(form))
}

pub fn bytes(form: Form, value: &Value) -> Result<usize, Rule> {
    match (form, value) {
        (Form::Text, Value::Text(text)) => within(text.len(), MAX_VALUE),
        (Form::NoteText, Value::Text(text)) => within(text.len(), MAX_NOTE),
        (Form::ItemType, Value::Text(text)) => ITEM_TYPES
            .contains(&text.as_str())
            .then_some(text.len())
            .ok_or(Rule::Value),
        (Form::Creators, Value::Creators(creators)) => {
            if creators.len() > MAX_CREATORS {
                return Err(Rule::Limit);
            }
            let mut bytes = 0;
            for creator in creators {
                bytes += named(creator)?;
            }
            within(bytes, MAX_CREATORS_BYTES)
        }
        _ => Err(Rule::Value),
    }
}

fn within(bytes: usize, limit: usize) -> Result<usize, Rule> {
    (bytes <= limit).then_some(bytes).ok_or(Rule::Limit)
}

fn named(creator: &Creator) -> Result<usize, Rule> {
    let length = |part: &Option<String>| part.as_ref().map_or(0, String::len);
    let whole = match (&creator.name, &creator.family) {
        (Some(name), None) => creator.given.is_none() && !name.is_empty(),
        (None, Some(family)) => !family.is_empty(),
        _ => false,
    };
    (whole && CREATOR_ROLES.contains(&creator.role.as_str()))
        .then(|| {
            creator.role.len()
                + length(&creator.name)
                + length(&creator.family)
                + length(&creator.given)
        })
        .ok_or(Rule::Value)
}
