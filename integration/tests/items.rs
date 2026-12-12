use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::{listing_server, send_fixture, Scope, LISTING_KEY_ID};
use crate::support::ids::{ApiToken, Library, LibraryVersion, ObjectKey};
use crate::support::login::web_session;
use crate::support::seed::{self, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{
    KeySpec, Server, ServerConfig, OIDC_ISSUER, OIDC_SUBJECT, OWNER, OWNER_LIBRARY,
};
use crate::support::services::Services;
use crate::support::write_report::{Outcome, WriteReport};

const PERSONAL: Library = Library::User(OWNER);
const NOTES_WRITER_ID: i64 = 1020;

fn owner() -> ApiToken {
    ApiToken::new("testtoken")
}

fn reader() -> ApiToken {
    ApiToken::new("readonlytoken")
}

async fn start() -> Server<'static> {
    let config = ServerConfig::owner_keys(
        KeySpec::read_write(&owner()),
        vec![KeySpec::read_only(&reader())],
    );
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

fn current(server: &Server) -> LibraryVersion {
    server.library_version(OWNER_LIBRARY)
}

fn next(version: LibraryVersion) -> LibraryVersion {
    LibraryVersion::new(version.get() + 1)
}

async fn send(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: Option<LibraryVersion>,
    body: Option<&Value>,
) -> Response {
    let mut request = api.request(method, &PERSONAL.path(path)).key(key);
    if let Some(guard) = guard {
        request = request.unmodified_since(guard);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    request.send().await
}

async fn report(
    api: &Api,
    method: Method,
    path: &str,
    guard: Option<LibraryVersion>,
    submitted: &Value,
) -> WriteReport {
    let response = send(api, method, path, &owner(), guard, Some(submitted)).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    WriteReport::parse(submitted, &response)
        .unwrap_or_else(|error| panic!("{path}: {error}: {response:?}"))
}

async fn get_json(api: &Api, path: &str, key: &ApiToken) -> Value {
    let response = send(api, Method::GET, path, key, None, None).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response.json()
}

async fn delete(server: &Server<'_>, path: &str, key: &ApiToken) -> LibraryVersion {
    let before = current(server);
    let response = send(&server.api(), Method::DELETE, path, key, Some(before), None).await;
    assert_eq!(
        response.status,
        StatusCode::NO_CONTENT,
        "{path}: {response:?}"
    );
    assert!(response.body.is_empty(), "{path}: {response:?}");
    let after = next(before);
    assert_eq!(response.version(), Ok(after), "{path}");
    assert_eq!(current(server), after, "{path}");
    after
}

fn changed(report: &WriteReport, expected: &[&str]) -> Vec<Value> {
    let keys: Vec<ObjectKey> = expected.iter().map(|key| ObjectKey::new(key)).collect();
    let mut data = Vec::new();
    for (outcome, expected) in report.outcomes.iter().zip(&keys) {
        let Outcome::Changed {
            key, data: written, ..
        } = outcome
        else {
            panic!("{expected:?} did not change: {report:?}");
        };
        assert_eq!(key, expected, "{report:?}");
        data.push(Value::Object(written.clone()));
    }
    assert_eq!(report.outcomes.len(), keys.len(), "{report:?}");
    data
}

async fn item(api: &Api, key: &str) -> Value {
    let listed = get_json(api, &format!("/items?itemKey={key}&format=json"), &owner()).await;
    let [entry] = listed.as_array().expect("item listing").as_slice() else {
        panic!("{key}: {listed}");
    };
    assert_eq!(entry["key"], key, "{listed}");
    entry["data"].clone()
}

#[tokio::test]
async fn web_group_item_deletion_checks_the_current_role_and_file_policy() {
    let (server, _) = seed::key_auth_server().await;
    server.sql(&format!(
        "update external_identities set user_id = {BOB}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}';
         insert into object (library_id, kind, key, version, created_by_user_id, data)
            select {GROUP_LIBRARY}, kind, key, version, {OWNER}, data - 'collections'
            from object where library_id = {BOB_LIBRARY} and kind = 'item'
                and key in ('PRIVATCH', 'PRIVANN2')"
    ));
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let group = Library::Group(GROUP);
    let personal = Library::User(BOB);
    let web = |method, library: Library, suffix: &str| {
        let path = library.path(&format!("/items{suffix}"));
        api.request(method, &format!("/xotero/web/api{path}"))
            .header("Origin", &origin)
            .header("Cookie", &cookies)
            .header("X-Xotero-CSRF", &csrf)
    };
    let annotation = |library| web(Method::GET, library, "/PRIVANN2").send();
    let remove = || web(Method::DELETE, group, "?itemKey=PRIVANN2");
    let private = annotation(personal).await;
    assert_eq!(private.status, StatusCode::OK, "{private:?}");
    let shared = annotation(group).await;
    assert_eq!(shared.status, StatusCode::OK, "{shared:?}");
    assert_eq!(shared.json()["meta"]["createdByUser"]["id"], OWNER.get());
    let version = server.library_version(GROUP_LIBRARY);
    let remove_book = || web(Method::DELETE, group, "/GRPBKK22");
    let book = || web(Method::GET, group, "/GRPBKK22").send();
    let original = book().await;
    assert_eq!(original.status, StatusCode::OK, "{original:?}");
    let book_version = original.version().expect("group book version");
    assert_eq!(
        remove_book()
            .unmodified_since(book_version)
            .send()
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(remove().send().await.status, StatusCode::FORBIDDEN);
    server.sql(&format!(
        "update groups set library_editing='members' where id = {GROUP}"
    ));
    let stale = remove()
        .unmodified_since(LibraryVersion::new(0))
        .send()
        .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    let attachment = web(Method::DELETE, group, "/PRIVATCH")
        .unmodified_since(LibraryVersion::new(3))
        .send()
        .await;
    assert_eq!(attachment.status, StatusCode::FORBIDDEN, "{attachment:?}");
    let mixed = web(Method::DELETE, group, "?itemKey=PRIVANN2,PRIVATCH")
        .unmodified_since(version)
        .send()
        .await;
    assert_eq!(mixed.status, StatusCode::FORBIDDEN, "{mixed:?}");
    assert_eq!(server.library_version(GROUP_LIBRARY), version);
    assert_eq!(annotation(group).await.json(), shared.json());
    let removed = remove().send().await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert_eq!(removed.version(), Ok(next(version)));
    assert_eq!(annotation(group).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        web(Method::GET, group, "/PRIVATCH").send().await.status,
        StatusCode::OK
    );
    assert_eq!(annotation(personal).await.json(), private.json());

    assert_eq!(
        remove_book().send().await.status,
        StatusCode::PRECONDITION_REQUIRED
    );
    let stale = remove_book()
        .unmodified_since(LibraryVersion::new(0))
        .send()
        .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(book().await.json(), original.json());
    assert_eq!(server.library_version(GROUP_LIBRARY), next(version));
    let deleted = remove_book().unmodified_since(book_version).send().await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(deleted.version(), Ok(next(next(version))));
    assert_eq!(book().await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn item_writes_honor_version_conditions_and_report_each_object() {
    let server = start().await;
    let api = server.api();
    let empty = LibraryVersion::new(0);
    assert_eq!(current(&server), empty);

    let submitted = json!([{"key": "ITEM2223", "itemType": "book", "title": "t"}]);
    let created = report(&api, Method::POST, "/items", Some(empty), &submitted).await;
    let first = next(empty);
    assert_eq!(created.version, first);
    let [written] = changed(&created, &["ITEM2223"])
        .try_into()
        .expect("one item");
    assert_eq!(current(&server), first);
    assert_eq!(
        get_json(&api, "/items?format=versions&since=0", &owner()).await,
        json!({"ITEM2223": 1})
    );
    assert_eq!(item(&api, "ITEM2223").await, written);

    let stale = send(
        &api,
        Method::POST,
        "/items",
        &owner(),
        Some(empty),
        Some(&json!([{"key": "ITEMSTAL", "itemType": "book"}])),
    )
    .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(current(&server), first);

    let unguarded = report(
        &api,
        Method::POST,
        "/items",
        None,
        &json!([{"key": "NPRECN22", "itemType": "book"}]),
    )
    .await;
    assert_eq!(
        unguarded.outcomes,
        [Outcome::Failed {
            key: Some("NPRECN22".into()),
            code: 428
        }]
    );
    assert_eq!(unguarded.version, first);
    assert_eq!(current(&server), first);

    let malformed = report(
        &api,
        Method::POST,
        "/items",
        Some(first),
        &json!([{"key": "HASOABC2", "itemType": "book"}]),
    )
    .await;
    assert_eq!(
        malformed.outcomes,
        [Outcome::Failed {
            key: Some("HASOABC2".into()),
            code: 400
        }]
    );
    assert_eq!(malformed.version, first);
    assert_eq!(current(&server), first);

    let nothing = report(&api, Method::POST, "/items", Some(first), &json!([])).await;
    assert_eq!(nothing.outcomes, []);
    assert_eq!(nothing.version, first);
    assert_eq!(current(&server), first);

    assert_eq!(
        get_json(&api, "/items?format=versions&since=0", &owner()).await,
        json!({"ITEM2223": 1})
    );
    for key in ["ITEMSTAL", "NPRECN22", "HASOABC2"] {
        let listed = get_json(&api, &format!("/items?itemKey={key}&format=json"), &owner()).await;
        assert_eq!(listed, json!([]), "{key}");
    }

    delete(&server, "/items?itemKey=ITEM2223", &owner()).await;
    assert_eq!(
        get_json(&api, "/items?format=versions&since=0", &owner()).await,
        json!({})
    );
    let deleted = get_json(&api, "/deleted?since=0", &owner()).await;
    assert_eq!(deleted["items"], json!(["ITEM2223"]), "{deleted}");
}

#[tokio::test]
async fn collections_and_searches_round_trip_through_write_read_and_delete() {
    let server = start().await;
    let api = server.api();
    for (plural, selector, object) in [
        (
            "collections",
            "collectionKey",
            json!({"key": "CQLL2223", "name": "Papers"}),
        ),
        (
            "searches",
            "searchKey",
            json!({"key": "SRCH2223", "name": "Recent", "conditions": []}),
        ),
    ] {
        let key = object["key"].as_str().expect("object key");
        let path = format!("/{plural}");
        let before = current(&server);
        let written = report(&api, Method::POST, &path, Some(before), &json!([object])).await;
        assert_eq!(written.version, next(before), "{plural}");
        let [data] = changed(&written, &[key]).try_into().expect("one object");
        assert_eq!(current(&server), next(before), "{plural}");

        let selected = format!("{path}?{selector}={key}&format=json");
        let listed = get_json(&api, &selected, &owner()).await;
        assert_eq!(listed.as_array().map(Vec::len), Some(1), "{listed}");
        assert_eq!(listed[0]["data"], data, "{plural}");
        assert_eq!(listed[0]["data"]["name"], object["name"], "{plural}");
        assert_eq!(
            get_json(&api, &format!("{path}?format=versions&since=0"), &owner()).await,
            json!({key: next(before).get()}),
            "{plural}"
        );

        let removed = delete(&server, &format!("{path}?{selector}={key}"), &owner()).await;
        assert_eq!(
            get_json(&api, &selected, &owner()).await,
            json!([]),
            "{plural}"
        );
        let deleted = get_json(&api, &format!("/deleted?since={before}"), &owner()).await;
        assert_eq!(deleted[plural], json!([key]), "{deleted}");
        assert_eq!(
            get_json(&api, &format!("/deleted?since={removed}"), &owner()).await[plural],
            json!([]),
            "{plural}"
        );
    }
    let deleted = get_json(&api, "/deleted?since=0", &owner()).await;
    assert_eq!(deleted["collections"], json!(["CQLL2223"]), "{deleted}");
    assert_eq!(deleted["searches"], json!(["SRCH2223"]), "{deleted}");
}

fn notes_writer(server: &Server) -> ApiToken {
    let token = ApiToken::new("task19-nonotes-write");
    server.sql(&format!(
        "insert into api_keys (id, user_id, name, token_hash)
         values ({NOTES_WRITER_ID}, {OWNER}, 'no-notes writer', decode('{}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values ({NOTES_WRITER_ID}, true, false, true, false)",
        seed::digest(&token)
    ));
    token
}

fn tag_counts(tags: &Value) -> Vec<(String, i64)> {
    let mut counts: Vec<(String, i64)> = tags
        .as_array()
        .expect("tag listing")
        .iter()
        .map(|entry| {
            let tag = entry["tag"].as_str().expect("tag name").to_owned();
            let count = entry["meta"]["numItems"].as_i64().expect("numItems");
            (tag, count)
        })
        .collect();
    counts.sort();
    counts
}

fn counts(expected: &[(&str, i64)]) -> Vec<(String, i64)> {
    expected
        .iter()
        .map(|(tag, count)| ((*tag).to_owned(), *count))
        .collect()
}

#[tokio::test]
async fn tag_deletion_splits_names_only_on_a_spaced_or() {
    let server = start().await;
    let api = server.api();
    let created = report(
        &api,
        Method::POST,
        "/items",
        Some(current(&server)),
        &json!([
            {"key": "TAGSPL23", "itemType": "book", "title": "tagged",
             "tags": [{"tag": "aa"}, {"tag": "bb"}, {"tag": "aa||bb"}, {"tag": "cc"},
                      {"tag": "lit || eral"}, {"tag": "dd"}]},
        ]),
    )
    .await;
    changed(&created, &["TAGSPL23"]);

    delete(&server, "/tags?tag=aa%7C%7Cbb%20%7C%7C%20cc", &owner()).await;
    delete(&server, "/tags?tag=lit%20%5C%7C%7C%20eral", &owner()).await;

    assert_eq!(
        tag_counts(&get_json(&api, "/tags", &owner()).await),
        counts(&[("aa", 1), ("bb", 1), ("dd", 1)])
    );
}

#[tokio::test]
async fn deleted_tag_feed_returns_tag_names_as_strings() {
    let server = start().await;
    let api = server.api();
    let created = report(
        &api,
        Method::POST,
        "/items",
        Some(current(&server)),
        &json!([
            {"key": "TAGDEL23", "itemType": "book", "title": "tagged",
             "tags": [{"tag": "gone-tag"}, {"tag": "keep-tag"}]},
            {"key": "NTEDEL23", "itemType": "note", "note": "visible",
             "tags": [{"tag": "gone-tag"}, {"tag": "note-only"}]},
            {"key": "ANNDEL23", "itemType": "annotation", "annotationType": "highlight",
             "annotationText": "visible", "tags": [{"tag": "gone-tag"}]},
            {"key": "DELITM23", "itemType": "book", "title": "deleted"},
        ]),
    )
    .await;
    changed(&created, &["TAGDEL23", "NTEDEL23", "ANNDEL23", "DELITM23"]);
    let writer = notes_writer(&server);
    let hidden_notes = "/items?itemKey=NTEDEL23,ANNDEL23&format=json";

    let visible = get_json(&api, hidden_notes, &writer).await;
    assert_eq!(visible.as_array().map(Vec::len), Some(1), "{visible}");
    assert_eq!(visible[0]["key"], "ANNDEL23", "{visible}");
    assert_eq!(visible[0]["data"]["tags"], json!([{"tag": "gone-tag"}]));
    assert_eq!(
        tag_counts(&get_json(&api, "/tags", &writer).await),
        counts(&[("gone-tag", 3), ("keep-tag", 1), ("note-only", 1)])
    );

    let since = current(&server);
    assert!(since.get() > 0);
    let stale = send(
        &api,
        Method::DELETE,
        "/tags?tags=gone-tag",
        &owner(),
        Some(LibraryVersion::new(0)),
        None,
    )
    .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(current(&server), since);
    delete(&server, "/tags?tags=gone-tag", &writer).await;

    let visible = get_json(&api, hidden_notes, &writer).await;
    assert_eq!(visible.as_array().map(Vec::len), Some(1), "{visible}");
    assert_eq!(visible[0]["key"], "ANNDEL23", "{visible}");
    assert_eq!(visible[0]["data"]["tags"], json!([]));
    assert_eq!(visible[0]["data"]["annotationText"], "visible");
    let book = item(&api, "TAGDEL23").await;
    assert_eq!(book["tags"], json!([{"tag": "keep-tag"}]), "{book}");
    let note = item(&api, "NTEDEL23").await;
    assert_eq!(note["tags"], json!([{"tag": "note-only"}]), "{note}");
    assert_eq!(note["note"], "visible", "{note}");
    let annotation = item(&api, "ANNDEL23").await;
    assert_eq!(annotation["tags"], json!([]), "{annotation}");
    assert_eq!(annotation["annotationText"], "visible", "{annotation}");
    assert_eq!(
        tag_counts(&get_json(&api, "/tags", &writer).await),
        counts(&[("keep-tag", 1), ("note-only", 1)])
    );

    delete(&server, "/items?itemKey=DELITM23", &owner()).await;
    let feed = send(
        &api,
        Method::GET,
        &format!("/deleted?since={since}"),
        &owner(),
        None,
        None,
    )
    .await;
    assert_eq!(feed.status, StatusCode::OK, "{feed:?}");
    assert_eq!(feed.single("Content-Type"), Ok("application/json"));
    assert_eq!(feed.version(), Ok(current(&server)));
    assert_eq!(
        feed.json(),
        json!({
            "collections": [],
            "searches": [],
            "items": ["DELITM23"],
            "tags": ["gone-tag"],
            "settings": [],
        })
    );
    let malformed = get_json(&api, "/deleted?since=not-a-number", &owner()).await;
    assert_eq!(malformed["tags"], json!(["gone-tag"]), "{malformed}");
    assert_eq!(malformed["items"], json!(["DELITM23"]), "{malformed}");
}

#[tokio::test]
async fn named_tag_deletion_matches_the_fixture_and_isolates_libraries() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let api = server.api();
        let key = &listing.key;
        let other = match scope {
            Scope::Personal => Scope::PrivateGroup,
            Scope::PrivateGroup => Scope::Personal,
        };
        for library in Scope::BOTH.map(Scope::id) {
            server.sql(&format!(
                "insert into object (library_id, kind, key, version, data)
                 values ({library}, 'item', 'TAGDEL22', 17,
                         '{{\"itemType\":\"book\",\"tags\":[{{\"tag\":\"systems\"}},{{\"tag\":\"keep\"}}]}}');
                 update library set version = 17 where id = {library}"
            ));
        }

        let fixture = scope.fixtures().get("tags.delete");
        let response = send_fixture(server, &fixture, key).await;
        assert_eq!(response.status, fixture.response.status, "{response:?}");
        assert!(response.body.is_empty(), "{response:?}");
        assert_eq!(
            response.version(),
            Ok(LibraryVersion::new(fixture.response_version()))
        );
        for (library, version, tags, deleted) in [
            (scope, 18, json!([{"tag": "keep"}]), json!(["systems"])),
            (
                other,
                17,
                json!([{"tag": "systems"}, {"tag": "keep"}]),
                json!([]),
            ),
        ] {
            let item = api
                .get(&library.library().path("/items/TAGDEL22"))
                .key(key)
                .send()
                .await;
            assert_eq!(item.status, StatusCode::OK, "{item:?}");
            assert_eq!(item.json()["version"], version, "{item:?}");
            assert_eq!(item.json()["data"]["tags"], tags, "{item:?}");
            let feed = api
                .get(&library.library().path("/deleted?since=17"))
                .key(key)
                .send()
                .await;
            assert_eq!(feed.status, StatusCode::OK, "{feed:?}");
            assert_eq!(feed.version(), Ok(LibraryVersion::new(version)));
            assert_eq!(feed.json()["tags"], deleted, "{feed:?}");
        }
        assert_eq!(
            response.single("Content-Type"),
            fixture.header("Content-Type")
        );
    }
}

#[tokio::test]
async fn read_only_keys_cannot_delete_named_tags_in_either_library() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let key = &listing.key;
    server.sql(&format!(
        "update api_key_user_permissions set write = false where api_key_id = {LISTING_KEY_ID};
         update api_key_group_permissions set write = false where api_key_id = {LISTING_KEY_ID}"
    ));
    for scope in Scope::BOTH {
        let library = scope.id();
        server.sql(&format!(
            "insert into object (library_id, kind, key, version, data)
             values ({library}, 'item', 'TAGDEL22', 17,
                     '{{\"itemType\":\"book\",\"tags\":[{{\"tag\":\"systems\"}}]}}');
             update library set version = 17 where id = {library}"
        ));
        let item_path = scope.library().path("/items/TAGDEL22");
        let before = api.get(&item_path).key(key).send().await;
        assert_eq!(before.status, StatusCode::OK, "{before:?}");
        assert_eq!(before.json()["data"]["tags"], json!([{"tag": "systems"}]));
        let fixture = scope.fixtures().get("tags.delete");
        let denied = send_fixture(server, &fixture, key).await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
        let after = api.get(&item_path).key(key).send().await;
        assert_eq!(after.status, StatusCode::OK, "{after:?}");
        assert_eq!(after.json(), before.json());
        let path = scope.library().path("/deleted?since=17");
        let feed = api.get(&path).key(key).send().await;
        assert_eq!(feed.status, StatusCode::OK, "{feed:?}");
        assert_eq!(feed.version(), Ok(LibraryVersion::new(17)));
        assert_eq!(feed.json()["tags"], json!([]));
    }
}

#[tokio::test]
async fn patch_updates_items_and_is_gated_by_the_read_only_key() {
    let server = start().await;
    let api = server.api();
    let created = report(
        &api,
        Method::POST,
        "/items",
        Some(current(&server)),
        &json!([{"key": "PATCHIT2", "itemType": "book", "title": "zipped"}]),
    )
    .await;
    changed(&created, &["PATCHIT2"]);

    let before = current(&server);
    let patched = report(
        &api,
        Method::PATCH,
        "/items",
        Some(before),
        &json!([{"key": "PATCHIT2", "itemType": "book", "title": "patched"}]),
    )
    .await;
    assert_eq!(patched.version, next(before));
    let [data] = changed(&patched, &["PATCHIT2"])
        .try_into()
        .expect("one item");
    assert_eq!(data["title"], "patched");
    assert_eq!(item(&api, "PATCHIT2").await, data);

    let after = current(&server);
    for (guard, body) in [
        (
            LibraryVersion::new(0),
            json!([{"key": "X", "itemType": "book"}]),
        ),
        (after, json!([{"key": "PATCHIT2", "title": "read-only"}])),
    ] {
        let denied = send(
            &api,
            Method::PATCH,
            "/items",
            &reader(),
            Some(guard),
            Some(&body),
        )
        .await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{body}: {denied:?}");
        assert_eq!(current(&server), after, "{body}");
    }
    assert_eq!(item(&api, "PATCHIT2").await, data);
}

#[tokio::test]
async fn post_and_patch_merge_partial_updates() {
    let server = start().await;
    let api = server.api();
    for (method, original, partial, kept) in [
        (
            Method::PATCH,
            json!({"key": "MERGEIT2", "itemType": "book", "title": "orig",
                   "tags": [{"tag": "keep"}]}),
            json!({"key": "MERGEIT2", "title": "new"}),
            json!({"itemType": "book", "tags": [{"tag": "keep"}]}),
        ),
        (
            Method::POST,
            json!({"key": "PMERGEAT", "itemType": "attachment", "linkMode": "imported_file",
                   "filename": "f.pdf", "contentType": "application/pdf"}),
            json!({"key": "PMERGEAT", "lastRead": 1700000000, "tags": []}),
            json!({"itemType": "attachment", "linkMode": "imported_file",
                   "filename": "f.pdf", "contentType": "application/pdf"}),
        ),
    ] {
        let key = original["key"].as_str().expect("item key");
        let created = report(
            &api,
            Method::POST,
            "/items",
            Some(current(&server)),
            &json!([original]),
        )
        .await;
        changed(&created, &[key]);
        let merged = report(
            &api,
            method.clone(),
            "/items",
            Some(current(&server)),
            &json!([partial]),
        )
        .await;
        let [data] = changed(&merged, &[key]).try_into().expect("one item");
        for (field, value) in kept.as_object().expect("kept fields") {
            assert_eq!(&data[field], value, "{method} {key} {field}: {data}");
        }
        assert_eq!(item(&api, key).await, data, "{method} {key}");
    }
}
