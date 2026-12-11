use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use super::api::{Api, Response};
use super::ids::{ApiToken, Library, LibraryVersion};

async fn send(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: Option<&str>,
    body: Option<Value>,
) -> Response {
    let mut request = api.request(method, path).key(key);
    if let Some(guard) = guard {
        request = request.header("If-Unmodified-Since-Version", guard);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.send().await
}

async fn read(api: &Api, path: &str, key: &ApiToken) -> Response {
    let response = api.get(path).key(key).send().await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response
}

async fn version(api: &Api, path: &str, key: &ApiToken) -> LibraryVersion {
    read(api, path, key)
        .await
        .version()
        .expect("settings version")
}

pub async fn verify_bulk_settings(api: &Api, library: Library, key: &ApiToken) {
    let settings_path = library.path("/settings");
    let delete_path = library.path("/settings?settingKey=attachmentRenameTemplate");

    let before_write = version(api, &settings_path, key).await;
    let saved = send(
        api,
        Method::POST,
        &settings_path,
        key,
        None,
        Some(json!({"attachmentRenameTemplate": {"value": "saved"}})),
    )
    .await;
    assert_eq!(saved.status, StatusCode::NO_CONTENT, "{saved:?}");
    let bulk_version = version(api, &settings_path, key).await;
    assert_eq!(bulk_version.get(), before_write.get() + 1);
    let settings = read(api, &settings_path, key).await.json();
    assert_eq!(
        settings["attachmentRenameTemplate"],
        json!({"value": "saved", "version": bulk_version.get()})
    );

    let stale = before_write.to_string();
    for (guard, status) in [
        (stale.as_str(), StatusCode::PRECONDITION_FAILED),
        ("invalid", StatusCode::BAD_REQUEST),
    ] {
        for (method, path, body) in [
            (
                Method::POST,
                &settings_path,
                Some(json!({"attachmentRenameTemplate": {"value": "rejected"}})),
            ),
            (Method::DELETE, &delete_path, None),
        ] {
            let label = format!("{method} {guard}");
            let response = send(api, method, path, key, Some(guard), body).await;
            assert_eq!(response.status, status, "{label}: {response:?}");
            assert_eq!(
                version(api, &settings_path, key).await,
                bulk_version,
                "{label}"
            );
            assert_eq!(
                read(api, &settings_path, key).await.json(),
                settings,
                "{label}"
            );
        }
    }

    let removed = send(api, Method::DELETE, &delete_path, key, None, None).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert_eq!(
        version(api, &settings_path, key).await.get(),
        bulk_version.get() + 1
    );
    let remaining = read(api, &settings_path, key).await.json();
    assert!(
        remaining.get("attachmentRenameTemplate").is_none(),
        "{remaining}"
    );
    let deleted = read(
        api,
        &library.path(&format!("/deleted?since={bulk_version}")),
        key,
    )
    .await
    .json();
    assert_eq!(deleted["settings"], json!(["attachmentRenameTemplate"]));
}
