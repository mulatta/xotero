use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use reqwest::{StatusCode, Url};
use tokio::time::sleep;

use crate::support::s3::{Bucket, Form};
use crate::support::services::{bucket_name, Services};

const BODY: &[u8] = b"attachment body A";
const BODY_MD5: &str = "WySG+9NP2m8W7QA98A0YZw==";
const OTHER: &[u8; BODY.len()] = b"attachment body B";
const OTHER_MD5: &str = "SR7SVXD2Fw11ZcBfQhoVRw==";
const BODY_SHA256: &str = "iPATGQF/+YLDmpcSwN1nzZ94zNC8dLSVfZVSFHQjzKs=";
const OTHER_SHA256: &str = "CbyHhPx0jC67jAa+bO3wbj0KrhgZrQEDJnwDEaMlsaY=";
const EMPTY_SHA256: &str = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const SHA256_FIELD: &str = "x-amz-checksum-sha256";
const WRITER: &str = "x-amz-meta-xotero-upload";
const KEY: &str = "object";
const BOUNDARY: &str = "bucket-contract";

struct Upload {
    bucket: Bucket,
    post: Form,
    expires: SystemTime,
}

impl Upload {
    async fn new(case: &str, ttl: u64) -> Self {
        Self::with_digest(case, ttl, SHA256_FIELD, BODY_SHA256).await
    }

    async fn sha256(case: &str) -> Self {
        Self::new(case, 300).await
    }

    async fn md5(case: &str) -> Self {
        Self::with_digest(case, 300, "Content-MD5", BODY_MD5).await
    }

    async fn empty(case: &str) -> Self {
        Self::sized(case, 300, SHA256_FIELD, EMPTY_SHA256, 0).await
    }

    async fn with_digest(case: &str, ttl: u64, field: &str, digest: &str) -> Self {
        Self::sized(case, ttl, field, digest, BODY.len()).await
    }

    async fn sized(case: &str, ttl: u64, field: &str, digest: &str, size: usize) -> Self {
        let bucket = conditional(case).await;
        Self::signed(bucket, ttl, &[(field, digest)], size)
    }

    async fn written_by(case: &str, writer: &str) -> Self {
        let bucket = conditional(case).await;
        Self::by(bucket, writer, 300)
    }

    async fn next(&self, writer: &str, ttl: u64) -> Self {
        let endpoint = Services::shared().await.s3_endpoint();
        Self::by(Bucket::new(endpoint, self.bucket.name()), writer, ttl)
    }

    fn by(bucket: Bucket, writer: &str, ttl: u64) -> Self {
        let fields = [(SHA256_FIELD, BODY_SHA256), (WRITER, writer)];
        Self::signed(bucket, ttl, &fields, BODY.len())
    }

    fn signed(bucket: Bucket, ttl: u64, named: &[(&str, &str)], size: usize) -> Self {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let expires = UNIX_EPOCH + Duration::from_secs(now.as_secs() + ttl);
        let mut fields = vec![("key", KEY), ("success_action_status", "201")];
        fields.extend_from_slice(named);
        let post = bucket.sign_form(&fields, size, expires);
        Self {
            bucket,
            post,
            expires,
        }
    }

    fn form(&self, body: &[u8]) -> Vec<u8> {
        let mut form = Vec::new();
        for (name, value) in &self.post.fields {
            write!(form, "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").unwrap();
        }
        write!(form, "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"attachment\"\r\nContent-Type: application/octet-stream\r\n\r\n").unwrap();
        form.extend_from_slice(body);
        write!(form, "\r\n--{BOUNDARY}--\r\n").unwrap();
        form
    }

    async fn send(&self, body: &[u8]) -> StatusCode {
        self.send_for_answer(body).await.0
    }

