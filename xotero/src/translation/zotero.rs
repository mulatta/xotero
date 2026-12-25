use std::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::marker::PhantomData;

use serde::ser::SerializeMap;

use crate::limits::{ANSWER_ENTRIES, MAX_COMMAND_BYTES};
use crate::sync::model::{Creator, Kind, Rule, Value};
use crate::sync::parse::name as tag_name;
use crate::sync::schema::{self, Form};

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "TranslationRule"))]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    Status,
    Broken,
    Size,
    Json,
    Shape,
    Field,
    Type,
    Limit,
}

impl Refusal {
    pub fn name(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Broken => "broken",
            Self::Size => "size",
            Self::Json => "json",
            Self::Shape => "shape",
            Self::Field => "field",
            Self::Type => "type",
            Self::Limit => "limit",
        }
    }
}

impl From<Rule> for Refusal {
    fn from(rule: Rule) -> Self {
        match rule {
            Rule::Limit => Self::Limit,
            _ => Self::Shape,
        }
    }
}

#[derive(serde::Serialize)]
pub struct Item {
    values: Values,
    tags: Vec<String>,
    notes: Vec<String>,
}

#[derive(Default, serde::Serialize)]
struct Dropped {
    fields: BTreeSet<&'static str>,
    files: u32,
}

#[derive(Default)]
pub struct Found {
    items: Vec<Item>,
    dropped: Dropped,
}

struct Values {
    kind: &'static str,
    named: Vec<(&'static str, Value)>,
}

impl serde::Serialize for Values {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(1 + self.named.len()))?;
        map.serialize_entry("type", self.kind)?;
        for (name, value) in &self.named {
            map.serialize_entry(name, value)?;
        }
        map.end()
    }
}

fn written(value: &impl serde::Serialize) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

