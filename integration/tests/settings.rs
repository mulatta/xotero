use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library, LibraryVersion};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::settings::verify_bulk_settings;

const PERSONAL: Library = Library::User(OWNER);

async fn start(owner: &ApiToken) -> Server<'static> {
    let config = ServerConfig::owner_keys(KeySpec::read_write(owner), vec![]);
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

async fn send(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: Option<LibraryVersion>,
    body: Option<Value>,
) -> Response {
    let mut request = api.request(method, &PERSONAL.path(path)).key(key);
    if let Some(guard) = guard {
        request = request.unmodified_since(guard);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.send().await
}

async fn get_json(api: &Api, path: &str, key: &ApiToken) -> Value {
    let response = send(api, Method::GET, path, key, None, None).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response.json()
}

#[tokio::test]
async fn settings_round_trip_through_write_read_and_delete() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    let api = server.api();
    let version = || server.library_version(OWNER_LIBRARY);
    let colors = json!([{"name": "x", "color": "#fff"}]);

    let before = version();
    let written = send(
        &api,
        Method::POST,
        "/settings",
        &owner,
        Some(before),
        Some(json!({"tagColors": {"value": colors}})),
    )
    .await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    let saved = version();
    assert_eq!(saved.get(), before.get() + 1);
    assert_eq!(written.version(), Ok(saved));
    let settings = json!({"tagColors": {"value": colors, "version": saved.get()}});
    assert_eq!(get_json(&api, "/settings", &owner).await, settings);

    let stale = send(
        &api,
        Method::POST,
        "/settings",
        &owner,
        Some(before),
        Some(json!({"k": {"value": 1}})),
    )
    .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(version(), saved);
    assert_eq!(get_json(&api, "/settings", &owner).await, settings);

    let removed = send(
        &api,
        Method::DELETE,
        "/settings?settingKey=tagColors",
        &owner,
        Some(saved),
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert_eq!(version().get(), saved.get() + 1);
    assert_eq!(removed.version(), Ok(version()));
    assert_eq!(get_json(&api, "/settings", &owner).await, json!({}));
    let deleted = get_json(&api, "/deleted?since=0", &owner).await;
    assert_eq!(deleted["settings"], json!(["tagColors"]), "{deleted}");
}

#[tokio::test]
async fn personal_bulk_settings_accept_an_omitted_version_guard() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    verify_bulk_settings(&server.api(), PERSONAL, &owner).await;
}
