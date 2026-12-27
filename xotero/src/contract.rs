use std::fmt::Write as _;

use serde_json::{json, Map, Value as Json};
use ts_rs::{Config, TS};

use crate::domain::{
    CommandId, CreateKey, Epoch, GroupAction, GroupChanges, GroupId, KeyLibrary, RecordId, Role,
    UserId,
};
use crate::error::Problem;
use crate::handlers::{account, auth, files, groups, keys, libraries, sync, translation};
use crate::http::routes::{Caller, Id, Method, CLIENT_HEADER, OLDEST_CLIENT, ROUTES};
use crate::sync::feed::{self, Page, Row};
use crate::sync::model::{self, Creator, Field, Home, Kind, Millis, Rule};
use crate::sync::parse::tests::{batch_keys, known_keys, one};
use crate::sync::parse::COMMANDS;
use crate::sync::schema::{self, Form, CREATOR_ROLES, ITEM_TYPES};
use crate::translation::client::Format;
use crate::translation::zotero::{self, Refusal};
use crate::{limits, s3, store};

const RECORD: &str = "0193a1b2-0000-7000-8000-000000000001";
const OTHER: &str = "0193a1b2-0000-7000-8000-000000000002";
const COMMAND: &str = "0193a1b2-0000-7000-8000-0000000000c1";
const EPOCH: &str = "00000000-0000-4000-8000-0000000000e1";
const ACCOUNT: &str = "00000000-0000-4000-8000-0000000000a1";

const BRANDS: [(&str, &str); 16] = [
    ("AccessToken", "string"),
    ("ApiKey", "string"),
    ("ApiKeyId", "string"),
    ("ChangeNumber", "number"),
    ("CommandId", "string"),
    ("Epoch", "string"),
    ("GroupId", "string"),
    ("LibraryId", "string"),
    ("PurgeDigest", "string"),
    ("RecordId", "string"),
    ("RefreshToken", "string"),
    ("SessionId", "string"),
    ("Sha256", "string"),
    ("Timestamp", "string"),
    ("UploadId", "string"),
    ("UserId", "string"),
];

const CREATOR_FORMS: [&[(&str, bool)]; 2] =
    [&[("name", true)], &[("family", true), ("given", false)]];

#[derive(Clone, Copy)]
enum Key {
    Record,
    Other,
    Place,
    Field(Kind),
    Value,
    Values(Kind),
    Text,
    Name,
    NewName,
    ContentType,
    Flag,
    Color,
    Paint,
    Sha256,
    Size,
    Base,
    Digest,
}

impl Key {
    fn type_name(self) -> String {
        match self {
            Self::Record | Self::Other => "RecordId".into(),
            Self::Place => "RecordId | null".into(),
            Self::Field(_) | Self::Value => unreachable!("a setting names both"),
            Self::Values(kind) => format!("Values<\"{}\">", kind.name()),
            Self::Text | Self::Name | Self::NewName | Self::ContentType => "string".into(),
            Self::Flag => "boolean".into(),
            Self::Color => "`#${string}` | null".into(),
            Self::Paint => "`#${string}`".into(),
            Self::Sha256 => "Sha256".into(),
            Self::Size => "number".into(),
            Self::Base => "CommandId | null".into(),
            Self::Digest => "PurgeDigest".into(),
        }
    }

    fn examples(self) -> Vec<Json> {
        match self {
            Self::Record => vec![json!(RECORD)],
            Self::Other => vec![json!(OTHER)],
            Self::Place => vec![json!(OTHER), Json::Null],
            Self::Field(_) | Self::Value => unreachable!("a setting names both"),
            Self::Values(kind) => {
                let all: Map<String, Json> = schema::fields(kind)
                    .map(|(name, form)| (name.to_owned(), values(form).remove(0)))
                    .collect();
                vec![json!(all), json!({})]
            }
            Self::Text => values(Form::NoteText),
            Self::Name => vec![json!("to read")],
            Self::NewName => vec![json!("read")],
            Self::ContentType => vec![json!("application/pdf")],
            Self::Flag => vec![json!(true), json!(false)],
            Self::Color => vec![json!("#ff8800"), Json::Null],
            Self::Paint => vec![json!("#ff8800")],
            Self::Sha256 | Self::Digest => vec![json!("ab".repeat(32))],
            Self::Size => vec![json!(1), json!(limits::MAX_FILE)],
            Self::Base => vec![json!(COMMAND), Json::Null],
        }
    }
}

