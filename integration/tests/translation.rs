use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::support::api::Response;
use crate::support::ids::ApiToken;
use crate::support::seed::{self, personal_library, KeyAuth, BOB_LIBRARY, GROUP_LIBRARY};
use crate::support::server::{DatabasePoolLimits, Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::password_session;
use crate::support::sync::{create, id, tag, trash, Desk};
use crate::support::translator::{answer, json as answered, Asked, Fake, Reply};

const LOOKUP: &str = "XOTERO_TRANSLATION_LOOKUP_SOCKET";
const FILES: &str = "XOTERO_TRANSLATION_FILES_SOCKET";
const TIME: &str = "XOTERO_TRANSLATION_TIMEOUT_SECONDS";
const DOI: &str = "10.1234/example.5678";

struct Rig {
    server: Server<'static>,
    keys: KeyAuth,
    alice: ApiToken,
}

async fn rig(environment: Vec<(&'static str, String)>) -> Rig {
    let mut config = ServerConfig::new();
    config.environment = environment;
    start(config).await
}

async fn start(config: ServerConfig) -> Rig {
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let keys = seed::key_auth(&server);
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    Rig {
        server,
        keys,
        alice,
    }
}

async fn fake(reply: impl Fn(&Asked) -> Reply + Send + Sync + 'static) -> Fake {
    Fake::start(Services::shared().await, reply)
}

async fn looked_up(rig: &Rig, identifier: &str) -> Response {
    rig.server
        .api()
        .post("/v1/lookup")
        .bearer(&rig.alice)
        .json(&json!({ "identifier": identifier }))
        .send()
        .await
}

fn refused(response: &Response, rule: &str) {
    assert_eq!(response.status, StatusCode::BAD_GATEWAY, "{response:?}");
    assert_eq!(
        response.json(),
        json!({"code": "translation_refused", "rule": rule})
    );
}

fn article() -> Value {
    json!([
        {
            "key": "AAAA1111",
            "version": 0,
            "itemType": "journalArticle",
            "creators": [
                {"firstName": "Jane", "lastName": "Doe", "creatorType": "author"},
                {"name": "Example Consortium", "creatorType": "author"}
            ],
            "tags": [{"tag": "first tag", "type": 1}],
            "title": "A made-up title",
            "DOI": DOI,
            "libraryCatalog": "Example",
            "publicationTitle": "Journal of Examples"
        },
        {"itemType": "note", "parentItem": "AAAA1111", "note": "<p>A note</p>"}
    ])
}

fn article_values() -> Value {
    json!({
        "type": "article",
        "title": "A made-up title",
        "DOI": DOI,
        "publication": "Journal of Examples",
        "creators": [
            {"role": "author", "family": "Doe", "given": "Jane"},
            {"role": "author", "name": "Example Consortium"}
        ]
    })
}

fn carries_no_credential(asked: &Asked, rig: &Rig) {
    let mut names: Vec<&str> = asked
        .headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect();
    names.sort_unstable();
    assert_eq!(names, ["accept", "content-length", "content-type", "host"]);
    let whole = format!("{} {:?} {}", asked.line, asked.headers, asked.text());
    for key in [&rig.keys.owner.token, &rig.keys.bob_full.token, &rig.alice] {
        assert!(!whole.contains(key.as_str()), "{whole}");
    }
}

#[tokio::test]
async fn a_lookup_sends_the_identifier_alone_and_returns_values_that_a_creation_takes() {
    let lookups = fake(|_| answered(&article())).await;
    let files = fake(|_| answered(&json!([]))).await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (FILES, files.socket())]).await;

    let response = looked_up(&rig, DOI).await;

    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let found = response.json();
    assert_eq!(
        found,
        json!({"items": [{
            "values": article_values(),
            "tags": ["first tag"],
            "notes": ["<p>A note</p>"]
        }]})
    );
    let asked = lookups.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].line, "POST /search HTTP/1.1");
    assert_eq!(asked[0].header("content-type"), Some("text/plain"));
    assert_eq!(asked[0].text(), DOI);
    carries_no_credential(&asked[0], &rig);
    assert!(files.asked().is_empty());

    let library = personal_library(&rig.server, rig.server.owner());
    let desk = Desk::open(&rig.server, &rig.keys.owner.token, &library).await;
    let (made, item) = (id(), id());
    let values = found["items"][0]["values"].clone();
    let outcome = desk.one(create(&made, "item", &item, None, values)).await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
}

