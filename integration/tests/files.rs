use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Request, Response};
use crate::support::delta::append_newline_delta;
use crate::support::fixtures::{listing_server, Scope, LISTING_KEY_ID};
use crate::support::ids::{ApiToken, Library, LibraryVersion};
use crate::support::seed::{self, BOB, BOB_LIBRARY, GROUP};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{log_in, password_session, renew};
use crate::support::upload::Upload;
use crate::support::write_report::{Outcome, WriteReport};

const PERSONAL: Library = Library::User(OWNER);
const ATTACHMENT: &str = "ATTACH22";
const PRESIGN_TTL: u32 = 300;
const UPLOAD_TIMEOUT: u32 = 300;
const HELLO: &[u8] = b"hello";
const WORLD: &[u8] = b"world";
const MTIME: &str = "1700000000000";

fn owner() -> ApiToken {
    ApiToken::new("testtoken")
}

fn reader() -> ApiToken {
    ApiToken::new("readonlytoken")
}

fn config() -> ServerConfig {
    let mut config = ServerConfig::owner_keys(
        KeySpec::read_write(&owner()),
        vec![KeySpec::read_only(&reader())],
    );
    config.presign_ttl = Some(PRESIGN_TTL);
    config.upload_timeout = Some(UPLOAD_TIMEOUT);
    config
}

async fn start() -> Server<'static> {
    Server::start(Services::shared().await, config())
        .await
        .expect("server starts")
}

async fn restart(server: Server<'static>) -> Server<'static> {
    server.restart(config()).await.expect("server restarts")
}

fn current(server: &Server) -> LibraryVersion {
    server.library_version(OWNER_LIBRARY)
}

fn md5_hex(payload: &[u8]) -> String {
    format!("{:x}", Md5::digest(payload))
}

fn file_path(item: &str) -> String {
    PERSONAL.path(&format!("/items/{item}/file"))
}

async fn write_items(server: &Server<'_>, items: &Value) -> WriteReport {
    let response = server
        .api()
        .post(&PERSONAL.path("/items"))
        .key(&owner())
        .unmodified_since(current(server))
        .json(items)
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let report = WriteReport::parse(items, &response)
        .unwrap_or_else(|error| panic!("{error}: {response:?}"));
    let submitted = items.as_array().expect("submitted items").len();
    assert_eq!(report.outcomes.len(), submitted, "{report:?}");
    for outcome in &report.outcomes {
        assert!(matches!(outcome, Outcome::Changed { .. }), "{report:?}");
    }
    report
}

async fn create_attachment(server: &Server<'_>, key: &str) {
    write_items(
        server,
        &json!([{
            "key": key,
            "itemType": "attachment",
            "linkMode": "imported_file",
            "filename": "t.pdf",
            "contentType": "application/pdf",
        }]),
    )
    .await;
}

async fn get(api: &Api, path: &str, key: &ApiToken) -> Response {
    api.get(path).key(key).send().await
}

async fn get_json(api: &Api, path: &str, key: &ApiToken) -> Value {
    let response = get(api, path, key).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response.json()
}

async fn listed_data(api: &Api, key: &str) -> Value {
    let path = PERSONAL.path(&format!("/items?itemKey={key}&format=json"));
    let listed = get_json(api, &path, &owner()).await;
    let [entry] = listed.as_array().expect("item listing").as_slice() else {
        panic!("{key}: {listed}");
    };
    assert_eq!(entry["key"], key, "{listed}");
    entry["data"].clone()
}

#[derive(Clone, Copy)]
enum Precondition<'a> {
    New,
    Replacing(&'a str),
    Missing,
}

impl Precondition<'_> {
    fn apply(self, request: Request) -> Request {
        match self {
            Precondition::New => request.header("If-None-Match", "*"),
            Precondition::Replacing(md5) => request.header("If-Match", md5),
            Precondition::Missing => request,
        }
    }
}

async fn authorize(
    api: &Api,
    item: &str,
    precondition: Precondition<'_>,
    form: &[(&str, &str)],
) -> Response {
    precondition
        .apply(api.post(&file_path(item)).key(&owner()))
        .form(form)
        .send()
        .await
}

async fn authorize_upload(
    api: &Api,
    item: &str,
    precondition: Precondition<'_>,
    payload: &[u8],
    mtime: &str,
) -> Upload {
    let md5 = md5_hex(payload);
    let size = payload.len().to_string();
    let form = [
        ("md5", md5.as_str()),
        ("filename", "t.pdf"),
        ("filesize", size.as_str()),
        ("mtime", mtime),
    ];
    let authorized = authorize(api, item, precondition, &form).await;
    assert_eq!(authorized.status, StatusCode::OK, "{item}: {authorized:?}");
    let upload = Upload::parse(&authorized.json());
    assert!(
        !upload.key.is_empty() && upload.key != item,
        "{item}: {:?}",
        upload.key
    );
    upload
}

async fn register(api: &Api, item: &str, precondition: Precondition<'_>, token: &str) -> Response {
    authorize(api, item, precondition, &[("upload", token)]).await
}

async fn store(server: &Server<'_>, item: &str, precondition: Precondition<'_>, payload: &[u8]) {
    let api = server.api();
    let upload = authorize_upload(&api, item, precondition, payload, MTIME).await;
    let uploaded = upload.send(&api, payload).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{item}: {uploaded:?}");
    let registered = register(&api, item, precondition, &upload.key).await;
    assert_eq!(
        registered.status,
        StatusCode::NO_CONTENT,
        "{item}: {registered:?}"
    );
}

async fn storage_prefix(server: &Server<'_>) -> String {
    let endpoint = Services::shared().await.s3_endpoint();
    format!("{endpoint}/{}/", server.bucket_name())
}

async fn signed_location(server: &Server<'_>, item: &str, payload: &[u8]) -> String {
    let redirect = get(&server.api(), &file_path(item), &owner()).await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{item}: {redirect:?}");
    assert_eq!(
        redirect.single("Zotero-File-MD5"),
        Ok(md5_hex(payload).as_str()),
        "{item}"
    );
    let location = redirect.single("Location").expect("signed download URL");
    assert!(
        location.starts_with(&storage_prefix(server).await),
        "{item}: {location}"
    );
    location.to_owned()
}

async fn assert_served(server: &Server<'_>, item: &str, payload: &[u8]) {
    let location = signed_location(server, item, payload).await;
    let downloaded = server.api().url(Method::GET, &location).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{item}: {downloaded:?}");
    assert_eq!(downloaded.body, payload, "{item}");
}

fn query(url: &str) -> Vec<(String, String)> {
    let (_, query) = url.split_once('?').unwrap_or_else(|| panic!("{url}"));
    query
        .split('&')
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (percent_decode(name), percent_decode(value))
        })
        .collect()
}

fn parameter(url: &str, name: &str) -> String {
    let values: Vec<String> = query(url)
        .into_iter()
        .filter(|(listed, _)| listed == name)
        .map(|(_, value)| value)
        .collect();
    let [value] = values.as_slice() else {
        panic!("{name} in {url}: {values:?}");
    };
    value.clone()
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).expect("percent escape");
            decoded.push(u8::from_str_radix(hex, 16).expect("hex escape"));
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).expect("UTF-8 query")
}

fn pending_count(server: &Server, filter: &str) -> String {
    server.sql(&format!(
        "select count(*) from pending_uploads where {filter}"
    ))
}

#[tokio::test]
async fn item_data_leads_with_link_mode_and_annotation_type() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    let attachment = listed_data(&api, ATTACHMENT).await;
    let fields: Vec<&String> = attachment.as_object().expect("item data").keys().collect();
    assert_eq!(
        fields.first().map(|field| field.as_str()),
        Some("linkMode"),
        "{attachment}"
    );

    let report = write_items(
        &server,
        &json!([{
            "key": "ANNQT223",
            "itemType": "annotation",
            "annotationType": "highlight",
            "annotationText": "marked",
            "parentItem": ATTACHMENT,
        }]),
    )
    .await;
    let [Outcome::Changed { data, .. }] = report.outcomes.as_slice() else {
        panic!("{report:?}");
    };
    assert_eq!(data["annotationText"], "marked", "{report:?}");
    let annotation = listed_data(&api, "ANNQT223").await;
    assert_eq!(annotation["annotationType"], "highlight", "{annotation}");
    assert_eq!(annotation["parentItem"], ATTACHMENT, "{annotation}");
    let fields: Vec<&String> = annotation.as_object().expect("item data").keys().collect();
    assert_eq!(
        fields.first().map(|field| field.as_str()),
        Some("annotationType"),
        "{annotation}"
    );
}