pub fn answer(Found { items, dropped }: Found) -> String {
    let mut text = String::from(r#"{"items":["#);
    for (at, item) in items.into_iter().enumerate() {
        if at > 0 {
            text.push(',');
        }
        text.push_str(&written(&item));
    }
    text.push_str(r#"],"dropped":"#);
    text.push_str(&written(&dropped));
    text.push('}');
    text
}

thread_local! {
    static LEFT: Cell<usize> = const { Cell::new(0) };
    static REFUSED: Cell<Option<Refusal>> = const { Cell::new(None) };
}

fn refuse<E: serde::de::Error>(refusal: Refusal) -> E {
    REFUSED.with(|refused| refused.set(Some(refusal)));
    E::custom(refusal.name())
}

fn charge<E: serde::de::Error>() -> Result<(), E> {
    let left = LEFT.with(|left| {
        let after = left.get().checked_sub(1);
        left.set(after.unwrap_or(0));
        after
    });
    left.map(drop).ok_or_else(|| refuse(Refusal::Size))
}

struct Counted<T>(Vec<T>);

impl<'de, T: serde::Deserialize<'de>> serde::Deserialize<'de> for Counted<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor<T>(PhantomData<T>);
        impl<'de, T: serde::Deserialize<'de>> serde::de::Visitor<'de> for Visitor<T> {
            type Value = Counted<T>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a list")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut list: A,
            ) -> Result<Counted<T>, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = list.next_element::<T>()? {
                    charge()?;
                    entries.push(entry);
                }
                Ok(Counted(entries))
            }
        }
        deserializer.deserialize_seq(Visitor(PhantomData))
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Credited {
    creator_type: String,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Tagged {
    tag: String,
    #[serde(default, rename = "type")]
    _kind: Option<u64>,
}

#[derive(Default)]
struct Entry {
    item_type: String,
    key: Option<String>,
    parent: Option<String>,
    note: Option<String>,
    attachments: Option<u32>,
    creators: Vec<Credited>,
    tags: Vec<Tagged>,
    fields: Vec<(String, String)>,
}

impl<'de> serde::Deserialize<'de> for Entry {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Entry;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("an item of the translation server")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Entry, A::Error> {
                fn once<T, E: serde::de::Error>(slot: &mut Option<T>, value: T) -> Result<(), E> {
                    match slot.replace(value) {
                        None => Ok(()),
                        Some(_) => Err(E::custom("a name appears twice")),
                    }
                }
                let mut entry = Entry::default();
                let (mut item_type, mut creators, mut tags, mut version) = (None, None, None, None);
                while let Some(name) = map.next_key::<String>()? {
                    match name.as_str() {
                        "itemType" => once(&mut item_type, map.next_value::<String>()?)?,
                        "key" => once(&mut entry.key, map.next_value()?)?,
                        "parentItem" => once(&mut entry.parent, map.next_value()?)?,
                        "note" => once(&mut entry.note, map.next_value()?)?,
                        "attachments" => once(&mut entry.attachments, map.next_value()?)?,
                        "version" => once(&mut version, map.next_value::<u64>()?)?,
                        "creators" => once(&mut creators, map.next_value::<Counted<Credited>>()?)?,
                        "tags" => once(&mut tags, map.next_value::<Counted<Tagged>>()?)?,
                        _ => {
                            let text = map.next_value::<String>()?;
                            charge()?;
                            entry.fields.push((name, text));
                        }
                    }
                }
                entry.item_type =
                    item_type.ok_or_else(|| serde::de::Error::missing_field("itemType"))?;
                entry.creators = creators.map_or_else(Vec::new, |list| list.0);
                entry.tags = tags.map_or_else(Vec::new, |list| list.0);
                Ok(entry)
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

fn named(table: &[(&'static str, &'static str)], name: &str) -> Option<&'static str> {
    table
        .iter()
        .find(|(theirs, _)| *theirs == name)
        .map(|(_, ours)| *ours)
}

fn creator(credited: Credited) -> Result<Option<Creator>, Refusal> {
    let role = named(&ROLES, &credited.creator_type)
        .ok_or(Refusal::Type)?
        .to_owned();
    let filled = |part: Option<String>| part.filter(|text| !text.is_empty());
    let (given, family, name) = (
        filled(credited.first_name),
        filled(credited.last_name),
        filled(credited.name),
    );
    Ok(match (name, family, given) {
        (Some(name), None, None) => Some(Creator {
            role,
            family: None,
            given: None,
            name: Some(name),
        }),
        (None, Some(family), given) => Some(Creator {
            role,
            family: Some(family),
            given,
            name: None,
        }),
        (None, None, Some(given)) => Some(Creator {
            role,
            family: None,
            given: None,
            name: Some(given),
        }),
        (None, None, None) => None,
        _ => return Err(Refusal::Shape),
    })
}

fn item(entry: Entry, dropped: &mut Dropped) -> Result<Item, Refusal> {
    if entry.parent.is_some() || entry.note.is_some() {
        return Err(Refusal::Shape);
    }
    let kind = named(&ITEM_TYPES, &entry.item_type).ok_or(Refusal::Type)?;
    let creators = usize::from(!entry.creators.is_empty());
    let mut values = Vec::with_capacity(entry.fields.len() + creators);
    let mut bytes = kind.len();
    dropped.files = dropped
        .files
        .saturating_add(entry.attachments.unwrap_or_default());
    for (name, text) in entry.fields {
        let Some(field) = named(&FIELDS, &name) else {
            let field = DROPPED
                .iter()
                .find(|field| **field == name)
                .ok_or(Refusal::Field)?;
            if !text.is_empty() {
                dropped.fields.insert(field);
            }
            continue;
        };
        if text.is_empty() {
            continue;
        }
        if values.iter().any(|(held, _)| *held == field) {
            return Err(Refusal::Shape);
        }
        let form = schema::form(Kind::Item, field).ok_or(Refusal::Field)?;
        let value = Value::Text(text);
        bytes += schema::bytes(form, &value)?;
        values.push((field, value));
    }
    let mut creators = Vec::with_capacity(entry.creators.len());
    for credited in entry.creators {
        creators.extend(creator(credited)?);
    }
    if !creators.is_empty() {
        let value = Value::Creators(creators);
        bytes += schema::bytes(Form::Creators, &value)?;
        values.push(("creators", value));
    }
    if bytes > MAX_COMMAND_BYTES {
        return Err(Refusal::Limit);
    }
    let mut tags: Vec<String> = Vec::with_capacity(entry.tags.len());
    for Tagged { tag, .. } in entry.tags {
        tag_name(&tag)?;
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    Ok(Item {
        values: Values {
            kind,
            named: values,
        },
        tags,
        notes: Vec::new(),
    })
}

#[derive(Default)]
struct Items {
    found: Found,
    keys: HashMap<String, usize>,
}

impl Items {
    fn take(&mut self, mut entry: Entry) -> Result<(), Refusal> {
        if entry.item_type == "note" {
            let (Some(parent), Some(text)) = (entry.parent, entry.note) else {
                return Err(Refusal::Shape);
            };
            let parent = *self.keys.get(&parent).ok_or(Refusal::Shape)?;
            let note = Value::Text(text);
            schema::bytes(Form::NoteText, &note)?;
            let (Value::Text(text), Some(parent)) = (note, self.found.items.get_mut(parent)) else {
                return Err(Refusal::Shape);
            };
            parent.notes.push(text);
            return Ok(());
        }
        if let Some(key) = entry.key.take() {
            if self.keys.insert(key, self.found.items.len()).is_some() {
                return Err(Refusal::Shape);
            }
        }
        let item = item(entry, &mut self.found.dropped)?;
        self.found.items.push(item);
        Ok(())
    }
}

impl<'de> serde::Deserialize<'de> for Items {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Items;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a list of items")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut list: A,
            ) -> Result<Items, A::Error> {
                let mut items = Items::default();
                while let Some(entry) = list.next_element::<Entry>()? {
                    charge()?;
                    items.take(entry).map_err(refuse)?;
                }
                Ok(items)
            }
        }
        deserializer.deserialize_seq(Visitor)
    }
}

