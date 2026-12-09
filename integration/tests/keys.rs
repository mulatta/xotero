use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::ids::{ApiToken, Library, LibraryVersion, ObjectKey};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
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
