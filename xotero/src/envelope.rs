//! Upstream object envelopes: the `{key, version, library, links, meta, data}`
//! wrapper dataserver puts around each object in a JSON listing.

use serde_json::{json, Map, Value};
use xotero_model::metadata::SCHEMA;

#[derive(Clone, Copy)]
pub struct LinkBases<'a> {
    pub api: &'a str,
    pub web: &'a str,
}

impl LinkBases<'_> {
    pub fn alternate(self, path: &str) -> Value {
        json!({"href": format!("{}/library{path}", self.web), "type": "text/html"})
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LibraryKind {
    User,
    Group,
}

#[derive(Debug, Clone)]
pub struct Library {
    pub kind: LibraryKind,
    pub id: i64,
    pub name: String,
}

impl Library {
    fn path(&self) -> String {
        let prefix = match self.kind {
            LibraryKind::User => "users",
            LibraryKind::Group => "groups",
        };
        format!("/{prefix}/{}", self.id)
    }

    pub fn json(&self, bases: LinkBases<'_>) -> Value {
        let kind = match self.kind {
            LibraryKind::User => "user",
            LibraryKind::Group => "group",
        };
        json!({
            "type": kind,
            "id": self.id,
            "name": self.name,
            "links": {"alternate": bases.alternate(&self.path())},
        })
    }

    pub fn objects_url(&self, base: &str, objects: &str) -> String {
        format!("{base}{}/{objects}", self.path())
    }

    fn object_links(
        &self,
        bases: LinkBases<'_>,
        objects: &str,
        data: &Value,
        parent_field: &str,
    ) -> Map<String, Value> {
        let key = data["key"].as_str().unwrap_or_default();
        let path = self.path();
        let url = format!("{}{path}/{objects}", bases.api);
        let mut links = Map::new();
        links.insert("self".into(), json_link(format!("{url}/{key}")));
        let view = if objects == "items" && is_trashed(data) {
            "trash/items"
        } else {
            objects
        };
        let parent = data[parent_field].as_str().filter(|p| !p.is_empty());
        let target = match (data["itemType"].as_str(), parent) {
            (Some("annotation"), Some(pdf)) => format!("{path}/{view}/{pdf}/annotations/{key}"),
            _ => format!("{path}/{view}/{key}"),
        };
        links.insert("alternate".into(), bases.alternate(&target));
        if let Some(parent) = parent {
            links.insert("up".into(), json_link(format!("{url}/{parent}")));
        }
        links
    }
}

pub fn is_trashed(data: &Value) -> bool {
    let flag = &data["deleted"];
    flag == true || flag == 1 || matches!(flag.as_str(), Some("1" | "true"))
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Children {
    pub notes: i64,
    pub attachments: i64,
    pub annotations: i64,
}

pub struct BestAttachment {
    pub key: String,
    pub content_type: Option<String>,
    pub size: Option<i64>,
}

impl BestAttachment {
    pub fn insert_link(&self, library: &Library, base: &str, item: &mut Value) {
        let mut link = json_link(library.objects_url(base, &format!("items/{}", self.key)));
        if let Some(mime) = self.content_type.as_deref().filter(|mime| !mime.is_empty()) {
            link["attachmentType"] = mime.into();
        }
        if let Some(size) = self.size.filter(|size| *size > 0) {
            link["attachmentSize"] = size.into();
        }
        item["links"]["attachment"] = link;
    }
}

pub struct AttachmentFile {
    pub filename: String,
    pub filesize: i64,
    pub compressed: bool,
}

impl AttachmentFile {
    pub fn insert_enclosure(&self, library: &Library, base: &str, item: &mut Value) {
        let mut link = Map::new();
        if let Some(mime) = item["data"]["contentType"]
            .as_str()
            .filter(|mime| !mime.is_empty())
        {
            link.insert("type".into(), mime.into());
        }
        let key = item["key"].as_str().expect("object key is a string");
        let href = library.objects_url(base, &format!("items/{key}/file"));
        link.insert("href".into(), href.into());
        if !self.compressed {
            if !self.filename.is_empty() {
                link.insert("title".into(), self.filename.as_str().into());
            }
            link.insert("length".into(), self.filesize.into());
        }
        item["links"]["enclosure"] = Value::Object(link);
    }
}

fn json_link(href: String) -> Value {
    json!({"href": href, "type": "application/json"})
}

#[derive(Debug, Default)]
pub struct ItemAuthors {
    pub creator: Option<(i64, String, String)>,
    pub editor: Option<(i64, String, String)>,
}

pub fn item(
    library: &Library,
    bases: LinkBases<'_>,
    version: i64,
    data: Value,
    children: Children,
    can_read_notes: bool,
    authors: ItemAuthors,
) -> Value {
    let field = |name: &str| data.get(name).and_then(Value::as_str).unwrap_or("");
    let key = field("key").to_string();
    let item_type = field("itemType");
    let links = library.object_links(bases, "items", &data, "parentItem");

    let mut meta = Map::new();
    if library.kind == LibraryKind::Group {
        for (field, user) in [
            ("createdByUser", authors.creator),
            ("lastModifiedByUser", authors.editor),
        ] {
            if let Some((id, username, name)) = user {
                meta.insert(
                    field.into(),
                    json!({
                        "id": id, "username": username, "name": name,
                        "links": {"alternate": bases.alternate(&format!("/users/{id}"))},
                    }),
                );
            }
        }
    }
    match item_type {
        "note" => {
            meta.insert("numChildren".into(), children.attachments.into());
        }
        "attachment" if field("contentType") == "application/pdf" && can_read_notes => {
            meta.insert("numChildren".into(), children.annotations.into());
        }
        "attachment" | "annotation" => {}
        _ => {
            let summary = creator_summary(&data, SCHEMA.primary_creator_type(item_type));
            if !summary.is_empty() {
                meta.insert("creatorSummary".into(), summary.into());
            }
            if let Some(date) = parsed_date(field("date")) {
                meta.insert("parsedDate".into(), date.into());
            }
            let notes = if can_read_notes { children.notes } else { 0 };
            meta.insert("numChildren".into(), (notes + children.attachments).into());
        }
    }

    json!({
        "key": key,
        "version": version,
        "library": library.json(bases),
        "links": links,
        "meta": meta,
        "data": data,
    })
}

pub fn publication(value: &mut Value, library: &Library, bases: LinkBases<'_>) {
    let data = value["data"]
        .as_object_mut()
        .expect("a listed publication has object data");
    for field in [
        "deleted",
        "inPublications",
        "tags",
        "collections",
        "relations",
        "dateAdded",
        "dateModified",
    ] {
        data.shift_remove(field);
    }
    value["links"] = Value::Object(library.object_links(
        bases,
        "publications/items",
        &value["data"],
        "parentItem",
    ));
}

/// Upstream `Zotero_Collection::toResponseJSON`: subcollection and
/// non-trashed item counts in `meta`.
pub fn collection(
    library: &Library,
    bases: LinkBases<'_>,
    version: i64,
    data: Value,
    num_collections: i64,
    num_items: i64,
) -> Value {
    let links = library.object_links(bases, "collections", &data, "parentCollection");
    json!({
        "key": data.get("key").cloned().unwrap_or_default(),
        "version": version,
        "library": library.json(bases),
        "links": links,
        "meta": {"numCollections": num_collections, "numItems": num_items},
        "data": data,
    })
}

/// Upstream `Zotero_Search::toResponseJSON`: no `meta`.
pub fn search(library: &Library, bases: LinkBases<'_>, version: i64, data: Value) -> Value {
    let url = library.objects_url(bases.api, "searches");
    let key = data["key"].as_str().unwrap_or_default();
    json!({
        "key": data.get("key").cloned().unwrap_or_default(),
        "version": version,
        "library": library.json(bases),
        "links": {"self": json_link(format!("{url}/{key}"))},
        "data": data,
    })
}

/// Upstream `getCreatorSummary`: the first creator type among primary, editor
/// and contributor that the item uses, summarized from up to three of them.
pub fn creator_summary(data: &Value, primary: Option<&str>) -> String {
    let creators = data
        .get("creators")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    // Single-field creators store their whole name in `name`.
    let last_name = |creator: &Value| {
        ["lastName", "name"]
            .iter()
            .find_map(|field| creator.get(*field).and_then(Value::as_str))
            .unwrap_or("")
            .to_string()
    };
    for creator_type in [primary, Some("editor"), Some("contributor")]
        .into_iter()
        .flatten()
    {
        let found: Vec<&Value> = creators
            .iter()
            .filter(|c| c.get("creatorType").and_then(Value::as_str) == Some(creator_type))
            .take(3)
            .collect();
        match found.as_slice() {
            [] => continue,
            [one] => return last_name(one),
            [a, b] => return format!("{} and {}", last_name(a), last_name(b)),
            [first, ..] => return format!("{} et al.", last_name(first)),
        }
    }
    String::new()
}

/// A run of digits split by one repeated separator, such as `2006-11-03` or
/// `11/03/2006`, as upstream's `slashRE` reads it.
fn numeric_parts(token: &str) -> Option<Vec<&str>> {
    let sep = token.chars().find(|c| matches!(c, '-' | '/' | '.'));
    let parts: Vec<&str> = match sep {
        Some(sep) => token.split(sep).collect(),
        None => vec![token],
    };
    let digits = |p: &&str| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit());
    let lengths_ok = match parts.as_slice() {
        [a] => a.len() <= 4,
        [a, b] => a.len() <= 4 && b.len() <= 2,
        [a, b, c] => a.len() <= 4 && b.len() <= 2 && c.len() <= 4,
        _ => false,
    };
    (lengths_ok && parts.iter().all(digits)).then_some(parts)
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

/// Upstream `strToDate` as (year, month, day), en-US. The numeric form is read
/// big-endian when its first part has 3–4 digits and month-first otherwise.
fn str_to_date(input: &str) -> (Option<u32>, Option<u32>, Option<u32>) {
    let text = input.split_whitespace().collect::<Vec<_>>().join(" ");
    let words: Vec<&str> = text
        .split(' ')
        .map(|w| w.trim_matches(|c: char| !c.is_ascii_alphanumeric()))
        .filter(|w| !w.is_empty())
        .collect();

    let numeric = words.iter().enumerate().find_map(|(i, word)| {
        let parts = numeric_parts(word)?;
        (parts.len() == 3 || (words.len() == 1 && text == *word)).then_some((i, parts))
    });
    let mut used = Vec::new();
    let (mut year, mut month, mut day) = (None, None, None);
    if let Some((i, parts)) = numeric {
        let num = |p: Option<&&str>| p.and_then(|p| p.parse::<u32>().ok());
        let (y, mut m, mut d) = if parts[0].len() >= 3 {
            (num(parts.first()), num(parts.get(1)), num(parts.get(2)))
        } else {
            (num(parts.get(2)), num(parts.first()), num(parts.get(1)))
        };
        if m.is_some_and(|m| m > 12) {
            std::mem::swap(&mut m, &mut d);
        }
        if m.is_none_or(|m| m <= 12) && d.is_none_or(|d| d <= 31) {
            used.push(i);
            (year, month, day) = (y, m, d);
        }
    }

    let unused = |used: &Vec<usize>| {
        words
            .iter()
            .enumerate()
            .filter(|(i, _)| !used.contains(i))
            .map(|(i, w)| (i, *w))
            .collect::<Vec<_>>()
    };
    if year.is_none() {
        if let Some((i, w)) = unused(&used)
            .into_iter()
            .find(|(_, w)| (3..=4).contains(&w.len()) && w.chars().all(|c| c.is_ascii_digit()))
        {
            used.push(i);
            year = w.parse().ok();
        }
    }
    if month.is_none() {
        if let Some((i, m)) = unused(&used).into_iter().find_map(|(i, w)| {
            let lower = w.to_ascii_lowercase();
            MONTHS
                .iter()
                .position(|m| lower.starts_with(m))
                .map(|m| (i, m as u32 + 1))
        }) {
            used.push(i);
            month = Some(m);
        }
    }
    if day.is_none() {
        day = unused(&used).into_iter().find_map(|(_, w)| {
            let digits = w.trim_end_matches(['s', 't', 'n', 'd', 'r', 'h']);
            let suffix = &w[digits.len()..];
            let ok = (1..=2).contains(&digits.len())
                && digits.chars().all(|c| c.is_ascii_digit())
                && ["", "st", "nd", "rd", "th"].contains(&suffix);
            ok.then(|| digits.parse::<u32>().ok())
                .flatten()
                .filter(|d| *d <= 31)
        });
    }
    (year, month, day)
}

/// Upstream `meta.parsedDate`: `strToMultipart`, then `sqlToISO8601`, which
/// drops the parts that are unknown. `None` without a year.
pub fn parsed_date(date: &str) -> Option<String> {
    let (year, month, day) = str_to_date(date);
    let year = year.filter(|y| (1..=9999).contains(y))?;
    let mut out = format!("{year:04}");
    if let Some(month) = month.filter(|m| (1..=12).contains(m)) {
        out.push_str(&format!("-{month:02}"));
        if let Some(day) = day.filter(|d| (1..=31).contains(d)) {
            out.push_str(&format!("-{day:02}"));
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASES: LinkBases = LinkBases {
        api: "B",
        web: "https://ui.example.test",
    };

    fn alice() -> Library {
        Library {
            kind: LibraryKind::User,
            id: 101,
            name: "Alice".into(),
        }
    }

    #[test]
    fn library_json_names_owner() {
        assert_eq!(
            alice().json(BASES),
            json!({"type": "user", "id": 101, "name": "Alice",
                "links": {"alternate": {"href": "https://ui.example.test/library/users/101", "type": "text/html"}}})
        );
        let group = Library {
            kind: LibraryKind::Group,
            id: 303,
            name: "Research group".into(),
        };
        assert_eq!(
            group.json(BASES),
            json!({"type": "group", "id": 303, "name": "Research group",
                "links": {"alternate": {"href": "https://ui.example.test/library/groups/303", "type": "text/html"}}})
        );
        assert_eq!(group.objects_url(BASES.api, "items"), "B/groups/303/items");
    }

    fn author(last: &str) -> serde_json::Value {
        json!({"creatorType": "author", "firstName": "X", "lastName": last})
    }

    #[test]
    fn creator_summary_follows_upstream() {
        let summary = |creators: serde_json::Value| {
            creator_summary(&json!({"creators": creators}), Some("author"))
        };
        assert_eq!(summary(json!([author("Lovelace")])), "Lovelace");
        assert_eq!(
            summary(json!([author("Turing"), author("Hopper")])),
            "Turing and Hopper"
        );
        assert_eq!(
            summary(json!([
                author("Knuth"),
                author("Dijkstra"),
                author("Hoare")
            ])),
            "Knuth et al."
        );
        assert_eq!(
            summary(json!([
                {"creatorType": "contributor", "lastName": "C"},
                {"creatorType": "editor", "lastName": "E"}
            ])),
            "E"
        );
        assert_eq!(
            summary(json!([{"creatorType": "author", "name": "ACM"}])),
            "ACM"
        );
        assert_eq!(summary(json!([])), "");
    }

    #[test]
    fn parsed_date_keeps_known_precision() {
        assert_eq!(parsed_date("1843").as_deref(), Some("1843"));
        assert_eq!(parsed_date("2006-11-03").as_deref(), Some("2006-11-03"));
        assert_eq!(parsed_date("2006-11").as_deref(), Some("2006-11"));
        assert_eq!(parsed_date("11/03/2006").as_deref(), Some("2006-11-03"));
        assert_eq!(
            parsed_date("November 3rd, 2006").as_deref(),
            Some("2006-11-03")
        );
        assert_eq!(parsed_date("March 1999").as_deref(), Some("1999-03"));
        assert_eq!(parsed_date("Summer 1990").as_deref(), Some("1990"));
        assert_eq!(parsed_date("circa 1990").as_deref(), Some("1990"));
        assert_eq!(parsed_date("no year here"), None);
        assert_eq!(parsed_date(""), None);
    }

    fn book(key: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut data = json!({
            "key": key, "version": 18, "itemType": "book", "title": "Private research",
            "creators": [{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}],
            "date": "1843",
        });
        data.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        data
    }

    #[test]
    fn regular_item_envelope() {
        let data = book("BQQK2222", json!({}));
        let children = Children {
            notes: 0,
            attachments: 1,
            annotations: 0,
        };
        let value = item(
            &alice(),
            BASES,
            18,
            data.clone(),
            children,
            true,
            Default::default(),
        );
        assert_eq!(
            value,
            json!({
                "key": "BQQK2222",
                "version": 18,
                "library": {"type": "user", "id": 101, "name": "Alice",
                "links": {"alternate": {"href": "https://ui.example.test/library/users/101", "type": "text/html"}}},
                "links": {
                    "self": {"href": "B/users/101/items/BQQK2222", "type": "application/json"},
                    "alternate": {"href": "https://ui.example.test/library/users/101/items/BQQK2222", "type": "text/html"},
                },
                "meta": {"creatorSummary": "Lovelace", "parsedDate": "1843", "numChildren": 1},
                "data": data,
            })
        );
        let keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["key", "version", "library", "links", "meta", "data"]);
    }

    #[test]
    fn regular_item_hides_notes_without_note_access() {
        let children = Children {
            notes: 2,
            attachments: 1,
            annotations: 0,
        };
        let value = item(
            &alice(),
            BASES,
            18,
            book("BQQK2222", json!({})),
            children,
            false,
            Default::default(),
        );
        assert_eq!(value["meta"]["numChildren"], 1);
        let value = item(
            &alice(),
            BASES,
            18,
            book("BQQK2222", json!({})),
            children,
            true,
            Default::default(),
        );
        assert_eq!(value["meta"]["numChildren"], 3);
    }

    #[test]
    fn child_item_envelope() {
        let data = json!({
            "key": "LINK2222", "version": 17, "itemType": "attachment",
            "linkMode": "linked_url", "parentItem": "BQQK2222", "contentType": "",
        });
        let value = item(
            &alice(),
            BASES,
            17,
            data,
            Children::default(),
            true,
            Default::default(),
        );
        assert_eq!(
            value["links"],
            json!({
                "self": {"href": "B/users/101/items/LINK2222", "type": "application/json"},
                "alternate": {"href": "https://ui.example.test/library/users/101/items/LINK2222", "type": "text/html"},
                "up": {"href": "B/users/101/items/BQQK2222", "type": "application/json"},
            })
        );
        assert_eq!(value["meta"], json!({}));
    }

    #[test]
    fn publication_exposes_bibliographic_fields_and_scoped_links() {
        let library = alice();
        let data = json!({
            "key": "BQQK2222", "itemType": "book", "title": "Article",
            "inPublications": true, "deleted": false, "collections": ["CQLL2222"],
            "tags": [], "relations": {}, "dateAdded": "2020", "dateModified": "2021",
        });
        let mut value = item(
            &library,
            BASES,
            18,
            data,
            Children::default(),
            true,
            Default::default(),
        );
        publication(&mut value, &library, BASES);
        assert_eq!(
            value["data"],
            json!({
                "key": "BQQK2222", "itemType": "book", "title": "Article",
            })
        );
        assert_eq!(
            value["links"],
            json!({
                "self": {"href": "B/users/101/publications/items/BQQK2222", "type": "application/json"},
                "alternate": {"href": "https://ui.example.test/library/users/101/publications/items/BQQK2222", "type": "text/html"}
            })
        );
    }

    #[test]
    fn notes_and_pdfs_count_their_children() {
        let note = json!({"key": "NOTE2222", "itemType": "note", "note": ""});
        let children = Children {
            notes: 0,
            attachments: 2,
            annotations: 0,
        };
        assert_eq!(
            item(&alice(), BASES, 1, note, children, true, Default::default())["meta"],
            json!({"numChildren": 2})
        );

        let pdf =
            json!({"key": "PDFA2222", "itemType": "attachment", "contentType": "application/pdf"});
        let children = Children {
            notes: 0,
            attachments: 0,
            annotations: 4,
        };
        assert_eq!(
            item(
                &alice(),
                BASES,
                1,
                pdf.clone(),
                children,
                true,
                Default::default()
            )["meta"],
            json!({"numChildren": 4})
        );
        assert_eq!(
            item(&alice(), BASES, 1, pdf, children, false, Default::default())["meta"],
            json!({})
        );
    }

    #[test]
    fn collection_envelope() {
        let data = json!({"key": "CQLS2222", "version": 15, "name": "Systems",
            "parentCollection": "CQLL2222", "relations": {}});
        let value = collection(&alice(), BASES, 15, data.clone(), 0, 0);
        assert_eq!(
            value,
            json!({
                "key": "CQLS2222",
                "version": 15,
                "library": {"type": "user", "id": 101, "name": "Alice",
                "links": {"alternate": {"href": "https://ui.example.test/library/users/101", "type": "text/html"}}},
                "links": {
                    "self": {"href": "B/users/101/collections/CQLS2222", "type": "application/json"},
                    "alternate": {"href": "https://ui.example.test/library/users/101/collections/CQLS2222", "type": "text/html"},
                    "up": {"href": "B/users/101/collections/CQLL2222", "type": "application/json"},
                },
                "meta": {"numCollections": 0, "numItems": 0},
                "data": data,
            })
        );
        let top = json!({"key": "CQLL2222", "name": "Research", "parentCollection": false});
        let value = collection(&alice(), BASES, 15, top, 1, 3);
        assert_eq!(value["meta"], json!({"numCollections": 1, "numItems": 3}));
        assert!(value["links"].get("up").is_none());
    }

    #[test]
    fn search_envelope_has_no_meta() {
        let data = json!({"key": "SRCH2222", "version": 16, "name": "Systems", "conditions": []});
        let value = search(&alice(), BASES, 16, data.clone());
        assert_eq!(
            value,
            json!({
                "key": "SRCH2222",
                "version": 16,
                "library": {"type": "user", "id": 101, "name": "Alice",
                "links": {"alternate": {"href": "https://ui.example.test/library/users/101", "type": "text/html"}}},
                "links": {"self": {"href": "B/users/101/searches/SRCH2222", "type": "application/json"}},
                "data": data,
            })
        );
    }
}