pub fn parse(answer: &[u8]) -> Result<Found, Refusal> {
    LEFT.with(|left| left.set(ANSWER_ENTRIES));
    REFUSED.with(|refused| refused.set(None));
    match serde_json::from_slice::<Items>(answer) {
        Ok(items) => Ok(items.found),
        Err(error) => Err(match (REFUSED.with(Cell::take), error.classify()) {
            (Some(refusal), _) => refusal,
            (None, serde_json::error::Category::Data) => Refusal::Shape,
            (None, _) => Refusal::Json,
        }),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Credit<'a> {
    creator_type: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_name: Option<&'a str>,
}

impl<'a> Credit<'a> {
    fn of(creator: &'a Creator, author: &'a str) -> Self {
        let creator_type = match creator.role.as_str() {
            "author" => author,
            "editor" => "editor",
            "translator" => "translator",
            _ => "contributor",
        };
        let part = |part: &'a Option<String>| {
            let whole = creator.name.is_none();
            whole.then(|| part.as_deref().unwrap_or_default())
        };
        Self {
            creator_type,
            name: creator.name.as_deref(),
            last_name: part(&creator.family),
            first_name: part(&creator.given),
        }
    }
}

fn exported(cells: &[(String, String)]) -> String {
    let text = |stored: &str| {
        serde_json::from_str::<String>(stored)
            .ok()
            .filter(|text| !text.is_empty())
    };
    let cell = |name: &str| {
        cells
            .iter()
            .find(|(field, _)| field == name)
            .map(|(_, stored)| stored.as_str())
    };
    let kind = cell("type").and_then(text);
    let shape = SHAPES
        .iter()
        .find(|shape| Some(shape.ours) == kind.as_deref())
        .unwrap_or(&SHAPES[DOCUMENT]);
    let mut item = format!(r#"{{"itemType":{}"#, written(&shape.theirs));
    for (ours, theirs) in shape.fields {
        if let Some(text) = cell(ours).and_then(text) {
            item.push_str(&format!(",{}:{}", written(theirs), written(&text)));
        }
    }
    let creators = cell("creators")
        .and_then(|stored| serde_json::from_str::<Vec<Creator>>(stored).ok())
        .unwrap_or_default();
    let credits: Vec<Credit<'_>> = creators
        .iter()
        .map(|creator| Credit::of(creator, shape.author))
        .collect();
    #[derive(serde::Serialize)]
    struct Tag<'a> {
        tag: &'a str,
    }
    let tags: Vec<Tag<'_>> = cells
        .iter()
        .filter(|(_, stored)| stored == "true")
        .filter_map(|(field, _)| field.strip_prefix("tag:"))
        .map(|tag| Tag { tag })
        .collect();
    item.push_str(&format!(
        r#","creators":{},"tags":{}}}"#,
        written(&credits),
        written(&tags)
    ));
    item
}

pub fn export(items: &[Vec<(String, String)>]) -> String {
    let mut sent = String::from("[");
    for cells in items {
        if sent.len() > 1 {
            sent.push(',');
        }
        sent.push_str(&exported(cells));
    }
    sent.push(']');
    sent
}

const DOCUMENT: usize = 5;

const ITEM_TYPES: [(&str, &str); 37] = [
    ("artwork", "document"),
    ("audioRecording", "document"),
    ("bill", "document"),
    ("blogPost", "webpage"),
    ("book", "book"),
    ("bookSection", "chapter"),
    ("case", "document"),
    ("computerProgram", "software"),
    ("conferencePaper", "conference"),
    ("dataset", "dataset"),
    ("dictionaryEntry", "chapter"),
    ("document", "document"),
    ("email", "document"),
    ("encyclopediaArticle", "chapter"),
    ("film", "document"),
    ("forumPost", "webpage"),
    ("hearing", "document"),
    ("instantMessage", "document"),
    ("interview", "document"),
    ("journalArticle", "article"),
    ("letter", "document"),
    ("magazineArticle", "article"),
    ("manuscript", "manuscript"),
    ("map", "document"),
    ("newspaperArticle", "article"),
    ("patent", "patent"),
    ("podcast", "document"),
    ("preprint", "preprint"),
    ("presentation", "presentation"),
    ("radioBroadcast", "document"),
    ("report", "report"),
    ("standard", "report"),
    ("statute", "document"),
    ("thesis", "thesis"),
    ("tvBroadcast", "document"),
    ("videoRecording", "document"),
    ("webpage", "webpage"),
];

