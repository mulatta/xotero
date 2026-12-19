use std::fmt::Display;

use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::{Api, Response};
use crate::support::ids::ApiToken;
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{device_cookie, set_password, with_device, LOGIN, PASSWORD};

const WRONG: &str = "staple battery horse";
const CHANGE: &str = "/xotero/me/password";
const NEW_PASSWORD: &str = "a much longer passphrase";

async fn started() -> Server<'static> {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    server
}

async fn add_user(server: &Server<'_>, username: &str) -> String {
    let id = server.sql(&format!(
        "with l as (insert into library(kind) values ('personal') returning id), \
                  u as (insert into users(username, display_name) \
                        values ('{username}', '{username}') returning id), \
                  p as (insert into personal_libraries(user_id, library_id) \
                        select u.id, l.id from u, l returning user_id) \
             select user_id from p"
    ));
    set_password(server, username, PASSWORD).await;
    id
}

async fn attempt(api: &Api, device: Option<&str>, username: &str, password: &str) -> Response {
    let request = api
        .post(LOGIN)
        .json(&json!({"username": username, "password": password}));
    match device {
        Some(token) => with_device(request, token),
        None => request,
    }
    .send()
    .await
}

fn admitted(response: &Response) -> String {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    device_cookie(response)
}

fn refused(response: &Response) {
    assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{response:?}");
    assert_eq!(response.header("set-cookie"), None, "{response:?}");
}

fn access(response: &Response) -> ApiToken {
    ApiToken::new(response.json()["accessToken"].as_str().expect("access"))
}

fn locked(server: &Server<'_>, user: impl Display) -> bool {
    server.sql(&format!(
        "select coalesce(locked_until > now(), false) from users where id = '{user}'"
    )) == "t"
}

fn account_lock(server: &Server<'_>, user: impl Display) -> String {
    server.sql(&format!(
        "select failed_logins || ',' || (locked_until is null) from users where id = '{user}'"
    ))
}

fn failures(server: &Server<'_>, device: &str) -> String {
    server.sql(&format!(
        "select failures from trusted_devices where token_hash = sha256('{device}'::bytea)"
    ))
}

fn devices(server: &Server<'_>, user: impl Display) -> String {
    server.sql(&format!(
        "select count(*) from trusted_devices where user_id = '{user}'"
    ))
}

async fn change(api: &Api, access: &ApiToken, device: Option<&str>, current: &str) -> Response {
    let request = api
        .post(CHANGE)
        .bearer(access)
        .json(&json!({"currentPassword": current, "newPassword": NEW_PASSWORD}));
    match device {
        Some(token) => with_device(request, token),
        None => request,
    }
    .send()
    .await
}

#[tokio::test]
async fn a_device_cookie_lets_its_owner_in_while_untrusted_attempts_are_locked() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let device = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);

    for _ in 0..5 {
        refused(&attempt(&api, None, OWNER_USERNAME, WRONG).await);
    }
    assert!(locked(&server, owner));
    refused(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);

    let renewed = admitted(&attempt(&api, Some(&device), "Owner", PASSWORD).await);
    assert_eq!(renewed, device);
    assert!(locked(&server, owner));
    refused(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    assert_eq!(devices(&server, owner), "1");
}

#[tokio::test]
async fn an_untrusted_client_is_locked_after_five_failures_as_today() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let device = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    add_user(&server, "mallory").await;
    let foreign = admitted(&attempt(&api, None, "mallory", PASSWORD).await);
    let unknown = format!("xod{}", "0".repeat(64));
    let untrusted = [
        None,
        Some(unknown.as_str()),
        Some("not a token"),
        Some(foreign.as_str()),
    ];

    for cookie in untrusted {
        refused(&attempt(&api, cookie, OWNER_USERNAME, WRONG).await);
    }
    assert_eq!(account_lock(&server, owner), "4,true");
    refused(&attempt(&api, None, OWNER_USERNAME, WRONG).await);
    assert_eq!(
        server.sql(&format!(
            "select locked_until > now() + interval '14 minutes' \
                and locked_until <= now() + interval '15 minutes' \
             from users where id = '{owner}'"
        )),
        "t"
    );
    for cookie in untrusted {
        refused(&attempt(&api, cookie, OWNER_USERNAME, PASSWORD).await);
    }
    assert_eq!(failures(&server, &device), "0");
    assert_eq!(failures(&server, &foreign), "0");
    admitted(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await);
}

