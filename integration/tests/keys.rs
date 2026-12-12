use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::Fixture;
use crate::support::ids::{ApiToken, Library, LibraryVersion, ObjectKey};
use crate::support::login::{self, approve, completed, create_session, identity, minted_key};
use crate::support::raw::{self, Framing};
use crate::support::seed::{self, admission_snapshot, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{
    KeySpec, Keys, NonEmpty, Recovery, Server, ServerConfig, OIDC_ISSUER, OWNER,
    OWNER_DISPLAY_NAME, OWNER_LIBRARY, OWNER_USERNAME,
};
use crate::support::services::Services;
use crate::support::upload::Upload;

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
    let (server, keys) = seed::key_auth_server().await;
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
    let (server, keys) = seed::key_auth_server().await;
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
    let (server, keys) = seed::key_auth_server().await;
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
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let case = Fixture::global(&server, "key.current");
    assert_eq!(case.request.path, "/keys/current");
    assert!(case.request.headers.contains(&(
        "Zotero-API-Key".to_owned(),
        keys.owner.token.as_str().to_owned()
    )));
    for (key, expected) in [
        (&keys.owner, case.response.body),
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
        let current = api.get(&case.request.path).key(&key.token).send().await;
        assert_eq!(current.status, case.response.status, "{current:?}");
        assert_eq!(current.single("Content-Type"), Ok("application/json"));
        assert_eq!(current.json(), expected);
    }
}

#[tokio::test]
async fn group_only_key_can_read_its_own_grants() {
    let (server, keys) = seed::key_auth_server().await;
    let reader = keys.bob_reader;
    server.sql(&format!(
        "update api_key_user_permissions set library = false, files = false where api_key_id = {}",
        reader.id
    ));
    let api = server.api();
    let library = Library::User(BOB).path("/items");
    assert_eq!(
        status(&api, &library, &reader.token).await,
        StatusCode::FORBIDDEN
    );
    let response = api.get("/keys/current").key(&reader.token).send().await;
    assert_eq!(response.status, StatusCode::OK);
    let current = response.json();
    assert_eq!(current["key"], reader.token.as_str());
    assert_eq!(
        current["access"],
        json!({"groups": {"303": {"library": true, "write": false}}})
    );
}

#[tokio::test]
async fn session_gateway_lists_items_without_exposing_the_current_key() {
    let server = Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let api = server.api();
    let (cookies, _) = login::web_session(&api, &server.public_url()).await;
    let denied = api
        .get("/xotero/web/api/keys/current")
        .header("Cookie", &cookies)
        .send()
        .await;
    assert_eq!(denied.status, StatusCode::NOT_FOUND);
    assert_eq!(denied.body, b"Not found");
    assert_eq!(
        denied.single("Content-Type"),
        Ok("text/plain; charset=utf-8")
    );
    assert_eq!(denied.single("Cache-Control"), Ok("no-store"));
    assert_eq!(denied.header("Last-Modified-Version"), None);

    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data)
           values ({OWNER_LIBRARY}, 'item', 'WEBREAD2', 0,
           '{{"key":"WEBREAD2","version":0,"itemType":"book","title":"Reader 101"}}')"#
    ));
    let case = Fixture::global(&server, "web.gateway");
    assert!(case.request.query.is_empty());
    let listing = api
        .get(&case.request.path)
        .header("Cookie", &cookies)
        .send()
        .await;
    assert_eq!(listing.status, case.response.status, "{listing:?}");
    for (name, value) in case.response.headers {
        assert_eq!(listing.single(&name), Ok(value.as_str()), "{name}");
    }
    for response in [&denied, &listing] {
        assert_eq!(response.header("Zotero-API-Key"), None);
        assert_eq!(response.header("Set-Cookie"), None);
    }
    assert_eq!(listing.header("Link"), None);
    assert_eq!(listing.json(), case.response.body);
}

