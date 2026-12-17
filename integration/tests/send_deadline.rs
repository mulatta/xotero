use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::ids::{ApiToken, Library};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
use crate::support::services::Services;

const STALL_SECONDS: u32 = 2;
const STALL: Duration = Duration::from_secs(STALL_SECONDS as u64);
const MARGIN: Duration = Duration::from_secs(3);
const NOTES: usize = 50;
const NOTE_BYTES: usize = 200 * 1024;
const LARGE: usize = NOTES * NOTE_BYTES;
const SLOW_CHUNK: usize = 64 * 1024;
const SLOW_PAUSE: Duration = Duration::from_millis(25);

async fn server(key: &ApiToken) -> Server<'static> {
    let mut config = ServerConfig::owner_keys(KeySpec::read_write(key), vec![]);
    config.send_stall_seconds = Some(STALL_SECONDS);
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

async fn seed_notes(server: &Server<'_>, key: &ApiToken) {
    let note = format!("<p>{}</p>", "z".repeat(NOTE_BYTES));
    let notes = Value::Array(vec![json!({"itemType": "note", "note": note}); NOTES]);
    let response = server
        .api()
        .post(&Library::User(OWNER).path("/items"))
        .key(key)
        .json(&notes)
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "seed the notes");
}

struct Exchange {
    stream: TcpStream,
    status: u16,
    length: usize,
    received: usize,
}

impl Exchange {
    fn start(address: &str, key: &ApiToken, path: &str, close: bool) -> Self {
        let stream = TcpStream::connect(address).expect("connect to xotero");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("set read timeout");
        let mut exchange = Self {
            stream,
            status: 0,
            length: 0,
            received: 0,
        };
        exchange.request(address, key, path, close);
        exchange
    }

    fn request(&mut self, address: &str, key: &ApiToken, path: &str, close: bool) {
        let connection = if close { "Connection: close\r\n" } else { "" };
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {address}\r\n{connection}Zotero-API-Version: 3\r\n\
             Zotero-API-Key: {}\r\n\r\n",
            key.as_str()
        );
        self.stream
            .write_all(request.as_bytes())
            .expect("send the request");
        let mut head = Vec::new();
        let mut byte = [0; 1];
        while !head.ends_with(b"\r\n\r\n") {
            self.stream
                .read_exact(&mut byte)
                .expect("read the response head");
            head.push(byte[0]);
        }
        let head = String::from_utf8(head).expect("ASCII response head");
        self.status = head
            .split(' ')
            .nth(1)
            .and_then(|code| code.parse().ok())
            .unwrap_or_else(|| panic!("no status in {head:?}"));
        self.length = head
            .split("\r\n")
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().ok())?
            })
            .unwrap_or_else(|| panic!("no Content-Length in {head:?}"));
        self.received = 0;
    }

    fn read_body(&mut self, pause: Duration) {
        let mut buffer = vec![0; SLOW_CHUNK];
        while self.received < self.length {
            let want = SLOW_CHUNK.min(self.length - self.received);
            let count = self
                .stream
                .read(&mut buffer[..want])
                .expect("read the response body");
            assert!(count > 0, "closed after {} bytes", self.received);
            self.received += count;
            std::thread::sleep(pause);
        }
    }

    fn read_until_closed(&mut self) {
        let mut buffer = vec![0; SLOW_CHUNK];
        loop {
            match self.stream.read(&mut buffer) {
                Ok(0) => return,
                Ok(count) => self.received += count,
                Err(error) if error.kind() == ErrorKind::ConnectionReset => return,
                Err(error) => panic!(
                    "connection still open after {} of {} bytes: {error}",
                    self.received, self.length
                ),
            }
        }
    }
}

#[tokio::test]
async fn a_response_the_client_stops_reading_is_closed_after_the_stall_bound() {
    let key = ApiToken::new("send-stall-unread-key");
    let server = server(&key).await;
    seed_notes(&server, &key).await;
    let address = server.address();
    let path = Library::User(OWNER).path(&format!("/items?limit={NOTES}"));
    let exchange = tokio::task::spawn_blocking(move || {
        let mut exchange = Exchange::start(&address, &key, &path, true);
        assert_eq!(exchange.status, 200, "listing status");
        assert!(
            exchange.length > LARGE,
            "listing is {} bytes",
            exchange.length
        );
        std::thread::sleep(STALL + MARGIN);
        exchange.read_until_closed();
        exchange
    })
    .await
    .expect("client thread");
    assert!(
        exchange.received < exchange.length,
        "the server sent all {} bytes to a client that read nothing for {:?}",
        exchange.length,
        STALL + MARGIN
    );
}

#[tokio::test]
async fn a_slow_reader_that_keeps_reading_gets_the_whole_response() {
    let key = ApiToken::new("send-stall-slow-key");
    let server = server(&key).await;
    seed_notes(&server, &key).await;
    let address = server.address();
    let path = Library::User(OWNER).path(&format!("/items?limit={NOTES}"));
    let (exchange, elapsed) = tokio::task::spawn_blocking(move || {
        let started = Instant::now();
        let mut exchange = Exchange::start(&address, &key, &path, true);
        assert_eq!(exchange.status, 200, "listing status");
        exchange.read_body(SLOW_PAUSE);
        (exchange, started.elapsed())
    })
    .await
    .expect("client thread");
    assert_eq!(exchange.received, exchange.length);
    assert!(
        elapsed > STALL,
        "the slow read took {elapsed:?}, not longer than the {STALL:?} bound"
    );
}

#[tokio::test]
async fn an_idle_keep_alive_connection_outlives_the_stall_bound() {
    let key = ApiToken::new("send-stall-idle-key");
    let server = server(&key).await;
    let address = server.address();
    let path = Library::User(OWNER).path("/items?limit=1");
    tokio::task::spawn_blocking(move || {
        let mut exchange = Exchange::start(&address, &key, &path, false);
        assert_eq!(exchange.status, 200, "first request");
        exchange.read_body(Duration::ZERO);
        std::thread::sleep(STALL + MARGIN);
        exchange.request(&address, &key, &path, true);
        assert_eq!(exchange.status, 200, "request after the idle wait");
        exchange.read_body(Duration::ZERO);
    })
    .await
    .expect("client thread");
}
