use reqwest::{Method, StatusCode, Url};
use serde_json::{json, Map, Value};

use crate::support::api::{HeaderError, Response};
use crate::support::fixtures::{
    fixture_request, listing_server, send_fixture, Fixture, Listing, Scope,
};
use crate::support::services::{Services, S3_ACCESS_KEY, S3_REGION};
use crate::support::upload::Upload;

const ITEM: &str = "BQQK2222";
const HELLO: &[u8] = b"hello";
const FIXTURE_UPLOAD_KEY: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MULTIPART: &str = "multipart/form-data; boundary=";
const PAPER_ZIP: &str = "504b0304140000000000aab16e5786a6103605000000050000000900000070617065722e70646668656c6c6f504b01021403140000000000aab16e5786a61036050000000500000009000000000000000000000080010000000070617065722e706466504b05060000000001000100370000002c0000000000";

fn seed_attachment(listing: &Listing, scope: Scope) {
    let data = json!({
        "key": ITEM,
        "version": 17,
        "itemType": "attachment",
        "linkMode": "imported_file",
        "filename": "paper.pdf",
        "contentType": "application/pdf",
    });
    listing.server.sql(&format!(
        "update library set version = 17 where id = {library};
         insert into object (library_id, kind, key, version, data)
         values ({library}, 'item', '{ITEM}', 17, '{data}')",
        library = scope.id(),
    ));
}

fn form(fixture: &Fixture) -> &str {
    fixture
        .request
        .body
        .as_str()
        .unwrap_or_else(|| panic!("{}: form body", fixture.contract))
}

async fn send(listing: &Listing, fixture: &Fixture, body: &str) -> Response {
    let server = &listing.server;
    let url = Url::parse(&format!("{}{}", server.public_url(), fixture.request.path))
        .unwrap_or_else(|error| panic!("{} URL: {error}", fixture.contract));
    fixture_request(&server.api(), &url, fixture, &listing.key)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body.as_bytes().to_vec())
        .send()
        .await
}

fn assert_wire(response: &Response, fixture: &Fixture) {
    let contract = &fixture.contract;
    assert_eq!(
        response.status, fixture.response.status,
        "{contract}: {response:?}"
    );
    for (name, value) in &fixture.response.headers {
        assert_eq!(
            response.single(name),
            Ok(value.as_str()),
            "{contract} {name}"
        );
    }
    if fixture.header("Last-Modified-Version").is_err() {
        assert_eq!(
            response.single("Last-Modified-Version"),
            Err(HeaderError::Missing),
            "{contract}"
        );
    }
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn amz_date(value: &str) -> bool {
    value.len() == 16
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 => byte == b'T',
            15 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
}

fn base64(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
}

fn decode_base64(value: &str) -> Vec<u8> {
    assert!(
        base64(value) && value.len().is_multiple_of(4),
        "base64 {value:?}"
    );
    let digit = |byte: u8| -> u32 {
        u32::from(match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("base64 {value:?}"),
        })
    };
    let (mut bits, mut width, mut bytes) = (0u32, 0, Vec::new());
    for byte in value.trim_end_matches('=').bytes() {
        bits = (bits << 6 | digit(byte)) & 0xffff;
        width += 6;
        if width >= 8 {
            width -= 8;
            bytes.push((bits >> width) as u8);
        }
    }
    bytes
}

fn policy_json(value: &str) -> Value {
    serde_json::from_slice(&decode_base64(value))
        .unwrap_or_else(|error| panic!("Policy {value:?}: {error}"))
}

fn iso_date(value: &str) -> bool {
    value.len() == 20
        && value.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            10 => byte == b'T',
            13 | 16 => byte == b':',
            19 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
}

fn epoch_seconds(date: &str) -> i64 {
    let digits: String = date.chars().filter(char::is_ascii_digit).collect();
    let field = |range: std::ops::Range<usize>| -> i64 { digits[range].parse().expect("digits") };
    let (month, day) = (field(4..6), field(6..8));
    let year = field(0..4) - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    days * 86_400 + field(8..10) * 3_600 + field(10..12) * 60 + field(12..14)
}

