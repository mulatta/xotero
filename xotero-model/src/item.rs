use serde_json::{Map, Value};

use crate::item_type::{Field, ItemType};
use crate::key::ObjectKey;
use crate::php::{isset, php_string, truthy, PHP_TRIM};
use crate::property::{LinkMode, Property, Structural};
use crate::relations;
use crate::validation::{deleted, unexpected, Failure, Place, Rejection};

mod annotation;
mod attachment;
mod creators;
mod dates;
mod note;
mod retype;
mod tags;

use annotation::{Annotation, DEFAULT_ANNOTATION_COLOR, MAX_ANNOTATION_TEXT_CHARS};
use attachment::{link_mode, Attachment};
use creators::{stored_creators, Creators};
use dates::{date_time, AccessDate};
use note::set_note;
pub use retype::retype;
use tags::{stored_tags, Tags};

const MAX_FIELD_BYTES: usize = 65_535;
const EXCERPT_CHARS: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LibraryType {
    User,
    Group,
}

pub struct Context<'a> {
    pub library: LibraryType,
    pub key: Option<ObjectKey>,
    pub keyed: bool,
    pub stored: Option<&'a Value>,
    pub replace: bool,
    pub now: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParentItem {
    Detached,
    Key(ObjectKey),
}

#[derive(Debug)]
pub struct ItemChange {
    fields: Map<String, Value>,
    item_type: ItemType,
    retyped_from: Option<ItemType>,
    parent: Option<ParentItem>,
    collections: Option<Vec<ObjectKey>>,
    saving: Saving,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Saving {
    annotation: Option<Failure>,
    tags: Option<TagRefusal>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TagRefusal {
    Failure(Failure),
    TooLong(String),
}

impl Saving {
    pub fn annotation_refusal(&self) -> Option<Rejection> {
        self.annotation.clone().map(Rejection::Failure)
    }

    pub fn tag_refusal(&self) -> Option<Rejection> {
        self.tags.clone().map(|refusal| match refusal {
            TagRefusal::Failure(failure) => Rejection::Failure(failure),
            TagRefusal::TooLong(name) => Rejection::TagTooLong(name),
        })
    }
}

struct Facts<'a> {
    library: LibraryType,
    key: Option<ObjectKey>,
    keyed: bool,
    stored: Option<&'a Value>,
    new: bool,
    item_type: ItemType,
    link_mode: Option<LinkMode>,
    child: bool,
    detach: bool,
    now: &'a str,
}

impl ItemChange {
    pub fn parse(mut fields: Map<String, Value>, context: Context<'_>) -> Result<Self, Rejection> {
        let stored = context.stored;
        let new = stored.is_none();
        let partial = !new && !context.replace;
        let (child, detach) = child_state(&fields, stored, partial);
        require(&fields, new, partial, child)?;
        let item_type = item_type(&fields, stored)?;
        let link_mode = link_mode(&mut fields, stored)?;
        let retyped_from = stored
            .and_then(|item| item["itemType"].as_str())
            .and_then(ItemType::from_name)
            .filter(|from| *from != item_type);
        if let Some(from) = retyped_from {
            if [from, item_type]
                .iter()
                .any(|kind| matches!(kind, ItemType::Note | ItemType::Attachment))
            {
                return Err(Rejection::TypeChange {
                    from,
                    to: item_type,
                });
            }
        }
        let facts = Facts {
            library: context.library,
            key: context.key,
            keyed: context.keyed,
            stored,
            new,
            item_type,
            link_mode,
            child,
            detach,
            now: context.now,
        };
        let mut parent = detach.then_some(ParentItem::Detached);
        let mut collections = None;
        for (name, value) in &fields {
            match Property::of(name) {
                Property::Structural(property) => match facts.check(property, value, &fields)? {
                    Checked::Parent(item) => parent = Some(item),
                    Checked::Collections(keys) => collections = Some(keys),
                    Checked::Valid => {}
                },
                Property::Field(_) if value.is_array() => {
                    return Err(Rejection::Input(format!(
                        "Unexpected array for property '{name}'"
                    )));
                }
                Property::Field(_) => {}
                Property::Unknown if matches!(name.as_str(), "attachments" | "notes") => {
                    return Err(Rejection::Input(format!(
                        "'{name}' property is no longer supported"
                    )));
                }
                Property::Unknown => {
                    return Err(Rejection::Input(format!("Invalid property '{name}'")));
                }
            }
        }
        facts.set_source(&fields)?;
        let mut set_mode = if new { None } else { link_mode };
        for (name, value) in &fields {
            facts.set(name, value, &fields, &mut set_mode)?;
        }
        facts.save(&fields)?;
        facts.save_source(parent)?;
        facts.normalize(&mut fields)?;
        let saving = facts.saving(&fields);
        Ok(Self {
            fields,
            item_type,
            retyped_from,
            parent,
            collections,
            saving,
        })
    }

