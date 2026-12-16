use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::json;
use tokio::task::JoinHandle;

use crate::support::api::{Api, Response};
use crate::support::fixtures::listing_server;
use crate::support::ids::{ApiToken, Library};
use crate::support::locks::{blocked_by, queued_behind, Holder};
use crate::support::raw::Head;
use crate::support::seed::{self, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{DatabasePoolLimits, Server, OWNER, OWNER_LIBRARY};
use crate::support::sessions::password_session;

const FLOOD: usize = 20;
const ACCOUNT_WAITERS: usize = 256;
const WAIT: Duration = Duration::from_secs(90);

fn book(title: &str) -> Vec<u8> {
    json!([{"itemType": "book", "title": title}])
        .to_string()
        .into_bytes()
}

fn write(api: &Api, library: Library, key: &ApiToken, title: &str) -> JoinHandle<Response> {
    let request = api
        .post(&library.path("/items"))
        .key(key)
        .header("Content-Type", "application/json")
        .body(book(title))
        .timeout(WAIT);
    tokio::spawn(request.send())
}

fn hold_library(server: &Server, library: impl std::fmt::Display) -> Holder {
    Holder::begin(
        server,
        &format!("select version from library where id = {library} for update"),
    )
}

fn lock_waiters(server: &Server) -> usize {
    server
        .sql(
            "select count(*) from pg_stat_activity \
             where datname = current_database() and wait_event_type = 'Lock'",
        )
        .parse()
        .expect("waiter count is an integer")
}

async fn first_lock_waiter(server: &Server<'_>) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while lock_waiters(server) == 0 {
        assert!(
            Instant::now() < deadline,
            "no write waited on the held library"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn answered(writes: Vec<JoinHandle<Response>>) -> Vec<Response> {
    let mut responses = Vec::new();
    for write in writes {
        responses.push(write.await.expect("write task"));
    }
    responses
}

fn titles(server: &Server, library: impl std::fmt::Display) -> Vec<String> {
    let rows = server.sql(&format!(
        "select coalesce(string_agg(data->>'title', ',' order by data->>'title'), '') \
         from object where library_id = {library} and kind = 'item' \
           and data->>'itemType' = 'book' and data->>'title' like 'admission %'"
    ));
    rows.split(',')
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
        .collect()
}

fn assert_refused(head: &Head) {
    assert_eq!(head.status, 503, "{:?}", head.headers);
    assert_eq!(head.header("Retry-After"), Some("1"), "{:?}", head.headers);
}

struct RawWrite {
    stream: TcpStream,
    body: Vec<u8>,
}

impl RawWrite {
    fn head(address: &str, library: Library, key: &ApiToken, title: &str, expect: bool) -> Self {
        let body = book(title);
        let mut stream = TcpStream::connect(address).expect("connect to xotero");
        stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        let expect = if expect {
            "Expect: 100-continue\r\n"
        } else {
            ""
        };
        write!(
            stream,
            "POST {} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n{expect}\
             Zotero-API-Version: 3\r\nZotero-API-Key: {}\r\n\r\n",
            library.path("/items"),
            body.len(),
            key.as_str()
        )
        .expect("send request head");
        Self { stream, body }
    }

    fn send(address: &str, library: Library, key: &ApiToken, title: &str) -> Self {
        let mut write = Self::head(address, library, key, title, false);
        write.send_body();
        write
    }

    fn send_body(&mut self) {
        self.stream
            .write_all(&self.body)
            .expect("send request body");
    }

    fn silent_for(&mut self, quiet: Duration) -> bool {
        self.stream.set_read_timeout(Some(quiet)).unwrap();
        let mut byte = [0; 1];
        let silent = match self.stream.read(&mut byte) {
            Ok(_) => false,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ),
        };
        self.stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        silent
    }

    fn response(&mut self) -> Head {
        let mut received = Vec::new();
        let mut buffer = [0; 4096];
        let end = loop {
            if let Some(end) = received.windows(4).position(|w| w == b"\r\n\r\n") {
                break end;
            }
            let count = self.stream.read(&mut buffer).expect("response head");
            assert!(count > 0, "closed before a response head");
            received.extend_from_slice(&buffer[..count]);
        };
        let head = String::from_utf8(received[..end].to_vec()).expect("ASCII response head");
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .and_then(|line| line.split(' ').nth(1))
            .and_then(|code| code.parse().ok())
            .unwrap_or_else(|| panic!("malformed status line in {head:?}"));
        let headers = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.to_owned(), value.trim().to_owned()))
            .collect();
        Head { status, headers }
    }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(work)
        .await
        .expect("blocking request work")
}

