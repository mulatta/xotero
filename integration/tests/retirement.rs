use std::time::Duration;

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::api::Response;
use crate::support::ids::{ApiToken, GroupId, Library, LibraryId, ObjectKey};
use crate::support::locks::{lock_waiters, Holder};
use crate::support::process::Process;
use crate::support::s3_stub::{DeleteFault, Event, Stage, StorageRelay};
use crate::support::seed::digest;
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::upload::Upload;

const GROUP: GroupId = GroupId::new(4402);
const GROUP_LIBRARY: LibraryId = LibraryId::new(4401);
const KEY_ID: i64 = 4403;
const GC_TIMEOUT: Duration = Duration::from_secs(60);
const BLOB_LOCK_NAMESPACE: i64 = 1_481_593_922;
const DELETE_URL_SECONDS: u64 = 10;
const QUIET_AFTER_SIGNING: u64 = 50;
const RETIREMENT_WAIT: i64 = 3600 + 60;
const BYTES: &[u8] = b"retired bytes";

fn recovery() -> ApiToken {
    ApiToken::new("RetireRecovery23456789AB")
}

fn writer() -> ApiToken {
    ApiToken::new("RetireWriter23456789ABC")
}

fn config(relay: &StorageRelay) -> ServerConfig {
    ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::owner_keys(KeySpec::read_write(&recovery()), vec![])
    }
}

fn key(content: &[u8]) -> String {
    format!("{:x}", Md5::digest(content))
}

#[derive(Clone, Copy)]
struct Attachment {
    library: Library,
    id: LibraryId,
    item: ObjectKey,
}

impl Attachment {
    fn owned(item: &str) -> Self {
        Self {
            library: Library::User(OWNER),
            id: OWNER_LIBRARY,
            item: ObjectKey::new(item),
        }
    }

    fn grouped(item: &str) -> Self {
        Self {
            library: Library::Group(GROUP),
            id: GROUP_LIBRARY,
            item: ObjectKey::new(item),
        }
    }

    fn file(&self) -> String {
        self.library.path(&format!("/items/{}/file", self.item))
    }
}

async fn start(relay: &StorageRelay, attachments: &[Attachment]) -> Server<'static> {
    let server = Server::start(Services::shared().await, config(relay))
        .await
        .expect("server starts");
    server.sql(&format!(
        "insert into library (id, version, kind) values ({GROUP_LIBRARY}, 1, 'group');
         insert into groups (id, library_id, owner_user_id, name)
         values ({GROUP}, {GROUP_LIBRARY}, {OWNER}, 'Retirement group');
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {OWNER}, 'owner');
         insert into api_keys (id, user_id, name, token_hash)
         values ({KEY_ID}, {OWNER}, 'retirement writer', decode('{hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values ({KEY_ID}, true, true, true, true);
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({KEY_ID}, {OWNER}, {GROUP}, true, true)",
        hash = digest(&writer()),
    ));
    for attachment in attachments {
        let created = server
            .api()
            .post(&attachment.library.path("/items"))
            .key(&writer())
            .unmodified_since(server.library_version(attachment.id))
            .json(
                &json!([{"key": attachment.item.to_string(), "itemType": "attachment",
                           "linkMode": "imported_file"}]),
            )
            .send()
            .await;
        assert_eq!(created.status, StatusCode::OK, "{created:?}");
        assert_eq!(created.json()["failed"], json!({}), "{created:?}");
    }
    server
}

async fn authorization(server: &Server<'_>, at: Attachment, content: &[u8]) -> Response {
    server
        .api()
        .post(&at.file())
        .key(&writer())
        .header("If-None-Match", "*")
        .form(&[
            ("md5", key(content).as_str()),
            ("filename", "retired.bin"),
            ("filesize", content.len().to_string().as_str()),
            ("mtime", "9"),
        ])
        .send()
        .await
}

async fn authorize(server: &Server<'_>, at: Attachment, content: &[u8]) -> Upload {
    let issued = authorization(server, at, content).await;
    assert_eq!(issued.status, StatusCode::OK, "{issued:?}");
    assert_eq!(issued.json().get("exists"), None, "{issued:?}");
    Upload::parse(&issued.json())
}

async fn post(server: &Server<'_>, upload: &Upload, content: &[u8]) {
    let posted = upload.send(&server.api(), content).await;
    assert_eq!(posted.status, StatusCode::CREATED, "{posted:?}");
}

