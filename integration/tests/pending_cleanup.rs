use std::time::{Duration, Instant};

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support;
use crate::support::api::{Api, Request, Response};
use crate::support::ids::{ApiToken, Library, ObjectKey};
use crate::support::s3_stub::{Event, Stage, StorageRelay};
use crate::support::seed::sha256_hex;
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;

const LIBRARY: Library = Library::User(OWNER);
const HELLO: &[u8] = b"hello";
const FIRST: &[u8] = b"first";
const OTHER: &[u8] = b"other";
const TRANSITION_TIMEOUT: Duration = Duration::from_secs(20);
const GC_TIMEOUT: Duration = Duration::from_secs(30);
const CLEANUP_TICK_TIMEOUT: Duration = Duration::from_secs(90);
const UPLOAD_TIMEOUT: u32 = 3;
const SLOT_HOLD: Duration = Duration::from_secs(1);

fn stream() -> ObjectKey {
    ObjectKey::new("STREAM22")
}

fn unrelated() -> ObjectKey {
    ObjectKey::new("ATTACH22")
}

fn writer() -> ApiToken {
    ApiToken::new("StreamWriter23456789ABC")
}

fn md5_hex(bytes: &[u8]) -> String {
    format!("{:x}", Md5::digest(bytes))
}

fn config(relay: &StorageRelay) -> ServerConfig {
    ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::owner_keys(KeySpec::read_write(&writer()), vec![])
    }
}

fn file_path(item: ObjectKey) -> String {
    LIBRARY.path(&format!("/items/{item}/file"))
}

async fn start(services: &Services, config: ServerConfig) -> Server<'_> {
    let server = Server::start(services, config)
        .await
        .expect("server starts");
    let version = server.library_version(OWNER_LIBRARY);
    let created = server
        .api()
        .post(&LIBRARY.path("/items"))
        .key(&writer())
        .unmodified_since(version)
        .json(&json!([
            {"key": stream().to_string(), "itemType": "attachment", "linkMode": "imported_file"},
            {"key": unrelated().to_string(), "itemType": "attachment", "linkMode": "imported_file"},
        ]))
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    assert_eq!(created.json()["failed"], json!({}), "{created:?}");
    store(&server, unrelated(), None, FIRST).await;
    server
}

struct Upload {
    token: String,
    blob: String,
    form: support::upload::Upload,
}

fn authorization(
    api: &Api,
    item: ObjectKey,
    current: Option<&str>,
    size: usize,
    md5: &str,
) -> Request {
    let (name, value) = match current {
        None => ("If-None-Match", "*"),
        Some(current) => ("If-Match", current),
    };
    api.post(&file_path(item))
        .key(&writer())
        .header(name, value)
        .form(&[
            ("md5", md5),
            ("filename", "stream.bin"),
            ("filesize", size.to_string().as_str()),
            ("mtime", "8"),
        ])
}

fn authorized(server: &Server, response: &Response) -> Upload {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let form = support::upload::Upload::parse(&response.json());
    let token = form.key.clone();
    let blob = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
        sha256_hex(token.as_bytes())
    ));
    assert!(!blob.is_empty(), "no pending upload for {response:?}");
    Upload { token, blob, form }
}

async fn authorize(
    server: &Server<'_>,
    item: ObjectKey,
    current: Option<&str>,
    size: usize,
    md5: &str,
) -> Upload {
    let response = authorization(&server.api(), item, current, size, md5)
        .send()
        .await;
    authorized(server, &response)
}

async fn register(server: &Server<'_>, item: ObjectKey, token: &str) -> StatusCode {
    server
        .api()
        .post(&file_path(item))
        .key(&writer())
        .form(&[("upload", token)])
        .send()
        .await
        .status
}

async fn store(server: &Server<'_>, item: ObjectKey, current: Option<&str>, content: &[u8]) {
    let pending = authorize(server, item, current, content.len(), &md5_hex(content)).await;
    let uploaded = pending.form.send(&server.api(), content).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{item}: {uploaded:?}");
    assert_eq!(
        register(server, item, &pending.token).await,
        StatusCode::NO_CONTENT,
        "{item}"
    );
}

