use std::collections::HashSet;
use std::time::{Duration, Instant};

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::json;
use tokio::task::JoinHandle;

use crate::support::api::{Api, Request, Response};
use crate::support::ids::{ApiToken, Library, ObjectKey};
use crate::support::locks::{lock_waiters, Holder};
use crate::support::raw::Connection;
use crate::support::s3::Bucket;
use crate::support::s3_stub::{Event, Stage, StorageRelay};
use crate::support::seed::sha256_hex;
use crate::support::server::{KeySpec, Server, ServerConfig, UploadLimits, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;

const LIBRARY: Library = Library::User(OWNER);
const HELLO: &[u8] = b"hello";
const FIRST: &[u8] = b"first";
const OTHER: &[u8] = b"other";
const GZIP_HELLO: &[u8] = &[
    0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0x07,
    0x00, 0x86, 0xa6, 0x10, 0x36, 0x05, 0x00, 0x00, 0x00,
];
const PART_BYTES: usize = 8 * 1024 * 1024;
const MULTIPART_BYTES: usize = 32 * 1024 * 1024;
const DISCONNECT_BYTES: usize = 16 * 1024 * 1024;
const BOUNDARY_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_BYTES: u64 = 256 * 1024 * 1024;
const SHORT_DEADLINE: Duration = Duration::from_secs(10);
const TRANSITION_TIMEOUT: Duration = Duration::from_secs(20);
const ADMISSION_TIMEOUT: Duration = Duration::from_secs(10);
const BOUNDARY_TIMEOUT: Duration = Duration::from_secs(120);
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(5);
const CLEANUP_TICK_TIMEOUT: Duration = Duration::from_secs(90);
const CLAIM_LOCK: i64 = 818_908;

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

fn config(relay: &StorageRelay, upload_limits: Option<UploadLimits>) -> ServerConfig {
    ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        upload_limits,
        ..ServerConfig::owner_keys(KeySpec::read_write(&writer()), vec![])
    }
}

fn deadline(timeout: Duration) -> Option<UploadLimits> {
    Some(UploadLimits::new(DEFAULT_MAX_BYTES, timeout))
}

fn file_path(item: ObjectKey) -> String {
    LIBRARY.path(&format!("/items/{item}/file"))
}

async fn start<'s>(services: &'s Services, relay: &StorageRelay) -> Server<'s> {
    let server = Server::start(services, config(relay, None))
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
    record_transitions(&server);
    server
}

struct Upload {
    token: String,
    blob: String,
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
    let token = response.json()["uploadKey"]
        .as_str()
        .expect("upload key")
        .to_owned();
    let blob = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
        sha256_hex(token.as_bytes())
    ));
    assert!(!blob.is_empty(), "no pending upload for {response:?}");
    Upload { token, blob }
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

fn bytes_request(server: &Server, token: &str, body: Vec<u8>) -> Request {
    server.api().post(&format!("/uploads/{token}")).body(body)
}

async fn upload(server: &Server<'_>, token: &str, body: &[u8]) -> Response {
    bytes_request(server, token, body.to_vec()).send().await
}

fn spawn_upload(server: &Server, token: &str, body: Vec<u8>) -> JoinHandle<Response> {
    let request = bytes_request(server, token, body);
    tokio::spawn(request.send())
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
    let uploaded = upload(server, &pending.token, content).await;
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

fn record_transitions(server: &Server) {
    server.sql(
        "create table stream_transitions (
           seq bigserial primary key,
           transition text not null);
         create function stream_transition() returns trigger language plpgsql as $$
         begin
           if TG_OP = 'DELETE' then
             insert into stream_transitions (transition) values ('deleted:' || old.blob_key);
             return old;
           end if;
           if old.state = 'deleting' and new.state = 'discarded' then
             insert into stream_transitions (transition) values ('cleaned:' || new.blob_key);
           else
             insert into stream_transitions (transition) values (new.state || ':' || new.blob_key);
           end if;
           return new;
         end $$;
         create trigger stream_transition after update of state or delete on pending_uploads
         for each row execute function stream_transition()",
    );
}

