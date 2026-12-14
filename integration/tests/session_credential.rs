use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Request, Response};
use crate::support::fixtures::{bob, listing_server, Scope};
use crate::support::ids::{ApiToken, Library};
use crate::support::seed::{BOB, GROUP};
use crate::support::server::{Server, OWNER};
use crate::support::sessions::{log_in, log_out, password_session, renew, set_password, PASSWORD};

const ORIGIN: &str = "https://elsewhere.example.test";

fn add_user(server: &Server<'_>, username: &str) -> String {
    server.sql(&format!(
        "with l as (insert into library(version, kind) values (0, 'personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('{username}', '{username}') returning id), \
              p as (insert into personal_libraries(user_id, library_id) \
                    select u.id, l.id from u, l returning user_id) \
         select user_id from p"
    ))
}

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

fn version(response: &Response) -> String {
    response
        .single("Last-Modified-Version")
        .expect("library version")
        .to_owned()
}

async fn read(api: &Api, library: Library, header: Header, token: &ApiToken) -> Response {
    header
        .apply(api.get(&library.path("/items?limit=1")), token)
        .send()
        .await
}

async fn create(api: &Api, library: Library, header: Header, token: &ApiToken) -> Response {
    let listed = read(api, library, header, token).await;
    let request = header
        .apply(api.post(&library.path("/items")), token)
        .header("If-Unmodified-Since-Version", &version(&listed))
        .json(&json!([{"itemType": "book", "title": "From a session"}]));
    request.send().await
}

fn created(response: &Response, what: &str) {
    assert_eq!(response.status, StatusCode::OK, "{what}: {response:?}");
    let body = response.json();
    assert!(body["successful"]["0"]["key"].is_string(), "{what}: {body}");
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
async fn a_session_has_its_users_authority_through_either_header() {
    let listing = listing_server().await;
    let server = &listing.server;
    bob(server, &[]);
    let carol = add_user(server, "carol");
    server.sql(&format!(
        "update groups set library_editing = 'admins' where id = {GROUP};
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {BOB}, 'member')"
    ));
    let api = server.api();
    let owner = password_session(server, "alice").await;
    let member = password_session(server, "bob").await;
    let outsider = password_session(server, "carol").await;
    let personal = Scope::Personal.library();
    let group = Scope::PrivateGroup.library();

    for header in Header::BOTH {
        let what = format!("{header:?}");
        let listed = read(&api, personal, header, &owner.access).await;
        assert_eq!(listed.status, StatusCode::OK, "{what}: {listed:?}");
        created(&create(&api, personal, header, &owner.access).await, &what);
        created(&create(&api, group, header, &owner.access).await, &what);

        let listed = read(&api, group, header, &member.access).await;
        assert_eq!(listed.status, StatusCode::OK, "{what}: {listed:?}");
        let refused = create(&api, group, header, &member.access).await;
        assert_eq!(refused.status, StatusCode::FORBIDDEN, "{what}: {refused:?}");
        created(
            &create(&api, Library::User(BOB), header, &member.access).await,
            &what,
        );

        for (library, token) in [
            (group, &outsider.access),
            (personal, &member.access),
            (Library::User(OWNER), &outsider.access),
        ] {
            let refused = read(&api, library, header, token).await;
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{what}: {refused:?}");
        }
    }

    let groups = api
        .get(&format!("/users/{carol}/groups"))
        .bearer(&outsider.access)
        .send()
        .await;
    assert_eq!(groups.status, StatusCode::OK, "{groups:?}");
    let groups = api
        .get(&format!("/users/{BOB}/groups"))
        .bearer(&member.access)
        .send()
        .await;
    assert_eq!(groups.status, StatusCode::OK, "{groups:?}");
    let listed: Vec<Value> = groups.json().as_array().expect("group list").clone();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0]["id"].to_string(), GROUP.to_string(), "{listed:?}");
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
    let items = Scope::Personal.library().path("/items?limit=1");
    let refused = |token: ApiToken, what: &'static str| {
        let api = api.clone();
        let items = items.clone();
        async move {
            for header in Header::BOTH {
                let what = format!("{what} {header:?}");
                let answer = header.apply(api.get(&items), &token).send().await;
                invalid_token(&answer, &what);
                let answer = header.apply(api.get("/keys/current"), &token).send().await;
                invalid_token(&answer, &what);
            }
        }
    };
    let alive = |token: ApiToken| {
        let api = api.clone();
        let items = items.clone();
        async move {
            let answer = api.get(&items).bearer(&token).send().await;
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
            .apply(api.get(&items), &ApiToken::new("notakeyatall"))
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
    let items = Scope::Personal.library().path("/items?limit=1");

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
        (items.as_str(), &unknown, StatusCode::UNAUTHORIZED),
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

#[tokio::test]
async fn a_session_keeps_its_library_responses_out_of_caches() {
    let listing = listing_server().await;
    let server = &listing.server;
    bob(server, &[]);
    let api = server.api();
    let owner = password_session(server, "alice").await;
    let personal = Scope::Personal.library();
    let group = Scope::PrivateGroup.library();
    let private = |response: &Response, what: &str| {
        assert_eq!(
            response.header("Cache-Control"),
            Some("no-store"),
            "{what}: {response:?}"
        );
    };

    for header in Header::BOTH {
        let what = format!("{header:?}");
        let listed = read(&api, personal, header, &owner.access).await;
        assert_eq!(listed.status, StatusCode::OK, "{what}: {listed:?}");
        private(&listed, &what);
        let written = create(&api, group, header, &owner.access).await;
        created(&written, &what);
        private(&written, &what);
        let current = header
            .apply(api.get("/keys/current"), &owner.access)
            .send()
            .await;
        assert_eq!(current.status, StatusCode::OK, "{what}: {current:?}");
        private(&current, &what);
        let refused = read(&api, Library::User(BOB), header, &owner.access).await;
        assert_eq!(refused.status, StatusCode::FORBIDDEN, "{what}: {refused:?}");
        private(&refused, &what);
        let missing = header
            .apply(api.get(&personal.path("/items/ABCD2345")), &owner.access)
            .send()
            .await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND, "{what}: {missing:?}");
        private(&missing, &what);
    }

    {
        let header = Header::ZoteroKey;
        let what = "API key".to_owned();
        let listed = read(&api, personal, header, &listing.key).await;
        assert_eq!(listed.status, StatusCode::OK, "{what}: {listed:?}");
        let written = create(&api, group, header, &listing.key).await;
        created(&written, &what);
        let missing = header
            .apply(api.get(&personal.path("/items/ABCD2345")), &listing.key)
            .send()
            .await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND, "{what}: {missing:?}");
        for response in [&listed, &written, &missing] {
            assert_eq!(
                response.header("Cache-Control"),
                None,
                "{what}: {response:?}"
            );
        }
    }
}