#[tokio::test]
async fn a_held_library_keeps_one_write_in_postgres_and_reads_elsewhere_answer() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let holder = hold_library(&server, BOB_LIBRARY);
    let writes: Vec<_> = (0..FLOOD)
        .map(|n| {
            write(
                &api,
                Library::User(BOB),
                &keys.bob_full.token,
                &format!("admission flood {n:02}"),
            )
        })
        .collect();
    first_lock_waiter(&server).await;
    let mut most = 0;
    for _ in 0..8 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        most = most.max(lock_waiters(&server));
    }
    let started = Instant::now();
    let read = api
        .get(&Library::User(OWNER).path("/items?limit=1"))
        .key(&keys.owner.token)
        .send()
        .await;
    let read_took = started.elapsed();
    holder.rollback();
    let responses = answered(writes).await;
    assert_eq!(most, 1, "writes waiting on the held library row");
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert!(read_took < Duration::from_secs(1), "{read_took:?}");
    assert!(
        responses.iter().all(|r| r.status == StatusCode::OK),
        "{:?}",
        responses.iter().map(|r| r.status).collect::<Vec<_>>()
    );
    assert_eq!(titles(&server, BOB_LIBRARY).len(), FLOOD);
}

#[tokio::test]
async fn another_accounts_write_stays_fast_while_one_account_floods() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let holder = hold_library(&server, BOB_LIBRARY);
    let flood: Vec<_> = (0..FLOOD)
        .map(|n| {
            write(
                &api,
                Library::User(BOB),
                &keys.bob_full.token,
                &format!("admission flood {n:02}"),
            )
        })
        .collect();
    first_lock_waiter(&server).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let started = Instant::now();
    let other = write(
        &api,
        Library::User(OWNER),
        &keys.owner.token,
        "admission other",
    )
    .await
    .expect("write task");
    let took = started.elapsed();
    holder.rollback();
    let flood = answered(flood).await;
    assert_eq!(other.status, StatusCode::OK, "{other:?}");
    assert!(took < Duration::from_secs(1), "{took:?}");
    assert!(flood.iter().all(|r| r.status == StatusCode::OK));
    assert_eq!(titles(&server, OWNER_LIBRARY), ["admission other"]);
}

#[tokio::test]
async fn a_group_member_writes_after_at_most_one_transaction_of_a_flooding_member() {
    let (server, keys) = seed::key_auth_server().await;
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = {GROUP};
         insert into api_key_all_groups_permissions (api_key_id, library, write)
         values ({}, true, true)",
        keys.bob_full.id
    ));
    let before = server.library_version(GROUP_LIBRARY).get();
    let api = server.api();
    let holder = hold_library(&server, GROUP_LIBRARY);
    let flood: Vec<_> = (0..8)
        .map(|n| {
            write(
                &api,
                Library::Group(GROUP),
                &keys.owner.token,
                &format!("admission alice {n}"),
            )
        })
        .collect();
    first_lock_waiter(&server).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let member = write(
        &api,
        Library::Group(GROUP),
        &keys.bob_full.token,
        "admission bob",
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    holder.rollback();
    let member = member.await.expect("member write");
    let flood = answered(flood).await;
    assert_eq!(member.status, StatusCode::OK, "{member:?}");
    assert!(flood.iter().all(|r| r.status == StatusCode::OK));
    let version = member.version().expect("member write version").get();
    assert!(
        version <= before + 2,
        "the member wrote at {version} after the flood began at {before}"
    );
}

#[tokio::test]
async fn a_third_write_of_a_pair_does_not_read_its_body() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let address = server.address();
    let holder = hold_library(&server, OWNER_LIBRARY);
    let first = write(
        &api,
        Library::User(OWNER),
        &keys.owner.token,
        "admission first",
    );
    first_lock_waiter(&server).await;
    let second = write(
        &api,
        Library::User(OWNER),
        &keys.owner.token,
        "admission second",
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    let key = keys.owner.token.clone();
    let (mut third, silent) = blocking(move || {
        let mut third = RawWrite::head(
            &address,
            Library::User(OWNER),
            &key,
            "admission third",
            true,
        );
        let silent = third.silent_for(Duration::from_secs(1));
        (third, silent)
    })
    .await;
    holder.rollback();
    let (proceed, done) = blocking(move || {
        let proceed = third.response();
        third.send_body();
        (proceed, third.response())
    })
    .await;
    assert!(
        silent,
        "the third write was asked for its body while two ran"
    );
    assert_eq!(proceed.status, 100, "{:?}", proceed.headers);
    assert_eq!(done.status, 200, "{:?}", done.headers);
    for write in answered(vec![first, second]).await {
        assert_eq!(write.status, StatusCode::OK, "{write:?}");
    }
    assert_eq!(
        titles(&server, OWNER_LIBRARY),
        ["admission first", "admission second", "admission third"]
    );
}