#[tokio::test]
async fn attachment_files_upload_register_and_expose_enclosures() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    let item_path = PERSONAL.path(&format!("/items/{ATTACHMENT}"));
    let item = get_json(&api, &item_path, &owner()).await;
    assert!(item["links"].get("enclosure").is_none(), "{item}");

    let upload = authorize_upload(&api, ATTACHMENT, Precondition::New, HELLO, MTIME).await;
    let uploaded = upload.send(&api, HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let item = get_json(&api, &item_path, &owner()).await;
    assert!(item["links"].get("enclosure").is_none(), "{item}");
    assert_eq!(
        get(&api, &file_path(ATTACHMENT), &owner()).await.status,
        StatusCode::NOT_FOUND
    );
    let registered = register(&api, ATTACHMENT, Precondition::New, &upload.key).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");

    let location = signed_location(&server, ATTACHMENT, HELLO).await;
    let object = api.url(Method::GET, &location).send().await;
    assert_eq!(object.status, StatusCode::OK, "{object:?}");
    assert_eq!(object.body, HELLO);
    assert_eq!(object.single("Content-Type"), Ok("application/pdf"));

    let enclosure = json!({
        "href": format!("{}{}", server.public_url(), file_path(ATTACHMENT)),
        "title": "t.pdf",
        "length": 5,
        "type": "application/pdf",
    });
    let listing_path = PERSONAL.path(&format!("/items?itemKey={ATTACHMENT}"));
    let top_path = PERSONAL.path(&format!("/items/top?itemKey={ATTACHMENT}"));
    let item = get_json(&api, &item_path, &owner()).await;
    assert_eq!(item["links"]["enclosure"], enclosure, "{item}");
    for path in [&listing_path, &top_path] {
        let page = get_json(&api, path, &owner()).await;
        let entries = page.as_array().expect("item page");
        let enclosures: Vec<&Value> = entries
            .iter()
            .map(|entry| &entry["links"]["enclosure"])
            .collect();
        assert_eq!(enclosures, [&enclosure], "{path}: {page}");
    }
    let top = get_json(&api, &top_path, &owner()).await;
    let mut fields: Vec<&String> = top[0].as_object().expect("top entry").keys().collect();
    fields.sort();
    assert_eq!(fields, ["data", "key", "links", "version"], "{top}");

    let metadata_only = ApiToken::new("attachment-metadata-only");
    server.sql(&format!(
        "with reader as (
           insert into api_keys (user_id, name, token_hash)
           values ({OWNER}, 'Attachment metadata reader', decode('{}', 'hex'))
           returning id)
         insert into api_key_user_permissions (api_key_id, library, files)
         select id, true, false from reader",
        seed::digest(&metadata_only)
    ));
    let denied = get(&api, &file_path(ATTACHMENT), &metadata_only).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    let view = get(
        &api,
        &format!("{}/view/url", file_path(ATTACHMENT)),
        &metadata_only,
    )
    .await;
    assert_eq!(view.status, StatusCode::FORBIDDEN, "{view:?}");
    let item = get_json(&api, &item_path, &metadata_only).await;
    assert_eq!(item["key"], ATTACHMENT, "{item}");
    assert!(item["links"].get("enclosure").is_none(), "{item}");
    let page = get_json(&api, &listing_path, &metadata_only).await;
    let keys: Vec<&Value> = page
        .as_array()
        .expect("page")
        .iter()
        .map(|e| &e["key"])
        .collect();
    assert_eq!(keys, [ATTACHMENT], "{page}");
    assert!(page[0]["links"].get("enclosure").is_none(), "{page}");
    let top = get_json(&api, &top_path, &metadata_only).await;
    assert_eq!(
        top,
        json!([{"key": item["key"], "version": item["version"], "data": item["data"]}]),
    );

    let version = current(&server);
    let pending = pending_count(&server, "true");
    let size = HELLO.len().to_string();
    let md5 = md5_hex(HELLO);
    let again = authorize(
        &api,
        ATTACHMENT,
        Precondition::New,
        &[
            ("md5", md5.as_str()),
            ("filename", "t.pdf"),
            ("filesize", size.as_str()),
            ("mtime", MTIME),
        ],
    )
    .await;
    assert_eq!(again.status, StatusCode::OK, "{again:?}");
    assert_eq!(again.json(), json!({"exists": 1}));
    assert_eq!(again.version(), Ok(version));
    assert_eq!(current(&server), version);
    assert_eq!(pending_count(&server, "true"), pending);
}

#[tokio::test]
async fn browser_attachment_url_authorizes_direct_rustfs_range_reads() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 1, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into object (library_id, kind, key, version, data)
         values ({BOB_LIBRARY}, 'item', '{ATTACHMENT}', 1,
                 '{{\"key\":\"{ATTACHMENT}\",\"version\":1,\"itemType\":\"attachment\",
                    \"linkMode\":\"imported_file\",\"filename\":\"bob.pdf\"}}')"
    ));
    let file = file_path(ATTACHMENT);
    let view_path = format!("{file}/view/url");

    let view = get(&api, &view_path, &owner()).await;
    assert_eq!(view.status, StatusCode::OK, "{view:?}");
    assert_eq!(view.single("Content-Type"), Ok("text/plain"));
    assert_eq!(view.single("Cache-Control"), Ok("no-store"));
    assert!(view.header("Location").is_none(), "{view:?}");
    let view_url = String::from_utf8(view.body.clone()).expect("UTF-8 URL");
    let view_url = view_url.trim_end().to_owned();
    let location = signed_location(&server, ATTACHMENT, HELLO).await;
    let path = |url: &str| url.split_once('?').map(|(path, _)| path.to_owned());
    assert_eq!(path(&view_url), path(&location));
    assert_eq!(
        parameter(&view_url, "X-Amz-Expires"),
        PRESIGN_TTL.to_string()
    );
    assert_eq!(
        parameter(&location, "X-Amz-Expires"),
        PRESIGN_TTL.to_string()
    );
    assert!(
        !parameter(&view_url, "X-Amz-Signature").is_empty(),
        "{view_url}"
    );

    let range = api
        .url(Method::GET, &view_url)
        .header("Range", "bytes=0-2")
        .send()
        .await;
    assert_eq!(range.status, StatusCode::PARTIAL_CONTENT, "{range:?}");
    assert_eq!(range.body, b"hel");
    assert_eq!(range.single("Content-Range"), Ok("bytes 0-2/5"));
    assert_eq!(range.single("Content-Type"), Ok("application/pdf"));
    assert_eq!(range.single("Content-Length"), Ok("3"));
    assert_eq!(range.single("Accept-Ranges"), Ok("bytes"));

    let whole = api.url(Method::GET, &view_url).send().await;
    assert_eq!(whole.status, StatusCode::OK, "{whole:?}");
    assert_eq!(whole.body, HELLO);
    assert_eq!(whole.single("Content-Type"), Ok("application/pdf"));
    assert_eq!(whole.single("Content-Length"), Ok("5"));
    assert_eq!(
        whole.single("Cache-Control"),
        Ok(format!("private, max-age={PRESIGN_TTL}").as_str())
    );

    let head = api.url(Method::HEAD, &view_url).send().await;
    assert_eq!(head.status, StatusCode::FORBIDDEN, "{head:?}");

    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("../../contracts/data/global.json")).unwrap();
    let redirect = Scope::Personal.fixtures().get("file.get");
    let example = reqwest::Url::parse(redirect.header("Location").unwrap()).unwrap();
    for case in fixtures.iter().filter(|case| {
        case["contract"]
            .as_str()
            .unwrap()
            .starts_with("global.signed-storage.")
    }) {
        let request = &case["request"];
        assert_eq!(request["path"], example.path());
        assert_eq!(request["query"]["X-Amz-Expires"], PRESIGN_TTL);
    }
    let fixture = fixtures
        .iter()
        .find(|case| case["contract"] == "global.signed-storage.invalid-range")
        .unwrap();
    let request = &fixture["request"];
    assert_eq!(request["method"], "GET");
    let invalid = api
        .url(Method::GET, &view_url)
        .header("Range", request["headers"]["Range"].as_str().unwrap())
        .send()
        .await;
    assert_eq!(
        invalid.status,
        StatusCode::RANGE_NOT_SATISFIABLE,
        "{invalid:?}"
    );
    assert_eq!(invalid.single("Content-Type"), Ok("application/xml"));
    assert!(invalid.header("Content-Range").is_none(), "{invalid:?}");
    let error = String::from_utf8(invalid.body.clone()).expect("UTF-8 error");
    assert!(error.contains("<Code>InvalidRange</Code>"), "{error}");
    let expected = &fixture["response"];
    assert_eq!(expected["status"], invalid.status.as_u16());
    for (name, value) in expected["headers"].as_object().unwrap() {
        assert_eq!(invalid.single(name), Ok(value.as_str().unwrap()));
    }
    let request_id = invalid.single("x-amz-request-id").unwrap();
    assert!(!request_id.is_empty());
    assert_eq!(
        error,
        expected["body"]
            .as_str()
            .unwrap()
            .replace("fixture-request-id", request_id)
    );

    let head = api.request(Method::HEAD, &file).key(&owner()).send().await;
    assert_eq!(head.status, StatusCode::FOUND, "{head:?}");
    assert_eq!(head.single("Zotero-File-MD5"), Ok(md5_hex(HELLO).as_str()));
    let head_location = head.single("Location").expect("HEAD location");
    assert!(
        head_location.starts_with(&storage_prefix(&server).await),
        "{head_location}"
    );
    let metadata = api.url(Method::HEAD, head_location).send().await;
    assert_eq!(metadata.status, StatusCode::OK, "{metadata:?}");
    assert!(metadata.body.is_empty());
    assert_eq!(metadata.single("Content-Type"), Ok("application/pdf"));
    assert_eq!(metadata.single("Content-Length"), Ok("5"));
    assert_eq!(path(head_location), path(&location));
    assert_eq!(
        parameter(head_location, "X-Amz-Expires"),
        PRESIGN_TTL.to_string()
    );
    let denied = api.url(Method::GET, head_location).send().await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    assert_eq!(signed_location(&server, ATTACHMENT, HELLO).await, location);
    let head = api
        .request(Method::HEAD, &view_path)
        .key(&owner())
        .send()
        .await;
    assert_eq!(head.status, StatusCode::OK, "{head:?}");

    let keyless = api.get(&view_path).send().await;
    assert_eq!(keyless.status, StatusCode::FORBIDDEN, "{keyless:?}");
    let other = Library::User(BOB).path(&format!("/items/{ATTACHMENT}/file/view/url"));
    let other = get(&api, &other, &owner()).await;
    assert_eq!(other.status, StatusCode::FORBIDDEN, "{other:?}");
    let missing = get(&api, &file_path("MISSING2"), &owner()).await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND, "{missing:?}");
    let missing = get(
        &api,
        &format!("{}/view/url", file_path("MISSING2")),
        &owner(),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND, "{missing:?}");
}