async fn assert_serves(server: &Server<'_>, item: ObjectKey, content: &[u8]) {
    let api = server.api();
    let redirect = api.get(&file_path(item)).key(&writer()).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{item}: {redirect:?}");
    assert_eq!(
        redirect.header("Zotero-File-MD5"),
        Some(md5_hex(content).as_str()),
        "{item}"
    );
    let location = redirect.header("Location").expect("signed download URL");
    let downloaded = api.url(Method::GET, location).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{item}: {downloaded:?}");
    assert!(downloaded.body == content, "{item} serves other bytes");
}

fn state(server: &Server, blob: &str) -> String {
    server.sql(&format!(
        "select state from pending_uploads where blob_key = '{blob}'"
    ))
}

fn rows(server: &Server, blob: &str) -> String {
    server.sql(&format!(
        "select count(*) from pending_uploads where blob_key = '{blob}'"
    ))
}

fn queued(server: &Server, blob: &str) -> bool {
    server.sql(&format!(
        "select count(*) from blob_retirements where blob_key = '{blob}' and mark is null"
    )) == "1"
}

fn delete_sent(relay: &StorageRelay) -> bool {
    relay
        .events()
        .iter()
        .any(|event| matches!(event, Event::DeleteEntered(_)))
}

async fn collect_after_the_wait(server: &Server<'_>, relay: &StorageRelay, blob: &str) {
    server.sql(&format!(
        "update blob_retirements set not_before = clock_timestamp() - interval '1 second' \
         where blob_key = '{blob}'"
    ));
    let mut collector = server.collect_garbage(&config(relay));
    let status = collector
        .wait(GC_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("gc still running:\n{}", collector.log()));
    assert_eq!(status.code(), Some(0), "gc {status}:\n{}", collector.log());
    assert!(
        relay.events().contains(&Event::Deleted {
            key: blob.to_owned(),
            status: 204,
        }),
        "{blob}: {:?}",
        relay.events()
    );
    assert!(!server.bucket().contains(blob).await, "{blob}");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from blob_retirements where blob_key = '{blob}'"
        )),
        "0"
    );
}

