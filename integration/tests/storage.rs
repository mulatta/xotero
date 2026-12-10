use std::path::Path;
use std::time::Duration;

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use tokio::task::JoinHandle;

use crate::support::api::{Api, Request, Response};
use crate::support::ids::{ApiToken, Library, LibraryVersion, ObjectKey};
use crate::support::locks::{lock_waiters, Holder};
use crate::support::login::identity;
use crate::support::pg_relay::{CommitRelay, Outcome};
use crate::support::process::Process;
use crate::support::s3_stub::{Event, FakeProvider, Mode, Stage, StorageRelay};
use crate::support::seed::sha256_hex;
use crate::support::server::{KeySpec, Server, ServerConfig, OIDC_SUBJECT, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::upload::Upload;

const LIBRARY: Library = Library::User(OWNER);
const GC_TIMEOUT: Duration = Duration::from_secs(30);
const UPLOAD_TIMEOUT: u32 = 60;
const BLOB_LOCK_NAMESPACE: i64 = 1_481_593_922;

fn writer() -> ApiToken {
    ApiToken::new("StorageWriter23456789AB")
}

fn reader() -> ApiToken {
    ApiToken::new("StorageReader23456789AB")
}

fn config() -> ServerConfig {
    ServerConfig::owner_keys(
        KeySpec::read_write(&writer()),
        vec![KeySpec::read_only(&reader())],
    )
}

fn md5_hex(bytes: &[u8]) -> String {
    format!("{:x}", Md5::digest(bytes))
}

fn file_path(item: ObjectKey) -> String {
    LIBRARY.path(&format!("/items/{item}/file"))
}

async fn create_items(server: &Server<'_>, items: Value) {
    let version = server.library_version(OWNER_LIBRARY);
    let created = server
        .api()
        .post(&LIBRARY.path("/items"))
        .key(&writer())
        .unmodified_since(version)
        .json(&items)
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    assert_eq!(created.json()["failed"], json!({}), "{created:?}");
}

async fn create_attachment(server: &Server<'_>, item: ObjectKey) {
    create_items(
        server,
        json!([{"key": item.to_string(), "itemType": "attachment", "linkMode": "imported_file"}]),
    )
    .await;
}

enum Precondition<'a> {
    Absent,
    Matches(&'a str),
}

struct Declared<'a> {
    md5: &'a str,
    filename: &'a str,
    size: usize,
    mtime: &'a str,
}

async fn authorize(
    api: &Api,
    item: ObjectKey,
    precondition: Precondition<'_>,
    declared: Declared<'_>,
) -> Upload {
    let (name, value) = match precondition {
        Precondition::Absent => ("If-None-Match", "*"),
        Precondition::Matches(md5) => ("If-Match", md5),
    };
    let authorized = api
        .post(&file_path(item))
        .key(&writer())
        .header(name, value)
        .form(&[
            ("md5", declared.md5),
            ("filename", declared.filename),
            ("filesize", declared.size.to_string().as_str()),
            ("mtime", declared.mtime),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{item}: {authorized:?}");
    Upload::parse(&authorized.json())
}

async fn register(api: &Api, item: ObjectKey, token: &str) -> StatusCode {
    api.post(&file_path(item))
        .key(&writer())
        .form(&[("upload", token)])
        .send()
        .await
        .status
}

fn spawn_register(server: &Server<'_>, item: ObjectKey, token: &str) -> JoinHandle<Response> {
    let (api, token) = (server.api(), token.to_owned());
    tokio::spawn(async move {
        api.post(&file_path(item))
            .key(&writer())
            .form(&[("upload", token.as_str())])
            .send()
            .await
    })
}

fn spawn_file_request(
    server: &Server<'_>,
    item: ObjectKey,
    key: &ApiToken,
) -> JoinHandle<Response> {
    let (api, key) = (server.api(), key.clone());
    tokio::spawn(async move { api.get(&file_path(item)).key(&key).send().await })
}

async fn signed(api: &Api, item: ObjectKey, key: &ApiToken) -> String {
    let redirect = api.get(&file_path(item)).key(key).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{item}: {redirect:?}");
    redirect
        .header("Location")
        .expect("signed download URL")
        .to_owned()
}

async fn download(api: &Api, url: &str) -> (StatusCode, Vec<u8>) {
    let downloaded = api.url(Method::GET, url).send().await;
    (downloaded.status, downloaded.body)
}

#[derive(Clone)]
struct Candidate {
    token: String,
    blob: String,
    md5: String,
}

async fn candidate(
    server: &Server<'_>,
    item: ObjectKey,
    content: &[u8],
    prior: Option<&str>,
) -> Candidate {
    let api = server.api();
    let md5 = md5_hex(content);
    let precondition = prior.map_or(Precondition::Absent, Precondition::Matches);
    let declared = Declared {
        md5: &md5,
        filename: "fixture",
        size: content.len(),
        mtime: "9",
    };
    let upload = authorize(&api, item, precondition, declared).await;
    let token_hash = sha256_hex(upload.key.as_bytes());
    let uploaded = upload.send(&api, content).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{item}: {uploaded:?}");
    let blob = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{token_hash}', 'hex')"
    ));
    Candidate {
        token: upload.key,
        blob,
        md5,
    }
}

fn registration_state(server: &Server, item: ObjectKey) -> Value {
    let state = server.sql(&format!(
        "select jsonb_build_object(
           'library', (select version from library where id = {OWNER_LIBRARY}),
           'file', (select to_jsonb(f) from file f
                    where library_id = {OWNER_LIBRARY} and item_key = '{item}'),
           'object', (select to_jsonb(o) from object o
                      where library_id = {OWNER_LIBRARY} and key = '{item}' and kind = 'item'),
           'pending', (select coalesce(jsonb_agg(to_jsonb(p) - 'state' order by token_hash), '[]')
                       from pending_uploads p
                       where library_id = {OWNER_LIBRARY} and item_key = '{item}'),
           'retirements', (select coalesce(jsonb_agg(to_jsonb(r) order by blob_key), '[]')
                           from blob_retirements r))"
    ));
    serde_json::from_str(&state).expect("registration state is JSON")
}

async fn assert_registered(
    server: &Server<'_>,
    item: ObjectKey,
    candidate: &Candidate,
    content: &[u8],
    version: i64,
) -> Value {
    let state = registration_state(server, item);
    assert_eq!(state["library"], json!(version), "{item}: {state}");
    assert_eq!(state["file"]["blob_key"], json!(candidate.blob), "{state}");
    assert_eq!(state["file"]["md5"], json!(candidate.md5), "{state}");
    assert_eq!(state["file"]["version"], json!(version), "{state}");
    assert_eq!(state["object"]["version"], json!(version), "{state}");
    assert_eq!(
        state["object"]["data"]["md5"],
        json!(candidate.md5),
        "{state}"
    );
    assert_eq!(
        state["object"]["data"]["version"],
        json!(version),
        "{state}"
    );
    let api = server.api();
    let url = signed(&api, item, &writer()).await;
    assert_eq!(
        download(&api, &url).await,
        (StatusCode::OK, content.to_vec())
    );
    state
}

