use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Request, Response};
use crate::support::fixtures::{bob, listing_server, BobKey, LISTING_KEY_ID};
use crate::support::ids::ApiToken;
use crate::support::seed::{personal_library, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::Server;
use crate::support::sessions::{log_in, log_out, password_session, renew, set_password, PASSWORD};

const KEYS: &str = "/v1/me/keys";
const ELSEWHERE: &str = "https://elsewhere.example.test";
const LIBRARIES: &str = "/v1/libraries";
const BOB_KEY_ID: &str = "00000000-0000-0000-0000-000000007202";
const MISSING: &str = "00000000-0000-0000-0000-000000999999";

fn scope(library: &str, write: bool, files: bool) -> Value {
    json!({"library": library, "write": write, "files": files})
}

fn request(name: &str) -> Value {
    json!({"name": name, "libraries": []})
}

fn with_expiry(name: &str, expires: Value) -> Value {
    let mut body = request(name);
    body["expiresAt"] = expires;
    body
}

fn revoke_path(id: &str) -> String {
    format!("{KEYS}/{id}")
}

async fn issued(request: Request, body: &Value) -> (String, ApiToken, Value) {
    let response = request.json(body).send().await;
    assert_eq!(response.status, StatusCode::CREATED, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    let key = response.json();
    let token = ApiToken::new(key["token"].as_str().expect("issued token"));
    let id = key["id"].as_str().expect("issued key ID").to_owned();
    (id, token, key)
}

fn rows(response: &Response) -> Vec<Value> {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    response.json().as_array().expect("key list").clone()
}

fn row<'r>(rows: &'r [Value], id: &str) -> &'r Value {
    rows.iter()
        .find(|row| row["id"] == id)
        .unwrap_or_else(|| panic!("key {id} listed in {rows:?}"))
}

fn ids(rows: &[Value]) -> Vec<&str> {
    rows.iter()
        .map(|row| row["id"].as_str().expect("key ID"))
        .collect()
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
            "select {column} = '{text}'::timestamptz from api_keys where id = '{id}'"
        )),
        "t",
        "{column} of {id}: {text}"
    );
}

async fn reads(api: &Api, token: &ApiToken) -> StatusCode {
    api.get(LIBRARIES).bearer(token).send().await.status
}

fn audited(server: &Server<'_>, action: &str, outcome: &str) -> String {
    server.sql(&format!(
        "select count(*) from audit_events \
         where action = '{action}' and outcome = '{outcome}' \
           and actor_user_id = '{owner}' and subject_user_id = '{owner}'",
        owner = server.owner()
    ))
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
}

