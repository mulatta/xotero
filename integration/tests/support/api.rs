use std::fmt;

use reqwest::header::{HeaderMap, CONTENT_TYPE};
use reqwest::{redirect, Client, Method, RequestBuilder, StatusCode};
use serde_json::Value;

use super::ids::{ApiToken, LibraryVersion};

pub struct Api {
    http: Client,
    base: String,
}

impl Api {
    pub fn new(base: String) -> Self {
        let http = Client::builder()
            .redirect(redirect::Policy::none())
            .build()
            .expect("build HTTP client");
        Self { http, base }
    }

    pub fn get(&self, path: &str) -> Request {
        self.zotero(Method::GET, path)
    }

    pub fn post(&self, path: &str) -> Request {
        self.zotero(Method::POST, path)
    }

    pub fn patch(&self, path: &str) -> Request {
        self.zotero(Method::PATCH, path)
    }

    pub fn delete(&self, path: &str) -> Request {
        self.zotero(Method::DELETE, path)
    }

    pub fn url(&self, method: Method, url: &str) -> Request {
        Request(self.http.request(method, url))
    }

    fn zotero(&self, method: Method, path: &str) -> Request {
        let request = self.http.request(method, format!("{}{path}", self.base));
        Request(request.header("Zotero-API-Version", "3"))
    }
}

pub struct Request(RequestBuilder);

impl Request {
    pub fn key(self, token: &ApiToken) -> Self {
        Self(self.0.header("Zotero-API-Key", token.as_str()))
    }

    pub fn header(self, name: &str, value: &str) -> Self {
        Self(self.0.header(name, value))
    }

    pub fn unmodified_since(self, version: LibraryVersion) -> Self {
        Self(
            self.0
                .header("If-Unmodified-Since-Version", version.to_string()),
        )
    }

    pub fn json(self, body: &Value) -> Self {
        Self(
            self.0
                .header(CONTENT_TYPE, "application/json")
                .body(body.to_string()),
        )
    }

    pub fn form(self, fields: &[(&str, &str)]) -> Self {
        Self(self.0.form(fields))
    }

    pub fn body(self, bytes: Vec<u8>) -> Self {
        Self(self.0.body(bytes))
    }

    pub async fn send(self) -> Response {
        let response = self.0.send().await.expect("send request");
        let status = response.status();
        let headers = response.headers().clone();
        let body = response.bytes().await.expect("read response body").to_vec();
        Response {
            status,
            headers,
            body,
        }
    }
}

pub struct Response {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Response {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|error| panic!("{error}: {self:?}"))
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(name)
            .map(|value| value.to_str().expect("ASCII header value"))
    }
}

impl fmt::Debug for Response {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.status, String::from_utf8_lossy(&self.body))
    }
}
