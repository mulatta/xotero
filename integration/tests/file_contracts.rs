use reqwest::{StatusCode, Url};
use serde_json::{json, Map, Value};

use crate::support::api::{HeaderError, Response};
use crate::support::fixtures::{fixture_request, listing_server, Fixture, Listing, Scope};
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
            "key" => value
                .strip_prefix(staging.as_str())
                .and_then(|rest| rest.strip_suffix(".post"))
                .is_some_and(|candidate| hex(candidate, 32)),
            "x-amz-credential" => {
                amz_date(date)
                    && value
                        == format!("{S3_ACCESS_KEY}/{}/{S3_REGION}/s3/aws4_request", &date[..8])
            }
            "x-amz-date" => amz_date(value),
            "x-amz-signature" => hex(value, 64),
            "Policy" => base64(value),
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

#[tokio::test]
async fn upload_fixtures_authorize_register_and_replace_through_the_post_policy() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        seed_attachment(&listing, scope);
        let fixtures = scope.fixtures();

        let authorize = fixtures.get("file.authorize");
        let response = send(&listing, &authorize, form(&authorize)).await;
        let upload = assert_policy(&listing, scope, &authorize, &response).await;
        post_through(&listing, &upload, HELLO, &authorize.contract).await;
        register(&listing, scope, &upload).await;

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