fn clock(server: &Server) -> String {
    server.sql("select clock_timestamp()::text")
}

fn assert_retired_after(server: &Server, blob: &str, since: &str, seconds: i64) {
    let row = server.sql(&format!(
        "select not_before::text || ' ' \
                || (not_before >= '{since}'::timestamptz + interval '{seconds} seconds')::text \
         from blob_retirements where blob_key = '{blob}'"
    ));
    assert!(
        row.ends_with(" true"),
        "{blob} not_before {row:?} is not {seconds} s after {since}"
    );
}

fn upload_state(server: &Server, blob: &str) -> String {
    server.sql(&format!(
        "select state from pending_uploads where blob_key = '{blob}'"
    ))
}

fn retirement(server: &Server, blob: &str) -> String {
    server.sql(&format!(
        "select state from blob_retirements where blob_key = '{blob}'"
    ))
}

fn retirements(server: &Server, blobs: &[&str]) -> String {
    let blobs = blobs.join("','");
    server.sql(&format!(
        "select count(*) from blob_retirements where blob_key in ('{blobs}')"
    ))
}

fn due(server: &Server, blob: &str) {
    server.sql(&format!(
        "update blob_retirements \
         set not_before = clock_timestamp() - interval '1 second', retry_after = '-infinity' \
         where blob_key = '{blob}'"
    ));
}

fn relayed_config(relay: &StorageRelay) -> ServerConfig {
    ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..config()
    }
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

async fn gc(server: &Server<'_>, relay: &StorageRelay) {
    finish(server.collect_garbage(&relayed_config(relay)), 0).await;
}

fn spawn_items(
    server: &Server<'_>,
    version: LibraryVersion,
    batch: &Value,
) -> JoinHandle<Response> {
    let (api, batch) = (server.api(), batch.clone());
    tokio::spawn(async move {
        api.post(&LIBRARY.path("/items"))
            .key(&writer())
            .unmodified_since(version)
            .json(&batch)
            .send()
            .await
    })
}

fn mutated(
    server: &Server,
    version: LibraryVersion,
    batch: &Value,
    response: &Response,
) -> (i64, Value) {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let result = response.json();
    assert_eq!(result["failed"], json!({}), "{result}");
    let objects = batch.as_array().expect("batch is an array").len();
    let fresh = LibraryVersion::new(version.get() + i64::try_from(objects).expect("batch size"));
    assert_eq!(response.version(), Ok(fresh));
    assert_eq!(server.library_version(OWNER_LIBRARY), fresh);
    (fresh.get(), result["successful"].clone())
}

async fn mutate(server: &Server<'_>, batch: Value) -> (i64, Value) {
    let version = server.library_version(OWNER_LIBRARY);
    let response = spawn_items(server, version, &batch)
        .await
        .expect("item write");
    mutated(server, version, &batch, &response)
}

async fn mutate_refused(server: &Server<'_>, batch: Value) -> i64 {
    let version = server.library_version(OWNER_LIBRARY);
    let response = spawn_items(server, version, &batch)
        .await
        .expect("item write");
    assert_eq!(
        response.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{response:?}"
    );
    version.get()
}

async fn remove(server: &Server<'_>, keys: &[ObjectKey], expected: StatusCode) -> i64 {
    let version = server.library_version(OWNER_LIBRARY);
    let keys: Vec<String> = keys.iter().map(ObjectKey::to_string).collect();
    let removed = server
        .api()
        .delete(&LIBRARY.path(&format!("/items?itemKey={}", keys.join(","))))
        .key(&writer())
        .unmodified_since(version)
        .send()
        .await;
    assert_eq!(removed.status, expected, "{keys:?}: {removed:?}");
    if expected == StatusCode::NO_CONTENT {
        let fresh = LibraryVersion::new(version.get() + 1);
        assert_eq!(removed.version(), Ok(fresh));
        assert_eq!(server.library_version(OWNER_LIBRARY), fresh);
        for key in &keys {
            assert_eq!(
                server.sql(&format!(
                    "select version from deletion
                     where library_id = {OWNER_LIBRARY} and kind = 'item' and key = '{key}'"
                )),
                fresh.to_string(),
                "{key}"
            );
        }
    }
    version.get()
}

fn file_count(server: &Server, item: ObjectKey) -> String {
    server.sql(&format!(
        "select count(*) from file where library_id = {OWNER_LIBRARY} and item_key = '{item}'"
    ))
}

fn set_cookie(response: &Response, name: &str) -> String {
    response
        .headers
        .get_all("set-cookie")
        .iter()
        .find_map(|value| {
            let (token, _) = value
                .to_str()
                .ok()?
                .strip_prefix(name)?
                .strip_prefix('=')?
                .split_once(';')?;
            Some(token.to_owned())
        })
        .unwrap_or_else(|| panic!("{name}: {response:?}"))
}

fn vcdiff_int(mut value: usize) -> Vec<u8> {
    let mut bytes = vec![(value & 127) as u8];
    value >>= 7;
    while value > 0 {
        bytes.insert(0, 128 | (value & 127) as u8);
        value >>= 7;
    }
    bytes
}

fn append_newline_delta(source_size: usize) -> Vec<u8> {
    let copy_then_add = [vec![19], vcdiff_int(source_size), vec![2]].concat();
    let window = [
        vcdiff_int(source_size + 1),
        vec![0, 1],
        vcdiff_int(copy_then_add.len()),
        vec![1, b'\n'],
        copy_then_add,
        vec![0],
    ]
    .concat();
    [
        vec![0xd6, 0xc3, 0xc4, 0, 0, 1],
        vcdiff_int(source_size),
        vec![0],
        vcdiff_int(window.len()),
        window,
    ]
    .concat()
}

