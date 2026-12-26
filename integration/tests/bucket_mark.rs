use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::restored::{on_bucket, COMMAND};
use crate::support::locks::Holder;
use crate::support::relay::Relay;
use crate::support::s3::Bucket;
use crate::support::seed::key_auth;
use crate::support::server::{DatabaseTimeouts, Server, ServerConfig, Stopped};
use crate::support::services::{bucket_name, Services};
use crate::support::sync::{alone, with_item, Desk};
use crate::upload_traces::ended;

pub const MARK: &str = "xotero-mark";
const BEHIND: &str = "The database is behind its bucket";
const NEXT_LOOK: Duration = Duration::from_secs(75);
const SOON: Duration = Duration::from_secs(30);

async fn mark(stopped: &Stopped<'_>) -> i64 {
    let mark = left_in(&stopped.bucket()).await;
    mark["number"].as_i64().expect("a number")
}

async fn left_in(bucket: &Bucket) -> Value {
    let mark = bucket.get(MARK).await.expect("a mark");
    serde_json::from_slice(&mark).expect("a JSON mark")
}

async fn further(stopped: &Stopped<'_>, steps: i64) -> Vec<u8> {
    let mut left = left_in(&stopped.bucket()).await;
    left["number"] = json!(mark(stopped).await + steps);
    left.to_string().into_bytes()
}

fn counted(stopped: &Stopped<'_>) -> i64 {
    stopped
        .sql("select bucket_mark from instance")
        .parse()
        .expect("a number")
}

async fn started(stopped: Stopped<'static>) -> Server<'static> {
    stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts")
}

pub fn warned_of(log: &str, ours: &str, theirs: Option<&str>) {
    let whose = match theirs {
        Some(theirs) => format!("is of another database. It names {theirs:?}."),
        None => "cannot be read, so it may be of another database.".to_owned(),
    };
    for words in [
        &format!("The mark in this bucket {whose} This database is {ours:?}."),
        "delete",
        "Check the name of the bucket.",
        "--take-over-bucket",
        "no other installation uses",
    ] {
        assert!(log.contains(words), "{words}: {log}");
    }
}

pub fn deletes_nothing(log: &str, waiting: usize) {
    for words in [
        "deletes nothing from the bucket",
        &format!("Keys that wait for their delete: {waiting}."),
    ] {
        assert!(log.contains(words), "{words}: {log}");
    }
}

async fn logged(server: &Server<'_>, words: &str) {
    let deadline = Instant::now() + NEXT_LOOK;
    while !server.log().contains(words) {
        assert!(Instant::now() < deadline, "{words}: {}", server.log());
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn change(desk: &Desk) {
    with_item(desk, json!({"title": "a change"})).await;
}

#[tokio::test]
async fn a_restored_database_is_not_served_before_the_command() {
    let (server, desk) = alone().await;
    let dump = server.backup();
    change(&desk).await;
    let stopped = server.stop().await;
    stopped.restore(&dump);
    let refused = stopped.refused(ServerConfig::new()).await;
    assert_eq!(refused.status.code(), Some(78), "{}", refused.log);
    assert!(refused.log.contains(BEHIND), "{}", refused.log);
    assert!(refused.log.contains("xotero restored"), "{}", refused.log);
    assert!(!refused.log.contains("listening"), "{}", refused.log);
    let refused = stopped.refused(ServerConfig::new()).await;
    assert_eq!(refused.status.code(), Some(78), "{}", refused.log);

    let run = stopped.run(&COMMAND).await;
    assert!(run.status.success(), "{}", run.log);
    let again = started(stopped).await.stop().await;
    started(again).await;
}

#[tokio::test]
async fn a_backup_from_before_an_earlier_restore_is_noticed() {
    let (server, desk) = alone().await;
    let oldest = server.backup();
    change(&desk).await;
    let stopped = server.stop().await;
    let run = stopped.run(&COMMAND).await;
    assert!(run.status.success(), "{}", run.log);
    let stopped = started(stopped).await.stop().await;
    stopped.restore(&oldest);
    let refused = stopped.refused(ServerConfig::new()).await;
    assert_eq!(refused.status.code(), Some(78), "{}", refused.log);
}

#[tokio::test]
async fn a_server_that_stops_and_starts_is_never_refused() {
    let (server, desk) = alone().await;
    change(&desk).await;
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
    let server = started(stopped).await;
    let desk = desk.on(&server);
    change(&desk).await;
    let stopped = server.crash();
    assert!(mark(&stopped).await <= counted(&stopped));
    started(started(stopped).await.crash()).await;
}

#[tokio::test]
async fn a_mark_that_never_reached_the_bucket_refuses_nobody() {
    let (server, desk) = alone().await;
    let stopped = server.stop().await;
    let before = mark(&stopped).await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    relay.break_method("PUT");
    let through = || ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::new()
    };
    let server = stopped.start(through()).await.expect("the server starts");
    change(&desk.on(&server)).await;
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, before);
    assert!(counted(&stopped) > before);
    relay.mend();
    let stopped = stopped
        .start(through())
        .await
        .expect("the server starts")
        .stop()
        .await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
}

#[tokio::test]
async fn a_mark_is_written_only_after_the_database_has_counted_it() {
    let (server, desk) = alone().await;
    change(&desk).await;
    server.sql(
        "create function no_commit() returns trigger language plpgsql as $$ \
         begin raise exception 'the commit fails'; end $$; \
         create constraint trigger no_commit after update on instance \
         deferrable initially deferred for each row execute function no_commit()",
    );
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
    stopped.sql("drop trigger no_commit on instance");
    started(stopped).await;
}

#[tokio::test]
async fn a_server_that_finds_no_mark_serves_and_leaves_one() {
    let (server, desk) = alone().await;
    change(&desk).await;
    let stopped = server.stop().await;
    stopped.bucket().delete(MARK).await;
    let server = started(stopped).await;
    assert!(
        server.log().contains("the bucket has no mark"),
        "{}",
        server.log()
    );
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
}

#[tokio::test]
async fn a_server_that_cannot_reach_its_bucket_serves_until_it_knows_better() {
    let (server, desk) = alone().await;
    let dump = server.backup();
    change(&desk).await;
    let stopped = server.stop().await;
    let marked = mark(&stopped).await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    relay.break_method("GET");
    let through = || ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::new()
    };
    let server = stopped.start(through()).await.expect("the server starts");
    change(&desk.on(&server)).await;
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, marked, "an unread mark stays");

    stopped.restore(&dump);
    let server = stopped.start(through()).await.expect("the server starts");
    let live = server.api().get("/health/live").send().await;
    assert_eq!(live.status, StatusCode::NO_CONTENT, "{live:?}");
    relay.mend();
    let (status, log, stopped) = server.exit().await;
    assert_eq!(status.and_then(|status| status.code()), Some(78), "{log}");
    assert!(log.contains(BEHIND), "{log}");
    assert_eq!(mark(&stopped).await, marked, "the evidence stays");
}