const FIELDS: [(&str, &str); 62] = [
    ("DOI", "DOI"),
    ("ISBN", "ISBN"),
    ("ISSN", "ISSN"),
    ("PMID", "PMID"),
    ("abstractNote", "abstract"),
    ("accessDate", "accessed"),
    ("archive", "archive"),
    ("archiveID", "number"),
    ("billNumber", "number"),
    ("blogTitle", "publication"),
    ("bookTitle", "publication"),
    ("callNumber", "callNumber"),
    ("caseName", "title"),
    ("citationKey", "citationKey"),
    ("codePages", "pages"),
    ("codeVolume", "volume"),
    ("company", "publisher"),
    ("date", "date"),
    ("dateDecided", "date"),
    ("dateEnacted", "date"),
    ("dictionaryTitle", "publication"),
    ("distributor", "publisher"),
    ("docketNumber", "number"),
    ("documentNumber", "number"),
    ("edition", "edition"),
    ("encyclopediaTitle", "publication"),
    ("episodeNumber", "number"),
    ("extra", "extra"),
    ("firstPage", "pages"),
    ("forumTitle", "publication"),
    ("identifier", "number"),
    ("institution", "institution"),
    ("issue", "issue"),
    ("issueDate", "date"),
    ("label", "publisher"),
    ("language", "language"),
    ("nameOfAct", "title"),
    ("network", "publisher"),
    ("number", "number"),
    ("pages", "pages"),
    ("patentNumber", "number"),
    ("place", "place"),
    ("proceedingsTitle", "publication"),
    ("programTitle", "publication"),
    ("publicLawNumber", "number"),
    ("publicationTitle", "publication"),
    ("publisher", "publisher"),
    ("reportNumber", "number"),
    ("reporterVolume", "volume"),
    ("repository", "publisher"),
    ("repositoryLocation", "place"),
    ("rights", "rights"),
    ("series", "series"),
    ("sessionTitle", "publication"),
    ("shortTitle", "shortTitle"),
    ("studio", "publisher"),
    ("subject", "title"),
    ("title", "title"),
    ("university", "institution"),
    ("url", "url"),
    ("volume", "volume"),
    ("websiteTitle", "publication"),
];

pub const DROPPED: [&str; 59] = [
    "PMCID",
    "applicationNumber",
    "archiveLocation",
    "artworkMedium",
    "artworkSize",
    "assignee",
    "audioFileType",
    "audioRecordingFormat",
    "code",
    "codeNumber",
    "committee",
    "conferenceName",
    "country",
    "court",
    "eventPlace",
    "filingDate",
    "format",
    "genre",
    "history",
    "interviewMedium",
    "issuingAuthority",
    "journalAbbreviation",
    "legalStatus",
    "legislativeBody",
    "letterType",
    "libraryCatalog",
    "manuscriptType",
    "mapType",
    "meetingName",
    "numPages",
    "numberOfVolumes",
    "organization",
    "originalDate",
    "originalPlace",
    "originalPublisher",
    "partNumber",
    "partTitle",
    "postType",
    "presentationType",
    "priorityDate",
    "priorityNumbers",
    "programmingLanguage",
    "references",
    "reportType",
    "reporter",
    "runningTime",
    "scale",
    "section",
    "seriesNumber",
    "seriesText",
    "seriesTitle",
    "session",
    "status",
    "system",
    "thesisType",
    "type",
    "versionNumber",
    "videoRecordingFormat",
    "websiteType",
];

const ROLES: [(&str, &str); 37] = [
    ("artist", "author"),
    ("attorneyAgent", "contributor"),
    ("author", "author"),
    ("bookAuthor", "contributor"),
    ("cartographer", "author"),
    ("castMember", "contributor"),
    ("chair", "contributor"),
    ("commenter", "contributor"),
    ("composer", "contributor"),
    ("contributor", "contributor"),
    ("cosponsor", "contributor"),
    ("counsel", "contributor"),
    ("creator", "author"),
    ("director", "author"),
    ("editor", "editor"),
    ("executiveProducer", "contributor"),
    ("guest", "contributor"),
    ("host", "contributor"),
    ("interviewee", "author"),
    ("interviewer", "contributor"),
    ("inventor", "author"),
    ("narrator", "contributor"),
    ("organizer", "contributor"),
    ("originalCreator", "contributor"),
    ("performer", "author"),
    ("podcaster", "author"),
    ("presenter", "author"),
    ("producer", "contributor"),
    ("programmer", "author"),
    ("recipient", "contributor"),
    ("reviewedAuthor", "contributor"),
    ("scriptwriter", "contributor"),
    ("seriesCreator", "contributor"),
    ("seriesEditor", "editor"),
    ("sponsor", "author"),
    ("translator", "translator"),
    ("wordsBy", "contributor"),
];