fn staged_key(value: &str, staging: &str) -> bool {
    value
        .strip_prefix(staging)
        .and_then(|rest| rest.strip_suffix(".post"))
        .is_some_and(|candidate| hex(candidate, 32))
}

fn localize_policy(
    live: &str,
    fixture: &Value,
    field: impl Fn(&str) -> String,
    storage: &Storage,
    staging: &str,
) -> Value {
    let mut policy = policy_json(live);
    let date = field("x-amz-date");
    let expiration = text(&policy, "expiration");
    // rust-s3 0.38 reads the clock separately for x-amz-date and expiration.
    if iso_date(expiration)
        && amz_date(&date)
        && (300..=301).contains(&(epoch_seconds(expiration) - epoch_seconds(&date)))
    {
        policy["expiration"] = fixture["expiration"].clone();
    }
    let expected = |name: &str| {
        fixture["conditions"]
            .as_array()
            .and_then(|conditions| conditions.iter().find_map(|condition| condition.get(name)))
            .cloned()
            .unwrap_or_else(|| panic!("fixture Policy {name}: {fixture}"))
    };
    let conditions = policy["conditions"]
        .as_array_mut()
        .expect("Policy conditions");
    for condition in conditions {
        let Some((name, value)) = condition.as_object_mut().and_then(|map| {
            let mut entries = map.iter_mut();
            entries.next().filter(|_| entries.next().is_none())
        }) else {
            continue;
        };
        let value_text = value.as_str().unwrap_or_default();
        let generated = match name.as_str() {
            "bucket" => value_text == storage.bucket,
            "key" => staged_key(value_text, staging) && value_text == field("key"),
            "x-amz-credential" => value_text == field("x-amz-credential"),
            "x-amz-date" => value_text == date,
            _ => false,
        };
        if generated {
            *value = expected(name);
        }
    }
    policy
}

fn text<'v>(body: &'v Value, name: &str) -> &'v str {
    body[name]
        .as_str()
        .unwrap_or_else(|| panic!("{name}: {body}"))
}

fn boundary(body: &Value) -> &str {
    text(body, "contentType")
        .strip_prefix(MULTIPART)
        .unwrap_or_else(|| panic!("contentType: {body}"))
}

fn form_parts<'p>(prefix: &'p str, boundary: &str) -> (Vec<(&'p str, &'p str)>, &'p str) {
    let delimiter = format!("--{boundary}\r\n");
    let mut parts = prefix.split(delimiter.as_str());
    assert_eq!(parts.next(), Some(""), "{prefix:?}");
    let mut parts: Vec<&str> = parts.collect();
    let file = parts.pop().unwrap_or_else(|| panic!("{prefix:?}"));
    let fields = parts
        .into_iter()
        .map(|part| {
            part.strip_prefix("Content-Disposition: form-data; name=\"")
                .and_then(|part| part.strip_suffix("\r\n"))
                .and_then(|part| part.split_once("\"\r\n\r\n"))
                .unwrap_or_else(|| panic!("form field {part:?}"))
        })
        .collect();
    (fields, file)
}

struct Storage {
    url: String,
    bucket: String,
}

impl Storage {
    async fn of(listing: &Listing) -> Self {
        let bucket = listing.server.bucket_name().to_owned();
        let endpoint = Services::shared().await.s3_endpoint();
        Self {
            url: format!("{endpoint}/{bucket}"),
            bucket,
        }
    }
}