fn transition_mark(server: &Server) -> i64 {
    server
        .sql("select coalesce(max(seq), 0) from stream_transitions")
        .parse()
        .expect("transition sequence is an integer")
}

async fn await_transition(server: &Server<'_>, after: i64, transition: &str, blob: &str) {
    let seen = format!(
        "select count(*) from stream_transitions where seq > {after} and transition = '{transition}:{blob}'"
    );
    let deadline = Instant::now() + TRANSITION_TIMEOUT;
    while server.sql(&seen) == "0" {
        assert!(
            Instant::now() < deadline,
            "{blob} never became {transition} after {after}: {}",
            server.sql("select string_agg(seq || ' ' || transition, ', ' order by seq) from stream_transitions")
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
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

fn cleanup_state(blob: &str) -> String {
    format!(
        "select state || ' ' || (expires_at = 'infinity') || ' ' || (gc_attempted_at is not null) \
         from pending_uploads where blob_key = '{blob}'"
    )
}

fn expire(server: &Server, blob: &str) {
    server.sql(&format!(
        "update pending_uploads \
         set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' \
         where blob_key = '{blob}' and state = 'uploaded'"
    ));
}

async fn held_parts(relay: &StorageRelay, blob: &str, count: usize) -> Vec<usize> {
    let parts = |events: &[Event]| -> Vec<usize> {
        events
            .iter()
            .filter_map(|event| match event {
                Event::Held {
                    stage: Stage::PartReply,
                    key,
                    bytes,
                } if key == blob => Some(*bytes),
                _ => None,
            })
            .collect()
    };
    let events = relay
        .wait_until(
            TRANSITION_TIMEOUT,
            &format!("{count} held parts"),
            |events| parts(events).len() >= count,
        )
        .await;
    parts(&events)
}

fn backend_deleted(relay: &StorageRelay, blob: &str) -> bool {
    relay
        .events()
        .iter()
        .any(|event| matches!(event, Event::Deleted { key, .. } if key == blob))
}

fn backend_aborted(relay: &StorageRelay, blob: &str) -> bool {
    relay
        .events()
        .iter()
        .any(|event| matches!(event, Event::Aborted { key, .. } if key == blob))
}

async fn assert_storage_clean(bucket: &Bucket, blob: &str) {
    assert_eq!(
        bucket.multipart_uploads(blob).await,
        Vec::<String>::new(),
        "{blob}"
    );
    assert!(!bucket.contains(blob).await, "{blob} still stored");
}

#[tokio::test]
async fn startup_cleanup_attempts_each_retained_candidate_once_per_pass() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, &relay).await;
    let tenant = server.bucket_name().to_owned();
    let prefix = format!("libraries/{OWNER_LIBRARY}/uploads/pass-");
    server.sql(
        "create table clock_shift (shift interval not null);
         insert into clock_shift values (interval '0');
         create function public.clock_timestamp() returns timestamptz language sql volatile
           as $$ select pg_catalog.clock_timestamp() + (select shift from public.clock_shift) $$;
         do $$ begin
           execute format('alter database %I set search_path = public, pg_catalog', current_database());
         end $$",
    );
    server.sql(&format!(
        "insert into pending_uploads (
           token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
           item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
           state, created_at, expires_at)
         select decode(md5('pass-' || i) || md5('pass-' || i), 'hex'),
           {OWNER_LIBRARY}, decode(repeat('00', 32), 'hex'), {OWNER},
           '{item}', '{prefix}' || i, repeat('0', 32), repeat('0', 32), 'pass', 0, 0,
           'discarded', now() - interval '2 hours', 'infinity'
         from generate_series(1, 33) as i",
        item = stream(),
    ));
    let attempts = |events: &[Event]| -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                Event::DeleteEntered(key) if key.starts_with(&prefix) => Some(key.clone()),
                _ => None,
            })
            .collect()
    };
    relay.hold_nth_delete(&prefix, 33);
    let restarted = server.restart(config(&relay, None));
    let advance = async {
        let events = relay
            .wait_until(TRANSITION_TIMEOUT, "33 cleanup deletes", |events| {
                attempts(events).len() == 33
            })
            .await;
        let last = attempts(&events).pop().expect("the 33rd delete");
        assert_eq!(
            services.psql(
                &tenant,
                &tenant,
                &format!(
                    "select count(*) from pending_uploads \
                     where blob_key like '{prefix}%' and state = 'discarded'"
                )
            ),
            "32"
        );
        services.psql(
            &tenant,
            &tenant,
            "update clock_shift set shift = interval '120 seconds'",
        );
        relay.release(Stage::BeforeDelete, &last);
    };
    let (restarted, ()) = tokio::join!(restarted, advance);
    let server = restarted.expect("server listens after the cleanup pass");
    let attempted = attempts(&relay.events());
    let distinct: HashSet<&String> = attempted.iter().collect();
    assert_eq!((attempted.len(), distinct.len()), (33, 33), "{attempted:?}");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from pending_uploads \
             where blob_key like '{prefix}%' and state = 'discarded' and expires_at = 'infinity'"
        )),
        "33"
    );
    server.sql("update clock_shift set shift = interval '0'");
    assert_serves(&server, unrelated(), FIRST).await;
}