#[tokio::test]
async fn a_session_lists_issues_and_revokes_its_users_keys() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;

    let listed = rows(&api.get(KEYS).bearer(&session.access).send().await);
    assert_eq!(ids(&listed), [LISTING_KEY_ID], "{listed:?}");
    let fixture = row(&listed, LISTING_KEY_ID);
    rfc3339(server, &fixture["createdAt"], "created_at", LISTING_KEY_ID);
    assert_eq!(fixture["revokedAt"], Value::Null);
    assert_eq!(fixture["expiresAt"], Value::Null);
    assert_eq!(
        fixture["libraries"]
            .as_array()
            .expect("libraries of the key")
            .len(),
        2,
        "{fixture}"
    );

    let (default_id, default, issued_default) = issued(
        api.post(KEYS).bearer(&session.access),
        &request("Default expiry"),
    )
    .await;
    assert_eq!(issued_default["name"], "Default expiry");
    assert_eq!(issued_default["libraries"], json!([]));
    rfc3339(
        server,
        &issued_default["createdAt"],
        "created_at",
        &default_id,
    );
    rfc3339(
        server,
        &issued_default["expiresAt"],
        "expires_at",
        &default_id,
    );
    assert_eq!(
        server.sql(&format!(
            "select abs(extract(epoch from expires_at - (now() + interval '7 days'))) < 300 \
             from api_keys where id = '{default_id}'"
        )),
        "t"
    );
    let (never_id, never, issued_never) = issued(
        api.post(KEYS).bearer(&session.access),
        &with_expiry("No expiry", Value::Null),
    )
    .await;
    assert_eq!(issued_never["expiresAt"], Value::Null);
    let (chosen_id, chosen, issued_chosen) = issued(
        api.post(KEYS).bearer(&session.access),
        &with_expiry("Chosen expiry", json!("2031-02-03T04:05:06+09:00")),
    )
    .await;
    assert_eq!(issued_chosen["expiresAt"], "2031-02-02T19:05:06Z");

    for token in [&default, &never, &chosen] {
        assert_eq!(reads(&api, token).await, StatusCode::OK);
    }
    let listed = rows(&api.get(KEYS).bearer(&session.access).send().await);
    assert_eq!(
        ids(&listed),
        [
            LISTING_KEY_ID,
            default_id.as_str(),
            never_id.as_str(),
            chosen_id.as_str()
        ]
    );
    for (id, issued) in [
        (&default_id, &issued_default),
        (&never_id, &issued_never),
        (&chosen_id, &issued_chosen),
    ] {
        let mut expected = issued.clone();
        expected.as_object_mut().expect("key").remove("token");
        assert_eq!(issued["lastUsedAt"], Value::Null);
        assert!(row(&listed, id)["lastUsedAt"].is_string());
        expected["lastUsedAt"] = row(&listed, id)["lastUsedAt"].clone();
        assert_eq!(row(&listed, id), &expected);
    }

    let revoked = api
        .delete(&revoke_path(&chosen_id))
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT, "{revoked:?}");
    assert_eq!(revoked.header("cache-control"), Some("no-store"));
    assert_eq!(reads(&api, &chosen).await, StatusCode::UNAUTHORIZED);
    assert_eq!(reads(&api, &never).await, StatusCode::OK);
    let again = api
        .delete(&revoke_path(&chosen_id))
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(again.status, StatusCode::NO_CONTENT, "{again:?}");
    let listed = rows(&api.get(KEYS).bearer(&session.access).send().await);
    rfc3339(
        server,
        &row(&listed, &chosen_id)["revokedAt"],
        "revoked_at",
        &chosen_id,
    );

    assert_eq!(audited(server, "keys.list", "success"), "3");
    assert_eq!(audited(server, "keys.create", "success"), "3");
    assert_eq!(audited(server, "keys.revoke", "success"), "1");
    assert_eq!(audited(server, "keys.revoke", "noop"), "1");
}

#[tokio::test]
async fn a_session_reaches_only_its_own_users_keys() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let bob_token = ApiToken::new("bobsessionkeystoken");
    bob(
        server,
        &[BobKey {
            id: BOB_KEY_ID,
            token: &bob_token,
        }],
    );
    let carol = server.sql(
        "with l as (insert into library(kind) values ('personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('carol', 'carol') returning id), \
              p as (insert into personal_libraries(user_id, library_id) \
                    select u.id, l.id from u, l returning user_id) \
         select user_id from p",
    );
    let alice = password_session(server, "alice").await;
    let bobs = password_session(server, "bob").await;
    let carols = password_session(server, "carol").await;

    let listed = rows(&api.get(KEYS).bearer(&alice.access).send().await);
    assert_eq!(ids(&listed), [LISTING_KEY_ID]);
    let listed = rows(&api.get(KEYS).bearer(&bobs.access).send().await);
    assert_eq!(ids(&listed), [BOB_KEY_ID]);
    let listed = rows(&api.get(KEYS).bearer(&carols.access).send().await);
    assert_eq!(ids(&listed), Vec::<&str>::new());

    for (id, what) in [(BOB_KEY_ID, "another user's key"), (MISSING, "missing key")] {
        let refused = api
            .delete(&revoke_path(id))
            .bearer(&alice.access)
            .send()
            .await;
        assert_eq!(refused.status, StatusCode::NOT_FOUND, "{what}: {refused:?}");
    }
    let refused = api
        .delete(&revoke_path(LISTING_KEY_ID))
        .bearer(&bobs.access)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::NOT_FOUND, "{refused:?}");
    let refused = api
        .delete(&revoke_path(LISTING_KEY_ID))
        .bearer(&carols.access)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::NOT_FOUND, "{refused:?}");
    let malformed = api
        .delete(&revoke_path("7202"))
        .bearer(&alice.access)
        .send()
        .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST, "{malformed:?}");
    assert_eq!(reads(&api, &bob_token).await, StatusCode::OK);
    assert_eq!(reads(&api, &listing.key).await, StatusCode::OK);

    let grouped = json!({"name": "Group key", "libraries": [scope(GROUP_LIBRARY, true, true)]});
    let (_, group_key, issued_group) = issued(api.post(KEYS).bearer(&alice.access), &grouped).await;
    assert_eq!(issued_group["libraries"], grouped["libraries"]);
    assert_eq!(reads(&api, &group_key).await, StatusCode::OK);
    let refused = api
        .post(KEYS)
        .bearer(&carols.access)
        .json(&grouped)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from api_keys where user_id = '{carol}'"
        )),
        "0"
    );
}

