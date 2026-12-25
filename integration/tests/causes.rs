use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::{Request, Response};
use crate::support::fixtures::listing_server;
use crate::support::locks::{blocked_by, Holder};
use crate::support::server::{Server, OWNER_USERNAME};
use crate::support::sessions::{password_session, PASSWORD, REFRESH};
use crate::support::sync::{alone, create, id};

const SECRET: &str = "a value of the user";
const IDENTITIES: &str = "/v1/admin/users/{id}/identities";

async fn cut(server: &Server<'_>, table: &str, request: Request) -> Response {
    let holder = Holder::begin(
        server,
        &format!("lock table {table} in access exclusive mode"),
    );
    let request = tokio::spawn(request.send());
    let backend = blocked_by(server, holder.pid, &[&request]).await;
    server.sql(&format!("select pg_terminate_backend({backend})"));
    let answer = request.await.unwrap();
    holder.rollback();
    answer
}

fn failed(answer: &Response) {
    assert_eq!(
        answer.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{answer:?}"
    );
    assert!(answer.body.is_empty(), "{answer:?}");
    assert!(answer.single("Retry-After").is_err(), "{answer:?}");
}

fn names(server: &Server<'_>, method: &str, route: &str, causes: &[&str]) {
    let log = server.log();
    assert!(
        log.lines().any(|line| line.contains("ERROR")
            && line.contains(method)
            && line.contains(route)
            && causes.iter().all(|cause| line.contains(cause))),
        "{method} {route} {causes:?}:\n{log}"
    );
}

#[tokio::test]
async fn a_key_route_that_loses_the_database_logs_the_sqlstate() {
    let listing = listing_server().await;
    let server = &listing.server;
    let alice = password_session(server, "alice").await.access;
    let request = server.api().get("/v1/me/keys").bearer(&alice);
    failed(&cut(server, "api_keys", request).await);
    names(server, "GET", "/v1/me/keys", &["SQLSTATE 57P01"]);
}

#[tokio::test]
async fn a_group_route_that_loses_the_database_logs_the_sqlstate() {
    let listing = listing_server().await;
    let server = &listing.server;
    let alice = password_session(server, "alice").await.access;
    let request = server.api().get("/v1/groups").bearer(&alice);
    failed(&cut(server, "groups", request).await);
    names(server, "GET", "/v1/groups", &["SQLSTATE 57P01"]);
}

#[tokio::test]
async fn an_administration_route_that_loses_the_database_logs_the_sqlstate() {
    let listing = listing_server().await;
    let server = &listing.server;
    let alice = password_session(server, "alice").await.access;
    let request = server
        .api()
        .post(&IDENTITIES.replace("{id}", server.owner()))
        .bearer(&alice)
        .json(&json!({"issuer": "https://id.example.test", "subject": "another"}));
    failed(&cut(server, "external_identities", request).await);
    names(server, "POST", IDENTITIES, &["SQLSTATE 57P01"]);
}

#[tokio::test]
async fn a_session_route_that_loses_the_database_logs_the_sqlstate() {
    let listing = listing_server().await;
    let server = &listing.server;
    let pair = password_session(server, "alice").await;
    let request = server
        .api()
        .post(REFRESH)
        .json(&json!({"refreshToken": pair.refresh}));
    failed(&cut(server, "refresh_tokens", request).await);
    names(server, "POST", REFRESH, &["SQLSTATE 57P01"]);
}

#[tokio::test]
async fn an_account_route_that_loses_the_database_logs_the_sqlstate() {
    let listing = listing_server().await;
    let server = &listing.server;
    let alice = password_session(server, "alice").await.access;
    let request = server
        .api()
        .post("/v1/me/password")
        .bearer(&alice)
        .json(&json!({"currentPassword": PASSWORD, "newPassword": "another long password"}));
    failed(&cut(server, "audit_events", request).await);
    names(server, "POST", "/v1/me/password", &["SQLSTATE 57P01"]);
}

#[tokio::test]
async fn a_500_names_the_constraint_and_the_table_and_not_the_failing_row() {
    let listing = listing_server().await;
    let server = &listing.server;
    let alice = password_session(server, "alice").await.access;
    server.sql(&format!(
        "alter table external_identities add constraint closed check (subject <> '{SECRET}')"
    ));
    let detail = server
        .try_sql(&format!(
            "insert into external_identities (issuer, subject, user_id) \
             values ('https://id.example.test', '{SECRET}', '{}')",
            server.owner()
        ))
        .expect_err("the constraint refuses the row");
    assert!(detail.contains(SECRET), "{detail}");

    let answer = server
        .api()
        .post(&IDENTITIES.replace("{id}", server.owner()))
        .bearer(&alice)
        .json(&json!({"issuer": "https://id.example.test", "subject": SECRET}))
        .send()
        .await;
    failed(&answer);
    names(
        server,
        "POST",
        IDENTITIES,
        &[
            "SQLSTATE 23514",
            "constraint closed",
            "table external_identities",
        ],
    );
    assert!(!server.log().contains(SECRET), "{}", server.log());
}

#[tokio::test]
async fn a_500_of_a_key_or_a_record_does_not_log_the_message_of_the_database() {
    let (server, desk) = alone().await;
    let session = password_session(&server, OWNER_USERNAME).await.access;
    for (table, column) in [("api_keys", "name"), ("cells", "value")] {
        server.sql(&format!(
            "create function refuse_{table}() returns trigger language plpgsql as \
             $$ begin raise exception 'refused %', new.{column}; end $$; \
             create trigger refuse before insert on {table} \
             for each row execute function refuse_{table}()"
        ));
    }

    let key = server
        .api()
        .post("/v1/me/keys")
        .bearer(&session)
        .json(&json!({"name": SECRET, "libraries": []}))
        .send()
        .await;
    failed(&key);
    names(&server, "POST", "/v1/me/keys", &["SQLSTATE P0001"]);

    let command = create(&id(), "item", &id(), None, json!({"title": SECRET}));
    failed(&desk.post(&[command]).await);
    names(
        &server,
        "POST",
        "/v1/libraries/{library}/commands",
        &["SQLSTATE P0001"],
    );
    assert!(!server.log().contains(SECRET), "{}", server.log());
}