async fn register(server: &Server<'_>, at: Attachment, upload: &Upload) -> StatusCode {
    server
        .api()
        .post(&at.file())
        .key(&writer())
        .form(&[("upload", upload.key.as_str())])
        .send()
        .await
        .status
}

async fn store(server: &Server<'_>, at: Attachment, content: &[u8]) {
    let upload = authorize(server, at, content).await;
    post(server, &upload, content).await;
    assert_eq!(
        register(server, at, &upload).await,
        StatusCode::NO_CONTENT,
        "{}",
        at.item
    );
}

async fn remove(server: &Server<'_>, at: Attachment) {
    let removed = server
        .api()
        .delete(&at.library.path(&format!("/items?itemKey={}", at.item)))
        .key(&writer())
        .unmodified_since(server.library_version(at.id))
        .send()
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
}

async fn serves(server: &Server<'_>, at: Attachment, content: &[u8]) {
    let api = server.api();
    let redirect = api.get(&at.file()).key(&writer()).send().await;
    assert_eq!(
        redirect.status,
        StatusCode::FOUND,
        "{}: {redirect:?}",
        at.item
    );
    let location = redirect.header("Location").expect("signed download URL");
    let downloaded = api.url(Method::GET, location).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{downloaded:?}");
    assert!(downloaded.body == content, "{} serves other bytes", at.item);
}

async fn files_name_stored_objects(server: &Server<'_>) {
    let bucket = server.bucket();
    let keys = server.sql("select coalesce(string_agg(distinct blob_key, ' '), '') from file");
    for key in keys.split_whitespace() {
        assert!(bucket.contains(key).await, "a file row names lost {key}");
    }
}

async fn retry_later(server: &Server<'_>, at: Attachment, content: &[u8]) -> u64 {
    let refused = authorization(server, at, content).await;
    assert_eq!(
        refused.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{refused:?}"
    );
    refused
        .header("Retry-After")
        .expect("Retry-After")
        .parse()
        .expect("Retry-After is whole seconds")
}

fn retirement(server: &Server, key: &str) -> String {
    server.sql(&format!(
        "select case when mark is null then 'queued' else 'marked ' || mark end \
         from blob_retirements where blob_key = '{key}'"
    ))
}

fn pending(server: &Server, key: &str) -> String {
    server.sql(&format!(
        "select count(*) from pending_uploads where blob_key = '{key}'"
    ))
}

fn due(server: &Server, key: &str) {
    server.sql(&format!(
        "update blob_retirements set not_before = clock_timestamp() - interval '1 second' \
         where blob_key = '{key}' and mark is null"
    ));
}

fn quiet(server: &Server, key: &str) {
    server.sql(&format!(
        "update blob_retirements set quiet_until = clock_timestamp() - interval '1 second' \
         where blob_key = '{key}' and mark is not null"
    ));
}

fn collector(server: &Server, relay: &StorageRelay) -> Process {
    server.collect_garbage(&config(relay))
}

async fn finish(mut collector: Process, expected: i32) {
    let status = collector
        .wait(GC_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("gc still running:\n{}", collector.log()));
    assert_eq!(
        status.code(),
        Some(expected),
        "gc {status}:\n{}",
        collector.log()
    );
}

fn deletes(relay: &StorageRelay, key: &str) -> usize {
    relay
        .events()
        .iter()
        .filter(|event| matches!(event, Event::DeleteEntered(entered) if entered == key))
        .count()
}

async fn retired(server: &Server<'_>, at: Attachment, content: &[u8]) -> String {
    store(server, at, content).await;
    remove(server, at).await;
    let key = key(content);
    assert_eq!(retirement(server, &key), "queued");
    due(server, &key);
    key
}

async fn in_flight(server: &Server<'_>, relay: &StorageRelay, key: &str) -> Process {
    relay.hold(Stage::BeforeDelete, key);
    let collector = collector(server, relay);
    relay.wait_for(&Event::DeleteEntered(key.to_owned())).await;
    collector
}

async fn reupload(server: &Server<'_>, at: Attachment, content: &[u8]) {
    store(server, at, content).await;
    serves(server, at, content).await;
    files_name_stored_objects(server).await;
}

