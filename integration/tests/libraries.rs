use std::path::Path;

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::source::digest;
use crate::support::api::Api;
use crate::support::fixtures::Fixture;
use crate::support::ids::ApiToken;
use crate::support::seed::{self, personal_library, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, OWNER_USERNAME};
use crate::support::sessions::password_session;

const LIBRARIES: &str = "/v1/libraries";

fn personal(id: &str, write: bool, files: bool, write_files: bool) -> Value {
    json!({
        "id": id,
        "kind": "personal",
        "group": null,
        "role": null,
        "head": 0,
        "write": write,
        "files": files,
        "write_files": write_files,
    })
}

fn group(write: bool, files: bool, write_files: bool) -> Value {
    json!({
        "id": GROUP_LIBRARY,
        "kind": "group",
        "group": GROUP,
        "role": null,
        "head": 0,
        "write": write,
        "files": files,
        "write_files": write_files,
    })
}

fn with(role: &str, mut library: Value) -> Value {
    library["role"] = json!(role);
    library
}

fn by_id(mut libraries: Vec<Value>) -> Vec<Value> {
    libraries.sort_by_key(|library| library["id"].as_str().expect("library id").to_owned());
    libraries
}

async fn listed(api: &Api, credential: &ApiToken) -> Vec<Value> {
    let response = api.get(LIBRARIES).bearer(credential).send().await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    response.json()["libraries"]
        .as_array()
        .expect("libraries")
        .clone()
}

async fn account(api: &Api, credential: &ApiToken) -> Value {
    let response = api.get(LIBRARIES).bearer(credential).send().await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    response.json()["account"].clone()
}

fn group_settings(server: &Server<'_>, library_editing: &str, file_editing: &str) {
    server.sql(&format!(
        "update groups set library_editing = '{library_editing}', \
         file_editing = '{file_editing}' where id = '{GROUP}'"
    ));
}

#[tokio::test]
async fn a_session_lists_its_own_library_and_its_groups_with_what_it_may_do() {
    let (server, _) = seed::key_auth_server().await;
    let api = server.api();
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    let bob = password_session(&server, "bob").await.access;
    let own = personal_library(&server, server.owner());

    for (library_editing, file_editing, owner_files, member, member_files) in [
        ("admins", "admins", true, false, false),
        ("admins", "members", true, false, false),
        ("members", "admins", true, true, false),
        ("members", "members", true, true, true),
        ("members", "none", false, true, false),
    ] {
        group_settings(&server, library_editing, file_editing);
        assert_eq!(
            listed(&api, &alice).await,
            by_id(vec![
                with("owner", personal(&own, true, true, true)),
                with("owner", group(true, true, owner_files))
            ]),
            "owner, {library_editing} {file_editing}"
        );
        assert_eq!(
            listed(&api, &bob).await,
            by_id(vec![
                with("owner", personal(BOB_LIBRARY, true, true, true)),
                with("member", group(member, true, member_files))
            ]),
            "member, {library_editing} {file_editing}"
        );
    }
}

#[tokio::test]
async fn the_list_names_the_role_of_a_session_and_none_for_a_key() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob = password_session(&server, "bob").await.access;
    group_settings(&server, "members", "members");
    for role in ["member", "admin"] {
        server.sql(&format!(
            "update group_memberships set role = '{role}' where user_id = '{BOB}'"
        ));
        assert_eq!(
            listed(&api, &bob).await,
            by_id(vec![
                with("owner", personal(BOB_LIBRARY, true, true, true)),
                with(role, group(true, true, true))
            ])
        );
        assert_eq!(
            listed(&api, &keys.bob_full.token).await,
            by_id(vec![
                personal(BOB_LIBRARY, true, true, true),
                group(true, true, true)
            ])
        );
    }
}

#[tokio::test]
async fn the_list_names_the_account_of_the_credential() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    let bob = password_session(&server, "bob").await.access;
    let owner = server.sql(&format!(
        "select user_id from group_memberships where group_id = '{GROUP}' and role = 'owner'"
    ));

    assert_eq!(owner, server.owner());
    assert!(listed(&api, &bob)
        .await
        .contains(&with("member", group(false, true, false))));
    for (credential, user) in [
        (&alice, server.owner()),
        (&keys.owner.token, server.owner()),
        (&bob, BOB),
        (&keys.bob_full.token, BOB),
        (&keys.bob_limited.token, BOB),
    ] {
        assert_eq!(account(&api, credential).await, json!(user));
    }
}

#[tokio::test]
async fn the_list_names_the_build_of_the_server() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../xotero");
    let built = digest(
        &source,
        &["Cargo.toml", "../Cargo.lock", "migrations", "src"],
    )
    .expect("the source of the server");
    for credential in [&alice, &keys.bob_limited.token] {
        let response = api.get(LIBRARIES).bearer(credential).send().await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        assert_eq!(
            response.json()["build"],
            json!(built),
            "XOTERO_BIN is built from this source"
        );
    }
}

