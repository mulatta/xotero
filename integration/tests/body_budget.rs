use std::time::Duration;

use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::task::JoinHandle;

use crate::support::api::Api;
use crate::support::ids::{ApiToken, Library};
use crate::support::locks::{blocked_by, Holder};
use crate::support::raw::Head;
use crate::support::seed::{self, BOB, BOB_LIBRARY};
use crate::support::server::{
    DatabasePoolLimits, KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY,
};
use crate::support::services::Services;

fn budgeted(key: &ApiToken) -> ServerConfig {
    ServerConfig {
        request_body_budget_bytes: Some(BODY_BUDGET),
        ..ServerConfig::owner_keys(KeySpec::read_write(key), vec![])
    }
}

fn second_account(server: &Server) -> ApiToken {
    let key = ApiToken::new("budget-second-account-key");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 0, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into api_keys (id, user_id, name, token_hash)
         values (2001, {BOB}, 'Bob', decode('{}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values (2001, true, true, true, true)",
        seed::digest(&key)
    ));
    key
}

const MIB: usize = 1024 * 1024;
const MAX_BODY: usize = 256 * MIB;
const BODY_BUDGET: usize = 2 * MAX_BODY;

struct PaddedWrite {
    stream: std::net::TcpStream,
    body: Vec<u8>,
    length: usize,
    sent: usize,
}

impl PaddedWrite {
    fn open(address: &str, library: Library, key: &ApiToken, title: &str, length: usize) -> Self {
        let items = json!([{"itemType": "book", "title": title}]);
        Self::open_items(address, library, key, &items, length)
    }

    fn open_items(
        address: &str,
        library: Library,
        key: &ApiToken,
        items: &Value,
        length: usize,
    ) -> Self {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(address).expect("connect to xotero");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let path = library.path("/items");
        write!(
            stream,
            "POST {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\
             Content-Type: application/json\r\nContent-Length: {length}\r\n\
             Zotero-API-Version: 3\r\nZotero-API-Key: {}\r\n\r\n",
            key.as_str()
        )
        .expect("send request head");
        Self {
            stream,
            body: items.to_string().into_bytes(),
            length,
            sent: 0,
        }
    }

    fn send(&mut self, until: usize) {
        use std::io::Write;
        let padding = vec![b' '; MIB];
        while self.sent < until {
            let chunk = if self.sent < self.body.len() {
                &self.body[self.sent..]
            } else {
                &padding[..padding.len().min(until - self.sent)]
            };
            self.stream.write_all(chunk).expect("send request body");
            self.sent += chunk.len();
        }
    }

    fn finish(mut self) -> Head {
        self.send(self.length);
        self.head()
    }

