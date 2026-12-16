use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Map, Value};

use crate::support::api::{Api, HeaderError, Response};
use crate::support::fixtures::{
    bob, listing_server, seed_listing, with_recovery_key, BobKey, Scope,
};
use crate::support::ids::{ApiToken, Library, LibraryId};
use crate::support::locks::{blocked_by, queued_behind, Holder};
use crate::support::s3_stub::{Event, Stage, StorageRelay};
use crate::support::seed::{self, BOB, GROUP};
use crate::support::server::{Keys, Server, ServerConfig};
use crate::support::services::Services;
use crate::support::upload::Upload;

const BULK_OUTCOMES: &str = include_str!("../fixtures/bulk-outcomes.json");

#[derive(Clone)]
struct Caller {
    api: Api,
    key: ApiToken,
}

struct Reply {
    status: StatusCode,
    version: Option<i64>,
    response: Response,
}

impl Caller {
    fn new(server: &Server, key: &ApiToken) -> Self {
        Self {
            api: server.api(),
            key: key.clone(),
        }
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        guard: Option<&str>,
    ) -> Reply {
        let mut request = self.api.request(method, path).key(&self.key);
        if let Some(version) = guard {
            request = request.header("If-Unmodified-Since-Version", version);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await;
        let version = match response.version() {
            Ok(version) => Some(version.get()),
            Err(HeaderError::Missing) => None,
            Err(error) => panic!("{path}: {error:?}: {response:?}"),
        };
        Reply {
            status: response.status,
            version,
            response,
        }
    }

    async fn expect(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        guard: Option<i64>,
        status: StatusCode,
    ) -> Reply {
        let guard = guard.map(|version| version.to_string());
        let reply = self
            .send(method.clone(), path, body, guard.as_deref())
            .await;
        assert_eq!(
            reply.status, status,
            "{method} {path} {body:?} guard {guard:?}: {:?}",
            reply.response
        );
        reply
    }

    async fn report(
        &self,
        method: Method,
        path: &str,
        body: &Value,
        guard: Option<i64>,
    ) -> (i64, Value) {
        let reply = self
            .expect(method, path, Some(body), guard, StatusCode::OK)
            .await;
        (
            reply.version.expect("write reports a version"),
            reply.response.json(),
        )
    }

    async fn read(&self, path: &str) -> (i64, Value) {
        let reply = self
            .expect(Method::GET, path, None, None, StatusCode::OK)
            .await;
        (
            reply.version.expect("object read has a version"),
            reply.response.json()["data"].clone(),
        )
    }

    async fn current(&self, library: Library) -> i64 {
        let reply = self
            .expect(
                Method::GET,
                &library.path("/items?format=versions"),
                None,
                None,
                StatusCode::OK,
            )
            .await;
        reply.version.expect("versions listing has a version")
    }

    async fn deleted(&self, library: Library, since: i64) -> Value {
        let path = library.path(&format!("/deleted?since={since}"));
        self.expect(Method::GET, &path, None, None, StatusCode::OK)
            .await
            .response
            .json()
    }
}

fn indices(map: &Value) -> Vec<String> {
    map.as_object()
        .expect("report map")
        .keys()
        .cloned()
        .collect()
}

fn codes(failed: &Value) -> Value {
    Value::Object(
        failed
            .as_object()
            .expect("failed map")
            .iter()
            .map(|(index, failure)| (index.clone(), failure["code"].clone()))
            .collect(),
    )
}

fn empty_report() -> Value {
    json!({"successful": {}, "success": {}, "unchanged": {}, "failed": {}})
}

fn bob_writer(server: &Server) -> ApiToken {
    let token = ApiToken::new("bob-writer-key");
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

fn file_editing(server: &Server, policy: &str) {
    server.sql(&format!(
        "update groups set file_editing = '{policy}' where id = {GROUP}"
    ));
}

#[tokio::test]
async fn tag_deletion_and_full_text_batches_distinguish_missing_invalid_and_stale_versions() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let current = caller.current(library).await;
        for (method, path, body) in [
            (Method::DELETE, "/tags?tag=frost", None),
            (Method::POST, "/fulltext", Some(json!([]))),
        ] {
            let path = library.path(path);
            for (guard, status, version) in [
                (None, StatusCode::PRECONDITION_REQUIRED, None),
                (Some("invalid"), StatusCode::BAD_REQUEST, None),
                (Some("-1"), StatusCode::PRECONDITION_FAILED, Some(current)),
                (Some("0"), StatusCode::PRECONDITION_FAILED, Some(current)),
            ] {
                let reply = caller
                    .send(method.clone(), &path, body.as_ref(), guard)
                    .await;
                assert_eq!(
                    (reply.status, reply.version),
                    (status, version),
                    "{method} {path} guard {guard:?}: {:?}",
                    reply.response
                );
                assert_eq!(listing.server.library_version(scope.id()).get(), current);
            }
        }
    }
}

#[tokio::test]
async fn personal_and_group_batches_report_independent_write_outcomes() {
    let fixture: Value = serde_json::from_str(BULK_OUTCOMES).expect("bulk-outcomes.json parses");
    let listing = listing_server().await;
    let outsider_key = bob_writer(&listing.server);
    let main_user_key = ApiToken::new("testtoken");
    let listing = with_recovery_key(listing, BOB, &main_user_key).await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let outsider = Caller::new(server, &outsider_key);
    let main_user = Caller::new(server, &main_user_key);
    file_editing(server, "none");
    for (scope, updated_title) in [
        (Scope::Personal, "Personal summer"),
        (Scope::PrivateGroup, "Group summer"),
    ] {
        let library = scope.library();
        let path = library.path("/items");
        let item = |key: &str| library.path(&format!("/items/{key}"));
        let initial = caller.current(library).await;
        let (seeded, seed) = caller
            .report(Method::POST, &path, &fixture["seed"], Some(initial))
            .await;
        assert_eq!(
            seed["success"],
            json!({"0": "SAME2222", "1": "STALE222"}),
            "{seed}"
        );
        assert_eq!(seeded, initial + 2);
        let (older, older_data) = caller.read(&item("SAME2222")).await;
        let (stale, stale_data) = caller.read(&item("STALE222")).await;
        assert_eq!((older, stale), (seeded - 1, seeded));
        assert!(stale > 1);

        let mut batch = fixture["request"].clone();
        for index in fixture["use_seed_version_at"].as_array().expect("indices") {
            let index = index.as_u64().expect("index") as usize;
            let key = batch[index]["key"].clone();
            let written = seed["successful"]
                .as_object()
                .expect("successful map")
                .values()
                .find(|object| object["key"] == key)
                .expect("seeded object");
            batch[index]["version"] = written["version"].clone();
        }
        let (revision, mixed) = caller
            .report(Method::POST, &path, &batch, Some(seeded))
            .await;
        let expected = &fixture["expected"];
        let mut sections = indices(&mixed);
        sections.sort_unstable();
        assert_eq!(
            sections,
            ["failed", "success", "successful", "unchanged"],
            "{mixed}"
        );
        assert_eq!(mixed["success"], expected["success"]);
        assert_eq!(mixed["unchanged"], expected["unchanged"]);
        let successful_keys: Map<String, Value> = mixed["successful"]
            .as_object()
            .expect("successful map")
            .iter()
            .map(|(index, object)| (index.clone(), object["key"].clone()))
            .collect();
        assert_eq!(Value::Object(successful_keys), expected["successful_keys"]);
        for (index, envelope) in mixed["successful"].as_object().expect("successful map") {
            let key = envelope["key"].as_str().expect("successful item key");
            let read = caller
                .expect(Method::GET, &item(key), None, None, StatusCode::OK)
                .await;
            assert_eq!(&read.response.json(), envelope, "{scope:?} index {index}");
        }
        assert_eq!(codes(&mixed["failed"]), expected["failure_codes"]);
        let mut answered: Vec<usize> = ["successful", "unchanged", "failed"]
            .iter()
            .flat_map(|name| indices(&mixed[*name]))
            .map(|index| index.parse().expect("numeric index"))
            .collect();
        answered.sort_unstable();
        let submitted = batch.as_array().expect("batch").len();
        assert_eq!(answered, (0..submitted).collect::<Vec<_>>(), "{mixed}");
        let (fresh, data) = caller.read(&item("FRESH222")).await;
        assert_eq!((revision, fresh), (seeded + 2, seeded + 1));
        assert_eq!(mixed["successful"]["0"]["version"], fresh);
        assert_eq!(mixed["successful"]["0"]["data"], data);
        assert_eq!(data["title"], "Spring");
        assert_eq!(caller.read(&item("STALE222")).await, (stale, stale_data));
        assert_eq!(caller.read(&item("SAME2222")).await, (older, older_data));

        let refused = caller
            .expect(
                Method::POST,
                &path,
                Some(&batch),
                Some(seeded),
                StatusCode::PRECONDITION_FAILED,
            )
            .await;
        assert_eq!(refused.version, Some(revision));
        assert_eq!(
            caller.report(Method::POST, &path, &json!([]), None).await,
            (revision, empty_report())
        );
        let refused = caller
            .expect(
                Method::POST,
                &path,
                Some(&json!([])),
                Some(seeded),
                StatusCode::PRECONDITION_FAILED,
            )
            .await;
        assert_eq!(refused.version, Some(revision));
        let invalid = caller
            .send(Method::POST, &path, Some(&batch), Some("invalid"))
            .await;
        assert_eq!(
            invalid.status,
            StatusCode::BAD_REQUEST,
            "{:?}",
            invalid.response
        );
        for denied in [&main_user, &outsider] {
            denied
                .expect(
                    Method::POST,
                    &path,
                    Some(&batch),
                    None,
                    StatusCode::FORBIDDEN,
                )
                .await;
        }

        let (_, result) = caller
            .report(
                Method::POST,
                &path,
                &json!([
                    {"key": "FRESH222", "title": "Requires revision"},
                    {"key": "EXPLCT22", "itemType": "book"},
                    {"key": "HASOABC2", "itemType": "book"},
                ]),
                None,
            )
            .await;
        assert_eq!(
            codes(&result["failed"]),
            json!({"0": 428, "1": 428, "2": 400})
        );
        assert_eq!(result["failed"]["2"]["key"], "HASOABC2", "{result}");
        assert_eq!(result["successful"], json!({}), "{result}");
        assert_eq!(caller.read(&item("FRESH222")).await, (fresh, data.clone()));

        let (replacement, valid) = caller
            .report(
                Method::PATCH,
                &path,
                &json!([
                    {"key": "FRESH222", "version": fresh, "title": updated_title},
                    null,
                    {"itemType": "book", "title": "Generated"},
                    {"key": "MISSING2", "version": fresh, "title": "Missing"},
                ]),
                None,
            )
            .await;
        let success_keys: Map<String, Value> = valid["successful"]
            .as_object()
            .expect("successful map")
            .iter()
            .map(|(index, object)| (index.clone(), object["key"].clone()))
            .collect();
        assert_eq!(valid["success"], Value::Object(success_keys), "{valid}");
        assert_eq!(indices(&valid["success"]), ["0", "2"], "{valid}");
        assert_eq!(codes(&valid["failed"]), json!({"1": 400, "3": 404}));
        assert_eq!(replacement, revision + 2);
        let (changed, changed_data) = caller.read(&item("FRESH222")).await;
        assert_eq!(changed, replacement - 1);
        assert_eq!(changed_data["title"], updated_title);
        assert_eq!(changed_data["itemType"], data["itemType"]);
        let generated_key = valid["success"]["2"].as_str().expect("generated key");
        let (generated, generated_data) = caller.read(&item(generated_key)).await;
        assert_eq!(generated, replacement);
        assert_eq!(generated_data["title"], "Generated");
        let (replay, rejected) = caller
            .report(
                Method::POST,
                &path,
                &json!([{"key": "FRESH222", "version": fresh, "title": updated_title}]),
                None,
            )
            .await;
        assert_eq!(replay, replacement);
        assert_eq!(rejected["failed"]["0"]["code"], 412, "{rejected}");
        assert_eq!(
            caller.read(&item("FRESH222")).await,
            (changed, changed_data)
        );

        let latest_library = caller.current(library).await;
        let (tagged, _) = caller
            .report(
                Method::POST,
                &path,
                &json!([{"key": "TAGGED22", "itemType": "book", "tags": [{"tag": "frost"}]}]),
                Some(latest_library),
            )
            .await;
        let removed = caller
            .expect(
                Method::DELETE,
                &library.path("/tags?tags=frost"),
                None,
                Some(tagged),
                StatusCode::NO_CONTENT,
            )
            .await
            .version
            .expect("tag delete version");
        let (item_version, current) = caller.read(&item("TAGGED22")).await;
        assert_eq!(item_version, removed);
        assert_eq!(current["tags"], json!([]), "{current}");
        let (latest, resent) = caller
            .report(Method::POST, &path, &json!([current.clone()]), None)
            .await;
        let mut unchanged = empty_report();
        unchanged["unchanged"] = json!({"0": "TAGGED22"});
        assert_eq!(resent, unchanged);
        assert_eq!(latest, removed + 1);
        assert_eq!(
            caller.read(&item("TAGGED22")).await,
            (item_version, current)
        );
    }
    for (scope, title) in [
        (Scope::Personal, "Personal summer"),
        (Scope::PrivateGroup, "Group summer"),
    ] {
        let path = scope.library().path("/items/FRESH222");
        assert_eq!(caller.read(&path).await.1["title"], title);
    }

    let group = Scope::PrivateGroup.library();
    let path = group.path("/items");
    let before = caller.current(group).await;
    let (revision, gated) = caller
        .report(
            Method::POST,
            &path,
            &json!([
                {"key": "DENIED22", "itemType": "attachment", "linkMode": "imported_file"},
                {"key": "GRANTED2", "itemType": "book", "title": "Allowed"},
            ]),
            Some(before),
        )
        .await;
    assert_eq!(gated["failed"]["0"]["code"], 403, "{gated}");
    assert_eq!(gated["success"], json!({"1": "GRANTED2"}), "{gated}");
    assert_eq!(revision, before + 1);
    assert_eq!(
        caller.read(&group.path("/items/GRANTED2")).await.0,
        revision
    );
    caller
        .expect(
            Method::GET,
            &group.path("/items/DENIED22"),
            None,
            None,
            StatusCode::NOT_FOUND,
        )
        .await;
}