#[tokio::test]
async fn an_identifier_that_is_an_address_is_refused_before_a_request_leaves() {
    let lookups = fake(|_| answered(&article())).await;
    let files = fake(|_| answered(&article())).await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (FILES, files.socket())]).await;

    for identifier in [
        "http://example.test/10.1234/abc",
        "https://doi.org/10.1234/abc",
        "192.0.2.7",
        "192.0.2.7:8080",
        "[2001:db8::1]:5432",
        "example.test",
        "localhost:5432",
        "math.GT/0309136",
        "10.1234/http://example.test/x",
        "10.1234///example.test/x",
        "10.1234/a?url=http://example.test",
        "10.1234/../../web",
        "10.1234/abc http://example.test",
        "",
    ] {
        let response = looked_up(&rig, identifier).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{identifier}");
        assert_eq!(
            response.json(),
            json!({"code": "identifier"}),
            "{identifier}"
        );
    }

    assert!(lookups.asked().is_empty());
    assert!(files.asked().is_empty());
}

#[tokio::test]
async fn a_body_that_is_no_lookup_is_malformed_and_a_lookup_needs_a_credential() {
    let lookups = fake(|_| answered(&article())).await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;
    let api = rig.server.api();

    for body in [
        "".to_owned(),
        "10.1234/abc".to_owned(),
        json!({"identifier": 7}).to_string(),
        json!({"identifier": [DOI]}).to_string(),
        json!({"identifier": DOI, "url": "http://example.test"}).to_string(),
        json!({"doi": DOI}).to_string(),
    ] {
        let response = api
            .post("/v1/lookup")
            .bearer(&rig.alice)
            .raw(body.clone())
            .send()
            .await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(response.json(), json!({"code": "malformed"}), "{body}");
    }
    let long = json!({"identifier": "1".repeat(2000)});
    let response = api
        .post("/v1/lookup")
        .bearer(&rig.alice)
        .json(&long)
        .send()
        .await;
    assert_eq!(
        response.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{response:?}"
    );

    let lookup = json!({ "identifier": DOI });
    let anonymous = api.post("/v1/lookup").json(&lookup).send().await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED, "{anonymous:?}");
    let revoked = api
        .post("/v1/lookup")
        .bearer(&rig.keys.revoked.token)
        .json(&lookup)
        .send()
        .await;
    assert_eq!(revoked.status, StatusCode::UNAUTHORIZED, "{revoked:?}");
    assert!(lookups.asked().is_empty());
}

