use std::collections::BTreeSet;

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Request, Response};
use crate::support::fixtures::{listing_server, Fixture, Listing};
use crate::support::ids::ApiToken;
use crate::support::server::{Server, ServerConfig};
use crate::support::sessions::{
    log_in, log_out, password_session, renew, set_password, Pair, LOGIN, PASSWORD, REFRESH,
};

const SESSIONS: &str = "/v1/me/sessions";
const CHANGE: &str = "/v1/me/password";
const NEW_PASSWORD: &str = "a much longer passphrase";
const ELSEWHERE: &str = "https://elsewhere.example.test";
const MISSING: &str = "00000000-0000-0000-0000-000000999999";

fn revoke_path(id: &str) -> String {
    format!("{SESSIONS}/{id}")
}

fn session_id(server: &Server<'_>, access: &ApiToken) -> String {
    server.sql(&format!(
        "select id from sessions where access_hash = sha256('{}'::bytea)",
        access.as_str()
    ))
}

fn add_user(server: &Server<'_>, username: &str) {
    server.sql(&format!(
        "with l as (insert into library(kind) values ('personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('{username}', '{username}') returning id) \
         insert into personal_libraries(user_id, library_id) select u.id, l.id from u, l"
    ));
}

fn change_body(current: &str, new: &str) -> Value {
    json!({"currentPassword": current, "newPassword": new})
}

async fn list(api: &Api, access: &ApiToken) -> Response {
    api.get(SESSIONS).bearer(access).send().await
}

fn listed(response: &Response) -> Vec<Value> {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    response.json().as_array().expect("session list").clone()
}

fn listed_ids(rows: &[Value]) -> BTreeSet<String> {
    rows.iter()
        .map(|row| row["id"].as_str().expect("session ID").to_owned())
        .collect()
}

async fn revoke(api: &Api, access: &ApiToken, id: &str) -> Response {
    api.delete(&revoke_path(id)).bearer(access).send().await
}

async fn change(api: &Api, access: &ApiToken, current: &str, new: &str) -> Response {
    api.post(CHANGE)
        .bearer(access)
        .json(&change_body(current, new))
        .send()
        .await
}

fn no_content(response: &Response, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::NO_CONTENT,
        "{what}: {response:?}"
    );
    assert_eq!(response.header("cache-control"), Some("no-store"), "{what}");
}

fn invalid_token(response: &Response, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::UNAUTHORIZED,
        "{what}: {response:?}"
    );
    assert_eq!(
        response.single("WWW-Authenticate"),
        Ok(r#"Bearer error="invalid_token""#),
        "{what}"
    );
    assert_eq!(response.header("cache-control"), Some("no-store"), "{what}");
}

async fn refresh(api: &Api, pair: &Pair) -> StatusCode {
    api.post(REFRESH)
        .json(&json!({"refreshToken": pair.refresh}))
        .send()
        .await
        .status
}

async fn login_status(api: &Api, username: &str, password: &str) -> StatusCode {
    api.post(LOGIN)
        .json(&json!({"username": username, "password": password}))
        .send()
        .await
        .status
}

async fn ended(api: &Api, pair: &Pair, what: &str) {
    invalid_token(&list(api, &pair.access).await, what);
    assert_eq!(refresh(api, pair).await, StatusCode::UNAUTHORIZED, "{what}");
}

fn rfc3339(server: &Server<'_>, reported: &Value, column: &str, id: &str) {
    let text = reported
        .as_str()
        .unwrap_or_else(|| panic!("{column} of {id}: {reported}"));
    let bytes = text.as_bytes();
    assert!(
        bytes.len() >= 20 && bytes[10] == b'T' && text.ends_with('Z'),
        "{column} of {id}: {text}"
    );
    assert_eq!(
        server.sql(&format!(
            "select {column} = '{text}'::timestamptz from sessions where id = '{id}'"
        )),
        "t",
        "{column} of {id}: {text}"
    );
}

fn audited(server: &Server<'_>, action: &str, outcome: &str) -> String {
    server.sql(&format!(
        "select count(*) from audit_events \
         where action = '{action}' and outcome = '{outcome}' \
           and actor_user_id = '{owner}' and subject_user_id = '{owner}'",
        owner = server.owner()
    ))
}

