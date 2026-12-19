use std::process::Command;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::Value;

use crate::support::ids::ApiToken;
use crate::support::locks::{blocked_by, Holder};
use crate::support::process::{NotReady, Probe, Process};
use crate::support::server::{DatabasePoolLimits, KeySpec, Server, ServerConfig};
use crate::support::services::Services;

const GLOBAL_FIXTURES: &str = include_str!("../fixtures/global.json");

#[tokio::test]
async fn healthy_endpoint_and_stale_log_do_not_mark_a_new_child_ready() {
    let services = Services::shared().await;
    let tenant = services.tenant().await;
    let endpoint = services.s3_endpoint();
    let health = format!("{endpoint}/health/ready");
    let marker = "Startup endpoints ready";
    assert!(reqwest::get(&health).await.unwrap().status().is_success());

    let log = tenant.dir.join("probe.log");
    std::fs::write(&log, format!("{marker} {endpoint}\n")).unwrap();
    let mut child = Process::spawn(Command::new("sleep").arg("infinity"), &log);
    let ready = child
        .ready(
            Probe::HttpAfterLog {
                url: &health,
                marker,
                endpoint,
            },
            Duration::ZERO,
        )
        .await;
    assert!(matches!(ready, Err(NotReady::TimedOut)), "{ready:?}");
}

fn config(key: &ApiToken) -> ServerConfig {
    ServerConfig::owner_keys(KeySpec::read_write(key), vec![])
}

#[tokio::test]
async fn saturated_database_pool_times_out_and_recovers() {
    let key = ApiToken::new("pool-fixture-key");
    let mut config = config(&key);
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 1,
        acquire_timeout_seconds: 1,
    });
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let before = api.get("/keys/current").key(&key).send().await;
    assert_eq!(before.status, StatusCode::OK, "{before:?}");

    let holder = Holder::begin(&server, "lock table users in access exclusive mode");
    let occupying = api.get("/keys/current").key(&key);
    let occupying = tokio::spawn(async move { occupying.send().await });
    let backend = blocked_by(&server, holder.pid, &[&occupying]).await;
    let started = Instant::now();
    let waiting = tokio::time::timeout(
        Duration::from_secs(6),
        api.get("/keys/current").key(&key).send(),
    )
    .await;
    let elapsed = started.elapsed();
    let live = tokio::time::timeout(Duration::from_secs(3), api.get("/health/live").send()).await;
    let ready = tokio::time::timeout(Duration::from_secs(4), api.get("/health/ready").send()).await;
    let still_blocked = server.sql(&format!(
        "select {} = any(pg_blocking_pids({backend}))",
        holder.pid
    ));
    holder.rollback();
    let live = live.expect("liveness does not wait for the pool");
    assert_eq!(live.status, StatusCode::NO_CONTENT, "{live:?}");
    let ready = ready.expect("readiness has a bounded wait");
    assert_eq!(ready.status, StatusCode::SERVICE_UNAVAILABLE, "{ready:?}");
    assert_eq!(ready.single("Cache-Control"), Ok("no-store"));

    let waiting = waiting.expect("waiting request returns before the outer deadline");
    assert_eq!(
        waiting.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{waiting:?}"
    );
    let retry_after = waiting.single("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Ok(Ok(1..))), "{waiting:?}");
    assert!(waiting.body.is_empty(), "{waiting:?}");
    assert!(elapsed >= Duration::from_secs(1), "{elapsed:?}");
    assert_eq!(still_blocked, "t");
    let occupying = occupying.await.expect("occupying request finishes");
    assert_eq!(occupying.status, StatusCode::OK, "{occupying:?}");
    let recovered = api.get("/keys/current").key(&key).send().await;
    assert_eq!(recovered.status, StatusCode::OK, "{recovered:?}");
    assert_eq!(recovered.body, before.body);
    let ready = api.get("/health/ready").send().await;
    assert_eq!(ready.status, StatusCode::NO_CONTENT, "{ready:?}");
}

#[tokio::test]
async fn health_probes_match_the_global_fixtures() {
    let key = ApiToken::new("probekey");
    let server = Server::start(Services::shared().await, config(&key))
        .await
        .expect("server starts");
    let api = server.api();
    let fixtures: Vec<Value> = serde_json::from_str(GLOBAL_FIXTURES).expect("global.json parses");
    let probes: Vec<&Value> = fixtures
        .iter()
        .filter(|case| {
            matches!(
                case["contract"].as_str(),
                Some("global.health.live" | "global.health.ready")
            )
        })
        .collect();
    assert_eq!(probes.len(), 2);
    for case in probes {
        let request = &case["request"];
        let expected = &case["response"];
        assert_eq!(request["method"], "GET");
        let path = request["path"].as_str().expect("fixture path");
        let response = api.get(path).send().await;
        assert_eq!(
            Value::from(response.status.as_u16()),
            expected["status"],
            "{path}: {response:?}"
        );
        let headers = expected["headers"].as_object().expect("fixture headers");
        for (name, value) in headers {
            assert_eq!(
                response.single(name),
                Ok(value.as_str().expect("fixture header value")),
                "{path} {name}"
            );
        }
        assert!(response.header("Content-Type").is_none(), "{response:?}");
        assert_eq!(expected["body"], Value::Null);
        assert!(response.body.is_empty(), "{response:?}");
    }
}

#[tokio::test]
async fn server_connects_as_a_database_owner_without_superuser() {
    let key = ApiToken::new("harnesskey");
    let server = Server::start(Services::shared().await, config(&key))
        .await
        .expect("server starts");

    assert_eq!(
        server.sql("select rolsuper from pg_roles where rolname = current_user"),
        "f"
    );
    assert_eq!(
        server.sql(
            "select pg_get_userbyid(datdba) = current_user \
             from pg_database where datname = current_database()"
        ),
        "t"
    );
    assert_eq!(
        server.sql(
            "select count(*) > 0 from pg_stat_activity \
             where datname = current_database() and usename = current_user \
             and pid <> pg_backend_pid()"
        ),
        "t"
    );
}