#[tokio::test]
async fn a_key_lists_only_the_libraries_it_names_with_the_lower_of_both_flags() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let own = personal_library(&server, server.owner());

    assert_eq!(
        listed(&api, &keys.owner.token).await,
        by_id(vec![
            personal(&own, true, true, true),
            group(true, true, true)
        ])
    );
    assert_eq!(
        listed(&api, &keys.bob_full.token).await,
        by_id(vec![
            personal(BOB_LIBRARY, true, true, true),
            group(false, true, false)
        ])
    );
    assert_eq!(
        listed(&api, &keys.bob_limited.token).await,
        by_id(vec![
            personal(BOB_LIBRARY, false, true, false),
            group(false, false, false)
        ])
    );

    group_settings(&server, "members", "members");
    assert_eq!(
        listed(&api, &keys.bob_full.token).await,
        by_id(vec![
            personal(BOB_LIBRARY, true, true, true),
            group(true, true, true)
        ])
    );
    assert_eq!(
        listed(&api, &keys.bob_limited.token).await,
        by_id(vec![
            personal(BOB_LIBRARY, false, true, false),
            group(true, false, false)
        ])
    );
}

async fn group_version(api: &Api, owner: &ApiToken) -> String {
    let read = api
        .get(&format!("/v1/groups/{GROUP}"))
        .bearer(owner)
        .send()
        .await;
    read.single("ETag").expect("group version").to_owned()
}

#[tokio::test]
async fn a_key_reaches_a_group_again_when_its_owner_is_a_member_again() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    let bob = password_session(&server, "bob").await.access;
    let member = format!("/v1/groups/{GROUP}/members/{BOB}");
    let alone = vec![personal(BOB_LIBRARY, true, true, true)];
    let signed_in = |libraries: Vec<Value>| -> Vec<Value> {
        let role = |library: &Value| match library["kind"].as_str() {
            Some("personal") => "owner",
            _ => "admin",
        };
        libraries
            .into_iter()
            .map(|library| with(role(&library), library))
            .collect()
    };

    let left = api
        .delete(&member)
        .bearer(&alice)
        .header("If-Match", &group_version(&api, &alice).await)
        .send()
        .await;
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
    let response = api.get(LIBRARIES).bearer(&bob).send().await;
    Fixture::global(&server, "libraries.list").assert_answered(&response, &[]);
    assert_eq!(listed(&api, &bob).await, signed_in(alone.clone()));
    assert_eq!(listed(&api, &keys.bob_full.token).await, alone);

    let joined = api
        .request(reqwest::Method::PUT, &member)
        .bearer(&alice)
        .header("If-Match", &group_version(&api, &alice).await)
        .json(&json!({"role": "admin"}))
        .send()
        .await;
    assert_eq!(joined.status, StatusCode::NO_CONTENT, "{joined:?}");
    let both = by_id(vec![
        personal(BOB_LIBRARY, true, true, true),
        group(true, true, true),
    ]);
    assert_eq!(listed(&api, &bob).await, signed_in(both.clone()));
    assert_eq!(listed(&api, &keys.bob_full.token).await, both);

    let deleted = api
        .delete(&format!("/v1/groups/{GROUP}"))
        .bearer(&alice)
        .header("If-Match", &group_version(&api, &alice).await)
        .send()
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(listed(&api, &keys.bob_full.token).await, alone);
    let rows = api.get("/v1/me/keys").bearer(&bob).send().await;
    assert_eq!(rows.status, StatusCode::OK, "{rows:?}");
    let rows = rows.json();
    let row = rows
        .as_array()
        .expect("key list")
        .iter()
        .find(|row| row["id"] == keys.bob_full.id)
        .unwrap_or_else(|| panic!("key listed in {rows}"));
    assert_eq!(
        row["libraries"],
        json!([{"library": BOB_LIBRARY, "write": true, "files": true}]),
        "{row}"
    );
}

#[tokio::test]
async fn a_disabled_account_reaches_nothing() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob = password_session(&server, "bob").await.access;
    assert_eq!(listed(&api, &bob).await.len(), 2);
    assert_eq!(listed(&api, &keys.bob_full.token).await.len(), 2);

    server.sql(&format!(
        "update users set disabled_at = now() where id = '{BOB}'"
    ));

    for credential in [&keys.bob_full.token, &bob] {
        let refused = api.get(LIBRARIES).bearer(credential).send().await;
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{refused:?}");
        assert_eq!(
            refused.single("WWW-Authenticate"),
            Ok(r#"Bearer error="invalid_token""#)
        );
    }
}