#[tokio::test]
async fn a_session_lists_its_users_live_sessions_and_marks_itself() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let remembered = api
        .post(LOGIN)
        .header("User-Agent", "Firefox/145.0 (Linux)")
        .json(&json!({"username": "alice", "password": PASSWORD, "remember": true}))
        .send()
        .await;
    assert_eq!(remembered.status, StatusCode::OK, "{remembered:?}");
    let remembered = ApiToken::new(remembered.json()["accessToken"].as_str().expect("access"));
    let gone = log_in(&api, "alice").await;
    log_out(&api, &gone).await;
    let expired = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' where id = '{}'",
        session_id(server, &expired.access)
    ));
    add_user(server, "carol");
    set_password(server, "carol", PASSWORD).await;
    let carols = log_in(&api, "carol").await;

    let response = list(&api, &caller.access).await;
    Fixture::global(server, "me.sessions.list").assert_answered(&response, &[]);
    let rows = listed(&response);
    let own = session_id(server, &caller.access);
    let other = session_id(server, &remembered);
    assert_eq!(
        listed_ids(&rows),
        BTreeSet::from([own.clone(), other.clone()]),
        "{rows:?}"
    );
    for row in &rows {
        let id = row["id"].as_str().expect("session ID");
        let fields: BTreeSet<_> = row.as_object().expect("session").keys().cloned().collect();
        assert_eq!(
            fields,
            BTreeSet::from(
                [
                    "id",
                    "device",
                    "createdAt",
                    "lastUsedAt",
                    "expiresAt",
                    "remember",
                    "method",
                    "current"
                ]
                .map(String::from)
            ),
            "{row}"
        );
        rfc3339(server, &row["createdAt"], "created_at", id);
        rfc3339(server, &row["expiresAt"], "expires_at", id);
        assert_eq!(row["method"], "password", "{row}");
        assert_eq!(row["current"], id == own, "{row}");
        assert_eq!(row["remember"], id == other, "{row}");
    }
    let body = String::from_utf8_lossy(&response.body);
    for secret in [
        caller.access.as_str(),
        caller.refresh.as_str(),
        remembered.as_str(),
    ] {
        assert!(!body.contains(secret), "{body}");
    }
    assert!(!body.to_ascii_lowercase().contains("hash"), "{body}");

    let theirs = listed(&list(&api, &carols.access).await);
    assert_eq!(
        listed_ids(&theirs),
        BTreeSet::from([session_id(server, &carols.access)])
    );
    assert_eq!(theirs[0]["current"], true);
    let seen = listed(&list(&api, &remembered).await);
    assert_eq!(
        listed_ids(&seen),
        BTreeSet::from([own.clone(), other.clone()])
    );
    for row in &seen {
        assert_eq!(row["current"], row["id"] == other.as_str(), "{row}");
    }
}

#[tokio::test]
async fn a_session_revokes_another_session_and_then_itself() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let other = log_in(&api, "alice").await;
    let kept = log_in(&api, "alice").await;
    let own = session_id(server, &caller.access);
    let target = session_id(server, &other.access);
    let revoked = Fixture::global(server, "me.sessions.revoke");

    let answer = revoke(&api, &caller.access, &target).await;
    revoked.assert_answered(&answer, &[]);
    no_content(&answer, "other");
    ended(&api, &other, "revoked by another session").await;
    let answer = revoke(&api, &caller.access, &target).await;
    revoked.assert_answered(&answer, &[]);
    no_content(&answer, "repeated");
    let rows = listed(&list(&api, &caller.access).await);
    assert_eq!(
        listed_ids(&rows),
        BTreeSet::from([own.clone(), session_id(server, &kept.access)])
    );
    assert_eq!(audited(server, "session.logout", "success"), "1");

    let answer = revoke(&api, &caller.access, &own).await;
    revoked.assert_answered(&answer, &[]);
    no_content(&answer, "own");
    ended(&api, &caller, "revoked itself").await;
    assert_eq!(audited(server, "session.logout", "success"), "2");
    let rows = listed(&list(&api, &kept.access).await);
    assert_eq!(
        listed_ids(&rows),
        BTreeSet::from([session_id(server, &kept.access)])
    );
}