fn issue_key(server: &Server, token: &ApiToken, files: bool) {
    let id = server.sql(&format!(
        "with issued as (
           insert into api_keys (user_id, name, token_hash)
           values ({OWNER}, 'patcher', decode('{}', 'hex')) returning id)
         select id from issued",
        seed::sha256_hex(token.as_str().as_bytes())
    ));
    server.sql(&format!(
        "insert into api_key_user_permissions (api_key_id, library, write, files)
         values ({id}, true, true, {files})"
    ));
}

#[tokio::test]
async fn a_file_writing_key_patches_an_authorized_pdf_replacement_with_an_xdelta() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    let source = b"%PDF-1.4\n".to_vec();
    let source_md5 = md5_hex(&source);
    store(&server, ATTACHMENT, Precondition::New, &source).await;
    let target = [source.as_slice(), b"\n"].concat();
    let target_md5 = md5_hex(&target);
    let target_size = target.len().to_string();
    let authorized = authorize(
        &api,
        ATTACHMENT,
        Precondition::Replacing(&source_md5),
        &[
            ("md5", target_md5.as_str()),
            ("filename", "t.pdf"),
            ("filesize", target_size.as_str()),
            ("mtime", "1700000000001"),
        ],
    )
    .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let token = Upload::parse(&authorized.json()).key;
    let delta = append_newline_delta(source.len());
    let patch = |library: Library, query: &str, key: &ApiToken| {
        api.patch(&library.path(&format!("/items/{ATTACHMENT}/file?{query}")))
            .key(key)
            .header("Content-Type", "application/octet-stream")
            .body(delta.clone())
    };
    let query = format!("algorithm=xdelta&upload={token}");
    let matching = |request: Request| request.header("If-Match", &source_md5);

    let no_files = ApiToken::new("PatchNoFiles23456789AB");
    issue_key(&server, &no_files, false);
    let other_writer = ApiToken::new("PatchWriter23456789ABC");
    issue_key(&server, &other_writer, true);
    let unknown = format!("algorithm=xdelta&upload={}", "0".repeat(32));
    let refusals = [
        (
            "read-only key",
            matching(patch(PERSONAL, &query, &reader())),
            StatusCode::FORBIDDEN,
        ),
        (
            "key without file access",
            matching(patch(PERSONAL, &query, &no_files)),
            StatusCode::FORBIDDEN,
        ),
        (
            "another user's library",
            matching(patch(Library::User(BOB), &query, &owner())),
            StatusCode::FORBIDDEN,
        ),
        (
            "missing If-Match",
            patch(PERSONAL, &query, &owner()),
            StatusCode::PRECONDITION_REQUIRED,
        ),
        (
            "stale If-Match",
            patch(PERSONAL, &query, &owner()).header("If-Match", &md5_hex(b"stale")),
            StatusCode::PRECONDITION_FAILED,
        ),
        (
            "unknown algorithm",
            matching(patch(
                PERSONAL,
                &format!("algorithm=bsdiff&upload={token}"),
                &owner(),
            )),
            StatusCode::BAD_REQUEST,
        ),
        (
            "unknown upload",
            matching(patch(PERSONAL, &unknown, &owner())),
            StatusCode::BAD_REQUEST,
        ),
        (
            "encoded delta",
            matching(patch(PERSONAL, &query, &owner())).header("Content-Encoding", "gzip"),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
    ];
    for (case, request, status) in refusals {
        let refused = request.send().await;
        assert_eq!(refused.status, status, "{case}: {refused:?}");
    }
    assert_served(&server, ATTACHMENT, &source).await;

    let before = current(&server);
    let patched = matching(patch(PERSONAL, &query, &other_writer))
        .send()
        .await;
    assert_eq!(patched.status, StatusCode::NO_CONTENT, "{patched:?}");
    let version = current(&server);
    assert!(version.get() > before.get(), "{before} -> {version}");
    assert_eq!(
        patched.single("Last-Modified-Version"),
        Ok(version.to_string().as_str())
    );
    assert_served(&server, ATTACHMENT, &target).await;
    assert_eq!(listed_data(&api, ATTACHMENT).await["md5"], target_md5);

    let replayed = matching(patch(PERSONAL, &query, &owner())).send().await;
    assert_eq!(replayed.status, StatusCode::BAD_REQUEST, "{replayed:?}");
}

