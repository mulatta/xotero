use std::time::Duration;

use md5::{Digest, Md5};
use reqwest::StatusCode;
use serde_json::json;
use tokio::task::JoinHandle;

use crate::support::api::Api;
use crate::support::ids::{ApiToken, Library, ObjectKey};
use crate::support::s3_stub::{Event, Stage, StorageRelay};
use crate::support::seed::{self, BOB, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::upload::Upload;

const SLOTS: usize = 2;
const QUEUE_SETTLES: Duration = Duration::from_secs(1);
const ONE_TURN: Duration = Duration::from_secs(10);

struct Pending {
    library: Library,
    item: ObjectKey,
    key: ApiToken,
    token: String,
    blob: String,
}

fn file_path(library: Library, item: ObjectKey) -> String {
    library.path(&format!("/items/{item}/file"))
}

async fn uploaded(
    server: &Server<'_>,
    library: Library,
    item: ObjectKey,
    key: &ApiToken,
    content: &[u8],
) -> Pending {
    let api = server.api();
    let md5 = format!("{:x}", Md5::digest(content));
    let authorized = api
        .post(&file_path(library, item))
        .key(key)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", md5.as_str()),
            ("filename", "slot.pdf"),
            ("filesize", content.len().to_string().as_str()),
            ("mtime", "8"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let form = Upload::parse(&authorized.json());
    let sent = form.send(&api, content).await;
    assert_eq!(sent.status, StatusCode::CREATED, "{sent:?}");
    let blob = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
        seed::sha256_hex(form.key.as_bytes())
    ));
    Pending {
        library,
        item,
        key: key.clone(),
        token: form.key,
        blob,
    }
}

fn register(api: &Api, pending: &Pending) -> JoinHandle<StatusCode> {
    let request = api
        .post(&file_path(pending.library, pending.item))
        .key(&pending.key)
        .form(&[("upload", pending.token.as_str())])
        .timeout(Duration::from_secs(90));
    tokio::spawn(async move { request.send().await.status })
}

fn head(pending: &Pending) -> Event {
    Event::Request {
        method: "HEAD".to_owned(),
        key: pending.blob.clone(),
    }
}

fn held(pending: &Pending) -> Event {
    Event::Held {
        stage: Stage::Head,
        key: pending.blob.clone(),
        bytes: 0,
    }
}

#[tokio::test]
async fn another_accounts_registration_takes_the_next_free_upload_slot() {
    let services = Services::shared().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = Server::start(
        services,
        ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            upload_concurrency: Some(SLOTS as u32),
            ..seed::key_auth_config()
        },
    )
    .await
    .expect("server starts");
    let keys = seed::key_auth(&server);
    let mut flood = Vec::new();
    for (library, id, items) in [
        (
            Library::User(OWNER),
            OWNER_LIBRARY,
            ["QUEUEA22", "QUEUEB22"],
        ),
        (
            Library::Group(GROUP),
            GROUP_LIBRARY,
            ["QUEUEC22", "QUEUED22"],
        ),
    ] {
        let created = server
            .api()
            .post(&library.path("/items"))
            .key(&keys.owner.token)
            .unmodified_since(server.library_version(id))
            .json(&json!(items.map(|item| json!({
                "key": item,
                "itemType": "attachment",
                "linkMode": "imported_file",
            }))))
            .send()
            .await;
        assert_eq!(created.status, StatusCode::OK, "{created:?}");
        assert_eq!(created.json()["failed"], json!({}), "{created:?}");
        for item in items {
            let item = ObjectKey::new(item);
            let content = format!("owner {item}");
            flood.push(
                uploaded(
                    &server,
                    library,
                    item,
                    &keys.owner.token,
                    content.as_bytes(),
                )
                .await,
            );
        }
    }
    let bob = uploaded(
        &server,
        Library::User(BOB),
        ObjectKey::new("PRIVATCH"),
        &keys.bob_full.token,
        b"bob",
    )
    .await;
    for pending in &flood {
        relay.hold(Stage::Head, &pending.blob);
    }

    let api = server.api();
    let (holding, queued) = flood.split_at(SLOTS);
    let mut owner_registrations: Vec<_> = holding.iter().map(|p| register(&api, p)).collect();
    for pending in holding {
        relay.wait_for(&held(pending)).await;
    }
    owner_registrations.extend(queued.iter().map(|p| register(&api, p)));
    tokio::time::sleep(QUEUE_SETTLES).await;
    let bob_registration = register(&api, &bob);
    tokio::time::sleep(QUEUE_SETTLES).await;
    assert!(
        relay
            .events()
            .iter()
            .all(|event| !queued.iter().chain([&bob]).any(|p| *event == head(p))),
        "a queued registration reached storage while every slot was held: {:?}",
        relay.events()
    );

    relay.release(Stage::Head, &holding[0].blob);
    let bob_status = tokio::time::timeout(ONE_TURN, bob_registration).await;
    let events = relay.events();
    for pending in &flood {
        relay.release(Stage::Head, &pending.blob);
    }
    let bob_status = bob_status.unwrap_or_else(|_| {
        panic!(
            "Bob's registration still waited {ONE_TURN:?} after a slot freed, \
             behind the owner's queued registrations: {events:?}"
        )
    });
    assert_eq!(
        bob_status.expect("Bob's registration"),
        StatusCode::NO_CONTENT
    );
    let position = |pending: &Pending| events.iter().position(|event| *event == head(pending));
    let bob_head = position(&bob).expect("Bob's registration checked its upload");
    assert!(
        queued
            .iter()
            .all(|pending| position(pending).is_none_or(|owner_head| owner_head > bob_head)),
        "a queued owner registration took the freed slot before Bob's: {events:?}"
    );
    for registration in owner_registrations {
        assert_eq!(
            registration.await.expect("owner registration"),
            StatusCode::NO_CONTENT
        );
    }
}
