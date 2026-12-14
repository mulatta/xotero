use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library};
use crate::support::seed;
use crate::support::server::{Server, OWNER};

const KEYS: &str = "/xotero/me/keys";

fn request(name: &str) -> Value {
    json!({
        "name": name,
        "access": {
            "user": {"library": true, "notes": false, "write": false, "files": false},
            "groups": {"all": {"library": false, "write": false}, "individual": []}
        }
    })
}

fn with_expiry(name: &str, expires: Value) -> Value {
    let mut body = request(name);
    body["expiresAt"] = expires;
    body
}

async fn issue(api: &Api, issuer: &ApiToken, body: &Value) -> Response {
    api.post(KEYS).key(issuer).json(body).send().await
}

async fn issued(api: &Api, issuer: &ApiToken, body: &Value) -> (i64, ApiToken, Value) {
    let response = issue(api, issuer, body).await;
    assert_eq!(response.status, StatusCode::CREATED, "{response:?}");
    let key = response.json();
    let token = ApiToken::new(key["token"].as_str().expect("issued token"));
    let id = key["id"].as_i64().expect("issued key ID");
    (id, token, key["expiresAt"].clone())
}

fn same_instant(server: &Server, reported: &Value, expected: &str) -> bool {
    let reported = reported.as_str().expect("expiry time");
    server.sql(&format!("select '{reported}'::timestamptz = {expected}")) == "t"
}

async fn listed(api: &Api, issuer: &ApiToken) -> Vec<Value> {
    let response = api.get(KEYS).key(issuer).send().await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    response.json().as_array().expect("key list").clone()
}

#[tokio::test]
async fn issued_keys_report_the_expiry_their_user_chose() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let issuer = &keys.owner.token;

    let (default_id, default, default_expiry) =
        issued(&api, issuer, &request("Default expiry")).await;
    let reported = default_expiry.as_str().expect("default expiry");
    assert_eq!(
        server.sql(&format!(
            "select abs(extract(epoch from \
             '{reported}'::timestamptz - (now() + interval '7 days'))) < 300"
        )),
        "t",
        "{reported}"
    );
    let (never_id, never, never_expiry) =
        issued(&api, issuer, &with_expiry("No expiry", Value::Null)).await;
    assert_eq!(never_expiry, Value::Null);
    let (chosen_id, chosen, chosen_expiry) = issued(
        &api,
        issuer,
        &with_expiry("Chosen expiry", json!("2031-02-03T04:05:06+09:00")),
    )
    .await;
    assert!(same_instant(
        &server,
        &chosen_expiry,
        "'2031-02-02T19:05:06Z'::timestamptz"
    ));

    for token in [&default, &never, &chosen] {
        let current = api.get("/keys/current").key(token).send().await;
        assert_eq!(current.status, StatusCode::OK, "{current:?}");
    }
    let rows = listed(&api, issuer).await;
    for (id, expiry) in [
        (default_id, &default_expiry),
        (never_id, &never_expiry),
        (chosen_id, &chosen_expiry),
    ] {
        let row = rows
            .iter()
            .find(|row| row["id"] == id)
            .unwrap_or_else(|| panic!("key {id} listed in {rows:?}"));
        assert_eq!(&row["expiresAt"], expiry, "{row}");
    }
}

#[tokio::test]
async fn past_or_malformed_expiry_issues_nothing() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let count = "select count(*) from api_keys";
    let before = server.sql(count);

    for expires in [
        json!("2001-02-03T04:05:06Z"),
        json!("tomorrow"),
        json!("2031-02-30T04:05:06Z"),
        json!("2031-02-03 04:05:06"),
        json!(1_900_000_000),
        json!({}),
    ] {
        let refused = issue(
            &api,
            &keys.owner.token,
            &with_expiry("Refused", expires.clone()),
        )
        .await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{expires}: {refused:?}"
        );
    }
    assert_eq!(server.sql(count), before);
}

#[tokio::test]
async fn expired_key_is_refused_like_a_revoked_key_and_stays_listed() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let issuer = &keys.owner.token;
    let (expired_id, expired, _) = issued(
        &api,
        issuer,
        &with_expiry("Soon expired", json!("2031-02-03T04:05:06Z")),
    )
    .await;
    let (_, never, _) = issued(&api, issuer, &with_expiry("No expiry", Value::Null)).await;
    let items = Library::User(OWNER).path("/items?format=versions&since=0");
    let read = api.get(&items).key(&expired).send().await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");

    server.sql(&format!(
        "update api_keys set expires_at = now() - interval '1 second' where id = {expired_id}"
    ));

    for path in [items.as_str(), "/keys/current"] {
        let refused = api.get(path).key(&expired).send().await;
        let revoked = api.get(path).key(&keys.revoked.token).send().await;
        assert_eq!(revoked.status, StatusCode::FORBIDDEN, "{path}: {revoked:?}");
        assert_eq!(
            (refused.status, refused.body),
            (revoked.status, revoked.body),
            "{path}"
        );
    }
    let refused = issue(&api, &expired, &request("From expired")).await;
    let revoked = issue(&api, &keys.revoked.token, &request("From revoked")).await;
    assert_eq!(
        (refused.status, refused.body),
        (revoked.status, revoked.body)
    );

    let rows = listed(&api, issuer).await;
    let row = rows
        .iter()
        .find(|row| row["id"] == expired_id)
        .unwrap_or_else(|| panic!("expired key listed in {rows:?}"));
    assert!(row["expiresAt"].is_string(), "{row}");
    assert_eq!(row["revokedAt"], Value::Null, "{row}");

    for token in [&never, issuer] {
        let read = api.get(&items).key(token).send().await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
    }
}
