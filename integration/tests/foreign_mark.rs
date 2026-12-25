use std::time::{Duration, Instant};

use serde_json::json;

use crate::bucket_mark::{deletes_nothing, warned_of, MARK};
use crate::restored::{on_bucket, COMMAND};
use crate::support::files::{attach, attachment, digest, due, uploaded};
use crate::support::locks::Holder;
use crate::support::relay::{Act, Relay};
use crate::support::server::{Server, ServerConfig, Stopped};
use crate::support::services::Services;
use crate::support::sync::{alone, digest as record_digest, id, purge, Desk};
use crate::upload_traces::ended;

const M1: &[u8] = b"a file that two installations have";
const M2: &[u8] = b"a file whose delete got no answer";
const THEIRS: &[u8] = br#"{"database":"another","number":7}"#;
const READING_LASTS: Duration = Duration::from_secs(10);
const PAST_THE_READING: Duration = Duration::from_secs(12);

async fn named(desk: &Desk, bytes: &[u8]) -> String {
    let record = attachment(desk).await;
    uploaded(desk, bytes).await;
    let outcome = attach(desk, &record, bytes, None).await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    record
}

async fn retired(server: &Server<'_>, desk: &Desk, record: &str, bytes: &[u8]) {
    let cells = desk.cells().await;
    let outcome = desk
        .one(purge(&id(), record, &record_digest(&cells, record)))
        .await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    due(server, bytes);
}

const QUEUE: &str = "select string_agg(r::text, ',' order by blob_key) from blob_retirements r";

fn on(bucket: &str) -> ServerConfig {
    ServerConfig {
        environment: vec![("XOTERO_S3_BUCKET", bucket.to_owned())],
        ..ServerConfig::new()
    }
}