#[tokio::test]
async fn an_api_key_cannot_list_issue_or_revoke_keys() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;
    let (target, target_token, _) =
        issued(api.post(KEYS).bearer(&session.access), &request("Target")).await;
    let keys = "select count(*), count(revoked_at) from api_keys";
    let before = server.sql(keys);
    let denials = |action: &str| {
        server.sql(&format!(
            "select count(*) from audit_events where action = '{action}' and outcome = 'denied'"
        ))
    };

    for (attempt, action) in [
        (api.get(KEYS), "keys.list"),
        (api.post(KEYS).json(&request("Refused")), "keys.create"),
        (api.delete(&revoke_path(&target)), "keys.revoke"),
        (api.delete(&revoke_path(LISTING_KEY_ID)), "keys.revoke"),
    ] {
        let denied: i64 = denials(action).parse().expect("count");
        let refused = attempt.bearer(&listing.key).send().await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{action}: {refused:?}"
        );
        assert!(!String::from_utf8_lossy(&refused.body).contains("token"));
        assert_eq!(denials(action), (denied + 1).to_string(), "{action}");
    }
    assert_eq!(server.sql(keys), before);
    assert_eq!(reads(&api, &target_token).await, StatusCode::OK);
    assert_eq!(reads(&api, &listing.key).await, StatusCode::OK);
}

#[tokio::test]
async fn every_end_of_a_session_answers_401_on_the_key_routes() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let count = "select count(*) from api_keys";
    let before = server.sql(count);
    let refused = |token: ApiToken, what: &'static str| {
        let api = api.clone();
        async move {
            for attempt in [
                api.get(KEYS).bearer(&token),
                api.post(KEYS).bearer(&token).json(&request("Refused")),
                api.delete(&revoke_path(LISTING_KEY_ID)).bearer(&token),
            ] {
                invalid_token(&attempt.send().await, what);
            }
        }
    };
    let alive = |token: ApiToken| {
        let api = api.clone();
        async move {
            let answer = api.get(KEYS).bearer(&token).send().await;
            assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
        }
    };

    refused(ApiToken::new(&format!("xoa{}", "0".repeat(64))), "unknown").await;
    refused(ApiToken::new("xoa123"), "malformed").await;

    let first = log_in(&api, "alice").await;
    alive(first.access.clone()).await;
    let second = renew(&api, &first).await;
    refused(first.access.clone(), "superseded").await;
    alive(second.access.clone()).await;
    server.sql(&format!(
        "update sessions set access_expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        second.access.as_str()
    ));
    refused(second.access.clone(), "access token expired").await;

    let ended = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        ended.access.as_str()
    ));
    refused(ended.access.clone(), "session expired").await;

    let logged_out = log_in(&api, "alice").await;
    alive(logged_out.access.clone()).await;
    log_out(&api, &logged_out).await;
    refused(logged_out.access.clone(), "logged out").await;

    let disabled = log_in(&api, "alice").await;
    alive(disabled.access.clone()).await;
    let owner = server.owner();
    server.sql(&format!(
        "update users set disabled_at = now() where id = '{owner}'"
    ));
    refused(disabled.access.clone(), "disabled user").await;
    server.sql(&format!(
        "update users set disabled_at = null where id = '{owner}'"
    ));

    let changed = log_in(&api, "alice").await;
    alive(changed.access.clone()).await;
    set_password(server, "alice", "a brand new password").await;
    refused(changed.access.clone(), "new password").await;

    assert_eq!(server.sql(count), before);
    assert_eq!(reads(&api, &listing.key).await, StatusCode::OK);
}