fn persisted(server: &Server, library: LibraryId, kind: &str, key: &str) -> Value {
    let row = server.sql(&format!(
        "select json_build_array(l.version, o.version, d.version) from library l
         left join object o on o.library_id = l.id and o.kind = '{kind}' and o.key = '{key}'
         left join deletion d on d.library_id = l.id and d.kind = '{kind}' and d.key = '{key}'
         where l.id = {library}"
    ));
    serde_json::from_str(&row).expect("persisted row is JSON")
}

async fn changed(
    caller: &Caller,
    path: &str,
    method: Method,
    guard: Option<i64>,
    body: Option<&Value>,
    expected: Option<i64>,
) -> i64 {
    let reply = caller
        .expect(method.clone(), path, body, guard, StatusCode::NO_CONTENT)
        .await;
    assert!(
        reply.response.body.is_empty(),
        "{method} {path}: {:?}",
        reply.response
    );
    let fresh = reply.version.expect("204 carries a version");
    if let Some(expected) = expected {
        assert_eq!(fresh, expected, "{method} {path}");
    }
    fresh
}

fn with(base: &Value, fields: Value) -> Value {
    let mut merged = base.clone();
    for (name, value) in fields.as_object().expect("fields") {
        merged[name] = value.clone();
    }
    merged
}

fn without(base: &Value, field: &str) -> Value {
    let mut trimmed = base.clone();
    trimmed.as_object_mut().expect("object").remove(field);
    trimmed
}

async fn versions_since(caller: &Caller, listing: &str, since: i64) -> Value {
    caller
        .expect(
            Method::GET,
            &format!("{listing}?format=versions&since={since}"),
            None,
            None,
            StatusCode::OK,
        )
        .await
        .response
        .json()
}

#[tokio::test]
async fn single_object_writes_honor_version_conditions_and_roll_back_failures() {
    let listing = listing_server().await;
    let outsider_key = bob_writer(&listing.server);
    let main_user_key = ApiToken::new("testtoken");
    let listing = with_recovery_key(listing, BOB, &main_user_key).await;
    let server = &listing.server;
    let caller = Caller::new(server, &listing.key);
    let outsider = Caller::new(server, &outsider_key);
    let main_user = Caller::new(server, &main_user_key);
    server.sql(
        "create function reject_single_object_delete() returns trigger language plpgsql as
         $$ begin raise exception 'test tombstone rollback'; end $$;
         create trigger reject_single_object_delete before insert on deletion for each row
         when (new.key = 'UWRBK222') execute function reject_single_object_delete()",
    );
    file_editing(server, "none");

    let personal = Scope::Personal.library();
    let personal_id = Scope::Personal.id();
    let collections = personal.path("/collections");
    let root_path = format!("{collections}/RTPRNT22");
    let created = changed(
        &caller,
        &root_path,
        Method::PUT,
        Some(0),
        Some(&json!({"name": "Root"})),
        None,
    )
    .await;
    for historical_parent in [json!({}), json!({"parentCollection": null})] {
        server.sql(&format!(
            "update object set data = (data - 'parentCollection') || '{historical_parent}'::jsonb
             where library_id = {personal_id} and kind = 'collection' and key = 'RTPRNT22'"
        ));
        let (version, root) = caller.read(&root_path).await;
        assert_eq!(version, created);
        assert_eq!(root["parentCollection"], false, "{root}");
        for method in [Method::POST, Method::PUT, Method::PATCH] {
            for body in [
                root.clone(),
                with(&root, json!({"parentCollection": null})),
                without(&root, "parentCollection"),
            ] {
                let before = caller.current(personal).await;
                if method == Method::POST {
                    let (fresh, report) = caller
                        .report(Method::POST, &collections, &json!([body]), None)
                        .await;
                    assert_eq!(fresh, before + 1);
                    let mut unchanged = empty_report();
                    unchanged["unchanged"] = json!({"0": "RTPRNT22"});
                    assert_eq!(report, unchanged);
                } else {
                    changed(
                        &caller,
                        &root_path,
                        method.clone(),
                        None,
                        Some(&body),
                        Some(before),
                    )
                    .await;
                }
                assert_eq!(
                    persisted(server, personal_id, "collection", "RTPRNT22"),
                    json!([before + 1, created, null]),
                    "{method} {body}"
                );
                assert_eq!(
                    versions_since(&caller, &collections, created).await,
                    json!({})
                );
            }
        }
    }

    let mut personal_item = None;
    for scope in Scope::BOTH {
        let library = scope.library();
        let id = scope.id();
        let parent = "PARENT22";
        changed(
            &caller,
            &library.path(&format!("/collections/{parent}")),
            Method::PUT,
            Some(0),
            Some(&json!({"name": "Parent"})),
            None,
        )
        .await;
        let start = caller.current(library).await;
        for (plural, kind, seed, field, removed) in [
            (
                "items",
                "item",
                json!({"itemType": "book", "title": "Seed", "date": "2024",
                    "tags": [], "collections": [], "relations": {},
                    "dateAdded": "2024-01-01T00:00:00Z", "dateModified": "2024-01-02T00:00:00Z"}),
                "title",
                "date",
            ),
            (
                "collections",
                "collection",
                json!({"name": "Seed", "parentCollection": parent, "relations": {}}),
                "name",
                "parentCollection",
            ),
            (
                "searches",
                "search",
                json!({
                    "name": "Seed",
                    "conditions": [{"condition": "tag", "operator": "is", "value": "research"}],
                    "deleted": true,
                }),
                "name",
                "deleted",
            ),
        ] {
            let objects = library.path(&format!("/{plural}"));
            let path = format!("{objects}/UWRITE22");
            let stored = |version: i64| with(&seed, json!({"key": "UWRITE22", "version": version}));
            let initial = caller.current(library).await;
            caller
                .expect(
                    Method::PATCH,
                    &path,
                    Some(&seed),
                    None,
                    StatusCode::NOT_FOUND,
                )
                .await;
            caller
                .expect(
                    Method::DELETE,
                    &path,
                    Some(&with(&seed, json!({"version": 0}))),
                    None,
                    StatusCode::PRECONDITION_REQUIRED,
                )
                .await;
            let stale = caller
                .expect(
                    Method::PATCH,
                    &path,
                    Some(&seed),
                    Some(initial),
                    StatusCode::PRECONDITION_FAILED,
                )
                .await;
            assert_eq!(stale.version, None, "{kind}");
            changed(
                &caller,
                &path,
                Method::DELETE,
                Some(0),
                None,
                Some(initial + 1),
            )
            .await;
            assert_eq!(
                persisted(server, id, kind, "UWRITE22"),
                json!([initial + 1, null, null])
            );
            assert!(
                !caller.deleted(library, start).await[plural]
                    .as_array()
                    .expect("deleted keys")
                    .contains(&json!("UWRITE22")),
                "{kind}"
            );
            let created = changed(
                &caller,
                &path,
                Method::PUT,
                None,
                Some(&seed),
                Some(initial + 2),
            )
            .await;
            assert_eq!(caller.read(&path).await, (created, stored(created)));

            let (newer, _) = caller
                .report(
                    Method::POST,
                    &objects,
                    &json!([with(&seed, json!({"key": "UWRITE23"}))]),
                    Some(created),
                )
                .await;
            assert_eq!(newer, created + 1);
            for (body, guard, status) in [
                (
                    json!({field: "No condition"}),
                    None,
                    StatusCode::PRECONDITION_REQUIRED,
                ),
                (
                    json!([]),
                    Some(created.to_string()),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    json!({"version": "invalid"}),
                    Some(created.to_string()),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    json!({field: "Invalid"}),
                    Some("invalid".to_owned()),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    json!({"version": newer}),
                    Some(created.to_string()),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    json!({"key": "UWRITE23"}),
                    Some(created.to_string()),
                    StatusCode::CONFLICT,
                ),
            ] {
                let reply = caller
                    .send(Method::PATCH, &path, Some(&body), guard.as_deref())
                    .await;
                assert_eq!(
                    reply.status, status,
                    "{kind} {body} {guard:?}: {:?}",
                    reply.response
                );
            }
            for denied in [&main_user, &outsider] {
                denied
                    .expect(
                        Method::DELETE,
                        &path,
                        None,
                        Some(created),
                        StatusCode::FORBIDDEN,
                    )
                    .await;
            }
            caller
                .expect(
                    Method::DELETE,
                    &path,
                    Some(&json!({"version": created})),
                    None,
                    StatusCode::PRECONDITION_REQUIRED,
                )
                .await;
            let stale = caller
                .expect(
                    Method::PATCH,
                    &path,
                    Some(&json!({field: "Stale"})),
                    Some(created - 1),
                    StatusCode::PRECONDITION_FAILED,
                )
                .await;
            assert_eq!(stale.version, Some(created));
            assert_eq!(caller.current(library).await, newer);
            assert_eq!(caller.read(&path).await, (created, stored(created)));

            let mut patch = json!({field: "Patched", "version": created});
            if let Some(modified) = seed.get("dateModified") {
                patch["dateModified"] = modified.clone();
            }
            let patched = changed(
                &caller,
                &path,
                Method::PATCH,
                None,
                Some(&patch),
                Some(newer + 1),
            )
            .await;
            let (version, data) = caller.read(&path).await;
            assert_eq!(
                (version, &data),
                (patched, &with(&stored(patched), json!({field: "Patched"})))
            );
            assert!(data.get(removed).is_some(), "{kind}: {data}");

            let replacement = without(&with(&seed, json!({field: "Patched"})), removed);
            let fresh = changed(
                &caller,
                &path,
                Method::PUT,
                Some(patched),
                Some(&replacement),
                Some(patched + 1),
            )
            .await;
            let (_, replaced) = caller.read(&path).await;
            if kind == "collection" {
                assert_eq!(replaced["parentCollection"], false, "{replaced}");
            } else {
                assert!(replaced.get(removed).is_none(), "{kind}: {replaced}");
            }
            assert_eq!(
                versions_since(&caller, &objects, patched).await,
                json!({"UWRITE22": fresh})
            );
            changed(
                &caller,
                &path,
                Method::PATCH,
                Some(fresh),
                Some(&json!({field: "Patched"})),
                Some(fresh),
            )
            .await;
            assert_eq!(
                persisted(server, id, kind, "UWRITE22"),
                json!([fresh + 1, fresh, null])
            );

            let contender = |title: &'static str| {
                let (caller, path) = (caller.clone(), path.clone());
                async move {
                    caller
                        .send(
                            Method::PATCH,
                            &path,
                            Some(&json!({field: title})),
                            Some(&fresh.to_string()),
                        )
                        .await
                }
            };
            let (first, second) = tokio::join!(contender("First"), contender("Second"));
            let mut statuses = [first.status, second.status];
            statuses.sort_unstable();
            assert_eq!(
                statuses,
                [StatusCode::NO_CONTENT, StatusCode::PRECONDITION_FAILED],
                "{:?} {:?}",
                first.response,
                second.response
            );
            assert_eq!(
                (first.version, second.version),
                (Some(fresh + 2), Some(fresh + 2))
            );
            let winner = if first.status == StatusCode::NO_CONTENT {
                "First"
            } else {
                "Second"
            };
            assert_eq!(caller.read(&path).await.1[field], winner);

            let (advanced, _) = caller
                .report(
                    Method::POST,
                    &objects,
                    &json!([with(&seed, json!({"key": "UWRITE23"}))]),
                    Some(fresh + 2),
                )
                .await;
            assert_eq!(advanced, fresh + 3);
            changed(
                &caller,
                &path,
                Method::PATCH,
                Some(fresh + 2),
                Some(&json!({field: winner})),
                Some(advanced),
            )
            .await;
            assert_eq!(caller.read(&path).await.0, fresh + 2);
            assert_eq!(caller.current(library).await, advanced + 1);
            changed(
                &caller,
                &path,
                Method::PATCH,
                Some(advanced + 1),
                Some(&json!({field: "Later condition"})),
                Some(advanced + 2),
            )
            .await;

            let removed_at = changed(
                &caller,
                &path,
                Method::DELETE,
                Some(advanced + 2),
                None,
                Some(advanced + 3),
            )
            .await;
            caller
                .expect(Method::GET, &path, None, None, StatusCode::NOT_FOUND)
                .await;
            assert_eq!(
                caller.deleted(library, removed_at - 1).await[plural],
                json!(["UWRITE22"])
            );
            let stale = caller
                .expect(
                    Method::DELETE,
                    &path,
                    None,
                    Some(removed_at),
                    StatusCode::PRECONDITION_FAILED,
                )
                .await;
            assert_eq!(stale.version, None, "{kind}");
            changed(
                &caller,
                &path,
                Method::DELETE,
                Some(0),
                None,
                Some(removed_at + 1),
            )
            .await;
            assert_eq!(caller.deleted(library, removed_at).await[plural], json!([]));
            let restored = changed(
                &caller,
                &path,
                Method::PATCH,
                Some(0),
                Some(&seed),
                Some(removed_at + 2),
            )
            .await;
            assert_eq!(caller.read(&path).await.0, restored);
            assert_eq!(
                caller.deleted(library, removed_at - 1).await[plural],
                json!([])
            );

            if kind == "collection" {
                let detached = changed(
                    &caller,
                    &path,
                    Method::PATCH,
                    Some(restored),
                    Some(&json!({"parentCollection": false})),
                    Some(restored + 1),
                )
                .await;
                assert_eq!(caller.read(&path).await.1["parentCollection"], false);
                assert_eq!(
                    server.sql(&format!(
                        "select data->'parentCollection' from object
                         where library_id = {id} and kind = 'collection' and key = 'UWRITE22'"
                    )),
                    "false"
                );
                let (attached, report) = caller
                    .report(
                        Method::POST,
                        &objects,
                        &json!([{"key": "UWRITE22", "version": detached, "parentCollection": parent}]),
                        None,
                    )
                    .await;
                assert_eq!(attached, detached + 1);
                assert_eq!(
                    report["successful"]["0"]["data"]["parentCollection"],
                    parent
                );
                assert_eq!(
                    persisted(server, id, kind, "UWRITE22"),
                    json!([attached, attached, null])
                );
                assert_eq!(
                    versions_since(&caller, &objects, detached).await,
                    json!({"UWRITE22": attached})
                );
            }
        }

        let path = library.path("/items/UWRBK222");
        let version = changed(
            &caller,
            &path,
            Method::PUT,
            Some(0),
            Some(&json!({"itemType": "book", "title": "Kept"})),
            None,
        )
        .await;
        caller
            .expect(
                Method::DELETE,
                &path,
                None,
                Some(version),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
            .await;
        assert_eq!(caller.current(library).await, version);
        assert_eq!(caller.read(&path).await.1["title"], "Kept");
        assert_eq!(
            persisted(server, id, "item", "UWRBK222"),
            json!([version, version, null])
        );
        if let Scope::Personal = scope {
            personal_item = Some(caller.read(&library.path("/items/UWRITE22")).await);
        }
    }

    assert_eq!(
        Some(caller.read(&personal.path("/items/UWRITE22")).await),
        personal_item
    );
    let group = Scope::PrivateGroup;
    let before = caller.current(group.library()).await;
    caller
        .expect(
            Method::PUT,
            &group.library().path("/items/UFIL2222"),
            Some(&json!({"itemType": "attachment", "linkMode": "imported_file", "title": "PDF"})),
            Some(0),
            StatusCode::FORBIDDEN,
        )
        .await;
    assert_eq!(
        persisted(server, group.id(), "item", "UFIL2222"),
        json!([before, null, null])
    );
}