    async fn send_for_answer(&self, body: &[u8]) -> (StatusCode, String) {
        let response = reqwest::Client::new()
            .post(&self.post.url)
            .header(
                "Content-Type",
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(self.form(body))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .unwrap();
        (response.status(), response.text().await.unwrap())
    }

    fn send_half(&self) -> (TcpStream, Vec<u8>) {
        let url = Url::parse(&self.post.url).unwrap();
        let host = url.authority();
        let mut socket = TcpStream::connect(host).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(15)))
            .unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(15)))
            .unwrap();
        let mut form = self.form(BODY);
        write!(socket, "POST {} HTTP/1.1\r\nHost: {host}\r\nContent-Type: multipart/form-data; boundary={BOUNDARY}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", url.path(), form.len()).unwrap();
        let rest = form.split_off(
            form.len() - format!("\r\n--{BOUNDARY}--\r\n").len() - BODY.len().div_ceil(2),
        );
        socket.write_all(&form).unwrap();
        (socket, rest)
    }

    async fn wait_for_expiry(&self) {
        let remaining = self
            .expires
            .duration_since(SystemTime::now())
            .expect("policy still valid before the wait");
        sleep(remaining).await;
        assert!(SystemTime::now() >= self.expires);
    }

    async fn head(&self, name: &str) -> String {
        let head = self.bucket.head(KEY).await;
        head[name].to_str().unwrap().to_owned()
    }

    async fn assert_stored(&self) {
        assert_eq!(
            self.bucket.md5(KEY).await,
            Some(format!("{:x}", Md5::digest(BODY)))
        );
    }
}

#[tokio::test]
async fn matching_body_is_stored_with_its_size_and_md5_etag() {
    let upload = Upload::md5("match").await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;

    assert_eq!(upload.head("content-length").await, BODY.len().to_string());
    assert_eq!(
        upload.head("etag").await.trim_matches('"'),
        format!("{:x}", Md5::digest(BODY))
    );
}