#[tokio::test]
async fn no_mark_commits_the_mark_before_the_delete_is_sent() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second) = (Attachment::owned("NMARKA22"), Attachment::owned("NMARKB22"));
    let server = start(&relay, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    let sending = in_flight(&server, &relay, &key).await;
    let marked = retirement(&server, &key);
    assert!(marked.starts_with("marked "), "{marked}");
    assert_eq!(
        server.sql(&format!(
            "select quiet_until > clock_timestamp() from blob_retirements where blob_key = '{key}'"
        )),
        "t"
    );
    assert_eq!(
        server.sql(
            "select count(*) from pg_stat_activity \
             where datname = current_database() and state like 'idle in transaction%'"
        ),
        "0"
    );
    retry_later(&server, second, BYTES).await;
    assert_eq!(pending(&server, &key), "0");

    relay.release(Stage::BeforeDelete, &key);
    finish(sending, 0).await;
    assert!(!server.bucket().contains(&key).await, "{key}");
    assert_eq!(retirement(&server, &key), "");
    reupload(&server, second, BYTES).await;
}

#[tokio::test]
async fn ignore_mark_an_authorization_while_a_mark_stands_answers_503_with_retry_after() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second) = (Attachment::owned("IGMRKA22"), Attachment::owned("IGMRKB22"));
    let server = start(&relay, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    let sending = in_flight(&server, &relay, &key).await;
    let marked = retirement(&server, &key);
    let seconds = retry_later(&server, second, BYTES).await;
    assert!(
        (1..=QUIET_AFTER_SIGNING).contains(&seconds),
        "Retry-After {seconds}"
    );
    quiet(&server, &key);
    assert_eq!(retry_later(&server, second, BYTES).await, 1);
    assert_eq!(retirement(&server, &key), marked);
    assert_eq!(pending(&server, &key), "0");

    relay.release(Stage::BeforeDelete, &key);
    finish(sending, 0).await;
    assert_eq!(retirement(&server, &key), "");
    reupload(&server, second, BYTES).await;
}

