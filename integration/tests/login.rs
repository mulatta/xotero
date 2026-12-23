use reqwest::StatusCode;

use crate::support::ids::ApiToken;
use crate::support::seed::BOB;
use crate::support::server::{
    Server, ServerConfig, OIDC_ISSUER, OIDC_SUBJECT, OWNER_DISPLAY_NAME, OWNER_USERNAME,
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
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let owner = server.owner();

    assert_eq!(
        server.sql("select username || '|' || display_name || '|' || id from users"),
        format!("{OWNER_USERNAME}|{OWNER_DISPLAY_NAME}|{owner}")
    );
    assert_eq!(
        server.sql(
            "select count(*) from users u \
             join personal_libraries p on p.user_id = u.id \
             join library l on l.id = p.library_id and l.kind = 'personal'"
        ),
        "1"
    );
    assert_eq!(server.sql("select count(*) from library"), "1");
    assert_eq!(identity_owner(&server), owner);
    assert_eq!(
        server.sql(&format!(
            "select count(*) from external_identities where user_id = '{owner}'"
        )),
        "1"
    );
}

#[tokio::test]
async fn bootstrap_identity_stays_unique_across_restarts() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let owner = server.owner().to_owned();

    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("server restarts");

    assert_eq!(identity_owner(&server), owner);
}

#[tokio::test]
async fn completed_bootstrap_never_rewrites_changed_oidc_ownership() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let owner = server.owner().to_owned();
    server.sql(&format!(
        "insert into users (id, username, display_name) values ('{BOB}', 'bob', 'Bob');
         update external_identities set user_id = '{BOB}'
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));

    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("server restarts");

    assert_eq!(identity_owner(&server), BOB);
    server.sql(&format!(
        "update external_identities set user_id = '{owner}'
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));
    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("server restarts");
    assert_eq!(identity_owner(&server), owner);
}

#[tokio::test]
async fn a_fresh_instance_has_no_key_and_accepts_no_token() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    assert_eq!(server.sql("select count(*) from api_keys"), "0");

    for token in ["xoterodevkey", "recoverytoken", "unknowntoken"] {
        let listed = api
            .get("/v1/libraries")
            .bearer(&ApiToken::new(token))
            .send()
            .await;
        assert_eq!(
            listed.status,
            StatusCode::UNAUTHORIZED,
            "{token:?}: {listed:?}"
        );
    }
}