#[tokio::test]
async fn pdf_delta_stores_a_multipart_object_under_an_encoded_key() {
    let services = Services::shared().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = Server::start(services, relayed_config(&relay))
        .await
        .expect("server starts");
    let api = server.api();
    let item = ObjectKey::new("PDFPATCH");
    let filename = "delta.pdf";
    create_items(
        &server,
        json!([{"key": item.to_string(), "itemType": "attachment", "linkMode": "imported_file",
                "contentType": "application/pdf", "filename": filename}]),
    )
    .await;
    let mut source = b"%PDF-1.4\n".to_vec();
    source.resize(9 * 1024 * 1024, 0);
    let source_md5 = md5_hex(&source);
    let declared = Declared {
        md5: &source_md5,
        filename,
        size: source.len(),
        mtime: "1",
    };
    let upload = authorize(&api, item, Precondition::Absent, declared).await;
    let uploaded = upload.send(&api, &source).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(
        register(&api, item, &upload.key).await,
        StatusCode::NO_CONTENT
    );

    let origin = server.public_url();
    let challenge = api.get("/xotero/web/session").send().await;
    assert_eq!(challenge.status, StatusCode::OK, "{challenge:?}");
    let browser = format!(
        "__Host-xotero-browser={}",
        set_cookie(&challenge, "__Host-xotero-browser")
    );
    let login = identity(OIDC_SUBJECT)
        .iter()
        .fold(api.post("/xotero/web/session"), |request, (name, value)| {
            request.header(name, value)
        })
        .header("Origin", &origin)
        .header("Cookie", &browser)
        .header(
            "X-Xotero-CSRF",
            challenge.json()["csrfToken"].as_str().expect("challenge"),
        )
        .send()
        .await;
    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    let cookies = format!(
        "{browser}; __Host-xotero-session={}",
        set_cookie(&login, "__Host-xotero-session")
    );
    let csrf = login.json()["csrfToken"]
        .as_str()
        .expect("session csrf")
        .to_owned();
    let web = |request: Request| {
        request
            .header("Origin", &origin)
            .header("Cookie", &cookies)
            .header("X-Xotero-CSRF", &csrf)
            .header("If-Match", &source_md5)
    };

    let target = [source.as_slice(), b"\n"].concat();
    let file = format!("/xotero/web/api{}", file_path(item));
    let authorized = web(api.post(&file))
        .form(&[
            ("md5", md5_hex(&target).as_str()),
            ("filename", filename),
            ("filesize", target.len().to_string().as_str()),
            ("mtime", "2"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let token = Upload::parse(&authorized.json()).key;
    let blob = format!("libraries/{OWNER_LIBRARY}/uploads/sdk space+%?#/delta");
    server.sql(&format!(
        "update pending_uploads set blob_key = '{blob}' \
         where token_hash = decode('{}', 'hex')",
        sha256_hex(token.as_bytes())
    ));
    let patched = web(api.patch(&format!("{file}?algorithm=xdelta&upload={token}")))
        .body(append_newline_delta(source.len()))
        .send()
        .await;
    assert_eq!(patched.status, StatusCode::NO_CONTENT, "{patched:?}");

    let events = relay.events();
    for method in ["POST", "PUT"] {
        let request = Event::Request {
            method: method.to_owned(),
            key: blob.clone(),
        };
        assert!(events.contains(&request), "{method} {blob}: {events:?}");
    }
    let location = signed(&api, item, &writer()).await;
    let (status, downloaded) = download(&api, &location).await;
    assert_eq!(status, StatusCode::OK);
    assert!(downloaded == target, "{item} downloaded other bytes");
}

#[tokio::test]
async fn provider_failures_never_publish_or_mark_uploads_complete() {
    let services = Services::dedicated().await;
    let config = ServerConfig {
        upload_timeout: Some(UPLOAD_TIMEOUT),
        ..config()
    };
    let server = Server::start(&services, config)
        .await
        .expect("server starts");
    let api = server.api();
    let item = ObjectKey::new("PRVFAL22");
    create_attachment(&server, item).await;
    let stored = candidate(&server, item, b"provider-baseline", None).await;
    assert_eq!(
        register(&api, item, &stored.token).await,
        StatusCode::NO_CONTENT
    );
    let mut refused = Vec::new();
    for status in [None, Some(403), Some(503)] {
        let content = format!("refused-{status:?}");
        let pending = candidate(&server, item, content.as_bytes(), Some(&stored.md5)).await;
        refused.push((status, pending));
    }

    services.stop_rustfs();
    let bucket = server.bucket_name();
    let mut provider = None;
    for (status, pending) in &refused {
        if let Some(status) = *status {
            provider
                .get_or_insert_with(|| {
                    FakeProvider::bind(services.s3_endpoint(), bucket, Mode::Refuse(status))
                })
                .set_mode(Mode::Refuse(status));
        }
        let before = server.library_version(OWNER_LIBRARY);
        let authorized_until = server.sql(&format!(
            "with shortened as (
               update pending_uploads set expires_at = clock_timestamp() + interval '10 seconds'
               where blob_key = '{}' returning expires_at)
             select expires_at::text from shortened",
            pending.blob
        ));
        let registration = spawn_register(&server, item, &pending.token)
            .await
            .expect("registration task");
        assert_eq!(
            registration.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "{registration:?}"
        );
        let retained = if *status != Some(503) {
            format!("expires_at = '{authorized_until}'::timestamptz")
        } else {
            format!(
                "expires_at between clock_timestamp() + interval '{} seconds'
                     and clock_timestamp() + interval '{UPLOAD_TIMEOUT} seconds'",
                UPLOAD_TIMEOUT - 10
            )
        };
        assert_eq!(
            server.sql(&format!(
                "select state || ' ' || ({retained})::text
                 from pending_uploads where blob_key = '{}'",
                pending.blob
            )),
            "discarded true",
            "{status:?}"
        );
        assert_eq!(
            register(&api, item, &pending.token).await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(server.library_version(OWNER_LIBRARY), before);

        let (Some(status), Some(provider)) = (status, &provider) else {
            continue;
        };
        let wire = provider.take_wire();
        let copied = wire
            .iter()
            .find(|exchange| exchange.method == "PUT")
            .unwrap_or_else(|| panic!("no copy reached the provider: {wire:?}"));
        assert_eq!(
            copied.target,
            format!("/{bucket}/{}", pending.blob),
            "{wire:?}"
        );
        assert_eq!(copied.status, *status, "{wire:?}");
    }
}

#[tokio::test]
async fn the_current_schema_enforces_blob_retirement_and_storage_policy_constraints() {
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    for (statement, constraint) in [
        (
            "insert into storage_policy values (false, 0)",
            "storage_policy_singleton_check",
        ),
        (
            "update storage_policy set max_issued_presign_ttl = -1",
            "storage_policy_max_issued_presign_ttl_check",
        ),
        (
            "insert into blob_retirements (blob_key, not_before) values ('', now())",
            "blob_retirements_blob_key_check",
        ),
        (
            "insert into blob_retirements (blob_key, not_before, state) values ('x', now(), 'deleted')",
            "blob_retirements_check",
        ),
    ] {
        let error = server
            .try_sql(statement)
            .expect_err(statement);
        assert!(
            error.contains(&format!("violates check constraint \"{constraint}\"")),
            "{statement}: {error}"
        );
    }
}

async fn overlapping_registrations_publish_one_candidate(
    server: &Server<'_>,
    relay: &StorageRelay,
) {
    let api = server.api();
    let bucket = server.bucket();
    for (same_token, item) in [
        (false, ObjectKey::new("RACEDT22")),
        (true, ObjectKey::new("RACEST22")),
    ] {
        create_attachment(server, item).await;
        let baseline = candidate(server, item, b"race-baseline", None).await;
        assert_eq!(
            register(&api, item, &baseline.token).await,
            StatusCode::NO_CONTENT
        );
        let contents: [&[u8]; 2] = [b"race-first", b"race-second"];
        let first = candidate(server, item, contents[0], Some(&baseline.md5)).await;
        let second = if same_token {
            first.clone()
        } else {
            candidate(server, item, contents[1], Some(&baseline.md5)).await
        };
        let candidates = [first, second];
        assert!(candidates.iter().all(|c| c.md5 != baseline.md5));
        let version = server.library_version(OWNER_LIBRARY);
        let (lock, fragment) = if same_token {
            (
                format!(
                    "select 1 from pending_uploads where token_hash = decode('{}', 'hex') for update",
                    sha256_hex(candidates[0].token.as_bytes())
                ),
                "update pending_uploads",
            )
        } else {
            (
                format!("select 1 from library where id = {OWNER_LIBRARY} for update"),
                "select version from library",
            )
        };
        let copied: &[Candidate] = if same_token { &[] } else { &candidates };
        for copy in copied {
            relay.hold(Stage::Copy, &copy.blob);
        }
        let claimed = same_token.then(|| Holder::begin(server, &lock));
        let requests = [
            spawn_register(server, item, &candidates[0].token),
            spawn_register(server, item, &candidates[1].token),
        ];
        for copy in copied {
            relay
                .wait_for(&Event::Held {
                    stage: Stage::Copy,
                    key: copy.blob.clone(),
                    bytes: 0,
                })
                .await;
        }
        let holder = claimed.unwrap_or_else(|| Holder::begin(server, &lock));
        for copy in copied {
            relay.release(Stage::Copy, &copy.blob);
        }
        lock_waiters(
            server,
            holder.pid,
            fragment,
            2,
            &[&requests[0], &requests[1]],
        )
        .await;
        for copy in copied {
            assert_eq!(upload_state(server, &copy.blob), "uploaded");
        }
        holder.rollback();
        let mut statuses = Vec::new();
        for request in requests {
            statuses.push(request.await.expect("registration task").status);
        }
        let loser = if same_token {
            StatusCode::CONFLICT
        } else {
            StatusCode::PRECONDITION_FAILED
        };
        let mut sorted = statuses.clone();
        sorted.sort_unstable();
        assert_eq!(sorted, [StatusCode::NO_CONTENT, loser], "{item}");
        let winner = statuses
            .iter()
            .position(|status| *status == StatusCode::NO_CONTENT)
            .expect("one registration won");
        let content = contents[if same_token { 0 } else { winner }];
        let won = &candidates[winner];
        let state = assert_registered(server, item, won, content, version.get() + 1).await;
        for candidate in &candidates {
            assert_eq!(
                register(&api, item, &candidate.token).await,
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(registration_state(server, item), state);
        assert!(bucket.contains(&baseline.blob).await, "{}", baseline.blob);
        assert!(bucket.contains(&won.blob).await, "{}", won.blob);
    }
}

async fn a_lost_commit_reply_leaves_the_committed_registration<'s>(
    server: Server<'s>,
    relay: &StorageRelay,
    postgres: &Path,
) -> Server<'s> {
    let commit_relay = CommitRelay::start(&server.dir().join("relay"), postgres);
    let routed = ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        database_socket_dir: Some(commit_relay.dir().to_owned()),
        ..config()
    };
    let server = server
        .restart(routed)
        .await
        .expect("server restarts behind the relays");
    let api = server.api();
    let bucket = server.bucket();
    let item = ObjectKey::new("ACKLST22");
    create_attachment(&server, item).await;
    let old = candidate(&server, item, b"ack-old", None).await;
    assert_eq!(
        register(&api, item, &old.token).await,
        StatusCode::NO_CONTENT
    );
    let new = candidate(&server, item, b"ack-new", Some(&old.md5)).await;
    let before = registration_state(&server, item);
    let url = signed(&api, item, &writer()).await;
    assert_eq!(
        download(&api, &url).await,
        (StatusCode::OK, b"ack-old".to_vec())
    );
    assert!(
        relay.events().contains(&Event::Request {
            method: "GET".to_owned(),
            key: old.blob.clone(),
        }),
        "the signed URL bypassed the storage relay"
    );

    relay.hold(Stage::Copy, &new.blob);
    let request = spawn_register(&server, item, &new.token);
    relay
        .wait_for(&Event::Held {
            stage: Stage::Copy,
            key: new.blob.clone(),
            bytes: 0,
        })
        .await;
    let holder = Holder::begin(
        &server,
        &format!("select 1 from library where id = {OWNER_LIBRARY} for update"),
    );
    relay.release(Stage::Copy, &new.blob);
    let waiting = lock_waiters(
        &server,
        holder.pid,
        "select version from library",
        1,
        &[&request],
    )
    .await;
    commit_relay.arm(waiting[0]);
    holder.rollback();
    let answered = request.await.expect("registration task");
    assert_eq!(
        answered.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{answered:?}"
    );
    assert_eq!(
        commit_relay.outcome().await,
        Outcome::ReplyWithheld {
            pid: waiting[0],
            command_complete: b"COMMIT\0".to_vec(),
            ready_for_query: b"I".to_vec(),
        }
    );
    let library = before["library"].as_i64().expect("library version");
    let after = assert_registered(&server, item, &new, b"ack-new", library + 1).await;
    assert_eq!(after["pending"], json!([]));
    assert!(
        after["retirements"]
            .as_array()
            .expect("retirements")
            .iter()
            .any(|row| row["blob_key"] == json!(old.blob) && row["state"] == "queued"),
        "{after}"
    );
    assert!(bucket.contains(&old.blob).await, "{}", old.blob);
    assert!(bucket.contains(&new.blob).await, "{}", new.blob);
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(registration_state(&server, item), after);
    assert!(
        !relay
            .events()
            .contains(&Event::DeleteEntered(new.blob.clone())),
        "the server deleted the committed candidate"
    );
    server
        .restart(config())
        .await
        .expect("server restarts on direct routes")
}

async fn conversion_retires_the_removed_file(server: &Server<'_>, ttl: i64) {
    let api = server.api();
    let item = ObjectKey::new("RTCNVR22");
    create_attachment(server, item).await;
    let converted = candidate(server, item, b"conversion-bytes", None).await;
    assert_eq!(
        register(&api, item, &converted.token).await,
        StatusCode::NO_CONTENT
    );
    let conversion_url = signed(&api, item, &writer()).await;
    let (partial_version, result) = mutate(
        server,
        json!([{"key": item.to_string(), "lastRead": 7,
                "futureField": {"nested": [3, "preserved"]}}]),
    )
    .await;
    assert_eq!(result["0"]["data"]["itemType"], "attachment", "{result}");
    assert_eq!(result["0"]["data"]["linkMode"], "imported_file", "{result}");
    assert_eq!(
        server.sql(&format!(
            "select blob_key from file where library_id = {OWNER_LIBRARY} and item_key = '{item}'"
        )),
        converted.blob
    );
    assert_eq!(retirements(server, &[&converted.blob]), "0");
    let url = signed(&api, item, &writer()).await;
    assert_eq!(
        download(&api, &url).await,
        (StatusCode::OK, b"conversion-bytes".to_vec())
    );
    let conversion_start = clock(server);
    let (conversion_version, result) = mutate(
        server,
        json!([{"key": item.to_string(), "itemType": "book"}]),
    )
    .await;
    assert_eq!(conversion_version, partial_version + 1);
    assert_eq!(
        result["0"]["data"]["futureField"],
        json!({"nested": [3, "preserved"]})
    );
    assert_eq!(
        server.sql(&format!(
            "select version from object where library_id = {OWNER_LIBRARY} and key = '{item}'"
        )),
        conversion_version.to_string()
    );
    assert_eq!(file_count(server, item), "0");
    let gone = api.get(&file_path(item)).key(&writer()).send().await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND, "{gone:?}");
    assert_eq!(retirements(server, &[&converted.blob]), "1");
    assert_retired_after(server, &converted.blob, &conversion_start, ttl + 60);
    assert_eq!(
        download(&api, &conversion_url).await,
        (StatusCode::OK, b"conversion-bytes".to_vec())
    );

    let item = ObjectKey::new("RTDUPL22");
    create_attachment(server, item).await;
    let duplicate = candidate(server, item, b"duplicate-bytes", None).await;
    assert_eq!(
        register(&api, item, &duplicate.token).await,
        StatusCode::NO_CONTENT
    );
    let (duplicate_version, result) = mutate(
        server,
        json!([
            {"key": item.to_string(), "itemType": "book", "futureField": {"kept": true}},
            {"key": item.to_string(), "itemType": "attachment"}
        ]),
    )
    .await;
    assert_eq!(result["0"]["data"]["itemType"], "book", "{result}");
    assert_eq!(result["1"]["data"]["itemType"], "attachment", "{result}");
    assert_eq!(result["1"]["data"]["linkMode"], "imported_file", "{result}");
    assert_eq!(result["1"]["data"]["futureField"], json!({"kept": true}));
    assert_eq!(result["0"]["version"], json!(duplicate_version - 1));
    assert_eq!(result["1"]["version"], json!(duplicate_version));
    assert_eq!(file_count(server, item), "0");
    assert_eq!(retirement(server, &duplicate.blob), "queued");
}

async fn shared_bytes_wait_for_the_last_reference(
    server: &Server<'_>,
    relay: &StorageRelay,
    ttl: i64,
) {
    let api = server.api();
    let bucket = server.bucket();
    let (first, last) = (ObjectKey::new("RTSHRA22"), ObjectKey::new("RTSHRB22"));
    create_attachment(server, first).await;
    create_attachment(server, last).await;
    let shared = candidate(server, first, b"shared-removal", None).await;
    assert_eq!(
        register(&api, first, &shared.token).await,
        StatusCode::NO_CONTENT
    );
    server.sql(&format!(
        "insert into file
         (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
         select library_id, '{last}', md5, blob_md5, filename, filesize, mtime, version, blob_key
         from file where library_id = {OWNER_LIBRARY} and item_key = '{first}'"
    ));
    let shared_url = signed(&api, last, &writer()).await;
    let blob = shared.blob.as_str();
    let not_before = || {
        server.sql(&format!(
            "select not_before::text from blob_retirements where blob_key = '{blob}'"
        ))
    };
    let expected = (StatusCode::OK, b"shared-removal".to_vec());

    remove(server, &[first], StatusCode::NO_CONTENT).await;
    let first_deadline = not_before();
    assert_eq!(download(&api, &shared_url).await, expected);
    due(server, blob);
    gc(server, relay).await;
    assert!(bucket.contains(blob).await, "{blob}");
    let url = signed(&api, last, &writer()).await;
    assert_eq!(download(&api, &url).await, expected);
    server.sql(&format!(
        "update blob_retirements set not_before = '{first_deadline}' where blob_key = '{blob}'"
    ));
    let last_removal_start = clock(server);
    remove(server, &[last], StatusCode::NO_CONTENT).await;
    let last_deadline = not_before();
    assert_eq!(
        server.sql(&format!(
            "select '{last_deadline}'::timestamptz > '{first_deadline}'::timestamptz"
        )),
        "t"
    );
    assert_retired_after(server, blob, &last_removal_start, ttl + 60);
    assert_eq!(download(&api, &shared_url).await, expected);
    gc(server, relay).await;
    assert!(bucket.contains(blob).await, "{blob}");
    due(server, blob);
    gc(server, relay).await;
    gc(server, relay).await;
    assert!(!bucket.contains(blob).await, "{blob}");
    assert_eq!(retirement(server, blob), "deleted");
    let deletes = relay
        .events()
        .into_iter()
        .filter(|event| matches!(event, Event::Deleted { key, .. } if key == blob))
        .count();
    assert_eq!(deletes, 1);
}

struct Batch {
    keys: [ObjectKey; 2],
    blobs: [String; 2],
    files: String,
    objects: String,
}

impl Batch {
    fn files(server: &Server, keys: [ObjectKey; 2]) -> String {
        server.sql(&format!(
            "select json_agg(json_build_array(item_key, blob_key, version) order by item_key)
             from file where library_id = {OWNER_LIBRARY} and item_key in ('{}', '{}')",
            keys[0], keys[1]
        ))
    }

    fn objects(server: &Server, keys: [ObjectKey; 2]) -> String {
        server.sql(&format!(
            "select json_agg(json_build_array(key, data, version) order by key)
             from object where library_id = {OWNER_LIBRARY} and key in ('{}', '{}')",
            keys[0], keys[1]
        ))
    }

    fn assert_restored(&self, server: &Server, version: i64) {
        assert_eq!(
            server.library_version(OWNER_LIBRARY),
            LibraryVersion::new(version)
        );
        assert_eq!(Self::files(server, self.keys), self.files);
        assert_eq!(Self::objects(server, self.keys), self.objects);
        assert_eq!(retirements(server, &[&self.blobs[0], &self.blobs[1]]), "0");
    }
}

fn failing_trigger(server: &Server, timing: &str, table: &str, key: ObjectKey) {
    server.sql(&format!(
        "create function checkpoint10_fail() returns trigger language plpgsql as $$
         begin if new.key = '{key}' then raise exception 'checkpoint10 mutation failure'; end if;
         return new; end $$;
         create trigger checkpoint10_fail {timing} on {table}
         for each row execute function checkpoint10_fail()"
    ));
}

fn drop_failing_trigger(server: &Server, table: &str) {
    server.sql(&format!(
        "drop trigger checkpoint10_fail on {table}; drop function checkpoint10_fail()"
    ));
}

async fn failed_batches_restore_pointers(server: &Server<'_>) -> Batch {
    let api = server.api();
    let keys = [ObjectKey::new("RTATMA22"), ObjectKey::new("RTATMB22")];
    let mut blobs = Vec::new();
    for key in keys {
        create_attachment(server, key).await;
        let staged = candidate(server, key, key.to_string().as_bytes(), None).await;
        assert_eq!(
            register(&api, key, &staged.token).await,
            StatusCode::NO_CONTENT
        );
        blobs.push(staged.blob);
    }
    let batch = Batch {
        keys,
        blobs: blobs.try_into().expect("two blobs"),
        files: Batch::files(server, keys),
        objects: Batch::objects(server, keys),
    };

    failing_trigger(server, "before insert", "deletion", keys[1]);
    let version = remove(server, &keys, StatusCode::INTERNAL_SERVER_ERROR).await;
    batch.assert_restored(server, version);
    drop_failing_trigger(server, "deletion");

    failing_trigger(server, "before update", "object", keys[1]);
    let version = mutate_refused(
        server,
        json!([
            {"key": keys[0].to_string(), "itemType": "book"},
            {"key": keys[1].to_string(), "itemType": "book"}
        ]),
    )
    .await;
    batch.assert_restored(server, version);
    drop_failing_trigger(server, "object");
    batch
}

async fn batch_removal_locks_every_blob_before_retiring(
    server: &Server<'_>,
    batch: &Batch,
    ttl: i64,
) {
    let ordered: Vec<(String, String, i64)> = serde_json::from_str(&server.sql(&format!(
        "select json_agg(json_build_array(item_key, blob_key, hashtext(blob_key))
                         order by hashtext(blob_key))
         from file where library_id = {OWNER_LIBRARY} and item_key in ('{}', '{}')",
        batch.keys[0], batch.keys[1]
    )))
    .expect("ordered blob locks");
    assert_ne!(ordered[0].2, ordered[1].2, "{ordered:?}");
    let holder = Holder::begin(
        server,
        &format!(
            "select pg_advisory_xact_lock({BLOB_LOCK_NAMESPACE}, {})",
            ordered[1].2
        ),
    );
    let version = server.library_version(OWNER_LIBRARY);
    let books = json!([
        {"key": ordered[1].0, "itemType": "book"},
        {"key": ordered[0].0, "itemType": "book"}
    ]);
    let mutation = spawn_items(server, version, &books);
    let waiting = lock_waiters(server, holder.pid, "pg_advisory_xact_lock", 1, &[&mutation]).await;
    let unsigned = |id: i64| id.rem_euclid(1 << 32);
    assert_eq!(
        server.sql(&format!(
            "select string_agg(objid::bigint || ':' || granted, ',' order by granted desc)
             from pg_locks
             where pid = {} and locktype = 'advisory' and classid = {BLOB_LOCK_NAMESPACE}",
            waiting[0]
        )),
        format!(
            "{}:true,{}:false",
            unsigned(ordered[0].2),
            unsigned(ordered[1].2)
        )
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from pg_locks
             where pid = {} and relation = 'blob_retirements'::regclass",
            waiting[0]
        )),
        "0"
    );
    let release = clock(server);
    holder.commit();
    let response = mutation.await.expect("item write");
    mutated(server, version, &books, &response);
    for (_, blob, _) in &ordered {
        assert_retired_after(server, blob, &release, ttl + 60);
    }
}

