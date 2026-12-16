use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::{
    bob, listing_server, send_fixture, with_recovery_key, BobKey, Scope,
};
use crate::support::ids::{ApiToken, LibraryVersion};
use crate::support::locks::{blocked_by, queued_behind, Holder};
use crate::support::seed::BOB;
use crate::support::server::Server;
use crate::support::write_report::{Outcome, WriteReport};

const JSON: &str = "application/json";
const FORM: &str = "application/x-www-form-urlencoded";

struct Caller {
    api: Api,
    key: ApiToken,
}

impl Caller {
    fn new(server: &Server, key: &ApiToken) -> Self {
        Self {
            api: server.api(),
            key: key.clone(),
        }
    }

    async fn get(&self, path: &str) -> Response {
        self.api.get(path).key(&self.key).send().await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        content_type: &str,
        body: &str,
        guard: Option<i64>,
    ) -> Response {
        let request = self
            .api
            .request(method, path)
            .key(&self.key)
            .header("Content-Type", content_type)
            .body(body.as_bytes().to_vec());
        match guard {
            Some(version) => request.unmodified_since(LibraryVersion::new(version)),
            None => request,
        }
        .send()
        .await
    }

    async fn post(&self, path: &str, body: &Value, guard: Option<i64>) -> Response {
        self.send(Method::POST, path, JSON, &body.to_string(), guard)
            .await
    }

    async fn put(&self, path: &str, content_type: &str, body: &str) -> Response {
        self.send(Method::PUT, path, content_type, body, None).await
    }

    async fn delete(&self, path: &str, guard: i64) -> Response {
        self.api
            .delete(path)
            .key(&self.key)
            .unmodified_since(LibraryVersion::new(guard))
            .send()
            .await
    }

    async fn keys(&self, path: &str) -> String {
        let response = self.get(path).await;
        assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
        String::from_utf8(response.body)
            .expect("key list is UTF-8")
            .trim()
            .to_owned()
    }
}

fn modified(response: &Response) -> i64 {
    response
        .version()
        .unwrap_or_else(|error| panic!("{error:?}: {response:?}"))
        .get()
}

fn outsider(server: &Server) -> ApiToken {
    let token = ApiToken::new("outsider-key");
    bob(
        server,
        &[BobKey {
            id: 7202,
            token: &token,
            notes: true,
            files: true,
        }],
    );
    token
}

fn seed_items(server: &Server, scope: Scope, items: &[Value]) {
    let version = server.library_version(scope.id()).get() + 1;
    let library = scope.id();
    let mut sql = format!("update library set version = {version} where id = {library};");
    for item in items {
        let mut data = item.clone();
        data["version"] = version.into();
        sql.push_str(&format!(
            "insert into object (library_id, kind, key, version, data)
             values ({library}, 'item', '{key}', {version}, '{data}');",
            key = data["key"].as_str().expect("seed key"),
        ));
    }
    server.sql(&sql);
}

fn book_and_link() -> [Value; 2] {
    [
        json!({"key": "BQQK2222", "itemType": "book", "title": "Private research"}),
        json!({"key": "LINK2222", "itemType": "attachment", "linkMode": "linked_url",
               "parentItem": "BQQK2222", "url": "https://example.org/"}),
    ]
}

fn linked_file(key: &str) -> Value {
    json!({"key": key, "itemType": "attachment", "linkMode": "linked_file"})
}

async fn create_attachment(caller: &Caller, scope: Scope, key: &str, guard: i64) {
    let items = json!([linked_file(key)]);
    let response = caller
        .post(&scope.library().path("/items"), &items, Some(guard))
        .await;
    assert_eq!(response.status, StatusCode::OK, "{key}: {response:?}");
    let report = WriteReport::parse(&items, &response)
        .unwrap_or_else(|error| panic!("{error}: {response:?}"));
    assert!(
        matches!(report.outcomes[..], [Outcome::Changed { key: written, .. }] if written.to_string() == key),
        "{report:?}"
    );
    assert_eq!(report.version.get(), guard + 1, "{report:?}");
}

fn assert_indexed(response: &Response) {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.json(), json!({"status": "indexed"}));
}