fn keys(command: (&str, &str)) -> Vec<(&'static str, Key)> {
    use Key::{
        Base, Color, ContentType, Digest, Field, Flag, Name, NewName, Other, Paint, Place, Record,
        Sha256, Size, Text, Value, Values,
    };
    match command {
        ("item", "create") => vec![("item", Record), ("values", Values(Kind::Item))],
        ("note", "create") => vec![
            ("note", Record),
            ("parent", Place),
            ("values", Values(Kind::Note)),
        ],
        ("attachment", "create") => vec![
            ("attachment", Record),
            ("parent", Place),
            ("values", Values(Kind::Attachment)),
        ],
        ("annotation", "create") => vec![
            ("annotation", Record),
            ("parent", Other),
            ("values", Values(Kind::Annotation)),
        ],
        ("collection", "create") => vec![
            ("collection", Record),
            ("parent", Place),
            ("values", Values(Kind::Collection)),
        ],
        ("item", "set") => vec![
            ("item", Record),
            ("field", Field(Kind::Item)),
            ("value", Value),
            ("base", Base),
        ],
        ("attachment", "set") => vec![
            ("attachment", Record),
            ("field", Field(Kind::Attachment)),
            ("value", Value),
            ("base", Base),
        ],
        ("annotation", "set") => vec![
            ("annotation", Record),
            ("field", Field(Kind::Annotation)),
            ("value", Value),
            ("base", Base),
        ],
        ("collection", "set") => vec![
            ("collection", Record),
            ("field", Field(Kind::Collection)),
            ("value", Value),
            ("base", Base),
        ],
        ("note", "set_text") => vec![("note", Record), ("text", Text), ("base", Base)],
        ("attachment", "set_file") => vec![
            ("attachment", Record),
            ("sha256", Sha256),
            ("size", Size),
            ("filename", Name),
            ("content_type", ContentType),
            ("base", Base),
        ],
        ("item", "tag") => vec![
            ("item", Record),
            ("tag", Name),
            ("present", Flag),
            ("base", Base),
        ],
        ("item", "retag") => vec![
            ("item", Record),
            ("tag", Name),
            ("to", NewName),
            ("base", Base),
            ("to_base", Base),
        ],
        ("item", "collect") => vec![
            ("item", Record),
            ("collection", Other),
            ("present", Flag),
            ("base", Base),
        ],
        ("item", "link") => vec![
            ("item", Record),
            ("other", Other),
            ("present", Flag),
            ("base", Base),
        ],
        ("record", "trash") => vec![("record", Record), ("trashed", Flag), ("base", Base)],
        ("record", "move") => vec![("record", Record), ("parent", Place), ("base", Base)],
        ("record", "purge") => vec![("record", Record), ("base", Digest)],
        ("tag", "color") => vec![("tag", Name), ("color", Color), ("base", Base)],
        ("tag", "recolor") => vec![
            ("tag", Name),
            ("to", NewName),
            ("color", Paint),
            ("base", Base),
            ("to_base", Base),
        ],
        (subject, verb) => panic!("the types have no keys for {subject}.{verb}"),
    }
}

fn values(form: Form) -> Vec<Json> {
    match form {
        Form::Text | Form::NoteText => vec![json!("A text")],
        Form::ItemType => ITEM_TYPES.map(|name| json!(name)).to_vec(),
        Form::Creators => {
            let creators: Vec<Json> = CREATOR_ROLES
                .iter()
                .flat_map(|role| CREATOR_FORMS.map(|keys| (role, keys)))
                .flat_map(|(role, keys)| {
                    let with = |optional: bool| {
                        let mut creator = json!({ "role": role });
                        for (key, _) in keys.iter().filter(|(_, needed)| *needed || optional) {
                            creator[*key] = json!("A name");
                        }
                        creator
                    };
                    [with(true), with(false)]
                })
                .collect();
            vec![json!(creators), json!([])]
        }
    }
}

fn samples(command: (&str, &str)) -> Vec<Json> {
    let (subject, verb) = command;
    let mut samples = vec![json!({"id": COMMAND, "type": format!("{subject}.{verb}")})];
    let each = |samples: Vec<Json>, change: &dyn Fn(&Json) -> Vec<Json>| -> Vec<Json> {
        samples.iter().flat_map(change).collect()
    };
    for (name, key) in keys(command) {
        samples = match key {
            Key::Value => samples,
            Key::Field(kind) => each(samples, &|sample| {
                schema::fields(kind)
                    .flat_map(|(field, form)| values(form).into_iter().map(move |v| (field, v)))
                    .map(|(field, value)| {
                        let mut sample = sample.clone();
                        sample["field"] = json!(field);
                        sample["value"] = value;
                        sample
                    })
                    .collect()
            }),
            key => each(samples, &|sample| {
                key.examples()
                    .into_iter()
                    .map(|value| {
                        let mut sample = sample.clone();
                        sample[name] = value;
                        sample
                    })
                    .collect()
            }),
        };
    }
    samples
}

pub(crate) fn keys_of<T: serde::de::DeserializeOwned>() -> Vec<String> {
    let error = serde_json::from_value::<T>(json!({"no such key": null}))
        .err()
        .expect("a struct that refuses an unknown key")
        .to_string();
    error
        .split('`')
        .skip(3)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(rename = "Page")]
struct SentPage {
    epoch: Epoch,
    #[ts(type = "ChangeNumber")]
    after: i64,
    #[ts(type = "ChangeNumber")]
    through: i64,
    #[ts(type = "ChangeNumber")]
    head: i64,
    #[ts(type = "Entry[]")]
    changes: Vec<SentEntry>,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(rename = "Written")]