async fn stale_file_rows_extend_the_grace(server: &Server<'_>, batch: &Batch) {
    let orphan = ObjectKey::new("RTARPH22");
    let stale = ObjectKey::new("RTSTALE2");
    let version = server.library_version(OWNER_LIBRARY);
    let md5 = md5_hex(b"RTATMA22");
    let blob = &batch.blobs[0];
    for key in [orphan, stale] {
        server.sql(&format!(
            "insert into file
             (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
             values ({OWNER_LIBRARY}, '{key}', '{md5}', '{md5}', 'legacy', 8, 9, {version}, '{blob}')"
        ));
    }
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data)
           values ({OWNER_LIBRARY}, 'item', '{stale}', {version},
                   '{{"itemType":"book","futureField":true}}')"#
    ));
    let prior = server.sql(&format!(
        "select not_before::text from blob_retirements where blob_key = '{blob}'"
    ));
    mutate(
        server,
        json!([
            {"key": orphan.to_string(), "itemType": "book"},
            {"key": stale.to_string(), "title": "legacy"}
        ]),
    )
    .await;
    assert_eq!(file_count(server, orphan), "0");
    assert_eq!(file_count(server, stale), "0");
    assert_eq!(
        server.sql(&format!(
            "select not_before > '{prior}'::timestamptz from blob_retirements where blob_key = '{blob}'"
        )),
        "t"
    );
}

