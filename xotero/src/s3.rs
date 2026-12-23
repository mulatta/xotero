use std::time::Duration;

use s3::creds::Credentials;
use s3::{Bucket, Region};

pub use s3::error::S3Error;

use crate::domain::Digest;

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
const BUCKET_MARK: &str = "xotero-mark";
const BUCKET_MARK_WAIT: Duration = Duration::from_secs(5);
const READ_STALL: Duration = Duration::from_secs(60);
pub const PAGE: usize = 256;

#[derive(serde::Deserialize, serde::Serialize)]
pub struct BucketMark {
    pub database: String,
    pub number: i64,
    pub served_ms: Option<i64>,
}

pub struct Listed {
    pub keys: Vec<Digest>,
    pub foreign: Vec<String>,
    pub next: Option<String>,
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

pub struct Storage {
    bucket: Box<Bucket>,
    heads: Box<Bucket>,
    signed: reqwest::Client,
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
        let mut heads = bucket.clone();
        heads.add_header("x-amz-checksum-mode", "ENABLED");
        Ok(Storage {
            bucket,
            heads,
            signed: reqwest::Client::builder()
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

    pub async fn sign_upload(
        &self,
        digest: &Digest,
        size: u32,
        expires: time::OffsetDateTime,
    ) -> Result<Form, S3Error> {
        use s3::creds::Rfc3339OffsetDateTime;
        use s3::post_policy::{PostPolicyField as Field, PostPolicyValue as Value};

        let policy = s3::PostPolicy::new(Rfc3339OffsetDateTime(expires))
            .condition(Field::Key, Value::Exact(digest.key().into()))?
            .condition(
                Field::Custom(CHECKSUM.into()),
                Value::Exact(digest.base64().into()),
            )?
            .condition(Field::ContentLengthRange, Value::Range(size, size))?
            .condition(Field::SuccessActionStatus, Value::Exact("201".into()))?;
        let post = self.bucket.presign_post(policy).await?;
        let mut fields: Vec<_> = post.fields.into_iter().collect();
        fields.sort();
        Ok(Form {
            url: post.url,
            fields,
        })
    }

    pub async fn holds(&self, digest: &Digest, size: u64) -> Result<bool, S3Error> {
        Ok(self.head(digest, size).await? == Head::Same)
    }

    pub async fn holds_after_a_restore(&self, digest: &Digest, size: u64) -> Result<bool, S3Error> {
        match self.head(digest, size).await? {
            Head::Same => Ok(true),
            Head::Different => Ok(false),
            Head::Unstated => self.reads_as(digest).await,
        }
    }

    async fn head(&self, digest: &Digest, size: u64) -> Result<Head, S3Error> {
        use s3::command::Command;
        use s3::request::{tokio_backend::ReqwestRequest, Request};

        let request = ReqwestRequest::new(&self.heads, digest.key(), Command::HeadObject).await?;
        let (headers, status) = request.response_header().await?;
        let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
        match status {
            200 if header("content-length") != Some(size.to_string().as_str()) => {
                Ok(Head::Different)
            }
            200 => Ok(match header(CHECKSUM) {
                Some(checksum) if checksum == digest.base64() => Head::Same,
                _ => Head::Unstated,
            }),
            404 => Ok(Head::Different),
            status => Err(S3Error::HttpFailWithBody(
                status,
                "head of an object failed".into(),
            )),
        }
    }

    async fn reads_as(&self, digest: &Digest) -> Result<bool, S3Error> {
        use sha2::Digest as _;

        let url = self
            .bucket
            .presign_get(digest.key(), DOWNLOAD_URL_SECONDS, None)
            .await?;
        let mut response = within(READ_STALL, self.signed.get(url).send()).await?;
        let status = response.status().as_u16();
        if status != 200 {
            return Err(S3Error::HttpFailWithBody(
                status,
                "read of an object failed".into(),
            ));
        }
        let mut hash = sha2::Sha256::new();
        while let Some(chunk) = within(READ_STALL, response.chunk()).await? {
            hash.update(&chunk);
        }
        let read: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        Ok(read == digest.key())
    }

    pub async fn list(&self, token: Option<String>) -> Result<Listed, S3Error> {
        let (page, status) = self
            .bucket
            .list_page(String::new(), None, token.clone(), None, Some(PAGE))
            .await?;
        if status != 200 {
            return Err(S3Error::HttpFailWithBody(status, "listing failed".into()));
        }
        let next = page.next_continuation_token.filter(|_| page.is_truncated);
        if page.is_truncated && (next.is_none() || next == token) {
            return Err(S3Error::HttpFailWithBody(
                status,
                "truncated listing has no new token".into(),
            ));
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

    pub async fn read_mark(&self) -> Result<Option<BucketMark>, S3Error> {
        let answer = within(BUCKET_MARK_WAIT, self.bucket.get_object(BUCKET_MARK)).await?;
        match (answer.status_code(), error_code(answer.as_slice())) {
            (200, _) => Ok(serde_json::from_slice(answer.as_slice()).ok()),
            (404, Some(code)) if code == "NoSuchKey" => Ok(None),
            (status, _) => Err(S3Error::HttpFailWithBody(
                status,
                "read of the mark failed".into(),
            )),
        }
    }

    pub async fn write_mark(&self, mark: BucketMark) -> Result<(), S3Error> {
        let body = serde_json::to_vec(&mark).expect("a mark is JSON");
        let answer = within(BUCKET_MARK_WAIT, async {
            self.bucket.put_object(BUCKET_MARK, &body).await
        })
        .await?;
        match answer.status_code() {
            200..=299 => Ok(()),
            status => Err(S3Error::HttpFailWithBody(
                status,
                "write of the mark failed".into(),
            )),
        }
    }

    pub async fn sign_download(&self, key: &str, content_type: &str) -> Result<String, S3Error> {
        let query = [
            ("response-content-disposition", "attachment"),
            ("response-content-type", content_type),
            ("response-cache-control", "no-store"),
        ]
        .map(|(name, value)| (name.to_owned(), value.to_owned()));
        self.bucket
            .presign_get(key, DOWNLOAD_URL_SECONDS, Some(query.into()))
            .await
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
}

async fn within<T, E: Into<S3Error>>(
    limit: Duration,
    work: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, S3Error> {
    match tokio::time::timeout(limit, work).await {
        Ok(done) => done.map_err(Into::into),
        Err(_) => Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into()),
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

    use axum::http::{Method, StatusCode, Uri};
    use axum::routing::any;
    use axum::Router;

    use std::sync::Arc;
    use std::time::Duration;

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
        let storage = Storage::new(&Config {
            endpoint,
            region: "us-east-1".into(),
            bucket: "zotero".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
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
}