    fn head(&mut self) -> Head {
        use std::io::Read;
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

async fn book_titles(api: &Api, library: Library, key: &ApiToken) -> Vec<String> {
    let items = api
        .get(&library.path("/items?format=json"))
        .key(key)
        .send()
        .await;
    assert_eq!(items.status, StatusCode::OK, "{items:?}");
    let mut titles: Vec<String> = items
        .json()
        .as_array()
        .expect("item list")
        .iter()
        .filter_map(|item| item["data"]["title"].as_str().map(str::to_owned))
        .collect();
    titles.sort();
    titles
}

#[tokio::test]
async fn body_beyond_shared_budget_answers_503_until_bytes_free() {
    let key = ApiToken::new("budget-fixture-key");
    let server = Server::start(Services::shared().await, budgeted(&key))
        .await
        .expect("server starts");
    let address = server.address();

    let (owner, held_address) = (key.clone(), address.clone());
    let [first, second] = blocking(move || {
        ["first", "second"].map(|title| {
            let mut held =
                PaddedWrite::open(&held_address, Library::User(OWNER), &owner, title, MAX_BODY);
            held.send(MAX_BODY - 1);
            held
        })
    })
    .await;
    let other = second_account(&server);
    let (bob, refused_address) = (other.clone(), address.clone());
    let refused = blocking(move || {
        PaddedWrite::open(&refused_address, Library::User(BOB), &bob, "refused", MIB).finish()
    })
    .await;
    assert_eq!(refused.status, 503, "{:?}", refused.headers);
    let retry_after = refused.header("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Some(Ok(_))), "{:?}", refused.headers);

    let first = blocking(move || first.finish()).await;
    assert_eq!(first.status, 200, "{:?}", first.headers);
    let bob = other.clone();
    let retried = blocking(move || {
        PaddedWrite::open(&address, Library::User(BOB), &bob, "retried", MIB).finish()
    })
    .await;
    assert_eq!(retried.status, 200, "{:?}", retried.headers);
    let second = blocking(move || second.finish()).await;
    assert_eq!(second.status, 200, "{:?}", second.headers);
    assert_eq!(
        book_titles(&server.api(), Library::User(OWNER), &key).await,
        ["first", "second"]
    );
    assert_eq!(
        book_titles(&server.api(), Library::User(BOB), &other).await,
        ["retried"]
    );
}

#[tokio::test]
async fn concurrent_bodies_within_shared_budget_all_succeed() {
    let key = ApiToken::new("budget-fixture-key");
    let server = Server::start(Services::shared().await, budgeted(&key))
        .await
        .expect("server starts");
    let address = server.address();

    let owner = key.clone();
    let responses = blocking(move || {
        let mut writes = ["first", "second"].map(|title| {
            PaddedWrite::open(&address, Library::User(OWNER), &owner, title, MAX_BODY)
        });
        for write in &mut writes {
            write.send(MAX_BODY / 4 * 3);
        }
        writes.map(|write| write.finish().status)
    })
    .await;
    assert_eq!(responses, [200, 200]);
    assert_eq!(
        book_titles(&server.api(), Library::User(OWNER), &key).await,
        ["first", "second"]
    );
}

#[tokio::test]
async fn declared_length_without_bytes_leaves_the_budget_free() {
    let key = ApiToken::new("budget-fixture-key");
    let server = Server::start(Services::shared().await, budgeted(&key))
        .await
        .expect("server starts");
    let address = server.address();

    let (owner, stalled_address) = (key.clone(), address.clone());
    let stalled = blocking(move || {
        ["stalled", "idle"].map(|title| {
            let mut stalled = PaddedWrite::open(
                &stalled_address,
                Library::User(OWNER),
                &owner,
                title,
                MAX_BODY,
            );
            stalled.send(64);
            stalled
        })
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let other = second_account(&server);
    let bob = other.clone();
    let fits = blocking(move || {
        PaddedWrite::open(&address, Library::User(BOB), &bob, "fits", MIB).finish()
    })
    .await;
    assert_eq!(fits.status, 200, "{:?}", fits.headers);
    drop(stalled);
    assert_eq!(
        book_titles(&server.api(), Library::User(BOB), &other).await,
        ["fits"]
    );
    assert_eq!(
        book_titles(&server.api(), Library::User(OWNER), &key).await,
        Vec::<String>::new()
    );
}

async fn full_write_behind_a_lock(
    server: &Server<'_>,
    key: &ApiToken,
) -> (Holder, JoinHandle<Head>) {
    let holder = Holder::begin(
        server,
        &format!("select version from library where id = {OWNER_LIBRARY} for update"),
    );
    let (address, key) = (server.address(), key.clone());
    let write = tokio::spawn(blocking(move || {
        PaddedWrite::open(&address, Library::User(OWNER), &key, "full", MAX_BODY).finish()
    }));
    blocked_by(server, holder.pid, &[]).await;
    (holder, write)
}

fn small_write(server: &Server<'_>, key: &ApiToken) -> JoinHandle<Head> {
    let (address, key) = (server.address(), key.clone());
    tokio::spawn(blocking(move || {
        PaddedWrite::open(&address, Library::User(BOB), &key, "small", MIB).finish()
    }))
}

#[tokio::test]
async fn a_write_waits_for_the_work_of_a_running_full_body() {
    let key = ApiToken::new("budget-fixture-key");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&key), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let other = second_account(&server);
    let (holder, full) = full_write_behind_a_lock(&server, &key).await;
    let mut small = small_write(&server, &other);
    let early = tokio::time::timeout(Duration::from_secs(3), &mut small).await;
    holder.rollback();
    if let Ok(answer) = early {
        panic!(
            "answered {} while a full body was being written",
            answer.expect("small write").status
        );
    }
    let small = small.await.expect("small write");
    assert_eq!(small.status, 200, "{:?}", small.headers);
    let full = full.await.expect("full write");
    assert_eq!(full.status, 200, "{:?}", full.headers);
    assert_eq!(
        book_titles(&server.api(), Library::User(BOB), &other).await,
        ["small"]
    );
}

#[tokio::test]
async fn a_write_past_its_wait_for_the_work_budget_is_refused() {
    let key = ApiToken::new("budget-fixture-key");
    let config = ServerConfig {
        database_pool_limits: Some(DatabasePoolLimits {
            max_connections: 10,
            acquire_timeout_seconds: 1,
        }),
        ..ServerConfig::owner_keys(KeySpec::read_write(&key), vec![])
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let other = second_account(&server);
    let (holder, full) = full_write_behind_a_lock(&server, &key).await;
    let refused = small_write(&server, &other).await.expect("small write");
    holder.rollback();
    assert_eq!(refused.status, 503, "{:?}", refused.headers);
    assert_eq!(refused.header("Retry-After"), Some("1"));
    let full = full.await.expect("full write");
    assert_eq!(full.status, 200, "{:?}", full.headers);
    assert_eq!(
        book_titles(&server.api(), Library::User(BOB), &other).await,
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn an_unread_response_leaves_the_work_budget_free() {
    const NOTES: usize = 50;
    const NOTE_BYTES: usize = 200 * 1024;
    let key = ApiToken::new("budget-fixture-key");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&key), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let other = second_account(&server);
    let address = server.address();
    let (unread, head) = blocking(move || {
        let note = json!({"itemType": "note", "note": "z".repeat(NOTE_BYTES)});
        let notes = Value::Array(vec![note; NOTES]);
        let mut write =
            PaddedWrite::open_items(&address, Library::User(OWNER), &key, &notes, MAX_BODY);
        write.send(MAX_BODY);
        let head = write.head();
        (write, head)
    })
    .await;
    assert_eq!(head.status, 200, "{:?}", head.headers);
    let length = head
        .header("Content-Length")
        .and_then(|length| length.parse::<usize>().ok());
    assert!(length > Some(NOTES * NOTE_BYTES), "{:?}", head.headers);
    let small = tokio::time::timeout(Duration::from_secs(2), small_write(&server, &other))
        .await
        .expect("a write waited behind an unread response")
        .expect("small write");
    assert_eq!(small.status, 200, "{:?}", small.headers);
    drop(unread);
}
