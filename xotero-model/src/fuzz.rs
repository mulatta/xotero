use std::panic::{catch_unwind, AssertUnwindSafe};

use serde_json::{json, Map, Value};

use crate::collection::CollectionChange;
use crate::item::{Context, ItemChange, LibraryType};
use crate::item_type::ItemType;
use crate::key::ObjectKey;
use crate::property::LinkMode;
use crate::search::SearchChange;
use crate::validation::Rejection;

const SEEDS: [u64; 4] = [
    0x0000_0000_0000_0001,
    0x5eed_cafe_f00d_d00d,
    0x9e37_79b9_7f4a_7c15,
    0xdead_beef_0bad_f00d,
];
const ITERATIONS: usize = 1_000;
const MUTATE_PERCENT: u64 = 6;
const SELF: &str = "ITEMKEY2";
const NOW: &str = "2024-05-06T07:08:09Z";

const PIECES: &[&str] = &[
    "Title",
    "a",
    "0",
    "1",
    "x/y",
    "&amp;",
    "<p>",
    " ",
    "\t",
    "\n",
    "\r",
    "\0",
    "\u{b}",
    "\u{c}",
    "\u{85}",
    "\u{a0}",
    "\u{200b}",
    "\u{2028}",
    "\u{3000}",
    "\u{feff}",
    "e\u{301}",
    "\u{e9}",
    "\u{301}",
    "\u{344}",
    "\u{212b}",
    "\u{1e9b}\u{323}",
    "\u{f900}",
    "\u{fb2c}",
    "\u{d7ff}",
    "\u{e000}",
    "\u{fffd}",
    "\u{ffff}",
    "\u{10000}",
    "\u{10ffff}",
    "\u{1f600}",
];
const LIMITS: &[usize] = &[25, 26, 50, 51, 255, 256, 7_500, 7_501, 65_535, 65_536];
const UNITS: &[&str] = &["a", "\u{e9}", "e\u{301}", "\u{fb2c}", "\u{1f600}", " "];
const PARENTS: &[&str] = &["PARENT22", "ABCD2345", "PARENT22", "ABCD2345", SELF];
const ANNOTATION_TYPES: &[&str] = &[
    "highlight",
    "underline",
    "note",
    "image",
    "ink",
    "text",
    "bogus",
];
const ITEM_PREDICATES: &[&str] = &[
    "owl:sameAs",
    "dc:relation",
    "dc:replaces",
    "mendeleyDB:fileHash",
    "mendeleyDB:documentUUID",
    "bogus:predicate",
];
const COLLECTION_PREDICATES: &[&str] = &[
    "owl:sameAs",
    "mendeleyDB:remoteFolderUUID",
    "bogus:predicate",
];
const CONDITIONS: &[&str] = &[
    "title",
    "tag",
    "creator",
    "collection",
    "dateAdded",
    "joinMode",
    "title/0",
    "tag/regexp",
    "fulltextContent/phraseBinary",
    "a/b/c",
    "/lead",
    "trail/",
    "first\nsecond/mode",
    "0",
];
const OPERATORS: &[&str] = &["is", "isNot", "contains", "doesNotContain", "isLessThan"];

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }

    fn text(&mut self) -> String {
        if self.chance(4) {
            return self.long();
        }
        let mut text = String::from(*self.pick(&["Title", "Ada", "Example", "x"]));
        for _ in 0..self.below(4) {
            let piece = *self.pick(PIECES);
            match self.below(3) {
                0 => text.insert_str(0, piece),
                _ => text.push_str(piece),
            }
        }
        text
    }

    fn long(&mut self) -> String {
        let limit = *self.pick(LIMITS);
        let unit = *self.pick(UNITS);
        let by_bytes = self.chance(50);
        let mut text = String::new();
        let mut chars = 0;
        loop {
            let size = if by_bytes {
                text.len() + unit.len()
            } else {
                chars + unit.chars().count()
            };
            if size > limit {
                break;
            }
            text.push_str(unit);
            chars += unit.chars().count();
        }
        let size = if by_bytes { text.len() } else { chars };
        text.extend(std::iter::repeat_n('a', limit - size));
        match self.below(4) {
            0 => format!(" {text}"),
            1 => format!("{text}\n"),
            _ => text,
        }
    }

    fn hostile(&mut self, good: Value) -> Value {
        match self.below(16) {
            0 => Value::Null,
            1 => json!(false),
            2 => json!(true),
            3 => json!(0),
            4 => json!(23_456_789),
            5 => json!(-1.5),
            6 => json!(1e300),
            7 => json!(u64::MAX),
            8 => json!(""),
            9 => json!("0"),
            10 => self.text().into(),
            11 => self.long().into(),
            12 => json!([]),
            13 => json!([good]),
            14 => json!([[good]]),
            _ => json!({ "a": good }),
        }
    }

    fn vary_pick<T: Clone + Into<Value>>(&mut self, items: &[T]) -> Value {
        let good = self.pick(items).clone();
        self.vary(good)
    }

    fn vary(&mut self, good: impl Into<Value>) -> Value {
        let good = good.into();
        if self.chance(MUTATE_PERCENT) {
            self.hostile(good)
        } else {
            good
        }
    }

    fn key(&mut self) -> String {
        ObjectKey::from_random(self.next().to_le_bytes())
            .as_str()
            .to_owned()
    }

    fn parent(&mut self) -> Value {
        match self.below(10) {
            0 => json!(false),
            1 => json!(23_456_789),
            2 => json!("abc"),
            3 => Value::Null,
            _ => json!(*self.pick(PARENTS)),
        }
    }

    fn date(&mut self) -> Value {
        self.vary_pick(&[
            "2020-01-01T10:11:12Z",
            "2020-01-01 10:11:12",
            "2020-01-01T10:11:12+09:30",
            "2020-01-01T10:11:12-0500",
            "2020-01-01 10:11:12\n",
            "2020-02-29T23:59:59Z",
            "2021-02-29T00:00:00Z",
            "2020-01-01",
            "bad",
        ])
    }

    fn access_date(&mut self) -> Value {
        if self.chance(5) {
            return json!(true);
        }
        self.vary_pick(&[
            "CURRENT_TIMESTAMP",
            "2020-01-01",
            "2020-01-01\n",
            "-2020-01-01",
            "2020-12-31 23:59:59",
            "2020-02-31",
            "2020-02-31 10:00:00",
            "2020-13-01",
            "2020-01-01T10:11:12Z",
            "2020-01-01T10:11:12+0100",
            "",
        ])
    }

    fn tags(&mut self) -> Value {
        let tags = (0..self.below(4))
            .map(|_| {
                let mut tag = Map::new();
                if !self.chance(3) {
                    let name = self.text();
                    tag.insert("tag".into(), self.vary(name));
                }
                match self.below(8) {
                    0 => {
                        tag.insert("type".into(), json!(1));
                    }
                    1 => {
                        tag.insert("type".into(), self.vary_pick(&["1", "1e3", " 2 ", "0"]));
                    }
                    2 if self.chance(20) => {
                        tag.insert("bogus".into(), json!(1));
                    }
                    _ => {}
                }
                self.vary(Value::Object(tag))
            })
            .collect();
        self.vary(Value::Array(tags))
    }

    fn collections(&mut self) -> Value {
        let keys = (0..self.below(3))
            .map(|_| {
                let key = self.key();
                self.vary(key)
            })
            .collect();
        self.vary(Value::Array(keys))
    }

    fn relations(&mut self, predicates: &[&str], objects: &str) -> Value {
        let mut relations = Map::new();
        for _ in 0..self.below(3) {
            let predicate = *self.pick(predicates);
            let uri = |rng: &mut Self| {
                let library = *rng.pick(&["users/1", "groups/22", "users/1/publications"]);
                let key = rng.key();
                rng.vary(format!("http://zotero.org/{library}/{objects}/{key}"))
            };
            let object = match self.below(4) {
                0 => {
                    let first = uri(self);
                    json!([first.clone(), first])
                }
                1 => json!([uri(self), uri(self)]),
                _ => uri(self),
            };
            // The dataserver skips a scalar URI object and stores it as text that is no URI.
            let external = predicate.starts_with("mendeleyDB:");
            let object = match object {
                Value::Null | Value::Bool(_) | Value::Number(_) if !external => json!([object]),
                object => object,
            };
            relations.insert(predicate.into(), object);
        }
        self.vary(Value::Object(relations))
    }

    fn creators(&mut self, item_type: ItemType) -> Value {
        let creators = (0..self.below(4))
            .map(|_| {
                let types = item_type.creator_types();
                let kind = match self.below(8) {
                    0 => "author",
                    1 => "bogus",
                    _ if types.is_empty() => "author",
                    _ => self.pick(types).name(),
                };
                let mut creator = Map::new();
                creator.insert("creatorType".into(), self.vary(kind));
                let mut name = |rng: &mut Self, field: &str| {
                    let text = rng.text();
                    creator.insert(field.into(), rng.vary(text));
                };
                match self.below(10) {
                    0..=3 => name(self, "name"),
                    4..=7 => {
                        name(self, "firstName");
                        name(self, "lastName");
                    }
                    8 => name(self, "lastName"),
                    _ => {
                        name(self, "name");
                        name(self, "lastName");
                    }
                }
                Value::Object(creator)
            })
            .collect();
        self.vary(Value::Array(creators))
    }

    fn item_type(&mut self) -> ItemType {
        match self.below(20) {
            0..=4 => ItemType::Attachment,
            5..=8 => ItemType::Annotation,
            9..=11 => ItemType::Note,
            _ => *self.pick(ItemType::ALL),
        }
    }

    fn item(&mut self, item_type: ItemType) -> Map<String, Value> {
        let mut item = Map::new();
        let name = if self.chance(2) {
            "bogusType"
        } else {
            item_type.name()
        };
        item.insert("itemType".into(), self.vary(name));
        match item_type {
            ItemType::Attachment => {
                self.maybe(&mut item, 97, "linkMode", |rng| {
                    let mode = rng.pick(LinkMode::ALL).name();
                    match rng.below(10) {
                        0 => mode.to_uppercase().into(),
                        1 => "bogus".into(),
                        _ => rng.vary(mode),
                    }
                });
                self.maybe(&mut item, 50, "parentItem", Self::parent);
                self.maybe(&mut item, 40, "contentType", |rng| {
                    rng.vary_pick(&["application/pdf", "image/png", "text/html", ""])
                });
                self.maybe(&mut item, 30, "charset", |rng| {
                    rng.vary_pick(&["utf-8", ""])
                });
                self.maybe(&mut item, 40, "filename", |rng| {
                    let name =
                        *rng.pick(&["a.pdf", "a.pdf", "dir/a.pdf", "C:\\a.pdf", "\\\\host\\a"]);
                    rng.vary(name)
                });
                self.maybe(&mut item, 30, "md5", |rng| {
                    rng.vary_pick(&[
                        "0123456789abcdef0123456789abcdef",
                        "0123456789ABCDEF0123456789ABCDEF",
                        "0123",
                        "",
                    ])
                });
                self.maybe(&mut item, 30, "mtime", |rng| {
                    rng.vary_pick(&[
                        json!(1_700_000_000_000_u64),
                        json!("1700000000000"),
                        json!(0),
                    ])
                });
                self.maybe(&mut item, 30, "path", |rng| rng.vary("attachments:a.pdf"));
                self.maybe(&mut item, 20, "note", |rng| {
                    let text = rng.text();
                    rng.vary(text)
                });
                self.maybe(&mut item, 15, "lastRead", |rng| {
                    rng.vary_pick(&[json!(1_700_000_000), json!(""), json!("x"), json!(1.5)])
                });
                self.maybe(&mut item, 30, "title", |rng| {
                    let text = rng.text();
                    rng.vary(text)
                });
                self.maybe(&mut item, 20, "url", |rng| {
                    rng.vary("https://example.test/a")
                });
                self.maybe(&mut item, 15, "accessDate", Self::access_date);
            }
            ItemType::Annotation => {
                self.maybe(&mut item, 90, "parentItem", Self::parent);
                self.maybe(&mut item, 95, "annotationType", |rng| {
                    rng.vary_pick(ANNOTATION_TYPES)
                });
                let marks = matches!(
                    item.get("annotationType").and_then(Value::as_str),
                    Some("highlight" | "underline")
                );
                self.maybe(
                    &mut item,
                    if marks { 70 } else { 5 },
                    "annotationText",
                    |rng| {
                        let text = rng.text();
                        rng.vary(text)
                    },
                );
                self.maybe(&mut item, 40, "annotationComment", |rng| {
                    let text = rng.text();
                    rng.vary(text)
                });
                self.maybe(&mut item, 20, "annotationAuthorName", |rng| {
                    let text = rng.text();
                    rng.vary(text)
                });
                self.maybe(&mut item, 60, "annotationColor", |rng| {
                    rng.vary_pick(&["#ff0000", "#ffd400", "#FF0000", "#zzzzzz", "", "red"])
                });
                self.maybe(&mut item, 40, "annotationPageLabel", |rng| {
                    let label = if rng.chance(20) {
                        rng.long()
                    } else {
                        "12".into()
                    };
                    rng.vary(label)
                });
                self.maybe(&mut item, 60, "annotationSortIndex", |rng| {
                    rng.vary("00001|00002|00003")
                });
                self.maybe(&mut item, 60, "annotationPosition", |rng| {
                    rng.vary(r#"{"pageIndex":0,"rects":[[1,2,3,4]]}"#)
                });
            }
            ItemType::Note => {
                self.maybe(&mut item, 50, "parentItem", Self::parent);
                self.maybe(&mut item, 80, "note", |rng| {
                    let text = rng.text();
                    rng.vary(format!("<p>{text}</p>"))
                });
            }
            _ => {
                for _ in 0..self.below(5) {
                    let field = self.pick(item_type.fields()).name();
                    let value = match field {
                        "accessDate" => self.access_date(),
                        _ => {
                            let text = self.text();
                            self.vary(text)
                        }
                    };
                    item.insert(field.into(), value);
                }
                if self.chance(40) {
                    let creators = self.creators(item_type);
                    item.insert("creators".into(), creators);
                }
                self.maybe(&mut item, 10, "parentItem", Self::parent);
                self.maybe(&mut item, 5, "inPublications", |rng| rng.vary(true));
            }
        }
        self.maybe(&mut item, 30, "tags", Self::tags);
        self.maybe(&mut item, 25, "collections", Self::collections);
        self.maybe(&mut item, 25, "relations", |rng| {
            rng.relations(ITEM_PREDICATES, "items")
        });
        self.maybe(&mut item, 10, "deleted", |rng| {
            rng.pick(&[json!(true), json!(false), json!(0), json!(1), json!("yes")])
                .clone()
        });
        self.maybe(&mut item, 10, "dateAdded", Self::date);
        self.maybe(&mut item, 10, "dateModified", Self::date);
        self.maybe(&mut item, 10, "version", |_| json!(3));
        self.maybe(&mut item, 2, "bogus", |_| json!("x"));
        self.maybe(&mut item, 1, "attachments", |_| json!([]));
        item
    }

    fn maybe(
        &mut self,
        item: &mut Map<String, Value>,
        percent: u64,
        name: &str,
        value: fn(&mut Self) -> Value,
    ) {
        if self.chance(percent) {
            let value = value(self);
            item.insert(name.into(), value);
        }
    }

    fn collection(&mut self) -> Map<String, Value> {
        let mut collection = Map::new();
        if !self.chance(3) {
            let name = self.text();
            collection.insert("name".into(), self.vary(name));
        }
        if self.chance(40) {
            let parent = match self.below(10) {
                0 => json!(false),
                1 => Value::Null,
                2 => json!("abcd2345"),
                3 => json!(""),
                4 => json!("0"),
                5 => json!(0),
                6 => json!(format!("{}\n", self.key())),
                _ => json!(self.key()),
            };
            collection.insert("parentCollection".into(), self.vary(parent));
        }
        if self.chance(30) {
            let relations = self.relations(COLLECTION_PREDICATES, "collections");
            collection.insert("relations".into(), relations);
        }
        self.common(&mut collection, "collection");
        collection
    }

    fn search(&mut self) -> Map<String, Value> {
        let mut search = Map::new();
        if !self.chance(3) {
            let name = self.text();
            search.insert("name".into(), self.vary(name));
        }
        if !self.chance(3) {
            let conditions = (0..1 + self.below(3))
                .map(|_| {
                    let mut condition = Map::new();
                    for (name, value) in [
                        ("condition", *self.pick(CONDITIONS)),
                        ("operator", *self.pick(OPERATORS)),
                        ("value", *self.pick(&["", "0", "x", "Title"])),
                    ] {
                        if self.chance(2) {
                            continue;
                        }
                        let value = match self.below(10) {
                            0 => self.long(),
                            1 => self.text(),
                            _ => value.into(),
                        };
                        // The dataserver stores an operator of "0" as "", which a later write may not send.
                        let value = match self.vary(value) {
                            value if name == "operator" && value == "0" => json!("is"),
                            value => value,
                        };
                        condition.insert(name.into(), value);
                    }
                    if self.chance(2) {
                        condition.insert("mode".into(), json!("x"));
                    }
                    self.vary(Value::Object(condition))
                })
                .collect();
            search.insert("conditions".into(), self.vary(Value::Array(conditions)));
        }
        self.common(&mut search, "search");
        search
    }

    fn common(&mut self, object: &mut Map<String, Value>, kind: &str) {
        if self.chance(15) {
            let deleted = self
                .pick(&[json!(true), json!(false), json!(0), json!(1), json!("yes")])
                .clone();
            object.insert("deleted".into(), deleted);
        }
        if self.chance(10) {
            object.insert("version".into(), json!(3));
        }
        if self.chance(10) {
            let key = self.key();
            object.insert("key".into(), key.into());
        }
        if self.chance(10) {
            let value = if self.chance(80) {
                Value::Null
            } else {
                json!(3)
            };
            object.insert(format!("{kind}Version"), value);
        }
        if self.chance(3) {
            object.insert("bogus".into(), json!(1));
        }
        if kind == "collection" && self.chance(2) {
            object.insert("parent".into(), json!(false));
        }
    }

    fn trim(&mut self, mut object: Map<String, Value>) -> Map<String, Value> {
        object.retain(|_, _| self.chance(50));
        object
    }
}

