use reqwest::{Method, StatusCode};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
use crate::support::services::Services;

const ORIGIN: &str = "https://elsewhere.example.test";

const REQUEST_HEADERS: [&str; 10] = [
    "authorization",
    "content-type",
    "if-match",
    "if-modified-since-version",
    "if-none-match",
    "if-unmodified-since-version",
    "zotero-api-key",
    "zotero-api-version",
    "zotero-schema-version",
    "zotero-write-token",
];

const EXPOSED_HEADERS: [&str; 9] = [
    "backoff",
    "etag",
    "last-modified-version",
    "link",
    "retry-after",
    "total-results",
    "zotero-api-version",
    "zotero-full-text-reindexing",
    "zotero-schema-version",
];

fn listed(response: &Response, name: &str) -> Vec<String> {
    response
        .headers
        .get_all(name)
        .iter()
        .flat_map(|value| value.to_str().expect("ASCII header value").split(','))
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn assert_any_origin(response: &Response, what: &str) {
    assert_eq!(
        response.single("Access-Control-Allow-Origin"),
        Ok("*"),
        "{what}: {response:?} {:?}",
        response.headers
    );
    assert_eq!(
        response.header("Access-Control-Allow-Credentials"),
        None,
        "{what}"
    );
}

async fn preflight(api: &Api, path: &str, method: &str, headers: &[&str]) -> Response {
    api.request(Method::OPTIONS, path)
        .header("Origin", ORIGIN)
        .header("Access-Control-Request-Method", method)
        .header("Access-Control-Request-Headers", &headers.join(","))
        .send()
        .await
}

#[tokio::test]
async fn data_api_answers_browsers_on_any_origin() {
    let owner = ApiToken::new("corstoken");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&owner), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let library = Library::User(OWNER);
    let items = library.path("/items");
    let tags = library.path("/tags?tag=frost");

    for (path, method, headers) in [
        (
            items.as_str(),
            "GET",
            &[
                "zotero-api-key",
                "zotero-api-version",
                "if-modified-since-version",
            ][..],
        ),
        (items.as_str(), "POST", &REQUEST_HEADERS[..]),
        (tags.as_str(), "DELETE", &REQUEST_HEADERS[..]),
        ("/itemTypes", "GET", &["zotero-api-version"][..]),
    ] {
        let what = format!("preflight {method} {path}");
        let answer = preflight(&api, path, method, headers).await;
        assert!(answer.status.is_success(), "{what}: {answer:?}");
        assert_any_origin(&answer, &what);
        let methods = listed(&answer, "Access-Control-Allow-Methods");
        assert!(
            methods.contains(&method.to_ascii_lowercase()),
            "{what}: {methods:?}"
        );
        let allowed = listed(&answer, "Access-Control-Allow-Headers");
        for header in headers {
            assert!(allowed.contains(&header.to_string()), "{what}: {allowed:?}");
        }
    }

    let read = api
        .get(&format!("{items}?limit=1"))
        .key(&owner)
        .header("Origin", ORIGIN)
        .send()
        .await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert_any_origin(&read, "keyed read");
    let exposed = listed(&read, "Access-Control-Expose-Headers");
    for header in EXPOSED_HEADERS {
        assert!(exposed.contains(&header.to_owned()), "{exposed:?}");
    }

    let public = api.get("/itemTypes").header("Origin", ORIGIN).send().await;
    assert_eq!(public.status, StatusCode::OK, "{public:?}");
    assert_any_origin(&public, "public metadata");

    let wrong_key = ApiToken::new("notakeyatall");
    for (method, path, key, guard, status) in [
        (
            Method::GET,
            items.clone(),
            &wrong_key,
            None,
            StatusCode::FORBIDDEN,
        ),
        (
            Method::GET,
            library.path("/items/NOSUCH22"),
            &owner,
            None,
            StatusCode::NOT_FOUND,
        ),
        (
            Method::DELETE,
            tags.clone(),
            &owner,
            None,
            StatusCode::PRECONDITION_REQUIRED,
        ),
        (
            Method::DELETE,
            tags.clone(),
            &owner,
            Some("-1"),
            StatusCode::PRECONDITION_FAILED,
        ),
    ] {
        let what = format!("{method} {path} {status}");
        let request = api
            .request(method.clone(), &path)
            .key(key)
            .header("Origin", ORIGIN);
        let request = match guard {
            Some(version) => request.header("If-Unmodified-Since-Version", version),
            None => request,
        };
        let answer = request.send().await;
        assert_eq!(answer.status, status, "{what}: {answer:?}");
        assert_any_origin(&answer, &what);
    }
}

#[tokio::test]
async fn session_api_keeps_its_own_origin_policy() {
    let owner = ApiToken::new("corssessiontoken");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&owner), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let path = format!("/xotero/web/api{}", Library::User(OWNER).path("/items"));

    let preflight = preflight(&api, &path, "GET", &["zotero-api-version"]).await;
    let read = api.get(&path).header("Origin", ORIGIN).send().await;
    for answer in [preflight, read] {
        assert_eq!(
            answer.header("Access-Control-Allow-Origin"),
            None,
            "{answer:?}"
        );
        assert_eq!(
            answer.header("Access-Control-Allow-Credentials"),
            None,
            "{answer:?}"
        );
    }
}
