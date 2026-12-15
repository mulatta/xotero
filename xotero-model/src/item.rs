use serde_json::{Map, Value};

use crate::item_type::{CreatorType, Field, ItemType};
use crate::key::ObjectKey;
use crate::property::{LinkMode, Property, Structural};
use crate::validation::{item_date, Failure, Place, Rejection, Shape};

const MAX_FIELD_BYTES: usize = 65_535;
const MAX_NOTE_CHARS: usize = 500_000;
const MAX_NOTE_TITLE: usize = 79;
const MAX_TAG_CHARS: usize = 255;
const MAX_CREATOR_CHARS: usize = 255;
const MAX_CREATOR_BYTES: usize = 255;
const MAX_ANNOTATION_TEXT_CHARS: usize = 7_500;
const MAX_PAGE_LABEL_BYTES: usize = 50;
const MAX_POSITION_BYTES: usize = 65_535;
const EXCERPT_CHARS: usize = 50;
const PHP_TRIM: &[char] = &[' ', '\t', '\n', '\r', '\0', '\x0b'];
const PCRE_SPACE: &[char] = &[' ', '\t', '\n', '\x0b', '\x0c', '\r'];
const ANNOTATION_TYPES: &[&str] = &["highlight", "note", "image", "ink", "underline", "text"];
const ANNOTATION_PROPERTIES: &[&str] = &[
    "annotationType",
    "annotationAuthorName",
    "annotationText",
    "annotationComment",
    "annotationColor",
    "annotationPageLabel",
    "annotationSortIndex",
    "annotationPosition",
];
const DEFAULT_ANNOTATION_COLOR: &str = "#ffd400";
const ITEM_PREDICATES: &[&str] = &[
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
];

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

fn link_mode(
    fields: &mut Map<String, Value>,
    stored: Option<&Value>,
) -> Result<Option<LinkMode>, Rejection> {
    let stored_mode = stored
        .and_then(|item| item["linkMode"].as_str())
        .and_then(LinkMode::from_name);
    let Some(value) = fields.get_mut("linkMode") else {
        return Ok(stored_mode);
    };
    unexpected(value, || Place::Property("linkMode".into()))?;
    let Some(mode) = value.as_str().and_then(LinkMode::from_name_ignoring_case) else {
        return Err(Rejection::InvalidItemField("linkMode", value.take()));
    };
    if *value != mode.name() {
        *value = mode.name().into();
    }
    if let Some(stored) = stored {
        if stored["itemType"] != "attachment" {
            return Err(Rejection::Failure(Failure::LinkModeOutsideAttachment));
        }
        if stored_mode != Some(mode) {
            return Err(Rejection::Item("Cannot change attachment linkMode"));
        }
    }
    Ok(Some(mode))
}

fn unexpected(value: &Value, place: impl FnOnce() -> Place) -> Result<(), Rejection> {
    match Shape::of(value) {
        Some(shape) => Err(Rejection::Failure(Failure::Unexpected {
            shape,
            place: place(),
        })),
        None => Ok(()),
    }
}

fn stored_tags(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tag| {
            let name = php_string(&tag["tag"]).trim_matches(PHP_TRIM).to_owned();
            if name.is_empty() {
                return None;
            }
            let mut stored = Map::new();
            stored.insert("tag".into(), name.into());
            let kind = tag.get("type").map_or(0, php_int);
            if kind != 0 {
                stored.insert("type".into(), kind.into());
            }
            Some(Value::Object(stored))
        })
        .collect()
}