    pub fn fields(&self) -> &Map<String, Value> {
        &self.fields
    }

    pub fn into_fields(self) -> Map<String, Value> {
        self.fields
    }

    pub fn into_parts(self) -> (Map<String, Value>, Saving) {
        (self.fields, self.saving)
    }

    pub fn item_type(&self) -> ItemType {
        self.item_type
    }

    pub fn retyped_from(&self) -> Option<ItemType> {
        self.retyped_from
    }

    pub fn parent(&self) -> Option<ParentItem> {
        self.parent
    }

    pub fn collections(&self) -> Option<&[ObjectKey]> {
        self.collections.as_deref()
    }
}

enum Checked {
    Valid,
    Parent(ParentItem),
    Collections(Vec<ObjectKey>),
}

fn child_state(fields: &Map<String, Value>, stored: Option<&Value>, partial: bool) -> (bool, bool) {
    let parent = fields.get("parentItem");
    let detached = parent == Some(&Value::Bool(false));
    if !stored.is_some_and(|item| truthy(&item["parentItem"])) {
        return (isset(parent) && !detached, false);
    }
    if partial && detached || !partial && (!isset(parent) || detached) {
        return (false, false);
    }
    if partial && !isset(parent) && fields.get("collections").is_some_and(truthy) {
        return (false, true);
    }
    (true, false)
}

fn require(
    fields: &Map<String, Value>,
    new: bool,
    partial: bool,
    child: bool,
) -> Result<(), Rejection> {
    let required: &[&'static str] = if partial {
        &[]
    } else if fields.get("itemType").and_then(Value::as_str) == Some("attachment") {
        &["linkMode"]
    } else if new {
        &["itemType"]
    } else if child {
        &["itemType", "tags", "relations"]
    } else {
        &["itemType", "tags", "relations", "collections"]
    };
    match required.iter().find(|name| !isset(fields.get(**name))) {
        Some(name) => Err(Rejection::NotProvided(name)),
        None => Ok(()),
    }
}

fn item_type(fields: &Map<String, Value>, stored: Option<&Value>) -> Result<ItemType, Rejection> {
    match fields.get("itemType") {
        Some(Value::String(name)) => ItemType::from_name(name)
            .ok_or_else(|| Rejection::InvalidItemField("itemType", Value::String(name.clone()))),
        Some(_) => Err(Rejection::Item("'itemType' must be a string")),
        None => stored
            .and_then(|item| item["itemType"].as_str())
            .and_then(ItemType::from_name)
            .ok_or(Rejection::NotProvided("itemType")),
    }
}

impl Facts<'_> {
    fn check(
        &self,
        property: Structural,
        value: &Value,
        fields: &Map<String, Value>,
    ) -> Result<Checked, Rejection> {
        let name = property.name();
        match property {
            Structural::Key | Structural::Version | Structural::LinkMode => {}
            Structural::ParentItem => return self.parent_item(value).map(Checked::Parent),
            Structural::ItemType => self.child_type(value, fields)?,
            Structural::Tags => Tags::parse(value)?,
            Structural::Collections => {
                return self.collections(value).map(Checked::Collections);
            }
            Structural::Relations => relations::ITEM.check(value)?,
            Structural::Creators => Creators::parse(value, self.item_type, self.new)?,
            Structural::Note => self.note(value)?,
            Structural::Deleted => deleted(value)?,
            Structural::InPublications => self.in_publications(value)?,
            Structural::ContentType => self.attachment_property(Attachment::ContentType, value)?,
            Structural::Charset => self.attachment_property(Attachment::Charset, value)?,
            Structural::Filename => self.attachment_property(Attachment::Filename, value)?,
            Structural::Md5 => self.attachment_property(Attachment::Md5, value)?,
            Structural::Mtime => self.attachment_property(Attachment::Mtime, value)?,
            Structural::Path => self.attachment_property(Attachment::Path, value)?,
            Structural::LastRead => self.last_read(value)?,
            Structural::AnnotationType => self.annotation_property(Annotation::Type, fields)?,
            Structural::AnnotationAuthorName => {
                self.annotation_property(Annotation::AuthorName, fields)?
            }
            Structural::AnnotationText => self.annotation_property(Annotation::Text, fields)?,
            Structural::AnnotationComment => {
                self.annotation_property(Annotation::Comment, fields)?
            }
            Structural::AnnotationColor => self.annotation_property(Annotation::Color, fields)?,
            Structural::AnnotationPageLabel => {
                self.annotation_property(Annotation::PageLabel, fields)?
            }
            Structural::AnnotationSortIndex => {
                self.annotation_property(Annotation::SortIndex, fields)?
            }
            Structural::AnnotationPosition => {
                self.annotation_property(Annotation::Position, fields)?
            }
            Structural::AccessDate => AccessDate::parse(value)?,
            Structural::DateAdded | Structural::DateModified => {
                unexpected(value, || Place::Property(name.into()))?;
                if !value.as_str().is_some_and(|date| date_time(date).is_some()) {
                    return Err(Rejection::InvalidDate(name, value.clone()));
                }
            }
        }
        Ok(Checked::Valid)
    }

