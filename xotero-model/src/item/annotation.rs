use serde_json::{Map, Value};

use super::{object_key, Facts};
use crate::item_type::ItemType;
use crate::php::{php_string, truthy};
use crate::property::Structural;
use crate::validation::{unexpected, Failure, Place, Rejection};

pub(super) const MAX_ANNOTATION_TEXT_CHARS: usize = 7_500;
const MAX_PAGE_LABEL_BYTES: usize = 50;
const MAX_POSITION_BYTES: usize = 65_535;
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
pub(super) const DEFAULT_ANNOTATION_COLOR: &str = "#ffd400";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Annotation {
    Type,
    AuthorName,
    Text,
    Comment,
    Color,
    PageLabel,
    SortIndex,
    Position,
}

impl Annotation {
    fn name(self) -> &'static str {
        Structural::from(self).name()
    }
}

impl From<Annotation> for Structural {
    fn from(property: Annotation) -> Self {
        match property {
            Annotation::Type => Self::AnnotationType,
            Annotation::AuthorName => Self::AnnotationAuthorName,
            Annotation::Text => Self::AnnotationText,
            Annotation::Comment => Self::AnnotationComment,
            Annotation::Color => Self::AnnotationColor,
            Annotation::PageLabel => Self::AnnotationPageLabel,
            Annotation::SortIndex => Self::AnnotationSortIndex,
            Annotation::Position => Self::AnnotationPosition,
        }
    }
}

impl Facts<'_> {
    pub(super) fn annotation_property(
        &self,
        property: Annotation,
        fields: &Map<String, Value>,
    ) -> Result<(), Rejection> {
        let name = property.name();
        if self.item_type != ItemType::Annotation {
            return Err(Rejection::Input(format!(
                "'{name}' is valid only for annotation items"
            )));
        }
        if property == Annotation::Text
            && self
                .stored
                .is_some_and(|item| item["itemType"] != "annotation")
        {
            return Err(Rejection::Failure(Failure::AnnotationTextOnRetype));
        }
        if property == Annotation::Text {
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

    pub(super) fn set_annotation(
        &self,
        property: Annotation,
        value: &Value,
        fields: &Map<String, Value>,
    ) -> Result<(), Rejection> {
        let name = property.name();
        match property {
            Annotation::Type => {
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
            Annotation::Color => {
                if truthy(value) {
                    unexpected(value, || Place::Property(name.into()))?;
                }
                if truthy(value) && !is_color(&php_string(value)) {
                    return Err(Rejection::Item(
                        "annotationColor must be a hex color (e.g., '#FF0000')",
                    ));
                }
            }
            Annotation::SortIndex => return self.set_sort_index(fields),
            Annotation::AuthorName
            | Annotation::Text
            | Annotation::Comment
            | Annotation::PageLabel
            | Annotation::Position => {
                let Some(text) = value.as_str() else {
                    return Err(Rejection::Input(format!("{name} must be a string")));
                };
                let parent = self.parent_key(fields);
                if property == Annotation::PageLabel && text.len() > MAX_PAGE_LABEL_BYTES {
                    return Err(Rejection::Input(format!(
                        "Annotation page label is too long for attachment {parent}"
                    )));
                }
                if property == Annotation::Position && text.len() > MAX_POSITION_BYTES {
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

    pub(super) fn annotation_saving(&self, fields: &Map<String, Value>) -> Option<Failure> {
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
