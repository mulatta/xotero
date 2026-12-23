use crate::support::server::{Server, ServerConfig};
use crate::support::services::Services;

#[tokio::test]
async fn the_current_schema_enforces_blob_retirement_and_storage_policy_constraints() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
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
            "insert into blob_retirements (blob_key, not_before) values ('xotero-mark', now())",
            "blob_retirements_blob_key_check",
        ),
        (
            "insert into blob_retirements (blob_key, not_before, mark) \
             values (repeat('a', 64), now(), 1)",
            "blob_retirements_state_check",
        ),
        (
            "insert into blob_retirements (blob_key, mark) values (repeat('a', 64), 1)",
            "blob_retirements_state_check",
        ),
        (
            "insert into blob_retirements (blob_key) values (repeat('a', 64))",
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