#[tokio::test]
async fn wrong_body_md5_is_rejected_without_storing() {
    let upload = Upload::md5("wrong-body").await;
    let status = upload.send(OTHER).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn md5_field_different_from_policy_is_rejected_without_storing() {
    let mut upload = Upload::md5("wrong-field").await;
    upload
        .post
        .fields
        .insert("Content-MD5".into(), OTHER_MD5.into());
    let status = upload.send(OTHER).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn missing_md5_field_is_rejected_without_storing() {
    let mut upload = Upload::md5("missing-field").await;
    upload.post.fields.remove("Content-MD5").unwrap();
    let status = upload.send(BODY).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn same_policy_stores_matching_body_after_refusal() {
    let upload = Upload::new("retry", 300).await;
    let status = upload.send(OTHER).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);

    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;
}

#[tokio::test]
async fn post_started_after_expiry_is_rejected_without_storing() {
    let upload = Upload::new("late", 3).await;
    upload.wait_for_expiry().await;
    let status = upload.send(BODY).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn post_started_before_expiry_can_finish_after_expiry() {
    let upload = Upload::new("slow", 3).await;
    let (mut socket, rest) = upload.send_half();
    upload.wait_for_expiry().await;
    socket.write_all(&rest).unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let status = response.split_ascii_whitespace().nth(1).unwrap();
    assert_eq!(status, "201");
    upload.assert_stored().await;
}

#[tokio::test]
async fn connection_closed_mid_body_leaves_no_object() {
    let upload = Upload::new("interrupted", 300).await;
    let (mut socket, _) = upload.send_half();
    socket.shutdown(Shutdown::Write).unwrap();
    std::io::copy(&mut socket, &mut std::io::sink()).unwrap();
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn same_policy_stores_matching_body_again() {
    let upload = Upload::new("repeat", 300).await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;
    let first = upload.head("last-modified").await;

    sleep(Duration::from_secs(1)).await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;
    assert_ne!(upload.head("last-modified").await, first);
}

#[tokio::test]
async fn matching_body_is_stored_with_its_sha256() {
    let upload = Upload::sha256("sha256-match").await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;
    assert_eq!(
        upload.bucket.sha256(KEY).await.as_deref(),
        Some(BODY_SHA256)
    );
}

#[tokio::test]
async fn wrong_body_sha256_is_rejected_without_storing() {
    let upload = Upload::sha256("sha256-wrong-body").await;
    let status = upload.send(OTHER).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn sha256_field_different_from_policy_is_rejected_without_storing() {
    let mut upload = Upload::sha256("sha256-wrong-field").await;
    upload
        .post
        .fields
        .insert(SHA256_FIELD.into(), OTHER_SHA256.into());
    let status = upload.send(OTHER).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn missing_sha256_field_is_rejected_without_storing() {
    let mut upload = Upload::sha256("sha256-missing-field").await;
    upload.post.fields.remove(SHA256_FIELD).unwrap();
    let status = upload.send(BODY).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn wrong_body_sha256_is_answered_as_a_content_md5_mismatch() {
    let upload = Upload::sha256("sha256-wrong-body-answer").await;
    let (status, answer) = upload.send_for_answer(OTHER).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(answer.contains("<Code>BadDigest</Code>"), "{answer}");
    assert!(answer.contains("Content-Md5"), "{answer}");
}

#[tokio::test]
async fn sha256_field_different_from_policy_is_answered_as_an_unknown_access_key() {
    let mut upload = Upload::sha256("sha256-wrong-field-answer").await;
    upload
        .post
        .fields
        .insert(SHA256_FIELD.into(), OTHER_SHA256.into());
    let (status, answer) = upload.send_for_answer(OTHER).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    assert!(
        answer.contains("<Code>InvalidAccessKeyId</Code>"),
        "{answer}"
    );
}

#[tokio::test]
async fn missing_sha256_field_is_answered_as_an_unknown_access_key() {
    let mut upload = Upload::sha256("sha256-missing-field-answer").await;
    upload.post.fields.remove(SHA256_FIELD).unwrap();
    let (status, answer) = upload.send_for_answer(BODY).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    assert!(
        answer.contains("<Code>InvalidAccessKeyId</Code>"),
        "{answer}"
    );
}

#[tokio::test]
async fn an_empty_body_is_answered_as_unexpected_content_without_storing() {
    let upload = Upload::empty("sha256-empty").await;
    let (status, answer) = upload.send_for_answer(b"").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(
        answer.contains("<Code>UnexpectedContent</Code>"),
        "{answer}"
    );
    assert!(!upload.bucket.contains(KEY).await);
}

const FIRST: &str = "00000000-0000-4000-8000-000000000001";
const SECOND: &str = "00000000-0000-4000-8000-000000000002";
const THIRD: &str = "00000000-0000-4000-8000-000000000003";

#[tokio::test]
async fn writer_field_different_from_policy_is_rejected_without_storing() {
    let mut upload = Upload::written_by("writer-wrong-field", FIRST).await;
    upload.post.fields.insert(WRITER.into(), SECOND.into());
    let status = upload.send(BODY).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn missing_writer_field_is_rejected_without_storing() {
    let mut upload = Upload::written_by("writer-missing-field", FIRST).await;
    upload.post.fields.remove(WRITER).unwrap();
    let status = upload.send(BODY).await;
    assert!(status.is_client_error(), "{status}");
    assert!(!upload.bucket.contains(KEY).await);
}

#[tokio::test]
async fn head_names_the_writer_with_the_size_and_sha256_of_its_post() {
    let upload = Upload::written_by("writer-head", FIRST).await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    let head = upload.bucket.head(KEY).await;
    let header = |name: &str| head[name].to_str().unwrap().to_owned();
    assert_eq!(header("content-length"), BODY.len().to_string());
    assert_eq!(header(SHA256_FIELD), BODY_SHA256);
    assert_eq!(header(WRITER), FIRST);
}

#[tokio::test]
async fn a_second_writer_over_a_held_key_is_stored_and_named() {
    let first = Upload::written_by("writer-second", FIRST).await;
    assert_eq!(first.send(BODY).await, StatusCode::CREATED);
    let second = first.next(SECOND, 300).await;
    assert_eq!(second.send(BODY).await, StatusCode::CREATED);
    second.assert_stored().await;
    assert_eq!(second.head(WRITER).await, SECOND);
}

#[tokio::test]
async fn a_refused_writer_over_a_held_key_leaves_the_earlier_post() {
    let first = Upload::written_by("writer-refused", FIRST).await;
    assert_eq!(first.send(BODY).await, StatusCode::CREATED);
    let late = first.next(SECOND, 3).await;
    let other = first.next(SECOND, 300).await;
    let mut changed = first.next(SECOND, 300).await;
    changed.post.fields.insert(WRITER.into(), THIRD.into());
    late.wait_for_expiry().await;
    for (refusal, upload, body) in [
        ("other bytes", &other, &OTHER[..]),
        ("a changed writer", &changed, BODY),
        ("an expired policy", &late, BODY),
    ] {
        let status = upload.send(body).await;
        assert!(status.is_client_error(), "{refusal}: {status}");
        first.assert_stored().await;
        assert_eq!(first.head(WRITER).await, FIRST, "{refusal}");
    }
}

const RACES: usize = 25;

async fn conditional(case: &str) -> Bucket {
    let endpoint = Services::shared().await.s3_endpoint();
    let bucket = Bucket::new(endpoint, &bucket_name(&format!("bucket-contract-{case}")));
    bucket.create().await;
    bucket
}

async fn etag(bucket: &Bucket, key: &str) -> String {
    let head = bucket.head(key).await;
    head["etag"].to_str().expect("an ASCII ETag").to_owned()
}

#[tokio::test]
async fn a_put_over_an_object_that_was_replaced_is_refused_without_storing() {
    let bucket = conditional("put-over-replaced").await;
    bucket.put(KEY, BODY).await;
    let read = etag(&bucket, KEY).await;
    bucket.put(KEY, OTHER).await;
    for condition in [("if-match", read.as_str()), ("if-none-match", "*")] {
        let status = bucket.put_if(KEY, condition, b"written late").await;
        assert_eq!(status, StatusCode::PRECONDITION_FAILED, "{condition:?}");
        assert_eq!(bucket.get(KEY).await.as_deref(), Some(&OTHER[..]));
    }
    let read = etag(&bucket, KEY).await;
    let status = bucket.put_if(KEY, ("if-match", &read), BODY).await;
    assert!(status.is_success(), "{status}");
    assert_eq!(bucket.get(KEY).await.as_deref(), Some(BODY));
}

async fn race(bucket: &Bucket, key: &str, condition: (&str, &str)) {
    let bodies = ["the first", "the second"].map(|writer| format!("{writer} with {condition:?}"));
    let (first, second) = tokio::join!(
        bucket.put_if(key, condition, bodies[0].as_bytes()),
        bucket.put_if(key, condition, bodies[1].as_bytes()),
    );
    // S3 may answer 409 instead of 412 to the write that loses a race.
    let refused = [StatusCode::PRECONDITION_FAILED, StatusCode::CONFLICT];
    let stored = match (first, second) {
        (stored, lost) if stored.is_success() && refused.contains(&lost) => &bodies[0],
        (lost, stored) if stored.is_success() && refused.contains(&lost) => &bodies[1],
        answers => panic!("{condition:?} was answered {answers:?}"),
    };
    assert_eq!(bucket.get(key).await.as_deref(), Some(stored.as_bytes()));
}

#[tokio::test]
async fn of_two_puts_that_race_under_one_condition_one_is_stored() {
    let bucket = conditional("put-race").await;
    for round in 0..RACES {
        let key = format!("raced-{round}");
        race(&bucket, &key, ("if-none-match", "*")).await;
        let read = etag(&bucket, &key).await;
        race(&bucket, &key, ("if-match", &read)).await;
    }
}