fn listed(response: &Response, name: &str) -> Vec<String> {
    response
        .headers
        .get_all(name)
        .iter()
        .flat_map(|value| value.to_str().expect("ASCII header value").split(','))
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

async fn preflight(api: &Api, path: &str, method: &str) -> Response {
    api.request(Method::OPTIONS, path)
        .header("Origin", ELSEWHERE)
        .header("Access-Control-Request-Method", method)
        .header(
            "Access-Control-Request-Headers",
            "authorization,content-type",
        )
        .send()
        .await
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
async fn the_key_routes_answer_any_origin_without_credentials() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;
    let unknown = ApiToken::new(&format!("xoa{}", "0".repeat(64)));

    for (path, method) in [
        (KEYS, "GET"),
        (KEYS, "POST"),
        (revoke_path(MISSING).as_str(), "DELETE"),
        ("/v1/me/keys/current", "DELETE"),
    ] {
        let what = format!("{method} {path}");
        let answer = preflight(&api, path, method).await;
        assert!(answer.status.is_success(), "{what}: {answer:?}");
        any_origin(&answer, &what);
        assert!(
            listed(&answer, "Access-Control-Allow-Methods").contains(&method.to_ascii_lowercase()),
            "{what}: {answer:?}"
        );
        let headers = listed(&answer, "Access-Control-Allow-Headers");
        for header in ["authorization", "content-type"] {
            assert!(headers.contains(&header.to_owned()), "{what}: {answer:?}");
        }
    }

    let listed_keys = api
        .get(KEYS)
        .bearer(&session.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(listed_keys.status, StatusCode::OK, "{listed_keys:?}");
    any_origin(&listed_keys, "list");
    let issued = api
        .post(KEYS)
        .bearer(&session.access)
        .header("Origin", ELSEWHERE)
        .json(&request("Elsewhere"))
        .send()
        .await;
    assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
    any_origin(&issued, "issue");
    let id = issued.json()["id"]
        .as_str()
        .expect("issued key ID")
        .to_owned();
    let revoked = api
        .delete(&revoke_path(&id))
        .bearer(&session.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT, "{revoked:?}");
    any_origin(&revoked, "revoke");
    let refused = api
        .get(KEYS)
        .bearer(&unknown)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    invalid_token(&refused, "unknown");
    any_origin(&refused, "unknown");
    assert!(
        listed(&refused, "Access-Control-Expose-Headers").contains(&"www-authenticate".to_owned()),
        "{refused:?}"
    );

    let admin_keys = format!("/v1/admin/users/{}/keys", server.owner());
    let answer = preflight(&api, &admin_keys, "GET").await;
    assert!(answer.status.is_success(), "{answer:?}");
    any_origin(&answer, "admin keys");
    assert!(
        listed(&answer, "Access-Control-Allow-Methods").contains(&"get".to_owned()),
        "{answer:?}"
    );
}

#[tokio::test]
async fn the_key_routes_refuse_a_request_without_credentials() {
    let listing = listing_server().await;
    let api = listing.server.api();
    let unauthenticated = api.get(KEYS).send().await;
    assert_eq!(
        unauthenticated.status,
        StatusCode::UNAUTHORIZED,
        "{unauthenticated:?}"
    );
    assert_eq!(unauthenticated.single("WWW-Authenticate"), Ok("Bearer"));
}

#[tokio::test]
async fn a_key_is_issued_for_libraries_its_user_reaches_with_both_flags_named() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    bob(server, &[]);
    server.sql(&format!(
        "insert into group_memberships (group_id, user_id, role) \
         values ('{GROUP}', '{BOB}', 'member'); \
         update groups set library_editing = 'admins' where id = '{GROUP}'"
    ));
    let alice = password_session(server, "alice").await;
    let bobs = password_session(server, "bob").await;
    let own = personal_library(server, server.owner());
    let libraries = |token: ApiToken| {
        let api = api.clone();
        async move {
            let answer = api.get(LIBRARIES).bearer(&token).send().await;
            assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
            answer.json()["libraries"].clone()
        }
    };

    let (_, scoped, key) = issued(
        api.post(KEYS).bearer(&alice.access),
        &json!({"name": "Scoped", "libraries": [scope(&own, false, true)]}),
    )
    .await;
    assert_eq!(key["libraries"], json!([scope(&own, false, true)]));
    let mut fields: Vec<_> = key.as_object().expect("key").keys().cloned().collect();
    fields.sort_unstable();
    assert_eq!(
        fields,
        [
            "createdAt",
            "expiresAt",
            "id",
            "lastUsedAt",
            "libraries",
            "name",
            "revokedAt",
            "token"
        ]
    );
    assert_eq!(
        libraries(scoped).await,
        json!([{
            "id": own, "kind": "personal", "group": null, "role": null, "head": 0,
            "write": false, "files": true, "write_files": false,
        }])
    );

    let (_, nothing, key) = issued(api.post(KEYS).bearer(&alice.access), &request("Nothing")).await;
    assert_eq!(key["libraries"], json!([]));
    assert_eq!(libraries(nothing).await, json!([]));

    let (_, lowered, key) = issued(
        api.post(KEYS).bearer(&bobs.access),
        &json!({"name": "Lowered", "libraries": [scope(GROUP_LIBRARY, true, true)]}),
    )
    .await;
    assert_eq!(key["libraries"], json!([scope(GROUP_LIBRARY, true, true)]));
    assert_eq!(
        libraries(lowered).await,
        json!([{
            "id": GROUP_LIBRARY, "kind": "group", "group": GROUP, "role": null, "head": 0,
            "write": false, "files": true, "write_files": false,
        }])
    );

    let count = "select count(*) from api_keys";
    let before = server.sql(count);
    for body in [
        json!({"name": "No libraries"}),
        json!({"name": "Old body", "libraries": [], "access": {"user": {"library": true}}}),
        json!({"name": "No files flag", "libraries": [{"library": own, "write": true}]}),
        json!({"name": "No write flag", "libraries": [{"library": own, "files": true}]}),
        json!({"name": "Notes", "libraries": [
            {"library": own, "write": true, "files": true, "notes": true}
        ]}),
        json!({"name": "Twice", "libraries": [scope(&own, true, true), scope(&own, false, false)]}),
        json!({"name": "Not an id", "libraries": [scope("11", true, true)]}),
    ] {
        let refused = api
            .post(KEYS)
            .bearer(&alice.access)
            .json(&body)
            .send()
            .await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{body}: {refused:?}"
        );
    }
    for (library, what) in [
        (BOB_LIBRARY, "another user's library"),
        (MISSING, "no library"),
    ] {
        let refused = api
            .post(KEYS)
            .bearer(&alice.access)
            .json(&json!({"name": "Refused", "libraries": [scope(library, false, false)]}))
            .send()
            .await;
        assert_eq!(refused.status, StatusCode::FORBIDDEN, "{what}: {refused:?}");
        assert_eq!(refused.json(), json!({"code": "denied"}), "{what}");
    }
    assert_eq!(server.sql(count), before);
}