fn md5_hex(payload: &[u8]) -> String {
    format!("{:x}", Md5::digest(payload))
}

async fn upload(caller: &Caller, path: &str, payload: &[u8], replacing: Option<&[u8]>) -> String {
    let md5 = md5_hex(payload);
    let size = payload.len().to_string();
    let request = caller.api.post(path).key(&caller.key);
    let request = match replacing {
        None => request.header("If-None-Match", "*"),
        Some(previous) => request.header("If-Match", &md5_hex(previous)),
    };
    let authorized = request
        .form(&[
            ("md5", md5.as_str()),
            ("filename", "hierarchy.txt"),
            ("filesize", size.as_str()),
            ("mtime", "10"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(&caller.api, payload).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    upload.key
}

async fn register(caller: &Caller, path: &str, token: &str) -> Response {
    caller
        .api
        .post(path)
        .key(&caller.key)
        .form(&[("upload", token)])
        .send()
        .await
}

async fn location(caller: &Caller, path: &str) -> String {
    let reply = caller
        .expect(Method::GET, path, None, None, StatusCode::FOUND)
        .await;
    let location = reply.response.header("Location").expect("Location header");
    assert!(!location.is_empty(), "{:?}", reply.response);
    location.to_owned()
}

async fn download(api: &Api, url: &str) -> Vec<u8> {
    let response = api.url(Method::GET, url).send().await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    response.body
}

async fn write_all(caller: &Caller, library: Library, plural: &str, rows: &[(&str, Value)]) {
    let body = Value::Array(
        rows.iter()
            .map(|(key, fields)| with(fields, json!({"key": key})))
            .collect(),
    );
    let guard = caller.current(library).await;
    let (_, report) = caller
        .report(
            Method::POST,
            &library.path(&format!("/{plural}")),
            &body,
            Some(guard),
        )
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    assert_eq!(indices(&report["successful"]).len(), rows.len(), "{report}");
}

async fn seed_child_note(caller: &Caller, library: Library) {
    write_all(
        caller,
        library,
        "collections",
        &[("CLCT2222", json!({"name": "Reading"}))],
    )
    .await;
    write_all(
        caller,
        library,
        "items",
        &[
            ("BKRT2222", json!({"itemType": "book"})),
            (
                "NTCH2222",
                json!({"itemType": "note", "parentItem": "BKRT2222", "collections": []}),
            ),
        ],
    )
    .await;
}

#[tokio::test]
async fn item_types_are_required_on_creation_and_replacement() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let original = caller.current(library).await;
        let batch = json!([
            {"key": "TYPE2222", "itemType": "website"},
            {"key": "TYPE2223", "title": "Missing"},
            {"key": "TYPE2224", "itemType": 7},
            {"key": "TYPE2225", "itemType": null},
            {"key": "TYPE2226", "itemType": "webpage", "title": "Reading"},
            {"key": "TYPE2227", "itemType": "7"}
        ]);
        let (version, report) = caller
            .report(Method::POST, &items, &batch, Some(original))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"0": 400, "1": 400, "2": 400, "3": 400, "5": 400})
        );
        for (index, reason) in [
            (0usize, "'website' is not a valid itemType"),
            (1, "'itemType' property not provided"),
            (2, "'itemType' must be a string"),
            (3, "'itemType' property not provided"),
            (5, "'7' is not a valid itemType"),
        ] {
            let failure = &report["failed"][index.to_string()];
            assert_eq!(failure["message"], reason);
            let key = batch[index]["key"].as_str().expect("submitted key");
            assert_eq!(failure["key"], key);
            caller
                .expect(
                    Method::GET,
                    &format!("{items}/{key}"),
                    None,
                    None,
                    StatusCode::NOT_FOUND,
                )
                .await;
        }
        assert_eq!(version, original + 1);
        assert_eq!(report["successful"]["4"]["data"]["itemType"], "webpage");
        let path = library.path("/items/TYPE2226");
        let before = caller.read(&path).await;
        for (method, body, reason) in [
            (
                Method::PUT,
                json!({"title": "Missing"}),
                "'itemType' property not provided",
            ),
            (
                Method::PUT,
                json!({"itemType": "website", "tags": [], "relations": {}, "collections": []}),
                "'website' is not a valid itemType",
            ),
            (
                Method::PUT,
                json!({"itemType": null}),
                "'itemType' property not provided",
            ),
            (
                Method::PATCH,
                json!({"itemType": null}),
                "'itemType' must be a string",
            ),
            (
                Method::PATCH,
                json!({"itemType": "website"}),
                "'website' is not a valid itemType",
            ),
            (
                Method::PATCH,
                json!({"itemType": "attachment"}),
                "Cannot change item type from 'webpage' to 'attachment'",
            ),
        ] {
            let refused = caller
                .expect(
                    method,
                    &path,
                    Some(&body),
                    Some(before.0),
                    StatusCode::BAD_REQUEST,
                )
                .await;
            assert_eq!(refused.response.json()["error"], reason);
        }
        let new_path = library.path("/items/TYPE2223");
        for method in [Method::PUT, Method::PATCH] {
            caller
                .expect(
                    method,
                    &new_path,
                    Some(&json!({"title": "Missing"})),
                    Some(0),
                    StatusCode::BAD_REQUEST,
                )
                .await;
            caller
                .expect(Method::GET, &new_path, None, None, StatusCode::NOT_FOUND)
                .await;
        }
        assert_eq!(caller.read(&path).await, before);
        assert_eq!(caller.current(library).await, version);
        let update = json!([
            {"key": "TYPE2226", "title": "Corrected"},
            {"key": "TYPE2228", "itemType": "book"}
        ]);
        let (_, report) = caller
            .report(Method::POST, &items, &update, Some(version))
            .await;
        assert_eq!(report["successful"]["0"]["data"]["itemType"], "webpage");
        assert_eq!(report["successful"]["0"]["data"]["title"], "Corrected");
        assert_eq!(report["successful"]["1"]["data"]["itemType"], "book");
        let current = caller.read(&path).await.0;
        caller
            .expect(
                Method::PATCH,
                &path,
                Some(&json!({"itemType": "book"})),
                Some(current),
                StatusCode::NO_CONTENT,
            )
            .await;
        assert_eq!(caller.read(&path).await.1["itemType"], "book");
    }
}

#[tokio::test]
async fn attachment_modes_cannot_detach_registered_files() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let path = format!("{items}/FMDH2222");
        let file = format!("{path}/file");
        let body = format!("Keep the registered file of library {}", scope.id());
        let body = body.as_bytes();
        let attachment = json!({
            "itemType": "attachment",
            "linkMode": "imported_file",
            "filename": "original.txt"
        });
        write_all(&caller, library, "items", &[("FMDH2222", attachment)]).await;
        let token = upload(&caller, &file, body, None).await;
        let registered = register(&caller, &file, &token).await;
        assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
        assert_eq!(
            download(&caller.api, &location(&caller, &file).await).await,
            body
        );
        let before = caller.read(&path).await;
        let version = caller.current(library).await;
        for (method, fields, reason) in [
            (
                Method::PATCH,
                json!({"linkMode": "linked_url"}),
                "Cannot change attachment linkMode",
            ),
            (
                Method::PUT,
                json!({"itemType": "attachment"}),
                "'linkMode' property not provided",
            ),
            (
                Method::PUT,
                json!({"itemType": "attachment", "linkMode": null}),
                "'linkMode' property not provided",
            ),
            (
                Method::PATCH,
                json!({"linkMode": null}),
                "'' is not a valid linkMode",
            ),
            (
                Method::PATCH,
                json!({"linkMode": "invented"}),
                "'invented' is not a valid linkMode",
            ),
        ] {
            let refused = caller
                .expect(
                    method,
                    &path,
                    Some(&fields),
                    Some(before.0),
                    StatusCode::BAD_REQUEST,
                )
                .await;
            assert_eq!(refused.response.json()["error"], reason);
        }
        let batch = json!([
            {"key": "FMDH2222", "linkMode": "imported_url"},
            {"key": "FMDH2223", "itemType": "attachment"},
            {"key": "FMDH2224", "itemType": "attachment", "linkMode": "invented"}
        ]);
        let (latest, report) = caller
            .report(Method::POST, &items, &batch, Some(version))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"0": 400, "1": 400, "2": 400})
        );
        assert_eq!(latest, version);
        assert_eq!(caller.current(library).await, version);
        assert_eq!(caller.read(&path).await, before);
        assert_eq!(
            download(&caller.api, &location(&caller, &file).await).await,
            body
        );
        caller
            .expect(
                Method::PATCH,
                &path,
                Some(&json!({"linkMode": "IMPORTED_FILE"})),
                Some(before.0),
                StatusCode::NO_CONTENT,
            )
            .await;
        assert_eq!(caller.read(&path).await, before);
        caller
            .expect(
                Method::PATCH,
                &path,
                Some(&json!({"title": "Revised"})),
                Some(before.0),
                StatusCode::NO_CONTENT,
            )
            .await;
        let revised = caller.read(&path).await.1;
        assert_eq!(revised["title"], "Revised");
        assert_eq!(revised["linkMode"], "imported_file");
        assert_eq!(
            download(&caller.api, &location(&caller, &file).await).await,
            body
        );
    }
}

#[tokio::test]
async fn attachment_modes_apply_group_file_permissions_after_normalization() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    file_editing(&listing.server, "none");
    let library = Scope::PrivateGroup.library();
    let items = library.path("/items");
    let version = caller.current(library).await;
    let batch = json!([
        {"key": "FMDH2225", "itemType": "attachment", "linkMode": "IMPORTED_FILE"},
        {"key": "FMDH2226", "itemType": "attachment", "linkMode": "Linked_URL", "url": "https://example.test"}
    ]);
    let (latest, report) = caller
        .report(Method::POST, &items, &batch, Some(version))
        .await;
    assert_eq!(codes(&report["failed"]), json!({"0": 403}));
    assert_eq!(report["successful"]["1"]["data"]["linkMode"], "linked_url");
    assert_eq!(latest, version + 1);
    caller
        .expect(
            Method::GET,
            &format!("{items}/FMDH2225"),
            None,
            None,
            StatusCode::NOT_FOUND,
        )
        .await;
}

fn image_attachment(key: &str, parent: &str) -> Value {
    json!({
        "key": key, "itemType": "attachment", "linkMode": "embedded_image",
        "contentType": "image/png", "parentItem": parent
    })
}

#[tokio::test]
async fn embedded_images_require_an_image_type_and_a_stable_parent() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let start = caller.current(library).await;
        let batch = json!([
            {"key": "PNGNT222", "itemType": "note", "note": "Poster"},
            without(&image_attachment("PNGMSS22", "PNGNT222"), "parentItem"),
            with(&image_attachment("PNGMIM22", "PNGNT222"), json!({"contentType": "text/plain"})),
            without(&image_attachment("PNGRAW22", "PNGNT222"), "contentType"),
            image_attachment("PNGIMG22", "PNGNT222"),
            {"key": "PNGNT223", "itemType": "note", "note": "Other"}
        ]);
        let (end, report) = caller
            .report(Method::POST, &items, &batch, Some(start))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"1": 400, "2": 400, "3": 400})
        );
        assert_eq!(end, start + 3);
        let item = format!("{items}/PNGIMG22");
        let before = caller.read(&item).await;
        for invalid in [
            json!({"parentItem": false}),
            json!({"parentItem": "PNGNT223"}),
            json!({"contentType": "text/html"}),
        ] {
            caller
                .expect(
                    Method::PATCH,
                    &item,
                    Some(&invalid),
                    Some(before.0),
                    StatusCode::BAD_REQUEST,
                )
                .await;
        }
        assert_eq!(caller.read(&item).await, before);
        assert_eq!(caller.current(library).await, end);
    }
}

