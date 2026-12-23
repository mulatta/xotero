use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::Api;
use crate::support::ids::ApiToken;
use crate::support::seed;
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::password_session;

const LIBRARIES: &str = "/v1/libraries";
const CURRENT: &str = "/v1/me/keys/current";

async fn status(api: &Api, key: &ApiToken) -> StatusCode {
    api.get(LIBRARIES).bearer(key).send().await.status
}

#[tokio::test]
async fn api_key_required_off_bootstrap_paths() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();

    let anonymous = api.get(LIBRARIES).send().await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED, "{anonymous:?}");
    for scheme in ["Bearer ", "bEaReR  "] {
        let keyed = api
            .get(LIBRARIES)
            .header(
                "Authorization",
                &format!("{scheme}{}", keys.owner.token.as_str()),
            )
            .send()
            .await;
        assert_eq!(keyed.status, StatusCode::OK, "{scheme:?}: {keyed:?}");
    }
}

#[tokio::test]
async fn the_zotero_header_and_keys_current_are_gone() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();

    let anonymous = api.get(LIBRARIES).send().await;
    let header = api
        .get(LIBRARIES)
        .header("Zotero-API-Key", keys.owner.token.as_str())
        .send()
        .await;
    assert_eq!(
        (header.status, &header.body),
        (anonymous.status, &anonymous.body),
        "{header:?}"
    );
    let current = api
        .get("/keys/current")
        .bearer(&keys.owner.token)
        .send()
        .await;
    assert_eq!(current.status, StatusCode::NOT_FOUND, "{current:?}");
}

