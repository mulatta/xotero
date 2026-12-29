mod sign;

use std::time::Duration;

use reqwest::{Client, Method, Response, Url};
use time::OffsetDateTime;

use crate::domain::{Digest, UploadId};
use sign::Signer;

pub const UPLOAD_POLICY_SECONDS: u32 = 300;
pub const UPLOAD_BODY_SECONDS: u32 = 3300;
pub const UPLOAD_SETTLE_MARGIN_SECONDS: u32 = 60;
pub const UPLOAD_KEEP_SECONDS: u32 = 7 * 86_400;
pub const DOWNLOAD_URL_SECONDS: u32 = 300;
pub const DELETE_URL_SECONDS: u32 = 10;
const BUCKET_LOCK_WAIT_SECONDS: u32 = 5;
const BUCKET_DRIVE_OPERATION_SECONDS: u32 = 30;
const CLOCK_DIFFERENCE_SECONDS: u32 = 5;
pub const DELETE_MARGIN_SECONDS: u32 =
    BUCKET_LOCK_WAIT_SECONDS + BUCKET_DRIVE_OPERATION_SECONDS + CLOCK_DIFFERENCE_SECONDS;
const ERROR_DOCUMENT_BYTES: usize = 8192;
const CHECKSUM: &str = "x-amz-checksum-sha256";
const DATABASE: &str = "x-amz-meta-xotero-database";
const UPLOAD: &str = "x-amz-meta-xotero-upload";
const BUCKET_MARK: &str = "xotero-mark";
const BUCKET_MARK_WAIT: Duration = Duration::from_secs(5);
const READ_STALL: Duration = Duration::from_secs(60);
const REQUEST_WAIT: Duration = Duration::from_secs(60);
const REQUEST_URL_SECONDS: u32 = 900;
const RETRY_AFTER: Duration = Duration::from_secs(1);
pub const PAGE: usize = 256;
const LISTED: usize = 1000;

#[derive(serde::Deserialize, serde::Serialize)]
pub struct BucketMark {
    pub database: String,
    pub number: i64,
    pub served_ms: Option<i64>,
}

pub enum LeftMark {
    Nothing,
    Unreadable,
    Mark(BucketMark),
}

impl LeftMark {
    pub fn readable(self) -> Option<BucketMark> {
        match self {
            Self::Mark(mark) => Some(mark),
            Self::Nothing | Self::Unreadable => None,
        }
    }
}

pub enum Seen {
    Nothing,
    Object(Option<String>),
}

#[derive(Debug, PartialEq)]
pub enum Write {
    Stored,
    Refused,
}

