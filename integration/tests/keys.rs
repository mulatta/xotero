use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library, LibraryId, LibraryVersion, ObjectKey};
use crate::support::raw::{self, Framing};
use crate::support::seed::{self, KeyAuth, BOB, BOB_LIBRARY};
use crate::support::server::{
    KeySpec, Server, ServerConfig, OWNER, OWNER_DISPLAY_NAME, OWNER_USERNAME,
};
use crate::support::services::Services;

#[tokio::test]
async fn api_key_required_off_bootstrap_paths() {
    let owner = ApiToken::new("testtoken");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&owner), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();

    let anonymous = api.get("/keys/current").send().await;
    assert_eq!(anonymous.status, StatusCode::FORBIDDEN, "{anonymous:?}");
    let keyed = api.get("/keys/current").key(&owner).send().await;
    assert_eq!(keyed.status, StatusCode::OK, "{keyed:?}");
}

#[tokio::test]
async fn read_only_key_reads_but_cannot_write() {
    let writer = ApiToken::new("testtoken");
    let reader = ApiToken::new("readonlytoken");
    let config = ServerConfig::owner_keys(
        KeySpec::read_write(&writer),
        vec![KeySpec::read_only(&reader)],
    );
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let items = Library::User(OWNER).path("/items");

    let versions = api
        .get(&format!("{items}?format=versions&since=0"))
        .key(&reader)
        .send()
        .await;
    assert_eq!(versions.status, StatusCode::OK, "{versions:?}");
    let reader_access = api.get("/keys/current").key(&reader).send().await.json();
    assert_eq!(reader_access["access"]["user"]["write"], Value::Null);
    let writer_access = api.get("/keys/current").key(&writer).send().await.json();
    assert_eq!(writer_access["access"]["user"]["write"], true);

    let book = ObjectKey::new("RDNLY222");
    let batch = json!([{"key": book.to_string(), "itemType": "book"}]);
    let refused = api
        .post(&items)
        .key(&reader)
        .unmodified_since(LibraryVersion::new(0))
        .json(&batch)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    let refused = api
        .delete(&format!("{items}?itemKey={}", ObjectKey::new("ITEM2223")))
        .key(&reader)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");

    let written = api
        .post(&items)
        .key(&writer)
        .unmodified_since(LibraryVersion::new(0))
        .json(&batch)
        .send()
        .await;
    assert_eq!(written.status, StatusCode::OK, "{written:?}");
    assert_eq!(
        written.json()["successful"]["0"]["key"],
        book.to_string().as_str()
    );
}

fn recovery() -> ApiToken {
    ApiToken::new("recoverytoken")
}

async fn key_auth_server() -> (Server<'static>, KeyAuth) {
    let config = ServerConfig::owner_keys(KeySpec::read_write(&recovery()), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let keys = seed::key_auth(&server);
    (server, keys)
}

fn admission_snapshot(server: &Server) -> String {
    server.sql(
        "select json_build_array(
           (select json_agg(l order by id) from library l),
           (select json_agg(f order by library_id, item_key) from file f),
           (select count(*) from object),
           (select json_agg(p order by token_hash) from pending_uploads p))",
    )
}

fn library_version(server: &Server, id: LibraryId) -> LibraryVersion {
    let version = server.sql(&format!("select version from library where id = {id}"));
    LibraryVersion::new(version.parse().expect("library version is an integer"))
}

async fn status(api: &Api, path: &str, key: &ApiToken) -> StatusCode {
    api.get(path).key(key).send().await.status
}

fn sorted_lines(response: &Response) -> Vec<String> {
    let mut lines: Vec<String> = String::from_utf8_lossy(&response.body)
        .lines()
        .map(str::to_owned)
        .collect();
    lines.sort_unstable();
    lines
}

fn item_keys(response: &Response) -> Vec<String> {
    let mut keys: Vec<String> = response
        .json()
        .as_array()
        .expect("item list")
        .iter()
        .map(|item| item["key"].as_str().expect("item key").to_owned())
        .collect();
    keys.sort_unstable();
    keys
}