#[tokio::test]
async fn an_answer_that_is_no_json_or_has_another_shape_is_refused() {
    let lookups = fake(|asked| {
        let body: &[u8] = match asked.text().as_str() {
            "1" => b"<html>not found</html>",
            "2" => b"[{\"itemType\": \"book\"",
            "3" => b"{\"itemType\": \"book\"}",
            "4" => b"[{\"title\": \"No type\"}]",
            "5" => b"[{\"itemType\": \"book\", \"title\": {\"en\": \"A\"}}]",
            _ => b"[{\"itemType\": \"note\", \"parentItem\": \"AAAA1111\", \"note\": \"x\"}]",
        };
        Reply::Whole(answer("200 OK", "application/json", body))
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    refused(&looked_up(&rig, "1").await, "json");
    refused(&looked_up(&rig, "2").await, "json");
    refused(&looked_up(&rig, "3").await, "shape");
    refused(&looked_up(&rig, "4").await, "shape");
    refused(&looked_up(&rig, "5").await, "shape");
    refused(&looked_up(&rig, "6").await, "shape");
}

#[tokio::test]
async fn an_answer_with_a_field_or_a_type_that_the_mapping_lacks_is_refused() {
    let lookups = fake(|asked| {
        answered(&match asked.text().as_str() {
            "1" => json!([{"itemType": "book", "title": "A", "homepage": "http://example.test"}]),
            "2" => json!([{"itemType": "hologram", "title": "A"}]),
            "3" => json!([{"itemType": "attachment", "title": "A"}]),
            _ => json!([{"itemType": "book",
                         "creators": [{"lastName": "Doe", "creatorType": "ghost"}]}]),
        })
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    refused(&looked_up(&rig, "1").await, "field");
    refused(&looked_up(&rig, "2").await, "type");
    refused(&looked_up(&rig, "3").await, "type");
    refused(&looked_up(&rig, "4").await, "type");
}

#[tokio::test]
async fn an_answer_with_a_value_over_a_limit_is_refused() {
    let lookups = fake(|asked| {
        answered(&match asked.text().as_str() {
            "1" => json!([{"itemType": "book", "title": "a".repeat(64 * 1024 + 1)}]),
            "2" => {
                let creators: Vec<Value> = (0..5001)
                    .map(|_| json!({"lastName": "D", "creatorType": "author"}))
                    .collect();
                json!([{"itemType": "book", "creators": creators}])
            }
            "3" => json!([{"itemType": "book", "tags": [{"tag": "a".repeat(1025)}]}]),
            _ => json!([{"itemType": "book", "title": "a".repeat(64 * 1024)}]),
        })
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    refused(&looked_up(&rig, "1").await, "limit");
    refused(&looked_up(&rig, "2").await, "limit");
    refused(&looked_up(&rig, "3").await, "limit");
    let within = looked_up(&rig, "4").await;
    assert_eq!(within.status, StatusCode::OK, "{within:?}");
}

#[tokio::test]
async fn an_answer_that_is_too_large_is_refused() {
    const MOST: usize = 1024 * 1024;
    let lookups = fake(|asked| match asked.text().as_str() {
        "1" => Reply::Whole(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\n\r\n[",
                MOST + 1
            )
            .into_bytes(),
        ),
        "2" => {
            let mut bytes =
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n"
                    .to_vec();
            bytes.extend(
                format!(
                    "[{{\"itemType\": \"book\", \"extra\": \"{}\"}}]",
                    "a".repeat(MOST)
                )
                .bytes(),
            );
            Reply::Whole(bytes)
        }
        "3" => Reply::Endless(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
              Transfer-Encoding: chunked\r\n\r\n"
                .to_vec(),
            format!("10000\r\n{}\r\n", " ".repeat(0x10000)).into_bytes(),
            Duration::ZERO,
        ),
        _ => {
            let fill = MOST - "[{\"itemType\": \"book\"}]".len();
            let body = format!("[{{\"itemType\": \"book\"}}{}]", " ".repeat(fill));
            Reply::Whole(answer("200 OK", "application/json", body.as_bytes()))
        }
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    refused(&looked_up(&rig, "1").await, "size");
    refused(&looked_up(&rig, "2").await, "size");
    refused(&looked_up(&rig, "3").await, "size");
    let within = looked_up(&rig, "4").await;
    assert_eq!(within.status, StatusCode::OK, "{within:?}");
}

#[tokio::test]
async fn an_answer_that_is_too_slow_or_never_ends_gets_504() {
    let lookups = fake(|asked| match asked.text().as_str() {
        "1" => Reply::After(
            Duration::from_secs(20),
            answer("200 OK", "application/json", b"[]"),
        ),
        "2" => Reply::Endless(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
              Transfer-Encoding: chunked\r\n\r\n"
                .to_vec(),
            b"1\r\n \r\n".to_vec(),
            Duration::from_millis(20),
        ),
        _ => Reply::Endless(
            b"HTTP/1.1 200 OK\r\nX-Fill: ".to_vec(),
            b"a".to_vec(),
            Duration::from_millis(20),
        ),
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (TIME, "1".to_owned())]).await;

    for identifier in ["1", "2", "3"] {
        let began = Instant::now();
        let response = looked_up(&rig, identifier).await;
        let took = began.elapsed();
        assert_eq!(response.status, StatusCode::GATEWAY_TIMEOUT, "{response:?}");
        assert_eq!(response.json(), json!({"code": "translation_slow"}));
        assert!(
            Duration::from_millis(900) < took && took < Duration::from_secs(10),
            "{identifier} took {took:?}"
        );
    }
}

#[tokio::test]
async fn a_redirect_is_refused_and_not_followed() {
    let lookups = fake(|asked| {
        if asked.line != "POST /search HTTP/1.1" {
            return answered(&article());
        }
        let status = match asked.text().as_str() {
            "1" => "301 Moved Permanently",
            "2" => "302 Found",
            "3" => "307 Temporary Redirect",
            _ => "308 Permanent Redirect",
        };
        Reply::Whole(
            format!(
                "HTTP/1.1 {status}\r\nLocation: http://translation/elsewhere\r\n\
                 Content-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes(),
        )
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    for identifier in ["1", "2", "3", "4"] {
        refused(&looked_up(&rig, identifier).await, "status");
    }

    tokio::time::sleep(Duration::from_millis(200)).await;
    let lines: Vec<String> = lookups
        .asked()
        .into_iter()
        .map(|asked| asked.line)
        .collect();
    assert_eq!(lines, ["POST /search HTTP/1.1"; 4]);
}

#[tokio::test]
async fn another_status_is_refused_and_no_result_is_an_empty_list() {
    let lookups = fake(|asked| {
        let status = match asked.text().as_str() {
            "1" => "500 Internal Server Error",
            "2" => "201 Created",
            "3" => "300 Multiple Choices",
            "4" => "400 Bad Request",
            _ => "501 Not Implemented",
        };
        Reply::Whole(answer(
            status,
            "application/json",
            article().to_string().as_bytes(),
        ))
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    for identifier in ["1", "2", "3", "4"] {
        refused(&looked_up(&rig, identifier).await, "status");
    }
    let nothing = looked_up(&rig, "5").await;
    assert_eq!(nothing.status, StatusCode::OK, "{nothing:?}");
    assert_eq!(nothing.json(), json!({"items": []}));
}

#[tokio::test]
async fn an_answer_that_breaks_off_or_is_no_http_is_refused() {
    let lookups = fake(|asked| match asked.text().as_str() {
        "1" => Reply::Whole(Vec::new()),
        "2" => Reply::Whole(b"SSH-2.0-example\r\n\r\n".to_vec()),
        _ => Reply::Whole(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n[{"
                .to_vec(),
        ),
    })
    .await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    for identifier in ["1", "2", "3"] {
        refused(&looked_up(&rig, identifier).await, "broken");
    }
}

#[tokio::test]
async fn a_route_without_its_translation_process_answers_503() {
    let nobody = Services::shared().await.socket_dir().join("nobody.sock");
    let rig_without = rig(Vec::new()).await;
    let rig_unanswered = rig(vec![(LOOKUP, nobody.display().to_string())]).await;

    for rig in [&rig_without, &rig_unanswered] {
        let response = looked_up(rig, DOI).await;
        assert_eq!(
            response.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{response:?}"
        );
        assert_eq!(response.json(), json!({"code": "translation_missing"}));
        assert_eq!(response.header("retry-after"), None);
        let address = looked_up(rig, "http://example.test/").await;
        assert_eq!(address.status, StatusCode::BAD_REQUEST, "{address:?}");
    }
    let library = personal_library(&rig_without.server, rig_without.server.owner());
    let export = json!({"records": [], "format": "ris"});
    for response in [
        converted(&rig_without, RIS.into()).await,
        converted(&rig_unanswered, RIS.into()).await,
        exported(
            &rig_without,
            &rig_without.keys.owner.token,
            &library,
            &export,
        )
        .await,
    ] {
        assert_eq!(
            response.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{response:?}"
        );
        assert_eq!(response.json(), json!({"code": "translation_missing"}));
    }
}

fn held(release: &Arc<Notify>) -> impl Fn(&Asked) -> Reply + Send + Sync + 'static {
    let (release, count) = (Arc::clone(release), AtomicUsize::new(0));
    move |_| {
        if count.fetch_add(1, Ordering::SeqCst) < 2 {
            Reply::Released(
                Arc::clone(&release),
                answer("200 OK", "application/json", b"[]"),
            )
        } else {
            answered(&article())
        }
    }
}

fn lookup_in_flight(rig: &Rig, token: &ApiToken) -> tokio::task::JoinHandle<Response> {
    let request = rig
        .server
        .api()
        .post("/v1/lookup")
        .bearer(token)
        .json(&json!({ "identifier": DOI }));
    tokio::spawn(async move { request.send().await })
}

#[tokio::test]
async fn a_third_lookup_waits_for_a_slot_and_is_served_when_one_is_free() {
    let release = Arc::new(Notify::new());
    let lookups = fake(held(&release)).await;
    let rig = rig(vec![(LOOKUP, lookups.socket())]).await;

    let first = lookup_in_flight(&rig, &rig.alice);
    let bob = password_session(&rig.server, "bob").await.access;
    let second = lookup_in_flight(&rig, &bob);
    lookups.asked_at_least(2).await;
    let third = lookup_in_flight(&rig, &rig.alice);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!third.is_finished());
    assert_eq!(lookups.asked().len(), 2);

    release.notify_waiters();
    for request in [first, second] {
        let response = request.await.expect("a held lookup");
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        assert_eq!(response.json(), json!({"items": []}));
    }
    let response = third.await.expect("the waiting lookup");
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.json()["items"][0]["values"], article_values());
    assert_eq!(lookups.asked().len(), 3);
}

#[tokio::test]
async fn a_lookup_that_waits_too_long_for_a_slot_gets_503_with_retry_after() {
    let release = Arc::new(Notify::new());
    let lookups = fake(held(&release)).await;
    let mut config = ServerConfig::new();
    config.environment = vec![(LOOKUP, lookups.socket())];
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 10,
        acquire_timeout_seconds: 1,
    });
    let rig = start(config).await;

    let first = lookup_in_flight(&rig, &rig.alice);
    let second = lookup_in_flight(&rig, &rig.alice);
    lookups.asked_at_least(2).await;
    let began = Instant::now();
    let response = looked_up(&rig, DOI).await;
    let waited = began.elapsed();

    assert_eq!(
        response.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{response:?}"
    );
    assert_eq!(response.json(), json!({"code": "translation_busy"}));
    assert_eq!(response.header("retry-after"), Some("1"));
    assert!(
        Duration::from_millis(900) < waited && waited < Duration::from_secs(10),
        "waited {waited:?}"
    );
    assert_eq!(lookups.asked().len(), 2);

    release.notify_waiters();
    for request in [first, second] {
        let response = request.await.expect("a held lookup");
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
    }
    let after = looked_up(&rig, DOI).await;
    assert_eq!(after.status, StatusCode::OK, "{after:?}");
}

const RIS: &str = "TY  - JOUR\nTI  - A made-up title\nER  - \n";

async fn converted(rig: &Rig, file: Vec<u8>) -> Response {
    rig.server
        .api()
        .post("/v1/convert")
        .bearer(&rig.alice)
        .bytes(file)
        .send()
        .await
}

#[tokio::test]
async fn a_conversion_sends_the_file_alone_to_the_process_for_files() {
    let lookups = fake(|_| answered(&json!([]))).await;
    let files = fake(|_| answered(&article())).await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (FILES, files.socket())]).await;

    let response = converted(&rig, RIS.as_bytes().to_vec()).await;

    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(
        response.json(),
        json!({"items": [{
            "values": article_values(),
            "tags": ["first tag"],
            "notes": ["<p>A note</p>"]
        }]})
    );
    let asked = files.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].line, "POST /import HTTP/1.1");
    assert_eq!(
        asked[0].header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(asked[0].text(), RIS);
    carries_no_credential(&asked[0], &rig);
    assert!(lookups.asked().is_empty());
}

#[tokio::test]
async fn a_file_above_the_limit_or_not_in_utf8_is_refused_before_a_request_leaves() {
    const MOST: usize = 1024 * 1024;
    let files = fake(|_| answered(&article())).await;
    let rig = rig(vec![(FILES, files.socket())]).await;

    let large = converted(&rig, vec![b'a'; MOST + 1]).await;
    assert_eq!(large.status, StatusCode::PAYLOAD_TOO_LARGE, "{large:?}");
    for file in [
        Vec::new(),
        vec![0xff, 0xfe, b'a'],
        b"TY  - JOUR\nTI  - \xe9\n".to_vec(),
    ] {
        let response = converted(&rig, file).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{response:?}");
        assert_eq!(response.json(), json!({"code": "malformed"}));
    }
    assert!(files.asked().is_empty());

    let within = converted(&rig, vec![b'a'; MOST]).await;
    assert_eq!(within.status, StatusCode::OK, "{within:?}");
    assert_eq!(files.asked().len(), 1);
    assert_eq!(files.asked()[0].body.len(), MOST);
}

#[tokio::test]
async fn a_hostile_answer_to_a_conversion_is_refused() {
    const MOST: usize = 16 * 1024 * 1024;
    let files = fake(|asked| match asked.text().as_str() {
        "1" => answered(&json!([{"itemType": "book", "homepage": "http://example.test"}])),
        "2" => answered(&json!([{"itemType": "hologram"}])),
        "3" => answered(&json!([{"itemType": "book", "title": "a".repeat(64 * 1024 + 1)}])),
        "4" => Reply::Whole(answer("200 OK", "text/html", b"<html>")),
        "5" => Reply::Whole(answer(
            "500 Internal Server Error",
            "text/plain",
            b"No suitable translators found",
        )),
        "6" => Reply::Whole(
            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n[", MOST + 1).into_bytes(),
        ),
        "7" => Reply::Whole(
            b"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://translation/web\r\n\
              Content-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ),
        "8" => Reply::After(
            Duration::from_secs(20),
            answer("200 OK", "application/json", b"[]"),
        ),
        _ => answered(&article()),
    })
    .await;
    let rig = rig(vec![(FILES, files.socket()), (TIME, "1".to_owned())]).await;

    for (file, rule) in [
        ("1", "field"),
        ("2", "type"),
        ("3", "limit"),
        ("4", "json"),
        ("5", "status"),
        ("6", "size"),
        ("7", "status"),
    ] {
        refused(&converted(&rig, file.as_bytes().to_vec()).await, rule);
    }
    let slow = converted(&rig, b"8".to_vec()).await;
    assert_eq!(slow.status, StatusCode::GATEWAY_TIMEOUT, "{slow:?}");
    assert_eq!(slow.json(), json!({"code": "translation_slow"}));
    let lines: Vec<String> = files.asked().into_iter().map(|asked| asked.line).collect();
    assert_eq!(lines, ["POST /import HTTP/1.1"; 8]);
}

#[tokio::test]
async fn a_conversion_does_not_wait_for_the_slots_of_lookups() {
    let release = Arc::new(Notify::new());
    let lookups = fake(held(&release)).await;
    let files = fake(|_| answered(&article())).await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (FILES, files.socket())]).await;

    let first = lookup_in_flight(&rig, &rig.alice);
    let second = lookup_in_flight(&rig, &rig.alice);
    lookups.asked_at_least(2).await;
    let response = tokio::time::timeout(Duration::from_secs(10), converted(&rig, RIS.into()))
        .await
        .expect("a conversion while the lookups are held");
    assert_eq!(response.status, StatusCode::OK, "{response:?}");

    release.notify_waiters();
    for request in [first, second] {
        assert_eq!(request.await.expect("a held lookup").status, StatusCode::OK);
    }
}

async fn exported(rig: &Rig, token: &ApiToken, library: &str, body: &Value) -> Response {
    rig.server
        .api()
        .post(&format!("/v1/libraries/{library}/export"))
        .bearer(token)
        .json(body)
        .send()
        .await
}

fn file_answer() -> Reply {
    Reply::Whole(answer(
        "200 OK",
        "application/x-research-info-systems",
        RIS.as_bytes(),
    ))
}

async fn made(desk: &Desk, kind: &str, parent: Option<&str>, values: Value) -> (String, String) {
    let (record, command) = (id(), id());
    let outcome = desk
        .one(create(&command, kind, &record, parent, values))
        .await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    (record, command)
}

#[tokio::test]
async fn an_export_sends_the_fields_of_the_items_of_the_library_and_nothing_else() {
    let lookups = fake(|_| answered(&json!([]))).await;
    let files = fake(|_| file_answer()).await;
    let rig = rig(vec![(LOOKUP, lookups.socket()), (FILES, files.socket())]).await;
    rig.server.sql(&format!(
        "update groups set library_editing = 'members' where id = '{}'",
        seed::GROUP
    ));
    let alice = Desk::open(&rig.server, &rig.keys.owner.token, GROUP_LIBRARY).await;
    let bob = Desk::open(&rig.server, &rig.keys.bob_full.token, BOB_LIBRARY).await;
    let (article, _) = made(
        &alice,
        "item",
        None,
        json!({
            "type": "article",
            "title": "A made-up title",
            "publication": "Journal of Examples",
            "institution": "Not a field of an article",
            "creators": [{"role": "author", "family": "Doe", "given": "Jane"},
                         {"role": "editor", "name": "Example Consortium"}]
        }),
    )
    .await;
    let kept = alice.one(tag(&id(), &article, "kept", true, None)).await;
    assert_eq!(kept["result"], json!("applied"), "{kept}");
    let dropped = id();
    alice
        .one(tag(&dropped, &article, "dropped", true, None))
        .await;
    alice
        .one(tag(&id(), &article, "dropped", false, Some(&dropped)))
        .await;
    let (thesis, _) = made(
        &alice,
        "item",
        None,
        json!({"type": "thesis", "title": "A thesis", "institution": "Example University"}),
    )
    .await;
    alice.one(trash(&id(), &thesis, true, None)).await;
    let (note, _) = made(
        &alice,
        "note",
        Some(&article),
        json!({"text": "<p>A private note</p>"}),
    )
    .await;
    let (other, _) = made(&alice, "item", None, json!({"title": "Not asked for"})).await;
    let (elsewhere, _) = made(
        &bob,
        "item",
        None,
        json!({"title": "In the library of Bob"}),
    )
    .await;
    let absent = id();

    let asked_for = json!({
        "records": [thesis, article, note, elsewhere, absent, article],
        "format": "ris"
    });
    let response = exported(&rig, &rig.keys.owner.token, GROUP_LIBRARY, &asked_for).await;

    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(
        response.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(String::from_utf8_lossy(&response.body), RIS);
    let asked = files.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].line, "POST /export?format=ris HTTP/1.1");
    assert_eq!(asked[0].header("content-type"), Some("application/json"));
    assert_eq!(
        serde_json::from_slice::<Value>(&asked[0].body).expect("items in JSON"),
        json!([
            {"itemType": "thesis", "title": "A thesis", "university": "Example University",
             "creators": [], "tags": []},
            {"itemType": "journalArticle", "title": "A made-up title",
             "publicationTitle": "Journal of Examples",
             "creators": [
                 {"creatorType": "author", "lastName": "Doe", "firstName": "Jane"},
                 {"creatorType": "editor", "name": "Example Consortium"}
             ],
             "tags": [{"tag": "kept"}]}
        ])
    );
    carries_no_credential(&asked[0], &rig);
    let sent = asked[0].text();
    for hidden in [
        other.as_str(),
        "Not asked for",
        "In the library of Bob",
        "private note",
        seed::BOB,
        rig.server.owner(),
    ] {
        assert!(!sent.contains(hidden), "{hidden} in {sent}");
    }
    assert!(lookups.asked().is_empty());

    let bibtex = json!({"records": [article], "format": "bibtex"});
    let response = exported(&rig, &rig.keys.bob_limited.token, GROUP_LIBRARY, &bibtex).await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(files.asked()[1].line, "POST /export?format=bibtex HTTP/1.1");
    carries_no_credential(&files.asked()[1], &rig);
}

#[tokio::test]
async fn an_export_of_a_library_out_of_reach_or_of_no_item_sends_nothing() {
    let files = fake(|_| file_answer()).await;
    let rig = rig(vec![(FILES, files.socket())]).await;
    let library = personal_library(&rig.server, rig.server.owner());
    let alice = Desk::open(&rig.server, &rig.keys.owner.token, &library).await;
    let (item, _) = made(&alice, "item", None, json!({"title": "Of Alice alone"})).await;
    let (gone, _) = made(&alice, "item", None, json!({"title": "Purged"})).await;
    let digest = crate::support::sync::digest(&alice.cells().await, &gone);
    let purged = alice
        .one(crate::support::sync::purge(&id(), &gone, &digest))
        .await;
    assert_eq!(purged["result"], json!("applied"), "{purged}");
    let (collection, _) = made(&alice, "collection", None, json!({"name": "A collection"})).await;
    let asked_for = json!({"records": [item], "format": "ris"});

    for token in [&rig.keys.bob_full.token, &rig.keys.bob_limited.token] {
        let response = exported(&rig, token, &library, &asked_for).await;
        assert_eq!(response.status, StatusCode::NOT_FOUND, "{response:?}");
    }
    let from_bob = exported(&rig, &rig.keys.bob_full.token, BOB_LIBRARY, &asked_for).await;
    assert_eq!(from_bob.status, StatusCode::OK, "{from_bob:?}");
    assert!(from_bob.body.is_empty(), "{from_bob:?}");
    for records in [json!([]), json!([gone, collection, id()])] {
        let nothing = json!({"records": records, "format": "ris"});
        let response = exported(&rig, &rig.keys.owner.token, &library, &nothing).await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        assert!(response.body.is_empty(), "{response:?}");
    }
    assert!(files.asked().is_empty());

    let own = exported(&rig, &rig.keys.owner.token, &library, &asked_for).await;
    assert_eq!(own.status, StatusCode::OK, "{own:?}");
    assert_eq!(files.asked().len(), 1);
    assert!(files.asked()[0].text().contains("Of Alice alone"));
}

#[tokio::test]
async fn an_export_that_is_malformed_or_above_a_limit_sends_nothing() {
    let files = fake(|_| file_answer()).await;
    let rig = rig(vec![(FILES, files.socket())]).await;
    let library = personal_library(&rig.server, rig.server.owner());
    let alice = Desk::open(&rig.server, &rig.keys.owner.token, &library).await;
    let token = &rig.keys.owner.token;
    let (item, _) = made(&alice, "item", None, json!({"title": "A"})).await;

    for body in [
        json!({"records": [item], "format": "csv"}),
        json!({"records": [item], "format": "RIS"}),
        json!({"records": [item]}),
        json!({"format": "ris"}),
        json!({"records": item, "format": "ris"}),
        json!({"records": ["http://example.test/"], "format": "ris"}),
        json!({"records": [item], "format": "ris", "url": "http://example.test/"}),
        json!([item]),
    ] {
        let response = exported(&rig, token, &library, &body).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(response.json(), json!({"code": "malformed"}), "{body}");
    }
    let many: Vec<String> = (0..501).map(|_| id()).collect();
    let response = exported(
        &rig,
        token,
        &library,
        &json!({"records": many, "format": "ris"}),
    )
    .await;
    assert_eq!(
        response.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{response:?}"
    );

    let wide = |text: &str| {
        json!({
            "title": text, "abstract": text, "extra": text, "publication": text,
            "publisher": text, "place": text, "series": text, "rights": text,
            "archive": text, "shortTitle": text, "language": text, "edition": text,
            "volume": text, "issue": text, "pages": text, "number": text,
            "institution": text, "callNumber": text, "citationKey": text, "date": text,
            "url": text, "accessed": text
        })
    };
    let text = "a".repeat(64 * 1024 - 2);
    let mut heavy = Vec::new();
    for _ in 0..3 {
        heavy.push(made(&alice, "item", None, wide(&text)).await.0);
    }
    let within = json!({"records": heavy[..2], "format": "ris"});
    let above = json!({"records": heavy, "format": "ris"});
    let response = exported(&rig, token, &library, &above).await;
    assert_eq!(
        response.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{response:?}"
    );
    assert!(files.asked().is_empty());

    let response = exported(&rig, token, &library, &within).await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(files.asked().len(), 1);
}

#[tokio::test]
async fn a_hostile_answer_to_an_export_is_refused() {
    const MOST: usize = 16 * 1024 * 1024;
    let count = AtomicUsize::new(0);
    let files = fake(move |_| match count.fetch_add(1, Ordering::SeqCst) {
        0 => Reply::Whole(answer("200 OK", "text/plain", &[b'T', 0xff, 0xfe])),
        1 => Reply::Whole(answer(
            "500 Internal Server Error",
            "text/plain",
            b"An error occurred",
        )),
        2 => Reply::Whole(
            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\nTY", MOST + 1).into_bytes(),
        ),
        3 => Reply::Whole(
            b"HTTP/1.1 302 Found\r\nLocation: http://translation/web\r\n\
              Content-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ),
        4 => Reply::After(
            Duration::from_secs(20),
            answer("200 OK", "text/plain", b"TY"),
        ),
        _ => file_answer(),
    })
    .await;
    let rig = rig(vec![(FILES, files.socket()), (TIME, "1".to_owned())]).await;
    let library = personal_library(&rig.server, rig.server.owner());
    let alice = Desk::open(&rig.server, &rig.keys.owner.token, &library).await;
    let (item, _) = made(&alice, "item", None, json!({"title": "A"})).await;
    let asked_for = json!({"records": [item], "format": "ris"});
    let token = &rig.keys.owner.token;

    for rule in ["shape", "status", "size", "status"] {
        refused(&exported(&rig, token, &library, &asked_for).await, rule);
    }
    let slow = exported(&rig, token, &library, &asked_for).await;
    assert_eq!(slow.status, StatusCode::GATEWAY_TIMEOUT, "{slow:?}");
    let fine = exported(&rig, token, &library, &asked_for).await;
    assert_eq!(fine.status, StatusCode::OK, "{fine:?}");
    assert_eq!(files.asked().len(), 6);
}

#[tokio::test]
async fn an_export_does_not_hold_up_the_commands_of_its_account() {
    let release = Arc::new(Notify::new());
    let waiting = Arc::clone(&release);
    let files = fake(move |_| {
        Reply::Released(
            Arc::clone(&waiting),
            answer("200 OK", "text/plain", RIS.as_bytes()),
        )
    })
    .await;
    let rig = rig(vec![(FILES, files.socket())]).await;
    let library = personal_library(&rig.server, rig.server.owner());
    let alice = Desk::open(&rig.server, &rig.keys.owner.token, &library).await;
    let (item, _) = made(&alice, "item", None, json!({"title": "A"})).await;
    let asked_for = json!({"records": [item], "format": "ris"});
    let request = |body: &Value| {
        let request = rig
            .server
            .api()
            .post(&format!("/v1/libraries/{library}/export"))
            .bearer(&rig.keys.owner.token)
            .json(body);
        tokio::spawn(async move { request.send().await })
    };

    let first = request(&asked_for);
    let second = request(&asked_for);
    files.asked_at_least(2).await;
    let written = tokio::time::timeout(
        Duration::from_secs(10),
        made(&alice, "item", None, json!({"title": "B"})),
    )
    .await
    .expect("a command while two exports are in flight");
    assert!(!written.0.is_empty());

    release.notify_waiters();
    for export in [first, second] {
        assert_eq!(export.await.expect("an export").status, StatusCode::OK);
    }
}
