use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::Fixture;
use crate::support::server::{
    Server, ServerConfig, Uninitialized, OIDC_ISSUER, OIDC_SUBJECT, OWNER_USERNAME,
};
use crate::support::services::Services;
use crate::support::sessions::device_cookie;

const LOGIN: &str = "/xotero/auth/login";
const REFRESH: &str = "/xotero/auth/refresh";
const LOGOUT: &str = "/xotero/auth/logout";
const PASSWORD: &str = "correct horse battery";
const OTHER_PASSWORD: &str = "staple battery horse";
const ORIGIN: &str = "https://elsewhere.example.test";
const DAY: i64 = 86_400;

struct Pair {
    access: String,
    refresh: String,
}

async fn started() -> Server<'static> {
    Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts")
}

async fn set_password(server: &Server<'_>, username: &str, password: &str) {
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

fn add_user(server: &Server<'_>, username: &str) -> String {
    server.sql(&format!(
        "with l as (insert into library(kind) values ('personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('{username}', '{username}') returning id), \
              p as (insert into personal_libraries(user_id, library_id) \
                    select u.id, l.id from u, l returning user_id) \
         select user_id from p"
    ))
}

async fn login(api: &Api, username: &str, password: &str) -> Response {
    api.post(LOGIN)
        .json(&json!({"username": username, "password": password}))
        .send()
        .await
}

async fn refresh(api: &Api, token: &str) -> Response {
    api.post(REFRESH)
        .json(&json!({"refreshToken": token}))
        .send()
        .await
}

async fn logout(api: &Api, token: &str) -> Response {
    api.post(LOGOUT)
        .json(&json!({"refreshToken": token}))
        .send()
        .await
}

fn token(value: &Value, prefix: &str) -> String {
    let token = value.as_str().expect("token").to_owned();
    let hex = token
        .strip_prefix(prefix)
        .unwrap_or_else(|| panic!("{token} starts with {prefix}"));
    assert_eq!(hex.len(), 64, "{token}");
    assert!(
        hex.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "{token}"
    );
    token
}

fn issued(response: &Response, refresh_lifetime: i64) -> Pair {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    device_cookie(response);
    handed(response, refresh_lifetime)
}

fn handed(response: &Response, refresh_lifetime: i64) -> Pair {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    let body = response.json();
    assert_eq!(body["accessTokenExpiresIn"], 600, "{body}");
    assert_eq!(body["refreshTokenExpiresIn"], refresh_lifetime, "{body}");
    Pair {
        access: token(&body["accessToken"], "xoa"),
        refresh: token(&body["refreshToken"], "xor"),
    }
}

fn renewed(response: &Response, remaining: i64) -> Pair {
    let left = response.json()["refreshTokenExpiresIn"]
        .as_i64()
        .expect("refresh lifetime");
    assert!(
        (remaining - 60..=remaining).contains(&left),
        "{left} of {remaining}"
    );
    assert_eq!(response.header("set-cookie"), None);
    handed(response, left)
}

fn refused(response: &Response) {
    assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("set-cookie"), None);
}

fn audited(server: &Server<'_>, action: &str, outcome: &str) -> String {
    server.sql(&format!(
        "select count(*) from audit_events \
         where action = '{action}' and outcome = '{outcome}'"
    ))
}

#[tokio::test]
async fn login_matches_the_username_in_any_case_and_stores_only_hashes() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();

    let mut pairs = Vec::new();
    for username in ["owner", "OWNER", "Owner"] {
        pairs.push(issued(&login(&api, username, PASSWORD).await, DAY));
    }
    let mut tokens: Vec<_> = pairs
        .iter()
        .flat_map(|pair| [pair.access.clone(), pair.refresh.clone()])
        .collect();
    tokens.sort();
    tokens.dedup();
    assert_eq!(tokens.len(), 6);
    assert_eq!(audited(&server, "session.login", "success"), "3");

    for token in &tokens {
        assert_eq!(
            server.sql(&format!(
                "select count(*) from sessions s \
                 where position('{token}' in s::text) > 0 \
                 or exists(select 1 from refresh_tokens r \
                           where r.session_id = s.id and position('{token}' in r::text) > 0)"
            )),
            "0"
        );
    }
    let first = &pairs[0];
    assert_eq!(
        server.sql(&format!(
            "select count(*) from sessions \
             where access_hash = sha256('{}'::bytea)",
            first.access
        )),
        "1"
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from refresh_tokens \
             where token_hash = sha256('{}'::bytea)",
            first.refresh
        )),
        "1"
    );
}

