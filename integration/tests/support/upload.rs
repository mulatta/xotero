use reqwest::Method;
use serde_json::Value;

use super::api::{Api, Request, Response};

pub struct Upload {
    pub key: String,
    url: String,
    content_type: String,
    prefix: String,
    suffix: String,
}

impl Upload {
    pub fn parse(authorization: &Value) -> Self {
        let field = |name: &str| {
            authorization[name]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: {authorization}"))
                .to_owned()
        };
        Self {
            key: field("uploadKey"),
            url: field("url"),
            content_type: field("contentType"),
            prefix: field("prefix"),
            suffix: field("suffix"),
        }
    }

    pub fn field(&self, name: &str) -> &str {
        let marker = format!("name=\"{name}\"\r\n\r\n");
        self.prefix
            .split_once(&marker)
            .and_then(|(_, rest)| rest.split_once("\r\n"))
            .map(|(value, _)| value)
            .unwrap_or_else(|| panic!("form field {name}: {:?}", self.prefix))
    }

    pub fn body(&self, bytes: &[u8]) -> Vec<u8> {
        [self.prefix.as_bytes(), bytes, self.suffix.as_bytes()].concat()
    }

    pub fn request(&self, api: &Api, body: Vec<u8>) -> Request {
        api.url(Method::POST, &self.url)
            .header("Content-Type", &self.content_type)
            .body(body)
    }

    pub async fn send(&self, api: &Api, bytes: &[u8]) -> Response {
        self.request(api, self.body(bytes)).send().await
    }
}