fn admission_blocks(server: &Server) -> Vec<String> {
    server
        .log()
        .lines()
        .filter(|line| line.contains("upload_admission_blocked=true"))
        .map(|line| {
            line.split_once("upload_body_polls=")
                .and_then(|(_, rest)| rest.split_whitespace().next())
                .unwrap_or_else(|| panic!("admission line without body polls: {line}"))
                .to_owned()
        })
        .collect()
}

#[tokio::test]
async fn admission_holds_a_fifth_upload_before_reading_its_body() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, &relay).await;
    let hello = md5_hex(HELLO);
    let mut current: Option<String> = None;
    for iteration in 0..2 {
        let mut admitted = Vec::new();
        let mut abandoned = Vec::new();
        for _ in 0..4 {
            let pending =
                authorize(&server, stream(), current.as_deref(), HELLO.len(), &hello).await;
            let path = format!("/uploads/{}", pending.token);
            let mut connection = Connection::expect_continue(
                &server.address(),
                &path,
                HELLO.len(),
                ADMISSION_TIMEOUT,
            );
            assert_eq!(connection.head().status, 100, "iteration {iteration}");
            admitted.push(connection);
            abandoned.push(pending.token);
        }
        let blocked = admission_blocks(&server).len();
        let fifth = authorize(&server, stream(), current.as_deref(), HELLO.len(), &hello).await;
        let path = format!("/uploads/{}", fifth.token);
        let mut queued =
            Connection::expect_continue(&server.address(), &path, HELLO.len(), ADMISSION_TIMEOUT);
        let deadline = Instant::now() + ADMISSION_TIMEOUT;
        while admission_blocks(&server).len() == blocked {
            assert!(
                Instant::now() < deadline,
                "the fifth upload never waited for admission:\n{}",
                server.log()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            admission_blocks(&server)[blocked..],
            ["0"],
            "iteration {iteration}"
        );
        drop(admitted);
        assert_eq!(queued.head().status, 100, "iteration {iteration}");
        queued.write(HELLO);
        assert_eq!(queued.head().status, 201, "iteration {iteration}");
        for token in &abandoned {
            assert_eq!(
                register(&server, stream(), token).await,
                StatusCode::BAD_REQUEST,
                "iteration {iteration}"
            );
        }
        assert_eq!(
            register(&server, stream(), &fifth.token).await,
            StatusCode::NO_CONTENT,
            "iteration {iteration}"
        );
        current = Some(hello.clone());
    }
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn a_failed_claim_leaves_the_winning_upload_to_finish() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, &relay).await;
    let payload = vec![b'x'; MULTIPART_BYTES];
    let digest = md5_hex(&payload);
    let pending = authorize(&server, stream(), None, payload.len(), &digest).await;
    relay.hold(Stage::PartReply, &pending.blob);
    server.sql(&format!(
        "create sequence claim_order;
         create function claim_fault() returns trigger language plpgsql as $$
         begin
           if nextval('claim_order') = 1 then
             perform pg_advisory_xact_lock({CLAIM_LOCK});
             raise exception 'injected claim failure before the state change';
           end if;
           return null;
         end $$;
         create trigger claim_fault before update of state on pending_uploads
         for each statement execute function claim_fault()"
    ));
    let holder = Holder::begin(
        &server,
        &format!("select pg_advisory_xact_lock({CLAIM_LOCK})"),
    );
    let loser = spawn_upload(&server, &pending.token, payload.clone());
    lock_waiters(
        &server,
        holder.pid,
        "set state = ''uploading''",
        1,
        &[&loser],
    )
    .await;
    let winner = spawn_upload(&server, &pending.token, payload.clone());
    held_parts(&relay, &pending.blob, 2).await;
    holder.commit();
    let lost = loser.await.expect("losing upload");
    assert_eq!(lost.status, StatusCode::INTERNAL_SERVER_ERROR, "{lost:?}");
    assert_eq!(state(&server, &pending.blob), "uploading");
    server.sql(
        "drop trigger claim_fault on pending_uploads;
         drop function claim_fault();
         drop sequence claim_order",
    );
    relay.release(Stage::PartReply, &pending.blob);
    let won = winner.await.expect("winning upload");
    assert_eq!(won.status, StatusCode::CREATED, "{won:?}");
    assert_eq!(
        register(&server, stream(), &pending.token).await,
        StatusCode::NO_CONTENT
    );
    assert_serves(&server, stream(), &payload).await;

    let hello = authorize(
        &server,
        stream(),
        Some(&digest),
        HELLO.len(),
        &md5_hex(HELLO),
    )
    .await;
    let uploaded = upload(&server, &hello.token, HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(
        register(&server, stream(), &hello.token).await,
        StatusCode::NO_CONTENT
    );
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cancellation {
    LockedDeadline,
    LockedDisconnect,
    Deadline,
    Disconnect,
}

#[tokio::test]
async fn cancelled_uploads_never_publish_and_clean_their_storage() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let mut server = start(&services, &relay).await;
    let bucket = server.bucket();
    let hello = md5_hex(HELLO);
    store(&server, stream(), None, HELLO).await;
    for mode in [
        Cancellation::LockedDeadline,
        Cancellation::LockedDisconnect,
        Cancellation::Deadline,
        Cancellation::Disconnect,
    ] {
        let limits = match mode {
            Cancellation::LockedDeadline | Cancellation::Deadline => deadline(SHORT_DEADLINE),
            Cancellation::LockedDisconnect | Cancellation::Disconnect => None,
        };
        server = server
            .restart(config(&relay, limits))
            .await
            .expect("server restarts");
        let size = match mode {
            Cancellation::Disconnect => DISCONNECT_BYTES,
            _ => MULTIPART_BYTES,
        };
        let payload = vec![b'x'; size];
        let pending = authorize(&server, stream(), Some(&hello), size, &md5_hex(&payload)).await;
        relay.hold(Stage::PartReply, &pending.blob);
        let mark = transition_mark(&server);
        let client = spawn_upload(&server, &pending.token, payload);
        let parts = held_parts(&relay, &pending.blob, 2).await;
        assert_eq!(
            parts.iter().sum::<usize>(),
            2 * PART_BYTES,
            "{mode:?}: {parts:?}"
        );
        assert_eq!(state(&server, &pending.blob), "uploading", "{mode:?}");
        match mode {
            Cancellation::LockedDeadline | Cancellation::LockedDisconnect => {
                let holder = Holder::begin(
                    &server,
                    &format!(
                        "select token_hash from pending_uploads where blob_key = '{}' for update",
                        pending.blob
                    ),
                );
                relay.release(Stage::PartReply, &pending.blob);
                lock_waiters(&server, holder.pid, "for update", 1, &[&client]).await;
                if mode == Cancellation::LockedDeadline {
                    let response = client.await.expect("upload");
                    assert_eq!(response.status, StatusCode::REQUEST_TIMEOUT, "{response:?}");
                } else {
                    client.abort();
                    lock_waiters(&server, holder.pid, "''discarded''", 1, &[]).await;
                }
                holder.commit();
                await_transition(&server, mark, "discarded", &pending.blob).await;
                await_transition(&server, mark, "deleted", &pending.blob).await;
                assert!(backend_deleted(&relay, &pending.blob), "{mode:?}");
                assert_eq!(rows(&server, &pending.blob), "0", "{mode:?}");
            }
            Cancellation::Deadline | Cancellation::Disconnect => {
                if mode == Cancellation::Disconnect {
                    assert_eq!(parts.iter().sum::<usize>(), size, "{parts:?}");
                    client.abort();
                }
                await_transition(&server, mark, "cleaned", &pending.blob).await;
                assert!(backend_deleted(&relay, &pending.blob), "{mode:?}");
                assert!(backend_aborted(&relay, &pending.blob), "{mode:?}");
                assert_eq!(rows(&server, &pending.blob), "1", "{mode:?}");
                if mode == Cancellation::Deadline {
                    let response = client.await.expect("upload");
                    assert_eq!(response.status, StatusCode::REQUEST_TIMEOUT, "{response:?}");
                }
                relay.release(Stage::PartReply, &pending.blob);
            }
        }
        assert_eq!(
            register(&server, stream(), &pending.token).await,
            StatusCode::BAD_REQUEST,
            "{mode:?}"
        );
        assert_storage_clean(&bucket, &pending.blob).await;
    }
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn sigterm_drain_leaves_the_in_flight_upload_for_startup_cleanup() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, &relay).await;
    let tenant = server.bucket_name().to_owned();
    let bucket = server.bucket();
    let hello = md5_hex(HELLO);
    store(&server, stream(), None, HELLO).await;
    let payload = vec![b'x'; MULTIPART_BYTES];
    let pending = authorize(
        &server,
        stream(),
        Some(&hello),
        payload.len(),
        &md5_hex(&payload),
    )
    .await;
    relay.hold(Stage::PartReply, &pending.blob);
    let client = tokio::spawn(bytes_request(&server, &pending.token, payload).try_send());
    let parts = held_parts(&relay, &pending.blob, 2).await;
    assert_eq!(parts.iter().sum::<usize>(), 2 * PART_BYTES, "{parts:?}");
    let mark = transition_mark(&server);
    let stopped = server.stop().await;
    let exit = stopped.exit();
    assert_eq!(exit.status.code(), Some(1), "{}", exit.log);
    assert!(
        exit.log
            .contains("shutdown timed out while draining HTTP connections"),
        "{}",
        exit.log
    );
    assert_eq!(
        services.psql(&tenant, &tenant, &cleanup_state(&pending.blob)),
        "uploading false false"
    );
    assert_eq!(bucket.multipart_uploads(&pending.blob).await.len(), 1);
    assert!(!bucket.contains(&pending.blob).await);
    let answered = client.await.expect("upload task");
    assert!(answered.is_err(), "a stopped server answered {answered:?}");
    relay.release(Stage::PartReply, &pending.blob);
    let server = stopped
        .start(config(&relay, None))
        .await
        .expect("server starts");
    await_transition(&server, mark, "cleaned", &pending.blob).await;
    assert_eq!(
        server.sql(&cleanup_state(&pending.blob)),
        "discarded true true"
    );
    assert!(backend_aborted(&relay, &pending.blob));
    assert!(backend_deleted(&relay, &pending.blob));
    assert_storage_clean(&bucket, &pending.blob).await;
    assert_eq!(
        register(&server, stream(), &pending.token).await,
        StatusCode::BAD_REQUEST
    );
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn late_storage_replies_after_a_deadline_are_cleaned_on_restart() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let mut server = start(&services, &relay).await;
    let bucket = server.bucket();
    let hello = md5_hex(HELLO);
    store(&server, stream(), None, HELLO).await;
    let mut unrelated_uploads = Vec::new();
    for stage in [Stage::Initiation, Stage::Completion] {
        server = server
            .restart(config(&relay, deadline(SHORT_DEADLINE)))
            .await
            .expect("server restarts");
        let payload = vec![b'x'; MULTIPART_BYTES];
        let pending = authorize(
            &server,
            stream(),
            Some(&hello),
            payload.len(),
            &md5_hex(&payload),
        )
        .await;
        let sibling = format!("{}-unrelated", pending.blob);
        let sibling_upload = bucket.create_multipart(&sibling).await;
        unrelated_uploads.push((sibling, sibling_upload));
        relay.hold(stage, &pending.blob);
        let mark = transition_mark(&server);
        let client = spawn_upload(&server, &pending.token, payload);
        relay
            .wait_for(&Event::Held {
                stage,
                key: pending.blob.clone(),
                bytes: 0,
            })
            .await;
        let response = client.await.expect("upload");
        assert_eq!(
            response.status,
            StatusCode::REQUEST_TIMEOUT,
            "{stage:?}: {response:?}"
        );
        await_transition(&server, mark, "cleaned", &pending.blob).await;
        assert_eq!(
            server.sql(&format!(
                "select state || ' ' || (expires_at = 'infinity') \
                 from pending_uploads where blob_key = '{}'",
                pending.blob
            )),
            "discarded true",
            "{stage:?}"
        );
        relay.release(stage, &pending.blob);
        let events = relay
            .wait_until(TRANSITION_TIMEOUT, "the late reply", |events| {
                events.iter().any(|event| {
                    matches!(event, Event::Late { stage: late, key, .. } if *late == stage && *key == pending.blob)
                })
            })
            .await;
        let late = events
            .iter()
            .find_map(|event| match event {
                Event::Late {
                    stage: late,
                    key,
                    status,
                } if *late == stage && *key == pending.blob => Some(*status),
                _ => None,
            })
            .expect("late status");
        match stage {
            Stage::Initiation => {
                assert_eq!(late, 200);
                assert_eq!(bucket.multipart_uploads(&pending.blob).await.len(), 1);
            }
            _ => {
                assert!(late >= 400, "completion after abort answered {late}");
                bucket.put(&pending.blob, b"late-completion-object").await;
                assert!(bucket.contains(&pending.blob).await);
            }
        }
        for restart in 0..2 {
            let mark = transition_mark(&server);
            server = server
                .restart(config(&relay, None))
                .await
                .expect("server restarts");
            await_transition(&server, mark, "cleaned", &pending.blob).await;
            assert_storage_clean(&bucket, &pending.blob).await;
            for (key, upload) in &unrelated_uploads {
                assert_eq!(
                    bucket.multipart_uploads(key).await,
                    std::slice::from_ref(upload),
                    "{stage:?} restart {restart}"
                );
            }
            assert_eq!(
                register(&server, stream(), &pending.token).await,
                StatusCode::BAD_REQUEST,
                "{stage:?} restart {restart}"
            );
        }
    }
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn upload_bodies_must_match_their_declared_size_hash_and_limits() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let mut server = start(&services, &relay).await;
    let bucket = server.bucket();
    let hello = md5_hex(HELLO);
    store(&server, stream(), None, HELLO).await;

    let boundary = vec![0; BOUNDARY_BYTES];
    let digest = md5_hex(&boundary);
    let pending = authorize(&server, stream(), Some(&hello), boundary.len(), &digest).await;
    let uploaded = bytes_request(&server, &pending.token, boundary)
        .timeout(BOUNDARY_TIMEOUT)
        .send()
        .await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(state(&server, &pending.blob), "uploaded");
    assert_eq!(bucket.md5(&pending.blob).await, Some(digest));
    expire(&server, &pending.blob);
    let mark = transition_mark(&server);
    server = server
        .restart(config(&relay, None))
        .await
        .expect("server restarts");
    await_transition(&server, mark, "deleted", &pending.blob).await;
    assert!(!bucket.contains(&pending.blob).await);

    let pending = authorize(&server, stream(), Some(&hello), HELLO.len(), &hello).await;
    let uploaded = bytes_request(&server, &pending.token, GZIP_HELLO.to_vec())
        .header("Content-Encoding", "gzip")
        .send()
        .await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(
        register(&server, stream(), &pending.token).await,
        StatusCode::NO_CONTENT
    );

    let truncated = &GZIP_HELLO[..GZIP_HELLO.len() - 1];
    let trailing = [GZIP_HELLO, b"junk"].concat();
    let zeros = "0".repeat(32);
    for (body, size, md5, encoding) in [
        (HELLO, 4, hello.as_str(), "identity"),
        (HELLO, 5, zeros.as_str(), "identity"),
        (b"not gzip".as_slice(), 5, hello.as_str(), "gzip"),
        (truncated, 5, hello.as_str(), "gzip"),
        (trailing.as_slice(), 5, hello.as_str(), "gzip"),
    ] {
        let pending = authorize(&server, stream(), Some(&hello), size, md5).await;
        let refused = bytes_request(&server, &pending.token, body.to_vec())
            .header("Content-Encoding", encoding)
            .send()
            .await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{size} {md5} {encoding}: {refused:?}"
        );
        assert_eq!(
            register(&server, stream(), &pending.token).await,
            StatusCode::BAD_REQUEST,
            "{size} {md5} {encoding}"
        );
    }

    server = server
        .restart(config(
            &relay,
            Some(UploadLimits::new(4, Duration::from_secs(300))),
        ))
        .await
        .expect("server restarts");
    for declared in [5, 4] {
        let pending = authorize(&server, stream(), Some(&hello), declared, &hello).await;
        let refused = upload(&server, &pending.token, HELLO).await;
        assert_eq!(
            refused.status,
            StatusCode::PAYLOAD_TOO_LARGE,
            "declared {declared}: {refused:?}"
        );
        assert_eq!(
            register(&server, stream(), &pending.token).await,
            StatusCode::BAD_REQUEST,
            "declared {declared}"
        );
    }
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn upload_approval_does_not_wait_for_expired_candidate_cleanup() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, &relay).await;
    let bucket = server.bucket();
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
    let uploaded = upload(&server, &expired.token, OTHER).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(bucket.md5(&expired.blob).await, Some(md5_hex(OTHER)));
    relay.hold(Stage::BeforeDelete, &expired.blob);
    let mark = transition_mark(&server);
    expire(&server, &expired.blob);
    assert_eq!(
        server.sql(
            "select string_agg(blob_key, ',') from pending_uploads \
             where expires_at <= now() and state not in ('uploading', 'deleting')"
        ),
        expired.blob
    );
    let started = Instant::now();
    let approval = authorization(&server.api(), stream(), Some(&hello), HELLO.len(), &hello)
        .timeout(APPROVAL_TIMEOUT)
        .try_send()
        .await
        .unwrap_or_else(|error| {
            panic!(
                "approval waited {:?} for the cleanup: {error}",
                started.elapsed()
            )
        });
    let fresh = authorized(&server, &approval);
    assert_ne!(fresh.token, expired.token);
    let entered = Event::DeleteEntered(expired.blob.clone());
    assert!(
        !relay.events().contains(&entered),
        "approval started the cleanup delete"
    );
    relay
        .wait_until(
            CLEANUP_TICK_TIMEOUT.saturating_sub(started.elapsed()),
            "the periodic cleanup delete",
            |events| events.contains(&entered),
        )
        .await;
    let uploaded = upload(&server, &fresh.token, HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(
        register(&server, stream(), &fresh.token).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(state(&server, &expired.blob), "deleting");
    assert!(bucket.contains(&expired.blob).await);
    relay.release(Stage::BeforeDelete, &expired.blob);
    await_transition(&server, mark, "deleted", &expired.blob).await;
    assert!(backend_deleted(&relay, &expired.blob));
    assert_eq!(rows(&server, &expired.blob), "0");
    assert!(!bucket.contains(&expired.blob).await);
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}