#[tokio::test]
async fn file_permission_covers_current_and_percent_decoded_route_keys() {
    let (server, keys) = key_auth_server().await;
    let address = server.address();
    let owner = Library::User(OWNER);
    let plain = owner.path("/items/CHKATT22/file");
    let encoded = owner.path("/items/%43HKATT22/file");
    let before = admission_snapshot(&server);
    server.sql(&format!(
        "update api_key_user_permissions set files = false where api_key_id = {}",
        keys.owner.id
    ));

    for path in [&plain, &encoded] {
        let refused = raw::route(&address, "GET", path, &keys.owner.token);
        assert_eq!(refused.status, 403, "{path}");
        assert_eq!(refused.header("Location"), None, "{path}");
    }
    assert_eq!(admission_snapshot(&server), before);

    server.sql(&format!(
        "update api_key_user_permissions set files = true where api_key_id = {}",
        keys.owner.id
    ));
    let allowed = raw::route(&address, "GET", &encoded, &keys.owner.token);
    assert_eq!(allowed.status, 302);
    assert!(allowed.header("Location").is_some());
}

#[tokio::test]
async fn attachment_routes_require_exact_paths_and_scoped_grants() {
    let (server, keys) = key_auth_server().await;
    let address = server.address();
    let before = admission_snapshot(&server);
    server.sql(&format!(
        "update api_key_user_permissions set files = false where api_key_id = {}",
        keys.bob_reader.id
    ));

    for (path, method, expected) in [
        ("/users/202/items/PRIVATCH/file", "GET", 403),
        ("/users/202/items/PRIVATCH/file/view/url", "GET", 403),
        ("/users/202/items/PRIVATCH/filesuffix", "GET", 404),
        ("/users/202/items/PRIVATCH/file/view", "GET", 404),
        ("/users/202/items/PRIVATCH/file/view/url/extra", "GET", 404),
        ("/users/202/items/PRIVATCH/file/", "GET", 404),
        ("/users/202/items/PRIVATCH/file", "PUT", 403),
        ("/groups/303/items/GRPBKK22/file", "GET", 404),
        ("/groups/303/items/GRPBKK22/file", "PUT", 403),
    ] {
        let response = raw::route(&address, method, path, &keys.bob_reader.token);
        assert_eq!(response.status, expected, "{method} {path}");
        if expected == 403 {
            assert_eq!(response.header("Location"), None, "{method} {path}");
        }
    }

    let owner = Library::User(OWNER);
    let file = raw::route(
        &address,
        "GET",
        &owner.path("/items/CHKATT22/file"),
        &keys.owner.token,
    );
    assert_eq!(file.status, 302);
    assert!(file.header("Location").is_some());
    let url = raw::route(
        &address,
        "GET",
        &owner.path("/items/CHKATT22/file/view/url"),
        &keys.owner.token,
    );
    assert_eq!(url.status, 200);
    assert_eq!(url.header("Cache-Control"), Some("no-store"));
    assert_eq!(admission_snapshot(&server), before);
}

#[tokio::test]
async fn bearer_credentials_use_the_same_managed_key_and_grants() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    let items = Library::User(OWNER).path("/items?format=versions");
    let bearer = |token: &ApiToken| format!("Bearer {}", token.as_str());

    let direct = api.get(&items).key(&keys.owner.token).send().await;
    assert_eq!(direct.status, StatusCode::OK, "{direct:?}");
    let through_bearer = api
        .get(&items)
        .header("Authorization", &bearer(&keys.owner.token))
        .send()
        .await;
    assert_eq!(through_bearer.status, StatusCode::OK, "{through_bearer:?}");
    assert_eq!(through_bearer.json(), direct.json());

    for (request, expected) in [
        (
            api.get(&items)
                .header("Authorization", &bearer(&keys.bob_reader.token)),
            StatusCode::FORBIDDEN,
        ),
        (
            api.get(&items)
                .header("Authorization", &bearer(&keys.revoked.token)),
            StatusCode::FORBIDDEN,
        ),
        (
            api.get(&items)
                .header("Authorization", "Bearer key=unknown"),
            StatusCode::BAD_REQUEST,
        ),
        (
            api.get(&items)
                .key(&keys.bob_reader.token)
                .header("Authorization", &bearer(&keys.owner.token)),
            StatusCode::FORBIDDEN,
        ),
    ] {
        let response = request.send().await;
        assert_eq!(response.status, expected, "{response:?}");
    }
}