#[tokio::test]
async fn five_wrong_passwords_on_a_device_delete_it() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let device = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);

    for _ in 0..4 {
        refused(&attempt(&api, Some(&device), OWNER_USERNAME, WRONG).await);
    }
    assert_eq!(failures(&server, &device), "4");
    assert_eq!(account_lock(&server, owner), "0,true");
    assert_eq!(
        admitted(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await),
        device
    );
    assert_eq!(failures(&server, &device), "0");

    let first = attempt(&api, Some(&device), OWNER_USERNAME, WRONG).await;
    refused(&first);
    for _ in 0..4 {
        let next = attempt(&api, Some(&device), OWNER_USERNAME, WRONG).await;
        refused(&next);
        assert_eq!(next.body, first.body);
    }
    assert_eq!(failures(&server, &device), "");
    assert_eq!(devices(&server, owner), "0");
    assert_eq!(account_lock(&server, owner), "0,true");

    server.sql(&format!(
        "update users set locked_until = now() + interval '1 hour' where id = '{owner}'"
    ));
    refused(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await);
}

#[tokio::test]
async fn a_cookie_from_another_account_is_untrusted_and_reveals_nothing() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let mallory = add_user(&server, "mallory").await;
    let foreign = admitted(&attempt(&api, None, "mallory", PASSWORD).await);

    server.sql(&format!(
        "update users set locked_until = now() + interval '1 hour' where id = '{owner}'"
    ));
    refused(&attempt(&api, Some(&foreign), OWNER_USERNAME, PASSWORD).await);
    server.sql(&format!(
        "update users set locked_until = null where id = '{owner}'"
    ));
    refused(&attempt(&api, Some(&foreign), OWNER_USERNAME, WRONG).await);
    assert_eq!(account_lock(&server, owner), "1,true");
    assert_eq!(failures(&server, &foreign), "0");

    let answers = [
        attempt(&api, Some(&foreign), "nobody", PASSWORD).await,
        attempt(&api, None, "nobody", PASSWORD).await,
        attempt(&api, Some(&foreign), OWNER_USERNAME, WRONG).await,
        attempt(&api, None, OWNER_USERNAME, WRONG).await,
        attempt(&api, Some(&foreign), "mallory", WRONG).await,
    ];
    for answer in &answers {
        refused(answer);
        assert_eq!(answer.body, answers[0].body, "{answer:?}");
        assert_eq!(
            answer.header("content-type"),
            answers[0].header("content-type")
        );
    }
    assert_eq!(failures(&server, &foreign), "1");
    assert_eq!(account_lock(&server, mallory), "0,true");
}

#[tokio::test]
async fn a_new_password_removes_the_other_devices() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let first = attempt(&api, None, OWNER_USERNAME, PASSWORD).await;
    let kept = admitted(&first);
    let dropped = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    let mallory = add_user(&server, "mallory").await;
    admitted(&attempt(&api, None, "mallory", PASSWORD).await);
    assert_eq!(devices(&server, owner), "3");

    let changed = change(&api, &access(&first), Some(&kept), PASSWORD).await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    assert_eq!(changed.header("set-cookie"), None);
    assert_eq!(devices(&server, owner), "1");
    assert_eq!(failures(&server, &kept), "0");
    assert_eq!(failures(&server, &dropped), "");
    assert_eq!(devices(&server, &mallory), "1");

    let untrusted = attempt(&api, None, OWNER_USERNAME, NEW_PASSWORD).await;
    admitted(&untrusted);
    let changed = change(&api, &access(&untrusted), None, NEW_PASSWORD).await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    assert_eq!(devices(&server, owner), "0");

    admitted(&attempt(&api, None, OWNER_USERNAME, NEW_PASSWORD).await);
    server.sql(&format!(
        "update users set locked_until = now() + interval '1 hour' where id = '{owner}'"
    ));
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    assert_eq!(devices(&server, owner), "0");
    assert!(!locked(&server, owner));
    assert_eq!(devices(&server, &mallory), "1");
}

