use serde_json::{Map, Value};

use crate::php::isset;
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

use crate::item_type::{Field, ItemType};
use crate::metadata::SCHEMA;

pub fn is_embedded_image(data: &Value) -> bool {
    data["itemType"] == "attachment" && data["linkMode"] == "embedded_image"
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RejectionClass {
    InvalidInput,
    TooLong,
    MissingReference,
    WrongReference,
}

named! {
    pub enum Departure {
        BlankCollectionName = "blank-collection-name",
        DataserverFailure = "dataserver-failure",
        ImpossibleAccessDate = "impossible-access-date",
        MalformedParentCollectionKey = "malformed-parent-collection-key",
        NestedRelationValue = "nested-relation-value",
        NoteOrAttachmentTypeChange = "note-or-attachment-type-change",
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reference {
    Collection(String),
    ParentItem(String),
    Field { field: &'static str, value: String },
    Tag(String),
    Creator(String),
    Value(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    Object,
    Array,
}

impl Shape {
    pub fn of(value: &Value) -> Option<Self> {
        match value {
            Value::Object(_) => Some(Self::Object),
            Value::Array(_) => Some(Self::Array),
            _ => None,
        }
    }

    const fn name(self) -> &'static str {
        match self {
            Self::Object => "object",
            Self::Array => "array",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    Property(String),
    Element(&'static str),
    Creator(&'static str),
    TagType,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Deleted,
    Unexpected { shape: Shape, place: Place },
    LinkModeOutsideAttachment,
    AnnotationColor,
    MissingAnnotationType,
    AnnotationTextOnRetype,
    SortIndexWithoutParent { new: bool },
    ChildOfRegularItem,
    DetachedRegularItem,
    ChildOfItself(String),
    EmbeddedImageTags,
    EmbeddedImageRelations,
    CollectionOfItself(String),
    UnnamedSearch,
    SearchNameTooLong,
}

impl Failure {
    fn message(self) -> String {
        match self {
            Self::Deleted => "'deleted' must be a boolean".into(),
            Self::Unexpected { shape, place } => {
                let shape = shape.name();
                match place {
                    Place::Property(name) => format!("Unexpected {shape} for property '{name}'"),
                    Place::Element(name) => format!("Unexpected {shape} in property '{name}'"),
                    Place::Creator(name) => {
                        format!("Unexpected {shape} for creator property '{name}'")
                    }
                    Place::TagType => format!("Unexpected {shape} for tag property 'type'"),
                }
            }
            Self::LinkModeOutsideAttachment => {
                "'linkMode' is valid only for attachment items".into()
            }
            Self::AnnotationColor => "annotationColor must be a hex color (e.g., '#FF0000')".into(),
            Self::MissingAnnotationType => "'annotationType' property not provided".into(),
            Self::AnnotationTextOnRetype => {
                "'annotationText' cannot be set while changing an item into an annotation".into()
            }
            Self::SortIndexWithoutParent { new: true } => {
                "Annotation item must have a parent item".into()
            }
            Self::SortIndexWithoutParent { new: false } => {
                "Annotation must have a parent item".into()
            }
            Self::ChildOfRegularItem => "Child item must be note, attachment, or annotation".into(),
            Self::DetachedRegularItem => {
                "'parentItem' is valid only for note, attachment, and annotation items".into()
            }
            Self::ChildOfItself(key) => child_of_itself(&key),
            Self::EmbeddedImageTags => "Embedded image attachments cannot have tags".into(),
            Self::EmbeddedImageRelations => {
                "Embedded image attachments cannot have relations".into()
            }
            Self::CollectionOfItself(key) => {
                format!("Collection {key} cannot be a child of itself")
            }
            Self::UnnamedSearch => "Name not provided for saved search".into(),
            Self::SearchNameTooLong => SEARCH_NAME_TOO_LONG.into(),
        }
    }
}

pub(crate) fn unexpected(value: &Value, place: impl FnOnce() -> Place) -> Result<(), Rejection> {
    match Shape::of(value) {
        Some(shape) => Err(Rejection::Failure(Failure::Unexpected {
            shape,
            place: place(),
        })),
        None => Ok(()),
    }
}

pub(crate) fn deleted(value: &Value) -> Result<(), Rejection> {
    match value {
        Value::Bool(_) => Ok(()),
        Value::Number(number) if matches!(number.as_u64(), Some(0 | 1)) => Ok(()),
        _ => Err(Rejection::Failure(Failure::Deleted)),
    }
}

pub(crate) fn renamed(fields: &Map<String, Value>, kind: &str) -> Result<(), Rejection> {
    for (old, new) in [("Key", "key"), ("Version", "version")] {
        let old = format!("{kind}{old}");
        if isset(fields.get(&old)) {
            return Err(Rejection::Input(format!("'{old}' property is now '{new}'")));
        }
    }
    Ok(())
}

pub(crate) fn required(
    fields: &Map<String, Value>,
    names: &[&'static str],
) -> Result<(), Rejection> {
    match names.iter().find(|name| !isset(fields.get(**name))) {
        Some(name) => Err(Rejection::NotProvided(name)),
        None => Ok(()),
    }
}

const SEARCH_NAME_TOO_LONG: &str = "Search name cannot be longer than 255 characters";

fn child_of_itself(key: &str) -> String {
    format!(
        "Item {key} cannot be a child of itself\n\nCheck your database integrity from \
         the Advanced → Files and Folders pane of the Zotero preferences."
    )
}

#[derive(Debug)]
pub enum Rejection {
    Item(&'static str),
    Input(String),
    NotProvided(&'static str),
    InvalidItemField(&'static str, Value),
    InvalidDate(&'static str, Value),
    InvalidAccessDate(String),
    ImpossibleAccessDate(String),
    Invalid(&'static str),
    Failure(Failure),
    TypeChange {
        from: ItemType,
        to: ItemType,
    },
    ChildOfItself(String),
    MalformedParentCollectionKey(String),
    BlankCollectionName,
    NestedRelationValue,
    FieldTooLong {
        field: Field,
        excerpt: String,
        new: bool,
    },
    NoteTooLong(String),
    TagTooLong(String),
    CreatorTooLong(String),
    CollectionNameTooLong(String),
    StoredCollectionNameTooLong(String),
    SearchNameTooLong,
    MissingParentItem(String),
    MissingCollection(String),
    MissingParentCollection(String),
    WrongParentItem(String),
}

fn field_value(value: Value) -> String {
    match value {
        Value::String(text) => text,
        Value::Number(number) => number.to_string(),
        Value::Bool(true) => "1".into(),
        _ => String::new(),
    }
}

impl Rejection {
    pub const fn class(&self) -> RejectionClass {
        match self {
            Self::Item(_)
            | Self::Input(_)
            | Self::NotProvided(_)
            | Self::InvalidItemField(..)
            | Self::InvalidDate(..)
            | Self::InvalidAccessDate(_)
            | Self::ImpossibleAccessDate(_)
            | Self::Invalid(_)
            | Self::Failure(_)
            | Self::TypeChange { .. }
            | Self::ChildOfItself(_)
            | Self::MalformedParentCollectionKey(_)
            | Self::BlankCollectionName
            | Self::NestedRelationValue => RejectionClass::InvalidInput,
            Self::FieldTooLong { .. }
            | Self::NoteTooLong(_)
            | Self::TagTooLong(_)
            | Self::CreatorTooLong(_)
            | Self::CollectionNameTooLong(_)
            | Self::StoredCollectionNameTooLong(_)
            | Self::SearchNameTooLong => RejectionClass::TooLong,
            Self::MissingParentItem(_)
            | Self::MissingCollection(_)
            | Self::MissingParentCollection(_) => RejectionClass::MissingReference,
            Self::WrongParentItem(_) => RejectionClass::WrongReference,
        }
    }

    pub const fn departure(&self) -> Option<Departure> {
        match self {
            Self::Failure(_) => Some(Departure::DataserverFailure),
            Self::TypeChange { .. } => Some(Departure::NoteOrAttachmentTypeChange),
            Self::MalformedParentCollectionKey(_) => Some(Departure::MalformedParentCollectionKey),
            Self::ImpossibleAccessDate(_) => Some(Departure::ImpossibleAccessDate),
            Self::BlankCollectionName => Some(Departure::BlankCollectionName),
            Self::NestedRelationValue => Some(Departure::NestedRelationValue),
            Self::Item(_)
            | Self::Input(_)
            | Self::NotProvided(_)
            | Self::InvalidItemField(..)
            | Self::InvalidDate(..)
            | Self::InvalidAccessDate(_)
            | Self::Invalid(_)
            | Self::ChildOfItself(_)
            | Self::FieldTooLong { .. }
            | Self::NoteTooLong(_)
            | Self::TagTooLong(_)
            | Self::CreatorTooLong(_)
            | Self::CollectionNameTooLong(_)
            | Self::StoredCollectionNameTooLong(_)
            | Self::SearchNameTooLong
            | Self::MissingParentItem(_)
            | Self::MissingCollection(_)
            | Self::MissingParentCollection(_)
            | Self::WrongParentItem(_) => None,
        }
    }

    pub fn reference(&self) -> Option<Reference> {
        match self {
            Self::MissingParentItem(key) | Self::WrongParentItem(key) => {
                Some(Reference::ParentItem(key.clone()))
            }
            Self::MissingCollection(key) | Self::MissingParentCollection(key) => {
                Some(Reference::Collection(key.clone()))
            }
            Self::FieldTooLong {
                field,
                excerpt,
                new,
            } => Some(Reference::Field {
                field: SCHEMA.field_label(field.name()),
                value: format!("{excerpt}{}", ellipsis(*new)),
            }),
            Self::TagTooLong(name) => Some(Reference::Tag(name.clone())),
            Self::CreatorTooLong(name) => Some(Reference::Creator(format!("{name}…"))),
            Self::CollectionNameTooLong(excerpt) if !excerpt.contains('\n') => {
                Some(Reference::Value(format!("{excerpt}…")))
            }
            Self::Item(_)
            | Self::Input(_)
            | Self::NotProvided(_)
            | Self::InvalidItemField(..)
            | Self::InvalidDate(..)
            | Self::InvalidAccessDate(_)
            | Self::ImpossibleAccessDate(_)
            | Self::Invalid(_)
            | Self::Failure(_)
            | Self::TypeChange { .. }
            | Self::ChildOfItself(_)
            | Self::MalformedParentCollectionKey(_)
            | Self::BlankCollectionName
            | Self::NestedRelationValue
            | Self::NoteTooLong(_)
            | Self::CollectionNameTooLong(_)
            | Self::StoredCollectionNameTooLong(_)
            | Self::SearchNameTooLong => None,
        }
    }

    pub fn message(self) -> String {
        match self {
            Self::Item(message) => message.into(),
            Self::Input(message) => message,
            Self::NotProvided(property) => format!("'{property}' property not provided"),
            Self::InvalidItemField(field, value) => {
                format!("'{}' is not a valid {field}", field_value(value))
            }
            Self::InvalidDate(field, value) => {
                let value = field_value(value);
                format!(
                    "'{field}' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format ({value})"
                )
            }
            Self::InvalidAccessDate(value) | Self::ImpossibleAccessDate(value) => format!(
                "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
                 'CURRENT_TIMESTAMP' ({value})"
            ),
            Self::Invalid(kind) => {
                format!("'parentCollection' must be a collection key or FALSE ({kind})")
            }
            Self::Failure(failure) => failure.message(),
            Self::TypeChange { from, to } => format!(
                "Cannot change item type from '{}' to '{}'",
                from.name(),
                to.name()
            ),
            Self::ChildOfItself(key) => child_of_itself(&key),
            Self::MalformedParentCollectionKey(key) => {
                format!("'{key}' is not a valid collection key")
            }
            Self::BlankCollectionName => "Collection name cannot be empty".into(),
            Self::NestedRelationValue => Failure::Unexpected {
                shape: Shape::Array,
                place: Place::Element("relations"),
            }
            .message(),
            Self::FieldTooLong {
                field,
                excerpt,
                new,
            } => format!(
                "{} field value '{excerpt}{}' too long",
                SCHEMA.field_label(field.name()),
                ellipsis(new)
            ),
            Self::NoteTooLong(excerpt) => format!("Note '{excerpt}...' too long"),
            Self::TagTooLong(name) => {
                let excerpt: String = name.chars().take(50).collect();
                format!("Tag '{excerpt}…' too long")
            }
            Self::CreatorTooLong(name) => format!(
                "The creator name ‘{name}……’ is too long to sync. Shorten the name and sync \
                 again.\n\nIf you receive this message repeatedly for items saved from a \
                 particular site, you can report this issue in the Zotero Forums."
            ),
            Self::CollectionNameTooLong(excerpt) => {
                format!("Collection name '{excerpt}…' too long")
            }
            Self::StoredCollectionNameTooLong(name) => format!("Collection '{name}' too long"),
            Self::SearchNameTooLong => SEARCH_NAME_TOO_LONG.into(),
            Self::MissingParentItem(key) => format!("Parent item {key} not found"),
            Self::MissingCollection(key) => format!("Collection {key} not found"),
            Self::MissingParentCollection(key) => format!("Parent collection {key} not found"),
            Self::WrongParentItem(_) => "Parent item cannot be a note or attachment".into(),
        }
    }
}

const fn ellipsis(new: bool) -> &'static str {
    if new {
        "…"
    } else {
        "..."
    }
}

pub fn item_date(value: &str) -> Option<String> {
    let sql = format_description!("[year]-[month]-[day] [hour]:[minute]:[second]");
    let utc = format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");
    let offset = format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory][optional [:]][offset_minute]"
    );
    let date = match value.as_bytes().get(10)? {
        b' ' => UtcDateTime::parse(value, sql).ok()?,
        b'T' if value.ends_with('Z') => UtcDateTime::parse(value, utc).ok()?,
        b'T' => OffsetDateTime::parse(value, offset)
            .ok()?
            .checked_to_utc()?,
        _ => return None,
    };
    date.format(utc).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn present_rejections_are_invalid_input_and_follow_the_dataserver() {
        for rejection in [
            Rejection::Item("'itemType' property not provided"),
            Rejection::InvalidItemField("linkMode", json!("website")),
            Rejection::InvalidDate("dateAdded", json!("")),
            Rejection::Invalid("array"),
        ] {
            assert_eq!(
                rejection.class(),
                RejectionClass::InvalidInput,
                "{rejection:?}"
            );
            assert_eq!(rejection.departure(), None, "{rejection:?}");
        }
    }

    #[test]
    fn departures_are_the_decided_ones() {
        assert_eq!(
            Departure::ALL.iter().map(|d| d.name()).collect::<Vec<_>>(),
            [
                "blank-collection-name",
                "dataserver-failure",
                "impossible-access-date",
                "malformed-parent-collection-key",
                "nested-relation-value",
                "note-or-attachment-type-change",
            ]
        );
        for departure in Departure::ALL {
            assert_eq!(Departure::from_name(departure.name()), Some(*departure));
        }
    }
}
