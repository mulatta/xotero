use std::collections::BTreeSet;

use reqwest::{Method, StatusCode};
use serde_json::{json, Map, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::{listing_server, Scope};
use crate::support::ids::{ApiToken, Library};
use crate::support::login::web_session;
use crate::support::seed::{key_auth_server, BOB, GROUP, GROUP_LIBRARY};
use crate::support::server::{OIDC_ISSUER, OIDC_SUBJECT};

struct Caller {
    api: Api,
    key: ApiToken,
    library: Library,
}

impl Caller {
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        guard: Option<i64>,
    ) -> Response {
        let mut request = self
            .api
            .request(method, &self.library.path(path))
            .key(&self.key);
        if let Some(version) = guard {
            request = request.header("If-Unmodified-Since-Version", &version.to_string());
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        request.send().await
    }

    async fn post(&self, body: Value) -> Value {
        let response = self
            .send(Method::POST, "/collections", Some(&body), None)
            .await;
        assert_eq!(response.status, StatusCode::OK, "{body}: {response:?}");
        response.json()
    }

    async fn collection(&self, key: &str) -> Option<Value> {
        let response = self
            .send(Method::GET, &format!("/collections/{key}"), None, None)
            .await;
        match response.status {
            StatusCode::OK => Some(response.json()["data"].clone()),
            StatusCode::NOT_FOUND => None,
            status => panic!("GET collection {key}: {status}: {response:?}"),
        }
    }

    async fn keys(&self, path: &str) -> BTreeSet<String> {
        let response = self
            .send(
                Method::GET,
                &format!("{path}?format=keys&limit=100"),
                None,
                None,
            )
            .await;
        assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
        String::from_utf8(response.body)
            .expect("keys listing is text")
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    async fn hidden_from_tree(&self) -> BTreeSet<String> {
        let stored = self.keys("/collections").await;
        let mut reached = BTreeSet::new();
        let mut frontier: Vec<String> = self.keys("/collections/top").await.into_iter().collect();
        while let Some(key) = frontier.pop() {
            if reached.insert(key.clone()) {
                frontier.extend(self.keys(&format!("/collections/{key}/collections")).await);
            }
        }
        stored.difference(&reached).cloned().collect()
    }
}

async fn callers() -> (crate::support::fixtures::Listing, Vec<(Scope, Caller)>) {
    let listing = listing_server().await;
    let callers = Scope::BOTH
        .into_iter()
        .map(|scope| {
            (
                scope,
                Caller {
                    api: listing.server.api(),
                    key: listing.key.clone(),
                    library: scope.library(),
                },
            )
        })
        .collect();
    (listing, callers)
}

fn failure(report: &Value, index: &str) -> Value {
    let failed = &report["failed"][index];
    json!({"code": failed["code"], "message": failed["message"]})
}

#[tokio::test]
async fn web_collection_writes_follow_the_live_group_role_and_library() {
    let (server, _) = key_auth_server().await;
    server.sql(&format!(
        "update external_identities set user_id = {BOB}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let web = |method, library: Library, suffix: &str| {
        let path = library.path(&format!("/collections{suffix}"));
        api.request(method, &format!("/xotero/web/api{path}"))
            .header("Origin", &origin)
            .header("Cookie", &cookies)
            .header("X-Xotero-CSRF", &csrf)
    };
    let group = Library::Group(GROUP);
    let personal = Library::User(BOB);
    let role = |name: &str| {
        server.sql(&format!(
            "update group_memberships set role = '{name}' where group_id = {GROUP} and user_id = {BOB}"
        ));
    };
    let create = |library, name: &str| {
        web(Method::POST, library, "")
            .json(&json!([{"key": "CLLN2222", "version": 0, "name": name}]))
            .send()
    };
    let collection = |library| web(Method::GET, library, "/CLLN2222").send();
    let remove = |library| web(Method::DELETE, library, "?collectionKey=CLLN2222");
    let private = create(personal, "Personal").await;
    assert_eq!(private.status, StatusCode::OK, "{private:?}");
    let before = collection(personal).await;
    assert_eq!(before.status, StatusCode::OK, "{before:?}");
    assert_eq!(create(group, "Shared").await.status, StatusCode::FORBIDDEN);
    role("admin");
    let created = create(group, "Shared").await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    assert_eq!(created.json()["success"]["0"], "CLLN2222");
    let version = created.version().expect("created collection version");
    let rename = || {
        web(Method::PATCH, group, "/CLLN2222")
            .unmodified_since(version)
            .json(&json!({"name": "Reading group"}))
            .send()
    };
    role("member");
    assert_eq!(rename().await.status, StatusCode::FORBIDDEN);
    assert_eq!(remove(group).send().await.status, StatusCode::FORBIDDEN);
    assert_eq!(collection(group).await.json()["data"]["name"], "Shared");
    assert_eq!(server.library_version(GROUP_LIBRARY), version);

    role("admin");
    let renamed = rename().await;
    assert_eq!(renamed.status, StatusCode::NO_CONTENT, "{renamed:?}");
    assert_eq!(
        collection(group).await.json()["data"]["name"],
        "Reading group"
    );
    let stale = remove(group).unmodified_since(version).send().await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    let current = renamed.version().expect("renamed collection version");
    assert_eq!(stale.version(), Ok(current));
    assert_eq!(server.library_version(GROUP_LIBRARY), current);
    let deleted = remove(group).send().await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(collection(group).await.status, StatusCode::NOT_FOUND);
    assert_eq!(collection(personal).await.json(), before.json());
    let personal_delete = remove(personal).send().await;
    assert_eq!(
        personal_delete.status,
        StatusCode::NO_CONTENT,
        "{personal_delete:?}"
    );
    assert_eq!(collection(personal).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        deleted.version().expect("deletion version"),
        server.library_version(GROUP_LIBRARY)
    );
}

#[tokio::test]
async fn collection_writes_refuse_a_parent_the_library_lacks() {
    let (_listing, callers) = callers().await;
    let mut observed_by_scope = Map::new();
    let mut expected_by_scope = Map::new();
    for (scope, caller) in &callers {
        let created = caller
            .post(json!([{"key": "STRAY222", "version": 0, "name": "Orphan", "parentCollection": "MISSNG22"}]))
            .await;
        let root = caller
            .post(json!([{"key": "TPRT2222", "version": 0, "name": "Root"}]))
            .await;
        let version = root["successful"]["0"]["version"]
            .as_i64()
            .expect("root version");
        let moved = caller
            .send(
                Method::PATCH,
                "/collections/TPRT2222",
                Some(&json!({"parentCollection": "MISSNG22"})),
                Some(version),
            )
            .await;
        let observed = json!({
            "create": failure(&created, "0"),
            "missing parent": created["failed"]["0"]["data"],
            "orphan stored": caller.collection("STRAY222").await.is_some(),
            "move status": moved.status.as_u16(),
            "root parent": caller.collection("TPRT2222").await.expect("root")["parentCollection"],
            "hidden from tree": caller.hidden_from_tree().await,
        });
        observed_by_scope.insert(scope.name().into(), observed);
        expected_by_scope.insert(
            scope.name().into(),
            json!({
                "create": {"code": 409, "message": "Parent collection MISSNG22 not found"},
                "missing parent": {"collection": "MISSNG22"},
                "orphan stored": false,
                "move status": 409,
                "root parent": false,
                "hidden from tree": [],
            }),
        );
    }
    assert_eq!(
        Value::Object(observed_by_scope),
        Value::Object(expected_by_scope)
    );
}

#[tokio::test]
async fn collection_writes_never_nest_a_collection_inside_itself() {
    let (_listing, callers) = callers().await;
    let mut observed_by_scope = Map::new();
    let mut expected_by_scope = Map::new();
    for (scope, caller) in &callers {
        let created = caller
            .post(json!([{"key": "SELF2222", "version": 0, "name": "Self", "parentCollection": "SELF2222"}]))
            .await;
        let pair = caller
            .post(json!([
                {"key": "UTER2222", "version": 0, "name": "Outer"},
                {"key": "INNER222", "version": 0, "name": "Inner", "parentCollection": "UTER2222"},
            ]))
            .await;
        assert_eq!(pair["failed"], json!({}), "{}: {pair}", scope.name());
        let outer = caller.collection("UTER2222").await.expect("outer");
        let into_itself = caller
            .send(
                Method::PATCH,
                "/collections/UTER2222",
                Some(&json!({"parentCollection": "UTER2222"})),
                Some(outer["version"].as_i64().expect("outer version")),
            )
            .await;
        let outer_after_self = caller.collection("UTER2222").await.expect("outer");
        let into_child = caller
            .post(json!([{
                "key": "UTER2222",
                "version": outer_after_self["version"],
                "parentCollection": "INNER222",
            }]))
            .await;
        let observed = json!({
            "create inside itself": failure(&created, "0"),
            "self stored": caller.collection("SELF2222").await.is_some(),
            "move into itself": into_itself.status.as_u16(),
            "parent after move into itself": outer_after_self["parentCollection"],
            "move into child": into_child["successful"]["0"]["data"]["parentCollection"],
            "child parent after move": caller.collection("INNER222").await.expect("inner")["parentCollection"],
            "hidden from tree": caller.hidden_from_tree().await,
        });
        observed_by_scope.insert(scope.name().into(), observed);
        expected_by_scope.insert(
            scope.name().into(),
            json!({
                    "create inside itself": {"code": 409, "message": "Parent collection SELF2222 not found"},
                    "self stored": false,
                    "move into itself": 400,
                    "parent after move into itself": false,
                    "move into child": "INNER222",
                    "child parent after move": false,
                    "hidden from tree": [],
                }),
        );
    }
    assert_eq!(
        Value::Object(observed_by_scope),
        Value::Object(expected_by_scope)
    );
}

#[tokio::test]
async fn collection_batch_refuses_a_child_listed_before_its_parent() {
    let (_listing, callers) = callers().await;
    let mut observed_by_scope = Map::new();
    let mut expected_by_scope = Map::new();
    for (scope, caller) in &callers {
        let parent_first = caller
            .post(json!([
                {"key": "FIRSTP22", "version": 0, "name": "Parent"},
                {"key": "FIRSTC22", "version": 0, "name": "Child", "parentCollection": "FIRSTP22"},
            ]))
            .await;
        assert_eq!(
            parent_first["failed"],
            json!({}),
            "{}: {parent_first}",
            scope.name()
        );
        assert_eq!(
            parent_first["successful"]["1"]["data"]["parentCollection"],
            "FIRSTP22",
            "{}",
            scope.name()
        );
        let child_first = caller
            .post(json!([
                {"key": "LATEC222", "version": 0, "name": "Child", "parentCollection": "LATEP222"},
                {"key": "LATEP222", "version": 0, "name": "Parent"},
            ]))
            .await;
        let observed = json!({
            "child": failure(&child_first, "0"),
            "parent saved": child_first["success"]["1"],
            "child stored": caller.collection("LATEC222").await.is_some(),
        });
        observed_by_scope.insert(scope.name().into(), observed);
        expected_by_scope.insert(
            scope.name().into(),
            json!({
                "child": {"code": 409, "message": "Parent collection LATEP222 not found"},
                "parent saved": "LATEP222",
                "child stored": false,
            }),
        );
    }
    assert_eq!(
        Value::Object(observed_by_scope),
        Value::Object(expected_by_scope)
    );
}

#[tokio::test]
async fn collection_writes_refuse_a_parent_that_is_not_a_key() {
    let (_listing, callers) = callers().await;
    let mut observed_by_scope = Map::new();
    let mut expected_by_scope = Map::new();
    for (scope, caller) in &callers {
        let created = caller
            .post(json!([
                {"key": "NUMBR222", "version": 0, "name": "Number", "parentCollection": 5},
                {"key": "TRUE2222", "version": 0, "name": "True", "parentCollection": true},
                {"key": "LIST2222", "version": 0, "name": "List", "parentCollection": ["NUMBR222"]},
                {"key": "FALSE222", "version": 0, "name": "False", "parentCollection": false},
                {"key": "NULL2222", "version": 0, "name": "Null", "parentCollection": null},
            ]))
            .await;
        let version = created["successful"]["3"]["version"]
            .as_i64()
            .expect("false parent version");
        let moved = caller
            .send(
                Method::PATCH,
                "/collections/FALSE222",
                Some(&json!({"parentCollection": 1})),
                Some(version),
            )
            .await;
        let observed = json!({
            "number": failure(&created, "0"),
            "true": failure(&created, "1"),
            "list": failure(&created, "2"),
            "saved": created["success"],
            "move status": moved.status.as_u16(),
            "parent after move": caller.collection("FALSE222").await.expect("false")["parentCollection"],
        });
        observed_by_scope.insert(scope.name().into(), observed);
        expected_by_scope.insert(
            scope.name().into(),
            json!({
                "number": {"code": 400, "message": "'parentCollection' must be a collection key or FALSE (integer)"},
                "true": {"code": 400, "message": "'parentCollection' must be a collection key or FALSE (boolean)"},
                "list": {"code": 400, "message": "'parentCollection' must be a collection key or FALSE (array)"},
                "saved": {"3": "FALSE222", "4": "NULL2222"},
                "move status": 400,
                "parent after move": false,
            }),
        );
    }
    assert_eq!(
        Value::Object(observed_by_scope),
        Value::Object(expected_by_scope)
    );
}

#[tokio::test]
async fn collection_move_into_a_descendant_lifts_that_descendant_first() {
    let (_listing, callers) = callers().await;
    let mut observed_by_scope = Map::new();
    let mut expected_by_scope = Map::new();
    for (scope, caller) in &callers {
        let tree = caller
            .post(json!([
                {"key": "LIFTA222", "version": 0, "name": "Outer"},
                {"key": "LIFTB222", "version": 0, "name": "Middle", "parentCollection": "LIFTA222"},
                {"key": "LIFTC222", "version": 0, "name": "Inner", "parentCollection": "LIFTB222"},
            ]))
            .await;
        assert_eq!(tree["failed"], json!({}), "{}: {tree}", scope.name());
        let outer = caller.collection("LIFTA222").await.expect("outer");
        let moved = caller
            .send(
                Method::PATCH,
                "/collections/LIFTA222",
                Some(&json!({"parentCollection": "LIFTC222"})),
                Some(outer["version"].as_i64().expect("outer version")),
            )
            .await;
        let moved_version: i64 = moved
            .header("Last-Modified-Version")
            .expect("move version")
            .parse()
            .expect("numeric version");
        let inner = caller.collection("LIFTC222").await.expect("inner");
        let parents = |data: &Value| {
            json!([
                data["parentCollection"],
                data["version"].as_i64() == Some(moved_version)
            ])
        };
        let observed = json!({
            "move status": moved.status.as_u16(),
            "outer": parents(&caller.collection("LIFTA222").await.expect("outer")),
            "middle": caller.collection("LIFTB222").await.expect("middle")["parentCollection"],
            "inner": parents(&inner),
            "hidden from tree": caller.hidden_from_tree().await,
        });
        observed_by_scope.insert(scope.name().into(), observed);
        expected_by_scope.insert(
            scope.name().into(),
            json!({
                "move status": 204,
                "outer": ["LIFTC222", true],
                "middle": "LIFTA222",
                "inner": [false, true],
                "hidden from tree": [],
            }),
        );
    }
    assert_eq!(
        Value::Object(observed_by_scope),
        Value::Object(expected_by_scope)
    );
}
