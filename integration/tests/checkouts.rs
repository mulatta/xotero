use std::time::{Duration, Instant};

use reqwest::StatusCode;
use tokio::task::JoinHandle;

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library};
use crate::support::locks::Holder;
use crate::support::seed::{self, BOB, BOB_LIBRARY};
use crate::support::server::{DatabasePoolLimits, DatabaseTimeouts, Server, OWNER};

const POOL: usize = 2;
const QUEUED: usize = 20;
const SLOW_READ: Duration = Duration::from_secs(1);

fn hold_library(server: &Server, library: impl std::fmt::Display) -> Holder {
    Holder::begin(
        server,
        &format!("select version from library where id = {library} for update"),
    )
}

fn slow_read(api: &Api, key: &ApiToken) -> JoinHandle<Response> {
    let request = api
        .get(&Library::User(BOB).path("/items/CHKATT22/file"))
        .key(key)
        .timeout(Duration::from_secs(90));
    tokio::spawn(request.send())
}

fn lock_waiters(server: &Server) -> usize {
    server
        .sql(
            "select count(*) from pg_stat_activity \
             where datname = current_database() and wait_event_type = 'Lock' \
               and query like '%for share%'",
        )
        .parse()
        .expect("waiter count is an integer")
}

async fn every_connection_waits(server: &Server<'_>, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while lock_waiters(server) < count {
        assert!(
            Instant::now() < deadline,
            "the slow reads never held every connection"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn restarted(
    pool: usize,
    acquire_timeout_seconds: u32,
    lock_seconds: u32,
) -> (Server<'static>, seed::KeyAuth) {
    let (server, keys) = seed::key_auth_server().await;
    let mut config = seed::key_auth_config();
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: pool as u32,
        acquire_timeout_seconds,
    });
    config.database_timeouts = Some(DatabaseTimeouts {
        statement_seconds: 30,
        lock_seconds,
    });
    (server.restart(config).await.expect("server restarts"), keys)
}

#[tokio::test]
async fn another_accounts_read_waits_about_one_checkout_behind_a_flood_of_slow_reads() {
    let (server, keys) = restarted(POOL, 30, SLOW_READ.as_secs() as u32).await;
    let api = server.api();
    let holder = hold_library(&server, BOB_LIBRARY);
    let flood: Vec<_> = (0..POOL + QUEUED)
        .map(|_| slow_read(&api, &keys.bob_full.token))
        .collect();
    every_connection_waits(&server, POOL).await;

    let started = Instant::now();
    let read = api
        .get(&Library::User(OWNER).path("/items?limit=1"))
        .key(&keys.owner.token)
        .send()
        .await;
    let waited = started.elapsed();
    let still_queued = flood.iter().filter(|read| !read.is_finished()).count();
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert!(
        waited < SLOW_READ * 3,
        "the owner's read waited {waited:?} behind {} queued slow reads",
        POOL + QUEUED
    );
    assert!(
        still_queued > QUEUED / 2,
        "only {still_queued} slow reads were still waiting"
    );

    holder.rollback();
    for read in flood {
        read.await.expect("slow read finishes");
    }
}

#[tokio::test]
async fn a_checkout_past_the_deadline_answers_503_within_the_acquire_timeout() {
    let (server, keys) = restarted(1, 1, 10).await;
    let api = server.api();
    let holder = hold_library(&server, BOB_LIBRARY);
    let occupying = slow_read(&api, &keys.bob_full.token);
    every_connection_waits(&server, 1).await;

    let started = Instant::now();
    let refused = api
        .get(&Library::User(OWNER).path("/items?limit=1"))
        .key(&keys.owner.token)
        .send()
        .await;
    let waited = started.elapsed();
    assert_eq!(
        refused.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{refused:?}"
    );
    assert_eq!(refused.header("Retry-After"), Some("1"), "{refused:?}");
    assert!(
        waited < Duration::from_millis(1700),
        "the refusal took {waited:?} for a one second acquire timeout"
    );

    holder.rollback();
    occupying.await.expect("occupying read finishes");
}

#[tokio::test]
async fn a_waiter_the_client_abandons_gives_up_its_place() {
    let (server, keys) = restarted(1, 5, 10).await;
    let api = server.api();
    let holder = hold_library(&server, BOB_LIBRARY);
    let occupying = slow_read(&api, &keys.bob_full.token);
    every_connection_waits(&server, 1).await;

    let abandoned: Vec<_> = (0..4)
        .map(|_| {
            let request = api
                .get(&Library::User(OWNER).path("/items?limit=1"))
                .key(&keys.owner.token)
                .timeout(Duration::from_millis(300));
            tokio::spawn(request.try_send())
        })
        .collect();
    for request in abandoned {
        assert!(request
            .await
            .expect("abandoned request ends")
            .is_err_and(|error| error.is_timeout()));
    }

    holder.rollback();
    occupying.await.expect("occupying read finishes");
    let started = Instant::now();
    let read = api
        .get(&Library::User(OWNER).path("/items?limit=1"))
        .key(&keys.owner.token)
        .send()
        .await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "the read waited {:?} after the abandoned waiters left",
        started.elapsed()
    );
}