async fn presign_ttl_changes_keep_the_issued_grace<'s>(
    server: Server<'s>,
    relay: &StorageRelay,
) -> Server<'s> {
    let item = ObjectKey::new("GCGRAC22");
    let bucket = server.bucket();
    create_attachment(&server, item).await;
    let old = candidate(&server, item, b"old-grace", None).await;
    assert_eq!(
        register(&server.api(), item, &old.token).await,
        StatusCode::NO_CONTENT
    );
    let server = server
        .restart(ServerConfig {
            presign_ttl: Some(900),
            ..config()
        })
        .await
        .expect("server restarts with a 900 s presign TTL");
    let old_url = signed(&server.api(), item, &reader()).await;
    assert!(old_url.contains("X-Amz-Expires=900"), "{old_url}");
    let server = server
        .restart(ServerConfig {
            presign_ttl: Some(120),
            ..relayed_config(relay)
        })
        .await
        .expect("server restarts with a 120 s presign TTL");
    let api = server.api();
    let new = candidate(&server, item, b"new-grace", Some(&old.md5)).await;
    let retired_after = clock(&server);
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::NO_CONTENT
    );
    assert_retired_after(&server, &old.blob, &retired_after, 960);
    assert_eq!(
        server.sql("select max_issued_presign_ttl from storage_policy"),
        "900"
    );
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::BAD_REQUEST
    );
    gc(&server, relay).await;
    assert_eq!(
        download(&api, &old_url).await,
        (StatusCode::OK, b"old-grace".to_vec())
    );
    assert_eq!(retirement(&server, &old.blob), "queued");
    due(&server, &old.blob);
    gc(&server, relay).await;
    assert!(!bucket.contains(&old.blob).await, "{}", old.blob);
    assert!(bucket.contains(&new.blob).await, "{}", new.blob);
    assert_eq!(retirement(&server, &old.blob), "deleted");
    server
}