#[tokio::test]
async fn an_upload_authorized_by_a_session_completes_only_in_that_session() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    let first = password_session(&server, OWNER_USERNAME).await;
    let other = log_in(&api, OWNER_USERNAME).await;
    let path = file_path(ATTACHMENT);

    let hello_md5 = md5_hex(HELLO);
    let hello_size = HELLO.len().to_string();
    let authorized = api
        .post(&path)
        .bearer(&first.access)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", hello_md5.as_str()),
            ("filename", "t.pdf"),
            ("filesize", hello_size.as_str()),
            ("mtime", MTIME),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(&api, HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let renewed = renew(&api, &first).await;

    let registration = || api.post(&path).form(&[("upload", upload.key.as_str())]);
    for (case, request) in [
        ("another session", registration().bearer(&other.access)),
        ("an API key", registration().key(&owner())),
    ] {
        let refused = request.send().await;
        assert_eq!(refused.status, StatusCode::FORBIDDEN, "{case}: {refused:?}");
    }
    let registered = registration().bearer(&renewed.access).send().await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    assert_served(&server, ATTACHMENT, HELLO).await;

    let source = b"%PDF-1.4\n".to_vec();
    let source_md5 = md5_hex(&source);
    store(
        &server,
        ATTACHMENT,
        Precondition::Replacing(&hello_md5),
        &source,
    )
    .await;
    let target = [source.as_slice(), b"\n"].concat();
    let target_md5 = md5_hex(&target);
    let target_size = target.len().to_string();
    let authorized = api
        .post(&path)
        .key(&renewed.access)
        .header("If-Match", &source_md5)
        .form(&[
            ("md5", target_md5.as_str()),
            ("filename", "t.pdf"),
            ("filesize", target_size.as_str()),
            ("mtime", "1700000000001"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let token = Upload::parse(&authorized.json()).key;
    let latest = renew(&api, &renewed).await;
    let delta = append_newline_delta(source.len());
    let patch = || {
        api.patch(&format!("{path}?algorithm=xdelta&upload={token}"))
            .header("Content-Type", "application/octet-stream")
            .header("If-Match", &source_md5)
            .body(delta.clone())
    };
    for (case, request) in [
        ("another session", patch().bearer(&other.access)),
        ("an API key", patch().key(&owner())),
    ] {
        let refused = request.send().await;
        assert_eq!(refused.status, StatusCode::FORBIDDEN, "{case}: {refused:?}");
    }
    let patched = patch().bearer(&latest.access).send().await;
    assert_eq!(patched.status, StatusCode::NO_CONTENT, "{patched:?}");
    assert_served(&server, ATTACHMENT, &target).await;

    let session: String = server.sql("select id from sessions order by id limit 1");
    for (case, authorizer, session) in [
        ("both", "decode(repeat('00', 32), 'hex')", session.as_str()),
        ("neither", "null", "null"),
    ] {
        let stored = server.try_sql(&format!(
            "insert into pending_uploads (
               token_hash, library_id, authorizer_key_hash, session_id,
               item_key, blob_key, md5, upload_md5, filename, filesize, mtime)
             values (decode(repeat('11', 32), 'hex'), {OWNER_LIBRARY}, {authorizer}, {session},
                     '{ATTACHMENT}', 'libraries/{OWNER_LIBRARY}/uploads/{case}',
                     '{target_md5}', '{target_md5}', 't.pdf', 0, 0)"
        ));
        assert!(stored.is_err(), "{case}: {stored:?}");
    }
}

#[tokio::test]
async fn download_url_is_renewed_with_less_than_two_minutes_remaining() {
    let mut options = config();
    options.presign_ttl = Some(121);
    let server = Server::start(Services::shared().await, options)
        .await
        .expect("server starts");
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let original = signed_location(&server, ATTACHMENT, HELLO).await;
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_ne!(signed_location(&server, ATTACHMENT, HELLO).await, original);
}

#[tokio::test]
async fn attachment_view_url_is_reused_until_the_file_is_replaced() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let view_path = format!("{}/view/url", file_path(ATTACHMENT));
    let view_url = || async {
        let response = get(&api, &view_path, &owner()).await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        String::from_utf8(response.body).expect("signed URL")
    };

    let original = view_url().await;
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_eq!(view_url().await, original);

    store(
        &server,
        ATTACHMENT,
        Precondition::Replacing(&md5_hex(HELLO)),
        WORLD,
    )
    .await;
    let replacement = view_url().await;
    assert_ne!(replacement, original);
    let downloaded = api.url(Method::GET, &replacement).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{downloaded:?}");
    assert_eq!(downloaded.body, WORLD);
}

fn crc32(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(!0, |crc, &byte| {
        (0..8).fold(crc ^ u32::from(byte), |crc, _| {
            (crc >> 1) ^ (0xEDB8_8320 & (crc & 1).wrapping_neg())
        })
    })
}

fn stored_zip(name: &str, contents: &[u8]) -> Vec<u8> {
    let name_length = u16::try_from(name.len()).expect("short name").to_le_bytes();
    let size = u32::try_from(contents.len())
        .expect("small file")
        .to_le_bytes();
    let crc = crc32(contents).to_le_bytes();
    let fields = |zip: &mut Vec<u8>| {
        zip.extend([20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0]);
        zip.extend(crc);
        zip.extend(size);
        zip.extend(size);
        zip.extend(name_length);
        zip.extend([0, 0]);
    };
    let mut zip = vec![0x50, 0x4b, 0x03, 0x04];
    fields(&mut zip);
    zip.extend(name.as_bytes());
    zip.extend(contents);
    let directory = u32::try_from(zip.len()).expect("small zip");
    zip.extend([0x50, 0x4b, 0x01, 0x02, 20, 0]);
    fields(&mut zip);
    zip.extend([0; 12]);
    zip.extend(name.as_bytes());
    let directory_size = u32::try_from(zip.len()).expect("small zip") - directory;
    zip.extend([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 1, 0, 1, 0]);
    zip.extend(directory_size.to_le_bytes());
    zip.extend(directory.to_le_bytes());
    zip.extend([0, 0]);
    zip
}

#[tokio::test]
async fn zotero_zip_attachment_preserves_original_metadata_and_compressed_bytes() {
    const ZIPPED: &str = "ZIPATT22";
    let server = start().await;
    write_items(
        &server,
        &json!([{
            "key": ZIPPED,
            "itemType": "attachment",
            "linkMode": "imported_file",
            "contentType": "text/plain",
        }]),
    )
    .await;
    let original = b"compressed hello";
    let zip = stored_zip("zipped.txt", original);
    let original_md5 = md5_hex(original);
    let zip_md5 = md5_hex(&zip);
    let zip_size = zip.len().to_string();
    let form = |zip_md5: Option<&str>, zip_filename: Option<&str>| {
        let mut form = vec![
            ("md5", original_md5.clone()),
            ("filename", "zipped.txt".to_owned()),
            ("filesize", zip_size.clone()),
            ("mtime", "1700000000004".to_owned()),
        ];
        form.extend(zip_md5.map(|md5| ("zipMD5", md5.to_owned())));
        form.extend(zip_filename.map(|name| ("zipFilename", name.to_owned())));
        form
    };
    let send = |form: Vec<(&'static str, String)>| {
        let api = server.api();
        async move {
            let borrowed: Vec<(&str, &str)> = form
                .iter()
                .map(|(name, value)| (*name, value.as_str()))
                .collect();
            authorize(&api, ZIPPED, Precondition::New, &borrowed).await
        }
    };
    let authorized = send(form(Some(&zip_md5), Some("ZIPATT22.zip"))).await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let authorized = authorized.json();
    let content_type = authorized["contentType"].as_str().unwrap_or_default();
    assert!(
        content_type.starts_with("multipart/form-data; boundary="),
        "{authorized}"
    );
    for field in ["prefix", "suffix"] {
        let framing = authorized[field].as_str().unwrap_or_default();
        assert!(!framing.is_empty(), "{field}: {authorized}");
    }
    let url = authorized["url"].as_str().unwrap_or_default();
    assert_eq!(
        url.trim_end_matches('/'),
        storage_prefix(&server).await.trim_end_matches('/'),
        "{authorized}"
    );
    let corrupted = Upload::parse(&authorized);
    for (zip_md5, zip_filename) in [
        (Some(zip_md5.as_str()), None),
        (None, Some("ZIPATT22.zip")),
        (Some("not-a-zip-md5"), Some("ZIPATT22.zip")),
    ] {
        let refused = send(form(zip_md5, zip_filename)).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    }

    let server = restart(server).await;
    let api = server.api();
    let mut corrupt = zip.clone();
    corrupt[0] = b'X';
    let uploaded = corrupted.send(&api, &corrupt).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let refused = register(&api, ZIPPED, Precondition::New, &corrupted.key).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    let fields = form(Some(&zip_md5), Some("ZIPATT22.zip"));
    let fields: Vec<(&str, &str)> = fields
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let authorized = authorize(&api, ZIPPED, Precondition::New, &fields).await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(&api, &zip).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");

    let server = restart(server).await;
    let api = server.api();
    let registered = register(&api, ZIPPED, Precondition::New, &upload.key).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let redirect = get(&api, &file_path(ZIPPED), &owner()).await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{redirect:?}");
    assert_eq!(redirect.single("Zotero-File-MD5"), Ok(zip_md5.as_str()));
    assert_eq!(redirect.single("Zotero-File-Size"), Ok(zip_size.as_str()));
    assert_eq!(redirect.single("Zotero-File-Compressed"), Ok("Yes"));
    let location = redirect.single("Location").expect("signed URL").to_owned();
    let view = get(&api, &format!("{}/view/url", file_path(ZIPPED)), &owner()).await;
    assert_eq!(view.status, StatusCode::OK, "{view:?}");
    let view_url = String::from_utf8(view.body).expect("UTF-8 URL");
    for url in [location.as_str(), view_url.trim_end()] {
        assert_eq!(parameter(url, "response-content-type"), "application/zip");
        let object = api.url(Method::GET, url).send().await;
        assert_eq!(object.status, StatusCode::OK, "{object:?}");
        assert_eq!(object.single("Content-Type"), Ok("application/zip"));
        assert!(object.header("Content-Encoding").is_none(), "{object:?}");
        assert_eq!(object.body, zip, "{url}");
    }

    let item = get_json(&api, &PERSONAL.path(&format!("/items/{ZIPPED}")), &owner()).await;
    assert_eq!(
        item["links"]["enclosure"],
        json!({
            "href": format!("{}{}", server.public_url(), file_path(ZIPPED)),
            "type": "text/plain",
        }),
    );
    let data = listed_data(&api, ZIPPED).await;
    assert_eq!(data["md5"], original_md5.as_str(), "{data}");
    assert_eq!(data["filename"], "zipped.txt", "{data}");
    assert_eq!(
        server.sql(&format!(
            "select md5 || ':' || blob_md5 || ':' || compressed::text
             from file where library_id = {OWNER_LIBRARY} and item_key = '{ZIPPED}'"
        )),
        format!("{original_md5}:{zip_md5}:true")
    );
}

#[tokio::test]
async fn unregistered_replacement_cannot_change_the_live_attachment() {
    let server = start().await;
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let old_md5 = md5_hex(HELLO);
    let replacing = Precondition::Replacing(&old_md5);
    let api = server.api();
    let abandoned = authorize_upload(&api, ATTACHMENT, replacing, WORLD, "1700000000001").await;
    let attachment_rows = format!("library_id = {OWNER_LIBRARY} and item_key = '{ATTACHMENT}'");
    assert_eq!(
        server.sql(&format!(
            "select count(*) = 1 and bool_and(position('{}' in row_to_json(p)::text) = 0)
             from pending_uploads p where {attachment_rows} and state = 'authorized'",
            abandoned.key
        )),
        "t"
    );
    let leased = format!(
        "select string_agg(state || ':' || expires_at, ',')
         from pending_uploads where {attachment_rows}"
    );
    server.sql(&format!(
        "update pending_uploads
         set state = 'uploading', expires_at = clock_timestamp() + interval '1 minute'
         where {attachment_rows}"
    ));
    let claimed = server.sql(&leased);

    let server = restart(server).await;
    let api = server.api();
    assert_eq!(server.sql(&leased), claimed);
    let late = abandoned.send(&api, WORLD).await;
    assert_eq!(late.status, StatusCode::CREATED, "{late:?}");
    let registered = register(&api, ATTACHMENT, Precondition::Missing, &abandoned.key).await;
    assert_eq!(registered.status, StatusCode::BAD_REQUEST, "{registered:?}");
    assert_served(&server, ATTACHMENT, HELLO).await;

    let replacement = authorize_upload(&api, ATTACHMENT, replacing, WORLD, "1700000000001").await;
    let uploaded = replacement.send(&api, WORLD).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    assert_served(&server, ATTACHMENT, HELLO).await;

    let server = restart(server).await;
    let api = server.api();
    assert_served(&server, ATTACHMENT, HELLO).await;
    let displaced = server.sql(&format!(
        "select blob_key from file where {attachment_rows}"
    ));
    let registered = register(&api, ATTACHMENT, replacing, &replacement.key).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    assert_eq!(
        server.sql(&format!(
            "select string_agg(state, ',') from pending_uploads where {attachment_rows}"
        )),
        "uploading"
    );
    assert_served(&server, ATTACHMENT, WORLD).await;
    assert_eq!(
        server.sql(&format!(
            "select string_agg((state = 'queued' and not_before > clock_timestamp())::text, ',')
             from blob_retirements where blob_key = '{displaced}'"
        )),
        "true"
    );
    assert!(server.bucket().contains(&displaced).await, "{displaced}");
}

#[tokio::test]
async fn expired_upload_candidates_are_deleted_before_their_rows() {
    let server = start().await;
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let live_md5 = md5_hex(HELLO);
    let api = server.api();
    let expired = authorize_upload(
        &api,
        ATTACHMENT,
        Precondition::Replacing(&live_md5),
        b"trash",
        "1700000000002",
    )
    .await;
    let uploaded = expired.send(&api, b"trash").await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let uploaded_rows = format!(
        "library_id = {OWNER_LIBRARY} and item_key = '{ATTACHMENT}' and state = 'authorized'"
    );
    let expired_blob = format!(
        "{}.post",
        server.sql(&format!(
            "select blob_key from pending_uploads where {uploaded_rows}"
        ))
    );
    assert!(
        server.bucket().contains(&expired_blob).await,
        "{expired_blob}"
    );
    server.sql(&format!(
        "update pending_uploads
         set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
         where {uploaded_rows}"
    ));

    let server = restart(server).await;
    assert_eq!(pending_count(&server, "true"), "0");
    assert!(
        !server.bucket().contains(&expired_blob).await,
        "{expired_blob}"
    );
    assert_served(&server, ATTACHMENT, HELLO).await;

    server.sql(&format!(
        "insert into pending_uploads (
           token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
           item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
           created_at, expires_at)
         select decode(lpad(to_hex(i), 64, '0'), 'hex'), {OWNER_LIBRARY},
                decode(repeat('00', 32), 'hex'), {OWNER},
                'GC' || lpad(i::text, 6, '0'),
                'libraries/{OWNER_LIBRARY}/uploads/gc-' || i,
                '00000000000000000000000000000000',
                '00000000000000000000000000000000', 'gc', 0, 0,
                now() - interval '2 hours', now() - interval '1 hour'
         from generate_series(1, 33) as i"
    ));
    assert_eq!(pending_count(&server, "true"), "33");
    let server = restart(server).await;
    assert_eq!(pending_count(&server, "true"), "0");
}

