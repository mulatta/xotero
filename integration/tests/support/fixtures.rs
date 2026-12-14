use std::collections::BTreeMap;

use reqwest::{Method, StatusCode, Url};
use serde_json::{json, Map, Value};

use super::api::{self, Api, HeaderError};
use super::ids::{ApiToken, Library, LibraryId, LibraryVersion, ObjectKey, UserId};
use super::seed::{digest, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use super::server::{
    KeySpec, Keys, NonEmpty, Recovery, Server, ServerConfig, OWNER, OWNER_LIBRARY,
};
use super::services::Services;

const LISTING_SEED: &str = include_str!("../../../contracts/data/listing-seed.json");
const PERSONAL_FIXTURES: &str = include_str!("../../../contracts/data/personal.json");
const GROUP_FIXTURES: &str = include_str!("../../../contracts/data/private-group.json");
const GLOBAL_FIXTURES: &str = include_str!("../../../contracts/data/global.json");
pub const LISTING_KEY_ID: i64 = 7101;

pub struct Fixtures {
    scope: &'static str,
    library: Library,
    entries: Vec<Value>,
}

pub struct Fixture {
    pub contract: String,
    pub request: Request,
    pub response: Response,
    pub sequence: Option<Vec<ObjectKey>>,
}

pub struct Request {
    pub method: Method,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

pub struct Response {
    pub status: StatusCode,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

impl Fixtures {
    pub fn new(scope: &'static str, library: Library, text: &str) -> Self {
        let entries =
            serde_json::from_str(text).unwrap_or_else(|error| panic!("{scope} fixtures: {error}"));
        Self {
            scope,
            library,
            entries,
        }
    }

    pub fn get(&self, suffix: &str) -> Fixture {
        let fixture = Fixture::lookup(&self.entries, self.scope, suffix);
        assert!(
            fixture.request.path.starts_with(&self.library.path("/")),
            "{} requests {}",
            fixture.contract,
            fixture.request.path
        );
        fixture
    }
}

impl Fixture {
    pub fn global(server: &Server, suffix: &str) -> Self {
        let entries: Vec<Value> = serde_json::from_str(
            &GLOBAL_FIXTURES.replace("https://library.example.test", &server.public_url()),
        )
        .expect("global fixtures");
        Self::lookup(&entries, "global", suffix)
    }

    fn lookup(entries: &[Value], scope: &str, suffix: &str) -> Self {
        let contract = format!("{scope}.{suffix}");
        let entry = entries
            .iter()
            .find(|entry| entry["contract"] == contract.as_str())
            .unwrap_or_else(|| panic!("no fixture {contract}"));
        assert_eq!(field(entry, "scope"), scope, "{contract} scope");
        let request = field(entry, "request");
        let response = field(entry, "response");
        Fixture {
            request: Request {
                method: Method::from_bytes(text(field(request, "method")).as_bytes())
                    .unwrap_or_else(|error| panic!("{contract} method: {error}")),
                path: text(field(request, "path")).to_owned(),
                query: query(object(field(request, "query"))),
                headers: strings(object(field(request, "headers"))),
                body: field(request, "body").clone(),
            },
            response: Response {
                status: field(response, "status")
                    .as_u64()
                    .and_then(|status| u16::try_from(status).ok())
                    .and_then(|status| StatusCode::from_u16(status).ok())
                    .unwrap_or_else(|| panic!("{contract} status")),
                headers: strings(object(field(response, "headers"))),
                body: field(response, "body").clone(),
            },
            sequence: entry.get("sequence").map(|keys| {
                keys.as_array()
                    .unwrap_or_else(|| panic!("{contract} sequence is not a list"))
                    .iter()
                    .map(|key| ObjectKey::new(text(key)))
                    .collect()
            }),
            contract,
        }
    }

    pub fn header(&self, name: &str) -> Result<&str, HeaderError> {
        self.response
            .headers
            .iter()
            .find(|(expected, _)| expected.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .ok_or(HeaderError::Missing)
    }

    pub fn response_version(&self) -> i64 {
        self.header("Last-Modified-Version")
            .unwrap_or_else(|error| panic!("{}: {error:?}", self.contract))
            .parse()
            .unwrap_or_else(|error| panic!("{}: {error}", self.contract))
    }

    pub fn path_key(&self) -> &str {
        self.request
            .path
            .rsplit('/')
            .next()
            .expect("request path ends in a key")
    }

    pub fn assert_answered(&self, response: &api::Response, varying: &[&str]) {
        let contract = &self.contract;
        assert_eq!(
            response.status, self.response.status,
            "{contract}: {response:?}"
        );
        for (name, value) in &self.response.headers {
            let answered = response.single(name);
            if varying.iter().any(|other| other.eq_ignore_ascii_case(name)) {
                assert!(answered.is_ok(), "{contract} {name}: {answered:?}");
            } else {
                assert_eq!(answered, Ok(value.as_str()), "{contract} {name}");
            }
        }
        match &self.response.body {
            Value::Null => assert!(response.body.is_empty(), "{contract}: {response:?}"),
            expected if self.response.status.is_success() => assert_eq!(
                shape(&response.json()),
                shape(expected),
                "{contract}: {response:?}"
            ),
            expected => assert_eq!(&response.json(), expected, "{contract}: {response:?}"),
        }
    }
}

fn shape(value: &Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(name, field)| (name.clone(), shape(field)))
                .collect(),
        ),
        Value::Array(entries) => {
            let mut shapes = Vec::new();
            for entry in entries.iter().map(shape) {
                if !shapes.contains(&entry) {
                    shapes.push(entry);
                }
            }
            Value::Array(shapes)
        }
        Value::String(_) => json!("string"),
        Value::Number(_) => json!("number"),
        Value::Bool(_) => json!("boolean"),
        Value::Null => json!("null"),
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Scope {
    Personal,
    PrivateGroup,
}

impl Scope {
    pub const BOTH: [Scope; 2] = [Scope::Personal, Scope::PrivateGroup];

    pub fn library(self) -> Library {
        match self {
            Scope::Personal => Library::User(OWNER),
            Scope::PrivateGroup => Library::Group(GROUP),
        }
    }

    pub fn id(self) -> LibraryId {
        match self {
            Scope::Personal => OWNER_LIBRARY,
            Scope::PrivateGroup => GROUP_LIBRARY,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Scope::Personal => "personal",
            Scope::PrivateGroup => "private-group",
        }
    }

    pub fn fixtures(self) -> Fixtures {
        let text = match self {
            Scope::Personal => PERSONAL_FIXTURES,
            Scope::PrivateGroup => GROUP_FIXTURES,
        };
        Fixtures::new(self.name(), self.library(), text)
    }
}

pub struct Listing {
    pub server: Server<'static>,
    pub key: ApiToken,
}

pub async fn listing_server() -> Listing {
    let server = Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    Listing { server, key }
}

pub fn seed_listing(server: &Server) -> ApiToken {
    let key = ApiToken::new("listing-fixture-key");
    let start = seed_start();
    server.sql(&format!(
        "update users set username = 'alice', display_name = 'Alice' where id = {OWNER};
         update library set version = {start} where id = {OWNER_LIBRARY};
         insert into library (id, version, kind) values ({GROUP_LIBRARY}, {start}, 'group');
         insert into groups (id, library_id, owner_user_id, name)
         values ({GROUP}, {GROUP_LIBRARY}, {OWNER}, 'Research group');
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {OWNER}, 'owner');
         insert into api_keys (id, user_id, name, token_hash)
         values ({LISTING_KEY_ID}, {OWNER}, 'listing fixture', decode('{hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values ({LISTING_KEY_ID}, true, true, true, true);
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({LISTING_KEY_ID}, {OWNER}, {GROUP}, true, true)",
        hash = digest(&key),
    ));
    key
}

pub fn seed_historical_listing(server: &Server, library: LibraryId) {
    seed_listing_through(server, library, None);
}

pub fn seed_listing_through(server: &Server, library: LibraryId, through: Option<i64>) {
    let seed = listing_seed();
    let mut version = seed_start().get();
    let mut records: BTreeMap<(&str, String), Map<String, Value>> = BTreeMap::new();
    for write in seed["writes"].as_array().expect("seed writes") {
        if through == Some(version) {
            break;
        }
        version += 1;
        let kind = match write["path_suffix"].as_str() {
            Some("/collections") => "collection",
            Some("/searches") => "search",
            Some("/items") => "item",
            other => panic!("seed write path {other:?}"),
        };
        for fields in write["body"].as_array().expect("seed write body") {
            let fields = fields.as_object().expect("seed object");
            let key = fields["key"].as_str().expect("seed object key").to_owned();
            let data = records.entry((kind, key)).or_default();
            data.extend(fields.clone());
            data.insert("version".to_owned(), version.into());
        }
    }
    if let Some(through) = through {
        assert_eq!(
            version, through,
            "requested version is outside the fixture history"
        );
    }
    let snapshot = Value::Array(
        records
            .into_iter()
            .map(|((kind, key), data)| {
                json!({"kind": kind, "key": key, "version": data["version"], "data": data})
            })
            .collect(),
    );
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         select {library}, kind, key, version, data
         from jsonb_to_recordset('{snapshot}')
           as record(kind text, key text, version bigint, data jsonb);
         update library set version = {version} where id = {library}",
        snapshot = snapshot.to_string().replace('\'', "''"),
    ));
}

pub struct BobKey<'a> {
    pub id: i64,
    pub token: &'a ApiToken,
    pub notes: bool,
    pub files: bool,
}

pub fn bob(server: &Server, keys: &[BobKey]) {
    let mut sql = format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});"
    );
    for key in keys {
        sql.push_str(&format!(
            "insert into api_keys (id, user_id, name, token_hash)
             values ({id}, {BOB}, 'Bob writer', decode('{hash}', 'hex'));
             insert into api_key_user_permissions (api_key_id, library, notes, write, files)
             values ({id}, true, {notes}, true, {files});",
            id = key.id,
            hash = digest(key.token),
            notes = key.notes,
            files = key.files,
        ));
    }
    server.sql(&sql);
}

