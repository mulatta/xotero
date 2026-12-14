use reqwest::StatusCode;
use serde_json::json;

use super::api::{Api, Response};
use super::ids::ApiToken;
use super::server::Server;

pub const PASSWORD: &str = "correct horse battery";
pub const LOGIN: &str = "/xotero/auth/login";
pub const REFRESH: &str = "/xotero/auth/refresh";
pub const LOGOUT: &str = "/xotero/auth/logout";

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
    let response = api
        .post(LOGIN)
        .json(&json!({"username": username, "password": PASSWORD}))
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