#[tokio::test]
async fn serial_replacements_compare_and_swap_the_registered_md5() {
    let server = start().await;
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, WORLD).await;
    let world_md5 = md5_hex(WORLD);
    let replacing = Precondition::Replacing(&world_md5);
    let api = server.api();
    let before = current(&server);
    let first = authorize_upload(&api, ATTACHMENT, replacing, b"first", "1700000000002").await;
    let other = authorize_upload(&api, ATTACHMENT, replacing, b"other", "1700000000003").await;
    for (upload, payload) in [(&first, b"first"), (&other, b"other")] {
        let uploaded = upload.send(&api, payload).await;
        assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    }

    let registered = register(&api, ATTACHMENT, replacing, &first.key).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let after = LibraryVersion::new(before.get() + 1);
    assert_eq!(registered.version(), Ok(after));
    assert_eq!(current(&server), after);

    let stale = register(&api, ATTACHMENT, replacing, &other.key).await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(stale.version(), Ok(after));
    assert_eq!(current(&server), after);
    for upload in [&other, &first] {
        let spent = register(&api, ATTACHMENT, replacing, &upload.key).await;
        assert_eq!(spent.status, StatusCode::BAD_REQUEST, "{spent:?}");
        assert_eq!(current(&server), after);
    }
    assert_served(&server, ATTACHMENT, b"first").await;
    let data = listed_data(&api, ATTACHMENT).await;
    assert_eq!(data["md5"], md5_hex(b"first").as_str(), "{data}");
    assert_eq!(data["version"], after.get(), "{data}");
}

#[tokio::test]
async fn replacement_accepts_a_quoted_md5_etag() {
    let server = start().await;
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, WORLD).await;
    let quoted = format!("\"{}\"", md5_hex(WORLD));
    let replacing = Precondition::Replacing(&quoted);
    store(&server, ATTACHMENT, replacing, b"replacement").await;
    assert_served(&server, ATTACHMENT, b"replacement").await;
}

#[tokio::test]
async fn file_endpoint_rejects_missing_preconditions_bad_hashes_and_keys() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    let no_precondition = authorize(
        &api,
        ATTACHMENT,
        Precondition::Missing,
        &[
            ("md5", "deadbeef"),
            ("filename", "t.pdf"),
            ("filesize", "5"),
            ("mtime", "1"),
        ],
    )
    .await;
    assert_eq!(
        no_precondition.status,
        StatusCode::PRECONDITION_REQUIRED,
        "{no_precondition:?}"
    );
    assert_eq!(pending_count(&server, "true"), "0");

    let md5 = md5_hex(HELLO);
    let size = HELLO.len().to_string();
    let oversized = (256 * 1024 * 1024 + 1).to_string();
    for (form, status) in [
        (vec![("md5", md5.as_str())], StatusCode::BAD_REQUEST),
        (
            vec![("md5", md5.as_str()), ("filesize", "five")],
            StatusCode::BAD_REQUEST,
        ),
        (
            vec![("md5", md5.as_str()), ("filesize", oversized.as_str())],
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
        (
            vec![("md5", "deadbeef"), ("filesize", size.as_str())],
            StatusCode::BAD_REQUEST,
        ),
        (
            vec![
                ("md5", md5.as_str()),
                ("filesize", size.as_str()),
                ("zip", "1"),
            ],
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let refused = authorize(&api, ATTACHMENT, Precondition::New, &form).await;
        assert_eq!(refused.status, status, "{form:?}: {refused:?}");
    }
    assert_eq!(pending_count(&server, "true"), "0");

    create_attachment(&server, "BADHASH2").await;
    let zero = "00000000000000000000000000000000";
    let size = HELLO.len().to_string();
    let authorized = authorize(
        &api,
        "BADHASH2",
        Precondition::New,
        &[
            ("md5", zero),
            ("filename", "b"),
            ("filesize", &size),
            ("mtime", "1"),
        ],
    )
    .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let mismatched = upload.send(&api, HELLO).await;
    assert_eq!(mismatched.status, StatusCode::CREATED, "{mismatched:?}");
    let registered = register(&api, "BADHASH2", Precondition::New, &upload.key).await;
    assert_eq!(registered.status, StatusCode::BAD_REQUEST, "{registered:?}");

    create_attachment(&server, "NQUPLQAD").await;
    let upload = authorize_upload(&api, "NQUPLQAD", Precondition::New, HELLO, "1").await;
    let registered = register(&api, "NQUPLQAD", Precondition::New, &upload.key).await;
    assert_eq!(registered.status, StatusCode::BAD_REQUEST, "{registered:?}");

    for item in ["BADHASH2", "NQUPLQAD"] {
        let file = get(&api, &file_path(item), &owner()).await;
        assert_eq!(file.status, StatusCode::NOT_FOUND, "{item}: {file:?}");
    }
    assert_eq!(server.sql("select count(*) from file"), "0");

    let malformed = authorize(
        &api,
        "bad..key",
        Precondition::New,
        &[
            ("md5", "x"),
            ("filename", "t"),
            ("filesize", "1"),
            ("mtime", "1"),
        ],
    )
    .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST, "{malformed:?}");
}

