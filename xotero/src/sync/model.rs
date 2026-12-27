use std::sync::Arc;

use crate::domain::{CommandId, Digest, RecordId};

pub const DAY: i64 = 86_400_000;
pub const VALID: i64 = 90 * DAY;
pub const AHEAD: i64 = DAY;
pub const KEPT: i64 = VALID + AHEAD;

pub const CLEANUP_ROWS: i64 = 1_000;

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Millis(pub i64);

impl Millis {
    pub fn clock() -> Self {
        Self((time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64)
    }

    pub fn never_before(self, stored: Millis) -> Self {
        self.max(stored)
    }

    pub fn moment(self) -> time::OffsetDateTime {
        time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(self.0) * 1_000_000)
            .unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(type = "number", rename = "ChangeNumber"))]
pub struct Number(pub i64);

pub fn stamp(id: CommandId) -> Option<Millis> {
    let bytes = id.uuid().bytes();
    (bytes[6] >> 4 == 7 && bytes[8] >> 6 == 2).then(|| {
        Millis(
            bytes[..6]
                .iter()
                .fold(0, |time, byte| time << 8 | i64::from(*byte)),
        )
    })
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Kind {
    Item,
    Note,
    Attachment,
    Annotation,
    Collection,
}

impl Kind {
    pub const ALL: [Kind; 5] = [
        Kind::Item,
        Kind::Note,
        Kind::Attachment,
        Kind::Annotation,
        Kind::Collection,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Item => "item",
            Self::Note => "note",
            Self::Attachment => "attachment",
            Self::Annotation => "annotation",
            Self::Collection => "collection",
        }
    }

    pub fn parents(self) -> &'static [Kind] {
        match self {
            Self::Item => &[],
            Self::Note => &[Self::Item],
            Self::Attachment => &[Self::Item, Self::Note],
            Self::Annotation => &[Self::Attachment],
            Self::Collection => &[Self::Collection],
        }
    }

    pub fn moves_under(self) -> &'static [Kind] {
        match self {
            Self::Attachment => &[Self::Item],
            kind => kind.parents(),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Home {
    Record(Kind),
    Library,
}

impl Home {
    pub fn code(self) -> i16 {
        match self {
            Self::Record(Kind::Item) => 0,
            Self::Record(Kind::Note) => 1,
            Self::Record(Kind::Attachment) => 2,
            Self::Record(Kind::Annotation) => 3,
            Self::Record(Kind::Collection) => 4,
            Self::Library => 5,
        }
    }

    pub fn of(code: i16) -> Option<Self> {
        match code {
            5 => Some(Self::Library),
            code => usize::try_from(code)
                .ok()
                .and_then(|index| Kind::ALL.get(index))
                .map(|kind| Self::Record(*kind)),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Record(kind) => kind.name(),
            Self::Library => "library",
        }
    }
}

pub const PURGED: &str = "purged";
pub const PARENT: &str = "parent";
pub const TRASHED: &str = "trashed";
pub const TEXT: &str = "text";
pub const FILE: &str = "file";
pub const URL: &str = "url";

#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Field(String);

impl Field {
    pub fn listed(name: &str) -> Self {
        Self(name.to_owned())
    }

    pub fn tag(name: &str) -> Self {
        Self(format!("tag:{name}"))
    }

    pub fn color(tag: &str) -> Self {
        Self(format!("color:{tag}"))
    }

    pub fn collection(id: RecordId) -> Self {
        Self(format!("collection:{id}"))
    }

    pub fn link(id: RecordId) -> Self {
        Self(format!("link:{id}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stored(Arc<str>);

impl Stored {
    pub fn json(text: impl Into<Arc<str>>) -> Self {
        Self(text.into())
    }

    pub fn flag(value: bool) -> Self {
        Self::json(if value { "true" } else { "false" })
    }

    pub fn parent(parent: Option<RecordId>) -> Self {
        parent.map_or_else(|| Self::json("null"), |id| Self::json(format!("\"{id}\"")))
    }

    pub fn as_parent(&self) -> Option<RecordId> {
        RecordId::parse(self.0.strip_prefix('"')?.strip_suffix('"')?)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct Creator {
    pub role: String,
    #[serde(
        default,
        deserialize_with = "super::parse::given",
        skip_serializing_if = "Option::is_none"
    )]
    pub family: Option<String>,
    #[serde(
        default,
        deserialize_with = "super::parse::given",
        skip_serializing_if = "Option::is_none"
    )]
    pub given: Option<String>,
    #[serde(
        default,
        deserialize_with = "super::parse::given",
        skip_serializing_if = "Option::is_none"
    )]
    pub name: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum Value {
    Text(String),
    Creators(Vec<Creator>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Rule {
    Id,
    Reused,
    Record,
    Field,
    Value,
    Base,
    Limit,
    Kind,
    Parent,
    Cycle,
    Cells,
}

impl Rule {
    const ALL: [Rule; 11] = [
        Rule::Id,
        Rule::Reused,
        Rule::Record,
        Rule::Field,
        Rule::Value,
        Rule::Base,
        Rule::Limit,
        Rule::Kind,
        Rule::Parent,
        Rule::Cycle,
        Rule::Cells,
    ];

    pub fn code(self) -> i16 {
        Self::ALL.iter().position(|rule| *rule == self).unwrap_or(0) as i16
    }

    pub fn of(code: i16) -> Option<Self> {
        usize::try_from(code)
            .ok()
            .and_then(|index| Self::ALL.get(index))
            .copied()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Final {
    Applied { number: Number, version: CommandId },
    Conflict,
    Gone,
    Denied,
    Invalid(Rule),
    FileMissing,
}

impl Final {
    pub fn code(self) -> i16 {
        match self {
            Self::Applied { .. } => 0,
            Self::Conflict => 1,
            Self::Gone => 2,
            Self::Denied => 3,
            Self::Invalid(_) => 4,
            Self::FileMissing => 5,
        }
    }

    pub fn of(
        code: i16,
        number: Option<Number>,
        version: Option<CommandId>,
        rule: Option<Rule>,
    ) -> Option<Self> {
        match (code, number, version, rule) {
            (0, Some(number), Some(version), None) => Some(Self::Applied { number, version }),
            (1, None, None, None) => Some(Self::Conflict),
            (2, None, None, None) => Some(Self::Gone),
            (3, None, None, None) => Some(Self::Denied),
            (4, None, None, Some(rule)) => Some(Self::Invalid(rule)),
            (5, None, None, None) => Some(Self::FileMissing),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    Final(Final),
    Unread(Rule),
    Early,
    Expired,
}

pub enum Target {
    Library,
    Record {
        id: RecordId,
        kinds: &'static [Kind],
    },
}

pub enum Needs {
    Parent(RecordId),
    Collection(RecordId),
    Item(RecordId),
}

pub struct Creation {
    pub record: RecordId,
    pub kind: Kind,
    pub parent: Option<RecordId>,
    pub cells: Vec<(Field, Stored)>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileRef {
    pub digest: Digest,
    pub size: u64,
    pub content_type: String,
}

impl FileRef {
    pub fn is_image(&self) -> bool {
        self.content_type.starts_with("image/")
    }
}

pub struct Write {
    pub target: Target,
    pub field: Field,
    pub value: Stored,
    pub base: Option<CommandId>,
    pub needs: Option<Needs>,
    pub file: Option<FileRef>,
}

pub struct Change {
    pub field: Field,
    pub value: Stored,
    pub base: Option<CommandId>,
}

pub struct Rename {
    pub target: Target,
    pub changes: [Change; 2],
}

pub enum Body {
    Create(Creation),
    Write(Write),
    Rename(Rename),
    Purge { record: RecordId, digest: [u8; 32] },
}

pub struct Unfit {
    pub rule: Rule,
    pub bases: Vec<CommandId>,
    pub records: Vec<RecordId>,
}

pub struct Sent {
    pub id: String,
    pub fingerprint: [u8; 16],
    pub body: Result<Body, Unfit>,
}