#[tokio::test]
async fn another_users_session_answers_as_a_missing_one() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let alice = password_session(server, "alice").await;
    add_user(server, "carol");
    set_password(server, "carol", PASSWORD).await;
    let carol = log_in(&api, "carol").await;
    let carols = session_id(server, &carol.access);

    let mut answers = Vec::new();
    for (path, what) in [
        (revoke_path(&carols), "another user's session"),
        (revoke_path(MISSING), "missing session"),
        (revoke_path("12"), "a number"),
        (
            revoke_path("00000000-0000-0000-0000-0000000000AB"),
            "not lowercase",
        ),
    ] {
        let answer = api.delete(&path).bearer(&alice.access).send().await;
        assert_eq!(answer.status, StatusCode::NOT_FOUND, "{what}: {answer:?}");
        assert_eq!(answer.header("cache-control"), Some("no-store"), "{what}");
        answers.push(answer.body);
    }
    assert!(answers.windows(2).all(|pair| pair[0] == pair[1]));
    let theirs = listed(&list(&api, &carol.access).await);
    assert_eq!(listed_ids(&theirs), BTreeSet::from([carols]));
    assert_eq!(refresh(&api, &carol).await, StatusCode::OK);
    assert_eq!(audited(server, "session.logout", "success"), "0");
}

#[tokio::test]
async fn a_new_password_ends_every_session_of_the_account() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let other = log_in(&api, "alice").await;
    add_user(server, "carol");
    set_password(server, "carol", PASSWORD).await;
    let carol = log_in(&api, "carol").await;

    let changed = change(&api, &caller.access, PASSWORD, NEW_PASSWORD).await;
    Fixture::global(server, "me.password").assert_answered(&changed, &[]);
    no_content(&changed, "change");
    ended(&api, &caller, "the caller").await;
    ended(&api, &other, "another session").await;
    assert_eq!(
        login_status(&api, "alice", PASSWORD).await,
        StatusCode::UNAUTHORIZED
    );
    let next = api
        .post(LOGIN)
        .json(&json!({"username": "alice", "password": NEW_PASSWORD}))
        .send()
        .await;
    assert_eq!(next.status, StatusCode::OK, "{next:?}");
    let next = ApiToken::new(next.json()["accessToken"].as_str().expect("access"));
    let rows = listed(&list(&api, &next).await);
    assert_eq!(
        listed_ids(&rows),
        BTreeSet::from([session_id(server, &next)])
    );
    assert_eq!(refresh(&api, &carol).await, StatusCode::OK);
    assert_eq!(audited(server, "authority.set-password", "success"), "1");
}