    fn parent_item(&self, value: &Value) -> Result<ParentItem, Rejection> {
        unexpected(value, || Place::Property("parentItem".into()))?;
        if self.detach || *value == Value::Bool(false) {
            return Ok(ParentItem::Detached);
        }
        let key = object_key(value).ok_or(Rejection::Item(
            "'parentItem' must be a valid item key or false",
        ))?;
        if self.keyed && Some(key) == self.key {
            return Err(Rejection::ChildOfItself(key.to_string()));
        }
        Ok(ParentItem::Key(key))
    }

    fn child_type(&self, value: &Value, fields: &Map<String, Value>) -> Result<(), Rejection> {
        let names_parent = !self.detach && fields.get("parentItem").is_some_and(truthy);
        let child_type = matches!(
            value.as_str().and_then(ItemType::from_name),
            Some(ItemType::Note | ItemType::Attachment | ItemType::Annotation)
        );
        if (self.child || names_parent) && !child_type {
            return Err(Rejection::Item(
                "Child item must be note, attachment, or annotation",
            ));
        }
        Ok(())
    }

    fn collections(&self, value: &Value) -> Result<Vec<ObjectKey>, Rejection> {
        let Value::Array(keys) = value else {
            return Err(Rejection::Item("'collections' property must be an array"));
        };
        if self.child && !keys.is_empty() {
            return Err(Rejection::Item(
                "Child items cannot be assigned to collections",
            ));
        }
        let keys = keys
            .iter()
            .map(|key| {
                unexpected(key, || Place::Element("collections"))?;
                object_key(key).ok_or_else(|| {
                    Rejection::Input(format!(
                        "'{}' is not a valid collection key",
                        php_string(key)
                    ))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        if keys.is_empty() {
            return Ok(keys);
        }
        let stored_type = self.stored.map(|item| &item["itemType"]);
        if self.item_type == ItemType::Annotation || stored_type == Some(&"annotation".into()) {
            return Err(Rejection::Item("Annotation must have a parent item"));
        }
        if self.embedded_image() {
            return Err(Rejection::Item(
                "Cannot change parent item of embedded-image attachment",
            ));
        }
        Ok(keys)
    }

    fn embedded_image(&self) -> bool {
        self.item_type == ItemType::Attachment && self.link_mode == Some(LinkMode::EmbeddedImage)
    }

    fn in_publications(&self, value: &Value) -> Result<(), Rejection> {
        if !truthy(value) {
            return Ok(());
        }
        if self.library == LibraryType::Group {
            return Err(Rejection::Item(
                "Group items cannot be added to My Publications",
            ));
        }
        if !self.child && matches!(self.item_type, ItemType::Note | ItemType::Attachment) {
            return Err(Rejection::Item(
                "Top-level notes and attachments cannot be added to My Publications",
            ));
        }
        if self.item_type == ItemType::Attachment && self.link_mode == Some(LinkMode::LinkedFile) {
            return Err(Rejection::Item(
                "Linked-file attachments cannot be added to My Publications",
            ));
        }
        Ok(())
    }

    fn set(
        &self,
        name: &str,
        value: &Value,
        fields: &Map<String, Value>,
        set_mode: &mut Option<LinkMode>,
    ) -> Result<(), Rejection> {
        let property = match Property::of(name) {
            Property::Structural(property) => property,
            Property::Field(field) => return self.set_field(Some(field), value),
            Property::Unknown => return Ok(()),
        };
        match property {
            Structural::Creators => Creators::store(value),
            Structural::Note => set_note(value),
            Structural::LinkMode => self.set_attachment(Attachment::LinkMode, value, set_mode),
            Structural::ContentType => {
                self.set_attachment(Attachment::ContentType, value, set_mode)
            }
            Structural::Charset => self.set_attachment(Attachment::Charset, value, set_mode),
            Structural::Filename => self.set_attachment(Attachment::Filename, value, set_mode),
            Structural::Md5 => self.set_attachment(Attachment::Md5, value, set_mode),
            Structural::Mtime => self.set_attachment(Attachment::Mtime, value, set_mode),
            Structural::Path => self.set_attachment(Attachment::Path, value, set_mode),
            Structural::LastRead => self.set_attachment(Attachment::LastRead, value, set_mode),
            Structural::AnnotationType => self.set_annotation(Annotation::Type, value, fields),
            Structural::AnnotationAuthorName => {
                self.set_annotation(Annotation::AuthorName, value, fields)
            }
            Structural::AnnotationText => self.set_annotation(Annotation::Text, value, fields),
            Structural::AnnotationComment => {
                self.set_annotation(Annotation::Comment, value, fields)
            }
            Structural::AnnotationColor => self.set_annotation(Annotation::Color, value, fields),
            Structural::AnnotationPageLabel => {
                self.set_annotation(Annotation::PageLabel, value, fields)
            }
            Structural::AnnotationSortIndex => {
                self.set_annotation(Annotation::SortIndex, value, fields)
            }
            Structural::AnnotationPosition => {
                self.set_annotation(Annotation::Position, value, fields)
            }
            Structural::AccessDate => self.set_field(Field::from_name(name), value),
            Structural::Key
            | Structural::Version
            | Structural::ParentItem
            | Structural::ItemType
            | Structural::Tags
            | Structural::Collections
            | Structural::Relations
            | Structural::Deleted
            | Structural::InPublications
            | Structural::DateAdded
            | Structural::DateModified => Ok(()),
        }
    }

    fn set_field(&self, field: Option<Field>, value: &Value) -> Result<(), Rejection> {
        let Some(field) = field else {
            return Ok(());
        };
        if field_value(value).is_some() && !self.item_type.fields().contains(&field) {
            return Err(Rejection::Input(format!(
                "'{}' is not a valid field for type '{}'",
                field.name(),
                self.item_type.name()
            )));
        }
        Ok(())
    }

    fn save(&self, fields: &Map<String, Value>) -> Result<(), Rejection> {
        for (name, value) in fields {
            let field = match Property::of(name) {
                Property::Field(field) => field,
                Property::Structural(Structural::AccessDate) => match Field::from_name(name) {
                    Some(field) => field,
                    None => continue,
                },
                Property::Structural(_) | Property::Unknown => continue,
            };
            unexpected(value, || Place::Property(name.clone()))?;
            let Some(text) = field_value(value) else {
                continue;
            };
            if text.len() > MAX_FIELD_BYTES {
                return Err(Rejection::FieldTooLong {
                    field,
                    excerpt: text.chars().take(EXCERPT_CHARS).collect(),
                    new: self.new,
                });
            }
        }
        Ok(())
    }

    fn set_source(&self, fields: &Map<String, Value>) -> Result<(), Rejection> {
        let detached = Value::Bool(false);
        let parent = fields
            .get("parentItem")
            .filter(|parent| !parent.is_null())
            .or(self.detach.then_some(&detached));
        let Some(parent) = parent else {
            return Ok(());
        };
        if matches!(
            self.item_type,
            ItemType::Note | ItemType::Attachment | ItemType::Annotation
        ) {
            return Ok(());
        }
        Err(Rejection::Failure(if *parent == detached {
            Failure::DetachedRegularItem
        } else {
            Failure::ChildOfRegularItem
        }))
    }

    fn save_source(&self, parent: Option<ParentItem>) -> Result<(), Rejection> {
        let (Some(ParentItem::Key(parent)), Some(key), Some(stored)) =
            (parent, self.key, self.stored)
        else {
            return Ok(());
        };
        if self.keyed || parent != key {
            return Ok(());
        }
        let looped = match stored["itemType"].as_str() {
            Some("note") => true,
            Some("attachment") => stored["linkMode"] != LinkMode::EmbeddedImage.name(),
            _ => false,
        };
        if looped {
            return Err(Rejection::Failure(Failure::ChildOfItself(key.to_string())));
        }
        Ok(())
    }

    fn normalize(&self, fields: &mut Map<String, Value>) -> Result<(), Rejection> {
        let mut dropped = Vec::new();
        for (name, value) in fields.iter_mut() {
            let field = match Property::of(name) {
                Property::Field(field) => field,
                Property::Structural(Structural::AccessDate) => match Field::from_name(name) {
                    Some(field) => field,
                    None => continue,
                },
                Property::Structural(Structural::ParentItem) if value.is_number() => {
                    *value = php_string(value).into();
                    continue;
                }
                Property::Structural(Structural::Tags) => {
                    *value = Value::Array(stored_tags(value));
                    continue;
                }
                Property::Structural(Structural::Creators) => {
                    *value = Value::Array(stored_creators(value));
                    continue;
                }
                Property::Structural(Structural::Relations) => {
                    if let Value::Object(relations) = value {
                        *relations = relations::stored(relations);
                    }
                    continue;
                }
                Property::Structural(_) | Property::Unknown => continue,
            };
            let text = match field_value(value) {
                Some(text) => text,
                None if self.item_type.fields().contains(&field) => String::new(),
                None => {
                    dropped.push(name.clone());
                    continue;
                }
            };
            *value = match field.name() {
                "accessDate" => self.stored_access_date(value, text),
                _ => text,
            }
            .into();
        }
        for name in dropped {
            fields.shift_remove(&name);
        }
        for field in ["dateAdded", "dateModified"] {
            if let Some(value) = fields.get_mut(field) {
                let Some(date) = value.as_str().and_then(date_time) else {
                    return Err(Rejection::InvalidDate(field, value.take()));
                };
                *value = date.into();
            }
        }
        if let Some(Value::String(text)) = fields.get_mut("annotationText") {
            if let Some((cut, _)) = text.char_indices().nth(MAX_ANNOTATION_TEXT_CHARS) {
                text.truncate(cut);
            }
        }
        if self.new
            && self.item_type == ItemType::Annotation
            && !fields.get("annotationColor").is_some_and(truthy)
        {
            fields.insert("annotationColor".into(), DEFAULT_ANNOTATION_COLOR.into());
        }
        Ok(())
    }

    fn saving(&self, fields: &Map<String, Value>) -> Saving {
        Saving {
            annotation: self.annotation_saving(fields),
            tags: self.tag_saving(fields),
        }
    }
}

fn field_value(value: &Value) -> Option<String> {
    let text = match value {
        Value::Null | Value::Bool(false) => return None,
        Value::String(text) => text.trim_matches(PHP_TRIM).to_owned(),
        other => php_string(other),
    };
    (!text.is_empty()).then_some(text)
}

fn object_key(value: &Value) -> Option<ObjectKey> {
    match value {
        Value::String(key) => ObjectKey::parse(key),
        Value::Number(number) if number.is_u64() => ObjectKey::parse(&number.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
