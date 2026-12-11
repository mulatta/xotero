use std::collections::HashSet;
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
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(5);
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
    record_transitions(&server);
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

fn expire(server: &Server, blob: &str) {
    server.sql(&format!(
        "update pending_uploads \
         set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' \
         where blob_key = '{blob}' and state = 'authorized'"
    ));
}

fn backend_deleted(relay: &StorageRelay, blob: &str) -> bool {
    relay
        .events()
        .iter()
        .any(|event| matches!(event, Event::Deleted { key, .. } if key == blob))
}

#[tokio::test]
async fn startup_cleanup_attempts_each_retained_candidate_once_per_pass() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, config(&relay)).await;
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
           'discarded', now() - interval '2 hours', now() - interval '1 hour'
         from generate_series(1, 33) as i",
        item = stream(),
    ));
    for i in 1..=33 {
        relay.refuse_deletes(&format!("{prefix}{i}"), true);
    }
    let attempts = |events: &[Event]| -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                Event::DeleteEntered(key)
                    if key.starts_with(&prefix) && !key.ends_with(".post") =>
                {
                    Some(key.clone())
                }
                _ => None,
            })
            .collect()
    };
    relay.hold_nth_delete(&prefix, 33);
    let restarted = server.restart(config(&relay));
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
                     where blob_key like '{prefix}%' and state = 'deleting'"
                )
            ),
            "33"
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
             where blob_key like '{prefix}%' and state = 'deleting'"
        )),
        "33"
    );
    for i in 1..=33 {
        relay.refuse_deletes(&format!("{prefix}{i}"), false);
    }
    let server = server
        .restart(config(&relay))
        .await
        .expect("server listens after the retry pass");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from pending_uploads where blob_key like '{prefix}%'"
        )),
        "0"
    );
    server.sql("update clock_shift set shift = interval '0'");
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn upload_approval_does_not_wait_for_expired_candidate_cleanup() {
    let services = Services::dedicated().await;
    let relay = StorageRelay::start(services.s3_endpoint());
    let server = start(&services, config(&relay)).await;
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
    let uploaded = expired.form.send(&server.api(), OTHER).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let staged = format!("{}.post", expired.blob);
    assert_eq!(bucket.md5(&staged).await, Some(md5_hex(OTHER)));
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
    let uploaded = fresh.form.send(&server.api(), HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_eq!(
        register(&server, stream(), &fresh.token).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(state(&server, &expired.blob), "deleting");
    assert!(bucket.contains(&staged).await);
    relay.release(Stage::BeforeDelete, &expired.blob);
    await_transition(&server, mark, "deleted", &expired.blob).await;
    assert!(backend_deleted(&relay, &expired.blob));
    assert_eq!(rows(&server, &expired.blob), "0");
    assert!(!bucket.contains(&staged).await);
    assert_serves(&server, stream(), HELLO).await;
    assert_serves(&server, unrelated(), FIRST).await;
}

#[tokio::test]
async fn a_conflicting_registration_does_not_wait_for_expired_candidate_cleanup() {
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
    let stale = authorize(
        &server,
        stream(),
        Some(&hello),
        OTHER.len(),
        &md5_hex(OTHER),
    )
    .await;
    let uploaded = stale.form.send(&server.api(), OTHER).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    store(&server, stream(), Some(&hello), FIRST).await;
    relay.hold(Stage::BeforeDelete, &expired.blob);
    let mark = transition_mark(&server);
    expire(&server, &expired.blob);
    let started = Instant::now();
    let conflict = server
        .api()
        .post(&file_path(stream()))
        .key(&writer())
        .form(&[("upload", stale.token.as_str())])
        .timeout(APPROVAL_TIMEOUT)
        .try_send()
        .await
        .unwrap_or_else(|error| {
            panic!(
                "the conflict waited {:?} for the cleanup: {error}",
                started.elapsed()
            )
        });
    assert_eq!(
        conflict.status,
        StatusCode::PRECONDITION_FAILED,
        "{conflict:?}"
    );
    let entered = Event::DeleteEntered(expired.blob.clone());
    assert!(
        !relay.events().contains(&entered),
        "the conflict started the cleanup delete"
    );
    relay
        .wait_until(
            CLEANUP_TICK_TIMEOUT.saturating_sub(started.elapsed()),
            "the periodic cleanup delete",
            |events| events.contains(&entered),
        )
        .await;
    relay.release(Stage::BeforeDelete, &expired.blob);
    await_transition(&server, mark, "deleted", &expired.blob).await;
    assert_eq!(rows(&server, &expired.blob), "0");
    assert_serves(&server, stream(), FIRST).await;
}

#[tokio::test]
async fn a_copy_that_lands_after_the_deadline_is_deleted_once_the_bound_passes() {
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
    let staged = format!("{}.post", late.blob);
    let authorized_until = server.sql(&format!(
        "with shortened as (
           update pending_uploads
           set expires_at = clock_timestamp() + interval '{UPLOAD_TIMEOUT} seconds'
           where blob_key = '{}' returning expires_at)
         select expires_at::text from shortened",
        late.blob
    ));
    relay.hold(Stage::Copy, &late.blob);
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

    relay.release(Stage::Copy, &late.blob);
    relay
        .wait_for(&Event::Late {
            stage: Stage::Copy,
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
    assert_eq!(rows(&server, &late.blob), "0");
    for key in [&late.blob, &staged] {
        assert!(!bucket.contains(key).await, "{key} outlived the cleanup");
    }
    assert!(backend_deleted(&relay, &late.blob));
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
        stage: Stage::Copy,
        key: first.blob.clone(),
        bytes: 0,
    };
    relay.hold(Stage::Copy, &first.blob);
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
            relay.release(Stage::Copy, &first.blob);
        },
    );
    assert_eq!(
        (first_status, second_status),
        (StatusCode::NO_CONTENT, StatusCode::NO_CONTENT)
    );
    let events = relay.events();
    let position = |wanted: &Event| events.iter().position(|event| event == wanted);
    let first_copied = position(&Event::Late {
        stage: Stage::Copy,
        key: first.blob.clone(),
        status: 200,
    });
    let second_copy = position(&Event::Request {
        method: "PUT".to_owned(),
        key: second.blob.clone(),
    });
    assert!(
        matches!((first_copied, second_copy), (Some(first), Some(second)) if first < second),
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
    let staged = format!("{}.post", failed.blob);
    assert_eq!(bucket.md5(&staged).await, Some(md5_hex(HELLO)));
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
    for key in [&failed.blob, &staged] {
        assert!(!bucket.contains(key).await, "{key} outlived the cleanup");
    }
    assert!(backend_deleted(&relay, &failed.blob));
    assert_serves(&server, unrelated(), FIRST).await;
}