struct Shape {
    ours: &'static str,
    theirs: &'static str,
    author: &'static str,
    fields: &'static [(&'static str, &'static str)],
}

const SHAPES: [Shape; 14] = [
    Shape {
        ours: "article",
        theirs: "journalArticle",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISSN", "ISSN"),
            ("PMID", "PMID"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("issue", "issue"),
            ("language", "language"),
            ("pages", "pages"),
            ("place", "place"),
            ("publication", "publicationTitle"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
            ("volume", "volume"),
        ],
    },
    Shape {
        ours: "book",
        theirs: "book",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("ISSN", "ISSN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("edition", "edition"),
            ("extra", "extra"),
            ("language", "language"),
            ("place", "place"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
            ("volume", "volume"),
        ],
    },
    Shape {
        ours: "chapter",
        theirs: "bookSection",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("ISSN", "ISSN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("edition", "edition"),
            ("extra", "extra"),
            ("language", "language"),
            ("pages", "pages"),
            ("place", "place"),
            ("publication", "bookTitle"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
            ("volume", "volume"),
        ],
    },
    Shape {
        ours: "conference",
        theirs: "conferencePaper",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("ISSN", "ISSN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("issue", "issue"),
            ("language", "language"),
            ("pages", "pages"),
            ("place", "place"),
            ("publication", "proceedingsTitle"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
            ("volume", "volume"),
        ],
    },
    Shape {
        ours: "dataset",
        theirs: "dataset",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("language", "language"),
            ("number", "identifier"),
            ("place", "repositoryLocation"),
            ("publisher", "repository"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "document",
        theirs: "document",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("language", "language"),
            ("place", "place"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "manuscript",
        theirs: "manuscript",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("institution", "institution"),
            ("language", "language"),
            ("number", "number"),
            ("place", "place"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "patent",
        theirs: "patent",
        author: "inventor",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("citationKey", "citationKey"),
            ("date", "issueDate"),
            ("extra", "extra"),
            ("language", "language"),
            ("number", "patentNumber"),
            ("pages", "pages"),
            ("place", "place"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "preprint",
        theirs: "preprint",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("language", "language"),
            ("number", "archiveID"),
            ("place", "place"),
            ("publisher", "repository"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "presentation",
        theirs: "presentation",
        author: "presenter",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("language", "language"),
            ("place", "place"),
            ("publication", "sessionTitle"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "report",
        theirs: "report",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("ISSN", "ISSN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("institution", "institution"),
            ("language", "language"),
            ("number", "reportNumber"),
            ("pages", "pages"),
            ("place", "place"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "software",
        theirs: "computerProgram",
        author: "programmer",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("place", "place"),
            ("publisher", "company"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "thesis",
        theirs: "thesis",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("ISBN", "ISBN"),
            ("ISSN", "ISSN"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("archive", "archive"),
            ("callNumber", "callNumber"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("institution", "university"),
            ("language", "language"),
            ("place", "place"),
            ("rights", "rights"),
            ("series", "series"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
    Shape {
        ours: "webpage",
        theirs: "webpage",
        author: "author",
        fields: &[
            ("DOI", "DOI"),
            ("abstract", "abstractNote"),
            ("accessed", "accessDate"),
            ("citationKey", "citationKey"),
            ("date", "date"),
            ("extra", "extra"),
            ("language", "language"),
            ("place", "place"),
            ("publication", "websiteTitle"),
            ("publisher", "publisher"),
            ("rights", "rights"),
            ("shortTitle", "shortTitle"),
            ("title", "title"),
            ("url", "url"),
        ],
    },
];

#[cfg(test)]
mod tests {
    use serde_json::{json, Value as Json};

    use super::*;

    fn parsed(answer: &Json) -> Result<Json, Refusal> {
        let items = parse(answer.to_string().as_bytes())?;
        Ok(serde_json::from_str(&super::answer(items)).expect("an answer in JSON"))
    }

    fn refused(answer: &Json) -> Refusal {
        parsed(answer).expect_err("a refusal")
    }

    #[test]
    fn an_article_with_a_note_becomes_values_of_item_create() {
        let answer = json!([
            {
                "key": "AAAA1111",
                "version": 0,
                "itemType": "journalArticle",
                "creators": [
                    {"firstName": "Jane", "lastName": "Doe", "creatorType": "author"},
                    {"name": "Example Consortium", "creatorType": "editor"},
                    {"firstName": "Pat", "lastName": "", "creatorType": "reviewedAuthor"}
                ],
                "tags": [{"tag": "first tag", "type": 1}, {"tag": "second tag"}, {"tag": "first tag"}],
                "title": "A made-up title",
                "pages": "10-20",
                "DOI": "10.1234/example.5678",
                "abstractNote": "An abstract.",
                "journalAbbreviation": "J. Ex.",
                "libraryCatalog": "Example",
                "accessDate": "2020-01-02T03:04:05Z",
                "shortTitle": "",
                "publicationTitle": "Journal of Examples"
            },
            {"itemType": "note", "parentItem": "AAAA1111", "note": "<p>A note</p>"}
        ]);
        assert_eq!(
            parsed(&answer),
            Ok(json!({"items": [{
                "values": {
                    "type": "article",
                    "title": "A made-up title",
                    "pages": "10-20",
                    "DOI": "10.1234/example.5678",
                    "abstract": "An abstract.",
                    "accessed": "2020-01-02T03:04:05Z",
                    "publication": "Journal of Examples",
                    "creators": [
                        {"role": "author", "family": "Doe", "given": "Jane"},
                        {"role": "editor", "name": "Example Consortium"},
                        {"role": "contributor", "name": "Pat"}
                    ]
                },
                "tags": ["first tag", "second tag"],
                "notes": ["<p>A note</p>"]
            }], "dropped": {"fields": ["journalAbbreviation", "libraryCatalog"], "files": 0}}))
        );
    }

    #[test]
    fn a_field_without_a_counterpart_is_named_once_and_files_are_counted() {
        let answer = json!([
            {"itemType": "book", "title": "A", "numPages": "12", "attachments": 2},
            {"itemType": "map", "title": "B", "scale": "1:100", "mapType": "", "attachments": 0},
            {"itemType": "book", "title": "C", "numPages": "34", "attachments": 1}
        ]);
        assert_eq!(
            parsed(&answer).expect("an answer")["dropped"],
            json!({"fields": ["numPages", "scale"], "files": 3})
        );
        let most = json!([
            {"itemType": "book", "attachments": u32::MAX},
            {"itemType": "book", "attachments": u32::MAX}
        ]);
        assert_eq!(
            parsed(&most).expect("an answer")["dropped"]["files"],
            json!(u32::MAX)
        );
        for files in [
            json!(-1),
            json!(1.5),
            json!("1"),
            json!([{"title": "x"}]),
            json!(1_u64 << 32),
        ] {
            let answer = json!([{"itemType": "book", "attachments": files}]);
            assert_eq!(refused(&answer), Refusal::Shape, "{answer}");
        }
        let every: serde_json::Map<String, Json> = DROPPED
            .iter()
            .map(|name| ((*name).to_owned(), json!("a value")))
            .chain([("itemType".to_owned(), json!("document"))])
            .collect();
        assert_eq!(
            parsed(&json!([every])).expect("an answer")["dropped"]["fields"],
            json!(DROPPED.as_slice())
        );
    }

    #[test]
    fn a_name_of_another_type_maps_to_the_same_field() {
        let answer = json!([
            {"itemType": "thesis", "title": "T", "university": "Example University"},
            {"itemType": "film", "title": "F", "distributor": "Example Films",
             "creators": [{"firstName": "A", "lastName": "B", "creatorType": "director"}]},
            {"itemType": "bookSection", "bookTitle": "A book"},
            {"itemType": "patent", "patentNumber": "7", "issueDate": "2001"}
        ]);
        assert_eq!(
            parsed(&answer),
            Ok(json!({"items": [
                {"values": {"type": "thesis", "title": "T", "institution": "Example University"},
                 "tags": [], "notes": []},
                {"values": {"type": "document", "title": "F", "publisher": "Example Films",
                            "creators": [{"role": "author", "family": "B", "given": "A"}]},
                 "tags": [], "notes": []},
                {"values": {"type": "chapter", "publication": "A book"}, "tags": [], "notes": []},
                {"values": {"type": "patent", "number": "7", "date": "2001"},
                 "tags": [], "notes": []}
            ], "dropped": {"fields": [], "files": 0}}))
        );
    }

    #[test]
    fn an_answer_that_is_no_json_or_has_another_shape_is_refused() {
        assert_eq!(parse(b"<html>").err(), Some(Refusal::Json));
        assert_eq!(
            parse(b"[{\"itemType\": \"book\"}").err(),
            Some(Refusal::Json)
        );
        assert_eq!(parse(b"").err(), Some(Refusal::Json));
        for answer in [
            json!({"itemType": "book"}),
            json!("book"),
            json!([["book"]]),
            json!([{"title": "No type"}]),
            json!([{"itemType": "book", "title": 7}]),
            json!([{"itemType": "book", "title": ["A"]}]),
            json!([{"itemType": "book", "title": null}]),
            json!([{"itemType": "book", "title": {"en": "A"}}]),
            json!([{"itemType": "book", "creators": {"lastName": "Doe"}}]),
            json!([{"itemType": "book", "creators": [{"lastName": "Doe"}]}]),
            json!([{"itemType": "book",
                    "creators": [{"lastName": "Doe", "creatorType": "author", "url": "x"}]}]),
            json!([{"itemType": "book",
                    "creators": [{"lastName": "Doe", "name": "Doe", "creatorType": "author"}]}]),
            json!([{"itemType": "book", "tags": ["plain"]}]),
            json!([{"itemType": "book", "tags": [{"tag": "a\nb"}]}]),
            json!([{"itemType": "book", "tags": [{"tag": ""}]}]),
            json!([{"itemType": "book", "version": "0"}]),
            json!([{"itemType": "book", "note": "<p>x</p>"}]),
            json!([{"itemType": "book", "parentItem": "AAAA1111"}]),
            json!([{"itemType": "note", "parentItem": "AAAA1111", "note": "<p>x</p>"}]),
            json!([{"itemType": "note", "note": "<p>x</p>"}]),
            json!([{"itemType": "book", "key": "K"}, {"itemType": "book", "key": "K"}]),
            json!([{"itemType": "report", "institution": "A", "university": "B"}]),
        ] {
            assert_eq!(refused(&answer), Refusal::Shape, "{answer}");
        }
        let twice = br#"[{"itemType": "book", "itemType": "thesis"}]"#;
        assert_eq!(parse(twice).err(), Some(Refusal::Shape));
    }

    #[test]
    fn a_name_that_the_mapping_lacks_is_refused() {
        for (answer, refusal) in [
            (
                json!([{"itemType": "book", "homepage": "x"}]),
                Refusal::Field,
            ),
            (
                json!([{"itemType": "book", "collections": "x"}]),
                Refusal::Field,
            ),
            (
                json!([{"itemType": "hologram", "title": "x"}]),
                Refusal::Type,
            ),
            (
                json!([{"itemType": "attachment", "title": "x"}]),
                Refusal::Type,
            ),
            (json!([{"itemType": "Book"}]), Refusal::Type),
            (
                json!([{"itemType": "book",
                        "creators": [{"lastName": "Doe", "creatorType": "ghost"}]}]),
                Refusal::Type,
            ),
        ] {
            assert_eq!(refused(&answer), refusal, "{answer}");
        }
    }

    #[test]
    fn a_value_over_a_limit_of_item_create_is_refused() {
        let creators = |count: usize| -> Vec<Json> {
            (0..count)
                .map(|_| json!({"lastName": "D", "creatorType": "author"}))
                .collect()
        };
        for answer in [
            json!([{"itemType": "book", "title": "a".repeat(64 * 1024 + 1)}]),
            json!([{"itemType": "book", "creators": creators(5001)}]),
            json!([{"itemType": "book", "tags": [{"tag": "a".repeat(1025)}]}]),
            json!([{"itemType": "book", "key": "K"},
                   {"itemType": "note", "parentItem": "K", "note": "a".repeat(2 * 1024 * 1024 + 1)}]),
        ] {
            assert_eq!(refused(&answer), Refusal::Limit);
        }
        for answer in [
            json!([{"itemType": "book", "title": "a".repeat(64 * 1024)}]),
            json!([{"itemType": "book", "creators": creators(5000)}]),
            json!([{"itemType": "book", "tags": [{"tag": "a".repeat(1024)}]}]),
        ] {
            assert!(parsed(&answer).is_ok());
        }
        let most: Vec<(&str, String)> = FIELDS
            .iter()
            .filter(|(theirs, ours)| theirs == ours || *theirs == "abstractNote")
            .map(|(theirs, _)| (*theirs, "a".repeat(64 * 1024)))
            .collect();
        assert!(most.len() * 64 * 1024 < MAX_COMMAND_BYTES);
        let mut heavy = serde_json::Map::new();
        heavy.insert("itemType".to_owned(), json!("document"));
        for (name, text) in most {
            heavy.insert(name.to_owned(), json!(text));
        }
        let people: Vec<Json> = (0..4096)
            .map(|_| json!({"name": "a".repeat(122), "creatorType": "author"}))
            .collect();
        heavy.insert("creators".to_owned(), json!(people));
        assert_eq!(refused(&json!([heavy])), Refusal::Limit);
    }

    #[test]
    fn an_answer_with_more_entries_than_the_limit_is_refused() {
        let entries =
            |count: usize| format!("[{}]", vec![r#"{"itemType":"book"}"#; count].join(","));
        assert_eq!(
            parse(entries(ANSWER_ENTRIES + 1).as_bytes()).err(),
            Some(Refusal::Size)
        );
        assert_eq!(
            parse(entries(ANSWER_ENTRIES).as_bytes()).map(|found| found.items.len()),
            Ok(ANSWER_ENTRIES)
        );
        let tags = format!(
            r#"[{{"itemType":"book","tags":[{}]}}]"#,
            vec![r#"{"tag":"t"}"#; ANSWER_ENTRIES].join(",")
        );
        assert_eq!(parse(tags.as_bytes()).err(), Some(Refusal::Size));
    }

    #[test]
    fn every_name_of_the_tables_is_a_name_of_the_schema() {
        for (theirs, ours) in ITEM_TYPES {
            assert!(schema::ITEM_TYPES.contains(&ours), "{theirs}");
        }
        for (theirs, ours) in FIELDS {
            assert!(schema::form(Kind::Item, ours).is_some(), "{theirs}");
            assert!(!DROPPED.contains(&theirs), "{theirs}");
        }
        for (theirs, ours) in ROLES {
            assert!(schema::CREATOR_ROLES.contains(&ours), "{theirs}");
        }
        let shaped: Vec<&str> = SHAPES.iter().map(|shape| shape.ours).collect();
        assert_eq!(shaped, schema::ITEM_TYPES);
        assert_eq!(SHAPES[DOCUMENT].ours, "document");
        for shape in &SHAPES {
            assert_eq!(named(&ITEM_TYPES, shape.theirs), Some(shape.ours));
            assert_eq!(named(&ROLES, shape.author), Some("author"));
            for (ours, theirs) in shape.fields {
                assert_eq!(
                    named(&FIELDS, theirs),
                    Some(*ours),
                    "{} {theirs}",
                    shape.ours
                );
            }
        }
    }

    fn cells(pairs: &[(&str, Json)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(field, value)| ((*field).to_owned(), value.to_string()))
            .collect()
    }

    fn exported(items: &[Vec<(String, String)>]) -> Json {
        serde_json::from_str(&export(items)).expect("items in JSON")
    }

    #[test]
    fn an_export_sends_the_names_that_the_type_has_in_zotero() {
        let items = [
            cells(&[
                ("type", json!("thesis")),
                ("title", json!("T")),
                ("institution", json!("Example University")),
                ("publisher", json!("Not a field of a thesis")),
                ("issue", json!("9")),
                (
                    "creators",
                    json!([{"role": "author", "family": "Doe", "given": "Jane"},
                                    {"role": "editor", "name": "Example Consortium"},
                                    {"role": "translator", "family": "Roe"}]),
                ),
                ("tag:kept", json!(true)),
                ("tag:removed", json!(false)),
                ("trashed", json!(true)),
                ("purged", json!(false)),
                (
                    "collection:00000000-0000-7000-8000-000000000001",
                    json!(true),
                ),
            ]),
            cells(&[
                ("type", json!("chapter")),
                ("publication", json!("A book")),
                ("title", json!("")),
            ]),
            cells(&[
                ("type", json!("patent")),
                ("number", json!("7")),
                (
                    "creators",
                    json!([{"role": "author", "name": "An inventor"}]),
                ),
            ]),
            cells(&[("title", json!("No type"))]),
        ];
        assert_eq!(
            exported(&items),
            json!([
                {"itemType": "thesis", "title": "T", "university": "Example University",
                 "creators": [
                     {"creatorType": "author", "lastName": "Doe", "firstName": "Jane"},
                     {"creatorType": "editor", "name": "Example Consortium"},
                     {"creatorType": "translator", "lastName": "Roe", "firstName": ""}
                 ],
                 "tags": [{"tag": "kept"}]},
                {"itemType": "bookSection", "bookTitle": "A book", "creators": [], "tags": []},
                {"itemType": "patent", "patentNumber": "7",
                 "creators": [{"creatorType": "inventor", "name": "An inventor"}], "tags": []},
                {"itemType": "document", "title": "No type", "creators": [], "tags": []}
            ])
        );
    }

    #[test]
    fn what_an_export_sends_is_what_a_conversion_reads_back() {
        let item = cells(&[
            ("type", json!("report")),
            ("title", json!("R")),
            ("number", json!("42")),
            ("institution", json!("Example Institute")),
            (
                "creators",
                json!([{"role": "author", "family": "Doe", "given": "Jane"}]),
            ),
            ("tag:t", json!(true)),
        ]);
        assert_eq!(
            parsed(&exported(&[item])),
            Ok(json!({"items": [{
                "values": {"type": "report", "number": "42", "institution": "Example Institute",
                           "title": "R",
                           "creators": [{"role": "author", "family": "Doe", "given": "Jane"}]},
                "tags": ["t"],
                "notes": []
            }], "dropped": {"fields": [], "files": 0}}))
        );
    }
}