fn render(rejection: Rejection) -> String {
    let _ = (
        rejection.class(),
        rejection.departure(),
        rejection.reference(),
    );
    rejection.message()
}

#[derive(Default)]
struct Tally {
    accepted: usize,
    rejected: usize,
}

struct Case<'a> {
    seed: u64,
    iteration: usize,
    parser: &'a str,
    stored: Option<&'a Value>,
    replace: bool,
}

impl Case<'_> {
    fn check(
        &self,
        tally: &mut Tally,
        input: Map<String, Value>,
        parse: impl Fn(Map<String, Value>) -> Result<Map<String, Value>, String>,
    ) -> Option<Map<String, Value>> {
        let replay = || {
            format!(
                "parser {}, seed {:#018x}, iteration {}, replace {}, stored {}, input {}",
                self.parser,
                self.seed,
                self.iteration,
                self.replace,
                self.stored.map_or("none".into(), Value::to_string),
                Value::Object(input.clone()),
            )
        };
        let attempt = |fields: Map<String, Value>| {
            catch_unwind(AssertUnwindSafe(|| parse(fields)))
                .unwrap_or_else(|_| panic!("the parser panicked: {}", replay()))
        };
        let Ok(stored) = attempt(input.clone()) else {
            tally.rejected += 1;
            return None;
        };
        tally.accepted += 1;
        let first = Value::Object(stored.clone()).to_string();
        match attempt(stored.clone()).map(|again| Value::Object(again).to_string()) {
            Ok(again) if again == first => {}
            Ok(again) => panic!(
                "the stored form {first} changed to {again} when written again: {}",
                replay()
            ),
            Err(rejection) => panic!(
                "the stored form {first} was refused ({rejection}) when written again: {}",
                replay()
            ),
        }
        Some(stored)
    }
}