#[tokio::test]
async fn writes_past_the_deadline_answer_503_and_apply_nothing() {
    let (server, keys) = seed::key_auth_server().await;
    let mut config = seed::key_auth_config();
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 10,
        acquire_timeout_seconds: 1,
    });
    let server = server.restart(config).await.expect("server restarts");
    let address = server.address();
    let holder = hold_library(&server, BOB_LIBRARY);
    let key = keys.bob_full.token.clone();
    let mut running = blocking({
        let (address, key) = (address.clone(), key.clone());
        move || RawWrite::send(&address, Library::User(BOB), &key, "admission running")
    })
    .await;
    first_lock_waiter(&server).await;
    let (turn, admission) = blocking(move || {
        let mut turn = RawWrite::send(&address, Library::User(BOB), &key, "admission turn");
        std::thread::sleep(Duration::from_millis(200));
        let mut admission = RawWrite::send(&address, Library::User(BOB), &key, "admission waiting");
        let started = Instant::now();
        let refused = (turn.response(), admission.response());
        assert!(started.elapsed() < Duration::from_secs(3));
        refused
    })
    .await;
    holder.rollback();
    let running = blocking(move || running.response()).await;
    assert_refused(&turn);
    assert_refused(&admission);
    assert_eq!(running.status, 200, "{:?}", running.headers);
    assert_eq!(titles(&server, BOB_LIBRARY), ["admission running"]);
}

#[tokio::test]
async fn an_account_past_its_waiters_is_refused_until_a_waiter_leaves() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let address = server.address();
    let holder = hold_library(&server, BOB_LIBRARY);
    let writes: Vec<_> = (0..ACCOUNT_WAITERS + 1)
        .map(|n| {
            write(
                &api,
                Library::User(BOB),
                &keys.bob_full.token,
                &format!("admission wait {n:03}"),
            )
        })
        .collect();
    first_lock_waiter(&server).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let key = keys.bob_full.token.clone();
    let (refused, kept) = blocking({
        let address = address.clone();
        move || {
            let leaving = RawWrite::send(&address, Library::User(BOB), &key, "admission leaving");
            std::thread::sleep(Duration::from_millis(500));
            let started = Instant::now();
            let refused =
                RawWrite::send(&address, Library::User(BOB), &key, "admission refused").response();
            assert!(started.elapsed() < Duration::from_secs(1));
            drop(leaving);
            std::thread::sleep(Duration::from_millis(500));
            let mut kept = RawWrite::send(&address, Library::User(BOB), &key, "admission kept");
            let silent = kept.silent_for(Duration::from_secs(1));
            (refused, (kept, silent))
        }
    })
    .await;
    let (mut kept, kept_waiting) = kept;
    holder.rollback();
    let kept = blocking(move || kept.response()).await;
    let responses = answered(writes).await;
    assert_refused(&refused);
    assert!(kept_waiting, "the write after a waiter left was not queued");
    assert_eq!(kept.status, 200, "{:?}", kept.headers);
    assert!(responses.iter().all(|r| r.status == StatusCode::OK));
    let titles = titles(&server, BOB_LIBRARY);
    assert_eq!(titles.len(), ACCOUNT_WAITERS + 2);
    assert!(titles.iter().all(|title| title != "admission refused"));
    assert!(titles.iter().all(|title| title != "admission leaving"));
}

#[tokio::test]
async fn a_group_change_holds_the_library_turn_against_data_writes() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let alice = password_session(server, "alice").await.access;
    let library = server.sql(&format!("select library_id from groups where id = {GROUP}"));
    let version = server.sql(&format!("select version from groups where id = {GROUP}"));
    let holder = hold_library(server, &library);
    let renamed = tokio::spawn(
        api.patch(&format!("/xotero/groups/{GROUP}"))
            .bearer(&alice)
            .header("If-Match", &format!("\"{version}\""))
            .json(&json!({"name": "Renamed under the turn"}))
            .timeout(WAIT)
            .send(),
    );
    let change = blocked_by(server, holder.pid, &[&renamed]).await;
    let written = tokio::spawn(
        api.post(&Library::Group(GROUP).path("/items"))
            .bearer(&alice)
            .header("Content-Type", "application/json")
            .body(book("admission group write"))
            .timeout(WAIT)
            .send(),
    );
    queued_behind(server, change, &[&renamed, &written]).await;
    let waiting = lock_waiters(server);
    holder.rollback();
    let renamed = renamed.await.expect("group change");
    let written = written.await.expect("data write");
    assert_eq!(waiting, 1, "backends waiting on the group library");
    assert!(renamed.status.is_success(), "{renamed:?}");
    assert_eq!(written.status, StatusCode::OK, "{written:?}");
    assert_eq!(
        server.sql(&format!("select name from groups where id = {GROUP}")),
        "Renamed under the turn"
    );
    assert_eq!(titles(server, &library), ["admission group write"]);
}
