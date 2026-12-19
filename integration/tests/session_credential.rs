use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::api::{Api, Request, Response};
use crate::support::fixtures::listing_server;
use crate::support::ids::ApiToken;
use crate::support::server::OWNER;
use crate::support::sessions::{log_in, log_out, password_session, renew, set_password, PASSWORD};

const ORIGIN: &str = "https://elsewhere.example.test";

#[derive(Clone, Copy, Debug)]
enum Header {
    Bearer,
    ZoteroKey,
}

impl Header {
    const BOTH: [Header; 2] = [Header::Bearer, Header::ZoteroKey];

    fn apply(self, request: Request, token: &ApiToken) -> Request {
        match self {
            Header::Bearer => request.bearer(token),
            Header::ZoteroKey => request.key(token),
        }
    }
}

fn invalid_token(response: &Response, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::UNAUTHORIZED,
        "{what}: {response:?}"
    );
    assert_eq!(
        response.single("WWW-Authenticate"),
        Ok(r#"Bearer error="invalid_token""#),
        "{what}"
    );
}

#[tokio::test]
async fn keys_current_tells_a_session_who_it_is() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;

    for header in Header::BOTH {
        let current = header
            .apply(api.get("/keys/current"), &session.access)
            .send()
            .await;
        assert_eq!(current.status, StatusCode::OK, "{header:?}: {current:?}");
        assert_eq!(
            current.json(),
            json!({
                "userID": OWNER.get(),
                "username": "alice",
                "displayName": "Alice",
                "access": {
                    "user": {"library": true, "files": true, "notes": true, "write": true},
                    "groups": {"all": {"library": true, "write": true}},
                },
            }),
            "{header:?}"
        );
    }

    let keyed = api.get("/keys/current").key(&listing.key).send().await;
    assert_eq!(keyed.status, StatusCode::OK, "{keyed:?}");
    let keyed = keyed.json();
    assert_eq!(keyed["key"], listing.key.as_str(), "{keyed}");
    assert_eq!(keyed["userID"], OWNER.get(), "{keyed}");
}

#[tokio::test]
async fn every_end_of_a_session_answers_401_and_a_wrong_key_403() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let refused = |token: ApiToken, what: &'static str| {
        let api = api.clone();
        async move {
            for header in Header::BOTH {
                let what = format!("{what} {header:?}");
                let answer = header.apply(api.get("/keys/current"), &token).send().await;
                invalid_token(&answer, &what);
            }
        }
    };
    let alive = |token: ApiToken| {
        let api = api.clone();
        async move {
            let answer = api.get("/keys/current").bearer(&token).send().await;
            assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
        }
    };

    refused(ApiToken::new(&format!("xoa{}", "0".repeat(64))), "unknown").await;
    refused(ApiToken::new("xoa123"), "malformed").await;

    let first = log_in(&api, "alice").await;
    alive(first.access.clone()).await;
    let second = renew(&api, &first).await;
    refused(first.access.clone(), "superseded").await;
    alive(second.access.clone()).await;
    server.sql(&format!(
        "update sessions set access_expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        second.access.as_str()
    ));
    refused(second.access.clone(), "access token expired").await;

    let ended = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        ended.access.as_str()
    ));
    refused(ended.access.clone(), "session expired").await;

    let logged_out = log_in(&api, "alice").await;
    alive(logged_out.access.clone()).await;
    log_out(&api, &logged_out).await;
    refused(logged_out.access.clone(), "logged out").await;

    let disabled = log_in(&api, "alice").await;
    alive(disabled.access.clone()).await;
    server.sql(&format!(
        "update users set disabled_at = now() where id = {OWNER}"
    ));
    refused(disabled.access.clone(), "disabled user").await;
    server.sql(&format!(
        "update users set disabled_at = null where id = {OWNER}"
    ));

    let changed = log_in(&api, "alice").await;
    alive(changed.access.clone()).await;
    set_password(server, "alice", "a brand new password").await;
    refused(changed.access.clone(), "new password").await;

    for header in Header::BOTH {
        let wrong = header
            .apply(api.get("/keys/current"), &ApiToken::new("notakeyatall"))
            .send()
            .await;
        assert_eq!(wrong.status, StatusCode::FORBIDDEN, "{header:?}: {wrong:?}");
        assert_eq!(wrong.body, b"invalid API key", "{header:?}");
        assert_eq!(wrong.header("WWW-Authenticate"), None, "{header:?}");
    }
}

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

async fn preflight(api: &Api, path: &str, method: &str) -> Response {
    api.request(Method::OPTIONS, path)
        .header("Origin", ORIGIN)
        .header("Access-Control-Request-Method", method)
        .header("Access-Control-Request-Headers", "authorization")
        .send()
        .await
}

#[tokio::test]
async fn keys_current_answers_pages_on_any_origin_but_delete_stays_closed() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;
    let unknown = ApiToken::new(&format!("xoa{}", "0".repeat(64)));
    let answer = preflight(&api, "/keys/current", "GET").await;
    assert!(answer.status.is_success(), "{answer:?}");
    assert_eq!(answer.single("Access-Control-Allow-Origin"), Ok("*"));
    assert!(
        listed(&answer, "Access-Control-Allow-Methods").contains(&"get".to_owned()),
        "{answer:?}"
    );
    assert!(
        listed(&answer, "Access-Control-Allow-Headers").contains(&"authorization".to_owned()),
        "{answer:?}"
    );

    for (path, token, status) in [
        ("/keys/current", &session.access, StatusCode::OK),
        ("/keys/current", &unknown, StatusCode::UNAUTHORIZED),
    ] {
        let answer = api
            .get(path)
            .bearer(token)
            .header("Origin", ORIGIN)
            .send()
            .await;
        assert_eq!(answer.status, status, "{path}: {answer:?}");
        assert_eq!(
            answer.single("Access-Control-Allow-Origin"),
            Ok("*"),
            "{path}: {answer:?}"
        );
        assert!(
            listed(&answer, "Access-Control-Expose-Headers")
                .contains(&"www-authenticate".to_owned()),
            "{path}: {answer:?}"
        );
    }

    let answer = preflight(&api, "/keys/current", "DELETE").await;
    assert!(
        !listed(&answer, "Access-Control-Allow-Methods").contains(&"delete".to_owned()),
        "{answer:?}"
    );
    let deleted = api
        .delete("/keys/current")
        .key(&listing.key)
        .header("Origin", ORIGIN)
        .send()
        .await;
    assert_eq!(
        deleted.header("Access-Control-Allow-Origin"),
        None,
        "{deleted:?}"
    );
}
