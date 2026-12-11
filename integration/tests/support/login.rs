use reqwest::StatusCode;
use serde_json::Value;

use super::api::{Api, Response};
use super::ids::ApiToken;
use super::seed::sha256_hex;
use super::server::{OIDC_ISSUER, OIDC_SUBJECT};

pub const KEY_ALPHABET: &str = "23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionToken(String);

impl SessionToken {
    pub fn new(token: &str) -> Self {
        Self(token.to_owned())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn digest(&self) -> String {
        sha256_hex(self.0.as_bytes())
    }
}

pub fn identity(subject: &str) -> [(&'static str, String); 2] {
    [
        ("X-Xotero-OIDC-Issuer", OIDC_ISSUER.to_owned()),
        ("X-Xotero-OIDC-Subject", subject.to_owned()),
    ]
}

pub async fn create_session(api: &Api) -> SessionToken {
    let created = api.post("/keys/sessions").send().await;
    assert_eq!(created.status, StatusCode::CREATED, "{created:?}");
    let token = created.json()["sessionToken"]
        .as_str()
        .expect("session token")
        .to_owned();
    SessionToken(token)
}

pub async fn approve(api: &Api, session: &SessionToken, headers: &[(&str, String)]) -> StatusCode {
    let request = headers
        .iter()
        .fold(api.post("/login"), |request, (name, value)| {
            request.header(name, value)
        });
    request
        .form(&[("session", session.as_str())])
        .send()
        .await
        .status
}

pub async fn poll(api: &Api, session: &SessionToken) -> Response {
    api.get(&format!("/keys/sessions/{}", session.as_str()))
        .send()
        .await
}

pub async fn completed(api: &Api, session: &SessionToken) -> Value {
    let polled = poll(api, session).await;
    assert_eq!(polled.status, StatusCode::OK, "{polled:?}");
    let result = polled.json();
    assert_eq!(result["status"], "completed", "{result}");
    result
}

pub fn minted_key(result: &Value) -> ApiToken {
    let key = result["apiKey"].as_str().expect("minted API key");
    assert_eq!(key.len(), 24, "{key}");
    assert!(key.chars().all(|c| KEY_ALPHABET.contains(c)), "{key}");
    ApiToken::new(key)
}

pub async fn login(api: &Api) -> (SessionToken, ApiToken) {
    let session = create_session(api).await;
    let approved = approve(api, &session, &identity(OIDC_SUBJECT)).await;
    assert_eq!(approved, StatusCode::OK);
    let key = minted_key(&completed(api, &session).await);
    (session, key)
}

pub fn set_cookie(response: &Response, name: &str) -> String {
    response
        .headers
        .get_all("set-cookie")
        .iter()
        .find_map(|value| {
            let (token, _) = value
                .to_str()
                .ok()?
                .strip_prefix(name)?
                .strip_prefix('=')?
                .split_once(';')?;
            Some(token.to_owned())
        })
        .unwrap_or_else(|| panic!("{name}: {response:?}"))
}

pub async fn web_login(api: &Api, origin: &str, cookies: &[String]) -> (String, Response) {
    let challenge = cookies
        .iter()
        .fold(api.get("/xotero/web/session"), |request, cookie| {
            request.header("Cookie", cookie)
        })
        .send()
        .await;
    assert_eq!(challenge.status, StatusCode::OK, "{challenge:?}");
    let browser = format!(
        "__Host-xotero-browser={}",
        set_cookie(&challenge, "__Host-xotero-browser")
    );
    let csrf = challenge.json()["csrfToken"]
        .as_str()
        .expect("challenge csrf")
        .to_owned();
    let sent = std::iter::once(browser.clone())
        .chain(
            cookies
                .iter()
                .filter(|cookie| !cookie.starts_with("__Host-xotero-browser="))
                .cloned(),
        )
        .collect::<Vec<_>>()
        .join("; ");
    let login = identity(OIDC_SUBJECT)
        .iter()
        .fold(api.post("/xotero/web/session"), |request, (name, value)| {
            request.header(name, value)
        })
        .header("Origin", origin)
        .header("Cookie", &sent)
        .header("X-Xotero-CSRF", &csrf)
        .send()
        .await;
    (browser, login)
}

pub async fn web_session(api: &Api, origin: &str) -> (String, String) {
    let (browser, login) = web_login(api, origin, &[]).await;
    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    let cookies = format!(
        "{browser}; __Host-xotero-session={}",
        set_cookie(&login, "__Host-xotero-session")
    );
    let csrf = login.json()["csrfToken"]
        .as_str()
        .expect("session csrf")
        .to_owned();
    (cookies, csrf)
}