#[tokio::test]
async fn remember_keeps_the_refresh_token_for_thirty_days() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();

    let remembered = api
        .post(LOGIN)
        .json(&json!({"username": "owner", "password": PASSWORD, "remember": true}))
        .send()
        .await;
    Fixture::global(&server, "auth.login").assert_answered(&remembered, &[]);
    assert_eq!(remembered.json()["remember"], true);
    let remembered = issued(&remembered, 30 * DAY);
    let renewal = refresh(&api, &remembered.refresh).await;
    assert_eq!(renewal.json()["remember"], true);
    renewed(&renewal, 30 * DAY);

    let forgotten = api
        .post(LOGIN)
        .json(&json!({"username": "owner", "password": PASSWORD, "remember": false}))
        .send()
        .await;
    assert_eq!(forgotten.json()["remember"], false);
    let forgotten = issued(&forgotten, DAY);
    let renewal = refresh(&api, &forgotten.refresh).await;
    assert_eq!(renewal.json()["remember"], false);
    renewed(&renewal, DAY);
}

#[tokio::test]
async fn refresh_does_not_extend_the_session() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();

    let first = api
        .post(LOGIN)
        .json(&json!({"username": "owner", "password": PASSWORD, "remember": true}))
        .send()
        .await;
    let first = issued(&first, 30 * DAY);
    server.sql("update sessions set expires_at = expires_at - interval '10 days'");
    let end = server.sql("select expires_at from sessions");

    let second = renewed(&refresh(&api, &first.refresh).await, 20 * DAY);
    assert_eq!(server.sql("select expires_at from sessions"), end);

    server.sql("update sessions set expires_at = expires_at - interval '20 days'");
    refused(&refresh(&api, &second.refresh).await);
}

#[tokio::test]
async fn every_failed_login_answers_alike() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    add_user(&server, "nopassword");
    add_user(&server, "disabled");
    set_password(&server, "disabled", PASSWORD).await;
    server.sql("update users set disabled_at = now() where username = 'disabled'");
    add_user(&server, "locked");
    set_password(&server, "locked", PASSWORD).await;
    server
        .sql("update users set locked_until = now() + interval '1 hour' where username = 'locked'");
    let api = server.api();

    let fixture = Fixture::global(&server, "auth.login.refused");
    let mut answers = Vec::new();
    for (username, password) in [
        ("nobody", PASSWORD),
        ("nopassword", PASSWORD),
        ("owner", OTHER_PASSWORD),
        ("disabled", PASSWORD),
        ("locked", PASSWORD),
    ] {
        let answer = login(&api, username, password).await;
        refused(&answer);
        fixture.assert_answered(&answer, &[]);
        answers.push((username, answer));
    }
    let (_, first) = &answers[0];
    for (username, answer) in &answers {
        assert_eq!(answer.body, first.body, "{username}: {answer:?}");
        assert_eq!(
            answer.header("content-type"),
            first.header("content-type"),
            "{username}"
        );
    }
    assert_eq!(server.sql("select count(*) from sessions"), "0");
    assert_eq!(audited(&server, "session.login", "denied"), "5");
}