#[tokio::test]
async fn unknown_and_revoked_keys_fail_closed() {
    let (server, keys) = seed::key_auth_server().await;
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
    let (server, keys) = seed::key_auth_server().await;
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
    for path in [
        "/uploads/unknown-capability",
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
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let address = server.address();
    let recovery = seed::recovery();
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
    let (server, keys) = seed::key_auth_server().await;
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
    let (server, keys) = seed::key_auth_server().await;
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
    let bob_version = server.library_version(BOB_LIBRARY);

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
    let (server, keys) = seed::key_auth_server().await;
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
            "links": {
                "self": {
                    "type": "application/json",
                    "href": format!("{}{}", server.public_url(), bob.path(&format!("/tags/{name}"))),
                },
                "alternate": {
                    "type": "text/html",
                    "href": format!("{}/library/users/202/tags?tag={name}", server.public_url()),
                }
            }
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
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let items = Library::User(BOB).path("/items");
    let writer = &keys.bob_no_notes_writer.token;
    let before = server.library_version(BOB_LIBRARY);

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
        .unmodified_since(server.library_version(BOB_LIBRARY))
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
        .unmodified_since(server.library_version(BOB_LIBRARY))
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
    let (server, keys) = seed::key_auth_server().await;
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

#[tokio::test]
async fn static_recovery_key_remains_bound_to_the_bootstrap_user() {
    let recovery = seed::recovery();
    let server = Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts");

    let current = server
        .api()
        .get("/keys/current")
        .key(&recovery)
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
    assert_eq!(
        current.json(),
        json!({
            "key": recovery.as_str(),
            "userID": OWNER.get(),
            "username": OWNER_USERNAME,
            "displayName": OWNER_DISPLAY_NAME,
            "access": {
                "user": {"library": true, "files": true, "notes": true, "write": true},
                "groups": {"all": {"library": true, "write": true}},
            },
        })
    );
}

#[tokio::test]
async fn invalid_recovery_configuration_fails_before_listening() {
    let server = Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts");
    let stopped = server.stop().await;
    let root = stopped.dir().join("config");
    std::fs::create_dir(&root).expect("create config directory");
    let contents: [(&str, &[u8]); 8] = [
        ("rw", b"RECOVERY_RW_MARKER_417\n"),
        ("ro", b"RECOVERY_RO_MARKER_628\n"),
        ("same", b"RECOVERY_RW_MARKER_417\n"),
        ("empty", b""),
        ("blank", b" \t\r\n"),
        ("multiline", b"alpha\nbeta\n"),
        ("bad-utf8", b"\xff"),
        ("kdf", b"KDF_SECRET_MARKER_32_BYTES_12345678\r\n"),
    ];
    for (name, content) in contents {
        std::fs::write(root.join(name), content).expect("write config file");
    }
    let path = |name: &str| root.join(name).display().to_string();
    let (rw, ro, same) = (path("rw"), path("ro"), path("same"));
    let kdf = path("kdf");
    let owner = OWNER.to_string();
    let entries = "XOTERO_KEYS requires nonempty role:path entries";
    let role = "XOTERO_KEYS role must be exactly rw or ro";
    let token = "recovery key file must contain one nonempty token";
    let unreadable = "cannot read recovery key file as UTF-8";
    let manifests = [
        (String::new(), entries),
        (",".to_owned(), entries),
        (format!(",rw:{rw}"), entries),
        (format!("rw:{rw},"), entries),
        (format!("rw:{rw},,ro:{ro}"), entries),
        ("rw".to_owned(), entries),
        ("rw:".to_owned(), "recovery key file path must be nonempty"),
        (format!(":{rw}"), role),
        (format!("admin:{rw}"), role),
        (format!("RW:{rw}"), role),
        (format!("read:{rw}"), role),
        ("MANIFEST_SECRET_MARKER_83".to_owned(), entries),
        (
            format!("rw:{rw},ro:{same}"),
            "recovery token has conflicting roles",
        ),
        (
            format!("ro:{same},rw:{rw}"),
            "recovery token has conflicting roles",
        ),
        (format!("rw:{}", path("empty")), token),
        (format!("rw:{}", path("blank")), token),
        (format!("rw:{}", path("multiline")), token),
        (format!("rw:{}", path("bad-utf8")), unreadable),
        (format!("rw:{}", path("missing")), unreadable),
    ];
    let mut cases: Vec<(String, &OsStr, &str)> = manifests
        .iter()
        .enumerate()
        .map(|(index, (manifest, error))| {
            (format!("manifest-{index}"), OsStr::new(manifest), *error)
        })
        .collect();
    cases.push((
        "non-unicode".to_owned(),
        OsStr::from_bytes(b"\xff"),
        "XOTERO_KEYS must be Unicode",
    ));
    let secrets: Vec<&[u8]> = contents
        .iter()
        .map(|(_, content)| content.trim_ascii())
        .chain([b"MANIFEST_SECRET_MARKER_83".as_slice()])
        .filter(|secret| !secret.is_empty())
        .collect();

    for (label, manifest, error) in &cases {
        let rejected = stopped
            .serve_with(&[
                ("XOTERO_LOGIN_KDF_KEY_FILE", Some(OsStr::new(&kdf))),
                ("XOTERO_RECOVERY_USER_ID", Some(OsStr::new(&owner))),
                ("XOTERO_KEYS", Some(manifest)),
            ])
            .await;
        assert!(
            rejected.status.is_some_and(|status| !status.success()),
            "{label}: {:?}\n{}",
            rejected.status,
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(
            rejected.contains(error.as_bytes()),
            "{label}: expected {error:?} in\n{}",
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(!rejected.contains(b"connect to database"), "{label}");
        assert!(!rejected.contains(b"xotero listening"), "{label}");
        for secret in &secrets {
            assert!(
                !rejected.contains(secret),
                "{label}: secret {} leaked",
                String::from_utf8_lossy(secret)
            );
        }
    }
    std::fs::write(
        root.join("short"),
        &b"KDF_SHORT_SECRET_31_BYTES_1234567"[..31],
    )
    .expect("write short KDF file");
    let (empty, short) = (path("empty"), path("short"));
    let too_short = "login KDF credential must contain at least 32 bytes";
    for (label, file, error) in [
        (
            "missing",
            None,
            "XOTERO_LOGIN_KDF_KEY_FILE must point to a stable login KDF credential",
        ),
        ("empty", Some(OsStr::new(&empty)), too_short),
        ("short", Some(OsStr::new(&short)), too_short),
    ] {
        let rejected = stopped
            .serve_with(&[("XOTERO_LOGIN_KDF_KEY_FILE", file)])
            .await;
        assert!(
            rejected.status.is_some_and(|status| !status.success()),
            "kdf {label}: {:?}\n{}",
            rejected.status,
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(
            rejected.contains(error.as_bytes()),
            "kdf {label}: expected {error:?} in\n{}",
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(!rejected.contains(b"connect to database"), "kdf {label}");
        assert!(!rejected.contains(b"xotero listening"), "kdf {label}");
    }

    let server = stopped
        .start(seed::key_auth_config())
        .await
        .expect("the same tenant serves with a valid configuration");
    let current = server
        .api()
        .get("/keys/current")
        .key(&seed::recovery())
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

#[tokio::test]
async fn database_stores_only_fixed_length_key_digests() {
    let (server, keys) = seed::key_auth_server().await;
    server.sql(&format!(
        "insert into external_identities (issuer, subject, user_id)
         values ('{OIDC_ISSUER}', 'bob-subject', {BOB})"
    ));
    let api = server.api();
    let (_, first) = login::login(&api).await;
    let (_, second) = login::login(&api).await;
    let session = create_session(&api).await;
    assert_eq!(
        approve(&api, &session, &identity("bob-subject")).await,
        StatusCode::OK
    );
    let bob = minted_key(&completed(&api, &session).await);

    let mut issued: Vec<String> = [
        &keys.owner.token,
        &keys.bob_reader.token,
        &keys.bob_read_only.token,
        &keys.bob_full.token,
        &keys.bob_no_notes_writer.token,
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
        "9"
    );
    assert_eq!(
        server
            .sql("select count(*) from api_keys where encode(token_hash, 'escape') like '%token%'"),
        "0"
    );
}

async fn authorize_recovery_upload(server: &Server<'_>, file: &str, recovery: &ApiToken) -> Upload {
    let authorized = server
        .api()
        .post(file)
        .key(recovery)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", "5d41402abc4b2a76b9719d911017c592"),
            ("filename", "recovery.txt"),
            ("filesize", "5"),
            ("mtime", "1"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{file}: {authorized:?}");
    let pending = Upload::parse(&authorized.json());
    assert_eq!(
        server.sql(&format!(
            "select bootstrap_user_id || '|' || encode(authorizer_key_hash, 'hex') \
             from pending_uploads where token_hash = decode('{}', 'hex')",
            seed::sha256_hex(pending.key.as_bytes())
        )),
        format!("{OWNER}|{}", seed::digest(recovery)),
        "{file}"
    );
    pending
}

#[tokio::test]
async fn recovery_roles_and_pending_upload_authority_survive_restart() {
    let recovery = seed::recovery();
    let readonly = ApiToken::new("recoveryreadonly");
    let dev_key = ApiToken::new("xotero-dev-key");
    let config = || {
        ServerConfig::owner_keys(
            KeySpec::read_write(&recovery),
            vec![KeySpec::read_only(&readonly)],
        )
    };
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into library (id, version, kind) values ({GROUP_LIBRARY}, 0, 'group');
         insert into groups
         (id, library_id, owner_user_id, name, description, url, type,
          library_reading, library_editing, file_editing, version, created_at, updated_at)
         values ({GROUP}, {GROUP_LIBRARY}, {OWNER}, 'Shared files', 'Recovery reassignment fixture',
                 'https://groups.example.test/shared', 'Private',
                 'members', 'members', 'members', 1, now(), now());
         insert into group_memberships (group_id, user_id, role)
         values ({GROUP}, {OWNER}, 'owner'), ({GROUP}, {BOB}, 'member')"
    ));
    let api = server.api();
    let (session, login_key) = login::login(&api).await;

    assert_eq!(
        status(&api, "/keys/current", &recovery).await,
        StatusCode::OK
    );
    let readonly_access = api.get("/keys/current").key(&readonly).send().await;
    assert_eq!(
        readonly_access.status,
        StatusCode::OK,
        "{readonly_access:?}"
    );
    let readonly_user = readonly_access.json()["access"]["user"].clone();
    assert!(
        readonly_user
            .as_object()
            .is_some_and(|user| !user.contains_key("write")),
        "{readonly_user}"
    );
    assert_eq!(
        status(&api, "/keys/current", &dev_key).await,
        StatusCode::FORBIDDEN
    );

    let owner = Library::User(OWNER);
    let items = owner.path("/items");
    let item = ObjectKey::new("RCVR2222");
    let attachment = json!([{
        "key": item.to_string(),
        "itemType": "attachment",
        "linkMode": "imported_file",
        "filename": "recovery.txt",
    }]);
    let before = admission_snapshot(&server);
    let version = server.library_version(OWNER_LIBRARY);
    let refused = api
        .post(&items)
        .key(&readonly)
        .unmodified_since(version)
        .json(&attachment)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    assert_eq!(admission_snapshot(&server), before);
    let created = api
        .post(&items)
        .key(&recovery)
        .unmodified_since(version)
        .json(&attachment)
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    let file = owner.path(&format!("/items/{item}/file"));
    let pending = authorize_recovery_upload(&server, &file, &recovery).await;

    let group = Library::Group(GROUP);
    let group_item = ObjectKey::new("GRPRCV22");
    let group_attachment = json!([{
        "key": group_item.to_string(),
        "itemType": "attachment",
        "linkMode": "imported_file",
        "filename": "recovery.txt",
    }]);
    let created = api
        .post(&group.path("/items"))
        .key(&recovery)
        .unmodified_since(server.library_version(GROUP_LIBRARY))
        .json(&group_attachment)
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    let group_file = group.path(&format!("/items/{group_item}/file"));
    let group_pending = authorize_recovery_upload(&server, &group_file, &recovery).await;

    for upload in [&pending, &group_pending] {
        let uploaded = upload.send(&api, b"hello").await;
        assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    }
    let files = "select count(*) from file";
    let modes = [
        ("removed", ServerConfig::new(Keys::None), None),
        (
            "restricted",
            ServerConfig::owner_keys(KeySpec::read_only(&recovery), vec![]),
            Some(OWNER),
        ),
        (
            "reassigned",
            ServerConfig::new(Keys::Some(Recovery {
                owner: BOB,
                keys: NonEmpty {
                    first: KeySpec::read_write(&recovery),
                    rest: vec![KeySpec::read_only(&readonly)],
                },
            })),
            Some(BOB),
        ),
    ];
    let mut server = server;
    for (mode, config, recovery_owner) in modes {
        server = server.restart(config).await.expect("server restarts");
        let api = server.api();
        let before = server.sql(files);
        for (path, upload) in [(&file, &pending), (&group_file, &group_pending)] {
            let refused = api
                .post(path)
                .key(&recovery)
                .form(&[("upload", upload.key.as_str())])
                .send()
                .await;
            assert_eq!(
                refused.status,
                StatusCode::FORBIDDEN,
                "{mode} {path}: {refused:?}"
            );
        }
        assert_eq!(server.sql(files), before, "{mode}");
        let current = api.get("/keys/current").key(&recovery).send().await;
        match recovery_owner {
            None => assert_eq!(current.status, StatusCode::FORBIDDEN, "{mode}: {current:?}"),
            Some(owner) => {
                assert_eq!(current.status, StatusCode::OK, "{mode}: {current:?}");
                assert_eq!(current.json()["userID"], owner.get(), "{mode}");
            }
        }
        assert_eq!(
            status(&api, "/keys/current", &login_key).await,
            StatusCode::OK,
            "{mode}"
        );
        assert_eq!(
            completed(&api, &session).await["apiKey"],
            login_key.as_str(),
            "{mode}"
        );
        assert_eq!(
            status(&api, "/keys/current", &dev_key).await,
            StatusCode::FORBIDDEN,
            "{mode}"
        );
    }

    let server = server.restart(config()).await.expect("server restarts");
    let api = server.api();
    let registered = api
        .post(&file)
        .key(&recovery)
        .form(&[("upload", pending.key.as_str())])
        .send()
        .await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let redirect = api.get(&file).key(&recovery).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{redirect:?}");
    let location = redirect.header("Location").expect("signed download URL");
    let download = api.url(Method::GET, location).send().await;
    assert_eq!(download.status, StatusCode::OK, "{download:?}");
    assert_eq!(download.body, b"hello");
}
