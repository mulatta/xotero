use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use s3::creds::Credentials;
use s3::{Bucket, Region};

pub use s3::error::S3Error;

const SIGNED_DOWNLOAD_CAPACITY: usize = 4096;
const MIN_REMAINING_LIFETIME: Duration = Duration::from_secs(120);
pub const UPLOAD_POLICY_SECONDS: u32 = 300;
pub const UPLOAD_BODY_SECONDS: u32 = 3300;
pub const UPLOAD_SETTLE_MARGIN_SECONDS: u32 = 60;
pub const DELETE_URL_SECONDS: u32 = 10;
const BUCKET_LOCK_WAIT_SECONDS: u32 = 5;
const BUCKET_DRIVE_OPERATION_SECONDS: u32 = 30;
const CLOCK_DIFFERENCE_SECONDS: u32 = 5;
pub const DELETE_MARGIN_SECONDS: u32 =
    BUCKET_LOCK_WAIT_SECONDS + BUCKET_DRIVE_OPERATION_SECONDS + CLOCK_DIFFERENCE_SECONDS;
const ERROR_DOCUMENT_BYTES: usize = 8192;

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
    pub presign_ttl: u32,
}

pub struct Storage {
    bucket: Box<Bucket>,
    presign_ttl: u32,
    signed_downloads: Mutex<HashMap<(String, String), SignedDownload>>,
    deletes: reqwest::Client,
}

struct SignedDownload {
    url: String,
    expires_at: Instant,
}

impl SignedDownload {
    fn reusable_at(&self, now: Instant) -> bool {
        self.expires_at.saturating_duration_since(now) >= MIN_REMAINING_LIFETIME
    }

    fn reusable_url(&self) -> Option<String> {
        self.reusable_at(Instant::now()).then(|| self.url.clone())
    }
}

pub struct Md5Digest([u8; 16]);

impl Md5Digest {
    pub fn from_hex(hex: &str) -> Option<Self> {
        let mut digest = [0; 16];
        if hex.len() != 32 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        for (byte, pair) in digest.iter_mut().zip(hex.as_bytes().chunks(2)) {
            *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
        }
        Some(Self(digest))
    }

