use serde_json::{Map, Value};

use super::{Facts, LibraryType};
use crate::item_type::ItemType;
use crate::php::{php_string, truthy};
use crate::property::{LinkMode, Structural};
use crate::validation::{unexpected, Failure, Place, Rejection, Shape};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Attachment {
    LinkMode,
    ContentType,
    Charset,
    Filename,
    Md5,
    Mtime,
    Path,
    LastRead,
}

impl Attachment {
    fn name(self) -> &'static str {
        Structural::from(self).name()
    }
}

impl From<Attachment> for Structural {
    fn from(property: Attachment) -> Self {
        match property {
            Attachment::LinkMode => Self::LinkMode,
            Attachment::ContentType => Self::ContentType,
            Attachment::Charset => Self::Charset,
            Attachment::Filename => Self::Filename,
            Attachment::Md5 => Self::Md5,
            Attachment::Mtime => Self::Mtime,
            Attachment::Path => Self::Path,
            Attachment::LastRead => Self::LastRead,
        }
    }
}

pub(super) fn link_mode(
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

impl Facts<'_> {
    pub(super) fn attachment_property(
        &self,
        property: Attachment,
        value: &Value,
    ) -> Result<(), Rejection> {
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
            Attachment::Filename | Attachment::Md5 | Attachment::Mtime if !stored_file => {
                return Err(Rejection::Input(format!(
                    "'{name}' is valid only for imported and embedded-image attachments"
                )));
            }
            Attachment::Path if self.link_mode != Some(LinkMode::LinkedFile) => {
                return Err(Rejection::Input(format!(
                    "'{name}' is valid only for linked file attachment items"
                )));
            }
            Attachment::Charset if self.embedded_image() && *value != "" => {
                return Err(Rejection::Item(
                    "'charset' is not valid for embedded images",
                ));
            }
            Attachment::Md5 if truthy(value) && Shape::of(value).is_some() => {
                unexpected(value, || Place::Property(name.into()))?;
            }
            Attachment::Md5 if truthy(value) && !is_md5(&php_string(value)) => {
                return Err(Rejection::Input(format!(
                    "'{}' is not a valid MD5 hash",
                    php_string(value)
                )));
            }
            Attachment::LinkMode
            | Attachment::ContentType
            | Attachment::Charset
            | Attachment::Filename
            | Attachment::Md5
            | Attachment::Mtime
            | Attachment::Path
            | Attachment::LastRead => {}
        }
        Ok(())
    }

    pub(super) fn last_read(&self, value: &Value) -> Result<(), Rejection> {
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

    pub(super) fn set_attachment(
        &self,
        property: Attachment,
        value: &Value,
        set_mode: &mut Option<LinkMode>,
    ) -> Result<(), Rejection> {
        if property == Attachment::LinkMode && self.item_type != ItemType::Attachment {
            return Err(Rejection::Failure(Failure::LinkModeOutsideAttachment));
        }
        let named = matches!(
            property,
            Attachment::ContentType | Attachment::Charset | Attachment::Path
        ) && value.is_object();
        if named || property == Attachment::Filename && truthy(value) {
            unexpected(value, || Place::Property(property.name().into()))?;
        }
        if matches!(property, Attachment::Md5 | Attachment::Mtime) && !truthy(value) {
            return Ok(());
        }
        if self.library == LibraryType::Group && *set_mode == Some(LinkMode::LinkedFile) {
            return Err(Rejection::Item(
                "Linked files can only be added to user libraries",
            ));
        }
        match property {
            Attachment::LinkMode => *set_mode = self.link_mode,
            Attachment::Filename if truthy(value) => {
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
            Attachment::ContentType
            | Attachment::Charset
            | Attachment::Filename
            | Attachment::Md5
            | Attachment::Mtime
            | Attachment::Path
            | Attachment::LastRead => {}
        }
        Ok(())
    }
}

fn is_md5(text: &str) -> bool {
    text.len() == 32
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
