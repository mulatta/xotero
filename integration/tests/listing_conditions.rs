use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::Response;
use crate::support::fixtures::{listing_server, Scope};
use crate::support::ids::{ApiToken, LibraryVersion};
use crate::support::server::Server;

const PARENT: &str = "LCNDPA22";
const CHILD: &str = "LCNDCH22";
const FIRST: &str = "LCNDAA22";
const SECOND: &str = "LCNDBB22";

async fn post(server: &Server<'_>, key: &ApiToken, scope: Scope, endpoint: &str, rows: Value) {
    let response = server
        .api()
        .post(&scope.library().path(endpoint))
        .key(key)
        .json(&rows)
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{endpoint}: {response:?}");
    assert_eq!(
        response.json()["failed"],
        json!({}),
        "{endpoint}: {response:?}"
    );
}

async fn seed(server: &Server<'_>, key: &ApiToken, scope: Scope) -> LibraryVersion {
    post(
        server,
        key,
        scope,
        "/collections",
        json!([
            {"key": PARENT, "version": 0, "name": "Parent"},
            {"key": CHILD, "version": 0, "name": "Child", "parentCollection": PARENT},
            {"key": FIRST, "version": 0, "name": "First"},
            {"key": SECOND, "version": 0, "name": "Second"},
        ]),
    )
    .await;
    post(
        server,
        key,
        scope,
        "/searches",
        json!([
            {"key": FIRST, "version": 0, "name": "First", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]},
            {"key": SECOND, "version": 0, "name": "Second", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]},
        ]),
    )
    .await;
    post(
        server,
        key,
        scope,
        "/items",
        json!([
            {"key": FIRST, "version": 0, "itemType": "book", "tags": [{"tag": "condition"}]},
            {"key": SECOND, "version": 0, "itemType": "book"},
        ]),
    )
    .await;
    server.library_version(scope.id())
}

async fn get(
    server: &Server<'_>,
    key: &ApiToken,
    path: &str,
    modified_since: Option<LibraryVersion>,
) -> Response {
    let request = server.api().get(path).key(key);
    match modified_since {
        Some(version) => request.header("If-Modified-Since-Version", &version.to_string()),
        None => request,
    }
    .send()
    .await
}

fn listed(format: &str, response: &Response) -> Vec<String> {
    match format {
        "keys" => String::from_utf8_lossy(&response.body)
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect(),
        "versions" => match response.json() {
            Value::Object(map) => map.keys().cloned().collect(),
            other => panic!("versions is not an object: {other}"),
        },
        _ => match response.json() {
            Value::Array(entries) => entries
                .iter()
                .map(|entry| entry["key"].as_str().expect("key").to_owned())
                .collect(),
            other => panic!("json is not a list: {other}"),
        },
    }
}

#[tokio::test]
async fn multi_object_reads_answer_not_modified_for_an_unchanged_library() {
    let listing = listing_server().await;
    let (server, key) = (&listing.server, &listing.key);
    let mut gaps = Vec::new();
    for scope in Scope::BOTH {
        let current = seed(server, key, scope).await;
        let stale = LibraryVersion::new(current.get() - 1);
        let mut resources = vec![
            "/collections".to_owned(),
            "/collections/top".to_owned(),
            format!("/collections/{PARENT}/collections"),
            format!("/collections/{PARENT}/items"),
            format!("/collections/{PARENT}/items/top"),
            "/searches".to_owned(),
            "/items".to_owned(),
            "/items/top".to_owned(),
            "/items/trash".to_owned(),
            format!("/items/{FIRST}/children"),
            "/tags".to_owned(),
            "/items/tags".to_owned(),
            "/items/top/tags".to_owned(),
            "/items/trash/tags".to_owned(),
            format!("/collections/{PARENT}/items/tags"),
            format!("/collections/{PARENT}/items/top/tags"),
        ];
        if matches!(scope, Scope::Personal) {
            resources.extend([
                "/publications/items".to_owned(),
                "/publications/items/top".to_owned(),
                "/publications/items/tags".to_owned(),
            ]);
        }
        for resource in resources {
            for format in ["json", "keys", "versions"] {
                if resource.ends_with("/tags") && format != "json" {
                    continue;
                }
                let path = scope.library().path(&format!("{resource}?format={format}"));
                let response = get(server, key, &path, Some(stale)).await;
                assert_eq!(
                    response.status,
                    StatusCode::OK,
                    "{path} stale: {response:?}"
                );
                let response = get(server, key, &path, Some(current)).await;
                if (response.status, response.version()) != (StatusCode::NOT_MODIFIED, Ok(current))
                {
                    gaps.push(format!(
                        "{path} If-Modified-Since-Version {current}: {} {:?}",
                        response.status,
                        response.version()
                    ));
                }
            }
        }
    }
    assert!(gaps.is_empty(), "expected 304:\n{}", gaps.join("\n"));
}

#[tokio::test]
async fn collection_and_search_key_filters_hold_in_every_format() {
    let listing = listing_server().await;
    let (server, key) = (&listing.server, &listing.key);
    let mut gaps = Vec::new();
    for scope in Scope::BOTH {
        seed(server, key, scope).await;
        for (resource, param) in [
            ("/collections", "collectionKey"),
            ("/searches", "searchKey"),
        ] {
            for format in ["json", "keys", "versions"] {
                let path = scope
                    .library()
                    .path(&format!("{resource}?{param}={FIRST}&format={format}"));
                let response = get(server, key, &path, None).await;
                assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
                let keys = listed(format, &response);
                if keys != [FIRST] {
                    gaps.push(format!("{path}: {keys:?}"));
                }
            }
        }
    }
    assert!(
        gaps.is_empty(),
        "expected only {FIRST}:\n{}",
        gaps.join("\n")
    );
}

#[tokio::test]
async fn collection_and_search_key_selections_apply_listing_parameters() {
    let listing = listing_server().await;
    let (server, key) = (&listing.server, &listing.key);
    let mut gaps = Vec::new();
    for scope in Scope::BOTH {
        let current = seed(server, key, scope).await;
        for (resource, param) in [
            ("/collections", "collectionKey"),
            ("/searches", "searchKey"),
        ] {
            let mut cases = vec![
                (format!("since={current}"), 0, "0"),
                ("limit=1".to_owned(), 1, "2"),
                ("start=1".to_owned(), 1, "2"),
            ];
            if resource == "/collections" {
                cases.push(("q=Second".to_owned(), 1, "1"));
            }
            for (extra, count, total) in cases {
                let path = scope.library().path(&format!(
                    "{resource}?{param}={FIRST},{SECOND}&format=json&{extra}"
                ));
                let response = get(server, key, &path, None).await;
                assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
                let keys = listed("json", &response);
                let total_results = response.header("Total-Results");
                if (keys.len(), total_results) != (count, Some(total)) {
                    gaps.push(format!("{path}: {keys:?} Total-Results {total_results:?}"));
                }
            }
        }
    }
    assert!(gaps.is_empty(), "selection ignored:\n{}", gaps.join("\n"));
}