#[tokio::test]
async fn current_key_introspection_returns_the_authenticated_owner() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    for (key, expected) in [
        (
            &keys.owner,
            json!({
                "key": keys.owner.token.as_str(),
                "userID": OWNER.get(),
                "username": OWNER_USERNAME,
                "displayName": OWNER_DISPLAY_NAME,
                "access": {
                    "user": {"library": true, "files": true, "notes": true, "write": true},
                    "groups": {"all": {"library": true, "write": true}}
                }
            }),
        ),
        (
            &keys.bob_reader,
            json!({
                "key": keys.bob_reader.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {
                    "user": {"library": true, "files": true},
                    "groups": {"303": {"library": true, "write": false}}
                }
            }),
        ),
        (
            &keys.bob_full,
            json!({
                "key": keys.bob_full.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {
                    "user": {"library": true, "files": true, "notes": true, "write": true}
                }
            }),
        ),
        (
            &keys.bob_read_only,
            json!({
                "key": keys.bob_read_only.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {"user": {"library": true, "files": true, "notes": true}}
            }),
        ),
    ] {
        let current = api.get("/keys/current").key(&key.token).send().await;
        assert_eq!(current.status, StatusCode::OK, "{current:?}");
        assert_eq!(current.json(), expected);
    }
}

#[tokio::test]
async fn unknown_and_revoked_keys_fail_closed() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();

    assert_eq!(
        status(&api, "/keys/current", &ApiToken::new("unknown-token")).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&api, "/keys/current", &keys.revoked.token).await,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn authorization_denies_incomplete_bodies_without_continuation() {
    let (server, keys) = key_auth_server().await;
    let address = server.address();
    let bob_items = Library::User(BOB).path("/items");
    let unknown = ApiToken::new("unknown-token");
    let incomplete = |method: &str, path: &str, key: Option<&ApiToken>, framing: Framing| {
        raw::incomplete_body(&address, method, path, key, framing)
    };
    let before = admission_snapshot(&server);

    for key in [None, Some(&unknown), Some(&keys.revoked.token)] {
        assert_eq!(
            incomplete("POST", &bob_items, key, Framing::ContentLength),
            403
        );
    }
    assert_eq!(incomplete("POST", &bob_items, None, Framing::Chunked), 403);
    assert_eq!(
        incomplete(
            "POST",
            &bob_items,
            Some(&keys.owner.token),
            Framing::ContentLength
        ),
        403
    );
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        let key = Some(&keys.bob_read_only.token);
        assert_eq!(
            incomplete(method, &bob_items, key, Framing::ContentLength),
            403
        );
    }
    assert_eq!(
        incomplete(
            "POST",
            "/uploads/unknown-capability",
            None,
            Framing::ContentLength
        ),
        400
    );
    for path in [
        "/uploadsuffix/token",
        "/uploads/token/extra",
        "/keys/sessionssuffix",
    ] {
        assert_eq!(
            incomplete("POST", path, None, Framing::ContentLength),
            404,
            "{path}"
        );
    }
    assert_eq!(admission_snapshot(&server), before);
}