#[tokio::test]
async fn embedded_images_reference_parents_in_the_same_library() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    write_all(
        &caller,
        Scope::Personal.library(),
        "items",
        &[("XTHER222", json!({"itemType": "note", "note": "Personal"}))],
    )
    .await;
    let group = Scope::PrivateGroup.library();
    let items = group.path("/items");
    let start = caller.current(group).await;
    let batch = json!([
        {"key": "PNGREF22", "itemType": "book", "title": "Fieldwork"},
        {"key": "PNGNT222", "itemType": "note", "parentItem": "PNGREF22", "note": "Map"},
        {"key": "PNGATT22", "itemType": "attachment", "linkMode": "linked_url", "url": "https://example.test"},
        image_attachment("PNGIMG22", "PNGNT222"),
        image_attachment("PNGIMG23", "XTHER222"),
        image_attachment("PNGIMG24", "PNGATT22"),
        image_attachment("PNGIMG25", "PNGIMG25"),
        image_attachment("PNGIMG26", "PNGREF22")
    ]);
    let (latest, report) = caller
        .report(Method::POST, &items, &batch, Some(start))
        .await;
    assert_eq!(
        codes(&report["failed"]),
        json!({"4": 409, "5": 409, "6": 400})
    );
    for (i, key) in [("4", "XTHER222"), ("5", "PNGATT22")] {
        assert_eq!(report["failed"][i]["data"], json!({"parentItem": key}));
    }
    assert_eq!(latest, start + 5);
    assert_eq!(report["successful"]["7"]["data"]["parentItem"], "PNGREF22");
    let path = format!("{items}/PNGIMG23");
    caller
        .expect(
            Method::PUT,
            &path,
            Some(&image_attachment("PNGIMG23", "XTHER222")),
            Some(0),
            StatusCode::CONFLICT,
        )
        .await;
    caller
        .expect(Method::GET, &path, None, None, StatusCode::NOT_FOUND)
        .await;
    assert_eq!(caller.current(group).await, latest);
}

#[tokio::test]
async fn new_images_require_a_parent_in_their_library() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    write_all(
        &caller,
        library,
        "items",
        &[("PNGNT222", json!({"itemType": "note", "note": "Figure"}))],
    )
    .await;
    let start = caller.current(library).await;
    let image =
        json!({"itemType": "attachment", "linkMode": "embedded_image", "contentType": "image/png"});
    let path = format!("{items}/PNGREF22");
    let refused = caller
        .expect(
            Method::PUT,
            &path,
            Some(&image),
            Some(0),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(
        refused.response.json()["error"],
        "Embedded-image attachment must have a parent item"
    );
    let missing = with(&image, json!({"parentItem": "MSSNT222"}));
    caller
        .expect(
            Method::PUT,
            &path,
            Some(&missing),
            Some(0),
            StatusCode::CONFLICT,
        )
        .await;
    let batch = json!([with(&missing, json!({"key": "PNGREF23"}))]);
    let (version, report) = caller
        .report(Method::POST, &items, &batch, Some(start))
        .await;
    assert_eq!(codes(&report["failed"]), json!({"0": 409}));
    assert_eq!(version, start);
    for key in ["PNGREF22", "PNGREF23"] {
        caller
            .expect(
                Method::GET,
                &format!("{items}/{key}"),
                None,
                None,
                StatusCode::NOT_FOUND,
            )
            .await;
    }
    let valid = with(&image, json!({"parentItem": "PNGNT222"}));
    caller
        .expect(
            Method::PUT,
            &path,
            Some(&valid),
            Some(0),
            StatusCode::NO_CONTENT,
        )
        .await;
    assert_eq!(caller.read(&path).await.1["parentItem"], "PNGNT222");
}

#[tokio::test]
async fn converting_an_item_to_an_embedded_image_is_refused() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    write_all(
        &caller,
        library,
        "items",
        &[
            ("PNGCV222", json!({"itemType": "book"})),
            ("PNGCN222", json!({"itemType": "note", "note": "Figure"})),
        ],
    )
    .await;
    let image = json!({
        "itemType": "attachment", "linkMode": "embedded_image",
        "contentType": "image/png", "parentItem": "PNGCN222"
    });
    for key in ["PNGCV222", "PNGCN222"] {
        let path = format!("{items}/{key}");
        let before = caller.read(&path).await;
        let version = caller.current(library).await;
        let refused = caller
            .expect(
                Method::PATCH,
                &path,
                Some(&image),
                Some(before.0),
                StatusCode::BAD_REQUEST,
            )
            .await;
        assert_eq!(
            refused.response.json()["error"],
            "'linkMode' is valid only for attachment items"
        );
        assert_eq!(caller.current(library).await, version);
        assert_eq!(caller.read(&path).await, before);
    }
}

#[tokio::test]
async fn embedded_images_follow_note_lifetime_and_group_file_grants() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let note = format!("{items}/PICNT222");
        let image = format!("{items}/PICAT222");
        let file = format!("{image}/file");
        let picture = with(
            &image_attachment("PICAT222", "PICNT222"),
            json!({"filename": "diagram.png"}),
        );
        write_all(
            &caller,
            library,
            "items",
            &[
                ("PICNT222", json!({"itemType": "note", "note": "Diagram"})),
                ("PICAT222", picture.clone()),
            ],
        )
        .await;
        let body = b"note illustration";
        let token = upload(&caller, &file, body, None).await;
        assert_eq!(
            register(&caller, &file, &token).await.status,
            StatusCode::NO_CONTENT
        );
        let image_version = caller.read(&image).await.0;
        caller
            .expect(
                Method::PATCH,
                &image,
                Some(&json!({"filename": "revised.png"})),
                Some(image_version),
                StatusCode::NO_CONTENT,
            )
            .await;
        let data = caller.read(&image).await.1;
        assert_eq!(data["filename"], "revised.png");
        assert_eq!(data["linkMode"], "embedded_image");
        assert_eq!(data["md5"], md5_hex(body));
        assert_eq!(
            download(&caller.api, &location(&caller, &file).await).await,
            body
        );
        let version = caller.read(&note).await.0;
        let initial = caller.current(library).await;
        let linked = json!({
            "itemType": "attachment", "linkMode": "linked_url", "url": "https://example.test"
        });
        caller
            .expect(
                Method::PUT,
                &note,
                Some(&linked),
                Some(version),
                StatusCode::BAD_REQUEST,
            )
            .await;
        let batch =
            json!([{"key": "PICNT222", "itemType": "annotation", "annotationType": "note"}]);
        let (after, report) = caller
            .report(Method::POST, &items, &batch, Some(initial))
            .await;
        assert_eq!(codes(&report["failed"]), json!({"0": 400}));
        assert_eq!(initial, after);
        assert_eq!(caller.read(&note).await.0, version);
        assert_eq!(
            download(&caller.api, &location(&caller, &file).await).await,
            body
        );
        if matches!(scope, Scope::Personal) {
            let set_grants = |notes: bool, files: bool| {
                let id = crate::support::fixtures::LISTING_KEY_ID;
                listing.server.sql(&format!(
                    "update api_key_user_permissions set notes = {notes}, files = {files} where api_key_id = {id}"
                ));
            };
            set_grants(true, false);
            caller
                .expect(Method::GET, &note, None, None, StatusCode::OK)
                .await;
            let metadata = caller
                .expect(Method::GET, &image, None, None, StatusCode::OK)
                .await;
            assert!(metadata.response.json()["links"].get("enclosure").is_none());
            caller
                .expect(Method::GET, &file, None, None, StatusCode::FORBIDDEN)
                .await;
            caller
                .expect(
                    Method::GET,
                    &format!("{file}/view/url"),
                    None,
                    None,
                    StatusCode::FORBIDDEN,
                )
                .await;
            set_grants(false, true);
            caller
                .expect(Method::GET, &note, None, None, StatusCode::NOT_FOUND)
                .await;
            caller
                .expect(
                    Method::GET,
                    &format!("{note}/children"),
                    None,
                    None,
                    StatusCode::NOT_FOUND,
                )
                .await;
            assert_eq!(
                download(&caller.api, &location(&caller, &file).await).await,
                body
            );
            set_grants(true, true);
        } else {
            file_editing(&listing.server, "none");
            let initial = caller.current(library).await;
            let (after, report) = caller
                .report(
                    Method::POST,
                    &items,
                    &json!([with(&picture, json!({"key": "PICAT223"}))]),
                    Some(initial),
                )
                .await;
            assert_eq!(codes(&report["failed"]), json!({"0": 403}));
            assert_eq!(after, initial);
            caller
                .expect(
                    Method::DELETE,
                    &note,
                    None,
                    Some(version),
                    StatusCode::FORBIDDEN,
                )
                .await;
            assert_eq!(
                download(&caller.api, &location(&caller, &file).await).await,
                body
            );
            file_editing(&listing.server, "members");
        }
        caller
            .expect(
                Method::DELETE,
                &note,
                None,
                Some(version),
                StatusCode::NO_CONTENT,
            )
            .await;
        for url in [&note, &image, &file] {
            caller
                .expect(Method::GET, url, None, None, StatusCode::NOT_FOUND)
                .await;
        }
    }
}

async fn seed_typed_parents(caller: &Caller, library: Library) {
    write_all(caller, library, "items", &[
        ("CNVBKK22", json!({"itemType": "book"})),
        ("CNVNT222", json!({"itemType": "note", "parentItem": "CNVBKK22"})),
        ("CNVIMG22", image_attachment("CNVIMG22", "CNVNT222")),
        ("CNVAT222", json!({
            "itemType": "attachment", "contentType": "application/pdf", "linkMode": "imported_file"
        })),
        ("CNVANN22", json!({
            "itemType": "annotation", "annotationType": "highlight", "parentItem": "CNVAT222"
        })),
        ("CNVFREE2", json!({"itemType": "attachment", "linkMode": "imported_file"})),
    ]).await;
}

async fn assert_children_reachable(caller: &Caller, items: &str) {
    for key in ["CNVBKK22", "CNVNT222", "CNVAT222"] {
        let path = format!("{items}/{key}/children");
        let children = caller
            .expect(Method::GET, &path, None, None, StatusCode::OK)
            .await;
        assert_eq!(children.response.json().as_array().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn parent_type_changes_keep_existing_children_reachable() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    seed_typed_parents(&caller, library).await;
    let batch = json!([{"key": "CNVBKK22", "itemType": "report"}]);
    let before = caller.current(library).await;
    let (after, report) = caller
        .report(Method::POST, &items, &batch, Some(before))
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    assert_eq!(after, before + 1);
    assert_eq!(
        caller.read(&format!("{items}/CNVBKK22")).await.1["itemType"],
        "report"
    );
    assert_children_reachable(&caller, &items).await;
}

#[tokio::test]
async fn type_changes_to_or_from_notes_and_attachments_are_refused() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    seed_typed_parents(&caller, library).await;
    let batch = json!([
        {"key": "CNVBKK22", "itemType": "note"},
        {"key": "CNVAT222", "itemType": "book"},
        {"key": "CNVFREE2", "itemType": "book"},
        {"key": "CNVNT222", "itemType": "report"}
    ]);
    let keys = ["CNVBKK22", "CNVAT222", "CNVFREE2", "CNVNT222"];
    let mut stored = Vec::new();
    for key in keys {
        stored.push(caller.read(&format!("{items}/{key}")).await);
    }
    let before = caller.current(library).await;
    let (after, report) = caller
        .report(Method::POST, &items, &batch, Some(before))
        .await;
    assert_eq!(
        codes(&report["failed"]),
        json!({"0": 400, "1": 400, "2": 400, "3": 400})
    );
    for (index, message) in [
        "Cannot change item type from 'book' to 'note'",
        "Cannot change item type from 'attachment' to 'book'",
        "Cannot change item type from 'attachment' to 'book'",
        "Cannot change item type from 'note' to 'report'",
    ]
    .into_iter()
    .enumerate()
    {
        let failure = &report["failed"][index.to_string()];
        assert_eq!(failure["message"], message, "{report}");
        assert_eq!(failure["key"], keys[index], "{report}");
    }
    assert_eq!(after, before);
    for (key, expected) in keys.into_iter().zip(&stored) {
        assert_eq!(&caller.read(&format!("{items}/{key}")).await, expected);
    }
    assert_children_reachable(&caller, &items).await;
}

#[tokio::test]
async fn item_writes_the_dataserver_rejects_answer_its_status_and_store_nothing() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let long_title = "a".repeat(65_536);
    let long_tag = "t".repeat(256);
    let long_name = "c".repeat(256);
    let long_note = "x".repeat(500_001);
    let title_excerpt = "a".repeat(50);
    let tag_excerpt = "t".repeat(50);
    let name_excerpt = "c".repeat(50);
    let note_excerpt = "x".repeat(79);
    let creator_message = format!(
        "The creator name ‘{name_excerpt}……’ is too long to sync. Shorten the name and sync \
         again.\n\nIf you receive this message repeatedly for items saved from a particular \
         site, you can report this issue in the Zotero Forums."
    );
    let cases = [
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "invented": 1}),
            400,
            "Invalid property 'invented'".to_owned(),
        ),
        (
            Method::PATCH,
            "VLBK2222",
            json!({"invented": 1}),
            400,
            "Invalid property 'invented'".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "caseName": "Roe"}),
            400,
            "'caseName' is not a valid field for type 'book'".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "accessDate": "yesterday"}),
            400,
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
             'CURRENT_TIMESTAMP' (yesterday)"
                .to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "creators": [{"creatorType": "author", "lastName": "Gone"}]}),
            400,
            "'firstName' creator field must be set if 'lastName' is set".to_owned(),
        ),
        (
            Method::PUT,
            "VLBK2222",
            json!({"itemType": "book"}),
            400,
            "'tags' property not provided".to_owned(),
        ),
        (
            Method::PATCH,
            "VLNT2222",
            json!({"parentItem": "VLNT2222"}),
            400,
            "Item VLNT2222 cannot be a child of itself\n\nCheck your database integrity from \
             the Advanced → Files and Folders pane of the Zotero preferences."
                .to_owned(),
        ),
        (
            Method::PATCH,
            "VLBK2222",
            json!({"deleted": "yes"}),
            400,
            "'deleted' must be a boolean".to_owned(),
        ),
        (
            Method::PATCH,
            "VLNT2222",
            json!({"itemType": "book"}),
            400,
            "Cannot change item type from 'note' to 'book'".to_owned(),
        ),
        (
            Method::PATCH,
            "VLBK2222",
            json!({"itemType": "note"}),
            400,
            "Cannot change item type from 'book' to 'note'".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "title": long_title}),
            413,
            format!("Title field value '{title_excerpt}…' too long"),
        ),
        (
            Method::PATCH,
            "VLBK2222",
            json!({"title": long_title}),
            413,
            format!("Title field value '{title_excerpt}...' too long"),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "tags": [{"tag": long_tag}]}),
            413,
            format!("Tag '{tag_excerpt}…' too long"),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "creators": [
                {"creatorType": "author", "firstName": "A", "lastName": long_name}
            ]}),
            413,
            creator_message,
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "note", "note": long_note}),
            413,
            format!("Note '{note_excerpt}...' too long"),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "tags": [{"tag": long_tag}], "caseName": "x"}),
            400,
            "'caseName' is not a valid field for type 'book'".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "note", "note": long_note, "title": "x"}),
            413,
            format!("Note '{note_excerpt}...' too long"),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "attachment", "linkMode": "imported_file", "filename": "D:/a.pdf"}),
            400,
            "Stored-file filename 'D:/a.pdf' cannot contain a directory path".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "note", "parentItem": "VLMS2222"}),
            409,
            "Parent item VLMS2222 not found".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "book", "collections": ["VLMS2222"]}),
            409,
            "Collection VLMS2222 not found".to_owned(),
        ),
        (
            Method::POST,
            "VLNW2222",
            json!({"itemType": "note", "parentItem": "VLNT2222"}),
            409,
            "Parent item cannot be a note or attachment".to_owned(),
        ),
        (
            Method::PATCH,
            "VLNT2222",
            json!({"parentItem": "VLAT2222"}),
            409,
            "Parent item cannot be a note or attachment".to_owned(),
        ),
    ];
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "items",
            &[
                ("VLBK2222", json!({"itemType": "book", "title": "Kept"})),
                (
                    "VLNT2222",
                    json!({"itemType": "note", "note": "Kept", "parentItem": "VLBK2222"}),
                ),
                (
                    "VLAT2222",
                    json!({
                        "itemType": "attachment", "linkMode": "linked_url",
                        "url": "https://example.test/", "parentItem": "VLBK2222"
                    }),
                ),
            ],
        )
        .await;
        refused_writes_store_nothing(&caller, library, "items", &cases).await;
    }
}