async fn started(stopped: Stopped<'static>, bucket: &str) -> Server<'static> {
    let server = stopped.start(on(bucket)).await;
    server.expect("the server starts")
}

#[tokio::test]
async fn a_file_of_two_installations_in_one_bucket_stays_until_the_take_over() {
    let (first, first_desk) = alone().await;
    let first_record = named(&first_desk, M1).await;
    let bucket = first.bucket();
    let first_id = first.sql("select id from instance");

    let (second, desk) = alone().await;
    let second_id = second.sql("select id from instance");
    let second = started(second.stop().await, bucket.name()).await;
    warned_of(&second.log(), &second_id, Some(&first_id));
    deletes_nothing(&second.log(), 0);
    let desk = desk.on(&second);
    let record = named(&desk, M1).await;
    retired(&second, &desk, &record, M1).await;
    let queue = second.sql(QUEUE);
    for _ in 0..2 {
        let log = ended(second.collect_with(&on(bucket.name())), 0).await;
        assert_eq!(bucket.get(&digest(M1)).await.as_deref(), Some(M1));
        assert_eq!(second.sql(QUEUE), queue);
        warned_of(&log, &second_id, Some(&first_id));
        deletes_nothing(&log, 1);
        assert_eq!(log.matches("The mark in this bucket").count(), 1, "{log}");
    }

    let second = started(second.stop().await, bucket.name()).await;
    deletes_nothing(&second.log(), 1);
    let stopped = second.stop().await;
    let run = on_bucket(&stopped, bucket.name(), &COMMAND).await;
    assert_eq!(run.status.code(), Some(1), "{}", run.log);
    deletes_nothing(&run.log, 1);
    assert_eq!(stopped.sql(QUEUE), queue);
    let take_over = [&COMMAND[..], &["--take-over-bucket"]].concat();
    let run = on_bucket(&stopped, bucket.name(), &take_over).await;
    assert_eq!(run.status.code(), Some(0), "{}", run.log);

    retired(&first, &first_desk, &first_record, M1).await;
    let log = ended(first.collect_with(&ServerConfig::new()), 0).await;
    assert_eq!(bucket.get(&digest(M1)).await.as_deref(), Some(M1));
    warned_of(&log, &first_id, Some(&second_id));
    deletes_nothing(&log, 1);

    let second = started(stopped, bucket.name()).await;
    due(&second, M1);
    ended(second.collect_with(&on(bucket.name())), 0).await;
    assert_eq!(bucket.get(&digest(M1)).await, None);
    assert_eq!(second.sql(QUEUE), "");
}

struct Waiting {
    server: Server<'static>,
    relay: Relay,
}

impl Waiting {
    async fn new() -> Self {
        let (server, desk) = alone().await;
        let relay = Relay::start(Services::shared().await.s3_endpoint());
        let lost = named(&desk, M2).await;
        retired(&server, &desk, &lost, M2).await;
        relay.plan(&digest(M2), &[Act::Lose]);
        ended(server.collect(&relay), 1).await;
        due(&server, M2);
        let queued = named(&desk, M1).await;
        retired(&server, &desk, &queued, M1).await;
        Self { server, relay }
    }

    fn deletes(&self) -> usize {
        [M1, M2]
            .iter()
            .map(|bytes| self.relay.deletes(&digest(bytes)))
            .sum()
    }

    async fn all_deleted(&self) {
        ended(self.server.collect(&self.relay), 0).await;
        assert_eq!(self.server.sql(QUEUE), "");
        for bytes in [M1, M2] {
            assert!(!self.server.bucket().contains(&digest(bytes)).await);
        }
    }
}

#[tokio::test]
async fn a_foreign_mark_that_comes_under_a_running_server_stops_the_deletes_until_it_goes() {
    let waiting = Waiting::new().await;
    let (server, bucket) = (&waiting.server, waiting.server.bucket());
    let own = bucket.get(MARK).await.expect("a mark");
    let ours = server.sql("select id from instance");
    let upload = bucket.begin_upload(&digest(M1)).await;
    let (queue, sent) = (server.sql(QUEUE), waiting.deletes());
    for (foreign, theirs) in [(THEIRS, Some("another")), (&b"not a mark"[..], None)] {
        bucket.put(MARK, foreign).await;
        let log = ended(server.collect(&waiting.relay), 0).await;
        assert_eq!(waiting.deletes(), sent);
        assert_eq!(server.sql(QUEUE), queue);
        warned_of(&log, &ours, theirs);
        deletes_nothing(&log, 2);
        assert_eq!(bucket.get(MARK).await.as_deref(), Some(foreign));
    }
    let part = bucket.put_part(&digest(M1), &upload, M1).await;
    assert!(part.status().is_success(), "the upload in parts goes on");
    bucket.put(MARK, &own).await;
    waiting.all_deleted().await;
}

#[tokio::test]
async fn a_mark_that_the_bucket_does_not_give_stops_the_deletes() {
    let waiting = Waiting::new().await;
    let (server, sent) = (&waiting.server, waiting.deletes());
    let queue = server.sql(QUEUE);
    waiting.relay.silence("GET", MARK);
    let log = ended(server.collect(&waiting.relay), 1).await;
    assert_eq!(waiting.deletes(), sent);
    assert_eq!(server.sql(QUEUE), queue);
    assert!(log.contains("deletes nothing until it can read"), "{log}");
    waiting.relay.mend();
    waiting.all_deleted().await;
}

#[tokio::test]
async fn a_take_over_during_the_deletes_stops_the_rest_of_them() {
    let waiting = Waiting::new().await;
    let (server, relay) = (&waiting.server, &waiting.relay);
    let (first, second) = (digest(M2), digest(M1));
    let row = format!("select r::text from blob_retirements r where blob_key = '{second}'");
    let queued = server.sql(&row);
    let nth = relay.deletes(&first);
    relay.hold(&first, nth);
    let collector = server.collect(relay);
    relay.wait_for(&first, nth + 1).await;
    server.bucket().put(MARK, THEIRS).await;
    tokio::time::sleep(PAST_THE_READING).await;
    relay.release(&first, nth);
    let log = ended(collector, 1).await;
    assert_eq!(relay.deletes(&second), 0);
    for key in [&first, &second] {
        assert!(server.bucket().contains(key).await);
    }
    assert_eq!(server.sql(&row), queued);
    deletes_nothing(&log, 2);
}

#[tokio::test]
async fn a_take_over_while_a_delete_waits_for_its_row_stops_it() {
    let waiting = Waiting::new().await;
    let (server, relay) = (&waiting.server, &waiting.relay);
    let (first, second) = (digest(M2), digest(M1));
    let row = format!("select from blob_retirements where blob_key = '{second}' for update");
    let holder = Holder::over(server.session(), &row);
    let nth = relay.deletes(&first);
    let collector = server.collect(relay);
    relay.wait_for(&first, nth + 1).await;
    server.bucket().put(MARK, THEIRS).await;
    tokio::time::sleep(PAST_THE_READING).await;
    let blocked = format!(
        "select count(*) from pg_stat_activity where {} = any(pg_blocking_pids(pid))",
        holder.pid
    );
    assert_eq!(server.sql(&blocked), "1");
    holder.rollback();
    let log = ended(collector, 0).await;
    assert_eq!(relay.deletes(&second), 0);
    assert!(server.bucket().contains(&second).await);
    deletes_nothing(&log, 1);
}

#[tokio::test]
async fn a_run_reads_the_mark_by_the_time_and_not_by_the_key() {
    let (server, _) = alone().await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    server.sql(
        "insert into blob_retirements (blob_key, not_before) \
         select lpad(to_hex(n), 64, '0'), clock_timestamp() - interval '1 second' \
         from generate_series(1, 100) n",
    );
    let start = Instant::now();
    ended(server.collect(&relay), 0).await;
    let most = 2 + start.elapsed().as_secs() / READING_LASTS.as_secs();
    assert!(relay.reads(MARK) as u64 <= most, "{}", relay.reads(MARK));
    assert_eq!(server.sql("select count(*) from blob_retirements"), "0");
}

#[tokio::test]
async fn the_deletes_go_on_without_a_mark_and_behind_the_own_mark() {
    for behind in [false, true] {
        let (server, desk) = alone().await;
        let record = named(&desk, M1).await;
        retired(&server, &desk, &record, M1).await;
        let stopped = server.stop().await;
        let bucket = stopped.bucket();
        if behind {
            let ours = stopped.sql("select id from instance");
            let ahead = json!({"database": ours, "number": 1_000_000}).to_string();
            bucket.put(MARK, ahead.as_bytes()).await;
        } else {
            bucket.delete(MARK).await;
        }
        let run = stopped.run(&["maintenance", "gc", "--once"]).await;
        assert_eq!(run.status.code(), Some(0), "{}", run.log);
        assert_eq!(stopped.sql(QUEUE), "", "{}", run.log);
        assert!(!bucket.contains(&digest(M1)).await);
    }
}
