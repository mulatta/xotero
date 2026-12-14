use reqwest::StatusCode;

use crate::support::ids::ApiToken;
use crate::support::seed::BOB;
use crate::support::server::{
    KeySpec, Keys, Server, ServerConfig, OIDC_ISSUER, OIDC_SUBJECT, OWNER, OWNER_DISPLAY_NAME,
    OWNER_LIBRARY, OWNER_USERNAME,
};
use crate::support::services::Services;

fn identity_owner(server: &Server) -> String {
    server.sql(&format!(
        "select string_agg(user_id::text, ',') from external_identities \
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ))
}

#[tokio::test]
async fn first_administrator_owns_the_allocated_personal_library() {
    let config = ServerConfig::new(Keys::None);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");

    assert_eq!(
        server.sql(&format!(
            "select username || '|' || display_name from users where id = {OWNER}"
        )),
        format!("{OWNER_USERNAME}|{OWNER_DISPLAY_NAME}")
    );
    let library = server.sql(&format!(
        "select library_id from personal_libraries where user_id = {OWNER}"
    ));
    assert_eq!(library, OWNER_LIBRARY.to_string());
    assert_eq!(
        server.sql(&format!("select kind from library where id = {library}")),
        "personal"
    );
    assert_eq!(identity_owner(&server), OWNER.to_string());
    assert_eq!(
        server.sql(&format!(
            "select count(*) from external_identities where user_id = {OWNER}"
        )),
        "1"
    );
}

#[tokio::test]
async fn bootstrap_identity_stays_unique_across_restarts() {
    let recovery = ApiToken::new("recoverytoken");
    let config = || ServerConfig::owner_keys(KeySpec::read_write(&recovery), vec![]);
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");

    let server = server.restart(config()).await.expect("server restarts");

    assert_eq!(identity_owner(&server), OWNER.to_string());
}

#[tokio::test]
async fn completed_bootstrap_never_rewrites_changed_oidc_ownership() {
    let recovery = ApiToken::new("recoverytoken");
    let config = || ServerConfig::owner_keys(KeySpec::read_write(&recovery), vec![]);
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         update external_identities set user_id = {BOB}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));

    let server = server.restart(config()).await.expect("server restarts");

    assert_eq!(identity_owner(&server), BOB.to_string());
    server.sql(&format!(
        "update external_identities set user_id = {OWNER}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));
    let server = server.restart(config()).await.expect("server restarts");
    assert_eq!(identity_owner(&server), OWNER.to_string());
    let current = server
        .api()
        .get("/keys/current")
        .key(&recovery)
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

#[tokio::test]
async fn keyless_oidc_starts_without_an_implicit_recovery_credential() {
    let server = Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let api = server.api();
    assert_eq!(server.sql("select count(*) from api_keys"), "0");

    for token in ["", "xotero-dev-key", "recoverytoken", "unknown-token"] {
        let current = api
            .get("/keys/current")
            .header("Zotero-API-Key", token)
            .send()
            .await;
        assert_eq!(
            current.status,
            StatusCode::FORBIDDEN,
            "{token:?}: {current:?}"
        );
    }
}