struct Chain {
    item: ObjectKey,
    old: Candidate,
    new: Candidate,
    delayed: Candidate,
    latest: Candidate,
}

async fn registration_and_signing_hold_the_grace(
    server: &Server<'_>,
    relay: &StorageRelay,
) -> Chain {
    let api = server.api();
    let bucket = server.bucket();
    let item = ObjectKey::new("GCATAM22");
    create_attachment(server, item).await;
    let old = candidate(server, item, b"atomic-old", None).await;
    assert_eq!(
        register(&api, item, &old.token).await,
        StatusCode::NO_CONTENT
    );
    let new = candidate(server, item, b"atomic-new", Some(&old.md5)).await;
    let version = server.library_version(OWNER_LIBRARY);
    let before = registration_state(server, item);
    server.sql(&format!(
        "create function checkpoint9_fail() returns trigger language plpgsql as $$
         begin raise exception 'checkpoint9 rollback'; end $$;
         create trigger checkpoint9_fail before update on file for each row
         when (new.item_key = '{item}') execute function checkpoint9_fail()"
    ));
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(retirements(server, &[&old.blob]), "0");
    assert_eq!(server.library_version(OWNER_LIBRARY), version);
    assert_eq!(
        server.sql(&format!(
            "select blob_key from file where library_id = {OWNER_LIBRARY} and item_key = '{item}'"
        )),
        old.blob
    );
    assert!(bucket.contains(&old.blob).await, "{}", old.blob);
    assert!(bucket.contains(&new.blob).await, "{}", new.blob);
    assert_eq!(registration_state(server, item), before);
    server.sql("drop trigger checkpoint9_fail on file; drop function checkpoint9_fail()");
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::NO_CONTENT
    );

    let delayed = candidate(server, item, b"delayed-new", Some(&new.md5)).await;
    relay.hold(Stage::Copy, &delayed.blob);
    let publisher = spawn_register(server, item, &delayed.token);
    relay
        .wait_for(&Event::Held {
            stage: Stage::Copy,
            key: delayed.blob.clone(),
            bytes: 0,
        })
        .await;
    let holder = Holder::begin(server, "select 1 from storage_policy for update");
    let signer = spawn_file_request(server, item, &writer());
    let signing = lock_waiters(server, holder.pid, "update storage_policy", 1, &[&signer]).await;
    relay.release(Stage::Copy, &delayed.blob);
    lock_waiters(
        server,
        signing[0],
        "select version from library",
        1,
        &[&publisher],
    )
    .await;
    assert_eq!(upload_state(server, &delayed.blob), "uploaded");
    let release = clock(server);
    holder.commit();
    let redirect = signer.await.expect("signing task");
    assert_eq!(redirect.status, StatusCode::FOUND, "{redirect:?}");
    let delayed_url = redirect.header("Location").expect("signed URL").to_owned();
    let published = publisher.await.expect("registration task");
    assert_eq!(published.status, StatusCode::NO_CONTENT, "{published:?}");
    assert_retired_after(server, &new.blob, &release, 960);
    assert_eq!(
        download(&api, &delayed_url).await,
        (StatusCode::OK, b"atomic-new".to_vec())
    );

    let latest = candidate(server, item, b"after-blob-wait", Some(&delayed.md5)).await;
    let holder = Holder::begin(
        server,
        &format!(
            "select pg_advisory_xact_lock({BLOB_LOCK_NAMESPACE}, hashtext('{}'))",
            delayed.blob
        ),
    );
    let publisher = spawn_register(server, item, &latest.token);
    lock_waiters(
        server,
        holder.pid,
        "pg_advisory_xact_lock",
        1,
        &[&publisher],
    )
    .await;
    let release = clock(server);
    holder.commit();
    let published = publisher.await.expect("registration task");
    assert_eq!(published.status, StatusCode::NO_CONTENT, "{published:?}");
    assert_retired_after(server, &delayed.blob, &release, 960);
    Chain {
        item,
        old,
        new,
        delayed,
        latest,
    }
}