#[tokio::test]
async fn no_recheck_releases_a_key_that_gained_a_reference_after_the_scan() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second) = (Attachment::owned("NRCHKA22"), Attachment::owned("NRCHKB22"));
    let server = start(&relay, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    let mut holder = Holder::begin(
        &server,
        &format!("select pg_advisory_xact_lock({BLOB_LOCK_NAMESPACE}, hashtext('{key}'))"),
    );
    let scanned = collector(&server, &relay);
    lock_waiters(&server, holder.pid, "pg_advisory_xact_lock", 1, &[]).await;
    holder.run(&format!(
        "insert into file
         (library_id, item_key, blob_key, md5, blob_md5, filename, filesize, mtime, version)
         values ({OWNER_LIBRARY}, '{}', '{key}', '{key}', '{key}', 'retired.bin', {}, 9,
                 (select version from library where id = {OWNER_LIBRARY}))",
        second.item,
        BYTES.len()
    ));
    holder.commit();
    finish(scanned, 0).await;

    assert_eq!(deletes(&relay, &key), 0);
    assert_eq!(retirement(&server, &key), "");
    assert!(server.bucket().contains(&key).await, "{key}");
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn pending_ignored_keeps_a_key_that_a_pending_upload_names() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second) = (Attachment::owned("PNDIGA22"), Attachment::owned("PNDIGB22"));
    let server = start(&relay, &[first, second]).await;
    let key = key(BYTES);

    let landed = authorize(&server, first, BYTES).await;
    post(&server, &landed, BYTES).await;
    let waiting = authorize(&server, second, BYTES).await;
    assert_eq!(
        register(&server, first, &landed).await,
        StatusCode::NO_CONTENT
    );
    remove(&server, first).await;
    assert_eq!(retirement(&server, &key), "queued");
    due(&server, &key);
    finish(collector(&server, &relay), 0).await;

    assert_eq!(deletes(&relay, &key), 0);
    assert_eq!(retirement(&server, &key), "");
    assert_eq!(
        register(&server, second, &waiting).await,
        StatusCode::NO_CONTENT
    );
    serves(&server, second, BYTES).await;
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn queued_exists_issues_an_upload_for_a_key_that_only_the_queue_names() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let at = Attachment::owned("QDEXSA22");
    let server = start(&relay, &[at]).await;
    let key = key(BYTES);

    authorize(&server, at, BYTES).await;
    server.sql(&format!(
        "update pending_uploads set created_at = clock_timestamp() - interval '2 hours', \
             expires_at = clock_timestamp() - interval '2 minutes' where blob_key = '{key}'"
    ));
    let server = server
        .restart(config(&relay))
        .await
        .expect("server restarts and cleans up");
    assert_eq!(pending(&server, &key), "0");
    assert_eq!(retirement(&server, &key), "queued");
    assert!(!server.bucket().contains(&key).await, "{key}");

    let upload = authorize(&server, at, BYTES).await;
    assert_eq!(retirement(&server, &key), "");
    assert_eq!(pending(&server, &key), "1");
    post(&server, &upload, BYTES).await;
    assert_eq!(register(&server, at, &upload).await, StatusCode::NO_CONTENT);
    serves(&server, at, BYTES).await;
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn direct_cleanup_queues_the_key_and_never_sends_a_delete() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let at = Attachment::owned("DRCLNA22");
    let server = start(&relay, &[at]).await;
    let key = key(BYTES);

    let abandoned = authorize(&server, at, BYTES).await;
    post(&server, &abandoned, BYTES).await;
    server.sql(&format!(
        "update pending_uploads set created_at = clock_timestamp() - interval '2 hours', \
             expires_at = clock_timestamp() - interval '2 minutes' where blob_key = '{key}'"
    ));
    let server = server
        .restart(config(&relay))
        .await
        .expect("server restarts and cleans up");
    assert_eq!(pending(&server, &key), "0");
    assert_eq!(retirement(&server, &key), "queued");
    assert!(server.bucket().contains(&key).await, "{key}");

    let upload = authorize(&server, at, BYTES).await;
    post(&server, &upload, BYTES).await;
    let server = server
        .restart(config(&relay))
        .await
        .expect("server restarts and cleans up again");
    assert_eq!(register(&server, at, &upload).await, StatusCode::NO_CONTENT);
    finish(collector(&server, &relay), 0).await;
    assert!(
        relay
            .events()
            .iter()
            .all(|event| !matches!(event, Event::DeleteEntered(_))),
        "{:?}",
        relay.events()
    );
    serves(&server, at, BYTES).await;
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn exists_by_head_answers_exists_only_from_a_file_row() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second, third) = (
        Attachment::owned("EXHDAA22"),
        Attachment::owned("EXHDBB22"),
        Attachment::owned("EXHDCC22"),
    );
    let server = start(&relay, &[first, second, third]).await;
    let key = key(BYTES);
    store(&server, first, BYTES).await;
    remove(&server, first).await;
    assert!(server.bucket().contains(&key).await, "{key}");

    let before = relay.events().len();
    let upload = authorize(&server, second, BYTES).await;
    assert!(
        relay.events()[before..]
            .iter()
            .all(|event| !matches!(event, Event::Request { key: asked, .. } if *asked == key)),
        "authorization asked the bucket: {:?}",
        &relay.events()[before..]
    );
    assert_eq!(retirement(&server, &key), "");
    post(&server, &upload, BYTES).await;
    assert_eq!(
        register(&server, second, &upload).await,
        StatusCode::NO_CONTENT
    );

    let before = relay.events().len();
    let version = server.library_version(OWNER_LIBRARY).get();
    let exists = authorization(&server, third, BYTES).await;
    assert_eq!(exists.status, StatusCode::OK, "{exists:?}");
    assert_eq!(exists.json(), json!({"exists": 1}));
    assert_eq!(
        exists.header("Last-Modified-Version"),
        Some((version + 1).to_string().as_str())
    );
    assert_eq!(relay.events().len(), before, "{:?}", relay.events());
    serves(&server, third, BYTES).await;
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn short_wait_holds_a_retired_key_past_every_policy_it_issued() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let at = Attachment::owned("SHWAIT22");
    let server = start(&relay, &[at]).await;
    let key = key(BYTES);

    let upload = authorize(&server, at, BYTES).await;
    post(&server, &upload, BYTES).await;
    let posts_end = server.sql(&format!(
        "select expires_at::text from pending_uploads where blob_key = '{key}'"
    ));
    assert_eq!(register(&server, at, &upload).await, StatusCode::NO_CONTENT);
    let removal = server.sql("select clock_timestamp()::text");
    remove(&server, at).await;
    assert_eq!(
        server.sql(&format!(
            "select not_before >= '{posts_end}'::timestamptz + interval '60 seconds' \
                and not_before >= '{removal}'::timestamptz + interval '{RETIREMENT_WAIT} seconds' \
             from blob_retirements where blob_key = '{key}'"
        )),
        "t"
    );

    post(&server, &upload, BYTES).await;
    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &key), 0);
    assert_eq!(retirement(&server, &key), "queued");
    assert!(server.bucket().contains(&key).await, "{key}");
}

