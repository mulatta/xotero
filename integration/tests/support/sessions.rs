use reqwest::StatusCode;
use serde_json::json;

use super::api::{Api, Request, Response};
use super::ids::ApiToken;
use super::server::Server;

pub const PASSWORD: &str = "correct horse battery";
pub const LOGIN: &str = "/v1/auth/login";
pub const REFRESH: &str = "/v1/auth/refresh";
pub const LOGOUT: &str = "/v1/auth/logout";

pub struct Pair {
    pub access: ApiToken,
    pub refresh: String,
}

impl Pair {
    fn parse(response: &Response) -> Self {
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        let body = response.json();
        let field = |name: &str| {
            body[name]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: {body}"))
                .to_owned()
        };
        Self {
            access: ApiToken::new(&field("accessToken")),
            refresh: field("refreshToken"),
        }
    }
}

pub async fn set_password(server: &Server<'_>, username: &str, password: &str) {
    let file = server.dir().join(format!("password-{username}"));
    std::fs::write(&file, password).unwrap();
    let file = file.display().to_string();
    let set = server
        .run([
            "user",
            "set-password",
            "--username",
            username,
            "--password-file",
            &file,
        ])
        .await;
    assert!(set.status.success(), "{}", set.log);
}

pub async fn log_in(api: &Api, username: &str) -> Pair {
    open_session(api, username, false).await
}

pub async fn remembered_login(api: &Api, username: &str) -> Pair {
    open_session(api, username, true).await
}

async fn open_session(api: &Api, username: &str, remember: bool) -> Pair {
    let response = api
        .post(LOGIN)
        .json(&json!({"username": username, "password": PASSWORD, "remember": remember}))
        .send()
        .await;
    Pair::parse(&response)
}

pub async fn password_session(server: &Server<'_>, username: &str) -> Pair {
    set_password(server, username, PASSWORD).await;
    log_in(&server.api(), username).await
}

pub async fn renew(api: &Api, pair: &Pair) -> Pair {
    let response = api
        .post(REFRESH)
        .json(&json!({"refreshToken": pair.refresh}))
        .send()
        .await;
    let renewed = Pair::parse(&response);
    assert_ne!(renewed.access, pair.access);
    renewed
}

pub async fn log_out(api: &Api, pair: &Pair) {
    let response = api
        .post(LOGOUT)
        .json(&json!({"refreshToken": pair.refresh}))
        .send()
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
}

pub const DEVICE_COOKIE: &str = "xotero_device";

pub fn device_cookie(response: &Response) -> String {
    let set: Vec<&str> = response
        .headers
        .get_all("set-cookie")
        .iter()
        .map(|value| value.to_str().expect("ASCII Set-Cookie"))
        .collect();
    assert_eq!(set.len(), 1, "{response:?}");
    let mut parts = set[0].split("; ");
    let (name, token) = parts
        .next()
        .and_then(|pair| pair.split_once('='))
        .unwrap_or_else(|| panic!("{}", set[0]));
    assert_eq!(name, DEVICE_COOKIE, "{}", set[0]);
    let hex = token
        .strip_prefix("xod")
        .unwrap_or_else(|| panic!("{}", set[0]));
    assert_eq!(hex.len(), 64, "{}", set[0]);
    assert!(
        hex.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "{}",
        set[0]
    );
    let mut attributes: Vec<&str> = parts.collect();
    attributes.sort_unstable();
    assert_eq!(
        attributes,
        [
            "HttpOnly",
            "Max-Age=15552000",
            "Path=/v1",
            "SameSite=Strict",
            "Secure"
        ],
        "{}",
        set[0]
    );
    token.to_owned()
}

pub fn with_device(request: Request, token: &str) -> Request {
    request.header("Cookie", &format!("{DEVICE_COOKIE}={token}"))
}