pub async fn with_recovery_key(listing: Listing, owner: UserId, token: &ApiToken) -> Listing {
    let config = ServerConfig::new(Keys::Some(Recovery {
        owner,
        keys: NonEmpty {
            first: KeySpec::read_write(token),
            rest: vec![],
        },
    }));
    let server = listing
        .server
        .restart(config)
        .await
        .expect("server restarts with a recovery key");
    Listing {
        server,
        key: listing.key,
    }
}

pub fn listing_seed() -> Value {
    serde_json::from_str(LISTING_SEED).expect("listing-seed.json parses")
}

pub fn seed_start() -> LibraryVersion {
    LibraryVersion::new(
        listing_seed()["library_version_start"]
            .as_i64()
            .expect("library_version_start is an integer"),
    )
}

pub fn fixture_request(api: &Api, url: &Url, fixture: &Fixture, key: &ApiToken) -> api::Request {
    fixture.request.headers.iter().fold(
        api.url(fixture.request.method.clone(), url.as_str()),
        |request, (name, value)| {
            if name.eq_ignore_ascii_case("Zotero-API-Key") {
                request.key(key)
            } else {
                request.header(name, value)
            }
        },
    )
}

pub async fn send_fixture(server: &Server<'_>, fixture: &Fixture, key: &ApiToken) -> api::Response {
    let contract = &fixture.contract;
    let mut url = Url::parse(&format!("{}{}", server.public_url(), fixture.request.path))
        .unwrap_or_else(|error| panic!("{contract} URL: {error}"));
    if !fixture.request.query.is_empty() {
        url.query_pairs_mut().extend_pairs(&fixture.request.query);
    }
    let request = fixture_request(&server.api(), &url, fixture, key);
    match &fixture.request.body {
        Value::Null => request,
        body => request.body(body.to_string().into_bytes()),
    }
    .send()
    .await
}

fn field<'v>(value: &'v Value, name: &str) -> &'v Value {
    value
        .get(name)
        .unwrap_or_else(|| panic!("fixture field {name} missing in {value}"))
}

fn text(value: &Value) -> &str {
    value
        .as_str()
        .unwrap_or_else(|| panic!("{value} is not a string"))
}

fn object(value: &Value) -> &Map<String, Value> {
    value
        .as_object()
        .unwrap_or_else(|| panic!("{value} is not an object"))
}

fn strings(map: &Map<String, Value>) -> Vec<(String, String)> {
    map.iter()
        .map(|(name, value)| (name.clone(), text(value).to_owned()))
        .collect()
}

fn query(map: &Map<String, Value>) -> Vec<(String, String)> {
    map.iter()
        .flat_map(|(name, value)| {
            let values = match value {
                Value::Array(items) => items.iter().map(scalar).collect(),
                other => vec![scalar(other)],
            };
            values.into_iter().map(|value| (name.clone(), value))
        })
        .collect()
}

fn scalar(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        other => panic!("query value {other} is neither a string nor a number"),
    }
}
