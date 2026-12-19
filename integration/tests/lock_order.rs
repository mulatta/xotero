use reqwest::StatusCode;
use serde_json::json;

use crate::support::fixtures::seed_listing;
use crate::support::ids::ApiToken;
use crate::support::server::{Keys, Server, ServerConfig, StatementLogging};
use crate::support::services::Services;
use crate::support::sessions::password_session;

async fn logging_server(services: &Services) -> (StatementLogging<'_>, ApiToken) {
    let server = Server::start(services, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    let server = server
        .log_statements(ServerConfig::new(Keys::None))
        .await
        .expect("server logs statements");
    (server, key)
}

fn locks(statements: &[String]) -> Vec<(&str, &str)> {
    let mut locks = Vec::new();
    for statement in statements {
        let words: Vec<_> = statement.split_whitespace().collect();
        if let [.., "for", mode @ ("share" | "update")] = words.as_slice() {
            let table = words
                .windows(2)
                .position(|pair| pair[1] == "from" && !pair[0].ends_with("(epoch"))
                .and_then(|index| words.get(index + 2))
                .unwrap_or_else(|| panic!("missing table in {statement}"));
            locks.push((*table, *mode));
        }
    }
    locks.dedup();
    locks
}

#[tokio::test]
async fn key_revocation() {
    let services = Services::dedicated().await;
    let (server, _) = logging_server(&services).await;
    let api = server.api();
    let scope = json!({
        "user": {"library": true, "notes": false, "write": false, "files": false},
        "groups": {"all": {"library": false, "write": false}, "individual": []}
    });
    server.sql("select setval(pg_get_serial_sequence('api_keys', 'id'), 8000)");
    let session = password_session(&server, "alice").await;
    let mut targets = Vec::new();
    for name in ["Key target", "Session target"] {
        let issued = api
            .post("/xotero/me/keys")
            .bearer(&session.access)
            .json(&json!({"name": name, "access": scope}))
            .send()
            .await;
        assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
        let issued = issued.json();
        targets.push((
            issued["id"].as_i64().expect("issued key ID"),
            ApiToken::new(issued["token"].as_str().expect("issued token")),
        ));
    }
    let path = |id: i64| format!("/xotero/me/keys/{id}");

    let (response, statements) = server
        .statements_during(api.delete("/keys/current").key(&targets[0].1).send())
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_itself = locks(&statements);
    let (response, statements) = server
        .statements_during(
            api.delete(&path(targets[1].0))
                .bearer(&session.access)
                .send(),
        )
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_session = locks(&statements);

    let before = [
        ("library", "share"),
        ("groups", "share"),
        ("users", "share"),
        ("personal_libraries", "share"),
    ];
    let grants = [
        ("api_key_user_permissions", "share"),
        ("group_memberships", "share"),
    ];
    assert_eq!(
        by_itself,
        [&before[..], &[("api_keys", "update")], &grants[..]].concat()
    );
    assert_eq!(
        by_session,
        [
            &before[..],
            &[("sessions", "share"), ("api_keys", "update")],
            &grants[..],
        ]
        .concat()
    );
}
