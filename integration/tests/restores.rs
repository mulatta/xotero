use std::collections::BTreeSet;

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::bucket_mark::MARK;
use crate::restored::COMMAND;
use crate::support::files::{attach, attachment, digest, issue, uploaded, Upload};
use crate::support::play::{Play, State, A, B};
use crate::support::relay::{Act, Relay};
use crate::support::server::{Server, ServerConfig, Stopped, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::password_session;
use crate::support::sync::{digest as record_digest, id, purge, refused, with_item, wrote, Desk};

const KEPT: &[u8] = b"a file that the backup and the bucket have";
const LOST: &[u8] = b"a file that only the backup has";
const FINISHED: &[u8] = b"a file that was uploaded and waits for its command";
const LATER: &[u8] = b"a file that was attached after the backup";
const LATE: &[u8] = b"a file that arrives after the server has stopped";

async fn file_of(desk: &Desk, bytes: &[u8]) -> String {
    let record = attachment(desk).await;
    uploaded(desk, bytes).await;
    applied(&attach(desk, &record, bytes, None).await);
    record
}

fn applied(outcome: &Value) {
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
}

async fn copied(from: &Stopped<'_>, to: &Stopped<'_>, but: &[u8]) {
    for key in from.bucket().keys().await {
        if key != digest(but) {
            let body = from.bucket().get(&key).await.expect("a listed object");
            to.bucket().put(&key, &body).await;
        }
    }
}

async fn every_object_is_accounted_for(server: &Server<'_>) {
    let held =
        |sql: &str| -> BTreeSet<String> { server.sql(sql).lines().map(str::to_owned).collect() };
    let named = held("select sha256 from files where not missing union select sha256 from uploads");
    let queued = held("select blob_key from blob_retirements");
    let stored: BTreeSet<String> = server.bucket().keys().await.into_iter().collect();
    let marks = BTreeSet::from([MARK.to_owned()]);
    let forgotten: Vec<&String> = stored
        .iter()
        .filter(|key| !named.contains(*key) && !queued.contains(*key) && !marks.contains(*key))
        .collect();
    assert_eq!(forgotten, Vec::<&String>::new());

    server.sql("update blob_retirements set not_before = now() - interval '1 second'");
    let collected = server.run(["maintenance", "gc", "--once"]).await;
    assert!(collected.status.success(), "{}", collected.log);
    let left: BTreeSet<String> = server.bucket().keys().await.into_iter().collect();
    assert_eq!(left, named.union(&marks).cloned().collect());
}

struct Before {
    item: String,
    kept: String,
    lost: String,
    waiting: String,
    start: String,
}

async fn before_the_backup(play: &mut Play) -> Before {
    let (item, made) = play.born("item", None, json!({"title": "x"})).await;
    let start = play.edit(A, &item, "title", Some(&made), "before the backup");
    applied(&play.deliver(A).await[0]);
    let desk = play.desk(A).clone();
    let kept = file_of(&desk, KEPT).await;
    let lost = file_of(&desk, LOST).await;
    let waiting = attachment(&desk).await;
    uploaded(&desk, FINISHED).await;
    play.pull(A).await;
    play.pull(B).await;
    Before {
        item,
        kept,
        lost,
        waiting,
        start,
    }
}

struct After {
    acknowledged: String,
    on_a_lost_one: String,
    unheard: String,
    never_sent: String,
    on_a_lost_record: String,
}

async fn after_the_restore(mut play: Play, before: Before, after: After) {
    let Before {
        item,
        kept,
        lost,
        waiting,
        start,
    } = before;
    let After {
        acknowledged,
        on_a_lost_one,
        unheard,
        never_sent,
        on_a_lost_record,
    } = after;

    for who in [A, B] {
        let refused = play.desk(who).on(&play.server).get("changes?after=0").await;
        assert!(
            matches!(
                refused.status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ),
            "{refused:?}"
        );
    }
    for (who, username) in [(A, OWNER_USERNAME), (B, "bob")] {
        let session = password_session(&play.server, username).await;
        play.sign_in(who, &session.access);
        let outbox = play.outbox(who);
        play.send(who);
        assert_eq!(
            play.receive(who, false, true).await,
            Vec::<Value>::new(),
            "the old epoch is refused"
        );
        assert_eq!(play.outbox(who), outbox);
        play.reset(who).await;
    }

    let title = play.held(&item, "title").await.expect("a title");
    assert_eq!(title.version, start);
    assert_eq!(play.state(A, &acknowledged), State::Applied);
    assert_eq!(play.outbox(A), [on_a_lost_one.as_str()]);
    assert_eq!(
        play.outbox(B),
        [
            unheard.clone(),
            never_sent.clone(),
            on_a_lost_record.clone()
        ]
    );
    let head = play.head().await;
    assert_eq!(play.deliver(A).await, [refused(&on_a_lost_one, "conflict")]);
    assert_eq!(
        play.deliver(B).await,
        [
            wrote(&unheard, head + 1),
            wrote(&never_sent, head + 2),
            refused(&on_a_lost_record, "gone")
        ]
    );
    assert_eq!(play.held(&item, "title").await.unwrap().version, start);
    assert_eq!(play.held(&item, "date").await.unwrap().version, unheard);
    assert_eq!(play.held(&item, "place").await.unwrap().version, never_sent);

    let desk = play.desk(A).clone();
    let address = desk.get(&format!("files/{kept}")).await;
    assert_eq!(address.status, StatusCode::OK, "{address:?}");
    let url = address.json()["url"].as_str().expect("a url").to_owned();
    let read = reqwest::get(url).await.expect("the bucket answers");
    assert_eq!(read.bytes().await.expect("bytes"), KEPT);
    let address = desk.get(&format!("files/{lost}")).await;
    assert_eq!(address.json(), json!({"code": "file_missing"}));
    let outcome = attach(&desk, &waiting, FINISHED, None).await;
    assert_eq!(outcome["result"], json!("file_missing"), "{outcome}");
    for (record, bytes) in [(&lost, LOST), (&waiting, FINISHED)] {
        uploaded(&desk, bytes).await;
        let held = desk.cell(record, "file").await.map(|held| held.version);
        applied(&attach(&desk, record, bytes, held.as_deref()).await);
        let address = desk.get(&format!("files/{record}")).await;
        assert_eq!(address.status, StatusCode::OK, "{address:?}");
    }

    play.pull(A).await;
    play.pull(B).await;
    assert!(play.settled().await, "the copies are equal");
    every_object_is_accounted_for(&play.server).await;
}

async fn edits_after_the_backup(play: &mut Play, before: &Before) -> After {
    let item = &before.item;
    let acknowledged = play.edit(A, item, "title", Some(&before.start), "acknowledged");
    applied(&play.deliver(A).await[0]);
    play.pull(A).await;
    let on_a_lost_one = play.edit(A, item, "title", Some(&acknowledged), "on a lost one");
    let desk = play.desk(A).clone();
    let (record, _) = with_item(&desk, json!({})).await;
    play.pull(B).await;
    let unheard = play.edit(B, item, "date", None, "1999");
    applied(&play.lose(B).await[0]);
    let never_sent = play.edit(B, item, "place", None, "never sent");
    let on_a_lost_record = play.edit(B, &record, "title", None, "on a lost record");
    file_of(&desk, LATER).await;
    After {
        acknowledged,
        on_a_lost_one,
        unheard,
        never_sent,
        on_a_lost_record,
    }
}

async fn started(stopped: Stopped<'static>) -> Server<'static> {
    let mut accepted = COMMAND.to_vec();
    accepted.push("--accept-missing-files");
    let run = stopped.run(&accepted).await;
    assert!(run.status.success(), "{}", run.log);
    assert!(run.log.contains("1 file is missing"), "{}", run.log);
    stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts")
}

#[tokio::test]
async fn into_a_second_database_and_a_second_bucket() {
    let mut play = Play::new().await;
    let before = before_the_backup(&mut play).await;
    let dump = play.server.backup();
    let after = edits_after_the_backup(&mut play, &before).await;
    let play = play
        .restored(async |server| {
            let first = server.stop().await;
            let second = first.restore_elsewhere(&dump).await;
            copied(&first, &second, LOST).await;
            started(second).await
        })
        .await;
    after_the_restore(play, before, after).await;
}

#[tokio::test]
async fn into_the_same_bucket_with_an_upload_and_a_delete_that_arrive_late() {
    let mut play = Play::new().await;
    let before = before_the_backup(&mut play).await;
    let dump = play.server.backup();
    let after = edits_after_the_backup(&mut play, &before).await;
    let desk = play.desk(A).clone();
    let late: Upload = issue(&desk, LATE).await;
    let cells = desk.cells().await;
    let purged = purge(&id(), &before.lost, &record_digest(&cells, &before.lost));
    applied(&desk.one(purged).await);
    crate::support::files::due(&play.server, LOST);
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    relay.plan(&digest(LOST), &[Act::Lose]);
    let mut collector = play.server.collect(&relay);
    let ended = collector.wait(std::time::Duration::from_secs(60)).await;
    assert_eq!(ended.and_then(|status| status.code()), Some(1));

    let play = play
        .restored(async |server| {
            let stopped = server.stop().await;
            stopped.restore(&dump);
            stopped.bucket().delete(&digest(LOST)).await;
            assert_eq!(late.post(LATE).await, StatusCode::CREATED);
            started(stopped).await
        })
        .await;
    after_the_restore(play, before, after).await;
}
