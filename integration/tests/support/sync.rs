use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::api::{Api, Response};
use super::ids::ApiToken;
use super::seed::{self, personal_library, KeyAuth, GROUP, GROUP_LIBRARY};
use super::server::Server;

pub const DAY: i64 = 86_400_000;
pub const PINNED: i64 = 4_102_444_800_000;

static NEXT: AtomicU64 = AtomicU64::new(1);

pub fn clock() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock after 1970")
        .as_millis() as i64
}

pub fn id_at(made: i64) -> String {
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    format!(
        "{:08x}-{:04x}-7000-8000-{:012x}",
        made >> 16,
        made & 0xffff,
        n
    )
}

pub fn id() -> String {
    id_at(clock())
}

pub fn pin(server: &Server<'_>, library: &str, time: i64) {
    let moved = server.sql(&format!(
        "update library set time_ms = {time} where id = '{library}' and time_ms <= {time} \
         returning time_ms"
    ));
    assert_eq!(
        moved.lines().next(),
        Some(time.to_string().as_str()),
        "a test moves the time of a library forward only"
    );
}

pub fn create(id: &str, kind: &str, record: &str, parent: Option<&str>, values: Value) -> Value {
    let mut command = json!({"id": id, "type": format!("{kind}.create"), "values": values});
    command[kind] = json!(record);
    if kind != "item" {
        command["parent"] = json!(parent);
    }
    command
}

pub fn set(id: &str, item: &str, field: &str, value: &str, base: Option<&str>) -> Value {
    json!({"id": id, "type": "item.set", "item": item, "field": field, "value": value, "base": base})
}

pub fn text(id: &str, note: &str, text: &str, base: Option<&str>) -> Value {
    json!({"id": id, "type": "note.set_text", "note": note, "text": text, "base": base})
}

pub fn tag(id: &str, item: &str, tag: &str, present: bool, base: Option<&str>) -> Value {
    json!({"id": id, "type": "item.tag", "item": item, "tag": tag, "present": present, "base": base})
}

pub fn moved(id: &str, record: &str, parent: Option<&str>, base: Option<&str>) -> Value {
    json!({"id": id, "type": "record.move", "record": record, "parent": parent, "base": base})
}

pub fn trash(id: &str, record: &str, trashed: bool, base: Option<&str>) -> Value {
    json!({"id": id, "type": "record.trash", "record": record, "trashed": trashed, "base": base})
}

pub fn purge(id: &str, record: &str, digest: &str) -> Value {
    json!({"id": id, "type": "record.purge", "record": record, "base": digest})
}

pub fn applied(id: &str, number: i64, version: &str) -> Value {
    json!({"id": id, "result": "applied", "number": number, "version": version})
}

pub fn wrote(id: &str, number: i64) -> Value {
    applied(id, number, id)
}

pub fn refused(id: &str, result: &str) -> Value {
    json!({"id": id, "result": result})
}

pub fn invalid(id: &str, rule: &str) -> Value {
    json!({"id": id, "result": "invalid", "rule": rule})
}

#[derive(Clone, Debug, PartialEq)]
pub struct Held {
    pub value: Value,
    pub version: String,
    pub number: i64,
}

pub type Cells = BTreeMap<(String, String), Held>;

pub fn bytes_of(id: &str) -> Vec<u8> {
    let hex: String = id.chars().filter(|c| *c != '-').collect();
    let pairs = hex.as_bytes().chunks(2);
    pairs
        .map(|pair| std::str::from_utf8(pair).expect("hex"))
        .map(|pair| u8::from_str_radix(pair, 16).expect("hex"))
        .collect()
}

pub fn family(cells: &Cells, record: &str) -> Vec<String> {
    let mut below: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for ((child, field), held) in cells {
        if let ("parent", Some(parent)) = (field.as_str(), held.value.as_str()) {
            below.entry(parent).or_default().push(child);
        }
    }
    let mut family = vec![record];
    let mut at = 0;
    while at < family.len() {
        family.extend(below.get(family[at]).into_iter().flatten());
        at += 1;
    }
    family.into_iter().map(str::to_owned).collect()
}