#[tokio::test]
async fn a_wrong_current_password_counts_toward_the_login_lock() {
    let listing = listing_server().await;
    let server = &listing.server;
    let owner = server.owner();
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let stored = "select password_hash from users where username = 'alice'";
    let before = server.sql(stored);

    let first = change(&api, &caller.access, "not the password", NEW_PASSWORD).await;
    Fixture::global(server, "me.password.wrong").assert_answered(&first, &[]);
    assert_eq!(first.status, StatusCode::FORBIDDEN, "{first:?}");
    assert_eq!(first.header("cache-control"), Some("no-store"));
    assert_eq!(first.header("WWW-Authenticate"), None);
    let mut refusals = vec![first];
    for _ in 0..3 {
        refusals.push(change(&api, &caller.access, "not the password", NEW_PASSWORD).await);
    }
    assert_eq!(
        login_status(&api, "alice", "not the password either").await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        server.sql(&format!(
            "select locked_until > now() + interval '14 minutes' \
                and locked_until <= now() + interval '15 minutes' \
             from users where id = '{owner}'"
        )),
        "t"
    );
    refusals.push(change(&api, &caller.access, PASSWORD, NEW_PASSWORD).await);
    assert_eq!(
        login_status(&api, "alice", PASSWORD).await,
        StatusCode::UNAUTHORIZED
    );
    for refusal in &refusals {
        assert_eq!(refusal.status, StatusCode::FORBIDDEN, "{refusal:?}");
        assert_eq!(refusal.body, refusals[0].body, "{refusal:?}");
        assert_eq!(
            refusal.header("content-type"),
            refusals[0].header("content-type")
        );
    }
    assert_eq!(server.sql(stored), before);
    assert_eq!(listed(&list(&api, &caller.access).await).len(), 1);
    assert_eq!(audited(server, "authority.set-password", "denied"), "5");

    server.sql(&format!(
        "update users set locked_until = now() - interval '1 second' where id = '{owner}'"
    ));
    for _ in 0..4 {
        let refused = change(&api, &caller.access, "not the password", NEW_PASSWORD).await;
        assert_eq!(refused.body, refusals[0].body);
    }
    no_content(
        &change(&api, &caller.access, PASSWORD, NEW_PASSWORD).await,
        "a success resets the count",
    );
    let next = log_in_with(&api, NEW_PASSWORD).await;
    let refused = change(&api, &next, "not the password", PASSWORD).await;
    assert_eq!(refused.body, refusals[0].body);
    assert_eq!(
        login_status(&api, "alice", NEW_PASSWORD).await,
        StatusCode::OK
    );

    server.sql(&format!(
        "update users set password_hash = null where id = '{owner}'"
    ));
    let without = change(&api, &next, NEW_PASSWORD, PASSWORD).await;
    assert_eq!(without.status, StatusCode::FORBIDDEN, "{without:?}");
    assert_eq!(without.body, refusals[0].body);
    assert_eq!(
        server.sql(&format!(
            "select password_hash is null from users where id = '{owner}'"
        )),
        "t"
    );
    assert_eq!(listed(&list(&api, &next).await).len(), 2);
}

async fn log_in_with(api: &Api, password: &str) -> ApiToken {
    let response = api
        .post(LOGIN)
        .json(&json!({"username": "alice", "password": password}))
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    ApiToken::new(response.json()["accessToken"].as_str().expect("access"))
}

#[tokio::test]
async fn a_new_password_outside_the_rules_changes_nothing() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let other = log_in(&api, "alice").await;
    let state =
        "select password_hash, failed_logins, locked_until from users where username = 'alice'";
    let before = server.sql(state);

    for (current, new, reason) in [
        (
            PASSWORD,
            "too short",
            "the password has fewer than 12 characters",
        ),
        (
            PASSWORD,
            &"x".repeat(129),
            "the password has more than 128 characters",
        ),
        (
            "not the password",
            "too short",
            "the password has fewer than 12 characters",
        ),
    ] {
        let refused = change(&api, &caller.access, current, new).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
        assert_eq!(refused.header("cache-control"), Some("no-store"));
        assert_eq!(refused.json(), json!({"error": reason}));
    }
    for body in [
        json!({"currentPassword": PASSWORD}),
        json!({"currentPassword": PASSWORD, "newPassword": NEW_PASSWORD, "extra": 1}),
    ] {
        let refused = api
            .post(CHANGE)
            .bearer(&caller.access)
            .json(&body)
            .send()
            .await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{body}: {refused:?}"
        );
    }
    assert_eq!(server.sql(state), before);
    assert_eq!(listed(&list(&api, &caller.access).await).len(), 2);
    assert_eq!(refresh(&api, &other).await, StatusCode::OK);
    assert_eq!(audited(server, "authority.set-password", "success"), "0");
}