#[tokio::test]
async fn full_text_content_uploads_lists_versions_and_honors_access() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let batch_path = PERSONAL.path("/fulltext");
    let item_path = PERSONAL.path(&format!("/items/{ATTACHMENT}/fulltext"));
    let versions_path = PERSONAL.path("/fulltext?format=versions&since=0");

    let before = current(&server);
    let submitted = json!([{
        "key": ATTACHMENT,
        "content": "hello world",
        "indexedChars": 11,
        "totalChars": 11,
        "indexedPages": 1,
        "totalPages": 1,
    }]);
    let written = api
        .post(&batch_path)
        .key(&owner())
        .unmodified_since(before)
        .json(&submitted)
        .send()
        .await;
    assert_eq!(written.status, StatusCode::OK, "{written:?}");
    assert_eq!(
        written.json(),
        json!({
            "successful": {"0": {"key": ATTACHMENT}},
            "success": {"0": ATTACHMENT},
            "unchanged": {},
            "failed": {},
        })
    );
    let version = LibraryVersion::new(before.get() + 1);
    assert_eq!(current(&server), version);
    assert_eq!(written.version(), Ok(version));
    let versions = get_json(&api, &versions_path, &owner()).await;
    assert_eq!(versions, json!({ATTACHMENT: version.get()}));
    let stored = get(&api, &item_path, &owner()).await;
    assert_eq!(stored.status, StatusCode::OK, "{stored:?}");
    assert_eq!(stored.version(), Ok(version));
    let text = stored.json();
    assert_eq!(text["content"], "hello world", "{text}");
    assert_eq!(text["totalPages"], 1, "{text}");

    let put = |key: ApiToken, body: Value| {
        let api = server.api();
        let item_path = item_path.clone();
        async move {
            api.request(Method::PUT, &item_path)
                .key(&key)
                .json(&body)
                .send()
                .await
        }
    };
    let unchanged =
        |server: &Server| (current(server), server.sql("select count(*) from fulltext"));
    let snapshot = unchanged(&server);
    let denied = put(reader(), json!({})).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    assert_eq!(unchanged(&server), snapshot);
    assert_eq!(
        get(&api, &file_path(ATTACHMENT), &owner()).await.status,
        StatusCode::FOUND
    );
    let replacement = json!({"content": "hello world", "indexedPages": 1, "totalPages": 1});
    let replaced = put(owner(), replacement.clone()).await;
    assert_eq!(replaced.status, StatusCode::NO_CONTENT, "{replaced:?}");
    assert_eq!(get_json(&api, &item_path, &reader()).await, replacement);

    let snapshot = (current(&server), get_json(&api, &item_path, &owner()).await);
    let overwrite = json!([{"key": ATTACHMENT, "content": "x"}]);
    for (key, guard, status) in [
        (reader(), snapshot.0, StatusCode::FORBIDDEN),
        (
            owner(),
            LibraryVersion::new(0),
            StatusCode::PRECONDITION_FAILED,
        ),
    ] {
        let refused = api
            .post(&batch_path)
            .key(&key)
            .unmodified_since(guard)
            .json(&overwrite)
            .send()
            .await;
        assert_eq!(refused.status, status, "{refused:?}");
        assert_eq!(
            (current(&server), get_json(&api, &item_path, &owner()).await),
            snapshot
        );
    }
}

#[tokio::test]
async fn group_enclosures_and_browser_attachment_urls_follow_the_current_read_grant() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let key = &listing.key;
    let group = Scope::PrivateGroup;
    let items = group.library().path("/items");
    let item = format!("{items}/GRPFILE2");
    let file = format!("{item}/file");
    let view = format!("{file}/view/url");
    let reads = [
        item.clone(),
        format!("{items}?itemKey=GRPFILE2"),
        format!("{items}/top?itemKey=GRPFILE2"),
    ];
    let attachment = json!([{"key": "GRPFILE2", "itemType": "attachment",
                             "linkMode": "imported_file", "contentType": "text/*"}]);
    let created = api
        .post(&items)
        .key(key)
        .unmodified_since(server.library_version(group.id()))
        .json(&attachment)
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    let report = WriteReport::parse(&attachment, &created)
        .unwrap_or_else(|error| panic!("{error}: {created:?}"));
    assert!(
        matches!(report.outcomes[..], [Outcome::Changed { .. }]),
        "{report:?}"
    );

    let read_attachment = || async {
        let mut entries = Vec::new();
        for path in &reads {
            let payload = get_json(&api, path, key).await;
            let entry = match payload {
                Value::Array(list) => {
                    let [entry] = &list[..] else {
                        panic!("{path}: {list:?}");
                    };
                    entry.clone()
                }
                entry => entry,
            };
            assert_eq!(entry["key"], "GRPFILE2", "{path}: {entry}");
            entries.push(entry);
        }
        entries
    };
    for entry in read_attachment().await {
        assert!(entry["links"].get("enclosure").is_none(), "{entry}");
    }

    let md5 = md5_hex(HELLO);
    let authorized = api
        .post(&file)
        .key(key)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", md5.as_str()),
            ("filename", "group.txt"),
            ("filesize", "5"),
            ("mtime", "9"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(&api, HELLO).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let registered = api
        .post(&file)
        .key(key)
        .form(&[("upload", upload.key.as_str())])
        .send()
        .await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let signed = get(&api, &view, key).await;
    assert_eq!(signed.status, StatusCode::OK, "{signed:?}");
    let signed = String::from_utf8(signed.body)
        .expect("UTF-8 URL")
        .trim_end()
        .to_owned();
    assert_eq!(
        parameter(&signed, "response-content-type"),
        "application/octet-stream"
    );
    let download = || async {
        let response = api.url(Method::GET, &signed).send().await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        assert_eq!(
            response.single("Content-Type"),
            Ok("application/octet-stream")
        );
        assert_eq!(response.body, HELLO);
    };
    download().await;
    let head = api.request(Method::HEAD, &file).key(key).send().await;
    assert_eq!(head.status, StatusCode::FOUND, "{head:?}");
    let url = head.single("Location").expect("group HEAD location");
    let metadata = api.url(Method::HEAD, url).send().await;
    assert_eq!(metadata.status, StatusCode::OK, "{metadata:?}");
    assert_eq!(metadata.single("Content-Length"), Ok("5"));
    assert_eq!(
        metadata.single("Content-Type"),
        Ok("application/octet-stream")
    );
    assert!(metadata.body.is_empty());
    let enclosure = json!({
        "href": format!("{}{file}", server.public_url()),
        "title": "group.txt",
        "length": 5,
        "type": "text/*",
    });
    let registered = read_attachment().await;
    for entry in &registered {
        assert_eq!(entry["links"]["enclosure"], enclosure, "{entry}");
    }
    let mut top: Vec<&str> = registered[2]
        .as_object()
        .expect("top entry")
        .keys()
        .map(String::as_str)
        .collect();
    top.sort_unstable();
    assert_eq!(top, ["data", "key", "links", "version"]);

    let grant = format!("where api_key_id = {LISTING_KEY_ID} and group_id = {GROUP}");
    server.sql(&format!(
        "update api_key_user_permissions set files = false where api_key_id = {LISTING_KEY_ID};
         update api_key_group_permissions set write = false {grant}"
    ));
    assert_eq!(read_attachment().await, registered);
    assert_eq!(get(&api, &file, key).await.status, StatusCode::FOUND);
    assert_eq!(get(&api, &view, key).await.status, StatusCode::OK);
    server.sql(&format!(
        "update api_key_group_permissions set library = false {grant}"
    ));
    assert_eq!(get(&api, &view, key).await.status, StatusCode::FORBIDDEN);
    let head = api.request(Method::HEAD, &view).key(key).send().await;
    assert_eq!(head.status, StatusCode::FORBIDDEN, "{head:?}");
    let head = api.request(Method::HEAD, &file).key(key).send().await;
    assert_eq!(head.status, StatusCode::FORBIDDEN, "{head:?}");
    assert!(head.header("Location").is_none());
    assert_eq!(get(&api, &file, key).await.status, StatusCode::FORBIDDEN);
    for path in &reads {
        assert_eq!(
            get(&api, path, key).await.status,
            StatusCode::FORBIDDEN,
            "{path}"
        );
    }
    download().await;
}

