use serde_json::Value;

use super::Facts;
use crate::item_type::ItemType;
use crate::php::note_excerpt;
use crate::validation::Rejection;

const MAX_NOTE_CHARS: usize = 500_000;

impl Facts<'_> {
    pub(super) fn note(&self, value: &Value) -> Result<(), Rejection> {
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
}

pub(super) fn set_note(value: &Value) -> Result<(), Rejection> {
    match value.as_str() {
        Some(note) if note.chars().count() > MAX_NOTE_CHARS => {
            Err(Rejection::NoteTooLong(note_excerpt(note)))
        }
        _ => Ok(()),
    }
}