#[tokio::test]
async fn full_text_read_fixtures_distinguish_item_and_library_versions() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let caller = Caller::new(server, &listing.key);
        let library = scope.id();
        seed_items(server, scope, &[linked_file("FULTXT22")]);
        server.sql(&format!(
            "update library set version = 16 where id = {library}"
        ));
        let item = scope.library().path("/items/FULTXT22/fulltext");
        let indexed = caller
            .put(
                &item,
                JSON,
                r#"{"content":"mathematics","indexedChars":11,"totalChars":11}"#,
            )
            .await;
        assert_eq!(indexed.status, StatusCode::NO_CONTENT, "{indexed:?}");
        assert_eq!(modified(&indexed), 17);
        server.sql(&format!(
            "update library set version = 18 where id = {library}"
        ));

        for suffix in ["fulltext.item.get", "fulltext.versions"] {
            let fixture = scope.fixtures().get(suffix);
            let response = send_fixture(server, &fixture, &listing.key).await;
            assert_eq!(
                response.status, fixture.response.status,
                "{}",
                fixture.contract
            );
            for header in ["Content-Type", "Last-Modified-Version"] {
                assert_eq!(
                    response.single(header),
                    fixture.header(header),
                    "{} {header}",
                    fixture.contract
                );
            }
            assert_eq!(
                response.json(),
                fixture.response.body,
                "{}",
                fixture.contract
            );
        }
    }
}

#[tokio::test]
async fn full_text_put_fixtures_match_empty_response_and_persist_index() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let caller = Caller::new(server, &listing.key);
        let library = scope.id();
        seed_items(server, scope, &[linked_file("FULTXT22")]);
        server.sql(&format!(
            "update library set version = 17 where id = {library}"
        ));
        let fixture = scope.fixtures().get("fulltext.item.put");
        let response = send_fixture(server, &fixture, &listing.key).await;
        assert_eq!(
            response.status, fixture.response.status,
            "{}",
            fixture.contract
        );
        for header in ["Content-Type", "Last-Modified-Version"] {
            assert_eq!(
                response.single(header),
                fixture.header(header),
                "{} {header}",
                fixture.contract
            );
        }
        assert!(response.body.is_empty(), "{response:?}");

        let read = caller.get(&fixture.request.path).await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
        assert_eq!(modified(&read), fixture.response_version());
        assert_eq!(
            server.library_version(library).get(),
            fixture.response_version()
        );
        assert_eq!(read.json(), fixture.request.body);
    }
}

#[tokio::test]
async fn full_text_bulk_fixtures_match_report_and_persist_page_counts() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let caller = Caller::new(server, &listing.key);
        let library = scope.id();
        seed_items(server, scope, &[linked_file("FULTXT22")]);
        server.sql(&format!(
            "update library set version = 17 where id = {library}"
        ));
        let fixture = scope.fixtures().get("fulltext.bulk");
        let response = send_fixture(server, &fixture, &listing.key).await;
        assert_eq!(
            response.status, fixture.response.status,
            "{}",
            fixture.contract
        );
        for header in ["Content-Type", "Last-Modified-Version"] {
            assert_eq!(
                response.single(header),
                fixture.header(header),
                "{} {header}",
                fixture.contract
            );
        }
        assert_eq!(
            response.json(),
            fixture.response.body,
            "{}",
            fixture.contract
        );

        let read = caller
            .get(&scope.library().path("/items/FULTXT22/fulltext"))
            .await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
        assert_eq!(modified(&read), fixture.response_version());
        assert_eq!(
            server.library_version(library).get(),
            fixture.response_version()
        );
        assert_eq!(
            read.json(),
            json!({"content": "mathematics", "indexedChars": 11, "totalChars": 11,
                   "indexedPages": 1, "totalPages": 1}),
        );
    }
}