fn php_int(value: &Value) -> i64 {
    match value {
        Value::Number(number) => number
            .as_i64()
            .unwrap_or_else(|| number.as_f64().unwrap_or_default() as i64),
        Value::String(text) => {
            let text = text.trim_matches(PCRE_SPACE);
            text.parse::<i64>()
                .unwrap_or_else(|_| text.parse::<f64>().unwrap_or_default() as i64)
        }
        Value::Bool(true) => 1,
        _ => 0,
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
            Structural::Relations => Relations::parse(value)?,
            Structural::Creators => Creators::parse(value, self.item_type, self.new)?,
            Structural::Note => self.note(value)?,
            Structural::Deleted => Deleted::parse(value)?,
            Structural::InPublications => self.in_publications(value)?,
            Structural::ContentType
            | Structural::Charset
            | Structural::Filename
            | Structural::Md5
            | Structural::Mtime
            | Structural::Path => self.attachment_property(property, value)?,
            Structural::LastRead => self.last_read(value)?,
            Structural::AnnotationType
            | Structural::AnnotationAuthorName
            | Structural::AnnotationText
            | Structural::AnnotationComment
            | Structural::AnnotationColor
            | Structural::AnnotationPageLabel
            | Structural::AnnotationSortIndex
            | Structural::AnnotationPosition => self.annotation_property(property, fields)?,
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

    fn note(&self, value: &Value) -> Result<(), Rejection> {
        match self.item_type {
            ItemType::Note => Ok(()),
            ItemType::Attachment if self.embedded_image() && *value != "" => Err(Rejection::Item(
                "'note' property is not valid for embedded images",
            )),
            ItemType::Attachment => Ok(()),
            _ => Err(Rejection::Item(
                "'note' property is valid only for note and attachment items",
            )),
        }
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

    fn attachment_property(&self, property: Structural, value: &Value) -> Result<(), Rejection> {
        let name = property.name();
        if self.item_type != ItemType::Attachment {
            return Err(Rejection::Input(format!(
                "'{name}' is valid only for attachment items"
            )));
        }
        let stored_file = matches!(
            self.link_mode,
            Some(LinkMode::ImportedFile | LinkMode::ImportedUrl | LinkMode::EmbeddedImage)
        );
        match property {
            Structural::Filename | Structural::Md5 | Structural::Mtime if !stored_file => {
                return Err(Rejection::Input(format!(
                    "'{name}' is valid only for imported and embedded-image attachments"
                )));
            }
            Structural::Path if self.link_mode != Some(LinkMode::LinkedFile) => {
                return Err(Rejection::Input(format!(
                    "'{name}' is valid only for linked file attachment items"
                )));
            }
            Structural::Charset if self.embedded_image() && *value != "" => {
                return Err(Rejection::Item(
                    "'charset' is not valid for embedded images",
                ));
            }
            Structural::Md5 if truthy(value) && Shape::of(value).is_some() => {
                unexpected(value, || Place::Property(name.into()))?;
            }
            Structural::Md5 if truthy(value) && !is_md5(&php_string(value)) => {
                return Err(Rejection::Input(format!(
                    "'{}' is not a valid MD5 hash",
                    php_string(value)
                )));
            }
            _ => {}
        }
        Ok(())
    }

    fn last_read(&self, value: &Value) -> Result<(), Rejection> {
        if self.item_type != ItemType::Attachment {
            return Err(Rejection::Item(
                "'lastRead' is valid only for attachment items",
            ));
        }
        if self.library != LibraryType::User {
            return Err(Rejection::Item(
                "'lastRead' is valid only for user library items",
            ));
        }
        match value {
            Value::Null | Value::Bool(false) => Ok(()),
            Value::String(text) if text.is_empty() => Ok(()),
            Value::Number(number) if number.is_i64() || number.is_u64() => Ok(()),
            _ => Err(Rejection::Item(
                "'lastRead' must be a Unix timestamp integer",
            )),
        }
    }

    fn annotation_property(
        &self,
        property: Structural,
        fields: &Map<String, Value>,
    ) -> Result<(), Rejection> {
        let name = property.name();
        if self.item_type != ItemType::Annotation {
            return Err(Rejection::Input(format!(
                "'{name}' is valid only for annotation items"
            )));
        }
        if property == Structural::AnnotationText
            && self
                .stored
                .is_some_and(|item| item["itemType"] != "annotation")
        {
            return Err(Rejection::Failure(Failure::AnnotationTextOnRetype));
        }
        if property == Structural::AnnotationText {
            let kind = match self.stored {
                None => fields.get("annotationType"),
                Some(item) => item.get("annotationType"),
            };
            if !matches!(
                kind.and_then(Value::as_str),
                Some("highlight" | "underline")
            ) {
                return Err(Rejection::Item(
                    "'annotationText' can only be set for highlight and underline annotations",
                ));
            }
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
        match Property::of(name) {
            Property::Structural(Structural::Creators) => Creators::store(value),
            Property::Structural(Structural::Note) => match value.as_str() {
                Some(note) if note.chars().count() > MAX_NOTE_CHARS => {
                    Err(Rejection::NoteTooLong(note_excerpt(note)))
                }
                _ => Ok(()),
            },
            Property::Structural(
                property @ (Structural::LinkMode
                | Structural::ContentType
                | Structural::Charset
                | Structural::Filename
                | Structural::Md5
                | Structural::Mtime
                | Structural::Path
                | Structural::LastRead),
            ) => self.set_attachment(property, value, set_mode),
            Property::Structural(
                property @ (Structural::AnnotationType
                | Structural::AnnotationAuthorName
                | Structural::AnnotationText
                | Structural::AnnotationComment
                | Structural::AnnotationColor
                | Structural::AnnotationPageLabel
                | Structural::AnnotationPosition),
            ) => self.set_annotation(property, value, fields),
            Property::Structural(Structural::AnnotationSortIndex) => self.set_sort_index(fields),
            Property::Structural(Structural::AccessDate) => {
                self.set_field(Field::from_name(name), value)
            }
            Property::Field(field) => self.set_field(Some(field), value),
            Property::Structural(_) | Property::Unknown => Ok(()),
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

    fn set_sort_index(&self, fields: &Map<String, Value>) -> Result<(), Rejection> {
        let parent = match fields.get("parentItem").filter(|parent| !parent.is_null()) {
            _ if self.detach => false,
            Some(parent) => truthy(parent),
            None => self.stored.is_some_and(|item| truthy(&item["parentItem"])),
        };
        if parent {
            return Ok(());
        }
        Err(Rejection::Failure(Failure::SortIndexWithoutParent {
            new: self.new,
        }))
    }

    fn set_attachment(
        &self,
        property: Structural,
        value: &Value,
        set_mode: &mut Option<LinkMode>,
    ) -> Result<(), Rejection> {
        if property == Structural::LinkMode && self.item_type != ItemType::Attachment {
            return Err(Rejection::Failure(Failure::LinkModeOutsideAttachment));
        }
        let named = matches!(
            property,
            Structural::ContentType | Structural::Charset | Structural::Path
        ) && value.is_object();
        if named || property == Structural::Filename && truthy(value) {
            unexpected(value, || Place::Property(property.name().into()))?;
        }
        if matches!(property, Structural::Md5 | Structural::Mtime) && !truthy(value) {
            return Ok(());
        }
        if self.library == LibraryType::Group && *set_mode == Some(LinkMode::LinkedFile) {
            return Err(Rejection::Item(
                "Linked files can only be added to user libraries",
            ));
        }
        match property {
            Structural::LinkMode => *set_mode = self.link_mode,
            Structural::Filename if truthy(value) => {
                let filename = php_string(value);
                let drive = filename.as_bytes().get(..3).is_some_and(|prefix| {
                    prefix[0].is_ascii_alphabetic()
                        && prefix[1] == b':'
                        && b"\\/".contains(&prefix[2])
                });
                if filename.contains('/') || drive || filename.starts_with("\\\\") {
                    return Err(Rejection::Input(format!(
                        "Stored-file filename '{filename}' cannot contain a directory path"
                    )));
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn set_annotation(
        &self,
        property: Structural,
        value: &Value,
        fields: &Map<String, Value>,
    ) -> Result<(), Rejection> {
        let name = property.name();
        match property {
            Structural::AnnotationType => {
                if !value
                    .as_str()
                    .is_some_and(|kind| ANNOTATION_TYPES.contains(&kind))
                {
                    return Err(Rejection::Item(
                        "annotationType must be 'highlight', 'note', 'image', 'text', or 'ink'",
                    ));
                }
                let current = self.stored.and_then(|item| item.get("annotationType"));
                if current.is_some_and(|current| truthy(current) && current != value) {
                    let key = self.key.map(|key| key.to_string()).unwrap_or_default();
                    return Err(Rejection::Input(format!(
                        "Cannot change existing annotationType for item {key}"
                    )));
                }
            }
            Structural::AnnotationColor => {
                if truthy(value) {
                    unexpected(value, || Place::Property(name.into()))?;
                }
                if truthy(value) && !is_color(&php_string(value)) {
                    return Err(Rejection::Item(
                        "annotationColor must be a hex color (e.g., '#FF0000')",
                    ));
                }
            }
            _ => {
                let Some(text) = value.as_str() else {
                    return Err(Rejection::Input(format!("{name} must be a string")));
                };
                let parent = self.parent_key(fields);
                if property == Structural::AnnotationPageLabel && text.len() > MAX_PAGE_LABEL_BYTES
                {
                    return Err(Rejection::Input(format!(
                        "Annotation page label is too long for attachment {parent}"
                    )));
                }
                if property == Structural::AnnotationPosition && text.len() > MAX_POSITION_BYTES {
                    return Err(Rejection::Input(format!(
                        "Annotation position is too long for attachment {parent}"
                    )));
                }
            }
        }
        Ok(())
    }

    fn parent_key(&self, fields: &Map<String, Value>) -> String {
        fields
            .get("parentItem")
            .and_then(object_key)
            .map(|key| key.to_string())
            .or_else(|| {
                self.stored
                    .map(|item| &item["parentItem"])
                    .filter(|parent| truthy(parent))
                    .map(php_string)
            })
            .unwrap_or_default()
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
                        *relations = stored_relations(relations);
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

    fn stored_access_date(&self, sent: &Value, text: String) -> String {
        if *sent == Value::Bool(true) || text == "CURRENT_TIMESTAMP" {
            return self.now.to_owned();
        }
        if text.as_bytes().get(10) == Some(&b'T') {
            if let Some(date) = item_date(&text) {
                return date;
            }
        }
        sql_to_iso(&text)
    }

    fn saving(&self, fields: &Map<String, Value>) -> Saving {
        Saving {
            annotation: self.annotation_saving(fields),
            tags: self.tag_saving(fields),
        }
    }

    fn annotation_saving(&self, fields: &Map<String, Value>) -> Option<Failure> {
        if self.item_type != ItemType::Annotation {
            return None;
        }
        let retyped = self
            .stored
            .is_some_and(|item| item["itemType"] != "annotation");
        let annotation_data = fields
            .keys()
            .any(|name| ANNOTATION_PROPERTIES.contains(&name.as_str()));
        if !self.new && !annotation_data {
            return None;
        }
        let color = fields.get("annotationColor").filter(|color| truthy(color));
        if color.is_some_and(|color| !is_hex_color(&php_string(color))) {
            return Some(Failure::AnnotationColor);
        }
        if (self.new || retyped) && !fields.contains_key("annotationType") {
            return Some(Failure::MissingAnnotationType);
        }
        None
    }

    fn tag_saving(&self, fields: &Map<String, Value>) -> Option<TagRefusal> {
        let image = self.new && self.embedded_image();
        let tags = fields.get("tags").and_then(Value::as_array);
        if image && tags.is_some_and(|tags| !tags.is_empty()) {
            return Some(TagRefusal::Failure(Failure::EmbeddedImageTags));
        }
        let long = tags.into_iter().flatten().find_map(|tag| {
            tag["tag"]
                .as_str()
                .filter(|name| name.chars().count() > MAX_TAG_CHARS)
        });
        if let Some(name) = long {
            return Some(TagRefusal::TooLong(name.to_owned()));
        }
        let relations = fields.get("relations").and_then(Value::as_object);
        if image && relations.is_some_and(|relations| !relations.is_empty()) {
            return Some(TagRefusal::Failure(Failure::EmbeddedImageRelations));
        }
        let object = relations
            .into_iter()
            .flatten()
            .any(|(_, object)| match object {
                Value::Object(_) => true,
                Value::Array(objects) => objects.iter().any(Value::is_object),
                _ => false,
            });
        if object {
            return Some(TagRefusal::Failure(Failure::Unexpected {
                shape: Shape::Object,
                place: Place::Element("relations"),
            }));
        }
        None
    }
}

fn stored_relations(relations: &Map<String, Value>) -> Map<String, Value> {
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

fn sql_to_iso(text: &str) -> String {
    let bytes = text.as_bytes();
    let digits = |from: usize, to: usize| {
        bytes
            .get(from..to)
            .is_some_and(|part| part.iter().all(u8::is_ascii_digit))
    };
    let dated = digits(0, 4)
        && bytes.get(4) == Some(&b'-')
        && digits(5, 7)
        && bytes.get(7) == Some(&b'-')
        && digits(8, 10);
    if !dated {
        return String::new();
    }
    let mut date = text[..4].to_owned();
    if &text[5..7] != "00" {
        date.push_str(&text[4..7]);
        if &text[8..10] != "00" {
            date.push_str(&text[7..10]);
        }
    }
    let time = String::from_utf8_lossy(bytes.get(11..).unwrap_or_default());
    if !time.is_empty() && time != "0" {
        date.push('T');
        date.push_str(&time);
        date.push('Z');
    }
    date
}

fn stored_creators(value: &Value) -> Vec<Value> {
    let mut stored = Vec::new();
    for creator in value.as_array().into_iter().flatten() {
        let text = |name: &str| {
            let text = creator.get(name).map(php_string).unwrap_or_default();
            Value::from(unicode_trim(&text))
        };
        let kind = match creator.get("creatorType") {
            Some(Value::String(kind)) => CreatorType::from_name(kind)
                .map_or_else(|| kind.as_str().into(), |kind| kind.name().into()),
            kind => kind.cloned().unwrap_or_default(),
        };
        let mut entry = Map::new();
        entry.insert("creatorType".into(), kind);
        if isset(creator.get("name")) {
            entry.insert("name".into(), text("name"));
        } else {
            entry.insert("firstName".into(), text("firstName"));
            entry.insert("lastName".into(), text("lastName"));
        }
        if entry.values().skip(1).all(|name| name == "") {
            break;
        }
        stored.push(Value::Object(entry));
    }
    stored
}

struct Tags;

impl Tags {
    fn parse(value: &Value) -> Result<(), Rejection> {
        let Value::Array(tags) = value else {
            return Err(Rejection::Item("'tags' property must be an array"));
        };
        for tag in tags {
            let Value::Object(tag) = tag else {
                return Err(Rejection::Item("Tag must be an object"));
            };
            for (name, value) in tag {
                match name.as_str() {
                    "tag" if !scalar(value) => return Err(Rejection::Item("Invalid tag name")),
                    "tag" => {}
                    "type" if value.is_object() => {
                        unexpected(value, || Place::TagType)?;
                    }
                    "type" if !numeric(value) => {
                        return Err(Rejection::Input(format!(
                            "Invalid tag type '{}'",
                            php_string(value)
                        )));
                    }
                    "type" => {}
                    _ => {
                        return Err(Rejection::Input(format!("Invalid tag property '{name}'")));
                    }
                }
            }
            if tag.is_empty() {
                return Err(Rejection::Item("Tag object is empty"));
            }
        }
        Ok(())
    }
}

struct Relations;

impl Relations {
    fn parse(value: &Value) -> Result<(), Rejection> {
        let relations = match value {
            Value::Object(relations) => relations,
            Value::Array(values) if values.is_empty() => return Ok(()),
            _ => return Err(Rejection::Item("'relations' property must be an object")),
        };
        for (predicate, object) in relations {
            if !ITEM_PREDICATES.contains(&predicate.as_str()) {
                return Err(Rejection::Input(format!(
                    "Unsupported predicate '{predicate}'"
                )));
            }
            if predicate.starts_with("mendeleyDB:") {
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
                if !uri.as_str().is_some_and(is_item_uri) {
                    return Err(Rejection::Item(
                        "'relations' values currently must be Zotero item URIs",
                    ));
                }
            }
        }
        Ok(())
    }
}

struct Creators;

impl Creators {
    fn parse(value: &Value, item_type: ItemType, new: bool) -> Result<(), Rejection> {
        let Value::Array(creators) = value else {
            return Err(Rejection::Item("'creators' property must be an array"));
        };
        for creator in creators {
            let Some(creator) = creator
                .as_object()
                .filter(|creator| isset(creator.get("creatorType")))
            else {
                return Err(Rejection::Item("creator object must contain 'creatorType'"));
            };
            let set = |name: &str| isset(creator.get(name));
            let mut blank = true;
            for name in ["name", "firstName", "lastName"] {
                let Some(value) = creator.get(name).filter(|value| !value.is_null()) else {
                    continue;
                };
                unexpected(value, || Place::Creator(name))?;
                if !php_string(value).trim_matches(PHP_TRIM).is_empty() {
                    blank = false;
                    break;
                }
            }
            if blank {
                if creators.len() == 1 && new {
                    continue;
                }
                return Err(Rejection::Item(
                    "creator object must contain 'firstName'/'lastName' or 'name'",
                ));
            }
            for (name, value) in creator {
                match name.as_str() {
                    "creatorType" => Self::creator_type(value, item_type)?,
                    "firstName" if !set("lastName") => {
                        return Err(Rejection::Item(
                            "'lastName' creator field must be set if 'firstName' is set",
                        ));
                    }
                    "lastName" if !set("firstName") => {
                        return Err(Rejection::Item(
                            "'firstName' creator field must be set if 'lastName' is set",
                        ));
                    }
                    "firstName" | "lastName" if set("name") => {
                        return Err(Rejection::Input(format!(
                            "'{name}' and 'name' creator fields are mutually exclusive"
                        )));
                    }
                    "firstName" | "lastName" => {}
                    "name" if set("firstName") => {
                        return Err(Rejection::Item(
                            "'firstName' and 'name' creator fields are mutually exclusive",
                        ));
                    }
                    "name" if set("lastName") => {
                        return Err(Rejection::Item(
                            "'lastName' and 'name' creator fields are mutually exclusive",
                        ));
                    }
                    "name" => {}
                    _ => {
                        return Err(Rejection::Input(format!(
                            "Invalid creator property '{name}'"
                        )));
                    }
                }
            }
        }
        Ok(())
    }

    fn creator_type(value: &Value, item_type: ItemType) -> Result<(), Rejection> {
        unexpected(value, || Place::Creator("creatorType"))?;
        let Some(kind) = value.as_str().and_then(CreatorType::from_name) else {
            return Err(Rejection::Input(format!(
                "'{}' is not a valid creator type",
                php_string(value)
            )));
        };
        if kind.name() != "author" && !item_type.creator_types().contains(&kind) {
            return Err(Rejection::Input(format!(
                "'{}' is not a valid creator type for item type '{}'",
                kind.name(),
                item_type.name()
            )));
        }
        Ok(())
    }

    fn store(value: &Value) -> Result<(), Rejection> {
        for creator in value.as_array().into_iter().flatten() {
            for name in ["name", "firstName", "lastName"] {
                if creator.get(name).is_some_and(Value::is_object) {
                    unexpected(&creator[name], || Place::Creator(name))?;
                }
            }
            let text = |name: &str| {
                let text = creator.get(name).map(php_string).unwrap_or_default();
                unicode_trim(&text).to_owned()
            };
            let (first, last) = if isset(creator.get("name")) {
                (String::new(), text("name"))
            } else {
                (text("firstName"), text("lastName"))
            };
            if first.is_empty() && last.is_empty() {
                break;
            }
            if first.chars().count() > MAX_CREATOR_CHARS || last.chars().count() > MAX_CREATOR_CHARS
            {
                let name = if first.len() > MAX_CREATOR_BYTES {
                    first
                } else {
                    last
                };
                return Err(Rejection::CreatorTooLong(
                    name.chars().take(EXCERPT_CHARS).collect(),
                ));
            }
        }
        Ok(())
    }
}

struct Deleted;

impl Deleted {
    fn parse(value: &Value) -> Result<(), Rejection> {
        match value {
            Value::Bool(_) => Ok(()),
            Value::Number(number) if matches!(number.as_u64(), Some(0 | 1)) => Ok(()),
            _ => Err(Rejection::Failure(Failure::Deleted)),
        }
    }
}

struct AccessDate;

impl AccessDate {
    fn parse(value: &Value) -> Result<(), Rejection> {
        unexpected(value, || Place::Property("accessDate".into()))?;
        let valid = match value {
            Value::Bool(true) => true,
            Value::String(date) => {
                date.is_empty()
                    || date == "CURRENT_TIMESTAMP"
                    || is_sql_date(date)
                    || is_sql_date_time(date)
                    || date.as_bytes().get(10) == Some(&b'T') && item_date(date).is_some()
            }
            _ => false,
        };
        if valid {
            return Ok(());
        }
        Err(Rejection::Input(format!(
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
             'CURRENT_TIMESTAMP' ({})",
            php_string(value)
        )))
    }
}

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

fn isset(value: Option<&Value>) -> bool {
    value.is_some_and(|value| !value.is_null())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty() && text != "0",
        Value::Array(values) => !values.is_empty(),
        Value::Object(_) => true,
    }
}

fn scalar(value: &Value) -> bool {
    matches!(value, Value::Bool(_) | Value::Number(_) | Value::String(_))
}

fn numeric(value: &Value) -> bool {
    match value {
        Value::Number(_) => true,
        Value::String(text) => numeric_text(text),
        _ => false,
    }
}

fn numeric_text(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let text = text.trim_matches(PCRE_SPACE);
    let text = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match text.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, Some(exponent)),
        None => (text, None),
    };
    let mantissa = match mantissa.split_once('.') {
        Some(("", "")) => false,
        Some((whole, fraction)) => {
            (whole.is_empty() || digits(whole)) && (fraction.is_empty() || digits(fraction))
        }
        None => digits(mantissa),
    };
    mantissa
        && exponent
            .is_none_or(|exponent| digits(exponent.strip_prefix(['+', '-']).unwrap_or(exponent)))
}

fn php_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) if number.is_i64() => number.to_string(),
        Value::Number(number) => php_float(number.as_f64().unwrap_or_default()),
        Value::Bool(true) => "1".into(),
        Value::Bool(false) | Value::Null => String::new(),
        Value::Array(_) => "Array".into(),
        Value::Object(_) => "Object".into(),
    }
}

/// PHP casts a float to a string with `precision` 14 in `%G` form (`zend_gcvt`).
fn php_float(value: f64) -> String {
    const PRECISION: i32 = 14;
    if value == 0.0 {
        return if value.is_sign_negative() { "-0" } else { "0" }.into();
    }
    let scientific = format!("{:.*e}", PRECISION as usize - 1, value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let digits = digits.trim_end_matches('0');
    let point = exponent.parse::<i32>().unwrap_or_default() + 1;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if !(-3..=PRECISION).contains(&point) {
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() { "0" } else { rest };
        let exponent = point - 1;
        let exponent_sign = if exponent < 0 { '-' } else { '+' };
        format!("{first}.{rest}E{exponent_sign}{}", exponent.abs())
    } else if point <= 0 {
        format!("0.{}{digits}", "0".repeat(point.unsigned_abs() as usize))
    } else {
        let point = point as usize;
        match digits.get(point..) {
            Some(fraction) if !fraction.is_empty() => format!("{}.{fraction}", &digits[..point]),
            _ => format!("{digits:0<point$}"),
        }
    };
    format!("{sign}{body}")
}

/// `Zotero_Utilities::unicodeTrim` strips `[\pZ\pC]`; unassigned code points (`Cn`) are not known here.
fn unicode_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        c.is_control()
            || matches!(
                c,
                '\u{20}'
                    | '\u{a0}'
                    | '\u{ad}'
                    | '\u{600}'..='\u{605}'
                    | '\u{61c}'
                    | '\u{6dd}'
                    | '\u{70f}'
                    | '\u{890}'..='\u{891}'
                    | '\u{8e2}'
                    | '\u{1680}'
                    | '\u{180e}'
                    | '\u{2000}'..='\u{200f}'
                    | '\u{2028}'..='\u{202f}'
                    | '\u{205f}'..='\u{206f}'
                    | '\u{3000}'
                    | '\u{e000}'..='\u{f8ff}'
                    | '\u{feff}'
                    | '\u{fff9}'..='\u{fffb}'
                    | '\u{110bd}'
                    | '\u{110cd}'
                    | '\u{13430}'..='\u{1343f}'
                    | '\u{1bca0}'..='\u{1bca3}'
                    | '\u{1d173}'..='\u{1d17a}'
                    | '\u{e0001}'
                    | '\u{e0020}'..='\u{e007f}'
                    | '\u{f0000}'..='\u{ffffd}'
                    | '\u{100000}'..='\u{10fffd}'
            )
    })
}

/// A PCRE `$` without the `D` modifier also matches before one final newline.
fn pcre_subject(text: &str) -> &str {
    text.strip_suffix('\n').unwrap_or(text)
}

fn date_time(text: &str) -> Option<String> {
    item_date(text).or_else(|| {
        text.strip_suffix('\n')
            .filter(|date| is_sql_date_time(date))
            .and_then(item_date)
    })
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

fn is_md5(text: &str) -> bool {
    text.len() == 32
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_color(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|hex| {
        hex.len() == 6
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'z'))
    })
}

fn is_hex_color(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|hex| {
        hex.len() == 6
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn is_item_uri(uri: &str) -> bool {
    let Some(rest) = uri.strip_prefix("http://zotero") else {
        return false;
    };
    let mut chars = rest.chars();
    if chars.next().is_none() {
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
    let Some(key) = rest.strip_prefix("items/") else {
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

fn two_digits(bytes: &[u8], valid: impl Fn(u8, u8) -> bool) -> bool {
    matches!(bytes, [first, second] if first.is_ascii_digit() && second.is_ascii_digit() && valid(*first, *second))
}

fn is_sql_date(text: &str) -> bool {
    sql_date(pcre_subject(text))
}

fn sql_date(text: &str) -> bool {
    let text = text.strip_prefix('-').unwrap_or(text);
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && two_digits(&bytes[5..7], |first, second| {
            first == b'0' && second != b'0' || first == b'1' && second <= b'2'
        })
        && bytes[7] == b'-'
        && two_digits(&bytes[8..10], |first, second| {
            first == b'0' && second != b'0'
                || matches!(first, b'1' | b'2')
                || first == b'3' && second <= b'1'
        })
}

fn is_sql_date_time(text: &str) -> bool {
    let Some((date, time)) = pcre_subject(text).split_once(' ') else {
        return false;
    };
    let bytes = time.as_bytes();
    sql_date(date)
        && bytes.len() == 8
        && two_digits(&bytes[..2], |first, second| {
            first <= b'1' || first == b'2' && second <= b'3'
        })
        && bytes[2] == b':'
        && two_digits(&bytes[3..5], |first, _| first <= b'5')
        && bytes[5] == b':'
        && two_digits(&bytes[6..], |first, _| first <= b'5')
}

fn note_excerpt(note: &str) -> String {
    let note = note.trim_matches(PHP_TRIM);
    let head: String = note.chars().take(MAX_NOTE_TITLE * 5).collect();
    let text = decode_entities(&strip_tags(&head));
    let excerpt = trim_note(&collapse_space(cut_bytes(&text, MAX_NOTE_TITLE)));
    if !excerpt.is_empty() {
        return excerpt;
    }
    let head: String = note.chars().take(MAX_NOTE_TITLE).collect();
    trim_note(&decode_entities(&collapse_space(&head)))
}

fn trim_note(text: &str) -> String {
    text.trim_matches(|c| PHP_TRIM.contains(&c) || c == '\u{a0}')
        .to_owned()
}

fn cut_bytes(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn collapse_space(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if PCRE_SPACE.contains(&c) {
            space = true;
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    if space {
        out.push(' ');
    }
    out
}

fn strip_tags(html: &str) -> String {
    let html = html.replace("</p><p>", "</p>\n<p>");
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let decoded = rest.find(';').and_then(|end| {
            let entity = &rest[1..end];
            let c = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "nbsp" => Some('\u{a0}'),
                _ => entity
                    .strip_prefix("#x")
                    .or_else(|| entity.strip_prefix("#X"))
                    .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                    .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse().ok()))
                    .and_then(char::from_u32),
            }?;
            Some((c, end + 1))
        });
        match decoded {
            Some((c, length)) => {
                out.push(c);
                rest = &rest[length..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::validation::{Departure, RejectionClass};

    const SELF: &str = "ITEMKEY2";
    const NOW: &str = "2024-05-06T07:08:09Z";

    #[derive(Clone, Copy)]
    enum Mode {
        New,
        Patch,
        Put,
    }

    fn book() -> Value {
        json!({
            "itemType": "book", "title": "Stored",
            "creators": [{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}],
            "tags": [], "collections": [], "relations": {}
        })
    }

    fn child_note() -> Value {
        json!({"itemType": "note", "parentItem": "PARENT22", "note": "Stored"})
    }

    fn pdf() -> Value {
        json!({"itemType": "attachment", "linkMode": "imported_file", "contentType": "application/pdf"})
    }

    fn link() -> Value {
        json!({"itemType": "attachment", "linkMode": "linked_url", "url": "https://example.test/"})
    }

    fn image() -> Value {
        json!({
            "itemType": "attachment", "linkMode": "embedded_image",
            "parentItem": "PARENT22", "contentType": "image/png"
        })
    }

    fn annotation(kind: &str) -> Value {
        json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationType": kind})
    }

    fn attempt(
        library: LibraryType,
        mode: Mode,
        stored: Option<&Value>,
        body: &Value,
    ) -> Result<ItemChange, Rejection> {
        let stored = match mode {
            Mode::New => None,
            Mode::Patch | Mode::Put => stored,
        };
        let mut fields = body.as_object().expect("a body object").clone();
        let keyed = fields.shift_remove("key").is_some();
        let change = ItemChange::parse(
            fields,
            Context {
                library,
                key: ObjectKey::parse(SELF),
                keyed,
                stored,
                replace: matches!(mode, Mode::Put),
                now: NOW,
            },
        )?;
        let saving = change.saving.clone();
        match saving.annotation_refusal().or_else(|| saving.tag_refusal()) {
            Some(rejection) => Err(rejection),
            None => Ok(change),
        }
    }

    struct Refused {
        library: LibraryType,
        mode: Mode,
        stored: Option<Value>,
        body: Value,
        class: RejectionClass,
        message: String,
    }

    fn refused(mode: Mode, stored: Option<Value>, body: Value, message: &str) -> Refused {
        Refused {
            library: LibraryType::User,
            mode,
            stored,
            body,
            class: RejectionClass::InvalidInput,
            message: message.into(),
        }
    }

    fn new(body: Value, message: &str) -> Refused {
        refused(Mode::New, None, body, message)
    }

    fn in_group(case: Refused) -> Refused {
        Refused {
            library: LibraryType::Group,
            ..case
        }
    }

    fn too_long(case: Refused) -> Refused {
        Refused {
            class: RejectionClass::TooLong,
            ..case
        }
    }

    #[test]
    fn writes_the_dataserver_rejects_answer_its_class_and_text() {
        use Mode::{Patch, Put};
        let long_label = "x".repeat(51);
        let long_position = "x".repeat(65_536);
        let wide = "é".repeat(32_768);
        let excerpt = "é".repeat(50);
        let cases = [
            new(
                json!({"title": "Missing"}),
                "'itemType' property not provided",
            ),
            new(json!({"itemType": 7}), "'itemType' must be a string"),
            new(
                json!({"itemType": "website"}),
                "'website' is not a valid itemType",
            ),
            new(
                json!({"itemType": "attachment"}),
                "'linkMode' property not provided",
            ),
            new(
                json!({"itemType": "attachment", "linkMode": "web"}),
                "'web' is not a valid linkMode",
            ),
            new(
                json!({"itemType": "book", "futureField": {"nested": [3]}}),
                "Invalid property 'futureField'",
            ),
            new(
                json!({"itemType": "book", "itemKey": "ABCD2345"}),
                "Invalid property 'itemKey'",
            ),
            new(
                json!({"itemType": "book", "parentCollection": false}),
                "Invalid property 'parentCollection'",
            ),
            new(
                json!({"itemType": "book", "notes": []}),
                "'notes' property is no longer supported",
            ),
            new(
                json!({"itemType": "book", "title": ["Split"]}),
                "Unexpected array for property 'title'",
            ),
            new(
                json!({"itemType": "book", "caseName": "Roe"}),
                "'caseName' is not a valid field for type 'book'",
            ),
            new(
                json!({"itemType": "book", "reporter": 3}),
                "'reporter' is not a valid field for type 'book'",
            ),
            new(
                json!({"itemType": "note", "accessDate": "2020-01-02"}),
                "'accessDate' is not a valid field for type 'note'",
            ),
            refused(
                Put,
                Some(book()),
                json!({"itemType": "book", "relations": {}, "collections": []}),
                "'tags' property not provided",
            ),
            refused(
                Put,
                Some(book()),
                json!({"itemType": "book", "tags": [], "collections": []}),
                "'relations' property not provided",
            ),
            refused(
                Put,
                Some(book()),
                json!({"itemType": "book", "tags": [], "relations": {}}),
                "'collections' property not provided",
            ),
            refused(
                Put,
                Some(book()),
                json!({"itemType": "book", "tags": null, "relations": {}, "collections": []}),
                "'tags' property not provided",
            ),
            refused(
                Put,
                Some(child_note()),
                json!({"itemType": "note", "parentItem": "PARENT22", "tags": []}),
                "'relations' property not provided",
            ),
            refused(
                Put,
                Some(child_note()),
                json!({"itemType": "note", "tags": [], "relations": {}}),
                "'collections' property not provided",
            ),
            new(
                json!({"itemType": "note", "parentItem": "parent22"}),
                "'parentItem' must be a valid item key or false",
            ),
            new(
                json!({"itemType": "note", "parentItem": null}),
                "'parentItem' must be a valid item key or false",
            ),
            new(
                json!({"itemType": "note", "parentItem": 12345678}),
                "'parentItem' must be a valid item key or false",
            ),
            new(
                json!({"key": SELF, "itemType": "note", "parentItem": SELF}),
                "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity \
                 from the Advanced → Files and Folders pane of the Zotero preferences.",
            ),
            new(
                json!({"itemType": "book", "parentItem": "PARENT22"}),
                "Child item must be note, attachment, or annotation",
            ),
            refused(
                Patch,
                Some(child_note()),
                json!({"itemType": "report"}),
                "Cannot change item type from 'note' to 'report'",
            ),
            new(
                json!({"itemType": "book", "tags": "reading"}),
                "'tags' property must be an array",
            ),
            new(
                json!({"itemType": "book", "tags": ["reading"]}),
                "Tag must be an object",
            ),
            new(
                json!({"itemType": "book", "tags": [{"tag": ["reading"]}]}),
                "Invalid tag name",
            ),
            new(
                json!({"itemType": "book", "tags": [{"tag": null}]}),
                "Invalid tag name",
            ),
            new(
                json!({"itemType": "book", "tags": [{"tag": "reading", "type": "manual"}]}),
                "Invalid tag type 'manual'",
            ),
            new(
                json!({"itemType": "book", "tags": [{"tag": "reading", "colour": "red"}]}),
                "Invalid tag property 'colour'",
            ),
            new(
                json!({"itemType": "book", "tags": [{}]}),
                "Tag object is empty",
            ),
            new(
                json!({"itemType": "book", "collections": "CLCT2222"}),
                "'collections' property must be an array",
            ),
            new(
                json!({"itemType": "book", "collections": ["coll2222"]}),
                "'coll2222' is not a valid collection key",
            ),
            new(
                json!({"itemType": "note", "parentItem": "PARENT22", "collections": ["CLCT2222"]}),
                "Child items cannot be assigned to collections",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"collections": ["CLCT2222"]}),
                "Annotation must have a parent item",
            ),
            new(
                json!({"itemType": "book", "relations": "owl:sameAs"}),
                "'relations' property must be an object",
            ),
            new(
                json!({"itemType": "book", "relations": ["owl:sameAs"]}),
                "'relations' property must be an object",
            ),
            new(
                json!({"itemType": "book", "relations": {"dc:isPartOf": "http://zotero.org/users/1/items/ABCD2345"}}),
                "Unsupported predicate 'dc:isPartOf'",
            ),
            new(
                json!({"itemType": "book", "relations": {"dc:relation": "https://example.test/related"}}),
                "'relations' values currently must be Zotero item URIs",
            ),
            new(
                json!({"itemType": "book", "relations": {"owl:sameAs": ["http://zotero.org/groups/2/items/ABCD2345", "urn:isbn:1"]}}),
                "'relations' values currently must be Zotero item URIs",
            ),
            new(
                json!({"itemType": "book", "creators": {"creatorType": "author"}}),
                "'creators' property must be an array",
            ),
            new(
                json!({"itemType": "book", "creators": [{"name": "Anonymous"}]}),
                "creator object must contain 'creatorType'",
            ),
            new(
                json!({"itemType": "book", "creators": [
                    {"creatorType": "author", "firstName": " ", "lastName": ""},
                    {"creatorType": "editor", "name": "Board"}
                ]}),
                "creator object must contain 'firstName'/'lastName' or 'name'",
            ),
            refused(
                Patch,
                Some(book()),
                json!({"creators": [{"creatorType": "author", "name": ""}]}),
                "creator object must contain 'firstName'/'lastName' or 'name'",
            ),
            new(
                json!({"itemType": "book", "creators": [{"creatorType": "boss", "name": "Board"}]}),
                "'boss' is not a valid creator type",
            ),
            new(
                json!({"itemType": "book", "creators": [{"creatorType": "director", "name": "Board"}]}),
                "'director' is not a valid creator type for item type 'book'",
            ),
            new(
                json!({"itemType": "book", "creators": [{"creatorType": "author", "lastName": "Gone"}]}),
                "'firstName' creator field must be set if 'lastName' is set",
            ),
            new(
                json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": "Ada"}]}),
                "'lastName' creator field must be set if 'firstName' is set",
            ),
            new(
                json!({"itemType": "book", "creators": [
                    {"creatorType": "author", "firstName": "Ada", "lastName": "L", "name": "AL"}
                ]}),
                "'firstName' and 'name' creator fields are mutually exclusive",
            ),
            new(
                json!({"itemType": "book", "creators": [
                    {"creatorType": "author", "name": "AL", "lastName": "L"}
                ]}),
                "'lastName' and 'name' creator fields are mutually exclusive",
            ),
            new(
                json!({"itemType": "book", "creators": [
                    {"creatorType": "author", "name": "AL", "fieldMode": 1}
                ]}),
                "Invalid creator property 'fieldMode'",
            ),
            new(
                json!({"itemType": "book", "note": "Margin"}),
                "'note' property is valid only for note and attachment items",
            ),
            refused(
                Patch,
                Some(image()),
                json!({"note": "Caption"}),
                "'note' property is not valid for embedded images",
            ),
            in_group(new(
                json!({"itemType": "book", "inPublications": true}),
                "Group items cannot be added to My Publications",
            )),
            new(
                json!({"itemType": "note", "inPublications": 1}),
                "Top-level notes and attachments cannot be added to My Publications",
            ),
            new(
                json!({
                    "itemType": "attachment", "linkMode": "linked_file",
                    "parentItem": "PARENT22", "inPublications": true
                }),
                "Linked-file attachments cannot be added to My Publications",
            ),
            refused(
                Patch,
                Some(pdf()),
                json!({"linkMode": "linked_url"}),
                "Cannot change attachment linkMode",
            ),
            refused(
                Patch,
                Some(link()),
                json!({"itemType": "book"}),
                "Cannot change item type from 'attachment' to 'book'",
            ),
            refused(
                Patch,
                Some(book()),
                json!({"itemType": "note"}),
                "Cannot change item type from 'book' to 'note'",
            ),
            new(
                json!({"itemType": "book", "contentType": "text/plain"}),
                "'contentType' is valid only for attachment items",
            ),
            new(
                json!({"itemType": "attachment", "linkMode": "linked_url", "filename": "a.pdf"}),
                "'filename' is valid only for imported and embedded-image attachments",
            ),
            refused(
                Patch,
                Some(pdf()),
                json!({"path": "/tmp/a.pdf"}),
                "'path' is valid only for linked file attachment items",
            ),
            refused(
                Patch,
                Some(image()),
                json!({"charset": "utf-8"}),
                "'charset' is not valid for embedded images",
            ),
            refused(
                Patch,
                Some(pdf()),
                json!({"md5": "D41D8CD98F00B204E9800998ECF8427E"}),
                "'D41D8CD98F00B204E9800998ECF8427E' is not a valid MD5 hash",
            ),
            new(
                json!({"itemType": "book", "lastRead": 7}),
                "'lastRead' is valid only for attachment items",
            ),
            in_group(refused(
                Patch,
                Some(pdf()),
                json!({"lastRead": 7}),
                "'lastRead' is valid only for user library items",
            )),
            refused(
                Patch,
                Some(pdf()),
                json!({"lastRead": "7"}),
                "'lastRead' must be a Unix timestamp integer",
            ),
            refused(
                Patch,
                Some(pdf()),
                json!({"lastRead": 7.5}),
                "'lastRead' must be a Unix timestamp integer",
            ),
            new(
                json!({"itemType": "book", "annotationComment": "Aside"}),
                "'annotationComment' is valid only for annotation items",
            ),
            refused(
                Patch,
                Some(annotation("ink")),
                json!({"annotationText": "Quoted"}),
                "'annotationText' can only be set for highlight and underline annotations",
            ),
            new(
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22",
                    "annotationType": "image", "annotationText": "Quoted"
                }),
                "'annotationText' can only be set for highlight and underline annotations",
            ),
            new(
                json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationType": "circle"}),
                "annotationType must be 'highlight', 'note', 'image', 'text', or 'ink'",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"annotationType": "ink"}),
                "Cannot change existing annotationType for item ITEMKEY2",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"annotationColor": "#FFD400"}),
                "annotationColor must be a hex color (e.g., '#FF0000')",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"annotationComment": 5}),
                "annotationComment must be a string",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"annotationPageLabel": long_label}),
                "Annotation page label is too long for attachment PARENT22",
            ),
            refused(
                Patch,
                Some(annotation("highlight")),
                json!({"annotationPosition": long_position}),
                "Annotation position is too long for attachment PARENT22",
            ),
            new(
                json!({"itemType": "book", "accessDate": "yesterday"}),
                "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
                 or 'CURRENT_TIMESTAMP' (yesterday)",
            ),
            new(
                json!({"itemType": "book", "dateAdded": "2020-02-30 00:00:00"}),
                "'dateAdded' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format \
                 (2020-02-30 00:00:00)",
            ),
            too_long(new(
                json!({"itemType": "book", "title": wide.clone()}),
                &format!("Title field value '{excerpt}…' too long"),
            )),
            too_long(refused(
                Patch,
                Some(book()),
                json!({"title": wide}),
                &format!("Title field value '{excerpt}...' too long"),
            )),
            too_long(new(
                json!({"itemType": "note", "note": format!("<p>Long</p>{}", "a".repeat(500_000))}),
                &format!("Note 'Long{}...' too long", "a".repeat(75)),
            )),
            too_long(new(
                json!({"itemType": "book", "tags": [{"tag": "t".repeat(256)}]}),
                &format!("Tag '{}…' too long", "t".repeat(50)),
            )),
            too_long(new(
                json!({"itemType": "book", "creators": [{"creatorType": "author", "name": "n".repeat(256)}]}),
                &format!(
                    "The creator name ‘{}……’ is too long to sync. Shorten the name and sync \
                     again.\n\nIf you receive this message repeatedly for items saved from a \
                     particular site, you can report this issue in the Zotero Forums.",
                    "n".repeat(50)
                ),
            )),
            too_long(new(
                json!({"itemType": "book", "tags": [{"tag": format!("{}\u{20}", "t".repeat(256))}]}),
                &format!("Tag '{}…' too long", "t".repeat(50)),
            )),
            in_group(new(
                json!({
                    "itemType": "attachment", "linkMode": "linked_file",
                    "parentItem": "PARENT22", "path": "attachments:a.txt"
                }),
                "Linked files can only be added to user libraries",
            )),
            in_group(new(
                json!({"itemType": "attachment", "linkMode": "linked_file", "contentType": "text/plain"}),
                "Linked files can only be added to user libraries",
            )),
            new(
                json!({"itemType": "book", "tags": [{"tag": "t".repeat(256)}], "caseName": "x"}),
                "'caseName' is not a valid field for type 'book'",
            ),
            new(
                json!({"itemType": "book", "accessDate": "2020-01-02\n\n"}),
                "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
                 or 'CURRENT_TIMESTAMP' (2020-01-02\n\n)",
            ),
            new(
                json!({"itemType": "book", "accessDate": "2020-01-02\n 03:04:05"}),
                "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
                 or 'CURRENT_TIMESTAMP' (2020-01-02\n 03:04:05)",
            ),
            new(
                json!({"itemType": "book", "dateAdded": "2020-01-02T03:04:05Z\n"}),
                "'dateAdded' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format \
                 (2020-01-02T03:04:05Z\n)",
            ),
            too_long(new(
                json!({"itemType": "note", "note": "x".repeat(500_001), "title": "x"}),
                &format!("Note '{}...' too long", "x".repeat(79)),
            )),
        ];
        let directory_paths = [
            "dir/a.pdf",
            "D:/Foo/Bar/test.pdf",
            "C:\\Users\\matth\\test.pdf",
            "\\\\server\\share\\test.pdf",
            "\\\\?\\C:\\Users\\x\\test.pdf",
        ]
        .map(|filename| {
            new(
                json!({"itemType": "attachment", "linkMode": "imported_file", "filename": filename}),
                &format!("Stored-file filename '{filename}' cannot contain a directory path"),
            )
        });
        let mut wrong = Vec::new();
        for case in cases.into_iter().chain(directory_paths) {
            let outcome = attempt(case.library, case.mode, case.stored.as_ref(), &case.body);
            let summary = match outcome {
                Ok(_) => "accepted".to_string(),
                Err(rejection) => {
                    let class = rejection.class();
                    let departure = rejection.departure();
                    let message = rejection.message();
                    if class == case.class
                        && departure != Some(Departure::DataserverFailure)
                        && message == case.message
                    {
                        continue;
                    }
                    format!("{class:?} {departure:?} {message:?}")
                }
            };
            let body: String = case.body.to_string().chars().take(160).collect();
            wrong.push(format!(
                "{body}\n  expected {:?} {:?}\n  got {summary}",
                case.class, case.message
            ));
        }
        assert!(
            wrong.is_empty(),
            "{} cases:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }

    #[test]
    fn writes_the_dataserver_fails_on_answer_400_under_the_departure() {
        use Mode::{New, Patch, Put};
        let pdf_child = json!({
            "itemType": "attachment", "linkMode": "imported_file",
            "parentItem": "PARENT22", "contentType": "application/pdf"
        });
        let cases = [
            (
                New,
                None,
                json!({"itemType": "book", "deleted": "yes"}),
                "'deleted' must be a boolean",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "deleted": 2}),
                "'deleted' must be a boolean",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "title": {"text": "Nested"}}),
                "Unexpected object for property 'title'",
            ),
            (
                Patch,
                Some(book()),
                json!({"date": {}}),
                "Unexpected object for property 'date'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "accessDate": {}}),
                "Unexpected object for property 'accessDate'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "accessDate": ["2020-01-02"]}),
                "Unexpected array for property 'accessDate'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "dateAdded": {}}),
                "Unexpected object for property 'dateAdded'",
            ),
            (
                New,
                None,
                json!({"itemType": "note", "parentItem": {}}),
                "Unexpected object for property 'parentItem'",
            ),
            (
                Patch,
                Some(child_note()),
                json!({"parentItem": ["PARENT22"]}),
                "Unexpected array for property 'parentItem'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "collections": [{}]}),
                "Unexpected object in property 'collections'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "relations": {"dc:relation": [["http://zotero.org/users/1/items/ABCD2345"]]}}),
                "Unexpected array in property 'relations'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "creators": [{"creatorType": "author", "name": {}}]}),
                "Unexpected object for creator property 'name'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": [], "lastName": "L"}]}),
                "Unexpected array for creator property 'firstName'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": "F", "lastName": {}}]}),
                "Unexpected object for creator property 'lastName'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "creators": [{"creatorType": {}, "name": "N"}]}),
                "Unexpected object for creator property 'creatorType'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "tags": [{"tag": "t", "type": {}}]}),
                "Unexpected object for tag property 'type'",
            ),
            (
                New,
                None,
                json!({"itemType": "attachment", "linkMode": {}}),
                "Unexpected object for property 'linkMode'",
            ),
            (
                New,
                None,
                json!({"itemType": "attachment", "linkMode": "imported_file", "contentType": {}}),
                "Unexpected object for property 'contentType'",
            ),
            (
                Patch,
                Some(pdf()),
                json!({"md5": {}}),
                "Unexpected object for property 'md5'",
            ),
            (
                Patch,
                Some(pdf()),
                json!({"filename": ["a.pdf"]}),
                "Unexpected array for property 'filename'",
            ),
            (
                Patch,
                Some(annotation("highlight")),
                json!({"annotationColor": {}}),
                "Unexpected object for property 'annotationColor'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "linkMode": "linked_url"}),
                "'linkMode' is valid only for attachment items",
            ),
            (
                Patch,
                Some(book()),
                json!({"linkMode": "linked_url"}),
                "'linkMode' is valid only for attachment items",
            ),
            (
                Patch,
                Some(book()),
                json!({"itemType": "attachment", "linkMode": "linked_url"}),
                "'linkMode' is valid only for attachment items",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22",
                    "annotationType": "highlight", "annotationColor": "#gg0000"
                }),
                "annotationColor must be a hex color (e.g., '#FF0000')",
            ),
            (
                Patch,
                Some(annotation("highlight")),
                json!({"annotationColor": "#zzzzzz"}),
                "annotationColor must be a hex color (e.g., '#FF0000')",
            ),
            (
                New,
                None,
                json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationComment": "Aside"}),
                "'annotationType' property not provided",
            ),
            (
                Patch,
                Some(book()),
                json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationComment": "Aside"}),
                "'annotationType' property not provided",
            ),
            (
                Patch,
                Some(book()),
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22",
                    "annotationType": "highlight", "annotationText": "Quoted"
                }),
                "'annotationText' cannot be set while changing an item into an annotation",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "annotation", "annotationType": "highlight",
                    "annotationSortIndex": "00000|000000|00000"
                }),
                "Annotation item must have a parent item",
            ),
            (
                Patch,
                Some(annotation("highlight")),
                json!({"parentItem": false, "annotationSortIndex": "00000|000000|00000"}),
                "Annotation must have a parent item",
            ),
            (
                Patch,
                Some(book()),
                json!({"parentItem": "PARENT22"}),
                "Child item must be note, attachment, or annotation",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "parentItem": false}),
                "'parentItem' is valid only for note, attachment, and annotation items",
            ),
            (
                Put,
                Some(book()),
                json!({
                    "itemType": "book", "parentItem": false,
                    "tags": [], "relations": {}, "collections": []
                }),
                "'parentItem' is valid only for note, attachment, and annotation items",
            ),
            (
                Patch,
                Some(child_note()),
                json!({"parentItem": SELF}),
                "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity from \
                 the Advanced → Files and Folders pane of the Zotero preferences.",
            ),
            (
                Put,
                Some(pdf_child.clone()),
                json!({"itemType": "attachment", "linkMode": "imported_file", "parentItem": SELF}),
                "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity from \
                 the Advanced → Files and Folders pane of the Zotero preferences.",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "tags": [{"tag": "t".repeat(256)}]
                }),
                "Embedded image attachments cannot have tags",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "tags": [{"tag": " "}],
                    "relations": {"dc:relation": "http://zotero.org/users/1/items/ABCD2345"}
                }),
                "Embedded image attachments cannot have relations",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "relations": {"dc:relation": {}}
                }),
                "Embedded image attachments cannot have relations",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "relations": {"dc:relation": null}
                }),
                "Embedded image attachments cannot have relations",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "relations": {"dc:relation": false}
                }),
                "Embedded image attachments cannot have relations",
            ),
            (
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                    "contentType": "image/png", "relations": {"dc:relation": 0}
                }),
                "Embedded image attachments cannot have relations",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "relations": {"dc:relation": {"a": "http://zotero.org/users/1/items/ABCD2345"}}}),
                "Unexpected object in property 'relations'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "relations": {"dc:relation": {}}}),
                "Unexpected object in property 'relations'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "relations": {"mendeleyDB:documentUUID": {"a": "x"}}}),
                "Unexpected object in property 'relations'",
            ),
            (
                New,
                None,
                json!({"itemType": "book", "relations": {"mendeleyDB:documentUUID": ["x", {}]}}),
                "Unexpected object in property 'relations'",
            ),
            (
                Patch,
                Some(book()),
                json!({"relations": {"dc:relation": {}}}),
                "Unexpected object in property 'relations'",
            ),
        ];
        let mut wrong = Vec::new();
        for (mode, stored, body, message) in cases {
            let summary = match attempt(LibraryType::User, mode, stored.as_ref(), &body) {
                Ok(_) => "accepted".to_string(),
                Err(rejection) => {
                    let class = rejection.class();
                    let departure = rejection.departure();
                    let text = rejection.message();
                    if class == RejectionClass::InvalidInput
                        && departure == Some(Departure::DataserverFailure)
                        && text == message
                    {
                        continue;
                    }
                    format!("{class:?} {departure:?} {text:?}")
                }
            };
            wrong.push(format!("{body}\n  expected {message:?}\n  got {summary}"));
        }
        assert!(
            wrong.is_empty(),
            "{} cases:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }

    #[test]
    fn a_parent_equal_to_the_unsent_key_is_left_to_the_store() {
        for (mode, stored, body) in [
            (
                Mode::New,
                None,
                json!({"itemType": "note", "parentItem": SELF}),
            ),
            (
                Mode::Patch,
                Some(annotation("highlight")),
                json!({"parentItem": SELF}),
            ),
            (Mode::Patch, Some(image()), json!({"parentItem": SELF})),
        ] {
            let change = attempt(LibraryType::User, mode, stored.as_ref(), &body)
                .unwrap_or_else(|rejection| panic!("{body}: {}", rejection.message()));
            assert_eq!(
                change.parent(),
                Some(ParentItem::Key(ObjectKey::parse(SELF).unwrap())),
                "{body}"
            );
        }
    }

    #[test]
    fn writes_the_dataserver_accepts_keep_the_submitted_fields() {
        use LibraryType::{Group, User};
        use Mode::{New, Patch, Put};
        let cases = [
            (
                User,
                New,
                None,
                json!({
                    "itemType": "book", "title": "Kept",
                    "creators": [
                        {"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"},
                        {"creatorType": "editor", "name": "Board"}
                    ],
                    "tags": [{"tag": "reading"}, {"tag": "7", "type": 1}],
                    "collections": ["CLCT2222"],
                    "relations": {
                        "dc:relation": "http://zotero.org/users/1/items/ABCD2345",
                        "owl:sameAs": [
                            "http://zotero.org/groups/2/publications/items/ABCD2346",
                            "http://zotero.org/groups/2/publications/items/ABCD2347"
                        ],
                        "mendeleyDB:documentUUID": "not a uri"
                    },
                    "deleted": 1, "inPublications": true,
                    "accessDate": "2020-01-02T03:04:05Z", "extra": ""
                }),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "film", "creators": [{"creatorType": "author", "name": "Crew"}]
                }),
            ),
            (
                User,
                New,
                None,
                json!({"itemType": "book", "relations": [], "deleted": false}),
            ),
            (
                User,
                New,
                None,
                json!({"itemType": "book", "accessDate": "2020-01-02"}),
            ),
            (
                User,
                New,
                None,
                json!({"itemType": "book", "accessDate": ""}),
            ),
            (
                Group,
                New,
                None,
                json!({"itemType": "book", "inPublications": false}),
            ),
            (
                User,
                New,
                None,
                json!({"itemType": "note", "parentItem": false, "note": "Loose"}),
            ),
            (
                Group,
                New,
                None,
                json!({"itemType": "attachment", "linkMode": "linked_file"}),
            ),
            (
                Group,
                New,
                None,
                json!({"itemType": "attachment", "contentType": "text/plain", "linkMode": "linked_file"}),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "linked_file",
                    "contentType": "text/plain", "path": "attachments:a.txt"
                }),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "imported_file",
                    "filename": "Sutton - 2.4 \\AA resolution.pdf"
                }),
            ),
            (
                User,
                New,
                None,
                json!({"itemType": "attachment", "linkMode": "imported_file", "filename": "foo\\bar.pdf"}),
            ),
            (
                User,
                Put,
                Some(json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"})),
                json!({"itemType": "note", "parentItem": "23456789", "tags": [], "relations": {}}),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "highlight",
                    "annotationText": "Quoted", "annotationComment": "", "annotationColor": "#ffd400",
                    "annotationPageLabel": "1", "annotationSortIndex": "00000|000000|00000",
                    "annotationPosition": "{\"pageIndex\":0}", "annotationAuthorName": ""
                }),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "imported_file", "parentItem": "PARENT22",
                    "contentType": "application/pdf", "charset": "", "filename": "a.pdf",
                    "md5": "d41d8cd98f00b204e9800998ecf8427e", "mtime": 1, "inPublications": true
                }),
            ),
            (
                User,
                New,
                None,
                json!({
                    "itemType": "attachment", "linkMode": "linked_file", "path": "/tmp/a.pdf"
                }),
            ),
            (
                User,
                Patch,
                Some(pdf()),
                json!({"lastRead": 7, "md5": "", "mtime": null}),
            ),
            (User, Patch, Some(pdf()), json!({"lastRead": ""})),
            (
                User,
                Patch,
                Some(image()),
                json!({"note": "", "charset": ""}),
            ),
            (
                User,
                Patch,
                Some(child_note()),
                json!({"parentItem": null, "collections": ["CLCT2222"]}),
            ),
            (
                User,
                Patch,
                Some(child_note()),
                json!({"collections": ["CLCT2222"]}),
            ),
            (User, Patch, Some(book()), json!({"itemType": "report"})),
            (
                User,
                Patch,
                Some(annotation("underline")),
                json!({"annotationText": "Quoted"}),
            ),
            (
                User,
                Put,
                Some(book()),
                json!({
                    "itemType": "book", "tags": [], "relations": {}, "collections": []
                }),
            ),
            (
                User,
                Put,
                Some(child_note()),
                json!({
                    "itemType": "note", "parentItem": "PARENT22", "tags": [], "relations": {}
                }),
            ),
            (
                User,
                Put,
                Some(pdf()),
                json!({"itemType": "attachment", "linkMode": "imported_file"}),
            ),
        ];
        for (library, mode, stored, body) in cases {
            match attempt(library, mode, stored.as_ref(), &body) {
                Ok(change) => assert_eq!(&Value::Object(change.into_fields()), &body),
                Err(rejection) => panic!("{body}: {}", rejection.message()),
            }
        }
    }

    #[test]
    fn accepted_writes_store_what_the_dataserver_stores() {
        let mut wrong = Vec::new();
        for (stored, body, expected) in [
            (
                None,
                json!({
                    "itemType": "book", "volume": 5, "numberOfVolumes": 0, "edition": true,
                    "series": false, "seriesNumber": 5.0, "numPages": 0.1, "place": 1e15,
                    "publisher": 2.5e-5, "ISBN": -12, "extra": 12345678901234567890u64
                }),
                json!({
                    "itemType": "book", "volume": "5", "numberOfVolumes": "0", "edition": "1",
                    "series": "", "seriesNumber": "5", "numPages": "0.1", "place": "1.0E+15",
                    "publisher": "2.5E-5", "ISBN": "-12", "extra": "1.2345678901235E+19"
                }),
            ),
            (
                Some(book()),
                json!({"title": false, "date": 2020}),
                json!({"title": "", "date": "2020"}),
            ),
            (
                None,
                json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"}),
                json!({"itemType": "note", "parentItem": "23456789", "note": "Numbered"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2020-01-02\n"}),
                json!({"itemType": "book", "accessDate": "2020-01-02"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2020-01-02 03:04:05\n"}),
                json!({"itemType": "book", "accessDate": "2020-01-02T03:04:05Z"}),
            ),
            (
                None,
                json!({
                    "itemType": "book", "title": " \tTrimmed\n", "caseName": "", "court": "  ",
                    "series": null, "edition": "\u{0}", "volume": "0", "place": false,
                    "reporter": null, "extra": "\x0b"
                }),
                json!({
                    "itemType": "book", "title": "Trimmed", "series": "", "edition": "",
                    "volume": "0", "place": "", "extra": ""
                }),
            ),
            (
                Some(book()),
                json!({"title": null, "publisher": "  Press  ", "court": ""}),
                json!({"title": "", "publisher": "Press"}),
            ),
            (
                None,
                json!({"itemType": "note", "title": "", "accessDate": "", "note": "Kept"}),
                json!({"itemType": "note", "note": "Kept"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "CURRENT_TIMESTAMP"}),
                json!({"itemType": "book", "accessDate": NOW}),
            ),
            (
                None,
                json!({"itemType": "webpage", "accessDate": true}),
                json!({"itemType": "webpage", "accessDate": NOW}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2014-02-01T03:23:45+02:00"}),
                json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45-0530"}),
                json!({"itemType": "book", "accessDate": "2014-02-01T06:53:45Z"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2020-02-31 03:04:05"}),
                json!({"itemType": "book", "accessDate": "2020-02-31T03:04:05Z"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "-2020-01-02"}),
                json!({"itemType": "book", "accessDate": ""}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
                json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
            ),
            (
                None,
                json!({"itemType": "book", "accessDate": ""}),
                json!({"itemType": "book", "accessDate": ""}),
            ),
            (
                None,
                json!({
                    "itemType": "book",
                    "tags": [
                        {"tag": 7, "type": "1"}, {"tag": true, "type": 0}, {"tag": 2.5},
                        {"tag": " padded\t", "type": "1.9"}, {"tag": "  "}, {"tag": false},
                        {"type": 1}, {"tag": format!("{}{}", "t".repeat(250), " ".repeat(10))}
                    ]
                }),
                json!({
                    "itemType": "book",
                    "tags": [
                        {"tag": "7", "type": 1}, {"tag": "1"}, {"tag": "2.5"},
                        {"tag": "padded", "type": 1}, {"tag": "t".repeat(250)}
                    ]
                }),
            ),
            (
                None,
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink"
                }),
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                    "annotationColor": "#ffd400"
                }),
            ),
            (
                None,
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                    "annotationColor": ""
                }),
                json!({
                    "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                    "annotationColor": "#ffd400"
                }),
            ),
            (
                None,
                json!({"itemType": "book", "dateAdded": "2020-01-02 03:04:05\n"}),
                json!({"itemType": "book", "dateAdded": "2020-01-02T03:04:05Z"}),
            ),
            (
                None,
                json!({
                    "itemType": "book",
                    "creators": [{"creatorType": "author", "firstName": "", "lastName": ""}]
                }),
                json!({"itemType": "book", "creators": []}),
            ),
            (
                None,
                json!({
                    "itemType": "book",
                    "relations": {
                        "dc:relation": 5, "owl:sameAs": true, "dc:replaces": null,
                        "mendeleyDB:documentUUID": [false, 2.5, "x", "x"]
                    }
                }),
                json!({
                    "itemType": "book",
                    "relations": {
                        "dc:relation": "5", "owl:sameAs": "1", "dc:replaces": "",
                        "mendeleyDB:documentUUID": ["", "2.5", "x"]
                    }
                }),
            ),
            (
                None,
                json!({
                    "itemType": "book",
                    "relations": {
                        "owl:sameAs": ["http://zotero.org/groups/2/publications/items/ABCD2346"]
                    }
                }),
                json!({
                    "itemType": "book",
                    "relations": {
                        "owl:sameAs": "http://zotero.org/groups/2/publications/items/ABCD2346"
                    }
                }),
            ),
            (
                Some(book()),
                json!({"relations": {
                    "dc:relation": [
                        "http://zotero.org/users/1/items/ABCD2345",
                        "http://zotero.org/users/1/items/ABCD2345"
                    ],
                    "owl:sameAs": [],
                    "dc:replaces": [
                        "http://zotero.org/users/1/items/ABCD2345",
                        "http://zotero.org/users/1/items/EFGH2345"
                    ]
                }}),
                json!({"relations": {
                    "dc:relation": "http://zotero.org/users/1/items/ABCD2345",
                    "dc:replaces": [
                        "http://zotero.org/users/1/items/ABCD2345",
                        "http://zotero.org/users/1/items/EFGH2345"
                    ]
                }}),
            ),
            (
                None,
                json!({
                    "itemType": "book",
                    "tags": [{"tag": "t".repeat(255)}],
                    "creators": [
                        {"creatorType": "author", "name": format!("{}\u{20}\u{200b}", "n".repeat(255))},
                        {"creatorType": "editor", "firstName": "\u{a0}Ada", "lastName": format!("{}\t", "l".repeat(255))}
                    ]
                }),
                json!({
                    "itemType": "book",
                    "tags": [{"tag": "t".repeat(255)}],
                    "creators": [
                        {"creatorType": "author", "name": "n".repeat(255)},
                        {"creatorType": "editor", "firstName": "Ada", "lastName": "l".repeat(255)}
                    ]
                }),
            ),
            (
                Some(book()),
                json!({"creators": [
                    {"lastName": " Lovelace\u{a0}", "firstName": "\tAda ", "creatorType": "editor"},
                    {"creatorType": "author", "name": "  Org\u{3000}"},
                    {"creatorType": "author", "name": "\u{a0}"},
                    {"creatorType": "author", "name": "Dropped"}
                ]}),
                json!({"creators": [
                    {"creatorType": "editor", "firstName": "Ada", "lastName": "Lovelace"},
                    {"creatorType": "author", "name": "Org"}
                ]}),
            ),
        ] {
            let mode = if stored.is_some() {
                Mode::Patch
            } else {
                Mode::New
            };
            match attempt(LibraryType::User, mode, stored.as_ref(), &body) {
                Ok(change) if Value::Object(change.fields().clone()) == expected => {}
                Ok(change) => wrong.push(format!(
                    "{body}\n  expected {expected}\n  got {}",
                    Value::Object(change.into_fields())
                )),
                Err(rejection) => wrong.push(format!("{body}: {}", rejection.message())),
            }
        }
        assert!(
            wrong.is_empty(),
            "{} cases:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }

    #[test]
    fn stored_creators_take_the_dataserver_key_order() {
        let change = attempt(
            LibraryType::User,
            Mode::New,
            None,
            &json!({"itemType": "book", "creators": [
                {"lastName": "Lovelace", "firstName": "Ada", "creatorType": "author"},
                {"name": "Org", "creatorType": "editor"}
            ]}),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&change.fields()["creators"]).unwrap(),
            r#"[{"creatorType":"author","firstName":"Ada","lastName":"Lovelace"},{"creatorType":"editor","name":"Org"}]"#
        );
    }

    #[test]
    fn a_numeric_stored_parent_makes_a_child() {
        let stored = json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"});
        let change = attempt(
            LibraryType::User,
            Mode::Patch,
            Some(&stored),
            &json!({"collections": ["CLCT2222"]}),
        )
        .unwrap();
        assert_eq!(change.parent(), Some(ParentItem::Detached));
    }

    #[test]
    fn departures_are_the_dataserver_failure_and_the_note_or_attachment_type_change() {
        for (mode, stored, body, departure) in [
            (
                Mode::New,
                None,
                json!({"itemType": "book", "deleted": "yes"}),
                Departure::DataserverFailure,
            ),
            (
                Mode::New,
                None,
                json!({"itemType": "book", "deleted": 2}),
                Departure::DataserverFailure,
            ),
            (
                Mode::Patch,
                Some(book()),
                json!({"itemType": "note"}),
                Departure::NoteOrAttachmentTypeChange,
            ),
            (
                Mode::Patch,
                Some(child_note()),
                json!({"itemType": "book", "parentItem": false}),
                Departure::NoteOrAttachmentTypeChange,
            ),
            (
                Mode::Patch,
                Some(link()),
                json!({"itemType": "note"}),
                Departure::NoteOrAttachmentTypeChange,
            ),
            (
                Mode::Patch,
                Some(book()),
                json!({"itemType": "attachment"}),
                Departure::NoteOrAttachmentTypeChange,
            ),
            (
                Mode::Patch,
                Some(child_note()),
                json!({"itemType": "attachment", "linkMode": "imported_file"}),
                Departure::DataserverFailure,
            ),
        ] {
            let rejection = attempt(LibraryType::User, mode, stored.as_ref(), &body)
                .expect_err("a departure refuses the write");
            assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
            assert_eq!(rejection.departure(), Some(departure), "{body}");
        }
    }

    #[test]
    fn changes_expose_typed_parent_collections_and_retype() {
        let change = attempt(
            LibraryType::User,
            Mode::New,
            None,
            &json!({"itemType": "note", "parentItem": "PARENT22"}),
        )
        .unwrap();
        assert_eq!(
            change.parent(),
            Some(ParentItem::Key(ObjectKey::parse("PARENT22").unwrap()))
        );
        let change = attempt(
            LibraryType::User,
            Mode::Patch,
            Some(&child_note()),
            &json!({"collections": ["CLCT2222", "CLCT2223"]}),
        )
        .unwrap();
        assert_eq!(change.parent(), Some(ParentItem::Detached));
        assert_eq!(
            change.collections(),
            Some(&["CLCT2222", "CLCT2223"].map(|k| ObjectKey::parse(k).unwrap())[..])
        );
        let change = attempt(
            LibraryType::User,
            Mode::Patch,
            Some(&book()),
            &json!({"itemType": "thesis"}),
        )
        .unwrap();
        assert_eq!(change.item_type(), ItemType::Thesis);
        assert_eq!(change.retyped_from(), Some(ItemType::Book));
        let same = attempt(
            LibraryType::User,
            Mode::Patch,
            Some(&book()),
            &json!({"itemType": "book", "title": "Again"}),
        )
        .unwrap();
        assert_eq!(same.retyped_from(), None);
    }

    #[test]
    fn annotation_text_over_its_limit_is_cut() {
        let text = "é".repeat(7_501);
        let change = attempt(
            LibraryType::User,
            Mode::Patch,
            Some(&annotation("highlight")),
            &json!({"annotationText": text, "annotationComment": "Kept"}),
        )
        .unwrap();
        let fields = change.into_fields();
        assert_eq!(fields["annotationText"], "é".repeat(7_500));
        assert_eq!(fields["annotationComment"], "Kept");
    }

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