pub fn digest_of(cells: &Cells, family: &[&str]) -> String {
    let mut family = family.to_vec();
    family[1..].sort_by_key(|record| bytes_of(record));
    let mut hash = Sha256::new();
    for (at, record) in family.iter().enumerate() {
        if at > 0 {
            hash.update([0]);
            hash.update(bytes_of(record));
        }
        let from = ((*record).to_owned(), String::new());
        let of_record = cells.range(from..).take_while(|((of, _), _)| of == record);
        for ((_, field), held) in of_record {
            hash.update(field.as_bytes());
            hash.update([0]);
            hash.update(bytes_of(&held.version));
        }
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn digest(cells: &Cells, record: &str) -> String {
    let family = family(cells, record);
    let family: Vec<&str> = family.iter().map(String::as_str).collect();
    digest_of(cells, &family)
}

#[derive(Clone)]
pub struct Desk {
    api: Api,
    token: ApiToken,
    pub library: String,
    pub epoch: String,
}

impl Desk {
    pub async fn open(server: &Server<'_>, token: &ApiToken, library: &str) -> Self {
        let api = server.api();
        let listed = api.get("/v1/libraries").bearer(token).send().await;
        assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
        let epoch = listed.json()["epoch"].as_str().expect("epoch").to_owned();
        Self {
            api,
            token: token.clone(),
            library: library.to_owned(),
            epoch,
        }
    }

    pub async fn fresh(&self, server: &Server<'_>) -> Self {
        Self::open(server, &self.token, &self.library).await
    }

    pub fn of_epoch(&self, epoch: &str) -> Self {
        Self {
            epoch: epoch.to_owned(),
            ..self.clone()
        }
    }

    pub fn signed_in(&self, server: &Server<'_>, token: &ApiToken) -> Self {
        Self {
            token: token.clone(),
            ..self.on(server)
        }
    }

    pub fn on(&self, server: &Server<'_>) -> Self {
        Self {
            api: server.api(),
            ..self.clone()
        }
    }

    pub fn path(&self, rest: &str) -> String {
        format!("/v1/libraries/{}/{rest}", self.library)
    }

    pub async fn post(&self, commands: &[Value]) -> Response {
        self.api
            .post(&self.path("commands"))
            .bearer(&self.token)
            .json(&json!({"epoch": self.epoch, "commands": commands}))
            .send()
            .await
    }

    pub async fn post_raw(&self, body: String) -> reqwest::Result<Response> {
        self.api
            .post(&self.path("commands"))
            .bearer(&self.token)
            .raw(body)
            .try_send()
            .await
    }

    pub async fn send(&self, commands: &[Value]) -> Vec<Value> {
        let response = self.post(commands).await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        let body = response.json();
        assert_eq!(body["epoch"], json!(self.epoch));
        body["outcomes"].as_array().expect("outcomes").clone()
    }

    pub async fn one(&self, command: Value) -> Value {
        self.send(&[command]).await.remove(0)
    }

    pub fn request(&self, method: reqwest::Method, rest: &str) -> super::api::Request {
        self.api
            .request(method, &self.path(rest))
            .bearer(&self.token)
    }

    pub async fn get(&self, rest: &str) -> Response {
        self.api
            .get(&self.path(rest))
            .bearer(&self.token)
            .send()
            .await
    }

    pub async fn page(&self, after: i64) -> Value {
        let response = self
            .get(&format!("changes?epoch={}&after={after}", self.epoch))
            .await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        let page = response.json();
        assert_eq!(page["epoch"], json!(self.epoch));
        assert_eq!(page["after"], json!(after));
        let (through, head) = (number(&page["through"]), number(&page["head"]));
        assert!(through <= head, "{through} is above the head {head}");
        let mut last = after;
        let mut records = Vec::new();
        for entry in page["changes"].as_array().expect("changes") {
            let at = number(&entry["number"]);
            assert!(
                after < at && last <= at && at <= through,
                "{at} after {last} up to {through}"
            );
            if last < at {
                records.clear();
            }
            let record = &entry["record"];
            assert!(!records.contains(&record), "{record} twice at {at}");
            records.push(record);
            last = at;
        }
        page
    }

    pub async fn pull(&self, mut after: i64) -> Vec<Value> {
        let mut entries = Vec::new();
        loop {
            let page = self.page(after).await;
            entries.extend(page["changes"].as_array().expect("changes").iter().cloned());
            after = number(&page["through"]);
            if after >= number(&page["head"]) {
                return entries;
            }
        }
    }

    pub async fn cells(&self) -> Cells {
        let mut cells = Cells::new();
        for entry in self.pull(0).await {
            let record = entry["record"].as_str().expect("record").to_owned();
            let held = |value: Value| Held {
                value,
                version: entry["command"].as_str().expect("command").to_owned(),
                number: number(&entry["number"]),
            };
            for (field, value) in entry["cells"].as_object().expect("cells") {
                let known = cells.insert((record.clone(), field.clone()), held(value.clone()));
                assert!(known.is_none(), "{field} of {record} appears twice");
            }
            for field in entry["large"].as_array().into_iter().flatten() {
                let field = field.as_str().expect("the name of a cell").to_owned();
                cells.insert((record.clone(), field), held(json!({"large": true})));
            }
        }
        cells
    }

    pub async fn cell(&self, record: &str, field: &str) -> Option<Held> {
        self.cells()
            .await
            .remove(&(record.to_owned(), field.to_owned()))
    }

    pub async fn listed(&self) -> bool {
        let listed = self
            .api
            .get("/v1/libraries")
            .bearer(&self.token)
            .send()
            .await;
        assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
        listed.json()["libraries"]
            .as_array()
            .expect("libraries")
            .iter()
            .any(|library| library["id"] == json!(self.library))
    }

    pub async fn head(&self) -> i64 {
        number(&self.page(i64::MAX).await["head"])
    }
}

pub fn number(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("{value} is no number"))
}

pub struct Shared {
    pub server: Server<'static>,
    pub keys: KeyAuth,
    pub alice: Desk,
    pub bob: Desk,
}

pub async fn shared() -> Shared {
    let (server, keys) = seed::key_auth_server().await;
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = '{GROUP}'"
    ));
    let alice = Desk::open(&server, &keys.owner.token, GROUP_LIBRARY).await;
    let bob = Desk::open(&server, &keys.bob_full.token, GROUP_LIBRARY).await;
    Shared {
        server,
        keys,
        alice,
        bob,
    }
}

pub async fn alone() -> (Server<'static>, Desk) {
    let (server, keys) = seed::key_auth_server().await;
    let library = personal_library(&server, server.owner());
    let desk = Desk::open(&server, &keys.owner.token, &library).await;
    (server, desk)
}

pub async fn with_item(desk: &Desk, values: Value) -> (String, String) {
    let (item, made) = (id(), id());
    let outcome = desk.one(create(&made, "item", &item, None, values)).await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    (item, made)
}