async fn check_web_zip_guards(post: impl Fn() -> Request, fields: &[(&str, &str)], md5: &str) {
    let fresh = || Precondition::New.apply(post());
    let unguarded = post().form(fields).send().await;
    assert_eq!(unguarded.status, StatusCode::PRECONDITION_REQUIRED);
    for invalid in [
        post().header("If-None-Match", "wrong"),
        fresh().header("If-Match", md5),
        fresh().header("If-None-Match", "*"),
    ] {
        let denied = invalid.form(fields).send().await;
        assert_eq!(denied.status, StatusCode::BAD_REQUEST, "{denied:?}");
    }
    for name in ["zipFilename", "zipMD5"] {
        let mut partial = fields.to_vec();
        partial.retain(|&(key, _)| key != name);
        let denial = fresh().form(&partial).send().await;
        assert_eq!(denial.status, StatusCode::BAD_REQUEST);
    }
    for name in ["md5", "zipMD5"] {
        let mut malformed = fields.to_vec();
        malformed.iter_mut().find(|pair| pair.0 == name).unwrap().1 = "bad digest";
        let denial = fresh().form(&malformed).send().await;
        assert_eq!(denial.status, StatusCode::BAD_REQUEST);
    }
}

async fn stage_web_zip(
    api: &Api,
    request: Request,
    fields: &[(&str, &str)],
    bytes: &[u8],
) -> String {
    let authorized = request.form(fields).send().await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    assert_eq!(upload.send(api, bytes).await.status, StatusCode::CREATED);
    upload.key
}

#[tokio::test]
async fn a_web_session_can_copy_compressed_attachments_into_either_library() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = crate::support::login::web_session(&api, &origin).await;
    let (other_cookies, other_csrf) = crate::support::login::web_session(&api, &origin).await;
    let web = |request: Request| {
        request
            .header("Cookie", &cookies)
            .header("Origin", &origin)
            .header("X-Xotero-CSRF", &csrf)
    };
    for scope in Scope::BOTH {
        let items = scope.library().path("/items");
        let created = api
            .post(&items)
            .key(&listing.key)
            .json(&json!([{
                "key": "ZIPWEB22",
                "version": 0,
                "itemType": "attachment",
                "linkMode": "imported_file",
                "filename": "source.txt",
                "contentType": "text/plain"
            }]))
            .send()
            .await;
        assert_eq!(created.status, StatusCode::OK, "{created:?}");
        assert_eq!(
            created.json()["successful"]["0"]["key"],
            "ZIPWEB22",
            "{}",
            created.json()
        );
        let item = format!("/xotero/web/api{items}/ZIPWEB22");
        let path = format!("{item}/file");
        let source = scope.library().path("/source");
        let md5 = md5_hex(source.as_bytes());
        let archive = stored_zip("source.txt", source.as_bytes());
        let archive_md5 = md5_hex(&archive);
        let size = archive.len().to_string();
        let upload_fields = |digest| {
            [
                ("md5", digest),
                ("filename", "source.txt"),
                ("mtime", MTIME),
                ("filesize", size.as_str()),
                ("zipFilename", "ZIPWEB22.zip"),
                ("zipMD5", archive_md5.as_str()),
            ]
        };
        let fields = upload_fields(md5.as_str());
        let post = || web(api.post(&path));
        let fresh = || Precondition::New.apply(post());
        let version = server.library_version(scope.id());
        let pending = pending_count(server, "true");
        check_web_zip_guards(post, &fields, &md5).await;
        assert_eq!(pending_count(server, "true"), pending);
        assert_eq!(server.library_version(scope.id()), version);

        let mut damaged = archive.clone();
        damaged[0] = b'X';
        let corrupt = stage_web_zip(&api, fresh(), &fields, &damaged).await;
        let register = |token: &str| post().form(&[("upload", token)]);
        let rejected = register(&corrupt).send().await;
        assert_eq!(rejected.status, StatusCode::BAD_REQUEST);
        assert_eq!(server.library_version(scope.id()), version);

        let token = stage_web_zip(&api, fresh(), &fields, &archive).await;
        let concurrent = stage_web_zip(&api, fresh(), &fields, &archive).await;
        let other = api
            .post(&path)
            .header("Cookie", &other_cookies)
            .header("Origin", &origin)
            .header("X-Xotero-CSRF", &other_csrf)
            .form(&[("upload", &token)])
            .send()
            .await;
        assert_eq!(other.status, StatusCode::FORBIDDEN, "{other:?}");
        if matches!(scope, Scope::PrivateGroup) {
            server.sql(&format!(
                "update groups set file_editing='none' where id={GROUP}"
            ));
            let denied = register(&token).send().await;
            assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
            assert_eq!(
                fresh().form(&fields).send().await.status,
                StatusCode::FORBIDDEN
            );
            server.sql(&format!(
                "update groups set file_editing='members' where id={GROUP}"
            ));
        }
        assert_eq!(server.library_version(scope.id()), version);

        let saved = register(&token).send().await;
        assert_eq!(saved.status, StatusCode::NO_CONTENT, "{saved:?}");
        let updated = LibraryVersion::new(version.get() + 1);
        assert_eq!(saved.version(), Ok(updated));
        assert_eq!(server.library_version(scope.id()), updated);
        let late = register(&concurrent).send().await;
        assert_eq!(late.status, StatusCode::PRECONDITION_FAILED);
        assert_eq!(late.version(), Ok(updated));

        let get = |url: &str| api.get(url).header("Cookie", &cookies);
        let stored = get(&item).send().await.json();
        assert_eq!(stored["data"]["md5"], md5);
        assert_eq!(stored["data"]["filename"], "source.txt");
        assert!(stored["links"]["enclosure"].get("length").is_none());
        let view = get(&format!("{path}/view/url")).send().await;
        assert_eq!(view.status, StatusCode::OK);
        let url = String::from_utf8(view.body).unwrap();
        let download = api.url(Method::GET, url.trim_end()).send().await;
        assert_eq!(download.status, StatusCode::OK);
        assert_eq!(download.single("Content-Type"), Ok("application/zip"));
        assert_eq!(download.body, archive);

        let other_md5 = md5_hex(b"different");
        let changed = upload_fields(other_md5.as_str());
        assert_eq!(
            fresh().form(&changed).send().await.status,
            StatusCode::PRECONDITION_FAILED
        );
        let again = fresh().form(&fields).send().await;
        assert_eq!(again.status, StatusCode::OK);
        assert_eq!(again.json(), json!({"exists": 1}));
        for replacement in [&fields, &changed] {
            let replace = Precondition::Replacing(&md5)
                .apply(post())
                .form(replacement)
                .send()
                .await;
            assert_eq!(replace.status, StatusCode::BAD_REQUEST);
        }
        assert_eq!(server.library_version(scope.id()), updated);
        assert_eq!(get(&item).send().await.json(), stored);
    }
}