struct SentEntry {
    #[ts(type = "ChangeNumber")]
    number: i64,
    command: CommandId,
    #[ts(skip)]
    record: String,
    #[ts(skip)]
    kind: String,
    account: UserId,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "Timestamp", optional)]
    time: Option<String>,
    #[ts(skip)]
    cells: Map<String, Json>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    large: Option<Vec<String>>,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct StoredFile {
    content_type: String,
    filename: String,
    #[ts(type = "Sha256")]
    sha256: String,
    #[ts(type = "number")]
    size: u64,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct FoundItems {
    items: Vec<FoundItem>,
    dropped: Dropped,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct Dropped {
    fields: Vec<String>,
    files: u32,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct FoundItem {
    #[ts(type = "Values<\"item\">")]
    values: Map<String, Json>,
    tags: Vec<String>,
    notes: Vec<String>,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct NoteText {
    epoch: Epoch,
    version: CommandId,
    #[ts(type = "ChangeNumber")]
    number: i64,
    text: String,
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize, TS)]
#[serde(rename_all = "lowercase")]
enum LibraryEditing {
    Members,
    Admins,
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize, TS)]
#[serde(rename_all = "lowercase")]
enum FileEditing {
    Members,
    Admins,
    None,
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize, TS)]
#[serde(rename_all = "lowercase")]
enum MemberRole {
    Member,
    Admin,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Group {
    #[serde(rename = "groupID")]
    #[ts(type = "GroupId")]
    group_id: String,
    #[serde(rename = "libraryID")]
    #[ts(type = "LibraryId")]
    library_id: String,
    #[serde(rename = "ownerUserID")]
    owner_user_id: UserId,
    #[ts(type = "number")]
    version: i64,
    name: String,
    description: String,
    url: String,
    library_editing: LibraryEditing,
    file_editing: FileEditing,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct CreatedGroup {
    #[serde(rename = "groupID")]
    #[ts(type = "GroupId")]
    group_id: String,
    #[serde(rename = "libraryID")]
    #[ts(type = "LibraryId")]
    library_id: String,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NewGroup {
    #[serde(rename = "groupID")]
    group_id: GroupId,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    library_editing: Option<LibraryEditing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    file_editing: Option<FileEditing>,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GroupChange {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    library_editing: Option<LibraryEditing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    file_editing: Option<FileEditing>,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct Membership {
    role: MemberRole,
}

#[derive(serde::Deserialize, serde::Serialize, TS)]
#[serde(deny_unknown_fields)]
struct NewOwner {
    #[serde(rename = "ownerUserID")]
    owner_user_id: UserId,
}

enum Body {
    Nothing,
    Text,
    Json(String),
    Form(String),
}

impl Body {
    fn form(&self) -> &'static str {
        match self {
            Self::Nothing => "null",
            Self::Text => "\"text\"",
            Self::Json(_) => "\"json\"",
            Self::Form(_) => "\"form\"",
        }
    }

    fn type_name(&self) -> &str {
        match self {
            Self::Nothing => "null",
            Self::Text => "string",
            Self::Json(name) | Self::Form(name) => name,
        }
    }
}

struct Call {
    params: &'static [(&'static str, &'static str)],
    query: Option<String>,
    version: bool,
    sends: Body,
    answers: Body,
}

impl Call {
    fn to(params: &'static [(&'static str, &'static str)]) -> Self {
        Self {
            params,
            query: None,
            version: false,
            sends: Body::Nothing,
            answers: Body::Nothing,
        }
    }

    fn query<T: TS>(self) -> Self {
        Self {
            query: Some(named::<T>()),
            ..self
        }
    }

    fn version(self) -> Self {
        Self {
            version: true,
            ..self
        }
    }

    fn sends(self, sends: Body) -> Self {
        Self { sends, ..self }
    }

    fn answers(self, answers: Body) -> Self {
        Self { answers, ..self }
    }
}

fn types() -> Config {
    Config::new().with_large_int("number")
}

fn named<T: TS>() -> String {
    T::name(&types())
}

fn json<T: TS>() -> Body {
    Body::Json(named::<T>())
}

fn declared<T: TS>() -> String {
    format!("export {}\n", T::decl(&types()))
}

const LIBRARY: &[(&str, &str)] = &[("library", "LibraryId")];
const NOTE: &[(&str, &str)] = &[("library", "LibraryId"), ("note", "RecordId")];
const UPLOAD: &[(&str, &str)] = &[("library", "LibraryId"), ("upload", "UploadId")];
const ATTACHMENT: &[(&str, &str)] = &[("library", "LibraryId"), ("attachment", "RecordId")];
const SESSION: &[(&str, &str)] = &[("id", "SessionId")];
const KEY: &[(&str, &str)] = &[("id", "ApiKeyId")];
const GROUP: &[(&str, &str)] = &[("id", "GroupId")];
const MEMBER: &[(&str, &str)] = &[("id", "GroupId"), ("userId", "UserId")];

fn call(id: Id) -> Option<Call> {
    Some(match id {
        Id::Login => Call::to(&[])
            .sends(json::<auth::LoginRequest>())
            .answers(json::<auth::Tokens>()),
        Id::Refresh => Call::to(&[])
            .sends(json::<auth::RefreshRequest>())
            .answers(json::<auth::Tokens>()),
        Id::Logout => Call::to(&[]).sends(json::<auth::RefreshRequest>()),
        Id::Token => Call::to(&[])
            .sends(Body::Form("TokenGrant".into()))
            .answers(json::<auth::Tokens>()),
        Id::Libraries => Call::to(&[]).answers(json::<libraries::Libraries>()),
        Id::Commands => Call::to(LIBRARY)
            .sends(Body::Json("CommandBatch".into()))
            .answers(json::<sync::Outcomes>()),
        Id::Changes => Call::to(LIBRARY)
            .query::<sync::Cursor>()
            .answers(json::<SentPage>()),
        Id::NoteText => Call::to(NOTE).answers(json::<NoteText>()),
        Id::AskUpload => Call::to(LIBRARY)
            .sends(json::<files::Ask>())
            .answers(json::<files::Upload>()),
        Id::FinishUpload => Call::to(UPLOAD).answers(json::<files::FinishedUpload>()),
        Id::Download => Call::to(ATTACHMENT).answers(json::<files::Download>()),
        Id::FileText => Call::to(ATTACHMENT)
            .query::<files::TextOf>()
            .sends(Body::Text),
        Id::Search => Call::to(LIBRARY)
            .query::<files::Search>()
            .answers(json::<files::Matches>()),
        Id::Export => Call::to(LIBRARY)
            .sends(json::<translation::Export>())
            .answers(Body::Text),
        Id::Lookup => Call::to(&[])
            .sends(json::<translation::Lookup>())
            .answers(json::<FoundItems>()),
        Id::Convert => Call::to(&[])
            .sends(Body::Text)
            .answers(json::<FoundItems>()),
        Id::Sessions => Call::to(&[]).answers(json::<Vec<store::ListedSession>>()),
        Id::EndSession => Call::to(SESSION).query::<account::Ending>(),
        Id::WithdrawCopyOrder => Call::to(SESSION),
        Id::Password => Call::to(&[]).answers(json::<account::PasswordRecord>()),
        Id::ChangePassword => Call::to(&[]).sends(json::<account::ChangeRequest>()),
        Id::Keys => Call::to(&[]).answers(json::<Vec<store::KeyRecord>>()),
        Id::CreateKey => Call::to(&[])
            .sends(json::<CreateKey>())
            .answers(json::<keys::NewKey>()),
        Id::RevokeKey => Call::to(KEY),
        Id::Groups => Call::to(&[]).answers(json::<Vec<Group>>()),
        Id::CreateGroup => Call::to(&[])
            .sends(json::<NewGroup>())
            .answers(json::<CreatedGroup>()),
        Id::ChangeGroup => Call::to(GROUP).version().sends(json::<GroupChange>()),
        Id::DeleteGroup => Call::to(GROUP).version(),
        Id::Members => Call::to(GROUP).answers(json::<Vec<store::Member>>()),
        Id::SetMember => Call::to(MEMBER).version().sends(json::<Membership>()),
        Id::RemoveMember => Call::to(MEMBER).version(),
        Id::HandOver => Call::to(GROUP).version().sends(json::<NewOwner>()),
        Id::Live
        | Id::Ready
        | Id::AcceptPage
        | Id::Accept
        | Id::AuthorizePage
        | Id::Authorize
        | Id::Style
        | Id::AcceptScript
        | Id::AccountScript
        | Id::AccountPage
        | Id::RevokeOwnKey
        | Id::Group
        | Id::AdminGroups
        | Id::AdminCreateGroup
        | Id::AdminGroup
        | Id::AdminChangeGroup
        | Id::AdminDeleteGroup
        | Id::AdminSetMember
        | Id::AdminRemoveMember
        | Id::AdminHandOver
        | Id::AdminUsers
        | Id::AdminChangeUser
        | Id::AdminSetAdministrator
        | Id::AdminLinkIdentity
        | Id::AdminUnlinkIdentity
        | Id::AdminKeys
        | Id::AdminRevokeKey => return None,
    })
}

fn method(method: Method) -> &'static str {
    match method {
        Method::Get => "GET",
        Method::Post => "POST",
        Method::Put => "PUT",
        Method::Patch => "PATCH",
        Method::Delete => "DELETE",
    }
}

fn route_name(id: Id) -> String {
    let name = format!("{id:?}");
    name[..1].to_lowercase() + &name[1..]
}

fn routes() -> String {
    let mut table = String::from("export const routes = {\n");
    let mut calls = String::from("export interface Calls {\n");
    for route in ROUTES {
        let Some(call) = call(route.id) else {
            continue;
        };
        let name = route_name(route.id);
        let _ = writeln!(
            table,
            "  {name}: {{ method: \"{}\", path: \"{}\", signed: {}, sends: {}, answers: {}, bytes: {} }},",
            method(route.method),
            route.path,
            route.caller != Caller::Open,
            call.sends.form(),
            call.answers.form(),
            route.body,
        );
        let mut request = Vec::new();
        if !call.params.is_empty() {
            let params: Vec<String> = call
                .params
                .iter()
                .map(|(name, kind)| format!("{name}: {kind}"))
                .collect();
            request.push(format!("params: {{ {} }}", params.join("; ")));
        }
        if let Some(query) = call.query {
            request.push(format!("query: {query}"));
        }
        if call.version {
            request.push("version: number".to_owned());
        }
        if !matches!(call.sends, Body::Nothing) {
            request.push(format!("body: {}", call.sends.type_name()));
        }
        let request = match request.as_slice() {
            [] => "Record<string, never>".to_owned(),
            parts => format!("{{ {} }}", parts.join("; ")),
        };
        let _ = writeln!(
            calls,
            "  {name}: {{ request: {request}; answer: {} }};",
            call.answers.type_name()
        );
    }
    format!("{table}}} as const;\n\n{calls}}}\n")
}

fn fields() -> String {
    let mut out = String::from("export const fields = {\n");
    for kind in Kind::ALL {
        let forms: Vec<String> = schema::fields(kind)
            .map(|(name, form)| {
                let form = match form {
                    Form::Text => "text",
                    Form::ItemType => "itemType",
                    Form::Creators => "creators",
                    Form::NoteText => "noteText",
                };
                format!("    {name}: \"{form}\",\n")
            })
            .collect();
        let _ = writeln!(out, "  {}: {{\n{}  }},", kind.name(), forms.concat());
    }
    out + "} as const;\n"
}

fn creators() -> String {
    let all: Vec<&str> = CREATOR_FORMS
        .iter()
        .flat_map(|keys| keys.iter().map(|(key, _)| *key))
        .collect();
    let forms: Vec<String> = CREATOR_FORMS
        .iter()
        .map(|keys| {
            let named = all
                .iter()
                .map(|key| match keys.iter().find(|(name, _)| name == key) {
                    Some((key, true)) => format!("{key}: string"),
                    Some((key, false)) => format!("{key}?: string"),
                    None => format!("{key}?: never"),
                });
            let keys: Vec<String> = named.collect();
            format!("  | {{ role: CreatorRole; {} }}", keys.join("; "))
        })
        .collect();
    format!("export type Creator =\n{};\n", forms.join("\n"))
}

fn commands() -> String {
    let mut out = String::from("export interface Commands {\n");
    for command in COMMANDS {
        let mut setting = String::new();
        let mut named = Vec::new();
        for (name, key) in keys(command) {
            match key {
                Key::Field(kind) => setting = format!(" & Setting<\"{}\">", kind.name()),
                Key::Value => {}
                key => named.push(format!("{name}: {}", key.type_name())),
            }
        }
        let (subject, verb) = command;
        let _ = writeln!(
            out,
            "  \"{subject}.{verb}\": {{ {} }}{setting};",
            named.join("; ")
        );
    }
    out + "}\n"
}

fn cells() -> String {
    let record = RecordId::parse(RECORD).expect("a record");
    let pattern = |field: Field| {
        let prefix = field.as_str().trim_end_matches(RECORD);
        format!("`{prefix}${{string}}`")
    };
    let flags = [
        pattern(Field::tag("")),
        pattern(Field::collection(record)),
        pattern(Field::link(record)),
    ];
    let mut out = String::from("export interface Cells {\n");
    for kind in Kind::ALL {
        let mut cells = vec![
            format!("{}?: boolean", model::PURGED),
            format!("{}?: boolean", model::TRASHED),
        ];
        if !kind.parents().is_empty() {
            cells.push(format!("{}?: RecordId | null", model::PARENT));
        }
        if kind == Kind::Attachment {
            cells.push(format!("{}?: StoredFile", model::FILE));
        }
        if kind == Kind::Item {
            cells.push(format!("[cell: {}]: boolean", flags.join(" | ")));
        }
        let name = kind.name();
        let _ = writeln!(
            out,
            "  {name}: Values<\"{name}\"> & {{ {} }};",
            cells.join("; ")
        );
    }
    let _ = writeln!(
        out,
        "  {}: {{ [cell: {}]: {} }};",
        Home::Library.name(),
        pattern(Field::color("")),
        Key::Color.type_name()
    );
    out + "}\n"
}

fn limits() -> String {
    let values = [
        ("commands", limits::MAX_COMMANDS as i64),
        ("namesAndCells", limits::MAX_NAMES_AND_CELLS as i64),
        ("purgedCells", limits::MAX_CELLS_READ as i64),
        ("textBytes", limits::MAX_VALUE as i64),
        ("noteTextBytes", limits::MAX_NOTE as i64),
        ("creators", limits::MAX_CREATORS as i64),
        ("creatorsBytes", limits::MAX_CREATORS_BYTES as i64),
        ("values", limits::MAX_COMMAND_CELLS as i64),
        ("valuesBytes", limits::MAX_COMMAND_BYTES as i64),
        ("nameBytes", limits::MAX_NAME as i64),
        ("contentTypeBytes", limits::MAX_CONTENT_TYPE as i64),
        ("fileBytes", limits::MAX_FILE as i64),
        (
            "uploadMillis",
            i64::from(s3::UPLOAD_POLICY_SECONDS + s3::UPLOAD_BODY_SECONDS) * 1000,
        ),
        ("pageEntries", limits::PAGE_ENTRIES as i64),
        ("pageBytes", limits::PAGE_BYTES as i64),
        ("largeTextBytes", limits::LARGE_TEXT as i64),
        ("validMillis", model::VALID),
        ("aheadMillis", model::AHEAD),
        ("keptMillis", model::KEPT),
        ("searchBytes", limits::MAX_QUERY as i64),
        ("searchResults", limits::MAX_RESULTS as i64),
        ("exportRecords", limits::EXPORT_RECORDS as i64),
        ("filesDeleted", limits::MAX_FILES_DELETED as i64),
    ];
    let mut out = String::from("export const limits = {\n");
    for (name, value) in values {
        let _ = writeln!(out, "  {name}: {value},");
    }
    out + "} as const;\n"
}

fn list(name: &str, values: &[&str]) -> String {
    let values: Vec<String> = values
        .iter()
        .map(|value| format!("  \"{value}\",\n"))
        .collect();
    format!("export const {name} = [\n{}] as const;\n", values.concat())
}

fn problem_codes() -> String {
    let declared = Problem::inline(&types());
    let codes: Vec<&str> = declared
        .split("\"code\": \"")
        .skip(1)
        .filter_map(|rest| rest.split('"').next())
        .collect();
    list("problemCodes", &codes)
}

fn generated() -> String {
    let grant: Vec<String> = auth::GRANT
        .iter()
        .map(|name| match *name {
            "grant_type" => "grant_type: \"authorization_code\"".to_owned(),
            name => format!("{name}: string"),
        })
        .collect();
    let brands: Vec<String> = BRANDS
        .iter()
        .map(|(name, base)| format!("export type {name} = Brand<{base}, \"{name}\">;\n"))
        .collect();
    [
        "// Generated by: cargo test -p xotero write_the_types_of_the_client -- --ignored\n"
            .to_owned(),
        "import type { Brand } from \"./brand.ts\";\n".to_owned(),
        brands.concat(),
        format!("export const protocol = {OLDEST_CLIENT};\nexport const protocolHeader = \"{CLIENT_HEADER}\";\n"),
        limits(),
        list("itemTypes", &ITEM_TYPES),
        list("droppedFields", &zotero::DROPPED),
        "export type ItemType = (typeof itemTypes)[number];\n".to_owned(),
        list("creatorRoles", &CREATOR_ROLES),
        "export type CreatorRole = (typeof creatorRoles)[number];\n".to_owned(),
        creators(),
        fields(),
        "export interface Forms {\n  text: string;\n  noteText: string;\n  itemType: ItemType;\n  creators: Creator[];\n}\n".to_owned(),
        "export type Fields = {\n  [K in keyof typeof fields]: {\n    -readonly [F in keyof (typeof fields)[K]]: (typeof fields)[K][F] extends keyof Forms ? Forms[(typeof fields)[K][F]] : never;\n  };\n};\n".to_owned(),
        "export type Kind = keyof Fields;\n".to_owned(),
        "export type Values<K extends Kind> = Partial<Fields[K]>;\n".to_owned(),
        "export type Setting<K extends Kind> = {\n  [F in keyof Fields[K]]: { field: F; value: Fields[K][F] };\n}[keyof Fields[K]];\n".to_owned(),
        commands(),
        "export type CommandType = keyof Commands;\n".to_owned(),
        "export type Command = {\n  [T in CommandType]: { id: CommandId; type: T } & Commands[T];\n}[CommandType];\n".to_owned(),
        "export type CommandBatch = { epoch: Epoch; commands: Command[] };\n".to_owned(),
        [
            declared::<Rule>(),
            declared::<sync::Decided>(),
            declared::<sync::Outcome>(),
            declared::<sync::Outcomes>(),
        ]
        .concat(),
        declared::<StoredFile>(),
        cells(),
        [declared::<SentEntry>(), declared::<SentPage>()].concat(),
        "export type Entry = {\n  [K in keyof Cells]: Written & { kind: K; record: K extends Kind ? RecordId : LibraryId; cells: Cells[K] };\n}[keyof Cells];\n".to_owned(),
        [
            declared::<sync::Cursor>(),
            declared::<NoteText>(),
            declared::<libraries::LibraryKind>(),
            declared::<Role>(),
            declared::<libraries::Library>(),
            declared::<libraries::Libraries>(),
        ]
        .concat(),
        [
            declared::<files::Ask>(),
            declared::<files::SignedForm>(),
            declared::<files::Upload>(),
            declared::<files::FinishedUpload>(),
            declared::<files::Download>(),
            declared::<files::TextOf>(),
            declared::<files::Search>(),
            declared::<files::Matches>(),
        ]
        .concat(),
        [
            declared::<translation::Lookup>(),
            declared::<FoundItem>(),
            declared::<Dropped>(),
            declared::<FoundItems>(),
            declared::<Format>(),
            declared::<translation::Export>(),
        ]
        .concat(),
        [
            declared::<auth::LoginRequest>(),
            declared::<auth::RefreshRequest>(),
            format!("export type TokenGrant = {{ {} }};\n", grant.join("; ")),
            declared::<auth::Tokens>(),
            declared::<store::CopyOrder>(),
            declared::<store::ListedSession>(),
            declared::<account::Copy>(),
            declared::<account::Ending>(),
            declared::<account::PasswordRecord>(),
            declared::<account::ChangeRequest>(),
            declared::<KeyLibrary>(),
            declared::<store::KeyRecord>(),
            declared::<CreateKey>(),
            declared::<keys::NewKey>(),
        ]
        .concat(),
        [
            declared::<LibraryEditing>(),
            declared::<FileEditing>(),
            declared::<MemberRole>(),
            declared::<Group>(),
            declared::<store::Member>(),
            declared::<CreatedGroup>(),
            declared::<NewGroup>(),
            declared::<GroupChange>(),
            declared::<Membership>(),
            declared::<NewOwner>(),
        ]
        .concat(),
        problem_codes(),
        [declared::<Refusal>(), declared::<Problem>()].concat(),
        routes(),
        "export type RouteName = keyof typeof routes;\n".to_owned(),
    ]
    .join("\n")
}

fn committed() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../client/src/api/generated.ts")
}

#[test]
#[ignore = "writes client/src/api/generated.ts"]
fn write_the_types_of_the_client() {
    std::fs::write(committed(), generated()).expect("a file in the client");
}

#[test]
fn the_types_of_the_client_are_those_of_the_server() {
    let committed = std::fs::read_to_string(committed()).unwrap_or_default();
    let generated = generated();
    let changed = committed
        .lines()
        .zip(generated.lines())
        .find(|(committed, generated)| committed != generated);
    assert!(
        committed == generated,
        "client/src/api/generated.ts is out of date at {changed:?}. \
         Run: cargo test -p xotero write_the_types_of_the_client -- --ignored"
    );
}

#[test]
fn the_parser_takes_every_command_of_the_types() {
    for command in COMMANDS {
        for sample in samples(command) {
            let sent = one(sample.clone()).unwrap_or_else(|error| panic!("{error:?}: {sample}"));
            let refused = sent.body.err().map(|unfit| unfit.rule);
            assert_eq!(refused, None, "{sample}");
        }
    }
}

#[test]
fn the_parser_needs_every_key_of_the_types() {
    for command in COMMANDS {
        let whole = samples(command).remove(0);
        for (key, _) in keys(command) {
            let mut without = whole.clone();
            without.as_object_mut().expect("a command").remove(key);
            assert!(one(without).is_err(), "{command:?} without {key}");
        }
    }
}

#[test]
fn the_parser_takes_no_key_that_the_types_lack() {
    let any = [
        json!("text"),
        json!(true),
        json!(1),
        json!([]),
        json!({}),
        json!(null),
    ];
    for command in COMMANDS {
        let whole = samples(command).remove(0);
        for key in known_keys() {
            if whole.get(&key).is_some() {
                continue;
            }
            for value in &any {
                let mut more = whole.clone();
                more[&key] = value.clone();
                assert!(one(more).is_err(), "{command:?} takes {key}: {value}");
            }
        }
    }
}

#[test]
fn the_types_name_every_key_of_a_request() {
    assert_eq!(batch_keys(), ["epoch", "commands"]);
}

#[test]
fn the_types_name_every_key_of_a_creator() {
    let mut named: Vec<&str> = CREATOR_FORMS
        .iter()
        .flat_map(|keys| keys.iter().map(|(key, _)| *key))
        .chain(["role"])
        .collect();
    let mut known = keys_of::<Creator>();
    named.sort_unstable();
    known.sort_unstable();
    assert_eq!(known, named);
}

fn reads<T: serde::de::DeserializeOwned + serde::Serialize>(sent: &str) {
    let read: T = serde_json::from_str(sent).unwrap_or_else(|error| panic!("{error}: {sent}"));
    let sent: Json = serde_json::from_str(sent).expect("JSON");
    assert_eq!(json!(read), sent);
}

#[test]
fn the_types_describe_a_page_that_the_server_wrote() {
    let row = |number, home, field, value| Row {
        number,
        record: RecordId::parse(RECORD).expect("a record"),
        home,
        command: CommandId::parse(COMMAND).expect("a command"),
        account: UserId::parse(ACCOUNT).expect("an account"),
        changed: Millis(1_800_000_000_123),
        field,
        value,
    };
    let note = Home::Record(Kind::Note);
    let [purged, text, color] = [
        Field::listed(model::PURGED),
        Field::listed(model::TEXT),
        Field::color("to read"),
    ];
    let mut page = Page::after(Epoch::parse(EPOCH).expect("an epoch"), 0, 9);
    for row in [
        row(1, note, purged.as_str(), Some("false")),
        row(1, note, text.as_str(), None),
        row(2, Home::Library, color.as_str(), Some("null")),
    ] {
        assert!(page.take(&row));
    }
    reads::<SentPage>(&page.body());
}

#[test]
fn the_types_describe_the_text_of_a_note() {
    let epoch = Epoch::parse(EPOCH).expect("an epoch");
    let version = CommandId::parse(COMMAND).expect("a command");
    reads::<NoteText>(&feed::note_text(epoch, version, 1, r#""A text""#));
}

#[test]
fn the_types_describe_a_file_that_the_parser_stored() {
    for sample in samples(("attachment", "set_file")) {
        let Ok(model::Body::Write(write)) = one(sample).expect("a command").body else {
            panic!("a file command is a write");
        };
        reads::<StoredFile>(write.value.as_str());
    }
}

#[test]
fn the_types_describe_found_items() {
    let found = json!([
        {"key": "A", "itemType": "book", "title": "A title", "numPages": "12", "tags": [{"tag": "a tag"}]},
        {"itemType": "note", "parentItem": "A", "note": "<p>A note</p>"}
    ]);
    let items = zotero::parse(found.to_string().as_bytes()).expect("items");
    reads::<FoundItems>(&zotero::answer(items));
}

fn sorted(mut keys: Vec<String>) -> Vec<String> {
    keys.sort_unstable();
    keys
}

#[test]
fn the_group_routes_take_the_bodies_of_the_types() {
    let owner = UserId::parse(ACCOUNT).expect("an account");
    let rules = [
        (LibraryEditing::Members, FileEditing::Members),
        (LibraryEditing::Admins, FileEditing::Admins),
        (LibraryEditing::Admins, FileEditing::None),
    ];
    for (library_editing, file_editing) in rules {
        let new = NewGroup {
            group_id: GroupId::parse(OTHER).expect("a group"),
            name: "A group".into(),
            description: Some("About it".into()),
            url: Some("https://group.example".into()),
            library_editing: Some(library_editing),
            file_editing: Some(file_editing),
        };
        let sent = json!(new).to_string();
        assert!(groups::group_input(GroupAction::Create, false, sent.as_bytes()).is_ok());
        let change = GroupChange {
            name: Some("Another name".into()),
            description: Some(String::new()),
            url: Some(String::new()),
            library_editing: Some(library_editing),
            file_editing: Some(file_editing),
        };
        let sent = json!(change).to_string();
        assert!(groups::group_input(GroupAction::Update, false, sent.as_bytes()).is_ok());
    }
    for role in [MemberRole::Member, MemberRole::Admin] {
        let sent = json!(Membership { role });
        assert!(serde_json::from_value::<groups::MembershipChange>(sent).is_ok());
    }
    let sent = json!(NewOwner {
        owner_user_id: owner
    });
    assert!(serde_json::from_value::<groups::OwnershipChange>(sent).is_ok());
}

#[test]
fn the_types_name_every_key_of_a_group_body() {
    let mut creation = keys_of::<groups::GroupCreation>();
    creation.retain(|key| key != "ownerUserID");
    assert_eq!(sorted(creation), sorted(keys_of::<NewGroup>()));
    assert_eq!(
        sorted(keys_of::<GroupChanges>()),
        sorted(keys_of::<GroupChange>())
    );
    assert_eq!(
        keys_of::<groups::MembershipChange>(),
        keys_of::<Membership>()
    );
    assert_eq!(keys_of::<groups::OwnershipChange>(), keys_of::<NewOwner>());
}

fn written(code: &str, from: &str, to: &str, quote: char) -> Vec<String> {
    let (_, rest) = code
        .split_once(from)
        .expect("the place that writes the keys");
    let (inside, _) = rest.split_once(to).expect("its end");
    inside
        .split(quote)
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_types_name_every_key_that_the_store_writes_for_a_group() {
    let store = include_str!("store/group_management.rs");
    let record = written(store, "jsonb_build_object(", ") from groups", '\'');
    assert_eq!(sorted(record), sorted(keys_of::<Group>()));
    let created = written(store, "Some(json!({", "}))", '"');
    assert_eq!(sorted(created), sorted(keys_of::<CreatedGroup>()));
}

#[test]
fn a_call_names_the_parameters_of_its_path() {
    for route in ROUTES {
        let Some(call) = call(route.id) else {
            continue;
        };
        let named: Vec<&str> = call.params.iter().map(|(name, _)| *name).collect();
        let in_path: Vec<&str> = route
            .path
            .split('/')
            .filter_map(|part| part.strip_prefix('{')?.strip_suffix('}'))
            .collect();
        assert_eq!(named, in_path, "{}", route.path);
        assert_eq!(matches!(call.sends, Body::Nothing), {
            route.body == 0 || route.id == Id::FinishUpload
        });
        let changes_a_group =
            route.path.starts_with("/v1/groups/{id}") && !matches!(route.method, Method::Get);
        assert_eq!(call.version, changes_a_group, "{}", route.path);
    }
}