fn parse_item(
    library: LibraryType,
    keyed: bool,
    stored: Option<&Value>,
    replace: bool,
) -> impl Fn(Map<String, Value>) -> Result<Map<String, Value>, String> + '_ {
    move |fields| {
        let change = ItemChange::parse(
            fields,
            Context {
                library,
                key: ObjectKey::parse(SELF),
                keyed,
                stored,
                replace,
                now: NOW,
            },
        )
        .map_err(render)?;
        let (fields, saving) = change.into_parts();
        match saving.annotation_refusal().or_else(|| saving.tag_refusal()) {
            Some(rejection) => Err(render(rejection)),
            None => Ok(fields),
        }
    }
}

fn parse_collection(
    stored: Option<&Value>,
    replace: bool,
) -> impl Fn(Map<String, Value>) -> Result<Map<String, Value>, String> + '_ {
    move |fields| {
        let (fields, refusal) = CollectionChange::parse(fields, stored, replace)
            .map_err(render)?
            .into_parts();
        match refusal {
            Some(failure) => Err(render(Rejection::Failure(failure))),
            None => Ok(fields),
        }
    }
}

fn parse_search(
    stored: Option<&Value>,
    replace: bool,
) -> impl Fn(Map<String, Value>) -> Result<Map<String, Value>, String> + '_ {
    move |fields| {
        SearchChange::parse(fields, stored, replace)
            .map(SearchChange::into_fields)
            .map_err(render)
    }
}