async fn refused_writes_store_nothing(
    caller: &Caller,
    library: Library,
    plural: &str,
    cases: &[(Method, &str, Value, u16, String)],
) {
    let objects = library.path(&format!("/{plural}"));
    for (method, key, body, status, message) in cases {
        let version = caller.current(library).await;
        let path = format!("{objects}/{key}");
        let snapshot = async || {
            let reply = caller.send(Method::GET, &path, None, None).await;
            (reply.status, reply.response.body)
        };
        let stored = snapshot().await;
        if *method == Method::POST {
            let batch = json!([with(body, json!({"key": key}))]);
            let (after, report) = caller
                .report(Method::POST, &objects, &batch, Some(version))
                .await;
            let failure = &report["failed"]["0"];
            assert_eq!(failure["code"], *status, "{body}: {report}");
            assert_eq!(failure["message"], message.as_str(), "{body}");
            assert_eq!(failure["key"], *key, "{body}");
            assert_eq!(after, version, "{body}");
        } else {
            let expected = if stored.0 == StatusCode::NOT_FOUND {
                0
            } else {
                version
            };
            let refused = caller
                .expect(
                    method.clone(),
                    &path,
                    Some(body),
                    Some(expected),
                    StatusCode::from_u16(*status).expect("status"),
                )
                .await;
            assert_eq!(
                refused.response.json()["error"],
                message.as_str(),
                "{method} {body}"
            );
        }
        assert_eq!(caller.current(library).await, version, "{method} {body}");
        assert!(snapshot().await == stored, "{method} {body}");
    }
}

#[tokio::test]
async fn item_writes_the_dataserver_fails_on_answer_400_and_store_nothing() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let long_tag = "t".repeat(256);
    let color = "annotationColor must be a hex color (e.g., '#FF0000')".to_owned();
    let link_mode = "'linkMode' is valid only for attachment items".to_owned();
    let detached =
        "'parentItem' is valid only for note, attachment, and annotation items".to_owned();
    let image = json!({
        "itemType": "attachment", "linkMode": "embedded_image",
        "parentItem": "DFSN2222", "contentType": "image/png"
    });
    let cases = [
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "book", "title": {"text": "Nested"}}),
            400,
            "Unexpected object for property 'title'".to_owned(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"date": {}}),
            400,
            "Unexpected object for property 'date'".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "book", "creators": [{"creatorType": "author", "name": {}}]}),
            400,
            "Unexpected object for creator property 'name'".to_owned(),
        ),
        (
            Method::PATCH,
            "DFNT2222",
            json!({"parentItem": ["DFBK2222"]}),
            400,
            "Unexpected array for property 'parentItem'".to_owned(),
        ),
        (
            Method::PATCH,
            "DFAN2222",
            json!({"annotationSortIndex": {}}),
            400,
            "Unexpected object for property 'annotationSortIndex'".to_owned(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"deleted": 2}),
            400,
            "'deleted' must be a boolean".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "book", "linkMode": "linked_url"}),
            400,
            link_mode.clone(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"linkMode": "linked_url"}),
            400,
            link_mode,
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({
                "itemType": "annotation", "parentItem": "DFPF2222",
                "annotationType": "highlight", "annotationColor": "#gg0000"
            }),
            400,
            color.clone(),
        ),
        (
            Method::PATCH,
            "DFAN2222",
            json!({"annotationColor": "#zzzzzz"}),
            400,
            color,
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "annotation", "parentItem": "DFPF2222", "annotationComment": "Aside"}),
            400,
            "'annotationType' property not provided".to_owned(),
        ),
        (
            Method::PATCH,
            "DFLB2222",
            json!({"itemType": "annotation", "parentItem": "DFPF2222", "annotationComment": "Aside"}),
            400,
            "'annotationType' property not provided".to_owned(),
        ),
        (
            Method::PATCH,
            "DFLB2222",
            json!({
                "itemType": "annotation", "parentItem": "DFPF2222",
                "annotationType": "highlight", "annotationText": "Quoted"
            }),
            400,
            "'annotationText' cannot be set while changing an item into an annotation".to_owned(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"parentItem": "DFSN2222"}),
            400,
            "Child item must be note, attachment, or annotation".to_owned(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"parentItem": false}),
            400,
            detached.clone(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "book", "parentItem": false}),
            400,
            detached,
        ),
        (
            Method::PATCH,
            "DFPF2222",
            json!({"parentItem": "DFPF2222"}),
            400,
            "Item DFPF2222 cannot be a child of itself\n\nCheck your database integrity from \
             the Advanced → Files and Folders pane of the Zotero preferences."
                .to_owned(),
        ),
        (
            Method::PUT,
            "DFNW2222",
            json!({"itemType": "note", "parentItem": "DFNW2222"}),
            409,
            "Parent item DFNW2222 not found".to_owned(),
        ),
        (
            Method::PATCH,
            "DFAN2222",
            json!({"parentItem": "DFAN2222"}),
            400,
            "Parent item of highlight annotation must be a PDF attachment".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            with(&image, json!({"tags": [{"tag": "kept"}]})),
            400,
            "Embedded image attachments cannot have tags".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            with(
                &image,
                json!({"relations": {"dc:relation": "http://zotero.org/users/1/items/ABCD2345"}}),
            ),
            400,
            "Embedded image attachments cannot have relations".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            with(&image, json!({"relations": {"dc:relation": {}}})),
            400,
            "Embedded image attachments cannot have relations".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            with(&image, json!({"relations": {"dc:relation": null}})),
            400,
            "Embedded image attachments cannot have relations".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({
                "itemType": "book",
                "relations": {"dc:relation": {"a": "http://zotero.org/users/1/items/ABCD2345"}}
            }),
            400,
            "Unexpected object in property 'relations'".to_owned(),
        ),
        (
            Method::PATCH,
            "DFBK2222",
            json!({"relations": {"dc:relation": {}}}),
            400,
            "Unexpected object in property 'relations'".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "book", "collections": ["DFMS2222"], "tags": [{"tag": long_tag}]}),
            409,
            "Collection DFMS2222 not found".to_owned(),
        ),
        (
            Method::POST,
            "DFNW2222",
            json!({"itemType": "note", "parentItem": "DFMS2222", "tags": [{"tag": long_tag}]}),
            409,
            "Parent item DFMS2222 not found".to_owned(),
        ),
    ];
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "items",
            &[
                ("DFBK2222", json!({"itemType": "book", "title": "Kept"})),
                ("DFLB2222", json!({"itemType": "book", "title": "Alone"})),
                ("DFSN2222", json!({"itemType": "note", "note": "Poster"})),
                (
                    "DFNT2222",
                    json!({"itemType": "note", "note": "Kept", "parentItem": "DFBK2222"}),
                ),
                (
                    "DFPF2222",
                    json!({
                        "itemType": "attachment", "linkMode": "imported_file",
                        "contentType": "application/pdf", "parentItem": "DFBK2222"
                    }),
                ),
                (
                    "DFAN2222",
                    json!({
                        "itemType": "annotation", "annotationType": "highlight",
                        "parentItem": "DFPF2222", "annotationSortIndex": "00000|000000|00000"
                    }),
                ),
            ],
        )
        .await;
        refused_writes_store_nothing(&caller, library, "items", &cases).await;
    }
}

#[tokio::test]
async fn collection_and_search_writes_the_dataserver_rejects_answer_its_status_and_store_nothing() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let collection_uri = "http://zotero.org/users/1/collections/ABCD2345";
    let item_uri = "http://zotero.org/users/1/items/ABCD2345";
    let long = "c".repeat(256);
    let excerpt = "c".repeat(50);
    let condition = json!({"condition": "tag", "operator": "is", "value": "x"});
    let conditions = |entry: Value| json!({"conditions": [entry]});
    let collections = [
        (
            Method::POST,
            "CRNW2222",
            json!({}),
            400,
            "'name' property not provided".to_owned(),
        ),
        (
            Method::POST,
            "CRNW2222",
            json!({"name": 5}),
            400,
            "'name' must be a string".to_owned(),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"name": null}),
            400,
            "'name' must be a string".to_owned(),
        ),
        (
            Method::PUT,
            "CRPA2222",
            json!({"parentCollection": false}),
            400,
            "'name' property not provided".to_owned(),
        ),
        (
            Method::POST,
            "CRNW2222",
            json!({"name": ""}),
            400,
            "Collection name cannot be empty".to_owned(),
        ),
        (
            Method::POST,
            "CRNW2222",
            json!({"name": long}),
            413,
            format!("Collection name '{excerpt}…' too long"),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"name": long}),
            413,
            format!("Collection name '{excerpt}…' too long"),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"parent": "CRCH2222"}),
            400,
            "'parent' property is now 'parentCollection'".to_owned(),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"parentCollection": true}),
            400,
            "'parentCollection' must be a collection key or FALSE (boolean)".to_owned(),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"relations": {"dc:relation": collection_uri}}),
            400,
            "Unsupported predicate 'dc:relation'".to_owned(),
        ),
        (
            Method::PATCH,
            "CRPA2222",
            json!({"relations": {"owl:sameAs": item_uri}}),
            400,
            "'relations' values currently must be Zotero collection URIs".to_owned(),
        ),
        (
            Method::POST,
            "CRNW2222",
            json!({"name": "x", "invented": 1}),
            400,
            "Invalid property 'invented'".to_owned(),
        ),
        (
            Method::POST,
            "CRNW2222",
            json!({"name": "x", "parentCollection": "CRMS2222"}),
            409,
            "Parent collection CRMS2222 not found".to_owned(),
        ),
        (
            Method::PATCH,
            "CRCH2222",
            json!({"parentCollection": "CRMS2222"}),
            409,
            "Parent collection CRMS2222 not found".to_owned(),
        ),
    ];
    let searches = [
        (
            Method::POST,
            "SRNW2222",
            json!({"name": "x"}),
            400,
            "'conditions' property not provided".to_owned(),
        ),
        (
            Method::POST,
            "SRNW2222",
            conditions(condition.clone()),
            400,
            "'name' property not provided".to_owned(),
        ),
        (
            Method::PUT,
            "SRPA2222",
            json!({"name": "x"}),
            400,
            "'conditions' property not provided".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            json!({"conditions": []}),
            400,
            "'conditions' cannot be empty".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            json!({"conditions": "tag"}),
            400,
            "'conditions' must be an array (string)".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            conditions(json!({"condition": "tag", "operator": "is"})),
            400,
            "'value' property not provided for search condition".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            conditions(json!({"condition": "tag", "operator": "is", "value": 5})),
            400,
            "'value' must be a string".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            conditions(json!({"condition": "tag", "operator": "is", "value": "x", "extra": "x"})),
            400,
            "Invalid property 'extra' for search condition".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            conditions(json!({"condition": "", "operator": "is", "value": "x"})),
            400,
            "Search condition cannot be empty".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            conditions(json!({"condition": "tag", "operator": "is", "value": long})),
            400,
            "Search value cannot be longer than 255 characters".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            json!({"name": ""}),
            400,
            "Search name cannot be empty".to_owned(),
        ),
        (
            Method::POST,
            "SRNW2222",
            json!({"name": long, "conditions": [condition]}),
            413,
            "Search name cannot be longer than 255 characters".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            json!({"relations": {}}),
            400,
            "Invalid property 'relations'".to_owned(),
        ),
        (
            Method::PATCH,
            "SRPA2222",
            json!({"parentCollection": false}),
            400,
            "Invalid property 'parentCollection'".to_owned(),
        ),
    ];
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "collections",
            &[
                ("CRPA2222", json!({"name": "Parent"})),
                (
                    "CRCH2222",
                    json!({"name": "Child", "parentCollection": "CRPA2222"}),
                ),
            ],
        )
        .await;
        write_all(
            &caller,
            library,
            "searches",
            &[(
                "SRPA2222",
                with(&conditions(condition.clone()), json!({"name": "Saved"})),
            )],
        )
        .await;
        refused_writes_store_nothing(&caller, library, "collections", &collections).await;
        refused_writes_store_nothing(&caller, library, "searches", &searches).await;
    }
}

