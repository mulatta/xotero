use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::Api;
use crate::support::ids::{ApiToken, Library};
use crate::support::seed::{self, BOB, BOB_LIBRARY};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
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
        let body = json!([{"itemType": "book", "title": title}])
            .to_string()
            .into_bytes();
        Self {
            stream,
            body,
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

    fn finish(mut self) -> crate::support::raw::Head {
        self.send(self.length);
        self.response()
    }

    fn response(mut self) -> crate::support::raw::Head {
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
        crate::support::raw::Head { status, headers }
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