#[tokio::test]
async fn startup_cleanup_queues_every_abandoned_upload_without_a_delete() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, config(&relay)).await;
    server.sql(&format!(
        "insert into pending_uploads (
           token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
           item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
           state, created_at, expires_at)
         select decode(md5('pass-' || i) || md5('pass-' || i), 'hex'),
           {OWNER_LIBRARY}, decode(repeat('00', 32), 'hex'), {OWNER},
           '{item}', 'pass-' || (i % 32), repeat('0', 32), repeat('0', 32), 'pass', 0, 0,
           (array['authorized', 'uploading', 'uploaded', 'discarded'])[1 + i % 4],
           now() - interval '2 hours', now() - interval '61 seconds'
         from generate_series(1, 33) as i;
         insert into pending_uploads (
           token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
           item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
           state, created_at, expires_at)
         values (decode(repeat('ab', 32), 'hex'), {OWNER_LIBRARY}, decode(repeat('00', 32), 'hex'),
           {OWNER}, '{item}', 'margin', repeat('0', 32), repeat('0', 32), 'pass', 0, 0,
           'authorized', now() - interval '2 hours', now() - interval '30 seconds')",
        item = stream(),
    ));
    let server = server
        .restart(config(&relay))
        .await
        .expect("server listens after the cleanup pass");
    assert_eq!(
        server.sql("select count(*) from pending_uploads where blob_key like 'pass-%'"),
        "0"
    );
    assert_eq!(
        server.sql(
            "select count(*) || ' ' || count(*) filter (where mark is null \
                and not_before >= clock_timestamp() + interval '3600 seconds') \
             from blob_retirements where blob_key like 'pass-%'"
        ),
        "32 32"
    );
    assert_eq!(rows(&server, "margin"), "1");
    assert!(!queued(&server, "margin"));
    assert!(!delete_sent(&relay), "{:?}", relay.events());
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn the_periodic_cleanup_queues_an_expired_candidate_and_the_collector_deletes_it() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, config(&relay)).await;
    let hello = md5_hex(HELLO);
    store(&server, stream(), None, HELLO).await;
    let expired = authorize(
        &server,
        stream(),
        Some(&hello),
        OTHER.len(),
        &md5_hex(OTHER),
    )
    .await;
    let uploaded = expired.form.send(&server.api(), OTHER).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let started = Instant::now();
    server.sql(&format!(
        "update pending_uploads \
         set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' \
         where blob_key = '{}'",
        expired.blob
    ));
    while rows(&server, &expired.blob) != "0" {
        assert!(
            started.elapsed() < CLEANUP_TICK_TIMEOUT,
            "{} stayed {}",
            expired.blob,
            state(&server, &expired.blob)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(queued(&server, &expired.blob));
    assert!(server.bucket().contains(&expired.blob).await);
    assert!(!delete_sent(&relay), "{:?}", relay.events());
    assert_eq!(
        register(&server, stream(), &expired.token).await,
        StatusCode::BAD_REQUEST
    );
    collect_after_the_wait(&server, &relay, &expired.blob).await;
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn a_check_that_lands_after_the_deadline_is_queued_and_deleted_after_the_wait() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let bounded = || ServerConfig {
        upload_timeout: Some(UPLOAD_TIMEOUT),
        ..config(&relay)
    };
    let server = start(&services, bounded()).await;
    let bucket = server.bucket();
    let late = authorize(&server, stream(), None, HELLO.len(), &md5_hex(HELLO)).await;
    let uploaded = late.form.send(&server.api(), HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let authorized_until = server.sql(&format!(
        "with shortened as (
           update pending_uploads
           set expires_at = clock_timestamp() + interval '{UPLOAD_TIMEOUT} seconds'
           where blob_key = '{}' returning expires_at)
         select expires_at::text from shortened",
        late.blob
    ));
    relay.hold(Stage::Head, &late.blob);
    assert_eq!(
        register(&server, stream(), &late.token).await,
        StatusCode::REQUEST_TIMEOUT
    );
    assert_eq!(
        server.sql(&format!(
            "select state || ' ' || (expires_at
               between '{authorized_until}'::timestamptz + interval '{} seconds'
                   and clock_timestamp() + interval '{} seconds')::text
             from pending_uploads where blob_key = '{}'",
            UPLOAD_TIMEOUT - 1,
            2 * UPLOAD_TIMEOUT,
            late.blob
        )),
        "uploading true"
    );

    relay.release(Stage::Head, &late.blob);
    relay
        .wait_for(&Event::Late {
            stage: Stage::Head,
            key: late.blob.clone(),
            status: 200,
        })
        .await;
    assert_eq!(bucket.md5(&late.blob).await, Some(md5_hex(HELLO)));
    assert_eq!(
        register(&server, stream(), &late.token).await,
        StatusCode::BAD_REQUEST
    );
    let unpublished = server
        .api()
        .get(&file_path(stream()))
        .key(&writer())
        .send()
        .await;
    assert_eq!(unpublished.status, StatusCode::NOT_FOUND, "{unpublished:?}");

    let deadline = Instant::now() + TRANSITION_TIMEOUT;
    while server.sql(&format!(
        "select count(*) from pending_uploads \
         where blob_key = '{}' and expires_at > clock_timestamp()",
        late.blob
    )) != "0"
    {
        assert!(Instant::now() < deadline, "{} never expired", late.blob);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let server = server
        .restart(bounded())
        .await
        .expect("server listens after the cleanup pass");
    assert_eq!(rows(&server, &late.blob), "1");
    server.sql(&format!(
        "update pending_uploads set created_at = created_at - interval '60 seconds', expires_at = expires_at - interval '60 seconds' \
         where blob_key = '{}'",
        late.blob
    ));
    let server = server
        .restart(bounded())
        .await
        .expect("server listens after the second cleanup pass");
    assert_eq!(rows(&server, &late.blob), "0");
    assert!(queued(&server, &late.blob));
    assert!(bucket.contains(&late.blob).await, "{}", late.blob);
    collect_after_the_wait(&server, &relay, &late.blob).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn one_upload_slot_holds_a_second_seal_until_the_first_finishes() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(
        &services,
        ServerConfig {
            upload_concurrency: Some(1),
            ..config(&relay)
        },
    )
    .await;
    let first = authorize(&server, stream(), None, HELLO.len(), &md5_hex(HELLO)).await;
    let second = authorize(
        &server,
        unrelated(),
        Some(&md5_hex(FIRST)),
        OTHER.len(),
        &md5_hex(OTHER),
    )
    .await;
    for (upload, content) in [(&first, HELLO), (&second, OTHER)] {
        let uploaded = upload.form.send(&server.api(), content).await;
        assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    }
    let held = Event::Held {
        stage: Stage::Head,
        key: first.blob.clone(),
        bytes: 0,
    };
    relay.hold(Stage::Head, &first.blob);
    let (first_status, second_status, ()) = tokio::join!(
        register(&server, stream(), &first.token),
        async {
            relay.wait_for(&held).await;
            register(&server, unrelated(), &second.token).await
        },
        async {
            relay.wait_for(&held).await;
            tokio::time::sleep(SLOT_HOLD).await;
            assert_eq!(state(&server, &second.blob), "authorized");
            relay.release(Stage::Head, &first.blob);
        },
    );
    assert_eq!(
        (first_status, second_status),
        (StatusCode::NO_CONTENT, StatusCode::NO_CONTENT)
    );
    let events = relay.events();
    let position = |wanted: &Event| events.iter().position(|event| event == wanted);
    let first_checked = position(&Event::Late {
        stage: Stage::Head,
        key: first.blob.clone(),
        status: 200,
    });
    let second_check = position(&Event::Request {
        method: "HEAD".to_owned(),
        key: second.blob.clone(),
    });
    assert!(
        matches!((first_checked, second_check), (Some(first), Some(second)) if first < second),
        "{events:?}"
    );
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), OTHER).await;
}

