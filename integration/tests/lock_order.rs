use reqwest::StatusCode;
use serde_json::json;

use crate::authorize::{authorized, exchanged, listed};
use crate::support::fixtures::seed_listing;
use crate::support::ids::ApiToken;
use crate::support::server::{Server, ServerConfig, StatementLogging};
use crate::support::services::Services;
use crate::support::sessions::password_session;

async fn logging_server(services: &Services) -> (StatementLogging<'_>, ApiToken) {
    let server = Server::start(services, ServerConfig::new())
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    let server = server
        .log_statements(ServerConfig::new())
        .await
        .expect("server logs statements");
    (server, key)
}

fn locks(statements: &[String]) -> Vec<(&str, &str)> {
    let mut locks = Vec::new();
    for statement in statements {
        let words: Vec<_> = statement.split_whitespace().collect();
        let mut rest = words.as_slice();
        let mut of_statement = Vec::new();
        loop {
            let (before, mode, alias) = match rest {
                [before @ .., "for", "key", "share", "of", alias] => {
                    (before, "key share", Some(alias))
                }
                [before @ .., "for", mode @ ("share" | "update"), "of", alias] => {
                    (before, *mode, Some(alias))
                }
                [before @ .., "for", mode @ ("share" | "update")] => (before, *mode, None),
                _ => break,
            };
            let table = match alias {
                Some(alias) => words
                    .windows(3)
                    .find(|named| matches!(named[0], "from" | "join") && named[2] == *alias)
                    .map(|named| named[1]),
                None => words
                    .windows(2)
                    .position(|pair| pair[1] == "from" && !pair[0].ends_with("(epoch"))
                    .and_then(|index| words.get(index + 2))
                    .copied(),
            };
            let table = table.unwrap_or_else(|| panic!("missing table in {statement}"));
            of_statement.push((table, mode));
            rest = before;
        }
        locks.extend(of_statement.into_iter().rev());
    }
    locks.dedup();
    locks
}

#[tokio::test]
async fn key_revocation() {
    let (server, _) = logging_server(Services::shared().await).await;
    let api = server.api();
    let session = password_session(&server, "alice").await;
    let mut targets = Vec::new();
    for name in ["Key target", "Session target"] {
        let issued = api
            .post("/v1/me/keys")
            .bearer(&session.access)
            .json(&json!({"name": name, "libraries": []}))
            .send()
            .await;
        assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
        let issued = issued.json();
        targets.push((
            issued["id"].as_str().expect("issued key ID").to_owned(),
            ApiToken::new(issued["token"].as_str().expect("issued token")),
        ));
    }
    let path = |id: &str| format!("/v1/me/keys/{id}");

    let (response, statements) = server
        .statements_during(
            api.delete("/v1/me/keys/current")
                .bearer(&targets[0].1)
                .send(),
        )
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_itself = locks(&statements);
    let (response, statements) = server
        .statements_during(
            api.delete(&path(&targets[1].0))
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
    let grants = [("group_memberships", "share")];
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

#[tokio::test]
async fn code_exchange() {
    let server = listed().await;
    let code = authorized(&server.api(), false).await;
    let server = server
        .log_statements(ServerConfig::new())
        .await
        .expect("server logs statements");

    let (response, statements) = server
        .statements_during(exchanged(&server.api(), &code))
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(
        locks(&statements),
        [("users", "key share"), ("authorization_codes", "update")]
    );
}