#[tokio::test]
async fn disabled_users_fail_closed_for_db_and_recovery_keys() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    let address = server.address();
    let recovery = recovery();
    assert_eq!(
        status(&api, "/keys/current", &keys.bob_read_only.token).await,
        StatusCode::OK
    );
    assert_eq!(
        status(&api, "/keys/current", &recovery).await,
        StatusCode::OK
    );

    server.sql(&format!(
        "update users set disabled_at = now() where id = {BOB}"
    ));
    let before = admission_snapshot(&server);
    let bob_items = Library::User(BOB).path("/items");
    let key = Some(&keys.bob_full.token);
    assert_eq!(
        raw::incomplete_body(&address, "POST", &bob_items, key, Framing::ContentLength),
        403
    );
    assert_eq!(admission_snapshot(&server), before);
    assert_eq!(
        status(&api, "/keys/current", &keys.bob_read_only.token).await,
        StatusCode::FORBIDDEN
    );

    server.sql(&format!(
        "update users set disabled_at = null where id = {BOB};
         update users set disabled_at = now() where id = {OWNER}"
    ));
    let before = admission_snapshot(&server);
    let owner_items = Library::User(OWNER).path("/items");
    let key = Some(&recovery);
    assert_eq!(
        raw::incomplete_body(&address, "POST", &owner_items, key, Framing::ContentLength),
        403
    );
    assert_eq!(admission_snapshot(&server), before);
    assert_eq!(
        status(&api, "/keys/current", &recovery).await,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn file_permission_denies_incomplete_body_before_decoding() {
    let (server, keys) = key_auth_server().await;
    server.sql(&format!(
        "update api_key_user_permissions set files = false where api_key_id = {}",
        keys.bob_full.id
    ));
    let before = admission_snapshot(&server);

    let file = Library::User(BOB).path("/items/PRIVATCH/file");
    let key = Some(&keys.bob_full.token);
    assert_eq!(
        raw::incomplete_body(
            &server.address(),
            "POST",
            &file,
            key,
            Framing::ContentLength
        ),
        403
    );
    assert_eq!(admission_snapshot(&server), before);
}

#[tokio::test]
async fn db_permissions_allow_full_keys_and_gate_read_only_mutations() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    let owner = Library::User(OWNER);
    let bob = Library::User(BOB);

    let written = api
        .post(&owner.path("/items"))
        .key(&keys.owner.token)
        .unmodified_since(LibraryVersion::new(7))
        .json(&json!([{"key": "AUTHW222", "itemType": "book"}]))
        .send()
        .await;
    assert_eq!(written.status, StatusCode::OK, "{written:?}");
    let bob_version = library_version(&server, BOB_LIBRARY);

    for (library, key, title) in [
        (bob, &keys.bob_read_only, "Bob private item"),
        (owner, &keys.owner, "Alice attachment"),
    ] {
        let items = api
            .get(&library.path("/items?itemKey=CHKATT22&format=json"))
            .key(&key.token)
            .send()
            .await;
        assert_eq!(items.status, StatusCode::OK, "{items:?}");
        let items = items.json();
        assert_eq!(items.as_array().map(Vec::len), Some(1), "{items}");
        assert_eq!(items[0]["data"]["title"], title);
    }
    let versions = "/items?format=versions&since=0";
    for (library, key, expected) in [
        (bob, &keys.owner, StatusCode::FORBIDDEN),
        (owner, &keys.bob_read_only, StatusCode::FORBIDDEN),
        (bob, &keys.bob_reader, StatusCode::OK),
    ] {
        assert_eq!(
            status(&api, &library.path(versions), &key.token).await,
            expected
        );
    }
    let refused = api
        .post(&bob.path("/items"))
        .key(&keys.bob_read_only.token)
        .unmodified_since(bob_version)
        .json(&json!([{"key": "RDNLY222", "itemType": "book"}]))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
}