#[tokio::test]
async fn collection_and_search_writes_the_dataserver_fails_on_answer_400_and_store_nothing() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let collection_uri = "http://zotero.org/users/1/collections/ABCD2345";
    let collections = [
        (
            Method::PATCH,
            "CFPA2222",
            json!({"parentCollection": "CFPA2222"}),
            400,
            "Collection CFPA2222 cannot be a child of itself".to_owned(),
        ),
        (
            Method::PATCH,
            "CFPA2222",
            json!({"deleted": "yes"}),
            400,
            "'deleted' must be a boolean".to_owned(),
        ),
        (
            Method::POST,
            "CFNW2222",
            json!({"name": "x", "deleted": 2}),
            400,
            "'deleted' must be a boolean".to_owned(),
        ),
        (
            Method::POST,
            "CFNW2222",
            json!({"name": "x", "relations": {"owl:sameAs": {"a": collection_uri}}}),
            400,
            "Unexpected object in property 'relations'".to_owned(),
        ),
        (
            Method::PATCH,
            "CFPA2222",
            json!({"parentCollection": "cfch2222"}),
            400,
            "'cfch2222' is not a valid collection key".to_owned(),
        ),
        (
            Method::POST,
            "CFNW2222",
            json!({"name": "x", "parentCollection": "CFPA2222 "}),
            400,
            "'CFPA2222 ' is not a valid collection key".to_owned(),
        ),
    ];
    let searches = [
        (
            Method::PATCH,
            "SFPA2222",
            json!({"deleted": "yes"}),
            400,
            "'deleted' must be a boolean".to_owned(),
        ),
        (
            Method::PATCH,
            "SFPA2222",
            json!({"name": " \t"}),
            400,
            "Name not provided for saved search".to_owned(),
        ),
        (
            Method::POST,
            "SFNW2222",
            json!({"name": "\n", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]}),
            400,
            "Name not provided for saved search".to_owned(),
        ),
    ];
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "collections",
            &[("CFPA2222", json!({"name": "Parent"}))],
        )
        .await;
        write_all(
            &caller,
            library,
            "searches",
            &[(
                "SFPA2222",
                json!({"name": "Saved", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]}),
            )],
        )
        .await;
        refused_writes_store_nothing(&caller, library, "collections", &collections).await;
        refused_writes_store_nothing(&caller, library, "searches", &searches).await;
    }
}

#[tokio::test]
async fn writes_whose_stored_form_could_not_be_written_back_are_refused() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let wide = format!("{}a", "\u{fb2c}".repeat(85));
    let composed: String = "\u{5e9}\u{5bc}\u{5c1}".repeat(85) + "a";
    let nested = "Unexpected array in property 'relations'".to_owned();
    let items = [
        (
            Method::POST,
            "WBNW2222",
            json!({"itemType": "book", "accessDate": "2020-02-31 10:00:00"}),
            400,
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
             'CURRENT_TIMESTAMP' (2020-02-31 10:00:00)"
                .to_owned(),
        ),
        (
            Method::PATCH,
            "WBBK2222",
            json!({"relations": {"mendeleyDB:documentUUID": ["x", ["y"]]}}),
            400,
            nested.clone(),
        ),
    ];
    let collections = [
        (
            Method::POST,
            "WBNW2222",
            json!({"name": wide}),
            413,
            format!("Collection '{composed}' too long"),
        ),
        (
            Method::PATCH,
            "WBCL2222",
            json!({"name": " \t"}),
            400,
            "Collection name cannot be empty".to_owned(),
        ),
        (
            Method::PATCH,
            "WBCL2222",
            json!({"relations": {"mendeleyDB:remoteFolderUUID": [["x"]]}}),
            400,
            nested,
        ),
    ];
    let searches = [(
        Method::PATCH,
        "WBSR2222",
        json!({"name": format!(" {wide}")}),
        400,
        "Search name cannot be longer than 255 characters".to_owned(),
    )];
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "items",
            &[("WBBK2222", json!({"itemType": "book", "title": "Kept"}))],
        )
        .await;
        write_all(
            &caller,
            library,
            "collections",
            &[("WBCL2222", json!({"name": "Kept"}))],
        )
        .await;
        write_all(
            &caller,
            library,
            "searches",
            &[(
                "WBSR2222",
                json!({"name": "Kept", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]}),
            )],
        )
        .await;
        refused_writes_store_nothing(&caller, library, "items", &items).await;
        refused_writes_store_nothing(&caller, library, "collections", &collections).await;
        refused_writes_store_nothing(&caller, library, "searches", &searches).await;
    }
}

#[tokio::test]
async fn a_long_collection_name_names_its_excerpt_in_the_failure() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let collections = library.path("/collections");
    let excerpt = "c".repeat(50);
    let body = json!([
        {"key": "CLNG2222", "name": "c".repeat(256)},
        {"key": "CLNG2223", "name": format!("a\n{}", "c".repeat(255))}
    ]);
    let version = caller.current(library).await;
    let (after, report) = caller
        .report(Method::POST, &collections, &body, Some(version))
        .await;
    assert_eq!(after, version, "{report}");
    assert_eq!(
        report["failed"]["0"],
        json!({
            "key": "CLNG2222", "code": 413,
            "message": format!("Collection name '{excerpt}…' too long"),
            "data": {"value": format!("{excerpt}…")}
        })
    );
    assert_eq!(report["failed"]["1"]["code"], 413, "{report}");
    assert!(report["failed"]["1"].get("data").is_none(), "{report}");
}

#[tokio::test]
async fn collections_and_searches_are_stored_as_the_dataserver_stores_them() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let collections = library.path("/collections");
    let body = json!([
        {"key": "CSPA2222", "name": " Parent\t"},
        {"key": "CSCH2222", "name": "Child", "parentCollection": 0, "relations": [], "deleted": 1},
        {"key": "CSKP2222", "name": "Kept", "deleted": 0}
    ]);
    let version = caller.current(library).await;
    let (_, report) = caller
        .report(Method::POST, &collections, &body, Some(version))
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    let expected = [
        (
            "CSPA2222",
            json!({"key": "CSPA2222", "name": "Parent", "parentCollection": false, "relations": {}}),
        ),
        (
            "CSCH2222",
            json!({"key": "CSCH2222", "name": "Child", "parentCollection": false, "relations": {}, "deleted": true}),
        ),
        (
            "CSKP2222",
            json!({"key": "CSKP2222", "name": "Kept", "parentCollection": false, "relations": {}}),
        ),
    ];
    for (index, (key, fields)) in expected.iter().enumerate() {
        let written = without(&report["successful"][index.to_string()]["data"], "version");
        let (_, read) = caller.read(&format!("{collections}/{key}")).await;
        assert_eq!(written, *fields, "{key}: {report}");
        assert_eq!(without(&read, "version"), *fields, "{key}: {read}");
    }

    let child = format!("{collections}/CSCH2222");
    let (current, _) = caller.read(&child).await;
    let attached = changed(
        &caller,
        &child,
        Method::PATCH,
        Some(current),
        Some(&json!({"parentCollection": "CSPA2222"})),
        None,
    )
    .await;
    caller
        .expect(
            Method::PATCH,
            &child,
            Some(&json!({"parentCollection": null})),
            Some(attached),
            StatusCode::NO_CONTENT,
        )
        .await;
    let (version, read) = caller.read(&child).await;
    assert_eq!(version, attached);
    assert_eq!(read["parentCollection"], "CSPA2222");

    let searches = library.path("/searches");
    let body = json!([{
        "key": "SSTR2222", "name": " Trimmed\n", "deleted": 0,
        "conditions": [
            {"value": "0", "operator": "0", "condition": "title/0"},
            {"condition": "title/regexp", "operator": "contains", "value": "x"}
        ]
    }]);
    let version = caller.current(library).await;
    let (_, report) = caller
        .report(Method::POST, &searches, &body, Some(version))
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    let expected = json!({
        "key": "SSTR2222",
        "name": "Trimmed",
        "conditions": [
            {"condition": "title", "operator": "", "value": ""},
            {"condition": "title/regexp", "operator": "contains", "value": "x"}
        ]
    });
    let written = without(&report["successful"]["0"]["data"], "version");
    let (_, read) = caller.read(&format!("{searches}/SSTR2222")).await;
    assert_eq!(
        serde_json::to_string(&written["conditions"]).expect("written conditions"),
        serde_json::to_string(&expected["conditions"]).expect("expected conditions"),
    );
    assert_eq!(written, expected, "{report}");
    assert_eq!(without(&read, "version"), expected, "{read}");
}

#[tokio::test]
async fn a_collection_stored_without_relations_returns_empty_relations() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let collections = library.path("/collections");
    let version = caller.current(library).await;
    let stored = json!({"key": "CRLT2222", "name": "Old", "parentCollection": false});
    listing.server.sql(&format!(
        "insert into object (library_id, kind, key, version, data) \
         values ({}, 'collection', 'CRLT2222', {version}, '{stored}')",
        Scope::Personal.id()
    ));
    let expected =
        json!({"key": "CRLT2222", "name": "Old", "parentCollection": false, "relations": {}});

    let (_, read) = caller.read(&format!("{collections}/CRLT2222")).await;
    assert_eq!(without(&read, "version"), expected, "{read}");
    let listed = caller
        .expect(Method::GET, &collections, None, None, StatusCode::OK)
        .await
        .response
        .json();
    let entry = listed
        .as_array()
        .expect("a collection listing")
        .iter()
        .find(|entry| entry["key"] == "CRLT2222")
        .unwrap_or_else(|| panic!("CRLT2222 listed: {listed}"));
    assert_eq!(without(&entry["data"], "version"), expected, "{entry}");
    let row = listing.server.sql(&format!(
        "select data from object where library_id = {} and kind = 'collection' and key = 'CRLT2222'",
        Scope::Personal.id()
    ));
    assert_eq!(
        serde_json::from_str::<Value>(&row).expect("stored data is JSON"),
        stored
    );

    let (_, report) = caller
        .report(
            Method::POST,
            &collections,
            &json!([{"key": "CRLT2222", "name": "Renamed"}]),
            Some(version),
        )
        .await;
    assert_eq!(
        without(&report["successful"]["0"]["data"], "version"),
        with(&expected, json!({"name": "Renamed"})),
        "{report}"
    );
}

#[tokio::test]
async fn collection_and_search_names_are_stored_composed() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let decomposed = " \u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af} Cafe\u{301}\n";
    let composed = "\u{d55c}\u{ae00} Caf\u{e9}";
    let condition = json!({"conditions": [{"condition": "tag", "operator": "is", "value": "x"}]});
    for (path, keys, fields) in [
        ("/collections", ["CNFD2222", "CNFC2222"], json!({})),
        ("/searches", ["SNFD2222", "SNFC2222"], condition),
    ] {
        let objects = library.path(path);
        let body = json!([
            with(&fields, json!({"key": keys[0], "name": decomposed})),
            with(&fields, json!({"key": keys[1], "name": composed})),
        ]);
        let version = caller.current(library).await;
        let (_, report) = caller
            .report(Method::POST, &objects, &body, Some(version))
            .await;
        assert_eq!(report["failed"], json!({}), "{report}");
        for (index, key) in keys.iter().enumerate() {
            let written = &report["successful"][index.to_string()]["data"];
            let (_, read) = caller.read(&format!("{objects}/{key}")).await;
            assert_eq!(written["name"], composed, "{key}: {report}");
            assert_eq!(read["name"], composed, "{key}: {read}");
        }
    }
}

#[tokio::test]
async fn item_values_are_trimmed_and_cleared_as_the_dataserver_stores_them() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    let body = json!([
        {
            "key": "DFTR2222", "itemType": "book", "title": " \tTrimmed\n", "series": null,
            "place": false, "extra": "\u{b}", "caseName": "",
            "tags": [{"tag": 7, "type": "1"}, {"tag": " padded\t"}, {"tag": "  "}]
        },
        {
            "key": "DFPF2223", "itemType": "attachment", "linkMode": "imported_file",
            "contentType": "application/pdf"
        },
        {"key": "DFIK2222", "itemType": "annotation", "annotationType": "ink", "parentItem": "DFPF2223"}
    ]);
    let version = caller.current(library).await;
    let (_, report) = caller
        .report(Method::POST, &items, &body, Some(version))
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    let expected = [
        (
            "DFTR2222",
            json!({
                "title": "Trimmed", "series": "", "place": "", "extra": "",
                "tags": [{"tag": "7", "type": 1}, {"tag": "padded"}]
            }),
        ),
        ("DFIK2222", json!({"annotationColor": "#ffd400"})),
    ];
    for (index, (key, fields)) in expected.iter().enumerate() {
        let written = &report["successful"][[0, 2][index].to_string()]["data"];
        let (_, read) = caller.read(&format!("{items}/{key}")).await;
        for (field, value) in fields.as_object().expect("expected fields") {
            assert_eq!(&written[field], value, "{key} {field}: {report}");
            assert_eq!(&read[field], value, "{key} {field}: {read}");
        }
    }
    let (_, read) = caller.read(&format!("{items}/DFTR2222")).await;
    assert!(read.get("caseName").is_none(), "{read}");
    let item = format!("{items}/DFTR2222");
    let (current, _) = caller.read(&item).await;
    caller
        .expect(
            Method::PATCH,
            &item,
            Some(&json!({"title": null, "publisher": "  Press  ", "court": ""})),
            Some(current),
            StatusCode::NO_CONTENT,
        )
        .await;
    let (_, read) = caller.read(&item).await;
    assert_eq!(read["title"], "", "{read}");
    assert_eq!(read["publisher"], "Press", "{read}");
    assert!(read.get("court").is_none(), "{read}");
}

#[tokio::test]
async fn data_field_numbers_and_booleans_are_stored_as_the_dataserver_stores_them() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    let body = json!([{
        "key": "NUMBK222", "itemType": "book", "volume": 5, "numPages": 0, "edition": true,
        "series": false, "accessDate": "2020-01-02\n"
    }]);
    let version = caller.current(library).await;
    let (_, report) = caller
        .report(Method::POST, &items, &body, Some(version))
        .await;
    let expected = json!({
        "volume": "5", "numPages": "0", "edition": "1", "series": "", "accessDate": "2020-01-02"
    });
    let written = &report["successful"]["0"]["data"];
    let (_, read) = caller.read(&format!("{items}/NUMBK222")).await;
    for (field, value) in expected.as_object().expect("expected fields") {
        assert_eq!(&written[field], value, "{field}: {report}");
        assert_eq!(&read[field], value, "{field}: {read}");
    }
}

