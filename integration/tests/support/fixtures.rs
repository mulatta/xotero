use reqwest::{Method, StatusCode};
use serde_json::{Map, Value};

use super::ids::{Library, ObjectKey};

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
        let contract = format!("{}.{suffix}", self.scope);
        let entry = self
            .entries
            .iter()
            .find(|entry| entry["contract"] == contract.as_str())
            .unwrap_or_else(|| panic!("no fixture {contract}"));
        assert_eq!(field(entry, "scope"), self.scope, "{contract} scope");
        let request = field(entry, "request");
        let response = field(entry, "response");
        let path = text(field(request, "path"));
        assert!(
            path.starts_with(&self.library.path("/")),
            "{contract} requests {path}"
        );
        Fixture {
            request: Request {
                method: Method::from_bytes(text(field(request, "method")).as_bytes())
                    .unwrap_or_else(|error| panic!("{contract} method: {error}")),
                path: path.to_owned(),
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