#[tokio::test]
async fn attachment_full_text_put_and_index_status_in_personal_and_group_libraries() {
    let listing = listing_server().await;
    let outsider_key = outsider(&listing.server);
    let main_user_key = ApiToken::new("testtoken");
    let listing = with_recovery_key(listing, BOB, &main_user_key).await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let outsider = Caller::new(server, &outsider_key);
    let main_user = Caller::new(server, &main_user_key);
    for (scope, content) in [
        (Scope::Personal, "personal wombat"),
        (Scope::PrivateGroup, "group wombat"),
    ] {
        seed_items(server, scope, &book_and_link());
        let library = scope.library();
        let mut version = server.library_version(scope.id()).get();
        create_attachment(&caller, scope, "FULTXT22", version).await;
        version += 1;
        let item = library.path("/items/FULTXT22/fulltext");
        let index = library.path("/fulltext/index");
        assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
        assert_indexed(&caller.get(&index).await);
        let previous = caller
            .post(
                &library.path("/fulltext"),
                &json!([{"key": "FULTXT22", "content": "previous document", "indexedPages": 1}]),
                Some(version),
            )
            .await;
        assert_eq!(previous.status, StatusCode::OK, "{previous:?}");
        assert_eq!(
            previous.json(),
            json!({"successful": {"0": {"key": "FULTXT22"}}, "success": {"0": "FULTXT22"},
                   "unchanged": {}, "failed": {}})
        );
        version += 1;
        let versions = library.path(&format!("/fulltext?format=versions&since={version}"));
        let payload = json!({
            "content": content,
            "indexedChars": content.len(),
            "totalChars": content.len(),
        });
        let put = payload.to_string();
        let written = caller.put(&item, JSON, &put).await;
        assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
        assert_eq!(modified(&written), version + 1);
        assert!(written.body.is_empty(), "{written:?}");

        let assert_versions = |response: Response| {
            assert_eq!(response.status, StatusCode::OK, "{response:?}");
            assert_eq!(modified(&response), version + 1);
            assert_eq!(response.json(), json!({"FULTXT22": version + 1}));
        };
        assert_versions(caller.get(&versions).await);
        let read = caller.get(&item).await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
        assert_eq!(modified(&read), version + 1);
        assert_eq!(read.json(), payload);
        let indexed = caller.get(&index).await;
        assert_indexed(&indexed);
        assert_eq!(indexed.header("Last-Modified-Version"), None);
        assert_eq!(
            caller
                .keys(&library.path("/items?q=wombat&qmode=everything&format=keys"))
                .await,
            "FULTXT22"
        );
        for (mode, expected) in [
            ("titleCreatorYear", json!([])),
            ("everything", json!(["FULTXT22"])),
        ] {
            let listed = caller
                .get(&library.path(&format!(
                    "/items?itemKey=FULTXT22&q=wombat&qmode={mode}&format=json"
                )))
                .await;
            assert_eq!(listed.status, StatusCode::OK, "{mode}: {listed:?}");
            assert_eq!(modified(&listed), version + 1, "{mode}");
            let keys: Vec<Value> = listed
                .json()
                .as_array()
                .expect("item listing")
                .iter()
                .map(|entry| entry["key"].clone())
                .collect();
            assert_eq!(
                listed.header("Total-Results"),
                Some(keys.len().to_string().as_str()),
                "{mode}"
            );
            assert_eq!(Value::Array(keys), expected, "{mode}");
        }

        for key in ["MISS2222", "BQQK2222", "LINK2222"] {
            let target = library.path(&format!("/items/{key}/fulltext"));
            assert_eq!(
                caller.get(&target).await.status,
                StatusCode::NOT_FOUND,
                "{key}"
            );
            assert_eq!(
                caller.put(&target, JSON, &put).await.status,
                StatusCode::NOT_FOUND,
                "{key}"
            );
            assert_eq!(
                caller.put(&target, FORM, "{}").await.status,
                StatusCode::NOT_FOUND,
                "{key}"
            );
        }
        for denied in [&main_user, &outsider] {
            assert_eq!(
                denied.put(&item, JSON, &put).await.status,
                StatusCode::FORBIDDEN,
                "{}",
                denied.key.as_str()
            );
        }
        assert_eq!(
            caller.put(&item, FORM, "{}").await.status,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            caller.put(&item, FORM, &put).await.status,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            caller.put(&item, JSON, "[]").await.status,
            StatusCode::BAD_REQUEST
        );
        for denied in [&main_user, &outsider] {
            assert_eq!(
                denied.get(&index).await.status,
                StatusCode::FORBIDDEN,
                "{}",
                denied.key.as_str()
            );
        }
        assert_versions(caller.get(&versions).await);
        for (sent, expected) in [(json!(""), ""), (json!(123), "123")] {
            let scalar = json!({"content": sent, "indexedChars": 0, "totalPages": 0});
            let response = caller.put(&item, JSON, &scalar.to_string()).await;
            assert_eq!(
                response.status,
                StatusCode::NO_CONTENT,
                "{sent}: {response:?}"
            );
            let read = caller.get(&item).await;
            assert_eq!(read.status, StatusCode::OK, "{read:?}");
            assert_eq!(read.json(), json!({"content": expected}), "{sent}");
        }
    }
    for (scope, other) in [
        (Scope::Personal, "group"),
        (Scope::PrivateGroup, "personal"),
    ] {
        let path = scope
            .library()
            .path(&format!("/items?q={other}&qmode=everything&format=keys"));
        assert_eq!(caller.keys(&path).await, "", "{scope:?} finds {other} text");
    }
}