    pub fn key(&self) -> String {
        self.0.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn base64(&self) -> String {
        const ALPHABET: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut encoded = String::with_capacity(24);
        for chunk in self.0.chunks(3) {
            let bits = chunk.iter().enumerate().fold(0u32, |bits, (index, &byte)| {
                bits | u32::from(byte) << (16 - 8 * index)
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
}

impl Storage {
    pub fn new(cfg: &Config) -> Result<Self, S3Error> {
        let region = Region::Custom {
            region: cfg.region.clone(),
            endpoint: cfg.endpoint.clone(),
        };
        let creds = Credentials::new(
            Some(&cfg.access_key),
            Some(&cfg.secret_key),
            None,
            None,
            None,
        )?;
        let mut bucket = Bucket::new(&cfg.bucket, region, creds)?;
        // RustFS/MinIO need path-style addressing; R2 accepts it too.
        if cfg.path_style {
            bucket = bucket.with_path_style();
        }
        Ok(Storage {
            bucket,
            presign_ttl: cfg.presign_ttl,
            signed_downloads: Mutex::new(HashMap::new()),
            deletes: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()?,
        })
    }

    pub(crate) async fn bucket_accessible(&self) -> bool {
        self.bucket
            .list_page(String::new(), None, None, None, Some(1))
            .await
            .is_ok_and(|(_, status)| status == 200)
    }

    pub async fn signed_upload(
        &self,
        key: &str,
        size: u32,
        md5: &Md5Digest,
        boundary: &str,
    ) -> Result<serde_json::Value, S3Error> {
        use s3::post_policy::{PostPolicyField as Field, PostPolicyValue as Value};
        use std::fmt::Write;

        let policy = s3::PostPolicy::new(UPLOAD_POLICY_SECONDS)
            .condition(Field::Key, Value::Exact(key.into()))?
            .condition(
                Field::Custom("Content-MD5".into()),
                Value::Exact(md5.base64().into()),
            )?
            .condition(Field::ContentLengthRange, Value::Range(size, size))?
            .condition(Field::SuccessActionStatus, Value::Exact("201".into()))?;
        let post = self.bucket.presign_post(policy).await?;
        let mut prefix = String::new();
        for (name, value) in post.fields {
            write!(
                prefix,
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .expect("writing to a string");
        }
        write!(
            prefix,
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"attachment\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .expect("writing to a string");
        Ok(serde_json::json!({
            "url": post.url,
            "contentType": format!("multipart/form-data; boundary={boundary}"),
            "prefix": prefix,
            "suffix": format!("\r\n--{boundary}--\r\n"),
        }))
    }

    pub async fn holds_upload(&self, key: &str, size: u64, md5: &str) -> Result<bool, S3Error> {
        match self.bucket.head_object(key).await? {
            (head, 200) => Ok(head
                .content_length
                .is_some_and(|length| u64::try_from(length) == Ok(size))
                && head.e_tag.is_some_and(|tag| {
                    tag.strip_prefix('"')
                        .and_then(|tag| tag.strip_suffix('"'))
                        .is_some_and(|tag| tag.eq_ignore_ascii_case(md5))
                })),
            (_, 404) => Ok(false),
            (_, status) => Err(S3Error::HttpFailWithBody(
                status,
                "upload head failed".into(),
            )),
        }
    }

    pub async fn put<R: tokio::io::AsyncRead + Unpin + Send + ?Sized>(
        &self,
        key: &str,
        reader: &mut R,
        content_type: &str,
        parts: usize,
    ) -> Result<(), S3Error> {
        let response = self
            .bucket
            .put_object_stream_builder(key)
            .with_content_type(content_type)
            .with_max_concurrent_chunks(parts)
            .execute_stream(reader)
            .await?;
        let code = response.status_code();
        if !(200..300).contains(&code) {
            return Err(S3Error::HttpFailWithBody(
                code,
                "object upload did not succeed".into(),
            ));
        }
        Ok(())
    }

    pub async fn sign_delete(&self, key: &str) -> Result<String, S3Error> {
        self.bucket.presign_delete(key, DELETE_URL_SECONDS).await
    }

    pub async fn send_delete(&self, key: &str, url: &str, timeout: Duration) -> DeleteAnswer {
        let send = async {
            if let Err(error) = self.abort_uploads(key).await {
                tracing::warn!(%error, "abort multipart uploads before delete");
                return None;
            }
            let mut response = self.deletes.delete(url).send().await.ok()?;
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
        // Page API retains HTTP status; the SDK aggregate listing discards it.
        // Prefix is discovery only: full returned key equality grants abort.
        let mut key_marker = None;
        let mut upload_marker = None;
        let mut seen = std::collections::HashSet::new();
        loop {
            if !seen.insert((key_marker.clone(), upload_marker.clone())) {
                return Err(S3Error::InvalidMultipartUploadsPagination(
                    "pagination cursor repeated",
                ));
            }
            let (page, status) = self
                .bucket
                .list_multiparts_uploads_page(Some(key), None, key_marker, upload_marker, Some(32))
                .await?;
            if !(200..300).contains(&status) {
                return Err(S3Error::HttpFailWithBody(
                    status,
                    "multipart listing failed".into(),
                ));
            }
            for upload in page.uploads {
                if upload.key == key {
                    self.bucket.abort_upload(key, &upload.id).await?;
                }
            }
            if !page.is_truncated {
                break;
            }
            key_marker = Some(page.next_marker.ok_or(
                S3Error::InvalidMultipartUploadsPagination(
                    "truncated response has no next key marker",
                ),
            )?);
            upload_marker = page.next_upload_id_marker;
        }
        Ok(())
    }

    pub fn presign_ttl(&self) -> u32 {
        self.presign_ttl
    }

    fn download_query(&self, content_type: &str) -> HashMap<String, String> {
        HashMap::from([
            ("response-content-type".into(), content_type.into()),
            (
                "response-cache-control".into(),
                format!("private, max-age={}", self.presign_ttl),
            ),
        ])
    }

    pub async fn presign_head(&self, key: &str, content_type: &str) -> Result<String, S3Error> {
        use hmac::Mac;
        use reqwest::header::{HeaderMap, HOST};
        use s3::command::Command;
        use s3::request::{tokio_backend::ReqwestRequest, Request};
        use s3::signing::{canonical_request, HmacSha256};

        if self.presign_ttl > 604_800 {
            return Err(S3Error::MaxExpiry(self.presign_ttl));
        }
        let request = ReqwestRequest::new(&self.bucket, key, Command::HeadObject).await?;
        let query = self.download_query(content_type);
        let url = request
            .presigned_url_no_sig(self.presign_ttl, None, Some(&query))
            .await?;
        let mut headers = HeaderMap::new();
        headers.insert(HOST, url.authority().parse()?);
        let canonical = canonical_request("HEAD", &url, &headers, "UNSIGNED-PAYLOAD")?;
        let mut mac = HmacSha256::new_from_slice(&request.signing_key().await?)?;
        mac.update(request.string_to_sign(&canonical)?.as_bytes());
        let signature = mac.finalize().into_bytes();
        Ok(format!("{url}&X-Amz-Signature={signature:x}"))
    }

    pub async fn presign_get(&self, key: &str, content_type: &str) -> Result<String, S3Error> {
        let cache_key = (key.to_owned(), content_type.to_owned());
        if let Some(url) = self
            .signed_downloads
            .lock()
            .unwrap()
            .get(&cache_key)
            .and_then(SignedDownload::reusable_url)
        {
            return Ok(url);
        }

        let ttl = Duration::from_secs(self.presign_ttl.into());
        let query = self.download_query(content_type);
        let expires_at = Instant::now() + ttl;
        let url = self
            .bucket
            .presign_get(key, self.presign_ttl, Some(query))
            .await?;
        if ttl <= MIN_REMAINING_LIFETIME {
            return Ok(url);
        }

        let mut downloads = self.signed_downloads.lock().unwrap();
        if let Some(url) = downloads
            .get(&cache_key)
            .and_then(SignedDownload::reusable_url)
        {
            return Ok(url);
        }
        if downloads.len() == SIGNED_DOWNLOAD_CAPACITY {
            let now = Instant::now();
            downloads.retain(|_, download| download.reusable_at(now));
            if downloads.len() == SIGNED_DOWNLOAD_CAPACITY {
                let (soonest, _) = downloads
                    .iter()
                    .min_by_key(|(_, download)| download.expires_at)
                    .unwrap();
                let soonest = soonest.clone();
                downloads.remove(&soonest);
            }
        }
        downloads.insert(
            cache_key,
            SignedDownload {
                url: url.clone(),
                expires_at,
            },
        );
        Ok(url)
    }

    /// Verify exact stored bytes, never ETag or expanded attachment content.
    /// Only a canonical NoSuchKey response or proven byte mismatch is absence
    /// of valid bytes; provider, framing and transport failures remain errors.
    pub async fn verify_object(
        &self,
        key: &str,
        size: u64,
        md5: &str,
        timeout: std::time::Duration,
    ) -> Result<bool, S3Error> {
        self.copy_verified_object(key, size, md5, timeout, &mut tokio::io::sink())
            .await
    }

    pub async fn copy_verified_object(
        &self,
        key: &str,
        size: u64,
        md5: &str,
        timeout: std::time::Duration,
        target: &mut (impl tokio::io::AsyncWrite + Unpin + Send),
    ) -> Result<bool, S3Error> {
        use md5::{Digest, Md5};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let verify = async {
            let mut response = self.bucket.get_object_stream(key).await?;
            let status = response.status_code;
            if status != 200 {
                if status != 404 {
                    return Err(S3Error::HttpFailWithBody(
                        status,
                        "object verification failed".into(),
                    ));
                }
                // Error documents have a separate fixed cap. Never turn a
                // missing bucket, proxy 404, malformed or truncated XML into
                // permission to publish a different object pointer.
                let mut document = [0u8; ERROR_DOCUMENT_BYTES + 1];
                let mut length = 0;
                while length < document.len() {
                    let read = response.read(&mut document[length..]).await?;
                    if read == 0 {
                        break;
                    }
                    length += read;
                }
                if length <= ERROR_DOCUMENT_BYTES
                    && error_code(&document[..length]).as_deref() == Some("NoSuchKey")
                {
                    return Ok(false);
                }
                return Err(S3Error::HttpFailWithBody(
                    status,
                    "not a complete NoSuchKey error document".into(),
                ));
            }
            let mut hash = Md5::new();
            let mut read_bytes = 0u64;
            let mut buffer = [0u8; 64 * 1024];
            loop {
                // At most expected size + 1 bytes are consumed. That extra
                // byte proves mismatch without downloading an oversized blob.
                let remaining = size.saturating_sub(read_bytes).saturating_add(1);
                let limit = usize::try_from(remaining.min(64 * 1024))
                    .map_err(|error| std::io::Error::other(error.to_string()))?;
                let read = response.read(&mut buffer[..limit]).await?;
                if read == 0 {
                    return Ok(read_bytes == size
                        && format!("{:x}", hash.finalize()).eq_ignore_ascii_case(md5));
                }
                read_bytes = read_bytes
                    .checked_add(u64::try_from(read).map_err(std::io::Error::other)?)
                    .ok_or_else(|| std::io::Error::other("object length overflow"))?;
                if read_bytes > size {
                    return Ok(false);
                }
                hash.update(&buffer[..read]);
                target.write_all(&buffer[..read]).await?;
            }
        };
        tokio::time::timeout(timeout, verify).await.map_err(|_| {
            S3Error::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "object verification timed out",
            ))
        })?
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
    use axum::body::Bytes;
    use axum::extract::DefaultBodyLimit;
    use axum::http::{Method, StatusCode, Uri};
    use axum::routing::any;
    use axum::Router;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn content_md5_is_the_base64_of_the_digest_bytes() {
        for (hex, base64) in [
            (
                "5d41402abc4b2a76b9719d911017c592",
                "XUFAKrxLKna5cZ2REBfFkg==",
            ),
            (
                "5B2486FBD34FDA6F16ED003DF00D1867",
                "WySG+9NP2m8W7QA98A0YZw==",
            ),
            (
                "ffffffffffffffffffffffffffffffff",
                "/////////////////////w==",
            ),
        ] {
            assert_eq!(Md5Digest::from_hex(hex).unwrap().base64(), base64, "{hex}");
        }
        for hex in [
            "",
            "5d41402abc4b2a76b9719d911017c59",
            "+d41402abc4b2a76b9719d911017c592",
        ] {
            assert!(Md5Digest::from_hex(hex).is_none(), "{hex:?}");
        }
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

    #[test]
    fn object_keys_are_the_lowercase_hex_digest() {
        assert_eq!(
            Md5Digest::from_hex("5B2486FBD34FDA6F16ED003DF00D1867")
                .unwrap()
                .key(),
            "5b2486fbd34fda6f16ed003df00d1867"
        );
    }

    #[tokio::test]
    async fn head_urls_use_the_client_authority_and_respect_the_expiry_limit() {
        let mut config = Config {
            endpoint: "https://storage.example.test:443".into(),
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: false,
            presign_ttl: 604_800,
        };
        let storage = Storage::new(&config).unwrap();
        let url = storage.presign_head("doc", "text/plain").await.unwrap();
        assert!(url.starts_with("https://zotero.storage.example.test/doc?"));
        assert!(url.contains("X-Amz-Expires=604800&"));

        config.presign_ttl += 1;
        let storage = Storage::new(&config).unwrap();
        assert!(matches!(
            storage.presign_head("doc", "text/plain").await,
            Err(S3Error::MaxExpiry(604_801))
        ));
    }

    #[tokio::test]
    async fn verification_distinguishes_missing_bytes_from_provider_failures() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = Arc::clone(&requests);
        let provider = Router::new().fallback(any(move |method: Method, uri: Uri| {
            observed.lock().unwrap().push((method.clone(), uri.clone()));
            async move {
                assert_eq!(method, Method::GET);
                match uri.path() {
                    "/zotero/valid" => (StatusCode::OK, "hello"),
                    "/zotero/wrong" => (StatusCode::OK, "world"),
                    "/zotero/oversized" => (StatusCode::OK, "hello!"),
                    "/zotero/missing" => (
                        StatusCode::NOT_FOUND,
                        "<?xml version=\"1.0\"?><Error><Code>NoSuchKey</Code>\
                         <Message>Missing key</Message></Error>",
                    ),
                    "/zotero/bucket" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchBucket</Code></Error>",
                    ),
                    "/zotero/proxy" => (StatusCode::NOT_FOUND, "not found"),
                    "/zotero/truncated" => (StatusCode::NOT_FOUND, "<Error><Code>NoSuchKey</Code>"),
                    "/zotero/malformed" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><Message></Error>",
                    ),
                    "/zotero/declaration" => (
                        StatusCode::NOT_FOUND,
                        "<?xml nonsense?><Error><Code>NoSuchKey</Code></Error>",
                    ),
                    "/zotero/leading-declaration" => (
                        StatusCode::NOT_FOUND,
                        " \n<?xml version=\"1.0\"?><Error><Code>NoSuchKey</Code></Error>",
                    ),
                    "/zotero/bad-element-start" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><1bad/></Error>",
                    ),
                    "/zotero/bad-element-tail" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><bad!/></Error>",
                    ),
                    "/zotero/bad-attribute-start" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><Message 1bad=\"x\"/></Error>",
                    ),
                    "/zotero/bad-attribute-tail" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><Message bad!=\"x\"/></Error>",
                    ),
                    "/zotero/valid-whitespace" => (
                        StatusCode::NOT_FOUND,
                        " \n<Error><Code>NoSuchKey</Code></Error>\n ",
                    ),
                    "/zotero/valid-unicode-name" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code>\
                         <\u{00c9}l\u{00e9}ment attribut\u{00e9}=\"x\"/></Error>",
                    ),
                    "/zotero/bom-declaration" => (
                        StatusCode::NOT_FOUND,
                        "\u{feff}<?xml version=\"1.0\"?><Error><Code>NoSuchKey</Code></Error>",
                    ),
                    "/zotero/bad-prolog-whitespace" => (
                        StatusCode::NOT_FOUND,
                        "\u{00a0}<Error><Code>NoSuchKey</Code></Error>",
                    ),
                    "/zotero/bad-text-delimiter" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><Message>]]></Message></Error>",
                    ),
                    "/zotero/duplicate" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code><Code>NoSuchBucket</Code></Error>",
                    ),
                    "/zotero/nested" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Message><Code>NoSuchKey</Code></Message></Error>",
                    ),
                    "/zotero/extra-root" => (
                        StatusCode::NOT_FOUND,
                        "<Error><Code>NoSuchKey</Code></Error><Error></Error>",
                    ),
                    "/zotero/forbidden" => (StatusCode::FORBIDDEN, "denied"),
                    "/zotero/unavailable" => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                    _ => panic!("unexpected request {uri}"),
                }
            }
        }));
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move { axum::serve(listener, provider).await });
        let storage = Storage::new(&Config {
            endpoint,
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
            presign_ttl: 120,
        })
        .unwrap();
        let mut violations = Vec::new();
        for (key, expected) in [
            ("valid", Some(true)),
            ("wrong", Some(false)),
            ("oversized", Some(false)),
            ("missing", Some(false)),
            ("bucket", None),
            ("proxy", None),
            ("truncated", None),
            ("malformed", None),
            ("declaration", None),
            ("leading-declaration", None),
            ("bad-element-start", None),
            ("bad-element-tail", None),
            ("bad-attribute-start", None),
            ("bad-attribute-tail", None),
            ("valid-whitespace", Some(false)),
            ("valid-unicode-name", Some(false)),
            ("bom-declaration", Some(false)),
            ("bad-prolog-whitespace", None),
            ("bad-text-delimiter", None),
            ("duplicate", None),
            ("nested", None),
            ("extra-root", None),
            ("forbidden", None),
            ("unavailable", None),
        ] {
            let result = storage
                .verify_object(
                    key,
                    5,
                    "5D41402ABC4B2A76B9719D911017C592",
                    Duration::from_secs(5),
                )
                .await;
            match expected {
                Some(valid) => {
                    if !matches!(result, Ok(actual) if actual == valid) {
                        violations.push(format!("{key}: {result:?}"));
                    }
                }
                None => {
                    if result.is_ok() {
                        violations.push(format!("{key}: {result:?}"));
                    }
                }
            }
        }
        {
            let observed = requests.lock().unwrap();
            assert_eq!(observed.len(), 24);
            assert!(observed
                .iter()
                .all(|(method, uri)| *method == Method::GET && uri.query().is_none()));
        }
        servers.abort_all();
        while let Some(result) = servers.join_next().await {
            assert!(result.unwrap_err().is_cancelled());
        }
        assert!(violations.is_empty(), "{violations:?}");
    }

    #[tokio::test]
    async fn an_upload_is_held_only_when_its_head_names_the_authorized_bytes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let methods = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = Arc::clone(&methods);
        let provider = Router::new().fallback(any(move |method: Method, uri: Uri| {
            observed.lock().unwrap().push(method);
            async move {
                let (status, length, tag) = match uri.path() {
                    "/zotero/valid" => (200, "5", "\"5d41402abc4b2a76b9719d911017c592\""),
                    "/zotero/upper" => (200, "5", "\"5D41402ABC4B2A76B9719D911017C592\""),
                    "/zotero/unquoted" => (200, "5", "5d41402abc4b2a76b9719d911017c592"),
                    "/zotero/longer" => (200, "6", "\"5d41402abc4b2a76b9719d911017c592\""),
                    "/zotero/other" => (200, "5", "\"7d793037a0760186574b0282f2f435e7\""),
                    "/zotero/multipart" => (200, "5", "\"5d41402abc4b2a76b9719d911017c592-1\""),
                    "/zotero/missing" => (404, "0", ""),
                    "/zotero/forbidden" => (403, "0", ""),
                    "/zotero/unavailable" => (503, "0", ""),
                    _ => panic!("unexpected request {uri}"),
                };
                axum::response::Response::builder()
                    .status(status)
                    .header("content-length", length)
                    .header("etag", tag)
                    .body(axum::body::Body::empty())
                    .unwrap()
            }
        }));
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move { axum::serve(listener, provider).await });
        let storage = Storage::new(&Config {
            endpoint,
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
            presign_ttl: 120,
        })
        .unwrap();
        let mut violations = Vec::new();
        for (key, expected) in [
            ("valid", Some(true)),
            ("upper", Some(true)),
            ("unquoted", Some(false)),
            ("longer", Some(false)),
            ("other", Some(false)),
            ("multipart", Some(false)),
            ("missing", Some(false)),
            ("forbidden", None),
            ("unavailable", None),
        ] {
            let result = storage
                .holds_upload(key, 5, "5d41402abc4b2a76b9719d911017c592")
                .await;
            let matches = match expected {
                Some(held) => matches!(result, Ok(actual) if actual == held),
                None => result.is_err(),
            };
            if !matches {
                violations.push(format!("{key}: {result:?}"));
            }
        }
        assert_eq!(*methods.lock().unwrap(), vec![Method::HEAD; 9]);
        servers.abort_all();
        while let Some(result) = servers.join_next().await {
            assert!(result.unwrap_err().is_cancelled());
        }
        assert!(violations.is_empty(), "{violations:?}");
    }

    #[tokio::test]
    async fn verification_bounds_reads_and_rejects_truncated_or_stalled_bodies() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        for (length, body, hold, mismatch) in [
            (1_048_576, "hello!", true, true),
            (5, "he", false, false),
            (5, "he", true, false),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let (sent, received) = tokio::sync::oneshot::channel();
            let (release, held) = tokio::sync::oneshot::channel();
            let mut servers = tokio::task::JoinSet::new();
            servers.spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let read = socket.read(&mut buffer).await.unwrap();
                    assert_ne!(read, 0);
                    request.extend_from_slice(&buffer[..read]);
                    assert!(request.len() <= 8192);
                }
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\
                             Connection: close\r\n\r\n{body}"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                sent.send(()).unwrap();
                if hold {
                    held.await.unwrap();
                }
            });
            let storage = Storage::new(&Config {
                endpoint,
                region: "us-east-1".into(),
                bucket: "zotero".into(),
                access_key: "test".into(),
                secret_key: "test".into(),
                path_style: true,
                presign_ttl: 120,
            })
            .unwrap();
            let verification = storage.verify_object(
                "wire",
                5,
                "5d41402abc4b2a76b9719d911017c592",
                Duration::from_secs(1),
            );
            let (result, ()) = tokio::join!(verification, async {
                tokio::time::timeout(Duration::from_secs(5), received)
                    .await
                    .unwrap()
                    .unwrap();
            });
            if mismatch {
                assert!(!result.unwrap());
            } else {
                assert!(result.is_err(), "{result:?}");
            }
            if hold {
                release.send(()).unwrap();
            }
            while let Some(result) = servers.join_next().await {
                result.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn stream_backpressure_bounds_source_and_dropped_future_needs_cleanup() {
        use futures_util::stream;
        use std::sync::atomic::AtomicUsize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let barrier = Arc::new(tokio::sync::Semaphore::new(0));
        let held = Arc::clone(&barrier);
        let (events, mut observed) = tokio::sync::mpsc::unbounded_channel();
        let source = Arc::new(AtomicUsize::new(0));
        let advanced = Arc::clone(&source);
        let provider = Router::new().fallback(any(move |method: Method, uri: Uri, _body: Bytes| {
            let barrier = Arc::clone(&held);
            let events = events.clone();
            async move {
                if method == Method::PUT {
                    events.send("part").unwrap();
                    let _permit = barrier.acquire().await.unwrap();
                    return (StatusCode::OK, [("etag", "\"part\"")], "");
                }
                if method == Method::POST && uri.query() == Some("uploads") {
                    return (StatusCode::OK, [("etag", "\"part\"")],
                        "<InitiateMultipartUploadResult><Bucket>zotero</Bucket>\
                         <Key>candidate</Key><UploadId>owned</UploadId>\
                         </InitiateMultipartUploadResult>");
                }
                if method == Method::GET {
                    return (StatusCode::OK, [("etag", "\"part\"")],
                        "<ListMultipartUploadsResult><Bucket>zotero</Bucket>\
                         <IsTruncated>false</IsTruncated>\
                         <Upload><Key>candidate</Key><UploadId>owned</UploadId>\
                         <Initiated>2026-10-27T00:00:00Z</Initiated><StorageClass>STANDARD</StorageClass></Upload>\
                         </ListMultipartUploadsResult>");
                }
                let abort = uri.query().is_some_and(|query| query.starts_with("uploadId="));
                events.send(if abort { "abort" } else { "delete" }).unwrap();
                (StatusCode::NO_CONTENT, [("etag", "\"part\"")], "")
            }
        })).layer(DefaultBodyLimit::disable());
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move { axum::serve(listener, provider).await });
        let storage = Arc::new(
            Storage::new(&Config {
                endpoint,
                region: "us-east-1".into(),
                bucket: "zotero".into(),
                access_key: "test".into(),
                secret_key: "test".into(),
                path_style: true,
                presign_ttl: 120,
            })
            .unwrap(),
        );
        let bytes = Bytes::from(vec![b'x'; 64 * 1024]);
        let mut reader = tokio_util::io::StreamReader::new(stream::poll_fn(move |_| {
            if advanced.load(Ordering::SeqCst) == 32 * 1024 * 1024 {
                return std::task::Poll::Ready(None);
            }
            advanced.fetch_add(bytes.len(), Ordering::SeqCst);
            std::task::Poll::Ready(Some(Ok::<_, std::io::Error>(bytes.clone())))
        }));
        let uploader = Arc::clone(&storage);
        let task = tokio::spawn(async move {
            uploader
                .put("candidate", &mut reader, "application/octet-stream", 2)
                .await
        });

        for _ in 0..2 {
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(10), observed.recv())
                    .await
                    .unwrap(),
                Some("part")
            );
        }
        assert_eq!(source.load(Ordering::SeqCst), 16 * 1024 * 1024);
        assert!(observed.try_recv().is_err());
        println!("STREAM_BOUND source_bytes={} inflight_parts=2 configured_parts=2 source_total=33554432", source.load(Ordering::SeqCst));

        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(observed.try_recv().is_err());
        let url = storage.sign_delete("candidate").await.unwrap();
        assert_eq!(
            storage
                .send_delete("candidate", &url, Duration::from_secs(10))
                .await,
            DeleteAnswer::Deleted
        );
        assert_eq!(observed.try_recv().unwrap(), "abort");
        assert_eq!(observed.try_recv().unwrap(), "delete");
        println!("SDK_DROP no_implicit_abort=true explicit_exact_abort=true");
        barrier.add_permits(2);
        servers.abort_all();
        while let Some(result) = servers.join_next().await {
            assert!(result.unwrap_err().is_cancelled());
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
        let storage = Storage::new(&Config {
            endpoint,
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
            presign_ttl: 120,
        })
        .unwrap();

        let url = storage.sign_delete("candidate").await.unwrap();
        assert!(url.contains("X-Amz-Expires=10&"), "{url}");
        let answer = storage
            .send_delete("candidate", &url, Duration::from_secs(10))
            .await;

        assert_eq!(answer, DeleteAnswer::Deleted);
        let events = events.lock().unwrap().clone();
        assert_eq!(events.len(), 3, "{events:?}");
        assert!(events[0].starts_with("GET /zotero/"), "{events:?}");
        assert!(events[0].contains("prefix=candidate"), "{events:?}");
        assert_eq!(events[1], "DELETE /zotero/candidate?uploadId=owned");
        assert!(
            events[2].starts_with("DELETE /zotero/candidate?X-Amz-Algorithm="),
            "{events:?}"
        );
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
            let storage = Storage::new(&Config {
                endpoint,
                region: "us-east-1".into(),
                bucket: "zotero".into(),
                access_key: "test".into(),
                secret_key: "test".into(),
                path_style: true,
                presign_ttl: 120,
            })
            .unwrap();

            let url = storage.sign_delete("candidate").await.unwrap();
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
    async fn put_rejects_malformed_successful_multipart_completion() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let completed = Arc::new(AtomicBool::new(false));
        let aborted = Arc::new(AtomicBool::new(false));
        let completion_receipt = Arc::clone(&completed);
        let abort_receipt = Arc::clone(&aborted);
        let provider = Router::new()
            .fallback(any(move |method: Method, uri: Uri, _body: Bytes| {
                let completed = Arc::clone(&completed);
                let aborted = Arc::clone(&aborted);
                async move {
                    match (method, uri.query()) {
                        (Method::POST, Some("uploads")) => (
                            StatusCode::OK,
                            [("etag", "\"part\"")],
                            "<InitiateMultipartUploadResult><Bucket>zotero</Bucket>\
                             <Key>large</Key><UploadId>upload</UploadId>\
                             </InitiateMultipartUploadResult>",
                        ),
                        (Method::DELETE, _) => {
                            aborted.store(true, Ordering::SeqCst);
                            (StatusCode::NO_CONTENT, [("etag", "\"part\"")], "")
                        }
                        (Method::POST, _) => {
                            completed.store(true, Ordering::SeqCst);
                            (
                                StatusCode::OK,
                                [("etag", "\"part\"")],
                                "<Error><Code>InternalError</Code>",
                            )
                        }
                        _ => (
                            StatusCode::OK,
                            [("etag", "\"part\"")],
                            "<Error><Code>InternalError</Code>",
                        ),
                    }
                }
            }))
            .layer(DefaultBodyLimit::disable());
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move { axum::serve(listener, provider).await });
        let storage = Storage::new(&Config {
            endpoint,
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
            presign_ttl: 120,
        })
        .unwrap();

        let result = tokio::time::timeout(
            Duration::from_secs(30),
            storage.put(
                "large",
                &mut std::io::Cursor::new(vec![b'x'; 8 * 1024 * 1024 + 1]),
                "text/plain",
                2,
            ),
        )
        .await
        .unwrap();

        servers.abort_all();
        while let Some(result) = servers.join_next().await {
            assert!(result.unwrap_err().is_cancelled());
        }
        assert!(
            result.is_err(),
            "malformed provider completion was accepted"
        );
        assert!(
            completion_receipt.load(Ordering::SeqCst),
            "provider did not observe multipart completion"
        );
        assert!(
            abort_receipt.load(Ordering::SeqCst),
            "SDK error returned without abort"
        );
        println!("SDK_ERROR automatic_abort_before_return=true");
    }
}