pub struct Listed {
    pub keys: Vec<Digest>,
    pub foreign: Vec<String>,
    pub next: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Objects {
    is_truncated: bool,
    next_continuation_token: Option<String>,
    #[serde(default)]
    contents: Vec<Object>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Object {
    key: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Uploads {
    is_truncated: bool,
    next_key_marker: Option<String>,
    next_upload_id_marker: Option<String>,
    #[serde(default, rename = "Upload")]
    uploads: Vec<Upload>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Upload {
    key: String,
    upload_id: String,
}

#[derive(PartialEq)]
enum Head {
    Same,
    Different,
    Unstated,
}

pub struct Form {
    pub url: String,
    pub fields: Vec<(String, String)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeleteAnswer {
    Deleted,
    Refused,
    Unknown,
}

pub fn delete_answer(reply: Option<(u16, &[u8])>) -> DeleteAnswer {
    let Some((status, body)) = reply else {
        return DeleteAnswer::Unknown;
    };
    match (status, error_code(body).as_deref()) {
        (200..=299, _) | (404, Some("NoSuchKey")) => DeleteAnswer::Deleted,
        (400 | 403, Some(_)) => DeleteAnswer::Refused,
        _ => DeleteAnswer::Unknown,
    }
}

#[derive(Clone)]
pub struct Config {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key: String,
    pub secret_key: String,
    pub path_style: bool,
}

#[derive(Debug)]
pub struct S3Error(String);

impl S3Error {
    fn status(status: u16, asked: &str) -> Self {
        Self(format!("{asked} was answered {status}"))
    }
}

impl std::fmt::Display for S3Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for S3Error {}

impl From<reqwest::Error> for S3Error {
    fn from(error: reqwest::Error) -> Self {
        let error = error.without_url();
        let mut text = error.to_string();
        let mut cause = std::error::Error::source(&error);
        while let Some(error) = cause {
            text = format!("{text}: {error}");
            cause = error.source();
        }
        Self(text)
    }
}

pub struct Storage {
    signer: Signer,
    name: String,
    address: Url,
    requests: Client,
    signed: Client,
}

impl Storage {
    pub fn new(cfg: &Config) -> Result<Self, S3Error> {
        let (scheme, host) = cfg
            .endpoint
            .split_once("://")
            .unwrap_or(("https", &cfg.endpoint));
        let (host, bucket) = (host.trim_end_matches('/'), &cfg.bucket);
        // RustFS/MinIO need path-style addressing; R2 accepts it too.
        let address = if cfg.path_style {
            format!("{scheme}://{host}/{bucket}/")
        } else {
            format!("{scheme}://{bucket}.{host}/")
        };
        Ok(Storage {
            signer: Signer {
                region: cfg.region.clone(),
                access_key: cfg.access_key.clone(),
                secret_key: cfg.secret_key.clone(),
            },
            name: bucket.clone(),
            address: Url::parse(&address)
                .map_err(|error| S3Error(format!("{address}: {error}")))?,
            requests: Client::builder().referer(false).build()?,
            signed: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()?,
        })
    }

    fn sign(
        &self,
        seconds: u32,
        method: &Method,
        key: &str,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> Url {
        let mut url = self.address.clone();
        url.set_path(&format!("{}{key}", url.path()));
        let now = OffsetDateTime::now_utc();
        self.signer.url(now, seconds, method, url, query, headers)
    }

    async fn send(
        &self,
        method: Method,
        key: &str,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> Result<Response, S3Error> {
        let url = self.sign(REQUEST_URL_SECONDS, &method, key, query, headers);
        let mut request = self.requests.request(method, url).body(body);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        Ok(request.timeout(REQUEST_WAIT).send().await?)
    }

    async fn read(
        &self,
        method: Method,
        key: &str,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> Result<Response, S3Error> {
        let first = self.send(method.clone(), key, query, headers, Vec::new());
        if let Ok(response) = first.await {
            return Ok(response);
        }
        tokio::time::sleep(RETRY_AFTER).await;
        self.send(method, key, query, headers, Vec::new()).await
    }

    async fn page<T: serde::de::DeserializeOwned>(
        &self,
        query: &[(&str, &str)],
    ) -> Result<T, S3Error> {
        let answer = self.read(Method::GET, "", query, &[]).await?;
        let status = answer.status().as_u16();
        if status != 200 {
            return Err(S3Error::status(status, "a listing"));
        }
        quick_xml::de::from_str(&answer.text().await?)
            .map_err(|error| S3Error(format!("a listing that cannot be read: {error}")))
    }

    async fn objects(&self, token: Option<&str>, most: usize) -> Result<Objects, S3Error> {
        let most = most.to_string();
        let mut query = vec![("list-type", "2"), ("max-keys", most.as_str())];
        query.extend(token.map(|token| ("continuation-token", token)));
        self.page(&query).await
    }

    pub(crate) async fn bucket_accessible(&self) -> bool {
        self.objects(None, 1).await.is_ok()
    }

    pub fn sign_upload(
        &self,
        database: &str,
        upload: UploadId,
        digest: &Digest,
        size: u32,
        expires: OffsetDateTime,
    ) -> Form {
        let checksum = digest.base64();
        let upload = upload.to_string();
        let fields = [
            ("bucket", self.name.as_str()),
            ("key", digest.key()),
            ("success_action_status", "201"),
            (CHECKSUM, &checksum),
            (DATABASE, database),
            (UPLOAD, &upload),
        ];
        let now = OffsetDateTime::now_utc();
        Form {
            url: self.address.as_str().trim_end_matches('/').to_owned(),
            fields: self.signer.form(now, expires, size, &fields),
        }
    }

    pub async fn holds(
        &self,
        digest: &Digest,
        size: u64,
        upload: UploadId,
    ) -> Result<bool, S3Error> {
        Ok(self.head(digest, size, Some(upload)).await? == Head::Same)
    }

    pub async fn holds_from(&self, database: &str, digest: &Digest) -> Result<bool, S3Error> {
        let answer = self.read(Method::HEAD, digest.key(), &[], &[]).await?;
        match answer.status().as_u16() {
            200 => Ok(answer
                .headers()
                .get(DATABASE)
                .is_some_and(|named| named.as_bytes() == database.as_bytes())),
            404 => Ok(false),
            status => Err(S3Error::status(status, "the head of an object")),
        }
    }

    pub async fn holds_after_a_restore(&self, digest: &Digest, size: u64) -> Result<bool, S3Error> {
        match self.head(digest, size, None).await? {
            Head::Same => Ok(true),
            Head::Different => Ok(false),
            Head::Unstated => self.reads_as(digest).await,
        }
    }

    async fn head(
        &self,
        digest: &Digest,
        size: u64,
        writer: Option<UploadId>,
    ) -> Result<Head, S3Error> {
        let ask = [("x-amz-checksum-mode", "ENABLED")];
        let answer = self.read(Method::HEAD, digest.key(), &[], &ask).await?;
        let header = |name| {
            answer
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        let writer = writer.map(|upload| upload.to_string());
        match answer.status().as_u16() {
            200 if header("content-length") != Some(size.to_string().as_str()) => {
                Ok(Head::Different)
            }
            200 if writer.is_some() && header(UPLOAD) != writer.as_deref() => Ok(Head::Different),
            200 => Ok(match header(CHECKSUM) {
                Some(checksum) if checksum == digest.base64() => Head::Same,
                _ => Head::Unstated,
            }),
            404 => Ok(Head::Different),
            status => Err(S3Error::status(status, "the head of an object")),
        }
    }

    async fn reads_as(&self, digest: &Digest) -> Result<bool, S3Error> {
        use sha2::Digest as _;

        let url = self.sign(DOWNLOAD_URL_SECONDS, &Method::GET, digest.key(), &[], &[]);
        let mut response = within(READ_STALL, self.signed.get(url).send()).await?;
        let status = response.status().as_u16();
        if status != 200 {
            return Err(S3Error::status(status, "the read of an object"));
        }
        let mut hash = sha2::Sha256::new();
        while let Some(chunk) = within(READ_STALL, response.chunk()).await? {
            hash.update(&chunk);
        }
        Ok(sign::hex(&hash.finalize()) == digest.key())
    }

    pub async fn list(&self, token: Option<String>) -> Result<Listed, S3Error> {
        let page = self.objects(token.as_deref(), LISTED).await?;
        let next = page.next_continuation_token.filter(|_| page.is_truncated);
        if page.is_truncated && (next.is_none() || next == token) {
            return Err(S3Error("a truncated listing has no new token".into()));
        }
        let mut listed = Listed {
            keys: Vec::new(),
            foreign: Vec::new(),
            next,
        };
        for object in page.contents {
            match Digest::parse(&object.key) {
                Some(digest) => listed.keys.push(digest),
                None if object.key == BUCKET_MARK => {}
                None => listed.foreign.push(object.key),
            }
        }
        Ok(listed)
    }

    pub async fn read_mark(&self) -> Result<(LeftMark, Seen), S3Error> {
        let read = async {
            let answer = self.read(Method::GET, BUCKET_MARK, &[], &[]).await?;
            let etag = answer.headers().get(reqwest::header::ETAG);
            let etag = etag.and_then(|etag| etag.to_str().ok()).map(str::to_owned);
            Ok::<_, S3Error>((answer.status().as_u16(), etag, answer.bytes().await?))
        };
        let (status, etag, body) = within(BUCKET_MARK_WAIT, read).await?;
        match (status, error_code(&body).as_deref()) {
            (200, _) => Ok((
                serde_json::from_slice(&body).map_or(LeftMark::Unreadable, LeftMark::Mark),
                Seen::Object(etag),
            )),
            (404, Some("NoSuchKey")) => Ok((LeftMark::Nothing, Seen::Nothing)),
            (404, Some("NoSuchBucket")) => {
                Err(S3Error(format!("there is no bucket named {:?}", self.name)))
            }
            (status, _) => Err(S3Error::status(status, "the read of the mark")),
        }
    }

    pub async fn write_mark(&self, seen: &Seen, mark: BucketMark) -> Result<Write, S3Error> {
        let condition = match seen {
            Seen::Nothing => ("if-none-match", "*"),
            Seen::Object(Some(etag)) => ("if-match", etag.as_str()),
            Seen::Object(None) => return Err(S3Error("the mark has no ETag".into())),
        };
        match self.put_mark(&mark, &[condition]).await? {
            200..=299 => Ok(Write::Stored),
            412 => Ok(Write::Refused),
            status => Err(S3Error::status(status, "the write of the mark")),
        }
    }

    pub async fn replace_mark(&self, mark: BucketMark) -> Result<(), S3Error> {
        match self.put_mark(&mark, &[]).await? {
            200..=299 => Ok(()),
            status => Err(S3Error::status(status, "the write of the mark")),
        }
    }

    async fn put_mark(&self, mark: &BucketMark, headers: &[(&str, &str)]) -> Result<u16, S3Error> {
        let body = serde_json::to_vec(mark).expect("a mark is JSON");
        let write = self.send(Method::PUT, BUCKET_MARK, &[], headers, body);
        Ok(within(BUCKET_MARK_WAIT, write).await?.status().as_u16())
    }

    pub fn sign_download(&self, key: &str, content_type: &str) -> String {
        let query = [
            ("response-content-disposition", "attachment"),
            ("response-content-type", content_type),
            ("response-cache-control", "no-store"),
        ];
        self.sign(DOWNLOAD_URL_SECONDS, &Method::GET, key, &query, &[])
            .into()
    }

    pub fn sign_delete(&self, key: &str) -> String {
        self.sign(DELETE_URL_SECONDS, &Method::DELETE, key, &[], &[])
            .into()
    }

    pub async fn send_delete(&self, key: &str, url: &str, timeout: Duration) -> DeleteAnswer {
        let send = async {
            if let Err(error) = self.abort_uploads(key).await {
                tracing::warn!(%error, "abort multipart uploads before delete");
                return None;
            }
            let mut response = self.signed.delete(url).send().await.ok()?;
            let status = response.status().as_u16();
            let mut body = Vec::new();
            while body.len() <= ERROR_DOCUMENT_BYTES {
                match response.chunk().await.ok()? {
                    Some(chunk) => body.extend_from_slice(&chunk),
                    None => return Some((status, body)),
                }
            }
            Some((status, Vec::new()))
        };
        let reply = tokio::time::timeout(timeout, send).await.ok().flatten();
        delete_answer(
            reply
                .as_ref()
                .map(|(status, body)| (*status, body.as_slice())),
        )
    }

    async fn abort_uploads(&self, key: &str) -> Result<(), S3Error> {
        // Prefix is discovery only: full returned key equality grants abort.
        let mut after: Option<(String, Option<String>)> = None;
        let mut seen = std::collections::HashSet::new();
        loop {
            if !seen.insert(after.clone()) {
                return Err(S3Error("a listing of uploads repeats itself".into()));
            }
            let mut query = vec![("uploads", ""), ("prefix", key), ("max-uploads", "32")];
            if let Some((key, upload)) = &after {
                query.push(("key-marker", key));
                query.extend(upload.iter().map(|id| ("upload-id-marker", id.as_str())));
            }
            let page: Uploads = self.page(&query).await?;
            for upload in page.uploads.iter().filter(|upload| upload.key == key) {
                let query = [("uploadId", upload.upload_id.as_str())];
                let answer = self.send(Method::DELETE, key, &query, &[], Vec::new());
                let status = answer.await?.status().as_u16();
                if !(200..300).contains(&status) {
                    return Err(S3Error::status(status, "the abort of an upload"));
                }
            }
            if !page.is_truncated {
                return Ok(());
            }
            let Some(next) = page.next_key_marker else {
                return Err(S3Error(
                    "a truncated listing of uploads names no key".into(),
                ));
            };
            after = Some((next, page.next_upload_id_marker));
        }
    }
}

async fn within<T, E: Into<S3Error>>(
    limit: Duration,
    work: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, S3Error> {
    match tokio::time::timeout(limit, work).await {
        Ok(done) => done.map_err(Into::into),
        Err(_) => Err(S3Error("the bucket did not answer in time".into())),
    }
}

// quick-xml checks markup matching but not XML 1.0's Name productions.
fn xml_name(name: &[u8]) -> bool {
    let Ok(name) = std::str::from_utf8(name) else {
        return false;
    };
    let start = |character| {
        matches!(character,
            ':' | 'A'..='Z' | '_' | 'a'..='z'
            | '\u{c0}'..='\u{d6}' | '\u{d8}'..='\u{f6}' | '\u{f8}'..='\u{2ff}'
            | '\u{370}'..='\u{37d}' | '\u{37f}'..='\u{1fff}'
            | '\u{200c}'..='\u{200d}' | '\u{2070}'..='\u{218f}'
            | '\u{2c00}'..='\u{2fef}' | '\u{3001}'..='\u{d7ff}'
            | '\u{f900}'..='\u{fdcf}' | '\u{fdf0}'..='\u{fffd}'
            | '\u{10000}'..='\u{effff}')
    };
    let mut characters = name.chars();
    characters.next().is_some_and(start)
        && characters.all(|character| {
            start(character)
                || matches!(character,
                    '-' | '.' | '0'..='9' | '\u{b7}'
                    | '\u{300}'..='\u{36f}' | '\u{203f}'..='\u{2040}')
        })
}

fn error_code(document: &[u8]) -> Option<String> {
    use quick_xml::events::{BytesStart, Event};
    use quick_xml::Reader;

    let Ok(text) = std::str::from_utf8(document) else {
        return None;
    };
    let xml_character = |character| {
        matches!(character, '\t' | '\n' | '\r' | '\u{20}'..='\u{d7ff}'
            | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}')
    };
    if !text.chars().all(xml_character) {
        return None;
    }
    // A declaration cannot follow even otherwise legal prolog whitespace.
    let mut reader = Reader::from_str(text);
    reader.config_mut().enable_all_checks(true);
    let mut depth = 0usize;
    let mut root_seen = false;
    let mut declaration_seen = false;
    let mut code_seen = false;
    let mut in_code = false;
    let mut code = String::new();
    loop {
        let event_start = reader.buffer_position();
        let Ok(event) = reader.read_event() else {
            return None;
        };
        match event {
            Event::Start(ref start) | Event::Empty(ref start) => {
                let empty = matches!(&event, Event::Empty(_));
                if !xml_name(start.name().as_ref()) {
                    return None;
                }
                if start.attributes().any(|attribute| match attribute {
                    Ok(attribute) => {
                        !xml_name(attribute.key.as_ref())
                            || attribute.value.contains(&b'<')
                            || attribute
                                .decoded_and_normalized_value(
                                    quick_xml::XmlVersion::Explicit1_0,
                                    reader.decoder(),
                                )
                                .map_or(true, |value| !value.chars().all(xml_character))
                    }
                    Err(_) => true,
                }) {
                    return None;
                }
                if depth == 0 {
                    if root_seen || empty || start.name().as_ref() != b"Error" {
                        return None;
                    }
                    root_seen = true;
                } else if start.name().as_ref() == b"Code" {
                    if depth != 1 || code_seen || empty {
                        return None;
                    }
                    code_seen = true;
                    in_code = true;
                } else if in_code {
                    return None;
                }
                if !empty {
                    depth += 1;
                }
            }
            Event::End(_) => {
                if in_code {
                    in_code = false;
                }
                depth = depth.checked_sub(1)?;
            }
            Event::Text(value) => {
                let Ok(value) = value.decode() else {
                    return None;
                };
                if value.contains("]]>")
                    || (depth == 0
                        && !value
                            .bytes()
                            .all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n')))
                {
                    return None;
                }
                if in_code {
                    code.push_str(&value);
                }
            }
            Event::GeneralRef(reference) => {
                if depth == 0 || in_code {
                    return None;
                }
                match reference.resolve_char_ref() {
                    Ok(Some(character)) if xml_character(character) => {}
                    Ok(Some(_)) => return None,
                    Ok(None) => {
                        let Ok(name) = reference.decode() else {
                            return None;
                        };
                        quick_xml::escape::resolve_predefined_entity(&name)?;
                    }
                    Err(_) => return None,
                }
            }
            Event::Decl(declaration) => {
                if event_start != 0
                    || root_seen
                    || declaration_seen
                    || declaration.version().is_err()
                {
                    return None;
                }
                declaration_seen = true;
                let Ok(content) = std::str::from_utf8(&declaration) else {
                    return None;
                };
                let start = BytesStart::from_content(content, 3);
                let mut previous = 0;
                for attribute in start.attributes() {
                    let Ok(attribute) = attribute else {
                        return None;
                    };
                    let order = match (attribute.key.as_ref(), attribute.value.as_ref()) {
                        (b"version", b"1.0") => 1,
                        (b"encoding", value) if value.eq_ignore_ascii_case(b"utf-8") => 2,
                        (b"standalone", b"yes" | b"no") => 3,
                        _ => return None,
                    };
                    if order <= previous {
                        return None;
                    }
                    previous = order;
                }
            }
            Event::Eof => return (root_seen && depth == 0 && code_seen).then_some(code),
            Event::CData(_) | Event::Comment(_) | Event::PI(_) | Event::DocType(_) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::http::{HeaderMap, Method, StatusCode, Uri};
    use axum::response::Redirect;
    use axum::routing::any;
    use axum::Router;

    use std::sync::Arc;
    use std::time::Duration;

    fn storage(endpoint: &str, path_style: bool) -> Storage {
        Storage::new(&Config {
            endpoint: endpoint.into(),
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style,
        })
        .unwrap()
    }

    #[test]
    fn delete_answers_are_definite_only_for_known_bucket_replies() {
        let error = |code: &str| format!("<Error><Code>{code}</Code><Message>m</Message></Error>");
        let no_such_key = error("NoSuchKey");
        let access_denied = error("AccessDenied");
        let no_such_bucket = error("NoSuchBucket");
        let invalid_request = error("InvalidRequest");
        let slow_down = error("SlowDown");
        for (reply, expected) in [
            (Some((204, "")), DeleteAnswer::Deleted),
            (Some((200, "")), DeleteAnswer::Deleted),
            (Some((404, no_such_key.as_str())), DeleteAnswer::Deleted),
            (Some((403, access_denied.as_str())), DeleteAnswer::Refused),
            (Some((400, invalid_request.as_str())), DeleteAnswer::Refused),
            (None, DeleteAnswer::Unknown),
            (Some((404, no_such_bucket.as_str())), DeleteAnswer::Unknown),
            (Some((404, "")), DeleteAnswer::Unknown),
            (Some((403, "")), DeleteAnswer::Unknown),
            (
                Some((403, "<Error><Code>AccessDenied")),
                DeleteAnswer::Unknown,
            ),
            (Some((503, slow_down.as_str())), DeleteAnswer::Unknown),
            (Some((500, "")), DeleteAnswer::Unknown),
            (Some((307, "")), DeleteAnswer::Unknown),
            (Some((409, access_denied.as_str())), DeleteAnswer::Unknown),
        ] {
            assert_eq!(
                delete_answer(reply.map(|(status, body)| (status, body.as_bytes()))),
                expected,
                "{reply:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_delete_aborts_only_exact_key_uploads_before_its_signed_request() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = Arc::clone(&events);
        let provider = Router::new().fallback(any(move |method: Method, uri: Uri| {
            let events = Arc::clone(&observed);
            async move {
                events.lock().unwrap().push(format!("{method} {uri}"));
                if method == Method::GET {
                    return (StatusCode::OK,
                        "<ListMultipartUploadsResult><Bucket>zotero</Bucket>\
                         <IsTruncated>false</IsTruncated>\
                         <Upload><Key>candidate</Key><UploadId>owned</UploadId>\
                         <Initiated>2026-10-27T00:00:00Z</Initiated><StorageClass>STANDARD</StorageClass></Upload>\
                         <Upload><Key>candidate-neighbor</Key><UploadId>unrelated</UploadId>\
                         <Initiated>2026-10-27T00:00:00Z</Initiated><StorageClass>STANDARD</StorageClass></Upload>\
                         </ListMultipartUploadsResult>");
                }
                (StatusCode::NO_CONTENT, "")
            }
        }));
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move { axum::serve(listener, provider).await });
        let storage = storage(&endpoint, true);

        let url = storage.sign_delete("candidate");
        assert!(url.contains("X-Amz-Expires=10&"), "{url}");
        let answer = storage
            .send_delete("candidate", &url, Duration::from_secs(10))
            .await;

        assert_eq!(answer, DeleteAnswer::Deleted);
        let events = events.lock().unwrap().clone();
        assert_eq!(events.len(), 3, "{events:?}");
        assert!(events[0].starts_with("GET /zotero/"), "{events:?}");
        assert!(events[0].contains("prefix=candidate"), "{events:?}");
        assert!(events[0].contains("X-Amz-Expires=900&"), "{events:?}");
        for deleted in &events[1..] {
            assert!(
                deleted.starts_with("DELETE /zotero/candidate?"),
                "{events:?}"
            );
        }
        assert!(events[1].contains("&uploadId=owned&"), "{events:?}");
        assert!(events[2].ends_with(url.split_once('?').unwrap().1));
        servers.abort_all();
        while let Some(result) = servers.join_next().await {
            assert!(result.unwrap_err().is_cancelled());
        }
    }

    #[tokio::test]
    async fn a_delete_is_not_sent_when_the_upload_listing_fails() {
        let terminal = "<ListMultipartUploadsResult><Bucket>zotero</Bucket>\
                        <IsTruncated>false</IsTruncated></ListMultipartUploadsResult>";
        let continued = "<ListMultipartUploadsResult><Bucket>zotero</Bucket>\
                         <IsTruncated>true</IsTruncated><NextKeyMarker>candidate</NextKeyMarker>\
                         <NextUploadIdMarker>cursor</NextUploadIdMarker></ListMultipartUploadsResult>";
        let missing = "<ListMultipartUploadsResult><Bucket>zotero</Bucket>\
                       <IsTruncated>true</IsTruncated></ListMultipartUploadsResult>";
        for (pages, expected_status, expected_gets) in [
            (vec![(200, continued), (200, terminal)], None, 2),
            (vec![(503, terminal)], Some(503), 1),
            (vec![(200, missing)], Some(0), 1),
            (vec![(200, continued), (200, continued)], Some(0), 2),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let pages = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::from(
                pages,
            )));
            let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
            let observed = Arc::clone(&requests);
            let provider = Router::new().fallback(any(move |method: Method, uri: Uri| {
                let requests = Arc::clone(&observed);
                let pages = Arc::clone(&pages);
                async move {
                    requests.lock().unwrap().push((method.clone(), uri));
                    if method == Method::GET {
                        let (status, body) = pages.lock().unwrap().pop_front().unwrap();
                        return (StatusCode::from_u16(status).unwrap(), body);
                    }
                    (StatusCode::NO_CONTENT, "")
                }
            }));
            let mut servers = tokio::task::JoinSet::new();
            servers.spawn(async move { axum::serve(listener, provider).await });
            let storage = storage(&endpoint, true);

            let url = storage.sign_delete("candidate");
            let answer = storage
                .send_delete("candidate", &url, Duration::from_secs(10))
                .await;

            let expected = if expected_status.is_none() {
                DeleteAnswer::Deleted
            } else {
                DeleteAnswer::Unknown
            };
            assert_eq!(answer, expected, "{expected_status:?}");
            let requests = requests.lock().unwrap().clone();
            let gets: Vec<_> = requests
                .iter()
                .filter(|(method, _)| *method == Method::GET)
                .collect();
            assert_eq!(gets.len(), expected_gets);
            for (_, uri) in &gets {
                assert!(uri.query().unwrap().contains("prefix=candidate"));
                assert!(uri.query().unwrap().contains("max-uploads=32"));
            }
            if expected_gets == 2 {
                assert!(gets[1].1.query().unwrap().contains("key-marker=candidate"));
                assert!(gets[1]
                    .1
                    .query()
                    .unwrap()
                    .contains("upload-id-marker=cursor"));
            }
            assert_eq!(
                requests
                    .iter()
                    .filter(|(method, _)| *method == Method::DELETE)
                    .count(),
                usize::from(expected_status.is_none())
            );
            servers.abort_all();
            while let Some(result) = servers.join_next().await {
                assert!(result.unwrap_err().is_cancelled());
            }
        }
    }

    #[tokio::test]
    async fn a_delete_is_not_sent_when_the_abort_of_an_upload_is_refused() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let storage = storage(&format!("http://{}", listener.local_addr().unwrap()), true);
        let (heard, mut hears) = tokio::sync::mpsc::unbounded_channel();
        let provider = Router::new().fallback(any(move |method: Method, uri: Uri| async move {
            let abort = uri.query().unwrap().contains("uploadId=owned");
            heard.send((method.clone(), abort)).unwrap();
            match (method, abort) {
                (Method::GET, _) => (
                    StatusCode::OK,
                    "<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>\
                     <Upload><Key>candidate</Key><UploadId>owned</UploadId></Upload>\
                     </ListMultipartUploadsResult>",
                ),
                (_, true) => (StatusCode::FORBIDDEN, ""),
                (_, false) => (StatusCode::NO_CONTENT, ""),
            }
        }));
        let server = tokio::spawn(async move { axum::serve(listener, provider).await });

        let url = storage.sign_delete("candidate");
        let answer = storage
            .send_delete("candidate", &url, Duration::from_secs(10))
            .await;

        assert_eq!(answer, DeleteAnswer::Unknown);
        assert_eq!(hears.recv().await, Some((Method::GET, false)));
        assert_eq!(hears.recv().await, Some((Method::DELETE, true)));
        assert!(hears.is_empty());
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_bucket_that_never_answers_is_given_up_after_a_minute_for_each_try() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let storage = storage(&format!("http://{}", listener.local_addr().unwrap()), true);
        let started = tokio::time::Instant::now();
        let listed = tokio::time::timeout(Duration::from_secs(600), storage.list(None)).await;
        assert!(listed.expect("the listing ends").is_err());
        assert_eq!(started.elapsed().as_secs(), 60 + 1 + 60);
    }

    #[tokio::test]
    async fn a_redirect_tells_its_target_no_signature() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let storage = storage(&format!("http://{}", listener.local_addr().unwrap()), true);
        let (heard, mut hears) = tokio::sync::mpsc::unbounded_channel();
        let target = any(move |uri: Uri, headers: HeaderMap| async move {
            heard.send(format!("{uri} {headers:?}")).unwrap();
        });
        let provider = Router::new()
            .route("/elsewhere", target)
            .fallback(any(|| async { Redirect::temporary("/elsewhere") }));
        let server = tokio::spawn(async move { axum::serve(listener, provider).await });
        let mark = BucketMark {
            database: "d".into(),
            number: 1,
            served_ms: None,
        };
        storage.replace_mark(mark).await.unwrap();
        let target_heard = hears.recv().await.unwrap();
        assert!(!target_heard.contains("X-Amz-"), "{target_heard}");
        server.abort();
    }

    #[tokio::test]
    async fn a_mark_is_written_only_over_what_the_read_found() {
        const NO_SUCH_KEY: &str = "<Error><Code>NoSuchKey</Code></Error>";
        for (found, etag, answer, expected) in [
            (
                StatusCode::OK,
                Some("\"read\""),
                StatusCode::OK,
                Some(Write::Stored),
            ),
            (
                StatusCode::NOT_FOUND,
                None,
                StatusCode::PRECONDITION_FAILED,
                Some(Write::Refused),
            ),
            (StatusCode::OK, None, StatusCode::OK, None),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let storage = storage(&format!("http://{}", listener.local_addr().unwrap()), true);
            let (heard, mut hears) = tokio::sync::mpsc::unbounded_channel();
            let provider = Router::new().fallback(any(
                move |method: Method, uri: Uri, headers: HeaderMap| async move {
                    if method == Method::GET {
                        let etag = etag.map(|etag| (axum::http::header::ETAG, etag));
                        return (found, axum::response::AppendHeaders(etag), NO_SUCH_KEY);
                    }
                    let condition = |name| {
                        let signed = uri.query().unwrap().contains(&format!("%3B{name}"));
                        headers.get(name).map(|value| (signed, value.clone()))
                    };
                    heard
                        .send((condition("if-match"), condition("if-none-match")))
                        .unwrap();
                    (answer, axum::response::AppendHeaders(None), "")
                },
            ));
            let server = tokio::spawn(async move { axum::serve(listener, provider).await });
            let (_, seen) = storage.read_mark().await.unwrap();
            let mark = BucketMark {
                database: "d".into(),
                number: 1,
                served_ms: None,
            };
            let written = storage.write_mark(&seen, mark).await.ok();
            assert_eq!(written, expected);
            let sent = written.map(|_| hears.try_recv().unwrap());
            let named = |value: &'static str| Some((true, value.parse().unwrap()));
            match etag {
                Some(etag) => assert_eq!(sent, Some((named(etag), None))),
                None if found == StatusCode::OK => assert_eq!(sent, None),
                None => assert_eq!(sent, Some((None, named("*")))),
            }
            assert!(hears.is_empty());
            server.abort();
        }
    }

    #[test]
    fn a_bucket_is_addressed_by_its_path_or_by_its_host() {
        let digest = Digest::parse(&"0a".repeat(32)).unwrap();
        for (endpoint, path_style, address) in [
            ("http://s3.test:9000/", true, "http://s3.test:9000/zotero"),
            ("https://s3.test", false, "https://zotero.s3.test"),
            ("s3.test", true, "https://s3.test/zotero"),
        ] {
            let storage = storage(endpoint, path_style);
            let upload = UploadId::parse("00000000-0000-4000-8000-000000000001").unwrap();
            let form = storage.sign_upload("d", upload, &digest, 1, OffsetDateTime::now_utc());
            assert_eq!(form.url, address);
            let url = storage.sign_download(digest.key(), "application/pdf");
            let object = format!("{address}/{}?", digest.key());
            assert!(url.starts_with(&object), "{url}");
        }
    }

    #[tokio::test]
    async fn a_read_asks_once_more_and_its_error_names_no_signature() {
        for (hung_up, found) in [(1, true), (2, false)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let storage = storage(&format!("http://{}", listener.local_addr().unwrap()), true);
            let provider = Router::new().fallback(any(|| async {
                "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"
            }));
            let server = tokio::spawn(async move {
                for _ in 0..hung_up {
                    drop(listener.accept().await.unwrap());
                }
                axum::serve(listener, provider).await
            });
            match storage.list(None).await {
                Ok(_) => assert!(found),
                Err(error) => {
                    assert!(!found, "{error}");
                    assert!(!error.to_string().contains("X-Amz"), "{error}");
                }
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_bucket_behind_https_is_asked_over_tls() {
        const HANDSHAKE: u8 = 22;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("https://{}", listener.local_addr().unwrap());
        let asked = tokio::spawn(async move {
            storage(&endpoint, true).bucket_accessible().await;
        });
        let (socket, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
            .await
            .expect("a connection")
            .unwrap();
        socket.readable().await.unwrap();
        let mut first = [0];
        assert_eq!(socket.try_read(&mut first).unwrap(), 1);
        assert_eq!(first, [HANDSHAKE]);
        asked.abort();
    }
}