#[tokio::test]
async fn every_end_of_a_session_answers_401_on_the_account_routes() {
    let listing = listing_server().await;
    let server = &listing.server;
    let owner = server.owner();
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let stored = "select password_hash from users where username = 'alice'";
    let session_ended = Fixture::global(server, "me.sessions.ended");
    let session_ended = &session_ended;
    let refused = |token: ApiToken, what: &'static str| {
        let api = api.clone();
        async move {
            for attempt in [
                api.get(SESSIONS).bearer(&token),
                api.delete(&revoke_path(MISSING)).bearer(&token),
                api.post(CHANGE)
                    .bearer(&token)
                    .json(&change_body(PASSWORD, NEW_PASSWORD)),
            ] {
                let answer = attempt.send().await;
                session_ended.assert_answered(&answer, &[]);
                invalid_token(&answer, what);
            }
        }
    };
    let before = server.sql(stored);

    refused(ApiToken::new(&format!("xoa{}", "0".repeat(64))), "unknown").await;
    refused(ApiToken::new("xoa123"), "malformed").await;

    let first = log_in(&api, "alice").await;
    let second = renew(&api, &first).await;
    refused(first.access.clone(), "superseded").await;
    server.sql(&format!(
        "update sessions set access_expires_at = now() - interval '1 second' where id = '{}'",
        session_id(server, &second.access)
    ));
    refused(second.access.clone(), "access token expired").await;

    let expired = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' where id = '{}'",
        session_id(server, &expired.access)
    ));
    refused(expired.access.clone(), "session expired").await;

    let logged_out = log_in(&api, "alice").await;
    log_out(&api, &logged_out).await;
    refused(logged_out.access.clone(), "logged out").await;

    let revoked = log_in(&api, "alice").await;
    let revoker = log_in(&api, "alice").await;
    no_content(
        &revoke(&api, &revoker.access, &session_id(server, &revoked.access)).await,
        "revoke",
    );
    refused(revoked.access.clone(), "revoked").await;

    let disabled = log_in(&api, "alice").await;
    server.sql(&format!(
        "update users set disabled_at = now() where id = '{owner}'"
    ));
    refused(disabled.access.clone(), "disabled user").await;
    server.sql(&format!(
        "update users set disabled_at = null where id = '{owner}'"
    ));

    assert_eq!(server.sql(stored), before);
    let reset = log_in(&api, "alice").await;
    set_password(server, "alice", PASSWORD).await;
    refused(reset.access.clone(), "password set by the operator").await;

    let unauthenticated = api.get(SESSIONS).send().await;
    assert_eq!(
        unauthenticated.status,
        StatusCode::UNAUTHORIZED,
        "{unauthenticated:?}"
    );
    assert_eq!(unauthenticated.single("WWW-Authenticate"), Ok("Bearer"));
    assert_eq!(unauthenticated.header("cache-control"), Some("no-store"));
}

#[tokio::test]
async fn a_live_key_is_refused_and_no_session_or_password_is_read() {
    let Listing { server, key } = listing_server().await;
    let server = server
        .log_statements(ServerConfig::new())
        .await
        .expect("server restarts with statement logging");
    let api = server.api();
    let session = password_session(&server, "alice").await;
    let state = "select (select string_agg(password_hash, '') from users), \
                        (select count(*) from sessions where revoked_at is null)";
    let before = server.sql(state);
    let own = session_id(&server, &session.access);
    let foreign = Fixture::global(&server, "me.sessions.api-key");

    for (method, path) in [
        (Method::GET, SESSIONS.to_owned()),
        (Method::DELETE, revoke_path(&own)),
        (Method::POST, CHANGE.to_owned()),
    ] {
        let request = api
            .request(method.clone(), &path)
            .bearer(&key)
            .json(&change_body(PASSWORD, NEW_PASSWORD));
        let (answer, statements) = server.statements_during(request.send()).await;
        assert_eq!(
            answer.status,
            StatusCode::FORBIDDEN,
            "{method} {path}: {answer:?}"
        );
        assert_eq!(answer.header("cache-control"), Some("no-store"));
        foreign.assert_answered(&answer, &[]);
        let reads: Vec<_> = statements
            .iter()
            .filter(|statement| {
                ["sessions", "password_hash"]
                    .iter()
                    .any(|name| statement.contains(name))
            })
            .collect();
        assert!(reads.is_empty(), "{method} {path}: {reads:?}");
    }
    assert_eq!(server.sql(state), before);
    assert_eq!(listed(&list(&api, &session.access).await).len(), 1);
}