#[tokio::test]
async fn early_clear_lets_a_later_answer_clear_only_once_the_earlier_delete_is_dead() {
    let services = Services::shared().await;
    let (earlier, later) = (
        StorageRelay::start(services.s3_endpoint()),
        StorageRelay::start(services.s3_endpoint()),
    );
    let (first, second) = (Attachment::owned("ERLCLA22"), Attachment::owned("ERLCLB22"));
    let server = start(&earlier, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    let stale = in_flight(&server, &earlier, &key).await;
    finish(collector(&server, &later), 0).await;
    assert_eq!(deletes(&later, &key), 0);
    retry_later(&server, second, BYTES).await;

    tokio::time::sleep(Duration::from_secs(DELETE_URL_SECONDS + 2)).await;
    quiet(&server, &key);
    later.fault_deletes(&key, Some(DeleteFault::Refused));
    finish(collector(&server, &later), 1).await;
    assert_eq!(
        later.events().last(),
        Some(&Event::DeleteFaulted {
            key: key.clone(),
            status: 403
        })
    );
    assert_eq!(retirement(&server, &key), "queued");

    let upload = authorize(&server, second, BYTES).await;
    post(&server, &upload, BYTES).await;
    assert_eq!(
        register(&server, second, &upload).await,
        StatusCode::NO_CONTENT
    );
    earlier.release(Stage::BeforeDelete, &key);
    earlier
        .wait_for(&Event::Deleted {
            key: key.clone(),
            status: 403,
        })
        .await;
    finish(stale, 1).await;
    serves(&server, second, BYTES).await;
    files_name_stored_objects(&server).await;
}

#[tokio::test]
async fn no_token_ignores_an_answer_whose_mark_was_replaced() {
    let services = Services::shared().await;
    let (earlier, later) = (
        StorageRelay::start(services.s3_endpoint()),
        StorageRelay::start(services.s3_endpoint()),
    );
    let (first, second) = (Attachment::owned("NTKNAA22"), Attachment::owned("NTKNBB22"));
    let server = start(&earlier, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    earlier.fault_deletes(&key, Some(DeleteFault::Refused));
    earlier.hold(Stage::AfterDelete, &key);
    let stale = collector(&server, &earlier);
    earlier
        .wait_for(&Event::DeleteFaulted {
            key: key.clone(),
            status: 403,
        })
        .await;
    let first_mark = retirement(&server, &key);
    quiet(&server, &key);
    let current = in_flight(&server, &later, &key).await;
    let second_mark = retirement(&server, &key);
    assert!(second_mark.starts_with("marked "), "{second_mark}");
    assert_ne!(second_mark, first_mark);

    earlier.release(Stage::AfterDelete, &key);
    finish(stale, 1).await;
    assert_eq!(retirement(&server, &key), second_mark);
    retry_later(&server, second, BYTES).await;

    later.release(Stage::BeforeDelete, &key);
    finish(current, 0).await;
    assert!(!server.bucket().contains(&key).await, "{key}");
    assert_eq!(retirement(&server, &key), "");
    reupload(&server, second, BYTES).await;
}

#[tokio::test]
async fn an_unknown_answer_leaves_the_mark_and_a_later_run_takes_every_key() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (lost, unavailable, plain, later) = (
        Attachment::owned("UNKLST22"),
        Attachment::owned("UNKUNV22"),
        Attachment::owned("UNKPLN22"),
        Attachment::owned("UNKLTR22"),
    );
    let server = start(&relay, &[lost, unavailable, plain, later]).await;
    let contents: [&[u8]; 3] = [b"lost answer", b"unavailable", b"plain delete"];
    let mut keys = Vec::new();
    for (at, content) in [lost, unavailable, plain].into_iter().zip(contents) {
        keys.push(retired(&server, at, content).await);
    }
    relay.fault_deletes(&keys[0], Some(DeleteFault::LoseAnswer));
    relay.fault_deletes(&keys[1], Some(DeleteFault::Unavailable));

    finish(collector(&server, &relay), 1).await;
    for key in &keys {
        assert_eq!(deletes(&relay, key), 1, "{key}");
    }
    assert!(relay.events().contains(&Event::AnswerLost(keys[0].clone())));
    assert!(!server.bucket().contains(&keys[0]).await);
    assert!(server.bucket().contains(&keys[1]).await);
    assert!(retirement(&server, &keys[0]).starts_with("marked "));
    assert!(retirement(&server, &keys[1]).starts_with("marked "));
    assert_eq!(retirement(&server, &keys[2]), "");
    retry_later(&server, later, contents[0]).await;

    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &keys[0]), 1);
    relay.fault_deletes(&keys[0], None);
    relay.fault_deletes(&keys[1], None);
    quiet(&server, &keys[0]);
    quiet(&server, &keys[1]);
    finish(collector(&server, &relay), 0).await;
    assert!(relay.events().contains(&Event::Deleted {
        key: keys[0].clone(),
        status: 204,
    }));
    for key in &keys {
        assert_eq!(retirement(&server, key), "", "{key}");
        assert!(!server.bucket().contains(key).await, "{key}");
    }
}