#[tokio::test]
async fn access_dates_creators_and_relations_are_stored_as_the_dataserver_stores_them() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let library = Scope::Personal.library();
    let items = library.path("/items");
    let related = "http://zotero.org/users/1/items/ABCD2345";
    let body = json!([
        {"key": "ACNW2222", "itemType": "webpage", "accessDate": "CURRENT_TIMESTAMP"},
        {"key": "ACTR2222", "itemType": "webpage", "accessDate": true},
        {"key": "ACZF2222", "itemType": "book", "accessDate": "2014-02-01T03:23:45+02:00"},
        {"key": "ACSQ2222", "itemType": "book", "accessDate": "2020-01-02 03:04:05"},
        {
            "key": "ACTP2222", "itemType": "book",
            "creators": [{"creatorType": "author", "firstName": "", "lastName": ""}]
        },
        {
            "key": "ACCR2222", "itemType": "book",
            "creators": [
                {"lastName": " Lovelace\u{a0}", "firstName": "\tAda ", "creatorType": "author"},
                {"creatorType": "editor", "name": "\u{a0}"},
                {"creatorType": "editor", "name": "Dropped"}
            ]
        },
        {
            "key": "ACRL2222", "itemType": "book",
            "relations": {"dc:relation": [related, related], "owl:sameAs": [], "dc:replaces": 5}
        }
    ]);
    let version = caller.current(library).await;
    let (_, report) = caller
        .report(Method::POST, &items, &body, Some(version))
        .await;
    assert_eq!(report["failed"], json!({}), "{report}");
    let now = report["successful"]["0"]["data"]["dateAdded"].clone();
    assert!(now.is_string(), "{report}");
    let expected = [
        ("ACNW2222", "accessDate", now.clone()),
        ("ACTR2222", "accessDate", now),
        ("ACZF2222", "accessDate", json!("2014-02-01T01:23:45Z")),
        ("ACSQ2222", "accessDate", json!("2020-01-02T03:04:05Z")),
        ("ACTP2222", "creators", json!([])),
        (
            "ACCR2222",
            "creators",
            json!([{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}]),
        ),
        (
            "ACRL2222",
            "relations",
            json!({"dc:relation": related, "dc:replaces": "5"}),
        ),
    ];
    for (index, (key, field, value)) in expected.iter().enumerate() {
        let written = &report["successful"][index.to_string()]["data"];
        let (_, read) = caller.read(&format!("{items}/{key}")).await;
        assert_eq!(&written[field], value, "{key} {field}: {report}");
        assert_eq!(&read[field], value, "{key} {field}: {read}");
    }
}

#[tokio::test]
async fn linked_files_are_refused_in_group_libraries() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    let body = json!([{
        "key": "LNKFL222", "itemType": "attachment", "linkMode": "linked_file",
        "contentType": "text/plain", "path": "attachments:a.txt"
    }]);
    for (scope, failed) in [
        (Scope::Personal, json!({})),
        (
            Scope::PrivateGroup,
            json!({"0": {
                "key": "LNKFL222", "code": 400,
                "message": "Linked files can only be added to user libraries"
            }}),
        ),
    ] {
        let library = scope.library();
        let items = library.path("/items");
        let version = caller.current(library).await;
        let (after, report) = caller
            .report(Method::POST, &items, &body, Some(version))
            .await;
        assert_eq!(report["failed"], failed, "{report}");
        assert_eq!(
            after == version,
            matches!(scope, Scope::PrivateGroup),
            "{report}"
        );
    }
}

#[tokio::test]
async fn invalid_item_dates_leave_the_item_and_library_unchanged() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        write_all(
            &caller,
            library,
            "items",
            &[("DATE2222", json!({"itemType": "book", "title": "Original"}))],
        )
        .await;
        let path = library.path("/items/DATE2222");
        let original = caller.read(&path).await;
        let version = caller.current(library).await;
        for field in ["dateAdded", "dateModified"] {
            for value in [json!(""), Value::Null, json!("2024-03-02"), json!(42)] {
                let body = json!({"title": "Rejected", (field): value});
                let rejected = caller
                    .expect(
                        Method::PATCH,
                        &path,
                        Some(&body),
                        Some(original.0),
                        StatusCode::BAD_REQUEST,
                    )
                    .await;
                assert!(rejected.response.json()["error"]
                    .as_str()
                    .unwrap()
                    .contains(field));
            }
        }
        assert_eq!(caller.read(&path).await, original);
        assert_eq!(caller.current(library).await, version);
    }
}

#[tokio::test]
async fn item_date_batches_reject_invalid_entries_and_return_utc() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let before = caller.current(library).await;
        let batch = json!([
            {"key": "DATE2222", "itemType": "book", "dateAdded": ""},
            {"key": "DATE2223", "itemType": "book", "dateAdded": null},
            {"key": "DATE2224", "itemType": "book", "dateModified": ""},
            {"key": "DATE2225", "itemType": "book", "dateModified": null},
            {"key": "DATE2226", "itemType": "book", "dateAdded": "2024-03-01 23:00:00", "dateModified": "2024-03-01T22:30:00-0400"}
        ]);
        let (next, report) = caller
            .report(Method::POST, &items, &batch, Some(before))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"0": 400, "1": 400, "2": 400, "3": 400}),
            "{report}"
        );
        assert_eq!(
            report["failed"]["0"]["message"],
            "'dateAdded' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format ()"
        );
        assert_eq!(next, before + 1);
        let data = &report["successful"]["4"]["data"];
        assert_eq!(data["dateAdded"], "2024-03-01T23:00:00Z");
        assert_eq!(data["dateModified"], "2024-03-02T02:30:00Z");
        let path = format!("{items}/DATE2226");
        assert_eq!(caller.read(&path).await.1, *data);
        let patch = json!({"dateModified": "2024-03-02T11:30:00+09:00"});
        changed(
            &caller,
            &path,
            Method::PATCH,
            Some(next),
            Some(&patch),
            Some(next),
        )
        .await;
        assert_eq!(caller.read(&path).await.1, *data);
    }
}

#[tokio::test]
async fn child_collection_refusals_leave_the_item_unchanged() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        seed_child_note(&caller, library).await;
        let items = library.path("/items");
        let note = format!("{items}/NTCH2222");
        let original = caller.read(&note).await;
        assert_eq!(original.1["parentItem"], "BKRT2222");
        assert!(original.1.get("collections").is_none());
        let version = caller.current(library).await;
        let assignment = json!({"parentItem": "BKRT2222", "collections": ["CLCT2222"]});
        let rejected = caller
            .expect(
                Method::PATCH,
                &note,
                Some(&assignment),
                Some(original.0),
                StatusCode::BAD_REQUEST,
            )
            .await;
        let message = "Child items cannot be assigned to collections";
        assert_eq!(rejected.response.json()["error"], message);
        assert_eq!(caller.current(library).await, version);
        assert_eq!(caller.read(&note).await, original);

        let batch = json!([
            with(&assignment, json!({"key": "NTCH2222", "note": "Unexpected"})),
            with(&assignment, json!({"key": "FILE2222", "itemType": "attachment", "linkMode": "linked_url"})),
            {"key": "KEEP2222", "itemType": "book", "collections": ["CLCT2222"]}
        ]);
        let (next, report) = caller
            .report(Method::POST, &items, &batch, Some(version))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"0": 400, "1": 400}),
            "{report}"
        );
        assert_eq!(report["failed"]["1"]["message"], message);
        assert_eq!(report["successful"]["2"]["key"], "KEEP2222");
        assert_eq!(next, version + 1);
        assert_eq!(caller.read(&note).await, original);
        caller
            .expect(
                Method::GET,
                &format!("{items}/FILE2222"),
                None,
                None,
                StatusCode::NOT_FOUND,
            )
            .await;
    }
}

#[tokio::test]
async fn child_collection_updates_can_make_an_item_top_level() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        seed_child_note(&caller, library).await;
        let note = library.path("/items/NTCH2222");
        let patch = async |version, fields: Value| {
            changed(
                &caller,
                &note,
                Method::PATCH,
                Some(version),
                Some(&fields),
                None,
            )
            .await
        };
        let (version, _) = caller.read(&note).await;
        patch(version, json!({"collections": []})).await;
        let (version, child) = caller.read(&note).await;
        assert_eq!(child["parentItem"], "BKRT2222");
        assert!(child.get("collections").is_none());
        patch(version, json!({"collections": ["CLCT2222"]})).await;
        let (promoted, data) = caller.read(&note).await;
        assert_eq!(data["collections"], json!(["CLCT2222"]));
        assert!(data.get("parentItem").is_none());
        assert!(promoted > version);

        patch(promoted, json!({"parentItem": "BKRT2222"})).await;
        let (restored, child) = caller.read(&note).await;
        assert_eq!(child["parentItem"], "BKRT2222");
        assert!(child.get("collections").is_none());
        patch(
            restored,
            json!({"parentItem": null, "collections": ["CLCT2222"]}),
        )
        .await;
        let (_, data) = caller.read(&note).await;
        assert_eq!(data["collections"], json!(["CLCT2222"]));
        assert!(data.get("parentItem").is_none());
    }
}

#[tokio::test]
async fn child_collection_batches_respect_required_parents() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        seed_child_note(&caller, library).await;
        write_all(
            &caller,
            library,
            "items",
            &[
                (
                    "FILE2222",
                    json!({
                        "itemType": "attachment", "linkMode": "imported_file",
                        "contentType": "application/pdf", "parentItem": "BKRT2222"
                    }),
                ),
                (
                    "ANNT2222",
                    json!({"itemType": "annotation", "annotationType": "highlight", "parentItem": "FILE2222"}),
                ),
                ("IMAG2222", image_attachment("IMAG2222", "NTCH2222")),
            ],
        )
        .await;
        let items = library.path("/items");
        let version = caller.current(library).await;
        let image = format!("{items}/IMAG2222");
        let original = caller.read(&image).await;
        let batch = json!([
            {"key": "NTCH2222", "parentItem": false, "collections": ["CLCT2222"]},
            {"key": "FILE2222", "collections": ["CLCT2222"]},
            {"key": "ANNT2222", "collections": ["CLCT2222"]},
            {"key": "IMAG2222", "collections": ["CLCT2222"]},
            {"key": "IMAG2222", "linkMode": "imported_file", "collections": ["CLCT2222"]}
        ]);
        let (next, report) = caller
            .report(Method::POST, &items, &batch, Some(version))
            .await;
        assert_eq!(
            codes(&report["failed"]),
            json!({"2": 400, "3": 400, "4": 400}),
            "{report}"
        );
        assert_eq!(
            report["failed"]["2"]["message"],
            "Annotation must have a parent item"
        );
        assert_eq!(
            report["failed"]["3"]["message"],
            "Cannot change parent item of embedded-image attachment"
        );
        assert_eq!(
            report["failed"]["4"]["message"],
            "Cannot change attachment linkMode"
        );
        assert_eq!(next, version + 2);
        for key in ["NTCH2222", "FILE2222"] {
            let (_, data) = caller.read(&format!("{items}/{key}")).await;
            assert_eq!(data["collections"], json!(["CLCT2222"]));
            assert!(data.get("parentItem").is_none());
        }
        assert_eq!(caller.read(&image).await, original);
        let (_, annotation) = caller.read(&format!("{items}/ANNT2222")).await;
        assert_eq!(annotation["parentItem"], "FILE2222");
        assert!(annotation.get("collections").is_none());
    }
}

fn sorted(keys: &Value) -> Vec<String> {
    let mut keys: Vec<String> = keys
        .as_array()
        .expect("key list")
        .iter()
        .map(|key| key.as_str().expect("key").to_owned())
        .collect();
    keys.sort_unstable();
    keys
}

#[tokio::test]
async fn equivalent_manual_tags_keep_item_dates_and_versions() {
    let listing = listing_server().await;
    let caller = Caller::new(&listing.server, &listing.key);
    for scope in Scope::BOTH {
        let library = scope.library();
        let items = library.path("/items");
        let path = format!("{items}/TAGMAN22");
        let old = "2024-01-01T00:00:00Z";
        let manual = json!([{"tag": "frost"}]);
        let explicit = json!([{"tag": "frost", "type": 0}]);
        write_all(
            &caller,
            library,
            "items",
            &[(
                "TAGMAN22",
                json!({"itemType": "book", "tags": manual, "dateModified": old}),
            )],
        )
        .await;
        let original = caller.read(&path).await;
        assert_eq!(original.1["tags"], manual);
        let mut unchanged = empty_report();
        unchanged["unchanged"] = json!({"0": "TAGMAN22"});
        for (stored, sent) in [(&manual, &explicit), (&explicit, &manual)] {
            listing.server.sql(&format!(
                "update object set data = jsonb_set(data, '{{tags}}', '{stored}'::jsonb)
                 where library_id = {} and kind = 'item' and key = 'TAGMAN22'",
                scope.id()
            ));
            let start = caller.current(library).await;
            let batch = json!([{"key": "TAGMAN22", "tags": sent}]);
            let (next, report) = caller
                .report(Method::POST, &items, &batch, Some(start))
                .await;
            assert_eq!(report, unchanged);
            assert_eq!(next, start + 1);
            assert_eq!(caller.read(&path).await, original);
            let patch = json!({"tags": sent});
            changed(
                &caller,
                &path,
                Method::PATCH,
                Some(original.0),
                Some(&patch),
                Some(next),
            )
            .await;
            assert_eq!(caller.current(library).await, next + 1);
            assert_eq!(caller.read(&path).await, original);
        }
        let before = caller.current(library).await;
        let automatic = json!([{"tag": "frost", "type": 1}]);
        let patch = json!({"tags": automatic});
        changed(
            &caller,
            &path,
            Method::PATCH,
            Some(original.0),
            Some(&patch),
            Some(before + 1),
        )
        .await;
        let (version, data) = caller.read(&path).await;
        assert_eq!(version, before + 1);
        assert_eq!(data["tags"], automatic);
        assert_ne!(data["dateModified"], old);
        let patch = json!({"tags": explicit});
        changed(
            &caller,
            &path,
            Method::PATCH,
            Some(version),
            Some(&patch),
            Some(version + 1),
        )
        .await;
        assert_eq!(caller.read(&path).await.1["tags"], manual);
    }
}