#[tokio::test]
async fn notes_permission_filters_notes_without_hiding_library_or_annotations() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    let bob = Library::User(BOB);
    let get = |path: &str, key: &ApiToken| api.get(&bob.path(path)).key(key).send();
    let reader = &keys.bob_reader.token;

    let all = get(
        "/items?format=versions&since=0&includeTrashed=1",
        &keys.bob_full.token,
    )
    .await;
    assert_eq!(
        all.json(),
        json!({
            "CHKATT22": 3, "PRIVANN2": 3, "PRIVATCH": 3,
            "PRIVNTE2": 3, "TRSHANN2": 3, "TRSHNTE2": 3
        })
    );
    let visible = get("/items?format=versions&since=0&includeTrashed=1", reader).await;
    assert_eq!(
        visible.json(),
        json!({"CHKATT22": 3, "PRIVANN2": 3, "PRIVATCH": 3, "TRSHANN2": 3})
    );
    let selected = get("/items?itemKey=CHKATT22,PRIVNTE2,PRIVATCH,PRIVANN2", reader).await;
    assert_eq!(item_keys(&selected), ["CHKATT22", "PRIVANN2", "PRIVATCH"]);

    let page = get("/items?limit=2", reader).await;
    assert_eq!(page.header("Total-Results"), Some("3"));
    let page_items = page.json();
    let page_items = page_items.as_array().expect("item list");
    assert_eq!(page_items.len(), 2);
    assert!(page_items
        .iter()
        .all(|item| item["data"]["itemType"] != "note"));

    let keys_listing = get("/items?format=keys", reader).await;
    assert_eq!(
        sorted_lines(&keys_listing),
        ["CHKATT22", "PRIVANN2", "PRIVATCH"]
    );
    let top = get("/items/top?format=versions&since=0", reader).await;
    assert_eq!(top.json(), json!({"CHKATT22": 3, "PRIVATCH": 3}));
    for path in [
        "/items/top",
        "/collections/COLL2222/items",
        "/collections/COLL2222/items/top",
    ] {
        assert_eq!(
            item_keys(&get(path, reader).await),
            ["CHKATT22", "PRIVATCH"],
            "{path}"
        );
        let listed = get(&format!("{path}?format=keys"), reader).await;
        assert_eq!(sorted_lines(&listed), ["CHKATT22", "PRIVATCH"], "{path}");
    }
    assert_eq!(item_keys(&get("/items/trash", reader).await), ["TRSHANN2"]);
    let trash_keys = get("/items/trash?format=keys", reader).await;
    assert_eq!(sorted_lines(&trash_keys), ["TRSHANN2"]);

    let library_tags = get("/tags", reader).await.json();
    let expected: Vec<Value> = [
        ("annotation-only", 1),
        ("book-only", 1),
        ("note-only", 1),
        ("shared-tag", 2),
    ]
    .into_iter()
    .map(|(name, count)| {
        json!({
            "tag": name,
            "numItems": count,
            "meta": {"type": 0, "numItems": count},
            "links": {"self": {
                "type": "application/json",
                "href": format!("{}{}", server.public_url(), bob.path(&format!("/tags/{name}"))),
            }}
        })
    })
    .collect();
    assert_eq!(library_tags, Value::Array(expected));
    let item_tags = get("/items/tags", reader).await.json();
    let counts: Vec<(&str, &Value)> = item_tags
        .as_array()
        .expect("tag list")
        .iter()
        .map(|tag| {
            (
                tag["tag"].as_str().expect("tag name"),
                &tag["meta"]["numItems"],
            )
        })
        .collect();
    assert_eq!(
        counts,
        [
            ("annotation-only", &json!(1)),
            ("book-only", &json!(1)),
            ("shared-tag", &json!(1)),
        ]
    );
}

#[tokio::test]
async fn no_notes_writer_keeps_upstream_batch_mutations() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    let items = Library::User(BOB).path("/items");
    let writer = &keys.bob_no_notes_writer.token;
    let before = library_version(&server, BOB_LIBRARY);

    let created = api
        .post(&items)
        .key(writer)
        .unmodified_since(before)
        .json(&json!([
            {"key": "WRITNTE2", "itemType": "note", "note": "Writable note"},
            {"key": "WRITANN2", "itemType": "annotation", "parentItem": "PRIVATCH",
             "annotationType": "highlight", "annotationText": "Writable annotation"}
        ]))
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    let created = created.json();
    assert_eq!(created["successful"]["0"]["data"]["note"], "Writable note");
    assert_eq!(
        created["successful"]["1"]["data"]["annotationText"],
        "Writable annotation"
    );

    let patched = api
        .patch(&items)
        .key(writer)
        .unmodified_since(library_version(&server, BOB_LIBRARY))
        .json(&json!([{"key": "WRITNTE2", "note": "Updated hidden note"}]))
        .send()
        .await;
    assert_eq!(patched.status, StatusCode::OK, "{patched:?}");
    assert_eq!(
        patched.json()["successful"]["0"]["data"]["note"],
        "Updated hidden note"
    );

    let deleted = api
        .delete(&format!("{items}?itemKey=WRITNTE2,WRITANN2"))
        .key(writer)
        .unmodified_since(library_version(&server, BOB_LIBRARY))
        .send()
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    let deletions = api
        .get(&Library::User(BOB).path(&format!("/deleted?since={before}")))
        .key(writer)
        .send()
        .await
        .json();
    let deleted_items = deletions["items"].as_array().expect("deleted item keys");
    for key in ["WRITNTE2", "WRITANN2"] {
        assert!(deleted_items.contains(&json!(key)), "{deletions}");
    }
}

#[tokio::test]
async fn revocation_takes_effect_on_the_next_request() {
    let (server, keys) = key_auth_server().await;
    let api = server.api();
    assert_eq!(
        status(&api, "/keys/current", &keys.owner.token).await,
        StatusCode::OK
    );

    server.sql(&format!(
        "update api_keys set revoked_at = now() where id = {}",
        keys.owner.id
    ));

    assert_eq!(
        status(&api, "/keys/current", &keys.owner.token).await,
        StatusCode::FORBIDDEN
    );
}