#[tokio::test]
async fn five_failures_lock_the_account_but_not_its_open_sessions() {
    let server = started().await;
    let owner = server.owner();
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();
    let open = issued(&login(&api, "owner", PASSWORD).await, DAY);

    for _ in 0..4 {
        refused(&login(&api, "owner", OTHER_PASSWORD).await);
    }
    issued(&login(&api, "owner", PASSWORD).await, DAY);

    for _ in 0..5 {
        refused(&login(&api, "owner", OTHER_PASSWORD).await);
    }
    refused(&login(&api, "owner", PASSWORD).await);
    assert_eq!(
        server.sql(&format!(
            "select locked_until > now() + interval '14 minutes' \
                and locked_until <= now() + interval '15 minutes' \
             from users where id = '{owner}'"
        )),
        "t"
    );

    renewed(&refresh(&api, &open.refresh).await, DAY);

    server.sql(&format!(
        "update users set locked_until = now() - interval '1 second' where id = '{owner}'"
    ));
    issued(&login(&api, "owner", PASSWORD).await, DAY);
}

#[tokio::test]
async fn refresh_rotates_and_a_replayed_token_ends_the_session() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();

    let first = issued(&login(&api, "owner", PASSWORD).await, DAY);
    let renewal = refresh(&api, &first.refresh).await;
    Fixture::global(&server, "auth.refresh").assert_answered(&renewal, &[]);
    assert_eq!(renewal.json()["remember"], false);
    let second = renewed(&renewal, DAY);
    assert_ne!(second.access, first.access);
    assert_ne!(second.refresh, first.refresh);

    let racing = refresh(&api, &first.refresh).await;
    assert_eq!(racing.status, StatusCode::CONFLICT, "{racing:?}");
    assert_eq!(racing.header("cache-control"), Some("no-store"));
    Fixture::global(&server, "auth.refresh.reused").assert_answered(&racing, &[]);
    let third = renewed(&refresh(&api, &second.refresh).await, DAY);

    server.sql("update refresh_tokens set spent_at = spent_at - interval '31 seconds'");
    refused(&refresh(&api, &second.refresh).await);
    refused(&refresh(&api, &third.refresh).await);
    assert_eq!(audited(&server, "session.reuse", "denied"), "1");

    refused(&refresh(&api, &format!("xor{}", "0".repeat(64))).await);
    refused(&refresh(&api, "not a token").await);
}

#[tokio::test]
async fn logout_revokes_the_session_and_repeats() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let api = server.api();
    let pair = issued(&login(&api, "owner", PASSWORD).await, DAY);
    let other = issued(&login(&api, "owner", PASSWORD).await, DAY);
    let fixture = Fixture::global(&server, "auth.logout");

    for _ in 0..2 {
        let answer = logout(&api, &pair.refresh).await;
        assert_eq!(answer.status, StatusCode::NO_CONTENT, "{answer:?}");
        assert_eq!(answer.header("cache-control"), Some("no-store"));
        fixture.assert_answered(&answer, &[]);
    }
    refused(&refresh(&api, &pair.refresh).await);
    renewed(&refresh(&api, &other.refresh).await, DAY);
    assert_eq!(audited(&server, "session.logout", "success"), "1");

    let unknown = logout(&api, &format!("xor{}", "0".repeat(64))).await;
    assert_eq!(unknown.status, StatusCode::NO_CONTENT, "{unknown:?}");
    fixture.assert_answered(&unknown, &[]);
}

#[tokio::test]
async fn expiry_disablement_and_a_new_password_end_sessions() {
    let server = started().await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    let reader = add_user(&server, "reader");
    set_password(&server, "reader", PASSWORD).await;
    let api = server.api();

    let expired = issued(&login(&api, "owner", PASSWORD).await, DAY);
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        expired.access
    ));
    refused(&refresh(&api, &expired.refresh).await);

    let disabled = issued(&login(&api, "reader", PASSWORD).await, DAY);
    server.sql(&format!(
        "update users set disabled_at = now() where id = '{reader}'"
    ));
    refused(&refresh(&api, &disabled.refresh).await);
    server.sql(&format!(
        "update users set disabled_at = null where id = '{reader}'"
    ));

    let revived = issued(&login(&api, "reader", PASSWORD).await, DAY);
    assert_eq!(
        server.sql(&format!(
            "select xotero_change_authority('{reader}', 'disable-user', null, null, null, \
             gen_random_uuid())"
        )),
        "success"
    );
    server.sql(&format!(
        "update users set disabled_at = null where id = '{reader}'"
    ));
    refused(&refresh(&api, &revived.refresh).await);

    let changed = issued(&login(&api, "owner", PASSWORD).await, DAY);
    for _ in 0..5 {
        refused(&login(&api, "owner", OTHER_PASSWORD).await);
    }
    set_password(&server, OWNER_USERNAME, OTHER_PASSWORD).await;
    refused(&refresh(&api, &changed.refresh).await);
    refused(&login(&api, "owner", PASSWORD).await);
    issued(&login(&api, "owner", OTHER_PASSWORD).await, DAY);
}

