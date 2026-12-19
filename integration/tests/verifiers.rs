use std::future::Future;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::Response;
use crate::support::pages::{attribute, body, served_page, tags};
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{password_session, LOGIN, PASSWORD};

const AUTHORIZE: &str = "/xotero/auth/authorize";
const ACCEPT: &str = "/xotero/auth/accept";
const CHANGE: &str = "/xotero/me/password";
const UI: &str = "https://ui.example.test";
const REDIRECT: &str = "https://ui.example.test/callback";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const LOGIN_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                            connect-src 'self'; form-action 'self' https://ui.example.test; \
                            frame-ancestors 'none'; base-uri 'none'";
const NEW_PASSWORD: &str = "a new password nobody guesses";
const SLOW_HASH: &str = "$argon2id$v=19$m=19456,t=20000,p=1$c29tZXNhbHQ$\
                         AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const VERIFIER_WAIT: Duration = Duration::from_secs(2);

async fn timed(request: impl Future<Output = Response>) -> (Response, Duration) {
    let start = Instant::now();
    let response = request.await;
    (response, start.elapsed())
}

fn told_to_retry((response, waited): &(Response, Duration), route: &str) {
    assert_eq!(
        response.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{route}: {response:?}"
    );
    assert_eq!(response.header("retry-after"), Some("2"), "{route}");
    assert_eq!(
        response.header("cache-control"),
        Some("no-store"),
        "{route}"
    );
    assert!(
        (VERIFIER_WAIT..VERIFIER_WAIT + Duration::from_secs(8)).contains(waited),
        "{route} answered after {waited:?}"
    );
}

fn invitation_token(log: &str) -> String {
    log.lines()
        .find_map(|line| line.strip_prefix(&format!("link: {ACCEPT}#")))
        .unwrap_or_else(|| panic!("invitation link: {log}"))
        .to_owned()
}

#[tokio::test]
async fn every_password_route_answers_503_when_no_verifier_frees_up_in_two_seconds() {
    let config = ServerConfig {
        ui_origins: Some(UI.to_owned()),
        one_cpu: true,
        ..ServerConfig::new()
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let owner = password_session(&server, OWNER_USERNAME).await;
    let invited = server
        .run([
            "user",
            "invite",
            "--username",
            "invitee",
            "--display-name",
            "Invitee",
        ])
        .await;
    assert!(invited.status.success(), "{}", invited.log);
    let invitation = invitation_token(&invited.log);
    server.sql(&format!(
        "with l as (insert into library(kind) values ('personal') returning id), \
              u as (insert into users(username, display_name, password_hash) \
                    values ('slow', 'Slow', '{SLOW_HASH}') returning id) \
         insert into personal_libraries(user_id, library_id) select u.id, l.id from u, l"
    ));
    let stored = server.sql(&format!(
        "select password_hash from users where id = '{}'",
        server.owner()
    ));
    let api = server.api();

    let holder = tokio::spawn({
        let api = api.clone();
        async move {
            api.post(LOGIN)
                .json(&json!({"username": "slow", "password": PASSWORD}))
                .send()
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;

    let page_fields = [
        ("response_type", "code"),
        ("redirect_uri", REDIRECT),
        ("code_challenge", CHALLENGE),
        ("code_challenge_method", "S256"),
        ("state", "kept"),
        ("username", OWNER_USERNAME),
        ("password", PASSWORD),
        ("remember", "on"),
    ];
    let (login, page, change, accept) = tokio::join!(
        timed(
            api.post(LOGIN)
                .json(&json!({"username": OWNER_USERNAME, "password": PASSWORD}))
                .send()
        ),
        timed(api.post(AUTHORIZE).form(&page_fields).send()),
        timed(
            api.post(CHANGE)
                .bearer(&owner.access)
                .json(&json!({"currentPassword": PASSWORD, "newPassword": NEW_PASSWORD}))
                .send()
        ),
        timed(
            api.post(ACCEPT)
                .json(&json!({"token": invitation, "password": NEW_PASSWORD}))
                .send()
        ),
    );
    holder.abort();

    told_to_retry(&login, "JSON login");
    assert!(login.0.body.is_empty(), "{:?}", login.0);
    told_to_retry(&change, "password change");
    assert!(change.0.body.is_empty(), "{:?}", change.0);
    told_to_retry(&accept, "invitation acceptance");
    assert!(accept.0.body.is_empty(), "{:?}", accept.0);

    told_to_retry(&page, "login page");
    let html = served_page(&page.0, LOGIN_POLICY);
    assert!(
        html.contains("The login was not checked."),
        "{}",
        body(&page.0)
    );
    let inputs = tags(&html, "input");
    for (name, value) in page_fields
        .iter()
        .filter(|(name, _)| !["password", "remember"].contains(name))
    {
        assert!(
            inputs.iter().any(|input| {
                attribute(input, "name").as_deref() == Some(name)
                    && attribute(input, "value").as_deref() == Some(value)
            }),
            "{name}: {html}"
        );
    }
    assert!(
        inputs.iter().any(|input| {
            attribute(input, "name").as_deref() == Some("remember") && input.contains(" checked")
        }),
        "{html}"
    );

    assert_eq!(
        server.sql(&format!(
            "select failed_logins || ' ' || (locked_until is null) || ' ' || password_hash \
             from users where id = '{}'",
            server.owner()
        )),
        format!("0 true {stored}")
    );
    assert_eq!(server.sql("select count(*) from sessions"), "1");
    assert_eq!(
        server.sql("select count(*) from audit_events where outcome = 'denied'"),
        "0"
    );
    assert_eq!(
        server.sql("select count(*) from users where username = 'invitee'"),
        "0"
    );
}
