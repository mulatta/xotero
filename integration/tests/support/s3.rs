use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use md5::Md5;
use reqwest::header::HeaderMap;
use reqwest::{Method, StatusCode};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::files::{base64, checksum};
use super::services::{s3_access_key, s3_region, s3_secret_key};

pub struct Bucket {
    endpoint: String,
    name: String,
}

pub struct Form {
    pub url: String,
    pub fields: HashMap<String, String>,
}

impl Bucket {
    pub fn new(endpoint: &str, name: &str) -> Self {
        Self {
            endpoint: endpoint.to_owned(),
            name: name.to_owned(),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub async fn create(&self) {
        for _ in 0..50 {
            let response = self.send(Method::PUT, None, &[], Vec::new()).await;
            let status = response.status();
            if status.is_success() {
                return;
            }
            let body = response.text().await.unwrap_or_default();
            assert_eq!(status, 503, "CreateBucket {}: {body}", self.name);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("CreateBucket {} stayed unavailable for 5 s", self.name)
    }

    pub async fn contains(&self, key: &str) -> bool {
        let response = self.send(Method::HEAD, Some(key), &[], Vec::new()).await;
        match response.status() {
            StatusCode::OK => true,
            StatusCode::NOT_FOUND => false,
            status => panic!("HeadObject {key:?}: {status}"),
        }
    }

    pub async fn put(&self, key: &str, body: &[u8]) {
        let response = self.send(Method::PUT, Some(key), &[], body.to_vec()).await;
        assert!(response.status().is_success(), "PutObject {key:?}");
    }

    pub async fn put_if(&self, key: &str, condition: (&str, &str), body: &[u8]) -> StatusCode {
        let response = self
            .send_with(Method::PUT, Some(key), &[], &[condition], body.to_vec())
            .await;
        response.status()
    }

    pub async fn put_with_checksum(&self, key: &str, body: &[u8]) {
        let checksum = checksum(body);
        let headers = [("x-amz-checksum-sha256", checksum.as_str())];
        let response = self
            .send_with(Method::PUT, Some(key), &[], &headers, body.to_vec())
            .await;
        assert!(response.status().is_success(), "PutObject {key:?}");
    }

    pub async fn begin_upload(&self, key: &str) -> String {
        let algorithm = [("x-amz-checksum-algorithm", "SHA256")];
        let begun = self
            .send_with(
                Method::POST,
                Some(key),
                &[("uploads", "")],
                &algorithm,
                Vec::new(),
            )
            .await;
        assert!(begun.status().is_success(), "CreateMultipartUpload {key:?}");
        let begun = begun.text().await.expect("CreateMultipartUpload body");
        begun
            .split_once("<UploadId>")
            .and_then(|(_, rest)| rest.split_once("</UploadId>"))
            .map(|(upload, _)| upload.to_owned())
            .expect("an upload id")
    }

    pub async fn put_part(&self, key: &str, upload: &str, body: &[u8]) -> reqwest::Response {
        self.send_with(
            Method::PUT,
            Some(key),
            &[("partNumber", "1"), ("uploadId", upload)],
            &[("x-amz-checksum-sha256", &checksum(body))],
            body.to_vec(),
        )
        .await
    }

    pub async fn put_in_parts(&self, key: &str, body: &[u8]) {
        let checksum = checksum(body);
        let upload = self.begin_upload(key).await;
        let part = self.put_part(key, &upload, body).await;
        assert!(part.status().is_success(), "UploadPart {key:?}");
        let etag = part.headers()["etag"].to_str().expect("an ASCII ETag");
        let parts = format!(
            "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>{etag}</ETag>\
             <ChecksumSHA256>{checksum}</ChecksumSHA256></Part></CompleteMultipartUpload>"
        );
        let query = [("uploadId", upload.as_str())];
        let ended = self
            .send(Method::POST, Some(key), &query, parts.into_bytes())
            .await;
        assert!(
            ended.status().is_success(),
            "CompleteMultipartUpload {key:?}"
        );
    }

    pub async fn get(&self, key: &str) -> Option<Vec<u8>> {
        let response = self.send(Method::GET, Some(key), &[], Vec::new()).await;
        match response.status() {
            StatusCode::OK => Some(response.bytes().await.expect("GetObject body").to_vec()),
            StatusCode::NOT_FOUND => None,
            status => panic!("GetObject {key:?}: {status}"),
        }
    }

    pub async fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = Vec::new();
        loop {
            let after = keys.last().cloned().unwrap_or_default();
            let query = [("list-type", "2"), ("start-after", after.as_str())];
            let response = self.send(Method::GET, None, &query, Vec::new()).await;
            assert_eq!(response.status(), StatusCode::OK, "ListObjectsV2");
            let page = response.text().await.expect("ListObjectsV2 body");
            let found = page
                .split("<Key>")
                .skip(1)
                .filter_map(|rest| rest.split_once("</Key>"))
                .map(|(key, _)| key.to_owned());
            let before = keys.len();
            keys.extend(found);
            if keys.len() == before {
                return keys;
            }
        }
    }

    pub async fn delete(&self, key: &str) {
        let response = self.send(Method::DELETE, Some(key), &[], Vec::new()).await;
        assert!(response.status().is_success(), "DeleteObject {key:?}");
    }

    pub async fn md5(&self, key: &str) -> Option<String> {
        let mut response = self.send(Method::GET, Some(key), &[], Vec::new()).await;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::NOT_FOUND => return None,
            status => panic!("GetObject {key:?}: {status}"),
        }
        let mut digest = Md5::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .unwrap_or_else(|error| panic!("GetObject {key:?} body: {error}"))
        {
            digest.update(&chunk);
        }
        Some(hex(&digest.finalize()))
    }

    pub async fn head(&self, key: &str) -> HeaderMap {
        let response = self
            .send_with(
                Method::HEAD,
                Some(key),
                &[],
                &[("x-amz-checksum-mode", "ENABLED")],
                Vec::new(),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "HeadObject {key:?}");
        response.headers().clone()
    }

    pub async fn sha256(&self, key: &str) -> Option<String> {
        let head = self.head(key).await;
        let digest = head.get("x-amz-checksum-sha256")?;
        Some(digest.to_str().expect("checksum is ASCII").to_owned())
    }

    pub fn sign_form(&self, fields: &[(&str, &str)], size: usize, expires: SystemTime) -> Form {
        let (date, time) = amz_time(SystemTime::now());
        let (_, ends) = amz_time(expires);
        let scope = scope(&date);
        let credential = format!("{}/{scope}", s3_access_key());
        let mut fields: HashMap<String, String> = [
            ("bucket", self.name.as_str()),
            ("x-amz-algorithm", "AWS4-HMAC-SHA256"),
            ("x-amz-credential", &credential),
            ("x-amz-date", &time),
        ]
        .iter()
        .chain(fields)
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
        let mut conditions: Vec<_> = fields
            .iter()
            .map(|(name, value)| json!({ name: value }))
            .collect();
        conditions.push(json!(["content-length-range", size, size]));
        let expiration = format!(
            "{}-{}-{}T{}:{}:{}Z",
            &ends[..4],
            &ends[4..6],
            &ends[6..8],
            &ends[9..11],
            &ends[11..13],
            &ends[13..15]
        );
        let policy = json!({ "expiration": expiration, "conditions": conditions });
        let policy = base64(policy.to_string().as_bytes());
        fields.insert("x-amz-signature".into(), sign(&scope, &policy));
        fields.insert("policy".into(), policy);
        Form {
            url: format!("{}/{}", self.endpoint, self.name),
            fields,
        }
    }

    async fn send(
        &self,
        method: Method,
        key: Option<&str>,
        query: &[(&str, &str)],
        body: Vec<u8>,
    ) -> reqwest::Response {
        self.send_with(method, key, query, &[], body).await
    }

    async fn send_with(
        &self,
        method: Method,
        key: Option<&str>,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> reqwest::Response {
        let host = self.endpoint.trim_start_matches("http://");
        let path = match key {
            None => format!("/{}", self.name),
            Some(key) => format!("/{}/{}", self.name, uri_encode(key)),
        };
        let mut query: Vec<String> = query
            .iter()
            .map(|(name, value)| format!("{}={}", query_encode(name), query_encode(value)))
            .collect();
        query.sort();
        let query = query.join("&");
        let (date, time) = amz_time(SystemTime::now());
        let payload = hex(&Sha256::digest(&body));
        let mut signed = vec![
            ("host", host),
            ("x-amz-content-sha256", payload.as_str()),
            ("x-amz-date", time.as_str()),
        ];
        signed.extend_from_slice(headers);
        signed.sort_unstable();
        let names = signed
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>()
            .join(";");
        let lines: String = signed
            .iter()
            .map(|(name, value)| format!("{name}:{value}\n"))
            .collect();
        let canonical = format!("{method}\n{path}\n{query}\n{lines}\n{names}\n{payload}");
        let (scope, access_key) = (scope(&date), s3_access_key());
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{time}\n{scope}\n{}",
            hex(&Sha256::digest(canonical.as_bytes()))
        );
        let signature = sign(&scope, &string_to_sign);
        let url = match query.as_str() {
            "" => format!("{}{path}", self.endpoint),
            query => format!("{}{path}?{query}", self.endpoint),
        };
        let mut request = reqwest::Client::new().request(method, url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request
            .header("x-amz-content-sha256", &payload)
            .header("x-amz-date", &time)
            .header(
                "authorization",
                format!(
                    "AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={names}, Signature={signature}"
                ),
            )
            .timeout(Duration::from_secs(30))
            .body(body)
            .send()
            .await
            .unwrap_or_else(|error| panic!("S3 request to {path}: {error}"))
    }
}

fn query_encode(text: &str) -> String {
    uri_encode(text).replace('/', "%2F")
}

fn uri_encode(key: &str) -> String {
    key.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                char::from(b).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn scope(date: &str) -> String {
    format!("{date}/{}/s3/aws4_request", s3_region())
}

fn sign(scope: &str, text: &str) -> String {
    let secret = format!("AWS4{}", s3_secret_key()).into_bytes();
    let key = scope
        .split('/')
        .fold(secret, |key, part| hmac(&key, part.as_bytes()));
    hex(&hmac(&key, text.as_bytes()))
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn amz_time(now: SystemTime) -> (String, String) {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .expect("clock after 1970")
        .as_secs();
    let days = i64::try_from(seconds / 86_400).expect("days fit i64");
    let of_day = seconds % 86_400;
    let era_day = days + 719_468;
    let era = era_day.div_euclid(146_097);
    let day_of_era = era_day.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let date = format!("{year:04}{month:02}{day:02}");
    let time = format!(
        "{date}T{:02}{:02}{:02}Z",
        of_day / 3_600,
        of_day % 3_600 / 60,
        of_day % 60
    );
    (date, time)
}
