use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::{Duration, SystemTime};

use md5::{Digest, Md5};
use reqwest::{StatusCode, Url};
use s3::creds::{Credentials, Rfc3339OffsetDateTime};
use s3::post_policy::{PostPolicyField as Field, PostPolicyValue as Value, PresignedPost};
use s3::serde_types::HeadObjectResult;
use tokio::time::sleep;

use crate::support::s3::Bucket;
use crate::support::services::{bucket_name, s3_access_key, s3_region, s3_secret_key, Services};

const BODY: &[u8] = b"attachment body A";
const BODY_MD5: &str = "WySG+9NP2m8W7QA98A0YZw==";
const OTHER: &[u8; BODY.len()] = b"attachment body B";
const OTHER_MD5: &str = "SR7SVXD2Fw11ZcBfQhoVRw==";
const BODY_SHA256: &str = "iPATGQF/+YLDmpcSwN1nzZ94zNC8dLSVfZVSFHQjzKs=";
const OTHER_SHA256: &str = "CbyHhPx0jC67jAa+bO3wbj0KrhgZrQEDJnwDEaMlsaY=";
const EMPTY_SHA256: &str = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const SHA256_FIELD: &str = "x-amz-checksum-sha256";
const KEY: &str = "object";
const BOUNDARY: &str = "bucket-contract";

struct Upload {
    bucket: Bucket,
    sdk: Box<s3::Bucket>,
    post: PresignedPost,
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
        let size = u32::try_from(BODY.len()).unwrap();
        Self::sized(case, ttl, field, digest, size).await
    }

    async fn sized(case: &str, ttl: u64, field: &str, digest: &str, size: u32) -> Self {
        let endpoint = Services::shared().await.s3_endpoint();
        let name = bucket_name(&format!("bucket-contract-{case}"));
        let bucket = Bucket::new(endpoint, &name);
        bucket.create().await;
        let region = s3::Region::Custom {
            region: s3_region(),
            endpoint: endpoint.into(),
        };
        let creds = Credentials::new(
            Some(&s3_access_key()),
            Some(&s3_secret_key()),
            None,
            None,
            None,
        )
        .unwrap();
        let sdk = s3::Bucket::new(&name, region, creds)
            .unwrap()
            .with_path_style();
        let expiry = Rfc3339OffsetDateTime(s3::utils::now_utc() + Duration::from_secs(ttl));
        let policy = s3::PostPolicy::new(expiry)
            .condition(Field::Key, Value::Exact(KEY.into()))
            .unwrap()
            .condition(Field::Custom(field.into()), Value::Exact(digest.into()))
            .unwrap()
            .condition(Field::ContentLengthRange, Value::Range(size, size))
            .unwrap()
            .condition(Field::SuccessActionStatus, Value::Exact("201".into()))
            .unwrap();
        let post = sdk.presign_post(policy).await.unwrap();
        Self { bucket, sdk, post }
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
        let expiry: SystemTime = self.post.expiration.0.into();
        let remaining = expiry
            .duration_since(SystemTime::now())
            .expect("policy still valid before the wait");
        sleep(remaining).await;
        assert!(SystemTime::now() >= expiry);
    }

    async fn head(&self) -> HeadObjectResult {
        let (head, status) = self.sdk.head_object(KEY).await.unwrap();
        assert_eq!(status, 200);
        head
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

    let head = upload.head().await;
    assert_eq!(head.content_length, Some(BODY.len() as i64));
    assert_eq!(
        head.e_tag.unwrap().trim_matches('"'),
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
    let first = upload.head().await.last_modified.unwrap();

    sleep(Duration::from_secs(1)).await;
    assert_eq!(upload.send(BODY).await, StatusCode::CREATED);
    upload.assert_stored().await;
    assert_ne!(upload.head().await.last_modified.unwrap(), first);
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