#[tokio::test]
async fn an_idle_server_leaves_the_mark_alone() {
    let services = Services::dedicated().await;
    let server = Server::start(&services, ServerConfig::new())
        .await
        .expect("server starts");
    let keys = key_auth(&server);
    let library = crate::support::seed::personal_library(&server, server.owner());
    let desk = Desk::open(&server, &keys.owner.token, &library).await;
    let stopped = server.stop().await;
    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
    let marked = server.sql("select bucket_mark from instance");
    let desk = desk.on(&server);
    desk.cells().await;
    let ready = server.api().get("/health/ready").send().await;
    assert_eq!(ready.status, StatusCode::NO_CONTENT, "{ready:?}");
    let stopped = server.stop().await;
    assert_eq!(counted(&stopped).to_string(), marked);
    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
    let started = server.sql("select bucket_mark from instance");
    change(&desk.on(&server)).await;
    let stopped = server.stop().await;
    assert_eq!(counted(&stopped).to_string(), {
        let started: i64 = started.parse().expect("a number");
        (started + 1).to_string()
    });
}

#[tokio::test]
async fn a_database_that_loses_its_last_commits_in_a_crash_is_not_refused() {
    let services = Services::dedicated().await;
    for sql in [
        "alter system set synchronous_commit = off",
        "alter system set wal_writer_delay = '10s'",
        "select pg_reload_conf()",
    ] {
        services.psql("postgres", "postgres", sql);
    }
    let server = Server::start(&services, ServerConfig::new())
        .await
        .expect("server starts");
    let stopped = server.stop().await;
    services.psql("postgres", "postgres", "checkpoint");
    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
    services.crash_postgres().await;
    let stopped = server.crash();
    assert_eq!(mark(&stopped).await, counted(&stopped));
    stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
}

#[tokio::test]
async fn a_mark_that_arrives_after_the_command_refuses_nobody() {
    let (server, desk) = alone().await;
    let dump = server.backup();
    change(&desk).await;
    let stopped = server.stop().await;
    let sent = further(&stopped, 1).await;
    stopped.restore(&dump);
    let run = stopped.run(&COMMAND).await;
    assert!(run.status.success(), "{}", run.log);
    stopped.bucket().put(MARK, &sent).await;
    started(stopped).await;
}