#[tokio::test]
async fn parent_links_choose_a_registered_attachment_in_the_same_library() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    for scope in Scope::BOTH {
        let library = scope.library();
        let lid = scope.id();
        let root = library.path("/items/BKFILE22");
        let key = &listing.key;
        server.sql(&format!(r#"
            insert into object (library_id, kind, key, version, data) values
            ({lid},'item','BKFILE22',1,'{{"key": "BKFILE22", "version": 1, "itemType": "book", "url": "https://example.test/page", "inPublications": true}}');
            insert into object (library_id, kind, key, version, data)
            select {lid}, 'item', key, 1, jsonb_strip_nulls(jsonb_build_object(
                'key',key,'version',1,'itemType','attachment','parentItem','BKFILE22',
                'linkMode',mode,'contentType',mime,'url',url,'dateAdded',added,'inPublications',published))
            from (values
                ('BFLINK22','linked_url','application/pdf','https://example.test/page','2001-01-01T00:00:00Z',true),
                ('BFTEXT22','imported_file','text/plain','https://example.test/page','2001-01-02T00:00:00Z',true),
                ('BFPDF222','imported_file','application/pdf',null,'2001-01-03T00:00:00Z',true),
                ('BFZIP222','imported_url','application/pdf','https://example.test/page','2001-01-04T00:00:00Z',false)
            ) children(key,mode,mime,url,added,published);
            insert into file (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
            select {lid},key,md5(key),md5(key),key,7,1,1,key||'-{lid}'
            from object where library_id={lid} and kind='item' and key in ('BFTEXT22','BFPDF222');
        "#));
        let parent = get_json(&api, &root, key).await;
        assert_eq!(parent["meta"]["numChildren"], 4);
        assert!(parent["links"].get("attachment").is_none());
        server.sql(&format!("insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key,compressed)
            values ({lid},'BFZIP222',md5('pdf'),md5('archive'),'second.pdf',9,2,1,'archive-{lid}',true)"));
        let link = |child: &str| {
            json!({
                "href": format!("{}{}",server.public_url(),library.path(&format!("/items/{child}"))),
                "type": "application/json",
                "attachmentType": "application/pdf"
            })
        };
        let expected = link("BFZIP222");
        assert_eq!(
            get_json(&api, &root, key).await["links"]["attachment"],
            expected
        );
        for path in [
            "/items?itemKey=BKFILE22",
            "/items/top?itemKey=BKFILE22&limit=5",
        ] {
            assert_eq!(
                get_json(&api, &library.path(path), key).await[0]["links"]["attachment"],
                expected
            );
        }
        let legacy = get_json(&api, &library.path("/items/top?itemKey=BKFILE22"), key).await;
        assert!(legacy[0].get("links").is_none());
        let mut pdf = link("BFPDF222");
        pdf["attachmentSize"] = 7.into();
        if matches!(scope, Scope::Personal) {
            let page = get_json(
                &api,
                &library.path("/publications/items?itemKey=BKFILE22"),
                key,
            )
            .await;
            assert_eq!(page[0]["meta"]["numChildren"], 3);
            assert_eq!(page[0]["links"]["attachment"], pdf);
            server.sql(&format!(
                "update api_key_user_permissions set files=false where api_key_id={LISTING_KEY_ID}"
            ));
            let denied = get_json(&api, &root, key).await;
            assert_eq!(denied["meta"]["numChildren"], 4);
            assert!(denied["links"].get("attachment").is_none());
            let page = get_json(
                &api,
                &library.path("/publications/items?itemKey=BKFILE22"),
                key,
            )
            .await;
            assert!(page[0]["links"].get("attachment").is_none());
            server.sql(&format!(
                "update api_key_user_permissions set files=true where api_key_id={LISTING_KEY_ID}"
            ));
        } else {
            server.sql(&format!(
                "update api_key_user_permissions set files=false where api_key_id={LISTING_KEY_ID};
                 update api_key_group_permissions set write=false where api_key_id={LISTING_KEY_ID} and group_id={GROUP}"
            ));
            assert_eq!(
                get_json(&api, &root, key).await["links"]["attachment"],
                expected
            );
        }
        server.sql(&format!(
            r#"
            update object set data=data || '{{"url": "https://example.test/other"}}'
            where library_id={lid} and kind='item' and key='BFZIP222';
        "#
        ));
        assert_eq!(
            get_json(&api, &root, key).await["links"]["attachment"],
            expected
        );
        server.sql(&format!(
            r#"
            update object set data=data || '{{"url": "https://example.test/other"}}'
            where library_id={lid} and kind='item' and key='BFPDF222';
            update object set data=data || '{{"url": "https://example.test/PAGE"}}'
            where library_id={lid} and kind='item' and key='BFZIP222';
        "#
        ));
        assert_eq!(
            get_json(&api, &root, key).await["links"]["attachment"],
            expected
        );
        server.sql(&format!("update object set data=data||'{{\"deleted\":1}}' where library_id={lid} and kind='item' and key='BFZIP222'"));
        assert_eq!(get_json(&api, &root, key).await["links"]["attachment"], pdf);
        server.sql(&format!(
            r#"
            update object set data=data || '{{"contentType": "APPLICATION/PDF"}}'
            where library_id={lid} and kind='item' and key='BFPDF222';
        "#
        ));
        pdf["attachmentType"] = "APPLICATION/PDF".into();
        assert_eq!(get_json(&api, &root, key).await["links"]["attachment"], pdf);
        server.sql(&format!(
            r#"
            update object set data=data-'url'
            where library_id={lid} and kind='item' and key='BKFILE22';
            update object set data=data-'contentType'
            where library_id={lid} and kind='item' and key='BFTEXT22';
            update object set data=data || '{{"contentType": "image/png"}}'
            where library_id={lid} and kind='item' and key='BFPDF222';
        "#
        ));
        let mut oldest = link("BFTEXT22");
        oldest["attachmentSize"] = 7.into();
        oldest.as_object_mut().unwrap().remove("attachmentType");
        assert_eq!(
            get_json(&api, &root, key).await["links"]["attachment"],
            oldest
        );
        server.sql(&format!(
            r#"
            update object set data=data || '{{"dateAdded": "2001-01-02T00:00:00Z"}}'
            where library_id={lid} and kind='item' and key='BFPDF222';
        "#
        ));
        pdf["attachmentType"] = "image/png".into();
        assert_eq!(get_json(&api, &root, key).await["links"]["attachment"], pdf);
        server.sql(&format!(
            "update file set filesize=0 where library_id={lid} and item_key='BFPDF222'"
        ));
        pdf.as_object_mut().unwrap().remove("attachmentSize");
        assert_eq!(get_json(&api, &root, key).await["links"]["attachment"], pdf);

        server.sql(&format!(
            r#"
            insert into object (library_id, kind, key, version, data)
            values ({lid},'item','BKPLUS22',1,'{{"key":"BKPLUS22","version":1,"itemType":"book"}}');
            update object set data=data || '{{"parentItem":"BKPLUS22"}}'
            where library_id={lid} and kind='item' and key='BFTEXT22';
        "#
        ));
        let page = get_json(&api, &library.path("/items?itemKey=BKFILE22,BKPLUS22"), key).await;
        let books = page.as_array().unwrap();
        assert_eq!(books.len(), 2);
        for (parent_key, attachment) in [("BKFILE22", pdf), ("BKPLUS22", oldest)] {
            let book = books.iter().find(|item| item["key"] == parent_key).unwrap();
            assert_eq!(book["links"]["attachment"], attachment, "{parent_key}");
        }
    }
}

#[tokio::test]
async fn a_session_renames_a_stored_attachment_without_a_new_upload() {
    let server = start().await;
    let api = server.api();
    create_attachment(&server, ATTACHMENT).await;
    store(&server, ATTACHMENT, Precondition::New, HELLO).await;
    let session = password_session(&server, OWNER_USERNAME).await;
    let path = file_path(ATTACHMENT);
    let md5 = md5_hex(HELLO);
    let size = HELLO.len().to_string();
    let rename = |md5: &str, filename: &str, size: &str, mtime: &str| {
        api.post(&path).header("If-Match", md5).form(&[
            ("md5", md5),
            ("filename", filename),
            ("filesize", size),
            ("mtime", mtime),
        ])
    };

    let stored = current(&server);
    let keyed = rename(&md5, "renamed.pdf", &size, "1700000000001")
        .key(&owner())
        .send()
        .await;
    assert_eq!(keyed.status, StatusCode::OK, "{keyed:?}");
    assert!(keyed.json().get("exists").is_none(), "{keyed:?}");
    assert!(keyed.json()["uploadKey"].is_string(), "{keyed:?}");
    assert_eq!(current(&server), stored);
    assert_eq!(listed_data(&api, ATTACHMENT).await["filename"], "t.pdf");

    let pending = pending_count(&server, "true");
    let renamed = rename(&md5, "renamed.pdf", &size, "1700000000001")
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(renamed.status, StatusCode::OK, "{renamed:?}");
    assert_eq!(renamed.json(), json!({"exists": 1}));
    let version = LibraryVersion::new(stored.get() + 1);
    assert_eq!(renamed.version(), Ok(version));
    assert_eq!(current(&server), version);
    let data = listed_data(&api, ATTACHMENT).await;
    assert_eq!(data["filename"], "renamed.pdf", "{data}");
    assert_eq!(data["md5"], md5.as_str(), "{data}");
    assert_eq!(data["mtime"], 1_700_000_000_001_i64, "{data}");
    assert_eq!(pending_count(&server, "true"), pending);

    let stale_md5 = "0".repeat(32);
    let stale = rename(&stale_md5, "unwanted.pdf", &size, "1700000000002")
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(stale.version(), Ok(version));
    let wrong_size = rename(&md5, "unwanted.pdf", "4", "1700000000002")
        .bearer(&session.access)
        .send()
        .await;
    assert_eq!(wrong_size.status, StatusCode::BAD_REQUEST, "{wrong_size:?}");
    let repeated = rename(&md5, "renamed.pdf", &size, "1700000000002")
        .key(&session.access)
        .send()
        .await;
    assert_eq!(repeated.status, StatusCode::OK, "{repeated:?}");
    assert_eq!(repeated.json(), json!({"exists": 1}));
    assert_eq!(repeated.version(), Ok(version));
    assert_eq!(current(&server), version);
    assert_eq!(pending_count(&server, "true"), pending);
    assert_served(&server, ATTACHMENT, HELLO).await;
}
