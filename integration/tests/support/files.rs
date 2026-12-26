use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use super::api::Response;
use super::seed::sha256_hex;
use super::server::Server;
use super::sync::{create, id, Desk};

const BOUNDARY: &str = "xotero-upload";
pub const FORM_SECONDS: i64 = 300;
pub const BODY_SECONDS: i64 = 3300;
pub const MARGIN_SECONDS: i64 = 60;
pub const KEPT_SECONDS: i64 = 7 * 86_400;
pub const TEXT_BYTES: usize = 1024 * 1024;
pub const TEXT_INDEX_SECONDS: u64 = 5;
pub const QUEUE_WAIT_SECONDS: i64 = FORM_SECONDS + BODY_SECONDS + MARGIN_SECONDS;

pub fn digest(bytes: &[u8]) -> String {
    sha256_hex(bytes)
}

pub fn checksum(bytes: &[u8]) -> String {
    use sha2::Digest;
    base64(&sha2::Sha256::digest(bytes))
}

pub fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::new();
    for chunk in bytes.chunks(3) {
        let bits = chunk.iter().enumerate().fold(0u32, |bits, (index, byte)| {
            bits | u32::from(*byte) << (16 - 8 * index)
        });
        for index in 0..4 {
            encoded.push(if index <= chunk.len() {
                char::from(ALPHABET[(bits >> (18 - 6 * index) & 63) as usize])
            } else {
                '='
            });
        }
    }
    encoded
}

pub async fn ask(desk: &Desk, bytes: &[u8]) -> Response {
    desk.request(Method::POST, "uploads")
        .json(&json!({"sha256": digest(bytes), "size": bytes.len()}))
        .send()
        .await
}

pub struct Upload {
    pub id: String,
    pub url: String,
    pub fields: Vec<(String, String)>,
}

impl Upload {
    pub fn of(answer: &Value) -> Self {
        let text = |value: &Value| value.as_str().expect("a text").to_owned();
        let fields = answer["form"]["fields"]
            .as_object()
            .unwrap_or_else(|| panic!("{answer} has no form"));
        Self {
            id: text(&answer["upload"]),
            url: text(&answer["form"]["url"]),
            fields: fields
                .iter()
                .map(|(name, value)| (name.clone(), text(value)))
                .collect(),
        }
    }

    pub fn body(&self, bytes: &[u8]) -> Vec<u8> {
        let mut form = Vec::new();
        for (name, value) in &self.fields {
            write!(form, "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").expect("a field");
        }
        write!(form, "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"file\"\r\nContent-Type: application/octet-stream\r\n\r\n").expect("the file part");
        form.extend_from_slice(bytes);
        write!(form, "\r\n--{BOUNDARY}--\r\n").expect("the end of the form");
        form
    }

    pub async fn post(&self, bytes: &[u8]) -> StatusCode {
        reqwest::Client::new()
            .post(&self.url)
            .header(
                "Content-Type",
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(self.body(bytes))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .expect("post to the bucket")
            .status()
    }
}

pub struct Halted {
    socket: TcpStream,
    rest: Vec<u8>,
}

impl Upload {
    pub fn begin(&self, bytes: &[u8]) -> Halted {
        let url = reqwest::Url::parse(&self.url).expect("the address of the bucket");
        let mut body = self.body(bytes);
        let head = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: multipart/form-data; \
             boundary={BOUNDARY}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            url.path(),
            url.authority(),
            body.len()
        );
        let end = format!("\r\n--{BOUNDARY}--\r\n").len();
        let rest = body.split_off(body.len() - end - bytes.len() / 2);
        let mut socket = TcpStream::connect(url.authority()).expect("connect to the bucket");
        socket
            .set_read_timeout(Some(Duration::from_secs(15)))
            .expect("a read timeout");
        socket.write_all(head.as_bytes()).expect("the head");
        socket.write_all(&body).expect("the first half of the form");
        Halted { socket, rest }
    }
}

impl Halted {
    pub fn end(mut self) -> StatusCode {
        self.socket.write_all(&self.rest).expect("the rest");
        let mut answer = String::new();
        self.socket.read_to_string(&mut answer).expect("an answer");
        let status = answer.split_ascii_whitespace().nth(1).expect("a status");
        status.parse().expect("a known status")
    }
}

pub async fn issue(desk: &Desk, bytes: &[u8]) -> Upload {
    let answer = ask(desk, bytes).await;
    assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
    let body = answer.json();
    assert_eq!(body.get("present"), None, "{body}");
    Upload::of(&body)
}

pub async fn finish(desk: &Desk, upload: &str) -> Response {
    desk.request(Method::POST, &format!("uploads/{upload}/finish"))
        .send()
        .await
}

pub async fn uploaded(desk: &Desk, bytes: &[u8]) -> Upload {
    let upload = issue(desk, bytes).await;
    assert_eq!(upload.post(bytes).await, StatusCode::CREATED);
    let finished = finish(desk, &upload.id).await;
    assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
    upload
}

pub fn file(bytes: &[u8]) -> Value {
    json!({"content_type": "application/pdf", "filename": "paper.pdf",
           "sha256": digest(bytes), "size": bytes.len()})
}

pub fn set_file(id: &str, attachment: &str, bytes: &[u8], base: Option<&str>) -> Value {
    json!({"id": id, "type": "attachment.set_file", "attachment": attachment,
           "sha256": digest(bytes), "size": bytes.len(), "filename": "paper.pdf",
           "content_type": "application/pdf", "base": base})
}

pub fn set_image(id: &str, attachment: &str, bytes: &[u8], base: Option<&str>) -> Value {
    let mut command = set_file(id, attachment, bytes, base);
    command["filename"] = json!("figure.png");
    command["content_type"] = json!("image/png");
    command
}

pub async fn attachment(desk: &Desk) -> String {
    let (record, made) = (id(), id());
    let outcome = desk
        .one(create(&made, "attachment", &record, None, json!({})))
        .await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    record
}

pub async fn attach(desk: &Desk, attachment: &str, bytes: &[u8], base: Option<&str>) -> Value {
    desk.one(set_file(&id(), attachment, bytes, base)).await
}

pub fn count(server: &Server<'_>, table: &str, bytes: &[u8]) -> String {
    server.sql(&format!(
        "select count(*) from {table} where sha256 = '{}'",
        digest(bytes)
    ))
}

pub fn queue(server: &Server<'_>, bytes: &[u8]) -> String {
    server.sql(&format!(
        "select case when mark is null then 'queued' else 'marked' end \
         from blob_retirements where blob_key = '{}'",
        digest(bytes)
    ))
}

pub fn age(server: &Server<'_>, bytes: &[u8], seconds: i64) {
    server.sql(&format!(
        "update uploads set expires_at = expires_at - interval '{seconds} seconds' \
         where sha256 = '{}'",
        digest(bytes)
    ));
}

pub fn due(server: &Server<'_>, bytes: &[u8]) {
    let key = digest(bytes);
    server.sql(&format!(
        "update blob_retirements set not_before = clock_timestamp() - interval '1 second' \
         where blob_key = '{key}' and mark is null; \
         update blob_retirements set quiet_until = clock_timestamp() - interval '1 second' \
         where blob_key = '{key}' and mark is not null"
    ));
}
