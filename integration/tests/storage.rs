use crate::support::ids::ApiToken;
use crate::support::server::{KeySpec, Server, ServerConfig};
use crate::support::services::Services;

fn writer() -> ApiToken {
    ApiToken::new("StorageWriter23456789AB")
}

fn reader() -> ApiToken {
    ApiToken::new("StorageReader23456789AB")
}

fn config() -> ServerConfig {
    ServerConfig::owner_keys(
        KeySpec::read_write(&writer()),
        vec![KeySpec::read_only(&reader())],
    )
}

#[tokio::test]
async fn the_current_schema_enforces_blob_retirement_and_storage_policy_constraints() {
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    for (statement, constraint) in [
        (
            "insert into storage_policy values (false, 0)",
            "storage_policy_singleton_check",
        ),
        (
            "update storage_policy set max_issued_presign_ttl = -1",
            "storage_policy_max_issued_presign_ttl_check",
        ),
        (
            "insert into blob_retirements (blob_key, not_before) values ('', now())",
            "blob_retirements_blob_key_check",
        ),
        (
            "insert into blob_retirements (blob_key, not_before, mark) values ('x', now(), 1)",
            "blob_retirements_state_check",
        ),
        (
            "insert into blob_retirements (blob_key, mark) values ('x', 1)",
            "blob_retirements_state_check",
        ),
        (
            "insert into blob_retirements (blob_key) values ('x')",
            "blob_retirements_state_check",
        ),
    ] {
        let error = server.try_sql(statement).expect_err(statement);
        assert!(
            error.contains(&format!("violates check constraint \"{constraint}\"")),
            "{statement}: {error}"
        );
    }
}