#[tokio::test]
async fn deleting_and_recreating_attachments_does_not_restore_full_text() {
    let listing = listing_server().await;
    let outsider_key = outsider(&listing.server);
    let main_user_key = ApiToken::new("testtoken");
    let listing = with_recovery_key(listing, BOB, &main_user_key).await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let outsider = Caller::new(server, &outsider_key);
    let main_user = Caller::new(server, &main_user_key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let item = library.path("/items/FTDEL222/fulltext");
        let query = library.path("/items?q=platypus&qmode=everything&format=keys");
        let mut version = server.library_version(scope.id()).get();
        create_attachment(&caller, scope, "FTDEL222", version).await;
        let written = caller.put(&item, JSON, r#"{"content":"platypus"}"#).await;
        assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
        version += 2;
        assert_eq!(caller.keys(&query).await, "FTDEL222");
        let delete = library.path("/items?itemKey=FTDEL222");
        for denied in [&main_user, &outsider] {
            assert_eq!(
                denied.delete(&delete, version).await.status,
                StatusCode::FORBIDDEN,
                "{}",
                denied.key.as_str()
            );
        }
        assert_eq!(
            caller.delete(&delete, version - 1).await.status,
            StatusCode::PRECONDITION_FAILED
        );
        let kept = caller.get(&item).await;
        assert_eq!(kept.status, StatusCode::OK, "{kept:?}");
        assert_eq!(kept.json()["content"], "platypus");
        assert_eq!(modified(&kept), version);
        let deleted = caller.delete(&delete, version).await;
        assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
        assert_eq!(caller.keys(&query).await, "");
        assert_indexed(&caller.get(&library.path("/fulltext/index")).await);
        assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
        let versions = caller
            .get(&library.path("/fulltext?format=versions&since=0"))
            .await;
        assert_eq!(versions.status, StatusCode::OK, "{versions:?}");
        assert!(versions.json().get("FTDEL222").is_none(), "{versions:?}");
        assert_eq!(
            server.sql(&format!(
                "select count(*) from fulltext where library_id = {} and item_key = 'FTDEL222'",
                scope.id()
            )),
            "0"
        );
        create_attachment(&caller, scope, "FTDEL222", version + 1).await;
        assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
        assert_eq!(caller.keys(&query).await, "");
    }
}

#[tokio::test]
async fn legacy_orphan_full_text_is_hidden_and_cannot_attach_to_new_items() {
    let listing = listing_server().await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let scope = Scope::PrivateGroup;
    let library = scope.library();
    server.sql(&format!(
        "insert into fulltext (library_id, item_key, content, version)
         values ({}, 'QRPHAN22', 'orphaned text', 1)",
        scope.id()
    ));
    assert_indexed(&caller.get(&library.path("/fulltext/index")).await);
    let item = library.path("/items/QRPHAN22/fulltext");
    let query = library.path("/items?q=orphaned&qmode=everything&format=keys");
    assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
    let versions = caller
        .get(&library.path("/fulltext?format=versions&since=0"))
        .await;
    assert_eq!(versions.json(), json!({}), "{versions:?}");
    assert_eq!(caller.keys(&query).await, "");
    let version = server.library_version(scope.id()).get();
    let batch = json!([{"key": "QRPHAN22", "content": "orphaned write"}]);
    let fulltext = library.path("/fulltext");
    let refused = caller.post(&fulltext, &batch, Some(version)).await;
    assert_eq!(refused.status, StatusCode::OK, "{refused:?}");
    assert_eq!(
        refused.json(),
        json!({"successful": {}, "success": {}, "unchanged": {}, "failed": {"0": {
            "key": "QRPHAN22", "code": 400,
            "message": format!("Item {}/QRPHAN22 not found in library", scope.id()),
        }}})
    );
    create_attachment(&caller, scope, "QRPHAN22", version).await;
    assert_eq!(
        caller.post(&fulltext, &batch, Some(version)).await.status,
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
    assert_eq!(caller.keys(&query).await, "");
}

#[tokio::test]
async fn bulk_full_text_writes_report_each_submission_and_version_each_success() {
    let listing = listing_server().await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    for scope in Scope::BOTH {
        let [book, link] = book_and_link();
        seed_items(server, scope, &[book, link, linked_file("FULTXT22")]);
        let library = scope.library();
        let fulltext = library.path("/fulltext");
        let mut version = server.library_version(scope.id()).get();
        create_attachment(&caller, scope, "FTBATCH2", version).await;
        version += 1;
        let payload = json!([
            {"key": "FULTXT22", "content": "updated text", "indexedPages": 1},
            {"key": "MISS2222", "content": "no item"},
            {"content": "no key"},
            false,
            {"key": "BQQK2222", "content": "unindexed marmot"},
            {"key": "FTBATCH2", "content": 42, "indexedChars": "2"},
        ]);
        let expected = json!({
            "successful": {"0": {"key": "FULTXT22"}, "5": {"key": "FTBATCH2"}},
            "success": {"0": "FULTXT22", "5": "FTBATCH2"},
            "unchanged": {},
            "failed": {
                "1": {"key": "MISS2222", "code": 400,
                      "message": format!("Item {}/MISS2222 not found in library", scope.id())},
                "2": {"code": 400, "message": "Item key not provided"},
                "3": {"code": 400,
                      "message": "Invalid value for index 3 in uploaded data; expected JSON full-text object"},
                "4": {"key": "BQQK2222", "code": 400,
                      "message": "Full-text content can only be added for attachments"},
            },
        });
        let written = caller.post(&fulltext, &payload, Some(version)).await;
        assert_eq!(written.status, StatusCode::OK, "{written:?}");
        assert_eq!(written.json(), expected);
        assert_eq!(modified(&written), version + 2);
        let text = payload.to_string();
        for (body, guard, status) in [
            (
                text.as_str(),
                Some(version),
                StatusCode::PRECONDITION_FAILED,
            ),
            ("[]", Some(version), StatusCode::PRECONDITION_FAILED),
            (text.as_str(), None, StatusCode::PRECONDITION_REQUIRED),
            ("{}", Some(version + 2), StatusCode::BAD_REQUEST),
        ] {
            let body: Value = serde_json::from_str(body).expect("JSON body");
            let response = caller.post(&fulltext, &body, guard).await;
            assert_eq!(response.status, status, "{body} {guard:?}: {response:?}");
        }
        let oversized = Value::Array(vec![json!({}); 11]);
        assert_eq!(
            caller
                .post(&fulltext, &oversized, Some(version + 2))
                .await
                .status,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            caller
                .send(
                    Method::POST,
                    &fulltext,
                    "text/plain",
                    &text,
                    Some(version + 2)
                )
                .await
                .status,
            StatusCode::BAD_REQUEST
        );
        let empty = caller.post(&fulltext, &json!([]), Some(version + 2)).await;
        assert_eq!(empty.status, StatusCode::OK, "{empty:?}");
        assert_eq!(
            empty.json(),
            json!({"successful": {}, "success": {}, "unchanged": {}, "failed": {}})
        );
        let changes = caller.get(&format!("{fulltext}?since={version}")).await;
        assert_eq!(changes.status, StatusCode::OK, "{changes:?}");
        assert_eq!(
            changes.json(),
            json!({"FULTXT22": version + 1, "FTBATCH2": version + 2})
        );
        assert_eq!(modified(&changes), version + 2);
        for (offset, key, expected) in [
            (
                1,
                "FULTXT22",
                json!({"content": "updated text", "indexedPages": 1}),
            ),
            (2, "FTBATCH2", json!({"content": "42", "indexedChars": 2})),
        ] {
            let read = caller
                .get(&library.path(&format!("/items/{key}/fulltext")))
                .await;
            assert_eq!(read.status, StatusCode::OK, "{key}: {read:?}");
            assert_eq!(read.json(), expected, "{key}");
            assert_eq!(modified(&read), version + offset, "{key}");
        }
        assert_eq!(
            caller
                .get(&library.path("/items/BQQK2222/fulltext"))
                .await
                .status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            caller
                .keys(&library.path("/items?q=marmot&qmode=everything&format=keys"))
                .await,
            ""
        );
        let linked = caller
            .post(
                &fulltext,
                &json!([{"key": "LINK2222", "content": "linked URL text"}]),
                Some(version + 2),
            )
            .await;
        assert_eq!(linked.status, StatusCode::OK, "{linked:?}");
        assert_eq!(
            linked.json(),
            json!({"successful": {"0": {"key": "LINK2222"}}, "success": {"0": "LINK2222"},
                   "unchanged": {}, "failed": {}})
        );
        let changes = caller
            .get(&format!("{fulltext}?since={}", version + 2))
            .await;
        assert_eq!(
            changes.json(),
            json!({"LINK2222": version + 3}),
            "{changes:?}"
        );
        assert_eq!(modified(&changes), version + 3);
        assert_eq!(
            caller
                .get(&library.path("/items/LINK2222/fulltext"))
                .await
                .status,
            StatusCode::NOT_FOUND
        );
    }
}

#[tokio::test]
async fn full_text_writes_preserve_tabs_and_newlines_in_extracted_text() {
    let listing = listing_server().await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let scope = Scope::Personal;
    seed_items(server, scope, &[linked_file("FTBATCH2")]);
    let library = scope.library();
    let item = library.path("/items/FTBATCH2/fulltext");
    let text = "page\u{0}\r α\t1\nend\u{7f}";
    let mut version = server.library_version(scope.id()).get();
    for put in [true, false] {
        let entry = json!({"key": "FTBATCH2", "content": text, "totalPages": 2});
        let (method, target, body, status) = if put {
            (Method::PUT, item.clone(), entry, StatusCode::NO_CONTENT)
        } else {
            (
                Method::POST,
                library.path("/fulltext"),
                json!([entry]),
                StatusCode::OK,
            )
        };
        let response = caller
            .send(method, &target, JSON, &body.to_string(), Some(version))
            .await;
        assert_eq!(response.status, status, "put {put}: {response:?}");
        version += 1;
        let read = caller.get(&item).await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
        assert_eq!(modified(&read), version);
        assert_eq!(
            read.json(),
            json!({"content": "page α\t1\nend", "totalPages": 2})
        );
    }
}

#[tokio::test]
async fn full_text_put_waiting_behind_item_deletion_cannot_restore_deleted_text() {
    let listing = listing_server().await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let scope = Scope::PrivateGroup;
    let library = scope.library();
    let item = library.path("/items/FTRACE22/fulltext");
    let mut version = server.library_version(scope.id()).get();
    create_attachment(&caller, scope, "FTRACE22", version).await;
    let written = caller
        .put(&item, JSON, r#"{"content":"concurrent platypus"}"#)
        .await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    version += 2;

    let holder = Holder::begin(
        server,
        &format!(
            "select key from object where library_id = {} and kind = 'item'
             and key = 'FTRACE22' for update",
            scope.id()
        ),
    );
    let deleted = {
        let (api, key) = (server.api(), listing.key.clone());
        let path = library.path("/items?itemKey=FTRACE22");
        tokio::spawn(async move {
            api.delete(&path)
                .key(&key)
                .unmodified_since(LibraryVersion::new(version))
                .send()
                .await
        })
    };
    let delete_pid = blocked_by(server, holder.pid, &[&deleted]).await;
    let updated = {
        let (api, key, path) = (server.api(), listing.key.clone(), item.clone());
        tokio::spawn(async move {
            api.request(Method::PUT, &path)
                .key(&key)
                .json(&json!({"content": "unrelated text"}))
                .send()
                .await
        })
    };
    queued_behind(server, delete_pid, &[&updated]).await;
    holder.commit();
    let deleted = deleted.await.expect("delete task");
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    let updated = updated.await.expect("put task");
    assert_eq!(updated.status, StatusCode::NOT_FOUND, "{updated:?}");
    assert_eq!(server.library_version(scope.id()).get(), version + 1);
    assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
    create_attachment(&caller, scope, "FTRACE22", version + 1).await;
    assert_eq!(caller.get(&item).await.status, StatusCode::NOT_FOUND);
}