fn stored_items() -> [Value; 6] {
    [
        json!({
            "itemType": "book", "title": "Stored",
            "creators": [{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}],
            "tags": [], "collections": [], "relations": {}
        }),
        json!({"itemType": "note", "parentItem": "PARENT22", "note": "Stored"}),
        json!({"itemType": "attachment", "linkMode": "imported_file", "contentType": "application/pdf"}),
        json!({"itemType": "attachment", "linkMode": "linked_file", "parentItem": "PARENT22"}),
        json!({
            "itemType": "attachment", "linkMode": "embedded_image",
            "parentItem": "PARENT22", "contentType": "image/png"
        }),
        json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationType": "highlight"}),
    ]
}

#[test]
fn write_parsers_never_panic_and_accept_their_stored_form_unchanged() {
    let fixed_items = stored_items();
    let fixed_collection = json!({"name": "Stored", "parentCollection": false, "relations": {}});
    let fixed_search = json!({
        "name": "Stored",
        "conditions": [{"condition": "title", "operator": "contains", "value": "x"}]
    });
    let parsers = ["item", "collection", "search"];
    let mut tallies: [[Tally; 2]; 3] = Default::default();
    for seed in SEEDS {
        let mut rng = Rng(seed);
        for iteration in 0..ITERATIONS {
            let case = |parser, stored, replace| Case {
                seed,
                iteration,
                parser,
                stored,
                replace,
            };
            let library = if rng.chance(80) {
                LibraryType::User
            } else {
                LibraryType::Group
            };
            let keyed = rng.chance(30);
            let kind = rng.item_type();
            let body = rng.item(kind);
            let created = case("item create", None, false).check(
                &mut tallies[0][0],
                body,
                parse_item(library, keyed, None, false),
            );
            let stored = match created {
                Some(fields) if rng.chance(70) => Value::Object(fields),
                _ => rng.pick(&fixed_items).clone(),
            };
            let replace = rng.chance(40);
            let kind = match stored["itemType"].as_str().and_then(ItemType::from_name) {
                Some(kind) if rng.chance(85) => kind,
                _ => rng.item_type(),
            };
            let mut body = rng.item(kind);
            if !replace {
                body = rng.trim(body);
            }
            case("item update", Some(&stored), replace).check(
                &mut tallies[0][1],
                body,
                parse_item(library, keyed, Some(&stored), replace),
            );

            let body = rng.collection();
            let created = case("collection create", None, false).check(
                &mut tallies[1][0],
                body,
                parse_collection(None, false),
            );
            let stored = match created {
                Some(fields) if rng.chance(70) => Value::Object(fields),
                _ => fixed_collection.clone(),
            };
            let replace = rng.chance(40);
            let mut body = rng.collection();
            if !replace {
                body = rng.trim(body);
            }
            case("collection update", Some(&stored), replace).check(
                &mut tallies[1][1],
                body,
                parse_collection(Some(&stored), replace),
            );

            let body = rng.search();
            let created = case("search create", None, false).check(
                &mut tallies[2][0],
                body,
                parse_search(None, false),
            );
            let stored = match created {
                Some(fields) if rng.chance(70) => Value::Object(fields),
                _ => fixed_search.clone(),
            };
            let replace = rng.chance(40);
            let mut body = rng.search();
            if !replace {
                body = rng.trim(body);
            }
            case("search update", Some(&stored), replace).check(
                &mut tallies[2][1],
                body,
                parse_search(Some(&stored), replace),
            );
        }
    }
    for (parser, paths) in parsers.iter().zip(&tallies) {
        for (path, tally) in ["create", "update"].iter().zip(paths) {
            eprintln!(
                "{parser} {path}: {} accepted, {} rejected",
                tally.accepted, tally.rejected
            );
            assert!(
                tally.accepted * 10 >= tally.accepted + tally.rejected,
                "{parser} {path} accepted fewer than one input in ten, \
                 so the stored-form property is barely exercised"
            );
        }
    }
}
