use reqwest::StatusCode;
use serde_json::{json, Map, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library, LibraryVersion};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;

const KEY_CHARS: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const FLOOD: usize = 200_000;
const MIB: u64 = 1024 * 1024;
const FLOOD_PEAK_LIMIT: u64 = 8 * MIB;

struct Kind {
    path: &'static str,
    listing: &'static str,
    cap: usize,
    refusal: &'static str,
    body: fn(usize) -> Value,
    flood: fn(usize) -> String,
    written: StatusCode,
    malformed: StatusCode,
}

const ITEMS: Kind = Kind {
    path: "/items",
    listing: "/items?format=versions",
    cap: 50,
    refusal: "Cannot add more than 50 items at a time",
    body: items,
    flood: tiny_array,
    written: StatusCode::OK,
    malformed: StatusCode::BAD_REQUEST,
};

const COLLECTIONS: Kind = Kind {
    path: "/collections",
    listing: "/collections?format=versions",
    cap: 50,
    refusal: "Cannot add more than 50 collections at a time",
    body: collections,
    flood: tiny_array,
    written: StatusCode::OK,
    malformed: StatusCode::BAD_REQUEST,
};

const SEARCHES: Kind = Kind {
    path: "/searches",
    listing: "/searches?format=versions",
    cap: 50,
    refusal: "Cannot add more than 50 searches at a time",
    body: searches,
    flood: tiny_array,
    written: StatusCode::OK,
    malformed: StatusCode::BAD_REQUEST,
};

const SETTINGS: Kind = Kind {
    path: "/settings",
    listing: "/settings",
    cap: 270,
    refusal: "Cannot add more than 270 settings at a time",
    body: settings,
    flood: tiny_map,
    written: StatusCode::NO_CONTENT,
    malformed: StatusCode::NO_CONTENT,
};

const FULLTEXT: Kind = Kind {
    path: "/fulltext",
    listing: "/fulltext?format=versions&since=0",
    cap: 10,
    refusal: "Cannot add full text for more than 10 items at a time",
    body: fulltext,
    flood: tiny_array,
    written: StatusCode::OK,
    malformed: StatusCode::BAD_REQUEST,
};

fn key(prefix: &str, n: usize) -> String {
    let digit = |place: u32| char::from(KEY_CHARS[n / 32usize.pow(place) % 32]);
    format!("{prefix}{}{}{}", digit(2), digit(1), digit(0))
}

fn items(count: usize) -> Value {
    (0..count)
        .map(|n| json!({"itemType": "book", "title": format!("Capped {n}")}))
        .collect()
}

fn collections(count: usize) -> Value {
    (0..count)
        .map(|n| json!({"name": format!("Capped {n}")}))
        .collect()
}

fn searches(count: usize) -> Value {
    (0..count)
        .map(|n| {
            json!({
                "name": format!("Capped {n}"),
                "conditions": [{"condition": "tag", "operator": "is", "value": "capped"}],
            })
        })
        .collect()
}

fn settings(count: usize) -> Value {
    Value::Object(
        (0..count)
            .map(|n| {
                (
                    format!("lastPageIndex_u_{}", key("CAPST", n)),
                    json!({"value": 1}),
                )
            })
            .collect::<Map<_, _>>(),
    )
}

fn fulltext(count: usize) -> Value {
    (0..count)
        .map(|n| {
            json!({
                "key": key("CAPFT", n),
                "content": "capped text",
                "indexedChars": 11,
                "totalChars": 11,
            })
        })
        .collect()
}