#[tokio::test]
async fn a_password_keeps_the_only_administrator_reachable() {
    let services = Services::shared().await;
    let fresh = Uninitialized::new(services).await;
    let file = fresh.dir().join("password");
    std::fs::write(&file, PASSWORD).unwrap();
    let file = file.display().to_string();
    let init = fresh
        .run([
            "init",
            "--username",
            "admin",
            "--display-name",
            "Administrator",
            "--password-file",
            &file,
        ])
        .await;
    assert!(init.status.success(), "{}", init.log);
    let admin = fresh.sql("select id from users");
    for change in ["disable-user", "revoke-admin"] {
        assert_eq!(
            fresh.sql(&format!(
                "select xotero_change_authority('{admin}', '{change}', null, null, null, \
                 gen_random_uuid())"
            )),
            "conflict",
            "{change}"
        );
    }
    assert_eq!(
        fresh.sql("select disabled_at is null from users join instance_admins on user_id = id"),
        "t"
    );

    let server = started().await;
    let owner = server.owner();
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    assert_eq!(
        server.sql(&format!(
            "select xotero_change_authority('{owner}', 'unlink-identity', '{OIDC_ISSUER}', \
             '{OIDC_SUBJECT}', null, gen_random_uuid())"
        )),
        "success"
    );
    issued(&login(&server.api(), "owner", PASSWORD).await, DAY);
    assert_eq!(
        server.sql(&format!(
            "select xotero_change_authority('{owner}', 'disable-user', null, null, null, \
             gen_random_uuid())"
        )),
        "conflict"
    );
}

fn allow_origin(response: &Response) -> Option<&str> {
    response.header("access-control-allow-origin")
}

async fn preflight(api: &Api, path: &str) -> Response {
    api.request(Method::OPTIONS, path)
        .header("Origin", ORIGIN)
        .header("Access-Control-Request-Method", "POST")
        .header("Access-Control-Request-Headers", "content-type")
        .send()
        .await
}

#[tokio::test]
async fn renewal_answers_any_origin_and_login_answers_none() {
    let server = started().await;
    let api = server.api();
    let unknown = format!("xor{}", "0".repeat(64));

    for path in [REFRESH, LOGOUT] {
        let answer = preflight(&api, path).await;
        assert!(answer.status.is_success(), "{path}: {answer:?}");
        assert_eq!(allow_origin(&answer), Some("*"), "{path}");
        let methods = answer
            .header("access-control-allow-methods")
            .unwrap_or_default()
            .to_ascii_lowercase();
        assert!(methods.contains("post"), "{path}: {methods}");
        let headers = answer
            .header("access-control-allow-headers")
            .unwrap_or_default()
            .to_ascii_lowercase();
        assert!(headers.contains("content-type"), "{path}: {headers}");

        let answer = api
            .post(path)
            .header("Origin", ORIGIN)
            .json(&json!({"refreshToken": unknown}))
            .send()
            .await;
        assert_eq!(allow_origin(&answer), Some("*"), "{path}: {answer:?}");
    }

    let answer = preflight(&api, LOGIN).await;
    assert_eq!(allow_origin(&answer), None, "{answer:?}");
    let answer = api
        .post(LOGIN)
        .header("Origin", ORIGIN)
        .json(&json!({"username": "owner", "password": PASSWORD}))
        .send()
        .await;
    refused(&answer);
    assert_eq!(allow_origin(&answer), None, "{answer:?}");
}