#[tokio::test]
async fn a_wrong_current_password_counts_on_the_device_when_trusted() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let first = attempt(&api, None, OWNER_USERNAME, PASSWORD).await;
    let device = admitted(&first);
    let session = access(&first);

    let untrusted = change(&api, &session, None, WRONG).await;
    assert_eq!(untrusted.status, StatusCode::FORBIDDEN, "{untrusted:?}");
    assert_eq!(account_lock(&server, owner), "1,true");
    for _ in 0..4 {
        let trusted = change(&api, &session, Some(&device), WRONG).await;
        assert_eq!(trusted.status, StatusCode::FORBIDDEN, "{trusted:?}");
        assert_eq!(trusted.body, untrusted.body);
    }
    assert_eq!(failures(&server, &device), "4");
    assert_eq!(account_lock(&server, owner), "1,true");
    let fifth = change(&api, &session, Some(&device), WRONG).await;
    assert_eq!(fifth.body, untrusted.body);
    assert_eq!(devices(&server, owner), "0");
    assert_eq!(account_lock(&server, owner), "1,true");

    let second = attempt(&api, None, OWNER_USERNAME, PASSWORD).await;
    let device = admitted(&second);
    server.sql(&format!(
        "update users set locked_until = now() + interval '1 hour' where id = '{owner}'"
    ));
    let refused = change(&api, &access(&second), None, PASSWORD).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    let changed = change(&api, &access(&second), Some(&device), PASSWORD).await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    assert!(locked(&server, owner));
    assert_eq!(devices(&server, owner), "1");
    admitted(&attempt(&api, Some(&device), OWNER_USERNAME, NEW_PASSWORD).await);
}

#[tokio::test]
async fn the_device_cookie_is_stored_as_a_hash_and_renewed_on_use() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    let device = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    let hex = &device[3..];
    assert_eq!(
        server.sql(&format!(
            "select count(*) from trusted_devices \
             where token_hash = sha256('{device}'::bytea) and user_id = '{owner}' \
               and failures = 0 \
               and expires_at > now() + interval '179 days' \
               and expires_at <= now() + interval '180 days'"
        )),
        "1"
    );
    assert!(!server
        .sql("select row_to_json(d)::text from trusted_devices d")
        .contains(hex));
    assert!(!server.log().contains(hex));

    server.sql(
        "update trusted_devices set failures = 3, \
         last_used_at = now() - interval '1 day', expires_at = now() + interval '1 day'",
    );
    assert_eq!(
        admitted(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await),
        device
    );
    assert_eq!(
        server.sql(
            "select failures = 0 and last_used_at > now() - interval '1 minute' \
                    and expires_at > now() + interval '179 days' \
             from trusted_devices"
        ),
        "t"
    );

    server.sql("update trusted_devices set expires_at = now() - interval '1 second'");
    server.sql(&format!(
        "update users set locked_until = now() + interval '1 hour' where id = '{owner}'"
    ));
    refused(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await);
    server.sql(&format!(
        "update users set locked_until = null where id = '{owner}'"
    ));
    let replaced = admitted(&attempt(&api, Some(&device), OWNER_USERNAME, PASSWORD).await);
    assert_ne!(replaced, device);
    assert_eq!(devices(&server, owner), "1");
    assert_eq!(failures(&server, &replaced), "0");
    assert!(!server.log().contains(&replaced[3..]));
}

#[tokio::test]
async fn a_new_device_evicts_the_least_recently_used_beyond_thirty_two() {
    let server = started().await;
    let owner = server.owner();
    let api = server.api();
    server.sql(&format!(
        "insert into trusted_devices (user_id, token_hash, created_at, last_used_at, expires_at) \
         select '{owner}', sha256(('seed' || n)::bytea), now() - interval '1 day', \
                now() - n * interval '1 minute', now() + interval '1 day' \
         from generate_series(1, 32) n"
    ));

    let device = admitted(&attempt(&api, None, OWNER_USERNAME, PASSWORD).await);
    assert_eq!(devices(&server, owner), "32");
    assert_eq!(failures(&server, &device), "0");
    assert_eq!(failures(&server, "seed32"), "");
    assert_eq!(failures(&server, "seed31"), "0");
    assert_eq!(failures(&server, "seed1"), "0");
}