fn header_list(response: &Response, name: &str) -> Vec<String> {
    response
        .headers
        .get_all(name)
        .iter()
        .flat_map(|value| value.to_str().expect("ASCII header value").split(','))
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn any_origin(response: &Response, what: &str) {
    assert_eq!(
        response.single("Access-Control-Allow-Origin"),
        Ok("*"),
        "{what}: {response:?}"
    );
    assert_eq!(
        response.header("Access-Control-Allow-Credentials"),
        None,
        "{what}: {response:?}"
    );
}

#[tokio::test]
async fn the_account_routes_answer_any_origin_without_credentials() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;
    let other = log_in(&api, "alice").await;

    for (path, method) in [
        (SESSIONS.to_owned(), "GET"),
        (revoke_path(MISSING), "DELETE"),
        (CHANGE.to_owned(), "POST"),
    ] {
        let what = format!("{method} {path}");
        let answer = api
            .request(Method::OPTIONS, &path)
            .header("Origin", ELSEWHERE)
            .header("Access-Control-Request-Method", method)
            .header(
                "Access-Control-Request-Headers",
                "authorization,content-type",
            )
            .send()
            .await;
        assert!(answer.status.is_success(), "{what}: {answer:?}");
        any_origin(&answer, &what);
        assert!(
            header_list(&answer, "Access-Control-Allow-Methods")
                .contains(&method.to_ascii_lowercase()),
            "{what}: {answer:?}"
        );
        let headers = header_list(&answer, "Access-Control-Allow-Headers");
        for header in ["authorization", "content-type"] {
            assert!(headers.contains(&header.to_owned()), "{what}: {answer:?}");
        }
    }

    let elsewhere = |request: Request| request.header("Origin", ELSEWHERE);
    let rows = elsewhere(api.get(SESSIONS).bearer(&session.access))
        .send()
        .await;
    assert_eq!(rows.status, StatusCode::OK, "{rows:?}");
    any_origin(&rows, "list");
    let revoked = elsewhere(api.delete(&revoke_path(&session_id(server, &other.access))))
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT, "{revoked:?}");
    any_origin(&revoked, "revoke");
    let refused = elsewhere(api.post(CHANGE).bearer(&session.access))
        .json(&change_body("not the password", NEW_PASSWORD))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    any_origin(&refused, "wrong password");
    let changed = elsewhere(api.post(CHANGE).bearer(&session.access))
        .json(&change_body(PASSWORD, NEW_PASSWORD))
        .send()
        .await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    any_origin(&changed, "change");
    let ended = elsewhere(api.get(SESSIONS).bearer(&session.access))
        .send()
        .await;
    invalid_token(&ended, "ended");
    any_origin(&ended, "ended");
    assert!(
        header_list(&ended, "Access-Control-Expose-Headers")
            .contains(&"www-authenticate".to_owned()),
        "{ended:?}"
    );
}

#[tokio::test]
async fn the_account_shows_when_its_password_was_last_changed() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = password_session(server, "alice").await;
    let changed_at = async |access: &ApiToken| {
        let answer = api.get(CHANGE).bearer(access).send().await;
        assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
        assert_eq!(answer.header("cache-control"), Some("no-store"));
        let body = answer.json();
        assert_eq!(body.as_object().map(|body| body.len()), Some(1), "{body}");
        let time = body["changedAt"].as_str().expect("a time").to_owned();
        assert!(time.ends_with('Z'), "{time}");
        server
            .sql(&format!(
                "select extract(epoch from clock_timestamp() - '{time}'::timestamptz)"
            ))
            .parse::<f64>()
            .expect("seconds")
    };
    let age = || {
        server.sql(
            "update users set password_changed_at = now() - interval '2 hours' \
             where username = 'alice'",
        )
    };
    age();
    assert!((7_200.0..7_260.0).contains(&changed_at(&caller.access).await));

    let wrong = change(&api, &caller.access, "not the password", NEW_PASSWORD).await;
    assert_eq!(wrong.status, StatusCode::FORBIDDEN, "{wrong:?}");
    assert!(changed_at(&caller.access).await >= 7_200.0);

    no_content(
        &change(&api, &caller.access, PASSWORD, NEW_PASSWORD).await,
        "change",
    );
    let next = api
        .post(LOGIN)
        .json(&json!({"username": "alice", "password": NEW_PASSWORD}))
        .send()
        .await;
    let next = ApiToken::new(next.json()["accessToken"].as_str().expect("access"));
    assert!(changed_at(&next).await < 60.0);

    age();
    let by_operator = password_session(server, "alice").await;
    assert!(changed_at(&by_operator.access).await < 60.0);
}
