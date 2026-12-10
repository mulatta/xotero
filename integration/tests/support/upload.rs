use reqwest::Method;
use serde_json::Value;

use super::api::{Api, Response};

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

    pub async fn send(&self, api: &Api, bytes: &[u8]) -> Response {
        let body = [self.prefix.as_bytes(), bytes, self.suffix.as_bytes()].concat();
        api.url(Method::POST, &self.url)
            .header("Content-Type", &self.content_type)
            .body(body)
            .send()
            .await
    }
}
