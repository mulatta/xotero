use crate::domain::{CommandId, Digest, RecordId};

pub const DAY: i64 = 86_400_000;
pub const VALID: i64 = 90 * DAY;
pub const AHEAD: i64 = DAY;
pub const KEPT: i64 = VALID + AHEAD;

pub const MAX_COMMANDS: usize = 100;
pub const MAX_BODY: usize = 16 * 1024 * 1024;
pub const MAX_VALUE: usize = 64 * 1024;
pub const MAX_CREATORS: usize = 5_000;
pub const MAX_CREATORS_BYTES: usize = 512 * 1024;
pub const MAX_NOTE: usize = 2 * 1024 * 1024;
pub const MAX_COMMAND_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_COMMAND_CELLS: usize = 200;
pub const MAX_NAMES_AND_CELLS: usize = 20_000;
pub const MAX_NAME: usize = 1024;
pub const PAGE_ENTRIES: usize = 1_000;
pub const PAGE_BYTES: usize = 4 * 1024 * 1024;
pub const LARGE_TEXT: usize = 64 * 1024;
pub const CLEANUP_ROWS: i64 = 1_000;
pub const MAX_FILE: u64 = u32::MAX as u64;
pub const MAX_CONTENT_TYPE: usize = 255;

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

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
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

    pub fn parent(self) -> Option<Kind> {
        match self {
            Self::Item => None,
            Self::Note | Self::Attachment => Some(Self::Item),
            Self::Annotation => Some(Self::Attachment),
            Self::Collection => Some(Self::Collection),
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
pub struct Stored(String);

impl Stored {
    pub fn json(text: String) -> Self {
        Self(text)
    }

    pub fn flag(value: bool) -> Self {
        Self(if value { "true" } else { "false" }.to_owned())
    }

    pub fn parent(parent: Option<RecordId>) -> Self {
        Self(parent.map_or_else(|| "null".to_owned(), |id| format!("\"{id}\"")))
    }

    pub fn as_parent(&self) -> Option<RecordId> {
        RecordId::parse(self.0.strip_prefix('"')?.strip_suffix('"')?)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct Creator {
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub given: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

pub enum Value {
    Text(String),
    Creators(Vec<Creator>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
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
}

impl Rule {
    const ALL: [Rule; 10] = [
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

    pub fn name(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::Reused => "reused",
            Self::Record => "record",
            Self::Field => "field",
            Self::Value => "value",
            Self::Base => "base",
            Self::Limit => "limit",
            Self::Kind => "kind",
            Self::Parent => "parent",
            Self::Cycle => "cycle",
        }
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

    pub fn name(self) -> &'static str {
        match self {
            Self::Applied { .. } => "applied",
            Self::Conflict => "conflict",
            Self::Gone => "gone",
            Self::Denied => "denied",
            Self::Invalid(_) => "invalid",
            Self::FileMissing => "file_missing",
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

pub struct Write {
    pub target: Target,
    pub field: Field,
    pub value: Stored,
    pub base: Option<CommandId>,
    pub needs: Option<Needs>,
    pub file: Option<FileRef>,
}

pub enum Body {
    Create(Creation),
    Write(Write),
    Purge { record: RecordId, digest: [u8; 32] },
}

pub struct Sent {
    pub id: String,
    pub fingerprint: [u8; 16],
    pub body: Result<Body, Rule>,
}
