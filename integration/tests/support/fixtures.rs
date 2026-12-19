use reqwest::StatusCode;
use serde_json::{json, Map, Value};

use super::api::{self, HeaderError};
use super::ids::ApiToken;
use super::seed::{digest, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use super::server::{Server, ServerConfig};
use super::services::Services;

const GLOBAL_FIXTURES: &str = include_str!("../../fixtures/global.json");
pub const LISTING_KEY_ID: &str = "00000000-0000-0000-0000-000000007101";

pub struct Fixture {
    pub contract: String,
    pub response: Response,
}

pub struct Response {
    pub status: StatusCode,
    pub headers: Vec<(String, String)>,
    pub body: Value,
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
        let response = field(entry, "response");
        Fixture {
            response: Response {
                status: field(response, "status")
                    .as_u64()
                    .and_then(|status| u16::try_from(status).ok())
                    .and_then(|status| StatusCode::from_u16(status).ok())
                    .unwrap_or_else(|| panic!("{contract} status")),
                headers: strings(object(field(response, "headers"))),
                body: field(response, "body").clone(),
            },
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

pub struct Listing {
    pub server: Server<'static>,
    pub key: ApiToken,
}

pub async fn listing_server() -> Listing {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    Listing { server, key }
}

pub fn seed_listing(server: &Server) -> ApiToken {
    let key = ApiToken::new("listingfixturekey");
    let owner = server.owner();
    server.sql(&format!(
        "update users set username = 'alice', display_name = 'Alice' where id = '{owner}';
         insert into library (id, kind) values ('{GROUP_LIBRARY}', 'group');
         insert into groups (id, library_id, owner_user_id, name)
         values ('{GROUP}', '{GROUP_LIBRARY}', '{owner}', 'Research group');
         insert into group_memberships (group_id, user_id, role)
         values ('{GROUP}', '{owner}', 'owner');
         insert into api_keys (id, user_id, name, token_hash)
         values ('{LISTING_KEY_ID}', '{owner}', 'listing fixture', decode('{hash}', 'hex'));
         insert into api_key_libraries (api_key_id, library_id, write, files)
         select '{LISTING_KEY_ID}', library_id, true, true
         from personal_libraries where user_id = '{owner}';
         insert into api_key_libraries (api_key_id, library_id, write, files)
         values ('{LISTING_KEY_ID}', '{GROUP_LIBRARY}', true, true)",
        hash = digest(&key),
    ));
    key
}

pub struct BobKey<'a> {
    pub id: &'a str,
    pub token: &'a ApiToken,
}

pub fn bob(server: &Server, keys: &[BobKey]) {
    let mut sql = format!(
        "insert into users (id, username, display_name) values ('{BOB}', 'bob', 'Bob');
         insert into library (id, kind) values ('{BOB_LIBRARY}', 'personal');
         insert into personal_libraries (user_id, library_id) values ('{BOB}', '{BOB_LIBRARY}');"
    );
    for key in keys {
        sql.push_str(&format!(
            "insert into api_keys (id, user_id, name, token_hash)
             values ('{id}', '{BOB}', 'Bob writer', decode('{hash}', 'hex'));
             insert into api_key_libraries (api_key_id, library_id, write, files)
             values ('{id}', '{BOB_LIBRARY}', true, true);",
            id = key.id,
            hash = digest(key.token),
        ));
    }
    server.sql(&sql);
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