#[tokio::test]
async fn a_new_database_beside_a_used_bucket_is_served() {
    let (server, desk) = alone().await;
    change(&desk).await;
    let stopped = server.stop().await;
    let used = further(&stopped, 100).await;
    stopped.bucket().put(MARK, &used).await;
    stopped.sql("update instance set id = gen_random_uuid(), bucket_mark = 0");
    let server = started(stopped).await;
    change(&desk.on(&server)).await;
    let ready = server.api().get("/health/ready").send().await;
    assert_eq!(ready.status, StatusCode::NO_CONTENT, "{ready:?}");
    let stopped = server.crash();
    let stopped = started(stopped).await.stop().await;
    assert_eq!(stopped.bucket().get(MARK).await, Some(used));
    assert_eq!(counted(&stopped), 0);
}

#[tokio::test]
async fn a_server_leaves_a_foreign_mark_and_the_command_still_stops_at_it() {
    let foreign = br#"{"database":"another","number":7,"served_ms":1}"#;
    let unreadable = b"not a mark";
    tokio::join!(
        left_alone(foreign, Some("another")),
        left_alone(unreadable, None)
    );
}

async fn left_alone(foreign: &[u8], database: Option<&str>) {
    let (server, desk) = alone().await;
    let stopped = server.stop().await;
    let bucket = stopped.bucket();
    let theirs = "00".repeat(32);
    bucket.put(&theirs, b"a file of another").await;
    bucket.put(MARK, foreign).await;
    let ours = stopped.sql("select id from instance");

    let server = started(stopped).await;
    warned_of(&server.log(), &ours, database);
    assert!(
        server.log().contains("leaves that mark alone"),
        "{}",
        server.log()
    );
    assert!(server.log().contains("is not noticed"), "{}", server.log());
    change(&desk.on(&server)).await;
    assert_eq!(bucket.get(MARK).await.as_deref(), Some(foreign));

    let next = br#"{"database":"a third","number":1}"#;
    bucket.put(MARK, next).await;
    logged(&server, r#""a third""#).await;
    assert_eq!(bucket.get(MARK).await.as_deref(), Some(&next[..]));
    let written = server.dir().join("serve.log");
    let stopped = server.stop().await;
    assert_eq!(bucket.get(MARK).await.as_deref(), Some(&next[..]));
    let log = std::fs::read_to_string(written).expect("the log of the server");
    assert_eq!(log.matches(r#""a third""#).count(), 1, "{log}");

    let run = stopped.run(&COMMAND).await;
    assert_eq!(run.status.code(), Some(1), "{}", run.log);
    warned_of(&run.log, &ours, Some("a third"));
    assert_eq!(bucket.get(MARK).await.as_deref(), Some(&next[..]));
    assert_eq!(stopped.sql("select count(*) from blob_retirements"), "0");
    let run = stopped
        .run(&[&COMMAND[..], &["--take-over-bucket"]].concat())
        .await;
    assert!(run.status.success(), "{}", run.log);
    assert_eq!(stopped.sql("select blob_key from blob_retirements"), theirs);
    let server = started(stopped).await;
    assert!(
        !server.log().contains("another database"),
        "{}",
        server.log()
    );
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
}

#[tokio::test]
async fn a_running_server_does_not_undo_a_take_over_of_its_bucket() {
    let (server, desk) = alone().await;
    let (taker, _) = alone().await;
    let taker = taker.stop().await;
    let bucket = server.bucket();
    let arguments = [&COMMAND[..], &["--take-over-bucket"]].concat();
    let run = on_bucket(&taker, bucket.name(), &arguments).await;
    assert!(run.status.success(), "{}", run.log);
    let taken = bucket.get(MARK).await;
    change(&desk).await;

    let theirs = taker.sql("select id from instance");
    logged(&server, &theirs).await;
    warned_of(
        &server.log(),
        &server.sql("select id from instance"),
        Some(&theirs),
    );
    assert_eq!(bucket.get(MARK).await, taken);
    let live = server.api().get("/health/live").send().await;
    assert_eq!(live.status, StatusCode::NO_CONTENT, "{live:?}");

    bucket.delete(MARK).await;
    let stopped = server.stop().await;
    assert_eq!(mark(&stopped).await, counted(&stopped));
}

async fn taken_over_after_the_read(marked: bool) {
    let (taker, _) = alone().await;
    let taker = taker.stop().await;
    let (server, desk) = alone().await;
    let patient = ServerConfig {
        database_timeouts: Some(DatabaseTimeouts {
            statement_seconds: 60,
            lock_seconds: 60,
        }),
        ..ServerConfig::new()
    };
    let server = server.restart(patient).await.expect("the server starts");
    let bucket = server.bucket();
    if !marked {
        bucket.delete(MARK).await;
    }
    let waits = "0f".repeat(32);
    bucket
        .put(&waits, b"a file that waits for its delete")
        .await;
    server.sql(&format!(
        "insert into blob_retirements (blob_key, not_before) \
         values ('{waits}', clock_timestamp() - interval '1 second')"
    ));
    change(&desk.on(&server)).await;

    let holder = Holder::over(server.session(), "select from instance for update");
    let counting = format!(
        "select count(*) from pg_stat_activity where {} = any(pg_blocking_pids(pid))",
        holder.pid
    );
    let deadline = Instant::now() + NEXT_LOOK;
    while server.sql(&counting) != "1" {
        assert!(Instant::now() < deadline, "the server read no mark");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let arguments = [&COMMAND[..], &["--take-over-bucket"]].concat();
    let run = on_bucket(&taker, bucket.name(), &arguments).await;
    assert!(run.status.success(), "{}", run.log);
    let taken = left_in(&bucket).await;
    holder.rollback();

    let theirs = taker.sql("select id from instance");
    let deadline = Instant::now() + SOON;
    while !server.log().contains(&theirs) {
        assert_eq!(left_in(&bucket).await, taken, "the server wrote its mark");
        assert!(Instant::now() < deadline, "{}", server.log());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(left_in(&bucket).await, taken);
    let ours = server.sql("select id from instance");
    let log = server.log();
    assert!(
        log.contains("The bucket refused the mark of this server"),
        "{log}"
    );
    warned_of(&log, &ours, Some(&theirs));
    deletes_nothing(&log, 1);
    let live = server.api().get("/health/live").send().await;
    assert_eq!(live.status, StatusCode::NO_CONTENT, "{live:?}");
    let log = ended(server.collect_with(&ServerConfig::new()), 0).await;
    assert!(bucket.contains(&waits).await);
    deletes_nothing(&log, 1);
}

#[tokio::test]
async fn a_take_over_after_a_server_read_its_mark_is_not_written_over() {
    taken_over_after_the_read(true).await;
}

#[tokio::test]
async fn a_take_over_after_a_server_found_no_mark_is_not_written_over() {
    taken_over_after_the_read(false).await;
}

#[tokio::test]
async fn a_server_behind_its_bucket_ends_once_the_foreign_mark_is_gone() {
    let (server, desk) = alone().await;
    let dump = server.backup();
    change(&desk).await;
    let stopped = server.stop().await;
    let bucket = stopped.bucket();
    let own = bucket.get(MARK).await.expect("a mark");
    stopped.restore(&dump);
    bucket.put(MARK, b"not a mark").await;
    let server = started(stopped).await;
    bucket.put(MARK, &own).await;
    logged(&server, BEHIND).await;
    let (status, log, _) = server.exit().await;
    assert_eq!(status.and_then(|status| status.code()), Some(78), "{log}");
    assert_eq!(bucket.get(MARK).await, Some(own));
}

#[tokio::test]
async fn a_running_server_says_each_minute_that_it_serves_also_when_nothing_changes() {
    let services = Services::dedicated().await;
    for sql in [
        "alter system set autovacuum = off",
        "select pg_reload_conf()",
    ] {
        services.psql("postgres", "postgres", sql);
    }
    let server = Server::start(&services, ServerConfig::new())
        .await
        .expect("server starts")
        .restart(ServerConfig::new())
        .await
        .expect("the server starts");
    let bucket = server.bucket();
    let first = left_in(&bucket).await;
    let deadline = Instant::now() + Duration::from_secs(75);
    let mut next = first.clone();
    while next["served_ms"] == first["served_ms"] {
        assert!(Instant::now() < deadline, "{next} stays as it is");
        tokio::time::sleep(Duration::from_secs(1)).await;
        next = left_in(&bucket).await;
    }
    assert!(
        next["served_ms"].as_i64() > first["served_ms"].as_i64(),
        "{next}"
    );
    assert_eq!(next["number"], first["number"], "nothing changed");
    assert_eq!(next["database"], first["database"]);
}

#[tokio::test]
async fn a_bucket_that_never_answers_does_not_keep_the_server_from_starting() {
    let (server, _) = alone().await;
    let mut stopped = server.stop().await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    for method in ["GET", "PUT"] {
        relay.silence(method, MARK);
        let through = ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            ..ServerConfig::new()
        };
        let server = stopped
            .start(through)
            .await
            .unwrap_or_else(|failure| panic!("{method}: {failure:?}"));
        relay.mend();
        stopped = server.stop().await;
    }
}

#[tokio::test]
async fn a_server_whose_bucket_does_not_exist_names_it_and_is_not_ready() {
    let (server, _) = alone().await;
    let absent = bucket_name("a-bucket-that-nobody-made");
    let elsewhere = ServerConfig {
        environment: vec![("XOTERO_S3_BUCKET", absent.clone())],
        ..ServerConfig::new()
    };
    let server = server.restart(elsewhere).await.expect("the server starts");
    let expected = format!("there is no bucket named {absent:?}");
    assert!(server.log().contains(&expected), "{}", server.log());
    let ready = server.api().get("/health/ready").send().await;
    assert_eq!(ready.status, StatusCode::SERVICE_UNAVAILABLE, "{ready:?}");
}