#[tokio::test]
async fn hierarchy_delete_enforces_grants_and_cleans_descendants_in_one_version() {
    let services = Services::shared().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = Server::start(
        services,
        ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            ..ServerConfig::new(Keys::None)
        },
    )
    .await
    .expect("server starts behind the storage relay");
    let server = &server;
    let caller = Caller::new(server, &seed_listing(server));
    let bob_token = ApiToken::new("bob-writer-key");
    let no_notes_token = ApiToken::new("bob-no-notes-writer");
    bob(
        server,
        &[
            BobKey {
                id: 7202,
                token: &bob_token,
                notes: true,
                files: true,
            },
            BobKey {
                id: 7203,
                token: &no_notes_token,
                notes: false,
                files: false,
            },
        ],
    );
    let bob_caller = Caller::new(server, &bob_token);
    let no_notes = Caller::new(server, &no_notes_token);
    let group_id = Scope::PrivateGroup.id();
    server.sql(&format!(
        "create function reject_hierarchy_delete() returns trigger language plpgsql as
         $$ begin raise exception 'test descendant rollback'; end $$;
         create trigger reject_hierarchy_delete before insert on deletion for each row
         when (new.library_id = {group_id} and new.key = 'HZNT2222')
         execute function reject_hierarchy_delete()"
    ));
    let personal = Library::User(BOB);
    let group = Scope::PrivateGroup.library();
    let fixture_personal = Scope::Personal.library();
    let objects = [
        ("HRT22222", json!({"itemType": "book", "title": "Parent"})),
        (
            "HZNT2222",
            json!({"itemType": "note", "note": "Child", "parentItem": "HRT22222"}),
        ),
        (
            "HATT2222",
            json!({
                "itemType": "attachment", "linkMode": "imported_file",
                "contentType": "application/pdf", "parentItem": "HRT22222"
            }),
        ),
        (
            "HANN2222",
            json!({"itemType": "annotation", "annotationType": "highlight", "parentItem": "HATT2222"}),
        ),
        (
            "HDIR2222",
            json!({"itemType": "attachment", "linkMode": "linked_url", "parentItem": "HRT22222"}),
        ),
    ];
    let object_keys: Vec<String> = {
        let mut keys: Vec<String> = objects.iter().map(|(key, _)| (*key).to_owned()).collect();
        keys.sort_unstable();
        keys
    };
    let item = |library: Library, key: &str| library.path(&format!("/items/{key}"));
    let get = |caller: &Caller, path: String, status: StatusCode| {
        let caller = caller.clone();
        async move { caller.expect(Method::GET, &path, None, None, status).await }
    };

    write_all(&bob_caller, personal, "items", &objects).await;
    let guard = bob_caller.current(personal).await;
    bob_caller
        .expect(
            Method::POST,
            &personal.path("/settings"),
            Some(&json!({
                "lastPageIndex_u_HATT2222": {"value": 2},
                "lastPageIndex_u_HDIR2222": {"value": 3},
                "lastPageIndex_g303_HATT2222": {"value": 4},
            })),
            Some(guard),
            StatusCode::NO_CONTENT,
        )
        .await;
    let personal_before = bob_caller.current(personal).await;
    no_notes
        .expect(
            Method::DELETE,
            &item(personal, "HRT22222"),
            None,
            Some(personal_before),
            StatusCode::FORBIDDEN,
        )
        .await;
    no_notes
        .expect(
            Method::DELETE,
            &personal.path("/items?itemKey=HRT22222,HZNT2222"),
            None,
            Some(personal_before),
            StatusCode::FORBIDDEN,
        )
        .await;
    assert_eq!(bob_caller.current(personal).await, personal_before);
    assert_eq!(
        bob_caller.deleted(personal, personal_before).await["items"],
        json!([])
    );
    for (key, _) in &objects {
        get(&bob_caller, item(personal, key), StatusCode::OK).await;
    }

    write_all(&caller, group, "items", &objects).await;
    write_all(&caller, fixture_personal, "items", &objects[..2]).await;
    let fixture_root = item(fixture_personal, "HRT22222");
    let fixture_version = caller.read(&fixture_root).await.0;
    caller
        .expect(
            Method::DELETE,
            &fixture_root,
            None,
            Some(fixture_version),
            StatusCode::NO_CONTENT,
        )
        .await;
    get(
        &caller,
        item(fixture_personal, "HZNT2222"),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(
        sorted(&caller.deleted(fixture_personal, fixture_version).await["items"]),
        ["HRT22222", "HZNT2222"]
    );
    get(&caller, item(group, "HZNT2222"), StatusCode::OK).await;
    write_all(&caller, fixture_personal, "items", &objects[..1]).await;

    let root = item(group, "HRT22222");
    let file = format!("{}/file", item(group, "HATT2222"));
    let fulltext = format!("{}/fulltext", item(group, "HATT2222"));
    let object_version = caller.read(&root).await.0;
    let body = b"hierarchy bytes";
    let token = upload(&caller, &file, body, None).await;
    let registered = register(&caller, &file, &token).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let served = location(&caller, &file).await;
    assert_eq!(download(&caller.api, &served).await, body);
    caller
        .expect(
            Method::PUT,
            &fulltext,
            Some(&json!({"content": "hierarchy text"})),
            None,
            StatusCode::NO_CONTENT,
        )
        .await;
    let before = caller.current(group).await;
    caller
        .expect(
            Method::DELETE,
            &root,
            None,
            Some(object_version),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
        .await;
    assert_eq!(caller.current(group).await, before);
    assert_eq!(caller.deleted(group, before).await["items"], json!([]));
    location(&caller, &file).await;
    let text = get(&caller, fulltext.clone(), StatusCode::OK)
        .await
        .response
        .json();
    assert_eq!(text["content"], "hierarchy text");
    for (key, _) in &objects {
        get(&caller, item(group, key), StatusCode::OK).await;
    }

    let blob = server.sql(&format!(
        "select blob_key from file where library_id = {group_id} and item_key = 'HATT2222'"
    ));
    assert!(!blob.is_empty());
    let retirement = |blob: &str| {
        server.sql(&format!(
            "select coalesce(string_agg(case when mark is null then 'queued' else 'marked' end, ','), '') \
             from blob_retirements where blob_key = '{blob}'"
        ))
    };
    assert_eq!(retirement(&blob), "");
    server.sql("drop trigger reject_hierarchy_delete on deletion");

    let mut holder = Holder::begin(
        server,
        &format!("select id from library where id = {group_id} for update"),
    );
    let denied = {
        let (caller, root) = (caller.clone(), root.clone());
        tokio::spawn(async move {
            caller
                .send(
                    Method::DELETE,
                    &root,
                    None,
                    Some(&object_version.to_string()),
                )
                .await
                .response
        })
    };
    blocked_by(server, holder.pid, &[&denied]).await;
    holder.run(&format!(
        "update groups set file_editing = 'none' where id = {GROUP}"
    ));
    holder.commit();
    let denied = denied.await.expect("delete task");
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    caller
        .expect(
            Method::DELETE,
            &group.path("/items?itemKey=HRT22222,HZNT2222"),
            None,
            Some(before),
            StatusCode::FORBIDDEN,
        )
        .await;
    assert_eq!(caller.current(group).await, before);
    assert_eq!(caller.deleted(group, before).await["items"], json!([]));
    location(&caller, &file).await;
    file_editing(server, "members");
    let replacement = upload(&caller, &file, b"concurrent replacement", Some(body)).await;
    let staged = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
        seed::sha256_hex(replacement.as_bytes())
    ));
    relay.hold(Stage::Head, &staged);
    let registration = {
        let (caller, file) = (caller.clone(), file.clone());
        tokio::spawn(async move { register(&caller, &file, &replacement).await })
    };
    relay
        .wait_for(&Event::Held {
            stage: Stage::Head,
            key: staged.clone(),
            bytes: 0,
        })
        .await;

    let holder = Holder::begin(
        server,
        &format!(
            "select key from object where library_id = {group_id} and kind = 'item'
             and key = 'HATT2222' for update"
        ),
    );
    let deleted = {
        let (caller, root) = (caller.clone(), root.clone());
        tokio::spawn(async move {
            caller
                .send(
                    Method::DELETE,
                    &root,
                    None,
                    Some(&object_version.to_string()),
                )
                .await
                .response
        })
    };
    let delete_pid = blocked_by(server, holder.pid, &[&deleted, &registration]).await;
    relay.release(Stage::Head, &staged);
    queued_behind(server, delete_pid, &[&registration]).await;
    assert_eq!(
        server.sql(&format!(
            "select state from pending_uploads where blob_key = '{staged}'"
        )),
        "uploaded"
    );
    holder.commit();
    let deleted = deleted.await.expect("delete task");
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(
        deleted.version().map(|version| version.get()),
        Ok(before + 1)
    );
    let registration = registration.await.expect("registration task");
    assert_eq!(
        registration.status,
        StatusCode::CONFLICT,
        "{registration:?}"
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from fulltext where library_id = {group_id} and item_key = 'HATT2222'"
        )),
        "0"
    );
    assert_eq!(retirement(&blob), "queued");
    let key_list = object_keys
        .iter()
        .map(|key| format!("'{key}'"))
        .collect::<Vec<_>>()
        .join(",");
    assert_eq!(
        server.sql(&format!(
            "select string_agg(distinct version::text, ',') from deletion
             where library_id = {group_id} and kind = 'item' and key in ({key_list})"
        )),
        (before + 1).to_string()
    );

    for (key, _) in &objects {
        get(&caller, item(group, key), StatusCode::NOT_FOUND).await;
    }
    assert_eq!(
        sorted(&caller.deleted(group, before).await["items"]),
        object_keys
    );
    assert_eq!(caller.deleted(group, before + 1).await["items"], json!([]));
    let changes = get(
        &caller,
        group.path(&format!("/fulltext?since={}", before - 1)),
        StatusCode::OK,
    )
    .await
    .response
    .json();
    assert_eq!(changes, json!({}));
    get(&caller, file.clone(), StatusCode::NOT_FOUND).await;
    assert_eq!(download(&caller.api, &served).await, body);
    get(&caller, fixture_root.clone(), StatusCode::OK).await;

    let person_before = bob_caller.current(personal).await;
    for (key, _) in &objects {
        get(&bob_caller, item(personal, key), StatusCode::OK).await;
    }
    let removed = bob_caller
        .expect(
            Method::DELETE,
            &personal.path("/items?itemKey=HRT22222,HZNT2222,HABSENT2"),
            None,
            Some(person_before),
            StatusCode::NO_CONTENT,
        )
        .await;
    assert_eq!(removed.version, Some(person_before + 1));
    let person_deleted = bob_caller.deleted(personal, person_before).await;
    assert_eq!(sorted(&person_deleted["items"]), object_keys);
    assert_eq!(person_deleted["settings"], json!([]));
    let settings = get(&bob_caller, personal.path("/settings"), StatusCode::OK)
        .await
        .response
        .json();
    assert!(
        settings.get("lastPageIndex_u_HATT2222").is_none(),
        "{settings}"
    );
    assert_eq!(settings["lastPageIndex_u_HDIR2222"]["value"], 3);
    assert_eq!(settings["lastPageIndex_g303_HATT2222"]["value"], 4);

    let collections = [
        ("HCLL2222", json!({"name": "Parent"})),
        (
            "HSUB2222",
            json!({"name": "Child", "parentCollection": "HCLL2222"}),
        ),
        (
            "HLEAF222",
            json!({"name": "Grandchild", "parentCollection": "HSUB2222"}),
        ),
        ("HKEEP222", json!({"name": "Keep"})),
    ];
    let member = [(
        "HMEM2222",
        json!({"itemType": "book", "title": "Keep", "collections": ["HSUB2222", "HKEEP222", "HCLL2222"]}),
    )];
    for library in [group, fixture_personal] {
        write_all(&caller, library, "collections", &collections).await;
        write_all(&caller, library, "items", &member).await;
    }
    let unrelated = get(&caller, item(fixture_personal, "HMEM2222"), StatusCode::OK)
        .await
        .response
        .body;
    for (single, library) in [(true, group), (false, fixture_personal)] {
        let before = caller.current(library).await;
        let url = library.path("/collections");
        let path = if single {
            format!("{url}/HCLL2222")
        } else {
            format!("{url}?collectionKey=HCLL2222,HSUB2222")
        };
        let removed = caller
            .expect(
                Method::DELETE,
                &path,
                None,
                Some(before),
                StatusCode::NO_CONTENT,
            )
            .await;
        assert_eq!(removed.version, Some(before + 1));
        for key in ["HCLL2222", "HSUB2222", "HLEAF222"] {
            get(&caller, format!("{url}/{key}"), StatusCode::NOT_FOUND).await;
        }
        get(&caller, format!("{url}/HKEEP222"), StatusCode::OK).await;
        let (_, data) = caller.read(&item(library, "HMEM2222")).await;
        assert_eq!(data["collections"], json!(["HKEEP222"]), "{data}");
        assert_eq!(data["version"], before + 1, "{data}");
        let feed = caller.deleted(library, before).await;
        assert_eq!(
            sorted(&feed["collections"]),
            ["HCLL2222", "HLEAF222", "HSUB2222"]
        );
        assert_eq!(feed["items"], json!([]));
        if single {
            let now = get(&caller, item(fixture_personal, "HMEM2222"), StatusCode::OK).await;
            assert_eq!(now.response.body, unrelated);
            get(
                &caller,
                fixture_personal.path("/collections/HLEAF222"),
                StatusCode::OK,
            )
            .await;
        }
    }
}
