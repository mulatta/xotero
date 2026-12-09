use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use super::ids::ApiToken;

pub struct Head {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

impl Head {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

pub enum Framing {
    ContentLength,
    Chunked,
}

pub fn route(address: &str, method: &str, path: &str, key: &ApiToken) -> Head {
    send(
        address,
        &[
            format!("{method} {path} HTTP/1.1"),
            format!("Host: {address}"),
            "Connection: close".to_owned(),
            "Content-Length: 0".to_owned(),
            "Zotero-API-Version: 3".to_owned(),
            format!("Zotero-API-Key: {}", key.as_str()),
        ],
    )
}

pub fn incomplete_body(
    address: &str,
    method: &str,
    path: &str,
    key: Option<&ApiToken>,
    framing: Framing,
) -> u16 {
    let mut lines = vec![
        format!("{method} {path} HTTP/1.1"),
        format!("Host: {address}"),
        "Connection: close".to_owned(),
        "Content-Encoding: gzip".to_owned(),
        match framing {
            Framing::ContentLength => "Content-Length: 1048576".to_owned(),
            Framing::Chunked => "Transfer-Encoding: chunked".to_owned(),
        },
    ];
    lines.extend(key.map(|key| format!("Zotero-API-Key: {}", key.as_str())));
    send(address, &lines).status
}

pub fn exchange(
    address: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
) -> (Head, Vec<u8>) {
    let mut lines = vec![
        format!("{method} {path} HTTP/1.1"),
        format!("Host: {address}"),
        "Connection: close".to_owned(),
    ];
    lines.extend(
        headers
            .iter()
            .map(|(name, value)| format!("{name}: {value}")),
    );
    let (mut stream, head, mut body) = open(address, &lines);
    stream
        .read_to_end(&mut body)
        .unwrap_or_else(|e| panic!("{} body: {e}", lines[0]));
    (head, body)
}

fn send(address: &str, lines: &[String]) -> Head {
    open(address, lines).1
}

fn open(address: &str, lines: &[String]) -> (TcpStream, Head, Vec<u8>) {
    let mut connection = Connection::send(address, lines, Duration::from_secs(3));
    let head = connection.head();
    (connection.stream, head, connection.received)
}

pub struct Connection {
    stream: TcpStream,
    request: String,
    received: Vec<u8>,
}

impl Connection {
    pub fn expect_continue(address: &str, path: &str, length: usize, timeout: Duration) -> Self {
        Self::send(
            address,
            &[
                format!("POST {path} HTTP/1.1"),
                format!("Host: {address}"),
                format!("Content-Length: {length}"),
                "Expect: 100-continue".to_owned(),
                "Connection: close".to_owned(),
            ],
            timeout,
        )
    }

    fn send(address: &str, lines: &[String], timeout: Duration) -> Self {
        let mut stream = TcpStream::connect(address).expect("connect to xotero");
        stream
            .set_read_timeout(Some(timeout))
            .expect("set read timeout");
        stream
            .write_all(format!("{}\r\n\r\n", lines.join("\r\n")).as_bytes())
            .expect("send request head");
        Self {
            stream,
            request: lines[0].clone(),
            received: Vec::new(),
        }
    }

    pub fn write(&mut self, body: &[u8]) {
        self.stream
            .write_all(body)
            .unwrap_or_else(|e| panic!("{} body: {e}", self.request));
    }

    pub fn head(&mut self) -> Head {
        let mut buffer = [0; 4096];
        let end = loop {
            if let Some(end) = self.received.windows(4).position(|w| w == b"\r\n\r\n") {
                break end;
            }
            let count = self
                .stream
                .read(&mut buffer)
                .unwrap_or_else(|e| panic!("{} got no response head: {e}", self.request));
            assert!(count > 0, "{} closed before a response head", self.request);
            self.received.extend_from_slice(&buffer[..count]);
        };
        let head = String::from_utf8(self.received[..end].to_vec()).expect("ASCII response head");
        self.received.drain(..end + 4);
        let mut head_lines = head.split("\r\n");
        let status = head_lines
            .next()
            .and_then(|line| line.split(' ').nth(1))
            .and_then(|code| code.parse().ok())
            .unwrap_or_else(|| panic!("malformed status line in {head:?}"));
        let headers = head_lines
            .map(|line| {
                let (name, value) = line
                    .split_once(':')
                    .unwrap_or_else(|| panic!("malformed header {line:?}"));
                (name.to_owned(), value.trim().to_owned())
            })
            .collect();
        Head { status, headers }
    }
}
