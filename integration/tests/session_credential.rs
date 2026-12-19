use reqwest::{Method, StatusCode};

use crate::support::api::{Api, Response};
use crate::support::fixtures::listing_server;
use crate::support::ids::ApiToken;
use crate::support::sessions::{log_in, log_out, password_session, renew, set_password, PASSWORD};

const LIBRARIES: &str = "/v1/libraries";
const ORIGIN: &str = "https://elsewhere.example.test";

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
async fn every_end_of_a_session_answers_401_and_a_wrong_key_403() {
    let listing = listing_server().await;
    let server = &listing.server;
    let owner = server.owner();
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let refused = |token: ApiToken, what: &'static str| {
        let api = api.clone();
        async move {
            let answer = api.get(LIBRARIES).bearer(&token).send().await;
            invalid_token(&answer, what);
        }
    };
    let alive = |token: ApiToken| {
        let api = api.clone();
        async move {
            let answer = api.get(LIBRARIES).bearer(&token).send().await;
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
        "update users set disabled_at = now() where id = '{owner}'"
    ));
    refused(disabled.access.clone(), "disabled user").await;
    server.sql(&format!(
        "update users set disabled_at = null where id = '{owner}'"
    ));

    let changed = log_in(&api, "alice").await;
    alive(changed.access.clone()).await;
    set_password(server, "alice", "a brand new password").await;
    refused(changed.access.clone(), "new password").await;

    let wrong = api
        .get(LIBRARIES)
        .bearer(&ApiToken::new("notakeyatall"))
        .send()
        .await;
    assert_eq!(wrong.status, StatusCode::FORBIDDEN, "{wrong:?}");
    assert_eq!(wrong.body, b"invalid API key");
    assert_eq!(wrong.header("WWW-Authenticate"), None);
    let malformed = api
        .get(LIBRARIES)
        .header("Authorization", "Bearer not-a-token")
        .send()
        .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST, "{malformed:?}");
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
async fn the_library_list_answers_pages_on_any_origin() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let session = password_session(server, "alice").await;

    for token in [&session.access, &listing.key] {
        let answer = api
            .get(LIBRARIES)
            .bearer(token)
            .header("Origin", ORIGIN)
            .send()
            .await;
        assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
        assert_eq!(
            answer.single("Access-Control-Allow-Origin"),
            Ok("*"),
            "{answer:?}"
        );
    }
}

#[tokio::test]
async fn the_library_list_answers_a_preflight_and_an_ended_session_on_any_origin() {
    let listing = listing_server().await;
    let api = listing.server.api();
    let unknown = ApiToken::new(&format!("xoa{}", "0".repeat(64)));

    let answer = preflight(&api, LIBRARIES, "GET").await;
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
    let answer = preflight(&api, LIBRARIES, "DELETE").await;
    assert!(
        !listed(&answer, "Access-Control-Allow-Methods").contains(&"delete".to_owned()),
        "{answer:?}"
    );

    let ended = api
        .get(LIBRARIES)
        .bearer(&unknown)
        .header("Origin", ORIGIN)
        .send()
        .await;
    invalid_token(&ended, "unknown");
    assert_eq!(
        ended.single("Access-Control-Allow-Origin"),
        Ok("*"),
        "{ended:?}"
    );
    assert!(
        listed(&ended, "Access-Control-Expose-Headers").contains(&"www-authenticate".to_owned()),
        "{ended:?}"
    );
}