#[tokio::test]
async fn an_upload_that_fails_after_its_claim_is_cleaned_once_its_lease_ends() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(
        &services,
        ServerConfig {
            upload_timeout: Some(UPLOAD_TIMEOUT),
            ..config(&relay)
        },
    )
    .await;
    let bucket = server.bucket();
    server.sql(
        "create function refuse_uploaded() returns trigger language plpgsql as $$
         begin
           raise exception 'refused uploaded state';
         end $$;
         create trigger refuse_uploaded before update of state on pending_uploads
         for each row when (new.state = 'uploaded') execute function refuse_uploaded()",
    );
    let failed = authorize(&server, stream(), None, HELLO.len(), &md5_hex(HELLO)).await;
    let uploaded = failed.form.send(&server.api(), HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(bucket.md5(&failed.blob).await, Some(md5_hex(HELLO)));
    let before_claim = server.sql(&format!(
        "with shortened as (
           update pending_uploads
           set expires_at = clock_timestamp() + interval '{UPLOAD_TIMEOUT} seconds'
           where blob_key = '{}' returning clock_timestamp() as now)
         select now::text from shortened",
        failed.blob
    ));
    assert_eq!(
        register(&server, stream(), &failed.token).await,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    let lease = server.sql(&format!(
        "select state || ' ' || (expires_at
           between '{before_claim}'::timestamptz + interval '{lease} seconds'
               and clock_timestamp() + interval '{lease} seconds')::text
         from pending_uploads where blob_key = '{}'",
        failed.blob,
        lease = 2 * UPLOAD_TIMEOUT,
    ));
    assert_eq!(bucket.md5(&failed.blob).await, Some(md5_hex(HELLO)));

    let started = Instant::now();
    server.sql(&format!(
        "update pending_uploads \
         set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' \
         where blob_key = '{}'",
        failed.blob
    ));
    while rows(&server, &failed.blob) != "0" {
        assert!(
            started.elapsed() < CLEANUP_TICK_TIMEOUT,
            "{} stayed {}",
            failed.blob,
            state(&server, &failed.blob)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert_eq!(lease, "uploading true");
    assert!(queued(&server, &failed.blob));
    assert!(bucket.contains(&failed.blob).await, "{}", failed.blob);
    assert!(!delete_sent(&relay), "{:?}", relay.events());
    collect_after_the_wait(&server, &relay, &failed.blob).await;
    assert_serves(&server, unrelated(), FIRST).await;
}