async fn retirement_deadlines_never_move_earlier(server: &Server<'_>) {
    let api = server.api();
    let item = ObjectKey::new("GCMNNN22");
    create_attachment(server, item).await;
    let old = candidate(server, item, b"monotonic-old", None).await;
    assert_eq!(
        register(&api, item, &old.token).await,
        StatusCode::NO_CONTENT
    );
    let promised = server.sql(&format!(
        "with promised as (
           insert into blob_retirements (blob_key, not_before)
           values ('{}', clock_timestamp() + interval '2 hours') returning not_before)
         select not_before::text from promised",
        old.blob
    ));
    let new = candidate(server, item, b"monotonic-new", Some(&old.md5)).await;
    assert_eq!(
        register(&api, item, &new.token).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        server.sql(&format!(
            "select not_before::text from blob_retirements where blob_key = '{}'",
            old.blob
        )),
        promised
    );
}

async fn signing_rechecks_access_and_commits(server: &Server<'_>, item: ObjectKey) {
    let key = ApiToken::new("checkpoint9-read-key");
    let key_id = server.sql(&format!(
        "with issued as (
           insert into api_keys (user_id, name, token_hash)
           values ({OWNER}, 'gc reader', decode('{}', 'hex')) returning id)
         select id from issued",
        sha256_hex(key.as_str().as_bytes())
    ));
    server.sql(&format!(
        "insert into api_key_user_permissions (api_key_id, library, files)
         values ({key_id}, true, true)"
    ));
    let holder = Holder::begin(
        server,
        &format!("update api_key_user_permissions set files = false where api_key_id = {key_id}"),
    );
    let signer = spawn_file_request(server, item, &key);
    lock_waiters(
        server,
        holder.pid,
        "api_key_user_permissions",
        1,
        &[&signer],
    )
    .await;
    holder.commit();
    let refused = signer.await.expect("signing task");
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    assert_eq!(refused.header("Location"), None);

    server.sql(
        "create function checkpoint9_sign_commit() returns trigger language plpgsql as $$
         begin raise exception 'checkpoint9 signing commit'; end $$;
         create constraint trigger checkpoint9_sign_commit after update on storage_policy
         deferrable initially deferred for each row execute function checkpoint9_sign_commit()",
    );
    let failed = server
        .api()
        .get(&file_path(item))
        .key(&writer())
        .send()
        .await;
    assert_eq!(
        failed.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{failed:?}"
    );
    assert_eq!(failed.header("Location"), None);
    server.sql(
        "drop trigger checkpoint9_sign_commit on storage_policy;
         drop function checkpoint9_sign_commit()",
    );
}