fn localize(live: &Value, fixture: &Value, storage: &Storage, scope: Scope) -> Value {
    let (live_boundary, fixture_boundary) = (boundary(live), boundary(fixture));
    assert!(hex(live_boundary, 32), "boundary: {live}");
    let (live_fields, live_file) = form_parts(text(live, "prefix"), live_boundary);
    let (fixture_fields, _) = form_parts(text(fixture, "prefix"), fixture_boundary);
    let names = |fields: &[(&str, &str)]| {
        let mut names: Vec<String> = fields.iter().map(|(name, _)| (*name).to_owned()).collect();
        names.sort();
        names
    };
    assert_eq!(names(&live_fields), names(&fixture_fields), "{live}");
    let live_field = |name: &str| {
        live_fields
            .iter()
            .find(|(field, _)| *field == name)
            .map_or("", |(_, value)| *value)
    };
    let date = live_field("x-amz-date");
    let staging = format!("libraries/{}/uploads/", scope.id());
    let mut prefix = String::new();
    for (name, expected) in &fixture_fields {
        let value = live_field(name);
        let generated = match *name {
            "bucket" => value == storage.bucket,
            "key" => staged_key(value, &staging),
            "x-amz-credential" => {
                amz_date(date)
                    && value
                        == format!("{S3_ACCESS_KEY}/{}/{S3_REGION}/s3/aws4_request", &date[..8])
            }
            "x-amz-date" => amz_date(value),
            "x-amz-signature" => hex(value, 64),
            "Policy" => {
                let fixture_policy = policy_json(expected);
                assert_eq!(
                    localize_policy(
                        value,
                        &fixture_policy,
                        |name| live_field(name).to_owned(),
                        storage,
                        &staging
                    ),
                    fixture_policy,
                    "Policy: {live}"
                );
                true
            }
            _ => false,
        };
        let value = if generated { expected } else { value };
        prefix.push_str(&format!(
            "--{fixture_boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        ));
    }
    prefix.push_str(&format!("--{fixture_boundary}\r\n{live_file}"));

    let mut localized = Map::new();
    for (name, value) in live.as_object().expect("authorization object") {
        let value = match name.as_str() {
            "url" if value.as_str().map(|url| url.trim_end_matches('/')) == Some(&storage.url) => {
                fixture["url"].clone()
            }
            "uploadKey" if value.as_str().is_some_and(|key| hex(key, 32)) => {
                fixture["uploadKey"].clone()
            }
            "contentType" | "suffix" => {
                json!(text(live, name).replace(live_boundary, fixture_boundary))
            }
            "prefix" => json!(prefix),
            _ => value.clone(),
        };
        localized.insert(name.clone(), value);
    }
    Value::Object(localized)
}

async fn assert_policy(
    listing: &Listing,
    scope: Scope,
    fixture: &Fixture,
    response: &Response,
) -> Upload {
    assert_wire(response, fixture);
    let live = response.json();
    let storage = Storage::of(listing).await;
    assert_eq!(
        localize(&live, &fixture.response.body, &storage, scope),
        fixture.response.body,
        "{}: {live}",
        fixture.contract
    );
    Upload::parse(&live)
}

async fn post_through(listing: &Listing, upload: &Upload, bytes: &[u8], contract: &str) {
    let uploaded = upload.send(&listing.server.api(), bytes).await;
    assert_eq!(
        uploaded.status,
        StatusCode::CREATED,
        "{contract}: {uploaded:?}"
    );
}

async fn register(listing: &Listing, scope: Scope, upload: &Upload) {
    let fixture = scope.fixtures().get("file.register");
    let body = form(&fixture).replace(FIXTURE_UPLOAD_KEY, &upload.key);
    assert_ne!(body, form(&fixture), "{}", fixture.contract);
    let response = send(listing, &fixture, &body).await;
    assert_wire(&response, &fixture);
    assert!(response.body.is_empty(), "{response:?}");
    assert_eq!(
        listing.server.library_version(scope.id()).get(),
        fixture.response_version()
    );
}

async fn registered_attachment(scope: Scope) -> Listing {
    let listing = listing_server().await;
    seed_attachment(&listing, scope);
    let authorize = scope.fixtures().get("file.authorize");
    let response = send(&listing, &authorize, form(&authorize)).await;
    let upload = assert_policy(&listing, scope, &authorize, &response).await;
    post_through(&listing, &upload, HELLO, &authorize.contract).await;
    register(&listing, scope, &upload).await;
    listing
}

fn normalized_download_url(raw: &str, storage: &Storage, scope: Scope) -> String {
    let url = Url::parse(raw).expect("signed download URL");
    let prefix = format!("{}/libraries/{}/uploads/", storage.url, scope.id());
    let (blob, _) = raw
        .strip_prefix(&prefix)
        .and_then(|path| path.split_once('?'))
        .expect("download in the library upload directory");
    assert!(hex(blob, 32));
    let parameter = |name: &str| {
        let mut values = url.query_pairs().filter(|(key, _)| key == name);
        let (_, value) = values.next().unwrap_or_else(|| panic!("missing {name}"));
        assert!(values.next().is_none(), "duplicate {name}");
        value.into_owned()
    };
    assert!(hex(&parameter("X-Amz-Signature"), 64));
    format!(
        "https://storage.example.test/zotero/libraries/{}/uploads/cccccccccccccccccccccccccccccccc?X-Amz-Expires={}",
        scope.id(),
        parameter("X-Amz-Expires")
    )
}

#[tokio::test]
async fn attachment_redirects_and_view_urls_match_the_fixtures() {
    for scope in Scope::BOTH {
        let listing = registered_attachment(scope).await;
        let fixtures = scope.fixtures();
        let storage = Storage::of(&listing).await;
        for suffix in ["file.get", "file.head", "file.url"] {
            let fixture = fixtures.get(suffix);
            let mut response = send_fixture(&listing.server, &fixture, &listing.key).await;
            let signed = if suffix == "file.url" {
                assert_eq!(response.single("Location"), Err(HeaderError::Missing));
                let signed = std::str::from_utf8(&response.body).unwrap();
                assert_eq!(
                    normalized_download_url(signed, &storage, scope),
                    fixture.response.body
                );
                signed.to_owned()
            } else {
                assert!(response.body.is_empty());
                let signed = response.single("Location").unwrap().to_owned();
                let normalized = normalized_download_url(&signed, &storage, scope);
                response
                    .headers
                    .insert("location", normalized.parse().unwrap());
                signed
            };
            assert_wire(&response, &fixture);
            if fixture.request.method == Method::GET {
                let range = listing
                    .server
                    .api()
                    .url(Method::GET, &signed)
                    .header("Range", "bytes=0-2")
                    .send()
                    .await;
                assert_eq!(range.status, StatusCode::PARTIAL_CONTENT);
                assert_eq!(range.single("Content-Range"), Ok("bytes 0-2/5"));
                assert_eq!(range.body, b"hel");
            }
        }
    }
}

#[tokio::test]
async fn upload_fixtures_authorize_register_and_replace_through_the_post_policy() {
    for scope in Scope::BOTH {
        let listing = registered_attachment(scope).await;
        let fixtures = scope.fixtures();

        let exists = fixtures.get("file.register-only");
        let response = send(&listing, &exists, form(&exists)).await;
        assert_wire(&response, &exists);
        assert_eq!(response.json(), exists.response.body, "{}", exists.contract);
        assert_eq!(
            listing.server.library_version(scope.id()).get(),
            exists.response_version()
        );

        let replace = fixtures.get("file.replace");
        let response = send(&listing, &replace, form(&replace)).await;
        let upload = assert_policy(&listing, scope, &replace, &response).await;
        post_through(&listing, &upload, HELLO, &replace.contract).await;
    }
}

#[tokio::test]
async fn zip_fixture_authorizes_and_registers_the_zip_bytes() {
    let zip: Vec<u8> = (0..PAPER_ZIP.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&PAPER_ZIP[index..index + 2], 16).expect("hex byte"))
        .collect();
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        seed_attachment(&listing, scope);
        let fixture = scope.fixtures().get("file.zip");
        let response = send(&listing, &fixture, form(&fixture)).await;
        let upload = assert_policy(&listing, scope, &fixture, &response).await;
        post_through(&listing, &upload, &zip, &fixture.contract).await;
        register(&listing, scope, &upload).await;
    }
}