fn tiny_array(count: usize) -> String {
    format!("[{}]", vec![r#"{"a":0}"#; count].join(","))
}

fn tiny_map(count: usize) -> String {
    let entries: Vec<_> = (0..count).map(|n| format!(r#""k{n}":0"#)).collect();
    format!("{{{}}}", entries.join(","))
}

fn malformed(body: &str) -> String {
    let (open, close) = body.split_at(body.len() - 1);
    format!("{open},x{close}")
}

fn memory_kib(pid: u32, field: &str) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap_or_else(|error| panic!("read /proc/{pid}/status: {error}"));
    status
        .lines()
        .find_map(|line| line.strip_prefix(field))
        .and_then(|value| value.trim().strip_suffix(" kB"))
        .and_then(|value| value.parse().ok())
        .unwrap_or_else(|| panic!("no {field} in /proc/{pid}/status"))
}

async fn post_raw(
    api: &Api,
    token: &ApiToken,
    path: &str,
    version: LibraryVersion,
    body: String,
) -> Response {
    api.post(&Library::User(OWNER).path(path))
        .key(token)
        .unmodified_since(version)
        .header("Content-Type", "application/json")
        .body(body.into_bytes())
        .send()
        .await
}

async fn post(
    api: &Api,
    token: &ApiToken,
    path: &str,
    version: LibraryVersion,
    body: &Value,
) -> Response {
    api.post(&Library::User(OWNER).path(path))
        .key(token)
        .unmodified_since(version)
        .json(body)
        .send()
        .await
}

async fn listed(api: &Api, token: &ApiToken, kind: &Kind) -> Value {
    let response = api
        .get(&Library::User(OWNER).path(kind.listing))
        .key(token)
        .send()
        .await;
    assert_eq!(
        response.status,
        StatusCode::OK,
        "{}: {response:?}",
        kind.listing
    );
    response.json()
}

#[tokio::test]
async fn item_writes_stop_at_fifty_items() {
    refuses_more_than_the_cap(&ITEMS).await;
}

#[tokio::test]
async fn collection_writes_stop_at_fifty_collections() {
    refuses_more_than_the_cap(&COLLECTIONS).await;
}

#[tokio::test]
async fn search_writes_stop_at_fifty_searches() {
    refuses_more_than_the_cap(&SEARCHES).await;
}

#[tokio::test]
async fn setting_writes_stop_at_270_settings() {
    refuses_more_than_the_cap(&SETTINGS).await;
}

#[tokio::test]
async fn full_text_writes_stop_at_ten_items() {
    refuses_more_than_the_cap(&FULLTEXT).await;
}

#[tokio::test]
async fn an_item_flood_is_refused_without_expanding_it() {
    refuses_a_flood_without_expanding_it(&ITEMS).await;
}

#[tokio::test]
async fn a_collection_flood_is_refused_without_expanding_it() {
    refuses_a_flood_without_expanding_it(&COLLECTIONS).await;
}

#[tokio::test]
async fn a_search_flood_is_refused_without_expanding_it() {
    refuses_a_flood_without_expanding_it(&SEARCHES).await;
}

#[tokio::test]
async fn a_setting_flood_is_refused_without_expanding_it() {
    refuses_a_flood_without_expanding_it(&SETTINGS).await;
}

#[tokio::test]
async fn a_full_text_flood_is_refused_without_expanding_it() {
    refuses_a_flood_without_expanding_it(&FULLTEXT).await;
}

async fn refuses_a_flood_without_expanding_it(kind: &Kind) {
    let writer = ApiToken::new("write-caps-writer");
    let server = Server::start(
        Services::shared().await,
        ServerConfig::owner_keys(KeySpec::read_write(&writer), vec![]),
    )
    .await
    .expect("server starts");
    let api = server.api();
    let version = server.library_version(OWNER_LIBRARY);
    let flood = (kind.flood)(FLOOD);
    let pid = server.pid();
    let resident = memory_kib(pid, "VmRSS:") * 1024;
    std::fs::write(format!("/proc/{pid}/clear_refs"), "5")
        .unwrap_or_else(|error| panic!("reset the peak of {pid}: {error}"));
    let refused = post_raw(&api, &writer, kind.path, version, flood.clone()).await;
    let peak = memory_kib(pid, "VmHWM:") * 1024;
    let growth = peak.saturating_sub(resident);
    println!(
        "{} flood of {FLOOD} in {} bytes: resident {resident}, peak {peak}, growth {growth}",
        kind.path,
        flood.len()
    );
    assert_eq!(
        refused.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}: {refused:?}",
        kind.path
    );
    assert_eq!(
        String::from_utf8_lossy(&refused.body),
        kind.refusal,
        "{}",
        kind.path
    );
    assert_eq!(
        server.library_version(OWNER_LIBRARY),
        version,
        "{}",
        kind.path
    );
    assert!(
        growth <= FLOOD_PEAK_LIMIT,
        "{}: peak grew {} KiB over resident, limit {} KiB",
        kind.path,
        growth / 1024,
        FLOOD_PEAK_LIMIT / 1024
    );

    let short = post_raw(
        &api,
        &writer,
        kind.path,
        version,
        malformed(&(kind.flood)(2)),
    )
    .await;
    let long = post_raw(&api, &writer, kind.path, version, malformed(&flood)).await;
    assert_eq!(short.status, kind.malformed, "{}: {short:?}", kind.path);
    assert_eq!(long.status, kind.malformed, "{}: {long:?}", kind.path);
}

async fn refuses_more_than_the_cap(kind: &Kind) {
    let writer = ApiToken::new("write-caps-writer");
    let reader = ApiToken::new("write-caps-reader");
    let server = Server::start(
        Services::shared().await,
        ServerConfig::owner_keys(
            KeySpec::read_write(&writer),
            vec![KeySpec::read_only(&reader)],
        ),
    )
    .await
    .expect("server starts");
    let api = server.api();
    let attachments: Value = (0..10)
        .map(|n| {
            json!({
                "key": key("CAPFT", n),
                "itemType": "attachment",
                "linkMode": "linked_file",
            })
        })
        .collect();
    let created = post(
        &api,
        &writer,
        "/items",
        server.library_version(OWNER_LIBRARY),
        &attachments,
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    assert_eq!(created.json()["failed"], json!({}), "{created:?}");

    let version = server.library_version(OWNER_LIBRARY);
    let before = listed(&api, &writer, kind).await;
    let over = (kind.body)(kind.cap + 1);

    let denied = post(&api, &reader, kind.path, version, &over).await;
    assert_eq!(
        denied.status,
        StatusCode::FORBIDDEN,
        "{}: {denied:?}",
        kind.path
    );
    let stale = LibraryVersion::new(version.get() - 1);
    let stale = post(&api, &writer, kind.path, stale, &over).await;
    assert_eq!(
        stale.status,
        StatusCode::PRECONDITION_FAILED,
        "{}: {stale:?}",
        kind.path
    );

    let refused = post(&api, &writer, kind.path, version, &over).await;
    assert_eq!(
        refused.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}: {refused:?}",
        kind.path
    );
    assert_eq!(
        String::from_utf8_lossy(&refused.body),
        kind.refusal,
        "{}",
        kind.path
    );
    assert_eq!(
        refused.header("last-modified-version"),
        None,
        "{}",
        kind.path
    );
    assert_eq!(
        server.library_version(OWNER_LIBRARY),
        version,
        "{}",
        kind.path
    );
    assert_eq!(listed(&api, &writer, kind).await, before, "{}", kind.path);

    let at_cap = post(&api, &writer, kind.path, version, &(kind.body)(kind.cap)).await;
    assert_eq!(at_cap.status, kind.written, "{}: {at_cap:?}", kind.path);
    if kind.written == StatusCode::OK {
        let report = at_cap.json();
        assert_eq!(report["failed"], json!({}), "{}: {report}", kind.path);
        assert_eq!(
            report["success"].as_object().map(Map::len),
            Some(kind.cap),
            "{}: {report}",
            kind.path
        );
    }
    let after = listed(&api, &writer, kind).await;
    assert_eq!(
        after.as_object().map(Map::len),
        before.as_object().map(|listed| listed.len() + kind.cap),
        "{}: {after}",
        kind.path
    );
}