async fn collection_rechecks_references_and_claims(
    server: &Server<'_>,
    relay: &StorageRelay,
    chain: &Chain,
) {
    let api = server.api();
    let bucket = server.bucket();
    let relayed = relayed_config(relay);

    let shared_library = server.sql(
        "with created as (
           insert into library (kind, version) values ('personal', 0) returning id)
         select id from created",
    );
    due(server, &chain.old.blob);
    let mut holder = Holder::begin(
        server,
        &format!(
            "select pg_advisory_xact_lock({BLOB_LOCK_NAMESPACE}, hashtext('{}'))",
            chain.old.blob
        ),
    );
    let collector = server.collect_garbage(&relayed);
    lock_waiters(server, holder.pid, "pg_advisory_xact_lock", 1, &[]).await;
    holder.run(&format!(
        "insert into file
         (library_id, item_key, blob_key, md5, blob_md5, filename, filesize, mtime, version)
         values ({shared_library}, 'SHARED22', '{}', 'old', 'old', 'fixture', 10, 9, 0)",
        chain.old.blob
    ));
    holder.commit();
    finish(collector, 0).await;
    assert!(bucket.contains(&chain.old.blob).await, "{}", chain.old.blob);
    assert_eq!(retirement(server, &chain.old.blob), "queued");

    let item = ObjectKey::new("GCCLAI22");
    create_attachment(server, item).await;
    let claimed = candidate(server, item, b"claim-race", None).await;
    server.sql(&format!(
        "insert into blob_retirements (blob_key, not_before)
         values ('{}', clock_timestamp() - interval '1 second')",
        claimed.blob
    ));
    relay.hold(Stage::BeforeDelete, &claimed.blob);
    relay.hold(Stage::Copy, &claimed.blob);
    let version = server.library_version(OWNER_LIBRARY);
    let publisher = spawn_register(server, item, &claimed.token);
    relay
        .wait_for(&Event::Held {
            stage: Stage::Copy,
            key: claimed.blob.clone(),
            bytes: 0,
        })
        .await;
    let holder = Holder::begin(
        server,
        &format!("select 1 from library where id = {OWNER_LIBRARY} for update"),
    );
    relay.release(Stage::Copy, &claimed.blob);
    lock_waiters(
        server,
        holder.pid,
        "select version from library",
        1,
        &[&publisher],
    )
    .await;
    assert_eq!(upload_state(server, &claimed.blob), "uploaded");
    let collector = server.collect_garbage(&relayed);
    relay
        .wait_for(&Event::DeleteEntered(claimed.blob.clone()))
        .await;
    assert_eq!(retirement(server, &claimed.blob), "claimed");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from pg_stat_activity
             where datname = current_database() and state = 'idle in transaction'
               and pid <> {}",
            holder.pid
        )),
        "0"
    );
    holder.commit();
    let published = publisher.await.expect("registration task");
    assert_eq!(published.status, StatusCode::BAD_REQUEST, "{published:?}");
    assert_eq!(server.library_version(OWNER_LIBRARY), version);
    assert!(bucket.contains(&claimed.blob).await, "{}", claimed.blob);
    relay.release(Stage::BeforeDelete, &claimed.blob);
    finish(collector, 0).await;
    assert!(!bucket.contains(&claimed.blob).await, "{}", claimed.blob);
    assert_eq!(
        register(&api, item, &claimed.token).await,
        StatusCode::BAD_REQUEST
    );

    let failing = chain.new.blob.as_str();
    due(server, failing);
    relay.refuse_deletes(failing, true);
    finish(server.collect_garbage(&relayed), 1).await;
    assert!(
        relay
            .events()
            .contains(&Event::DeleteRefused(failing.to_owned())),
        "the refused delete never reached the relay"
    );
    assert!(bucket.contains(failing).await, "{failing}");
    assert_eq!(retirement(server, failing), "claimed");
    relay.refuse_deletes(failing, false);
    server.sql(&format!(
        "insert into file
         (library_id, item_key, blob_key, md5, blob_md5, filename, filesize, mtime, version)
         values ({OWNER_LIBRARY}, 'RETRYREF', '{failing}', 'old', 'old', 'fixture', 10, 9, 0)"
    ));
    due(server, failing);
    gc(server, relay).await;
    assert!(bucket.contains(failing).await, "{failing}");
    server.sql(&format!(
        "delete from file where library_id = {OWNER_LIBRARY} and item_key = 'RETRYREF'"
    ));
    gc(server, relay).await;
    assert!(!bucket.contains(failing).await, "{failing}");
    assert!(
        bucket.contains(&chain.latest.blob).await,
        "{}",
        chain.latest.blob
    );

    let crashed = chain.delayed.blob.as_str();
    due(server, crashed);
    relay.hold(Stage::AfterDelete, crashed);
    let collector = server.collect_garbage(&relayed);
    relay
        .wait_for(&Event::Deleted {
            key: crashed.to_owned(),
            status: 204,
        })
        .await;
    assert!(!bucket.contains(crashed).await, "{crashed}");
    assert_eq!(retirement(server, crashed), "claimed");
    let status = collector.kill_and_wait().await;
    assert_eq!(
        std::os::unix::process::ExitStatusExt::signal(&status),
        Some(9)
    );
    relay.release(Stage::AfterDelete, crashed);
    due(server, crashed);
    gc(server, relay).await;
    assert_eq!(retirement(server, crashed), "deleted");
    assert!(
        bucket.contains(&chain.latest.blob).await,
        "{}",
        chain.latest.blob
    );
    let url = signed(&api, chain.item, &writer()).await;
    assert_eq!(
        download(&api, &url).await,
        (StatusCode::OK, b"after-blob-wait".to_vec())
    );

    let item = ObjectKey::new("GCUPLD22");
    create_attachment(server, item).await;
    let uploading = candidate(server, item, b"upload-owner", None).await;
    let pending_state = || {
        server.sql(&format!(
            "select state from pending_uploads where blob_key = '{}'",
            uploading.blob
        ))
    };
    server.sql(&format!(
        "update pending_uploads set state = 'uploading' where blob_key = '{}'",
        uploading.blob
    ));
    gc(server, relay).await;
    assert_eq!(pending_state(), "uploading");
    server.sql(&format!(
        "update pending_uploads set state = 'uploaded' where blob_key = '{}'",
        uploading.blob
    ));
    assert_eq!(
        register(&api, item, &uploading.token).await,
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
async fn registered_blob_retirement_observes_grace_locks_claims_and_durable_retry() {
    let services = Services::shared().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = Server::start(services, relayed_config(&relay))
        .await
        .expect("server starts");
    overlapping_registrations_publish_one_candidate(&server, &relay).await;
    let server = a_lost_commit_reply_leaves_the_committed_registration(
        server,
        &relay,
        services.socket_dir(),
    )
    .await;

    let ttl: i64 = server
        .sql("select max_issued_presign_ttl from storage_policy")
        .parse()
        .expect("presign TTL is an integer");
    conversion_retires_the_removed_file(&server, ttl).await;
    shared_bytes_wait_for_the_last_reference(&server, &relay, ttl).await;
    let batch = failed_batches_restore_pointers(&server).await;
    batch_removal_locks_every_blob_before_retiring(&server, &batch, ttl).await;
    stale_file_rows_extend_the_grace(&server, &batch).await;

    let server = presign_ttl_changes_keep_the_issued_grace(server, &relay).await;
    let chain = registration_and_signing_hold_the_grace(&server, &relay).await;
    retirement_deadlines_never_move_earlier(&server).await;
    signing_rechecks_access_and_commits(&server, chain.item).await;
    collection_rechecks_references_and_claims(&server, &relay, &chain).await;
}