#[tokio::test]
async fn two_libraries_with_the_same_bytes_share_one_object() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (owned, grouped) = (
        Attachment::owned("SHRUSR22"),
        Attachment::grouped("SHRGRP22"),
    );
    let server = start(&relay, &[owned, grouped]).await;
    store(&server, owned, BYTES).await;

    let before = relay.events().len();
    let exists = authorization(&server, grouped, BYTES).await;
    assert_eq!(exists.status, StatusCode::OK, "{exists:?}");
    assert_eq!(exists.json(), json!({"exists": 1}));
    assert_eq!(relay.events().len(), before, "{:?}", relay.events());
    assert_eq!(server.bucket().keys("").await, [key(BYTES)]);
    assert_eq!(
        server.sql(&format!(
            "select count(distinct library_id) || ' ' || count(distinct blob_key) \
             from file where blob_key = '{}'",
            key(BYTES)
        )),
        "2 1"
    );
    serves(&server, owned, BYTES).await;
    serves(&server, grouped, BYTES).await;
}

#[tokio::test]
async fn removing_one_of_two_libraries_keeps_the_shared_object() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (owned, grouped) = (
        Attachment::owned("KEPUSR22"),
        Attachment::grouped("KEPGRP22"),
    );
    let server = start(&relay, &[owned, grouped]).await;
    store(&server, owned, BYTES).await;
    assert_eq!(
        authorization(&server, grouped, BYTES).await.json(),
        json!({"exists": 1})
    );
    let key = key(BYTES);
    remove(&server, owned).await;
    assert_eq!(retirement(&server, &key), "queued");
    due(&server, &key);
    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &key), 0);
    assert_eq!(retirement(&server, &key), "");
    serves(&server, grouped, BYTES).await;
}

#[tokio::test]
async fn removing_both_libraries_deletes_the_shared_object_after_the_wait() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (owned, grouped) = (
        Attachment::owned("DELUSR22"),
        Attachment::grouped("DELGRP22"),
    );
    let server = start(&relay, &[owned, grouped]).await;
    let key = key(BYTES);
    store(&server, owned, BYTES).await;
    assert_eq!(
        authorization(&server, grouped, BYTES).await.json(),
        json!({"exists": 1})
    );
    remove(&server, owned).await;
    remove(&server, grouped).await;
    assert_eq!(retirement(&server, &key), "queued");

    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &key), 0);
    assert!(server.bucket().contains(&key).await, "{key}");
    due(&server, &key);
    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &key), 1);
    assert!(!server.bucket().contains(&key).await, "{key}");
    assert_eq!(retirement(&server, &key), "");
}

#[tokio::test]
async fn a_reupload_while_the_key_is_queued_transfers_again_and_keeps_the_file() {
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let (first, second) = (Attachment::owned("RUPLDA22"), Attachment::owned("RUPLDB22"));
    let server = start(&relay, &[first, second]).await;
    let key = retired(&server, first, BYTES).await;

    let upload = authorize(&server, second, BYTES).await;
    assert_eq!(retirement(&server, &key), "");
    let before = relay.events().len();
    post(&server, &upload, BYTES).await;
    assert!(
        relay.events()[before..]
            .iter()
            .any(|event| matches!(event, Event::Request { method, .. } if method == "POST")),
        "{:?}",
        &relay.events()[before..]
    );
    assert_eq!(
        register(&server, second, &upload).await,
        StatusCode::NO_CONTENT
    );
    finish(collector(&server, &relay), 0).await;
    assert_eq!(deletes(&relay, &key), 0);
    serves(&server, second, BYTES).await;
    files_name_stored_objects(&server).await;
}