#[tokio::test]
async fn the_recovery_variables_are_not_read() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let recovery = ApiToken::new("recoverytoken");
    let file = server.dir().join("recovery");
    std::fs::write(&file, recovery.as_str()).expect("write the recovery key file");
    let config = ServerConfig {
        environment: vec![
            ("XOTERO_KEYS", format!("rw:{}", file.display())),
            ("XOTERO_RECOVERY_USER_ID", server.owner().to_owned()),
        ],
        ..ServerConfig::new()
    };

    let server = server
        .restart(config)
        .await
        .expect("server starts with the variables set");

    assert_eq!(
        status(&server.api(), &recovery).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn unknown_and_revoked_keys_fail_closed() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();

    assert_eq!(
        status(&api, &ApiToken::new("unknowntoken")).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        status(&api, &keys.revoked.token).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn revocation_takes_effect_on_the_next_request() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    assert_eq!(status(&api, &keys.owner.token).await, StatusCode::OK);

    server.sql(&format!(
        "update api_keys set revoked_at = now() where id = '{}'",
        keys.owner.id
    ));

    assert_eq!(
        status(&api, &keys.owner.token).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn a_key_revokes_itself_and_a_session_cannot_use_that_route() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let session = password_session(&server, "bob").await;

    let by_session = api.delete(CURRENT).bearer(&session.access).send().await;
    assert_eq!(by_session.status, StatusCode::FORBIDDEN, "{by_session:?}");
    assert_eq!(status(&api, &keys.bob_full.token).await, StatusCode::OK);

    let revoked = api
        .delete(CURRENT)
        .bearer(&keys.bob_full.token)
        .send()
        .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT, "{revoked:?}");
    assert!(revoked.body.is_empty(), "{revoked:?}");
    assert_eq!(
        status(&api, &keys.bob_full.token).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(status(&api, &keys.bob_limited.token).await, StatusCode::OK);

    let listed = api.get("/v1/me/keys").bearer(&session.access).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    for row in listed.json().as_array().expect("key list") {
        let revoked =
            [keys.bob_full.id, keys.revoked.id].contains(&row["id"].as_str().expect("id"));
        assert_eq!(row["revokedAt"] != Value::Null, revoked, "{row}");
    }
}

#[tokio::test]
async fn database_stores_only_fixed_length_key_digests() {
    let (server, keys) = seed::key_auth_server().await;
    let first = issued_key(&server, OWNER_USERNAME).await;
    let second = issued_key(&server, OWNER_USERNAME).await;
    let bob = issued_key(&server, "bob").await;

    let mut issued: Vec<String> = [
        &keys.owner.token,
        &keys.bob_limited.token,
        &keys.bob_full.token,
        &keys.revoked.token,
        &first,
        &second,
        &bob,
    ]
    .map(seed::digest)
    .to_vec();
    issued.sort_unstable();
    assert_eq!(
        server.sql(
            "select string_agg(encode(token_hash, 'hex'), ',' order by encode(token_hash, 'hex')) \
             from api_keys"
        ),
        issued.join(",")
    );
    assert_eq!(
        server.sql("select count(*) from api_keys where octet_length(token_hash) = 32"),
        "7"
    );
    assert_eq!(
        server
            .sql("select count(*) from api_keys where encode(token_hash, 'escape') like '%token%'"),
        "0"
    );
}

async fn issued_key(server: &Server<'_>, username: &str) -> ApiToken {
    let session = password_session(server, username).await;
    let issued = server
        .api()
        .post("/v1/me/keys")
        .bearer(&session.access)
        .json(&json!({"name": "Issued", "libraries": []}))
        .send()
        .await;
    assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
    ApiToken::new(issued.json()["token"].as_str().expect("issued token"))
}

async fn last_use(api: &Api, session: &ApiToken, id: &str) -> Value {
    let listed = api.get("/v1/me/keys").bearer(session).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let rows = listed.json();
    let row = rows
        .as_array()
        .expect("key list")
        .iter()
        .find(|row| row["id"] == id)
        .unwrap_or_else(|| panic!("{id} in {rows}"));
    assert!(
        row.as_object().expect("key").contains_key("lastUsedAt"),
        "{row}"
    );
    row["lastUsedAt"].clone()
}

fn minutes_ago(server: &Server<'_>, time: &Value) -> String {
    let time = time.as_str().unwrap_or_else(|| panic!("a time: {time}"));
    server.sql(&format!(
        "select round(extract(epoch from now() - '{time}'::timestamptz) / 60)"
    ))
}

#[tokio::test]
async fn a_key_shows_its_last_use_to_ten_minutes() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let session = password_session(&server, "bob").await.access;
    let key = &keys.bob_full;
    let set = |minutes: u32| {
        server.sql(&format!(
            "update api_keys set last_used_at = now() - interval '{minutes} minutes' \
             where id = '{}'",
            key.id
        ))
    };
    assert_eq!(last_use(&api, &session, key.id).await, Value::Null);

    assert_eq!(status(&api, &key.token).await, StatusCode::OK);
    let used = last_use(&api, &session, key.id).await;
    assert_eq!(minutes_ago(&server, &used), "0");
    assert_eq!(
        last_use(&api, &session, keys.bob_limited.id).await,
        Value::Null
    );

    set(9);
    assert_eq!(status(&api, &key.token).await, StatusCode::OK);
    let used = last_use(&api, &session, key.id).await;
    assert_eq!(minutes_ago(&server, &used), "9");

    set(11);
    assert_eq!(status(&api, &key.token).await, StatusCode::OK);
    let used = last_use(&api, &session, key.id).await;
    assert_eq!(minutes_ago(&server, &used), "0");
}

#[tokio::test]
async fn a_refused_key_has_no_new_last_use() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let session = password_session(&server, "bob").await.access;
    assert_eq!(
        status(&api, &keys.revoked.token).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(last_use(&api, &session, keys.revoked.id).await, Value::Null);
}

#[tokio::test]
async fn a_key_on_a_route_that_takes_no_key_is_a_use() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let session = password_session(&server, "bob").await.access;
    let refused = api
        .get("/v1/me/sessions")
        .bearer(&keys.bob_full.token)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    let used = last_use(&api, &session, keys.bob_full.id).await;
    assert_eq!(minutes_ago(&server, &used), "0");
}

#[tokio::test]
async fn a_request_with_a_key_does_not_wait_to_note_its_use() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let mut other = server.session();
    let held = other.query(&format!(
        "begin; select 'held' from api_keys where id = '{}' for update;",
        keys.owner.id
    ));
    assert_eq!(held, "held");
    let answered = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        status(&api, &keys.owner.token),
    )
    .await;
    assert_eq!(answered, Ok(StatusCode::OK));
}

#[tokio::test]
async fn a_key_still_reads_when_the_database_refuses_writes() {
    let (server, keys) = seed::key_auth_server().await;
    let database = server.sql("select current_database()");
    server.sql(&format!(
        "alter database {database} set default_transaction_read_only = on"
    ));
    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("server starts");
    assert_eq!(
        status(&server.api(), &keys.owner.token).await,
        StatusCode::OK
    );
}
