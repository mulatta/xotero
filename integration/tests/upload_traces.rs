use std::path::Path;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::bucket_mark::{warned_of, MARK};
use crate::restored::COMMAND;
use crate::support::files::{
    age, ask, attach, attachment, count, digest, due, finish, issue, queue, uploaded, Upload,
    BODY_SECONDS, FORM_SECONDS, MARGIN_SECONDS,
};
use crate::support::process::Process;
use crate::support::relay::{Act, Relay};
use crate::support::server::{Finished, Server, ServerConfig, Stopped, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::password_session;
use crate::support::sync::{alone, digest as record_digest, id, purge, Desk};

const M1: &[u8] = b"the bytes that the model calls m1";
const GC_TIMEOUT: Duration = Duration::from_secs(60);
const QUEUED: &str = "queued objects that no file and no upload names";

struct Stage {
    server: Server<'static>,
    desk: Desk,
    relay: Relay,
}

impl Stage {
    async fn new() -> Self {
        let (server, desk) = alone().await;
        let relay = Relay::start(Services::shared().await.s3_endpoint());
        Self {
            server,
            desk,
            relay,
        }
    }

    async fn attached(&self, record: &str) {
        let outcome = attach(&self.desk, record, M1, None).await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }

    async fn registered(&self) -> String {
        let record = attachment(&self.desk).await;
        uploaded(&self.desk, M1).await;
        self.attached(&record).await;
        record
    }

    async fn registered_again(&self) -> String {
        let record = attachment(&self.desk).await;
        self.attached(&record).await;
        record
    }

    async fn remove_file(&self, record: &str) {
        let cells = self.desk.cells().await;
        let outcome = self
            .desk
            .one(purge(&id(), record, &record_digest(&cells, record)))
            .await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }

    async fn retired(&self) {
        let record = self.registered().await;
        self.remove_file(&record).await;
        assert_eq!(self.queue(), "queued");
        due(&self.server, M1);
    }

    async fn restored(self, dump: &Path) -> Self {
        let Self {
            server,
            desk,
            relay,
        } = self;
        let stopped = server.stop().await;
        stopped.restore(dump);
        completed(&stopped, &["--accept-missing-files"]).await;
        Self::again(stopped, &desk, relay).await
    }

    async fn again(stopped: Stopped<'static>, desk: &Desk, relay: Relay) -> Self {
        let server = stopped
            .start(ServerConfig::new())
            .await
            .expect("the server starts");
        let session = password_session(&server, OWNER_USERNAME).await;
        let desk = Desk::open(&server, &session.access, &desk.library).await;
        Self {
            server,
            desk,
            relay,
        }
    }

    async fn restarted(self) -> Self {
        let server = self.server.restart(ServerConfig::new()).await;
        let server = server.expect("the server starts again");
        Self {
            desk: self.desk.on(&server),
            server,
            relay: self.relay,
        }
    }

    async fn swept(&self, late: &Upload) {
        let finished = finish(&self.desk, &late.id).await;
        assert_eq!(finished.status, StatusCode::NOT_FOUND, "{finished:?}");
        assert!(self.collected(0).await.contains(QUEUED));
        assert_eq!(self.queue(), "queued");
        assert!(self.stored().await, "a queued key waits");
        assert!(!self.collected(0).await.contains(QUEUED));
        due(&self.server, M1);
        self.collected(0).await;
        assert!(!self.stored().await);
        assert_eq!(self.queue(), "");
    }

    fn collect(&self) -> Process {
        self.server.collect(&self.relay)
    }

    async fn collected(&self, code: i32) -> String {
        ended(self.collect(), code).await
    }

    async fn retry_later(&self) -> u64 {
        let refused = ask(&self.desk, M1).await;
        assert_eq!(
            refused.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{refused:?}"
        );
        let seconds: u64 = refused
            .header("Retry-After")
            .expect("Retry-After")
            .parse()
            .expect("whole seconds");
        assert!((1..=51).contains(&seconds), "{seconds}");
        seconds
    }

    fn quiet_for(&self, seconds: f64) {
        self.server.sql(&format!(
            "update blob_retirements \
             set quiet_until = clock_timestamp() + {seconds} * interval '1 second' \
             where blob_key = '{}' and mark is not null",
            digest(M1)
        ));
    }

    fn queue(&self) -> String {
        queue(&self.server, M1)
    }

    fn mark(&self) -> String {
        self.server.sql(&format!(
            "select mark from blob_retirements where blob_key = '{}'",
            digest(M1)
        ))
    }

    async fn stored(&self) -> bool {
        self.server.bucket().contains(&digest(M1)).await
    }

    async fn files_name_stored_objects(&self) {
        assert_ne!(count(&self.server, "files", M1), "0");
        assert_eq!(
            self.server.bucket().sha256(&digest(M1)).await,
            Some(crate::support::files::checksum(M1))
        );
    }
}

async fn completed(stopped: &Stopped<'_>, more: &[&str]) -> Finished {
    let run = stopped.run(&[&COMMAND, more].concat()).await;
    assert_eq!(run.status.code(), Some(0), "{}", run.log);
    run
}

async fn asks_to_wait(stopped: &Stopped<'_>) {
    let before = stopped.sql("select epoch from instance");
    let run = stopped.run(&["restored", "--passwords", "keep"]).await;
    assert_eq!(run.status.code(), Some(1), "{}", run.log);
    assert!(run.log.contains("can still arrive"), "{}", run.log);
    assert_eq!(stopped.sql("select epoch from instance"), before);
}

pub async fn ended(mut collector: Process, code: i32) -> String {
    let status = collector
        .wait(GC_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("the collector still runs:\n{}", collector.log()));
    assert_eq!(status.code(), Some(code), "{}", collector.log());
    collector.log()
}

#[tokio::test]
async fn a_delete_ends_the_unfinished_uploads_of_its_key() {
    let stage = Stage::new().await;
    stage.retired().await;
    let (bucket, key) = (stage.server.bucket(), digest(M1));
    let mut uploads = Vec::new();
    for _ in 0..2 {
        uploads.push(bucket.begin_upload(&key).await);
    }
    stage.collected(0).await;
    assert!(!stage.stored().await);
    for upload in uploads {
        let part = bucket.put_part(&key, &upload, M1).await;
        assert_eq!(part.status(), StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
pub async fn overlap() {
    let stage = Stage::new().await;
    let (a1, a2) = (attachment(&stage.desk).await, attachment(&stage.desk).await);
    let u1 = issue(&stage.desk, M1).await;
    let u2 = issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    assert_eq!(u2.post(M1).await, StatusCode::CREATED);
    not_uploaded(&stage.desk, &u1).await;
    let first = finished(&stage.desk, &u2).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    finished(&stage.desk, &u1).await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(finished(&stage.desk, &u2).await, first);
    stage.attached(&a1).await;
    stage.attached(&a2).await;
    assert_eq!(count(&stage.server, "files", M1), "2");
    assert_eq!(count(&stage.server, "uploads", M1), "1");
    stage.files_name_stored_objects().await;
}

async fn finished(desk: &Desk, upload: &Upload) -> String {
    let finished = finish(desk, &upload.id).await;
    assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
    let expires = &finished.json()["expires"];
    expires.as_str().expect("an expiry").to_owned()
}

async fn not_uploaded(desk: &Desk, upload: &Upload) {
    let refused = finish(desk, &upload.id).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{refused:?}");
    assert_eq!(refused.json(), json!({"code": "not_uploaded"}));
}

const M2: &[u8] = b"the bytes that the model calls m2";

struct Two {
    server: Server<'static>,
    source: Desk,
    target: Desk,
    relay: Relay,
}

impl Two {
    async fn new() -> Self {
        let shared = crate::support::sync::shared().await;
        let own = crate::support::seed::personal_library(&shared.server, shared.server.owner());
        let target = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
        Self {
            relay: Relay::start(Services::shared().await.s3_endpoint()),
            source: shared.alice,
            target,
            server: shared.server,
        }
    }

    async fn source_holds(&self) -> (String, Value) {
        let record = attachment(&self.source).await;
        uploaded(&self.source, M1).await;
        let outcome = attach(&self.source, &record, M1, None).await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
        (record, outcome)
    }

    async fn copied(&self) -> String {
        let copy = attachment(&self.target).await;
        let upload = issue(&self.target, M1).await;
        assert_eq!(upload.post(M1).await, StatusCode::CREATED);
        finished(&self.target, &upload).await;
        copy
    }

    async fn attached(&self, copy: &str) {
        let outcome = attach(&self.target, copy, M1, None).await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }

    fn files(&self) -> String {
        self.server.sql(&format!(
            "select string_agg(library_id || ':' || sha256, ',' order by library_id) from files \
             where library_id in ('{}', '{}')",
            self.source.library, self.target.library
        ))
    }

    fn file_of(&self, desk: &Desk, bytes: &[u8]) -> String {
        format!("{}:{}", desk.library, digest(bytes))
    }
}

#[tokio::test]
pub async fn copy_owns_its_bytes() {
    let two = Two::new().await;
    let (record, _) = two.source_holds().await;
    let copy = two.copied().await;
    let cells = two.source.cells().await;
    let purged = two
        .source
        .one(purge(&id(), &record, &record_digest(&cells, &record)))
        .await;
    assert_eq!(purged["result"], json!("applied"), "{purged}");
    two.attached(&copy).await;
    assert_eq!(two.files(), two.file_of(&two.target, M1));
    due(&two.server, M1);
    ended(two.server.collect(&two.relay), 0).await;
    assert_eq!(two.relay.deletes(&digest(M1)), 0);
    assert_eq!(
        two.server.bucket().sha256(&digest(M1)).await,
        Some(crate::support::files::checksum(M1))
    );
}

#[tokio::test]
pub async fn copy_outlives_a_replacement() {
    let two = Two::new().await;
    let (record, first) = two.source_holds().await;
    let copy = two.copied().await;
    uploaded(&two.source, M2).await;
    let replaced = attach(&two.source, &record, M2, first["version"].as_str()).await;
    assert_eq!(replaced["result"], json!("applied"), "{replaced}");
    two.attached(&copy).await;
    let mut files = [two.file_of(&two.source, M2), two.file_of(&two.target, M1)];
    files.sort_unstable();
    assert_eq!(two.files(), files.join(","));
    assert_eq!(queue(&two.server, M1), "queued");
}

#[tokio::test]
pub async fn known_digest_is_not_enough() {
    let two = Two::new().await;
    two.source_holds().await;
    let copy = attachment(&two.target).await;
    let upload = issue(&two.target, M1).await;
    not_uploaded(&two.target, &upload).await;
    let outcome = attach(&two.target, &copy, M1, None).await;
    assert_eq!(outcome["result"], json!("file_missing"), "{outcome}");
    assert_eq!(two.files(), two.file_of(&two.source, M1));
}

#[tokio::test]
pub async fn other_upload_is_not_enough() {
    let two = Two::new().await;
    two.source_holds().await;
    let copy = attachment(&two.target).await;
    uploaded(&two.target, M2).await;
    let outcome = attach(&two.target, &copy, M1, None).await;
    assert_eq!(outcome["result"], json!("file_missing"), "{outcome}");
    assert_eq!(two.files(), two.file_of(&two.source, M1));
    assert_eq!(count(&two.server, "uploads", M2), "1");
}

#[tokio::test]
pub async fn exists() {
    let stage = Stage::new().await;
    stage.registered().await;
    let a2 = attachment(&stage.desk).await;
    let answer = ask(&stage.desk, M1).await;
    assert_eq!(answer.json(), json!({"present": true}));
    assert_eq!(count(&stage.server, "uploads", M1), "0");
    stage.attached(&a2).await;
    assert_eq!(count(&stage.server, "files", M1), "2");
}

#[tokio::test]
pub async fn queued_reupload() {
    let stage = Stage::new().await;
    let a1 = stage.registered().await;
    stage.remove_file(&a1).await;
    assert_eq!(stage.queue(), "queued");
    assert!(stage.stored().await);
    let u2 = issue(&stage.desk, M1).await;
    assert_eq!(count(&stage.server, "files", M1), "0");
    assert_eq!(stage.queue(), "");
    assert_eq!(u2.post(M1).await, StatusCode::CREATED);
    assert_eq!(finish(&stage.desk, &u2.id).await.status, StatusCode::OK);
    let a2 = attachment(&stage.desk).await;
    stage.attached(&a2).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn queued_absent() {
    let (server, desk) = alone().await;
    issue(&desk, M1).await;
    age(
        &server,
        M1,
        FORM_SECONDS + BODY_SECONDS + MARGIN_SECONDS - 5,
    );
    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("the server starts again");
    assert_eq!(count(&server, "uploads", M1), "1");
    age(&server, M1, 5);
    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("the server starts again");
    let desk = desk.on(&server);
    assert_eq!(count(&server, "uploads", M1), "0");
    assert_eq!(queue(&server, M1), "queued");
    assert!(!server.bucket().contains(&digest(M1)).await);

    let u2 = issue(&desk, M1).await;
    assert_eq!(queue(&server, M1), "");
    assert_eq!(u2.post(M1).await, StatusCode::CREATED);
    assert_eq!(finish(&desk, &u2.id).await.status, StatusCode::OK);
    let a2 = attachment(&desk).await;
    let outcome = attach(&desk, &a2, M1, None).await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    assert!(server.bucket().contains(&digest(M1)).await);
}

#[tokio::test]
pub async fn reupload_after_deletion() {
    let stage = Stage::new().await;
    stage.retired().await;
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&digest(M1)), 1);
    assert!(!stage.stored().await);
    assert_eq!(stage.queue(), "");
    stage.registered().await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn sending() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Refuse]);
    stage.relay.hold(&key, 0);
    let collector = stage.collect();
    stage.relay.wait_for(&key, 1).await;
    assert_eq!(stage.queue(), "marked");
    stage.retry_later().await;
    stage.relay.release(&key, 0);
    ended(collector, 1).await;
    assert_eq!(stage.queue(), "queued");
    issue(&stage.desk, M1).await;
    assert_eq!(stage.queue(), "");
    assert!(stage.stored().await);
}

#[tokio::test]
pub async fn lost_answer() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Lose]);
    stage.collected(1).await;
    assert_eq!(stage.queue(), "marked");
    stage.retry_later().await;
    assert!(stage.stored().await);
    stage.server.bucket().delete(&key).await;
    due(&stage.server, M1);
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&key), 2);
    assert_eq!(stage.queue(), "");
    stage.registered().await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn quiet_mark() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Lose]);
    stage.collected(1).await;
    assert_eq!(stage.queue(), "marked");
    stage.quiet_for(30.9);
    assert_eq!(stage.retry_later().await, 31);
    stage.quiet_for(1.9);
    let seconds = stage.retry_later().await;
    assert_eq!(seconds, 2);
    tokio::time::sleep(Duration::from_secs(seconds)).await;
    let a2 = attachment(&stage.desk).await;
    let u3 = issue(&stage.desk, M1).await;
    assert_eq!(stage.relay.deletes(&key), 1, "no collector ran again");
    assert_eq!(stage.queue(), "");
    assert!(stage.stored().await);
    assert_eq!(u3.post(M1).await, StatusCode::CREATED);
    assert_eq!(finish(&stage.desk, &u3.id).await.status, StatusCode::OK);
    stage.attached(&a2).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn answer_after_reupload() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Refuse]);
    stage.relay.hold(&key, 0);
    let collector = stage.collect();
    stage.relay.wait_for(&key, 1).await;
    due(&stage.server, M1);
    let a2 = attachment(&stage.desk).await;
    let u2 = issue(&stage.desk, M1).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(u2.post(M1).await, StatusCode::CREATED);
    stage.relay.release(&key, 0);
    ended(collector, 1).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(finish(&stage.desk, &u2.id).await.status, StatusCode::OK);
    stage.attached(&a2).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn early_answer() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Lose, Act::Refuse]);
    stage.collected(1).await;
    let mut second = stage.collect();
    assert!(second.wait(GC_TIMEOUT).await.is_some(), "{}", second.log());
    assert_eq!(stage.queue(), "marked");
    stage.retry_later().await;
}

#[tokio::test]
pub async fn stale_answer() {
    let stage = Stage::new().await;
    let key = digest(M1);
    stage.retired().await;
    stage.relay.plan(&key, &[Act::Refuse, Act::Pass]);
    stage.relay.hold(&key, 0);
    stage.relay.hold(&key, 1);
    let first = stage.collect();
    stage.relay.wait_for(&key, 1).await;
    let earlier = stage.mark();
    due(&stage.server, M1);
    let second = stage.collect();
    stage.relay.wait_for(&key, 2).await;
    let later = stage.mark();
    assert_ne!(later, earlier);

    stage.relay.release(&key, 0);
    ended(first, 1).await;
    assert_eq!(stage.queue(), "marked");
    assert_eq!(stage.mark(), later);
    stage.retry_later().await;

    stage.relay.release(&key, 1);
    ended(second, 0).await;
    assert!(!stage.stored().await);
    assert_eq!(stage.queue(), "");
    stage.registered().await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn recheck() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    let u1 = issue(&stage.desk, M1).await;
    issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    assert_eq!(finish(&stage.desk, &u1.id).await.status, StatusCode::OK);
    stage.attached(&a1).await;
    stage.remove_file(&a1).await;
    due(&stage.server, M1);
    assert_eq!(count(&stage.server, "uploads", M1), "1");
    assert_eq!(stage.queue(), "queued");
    stage.collected(0).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(stage.relay.deletes(&digest(M1)), 0);
    assert!(stage.stored().await);
}

#[tokio::test]
pub async fn late_post() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    let u1 = issue(&stage.desk, M1).await;
    age(&stage.server, M1, FORM_SECONDS + 1);
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    assert!(stage.stored().await);
    assert_eq!(finish(&stage.desk, &u1.id).await.status, StatusCode::OK);
    stage.attached(&a1).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn attach_later() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    uploaded(&stage.desk, M1).await;
    age(&stage.server, M1, 6 * 86_400);
    stage.attached(&a1).await;
    assert_eq!(count(&stage.server, "files", M1), "1");
    assert_eq!(count(&stage.server, "uploads", M1), "0");
}

#[tokio::test]
pub async fn present_reserves_nothing() {
    let stage = Stage::new().await;
    let a1 = stage.registered().await;
    let a2 = attachment(&stage.desk).await;
    assert_eq!(ask(&stage.desk, M1).await.json(), json!({"present": true}));
    stage.remove_file(&a1).await;
    let outcome = attach(&stage.desk, &a2, M1, None).await;
    assert_eq!(outcome["result"], json!("file_missing"), "{outcome}");
    assert_eq!(count(&stage.server, "files", M1), "0");
}

#[tokio::test]
pub async fn a_finished_upload_keeps_its_object_from_the_collector() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    let u1 = issue(&stage.desk, M1).await;
    let u2 = issue(&stage.desk, M1).await;
    for upload in [&u1, &u2] {
        assert_eq!(upload.post(M1).await, StatusCode::CREATED);
        finished(&stage.desk, upload).await;
    }
    stage.attached(&a1).await;
    stage.remove_file(&a1).await;
    due(&stage.server, M1);
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&digest(M1)), 0);
    assert!(stage.stored().await);
    let a2 = attachment(&stage.desk).await;
    stage.attached(&a2).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn a_queued_key_waits_longer_than_a_form_and_its_body() {
    let stage = Stage::new().await;
    let a1 = stage.registered().await;
    stage.remove_file(&a1).await;
    assert_eq!(
        stage.server.sql(&format!(
            "select not_before >= clock_timestamp() + interval '{} seconds' \
             from blob_retirements where blob_key = '{}'",
            FORM_SECONDS + BODY_SECONDS,
            digest(M1)
        )),
        "t"
    );
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&digest(M1)), 0);
    assert!(stage.stored().await);
}

#[tokio::test]
pub async fn a_file_row_marked_missing_is_no_reference() {
    let stage = Stage::new().await;
    stage.registered().await;
    let a2 = stage.registered_again().await;
    stage.remove_file(&a2).await;
    stage.server.sql("update files set missing = true");
    due(&stage.server, M1);
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&digest(M1)), 1);
    assert!(!stage.stored().await);
    assert_eq!(ask(&stage.desk, M1).await.json().get("present"), None);
}

#[tokio::test]
pub async fn one_object_goes_only_when_no_library_names_it() {
    let shared = crate::support::sync::shared().await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    let own = crate::support::seed::personal_library(&shared.server, shared.server.owner());
    let there = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
    let key = digest(M1);
    let mut records = Vec::new();
    for desk in [&shared.alice, &there] {
        let record = attachment(desk).await;
        uploaded(desk, M1).await;
        let outcome = attach(desk, &record, M1, None).await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
        records.push(record);
    }
    for (desk, record, left) in [
        (&shared.alice, &records[0], true),
        (&there, &records[1], false),
    ] {
        let cells = desk.cells().await;
        desk.one(purge(&id(), record, &record_digest(&cells, record)))
            .await;
        due(&shared.server, M1);
        ended(shared.server.collect(&relay), 0).await;
        assert_eq!(shared.server.bucket().contains(&key).await, left);
        assert_eq!(relay.deletes(&key), usize::from(!left));
        assert_eq!(queue(&shared.server, M1), "");
    }
}

#[tokio::test]
pub async fn post_after_deletion() {
    let stage = Stage::new().await;
    let u1 = issue(&stage.desk, M1).await;
    let halted = u1.begin(M1);
    age(
        &stage.server,
        M1,
        FORM_SECONDS + BODY_SECONDS + MARGIN_SECONDS,
    );
    let stage = stage.restarted().await;
    assert_eq!(count(&stage.server, "uploads", M1), "0");
    due(&stage.server, M1);
    stage.collected(0).await;
    assert_eq!(stage.relay.deletes(&digest(M1)), 1);
    assert_eq!(stage.queue(), "");

    assert_eq!(halted.end(), StatusCode::CREATED);
    assert!(stage.stored().await);
    stage.swept(&u1).await;
}

#[tokio::test]
pub async fn post_after_restore() {
    let stage = Stage::new().await;
    let dump = stage.server.backup();
    let u1 = issue(&stage.desk, M1).await;
    let halted = u1.begin(M1);

    let stage = stage.restored(&dump).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(halted.end(), StatusCode::CREATED);
    assert!(stage.stored().await);
    stage.swept(&u1).await;
}

#[tokio::test]
async fn the_object_of_an_open_upload_is_not_queued() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    let u1 = issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    stage.collected(0).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(finish(&stage.desk, &u1.id).await.status, StatusCode::OK);
    stage.attached(&a1).await;
    stage.files_name_stored_objects().await;
}

#[tokio::test]
async fn an_object_that_came_back_for_a_file_marked_missing_is_not_queued() {
    let stage = Stage::new().await;
    stage.registered().await;
    stage.server.sql("update files set missing = true");
    stage.collected(0).await;
    assert_eq!(stage.queue(), "");
}

#[tokio::test]
async fn the_objects_of_another_database_are_not_queued() {
    let stage = Stage::new().await;
    let u1 = issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    let other = b"an object that no form names";
    stage.server.bucket().put(&digest(other), other).await;
    stage.server.sql("delete from uploads");
    stage
        .server
        .sql("update instance set id = gen_random_uuid()");
    stage.server.bucket().delete(MARK).await;
    let stage = stage.restarted().await;
    stage.collected(0).await;
    assert_eq!(stage.queue(), "");
    assert_eq!(queue(&stage.server, other), "");
}

#[tokio::test]
async fn a_bucket_without_the_mark_of_this_database_queues_nothing_and_says_why() {
    let other = json!({"database": "another", "number": 1_000_000, "served_ms": 1}).to_string();
    for (mark, whose) in [
        (None, None),
        (Some("not a mark"), Some(None)),
        (Some(other.as_str()), Some(Some("another"))),
    ] {
        let stage = Stage::new().await;
        let dump = stage.server.backup();
        stage.registered().await;
        let stopped = stage.server.stop().await;
        stopped.restore(&dump);
        let bucket = stopped.bucket();
        match mark {
            None => bucket.delete(MARK).await,
            Some(mark) => bucket.put(MARK, mark.as_bytes()).await,
        }
        let ours = stopped.sql("select id from instance");
        for _ in 0..2 {
            let run = stopped.run(&["maintenance", "gc", "--once"]).await;
            assert_eq!(run.status.code(), Some(0), "{}", run.log);
            assert!(run.log.contains("did not look for late"), "{}", run.log);
            match whose {
                Some(theirs) => warned_of(&run.log, &ours, theirs),
                None => assert!(run.log.contains("The bucket has no mark"), "{}", run.log),
            }
        }
        assert_eq!(stopped.sql("select count(*) from blob_retirements"), "0");
        assert_eq!(bucket.get(MARK).await.as_deref(), mark.map(str::as_bytes));
    }
}

#[tokio::test]
async fn a_late_object_behind_a_full_page_of_the_listing_is_queued() {
    let stage = Stage::new().await;
    let u1 = issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    stage.server.sql("delete from uploads");
    let mut puts = tokio::task::JoinSet::new();
    for first in 0..10 {
        let bucket = stage.server.bucket();
        puts.spawn(async move {
            for number in 0..100 {
                bucket
                    .put(&format!("{:064x}", first * 100 + number), b"x")
                    .await;
            }
        });
    }
    puts.join_all().await;
    stage.collected(0).await;
    assert_eq!(stage.queue(), "queued");
    assert_eq!(
        stage.server.sql("select count(*) from blob_retirements"),
        "1"
    );
}

#[tokio::test]
async fn a_collector_that_cannot_look_for_late_objects_fails() {
    let stage = Stage::new().await;
    stage.relay.break_method("GET");
    stage.collected(1).await;
}

#[tokio::test]
async fn a_database_that_is_behind_its_bucket_queues_nothing() {
    let stage = Stage::new().await;
    let dump = stage.server.backup();
    stage.registered().await;
    let stopped = stage.server.stop().await;
    stopped.restore(&dump);
    let run = stopped.run(&["maintenance", "gc", "--once"]).await;
    assert_eq!(run.status.code(), Some(0), "{}", run.log);
    assert!(run.log.contains("xotero restored"), "{}", run.log);
    assert_eq!(stopped.sql("select count(*) from blob_retirements"), "0");
}

#[tokio::test]
pub async fn restore_marks_missing() {
    let stage = Stage::new().await;
    let a1 = stage.registered().await;
    let dump = stage.server.backup();
    stage.remove_file(&a1).await;
    due(&stage.server, M1);
    stage.collected(0).await;
    assert!(!stage.stored().await);

    let stage = stage.restored(&dump).await;
    assert_eq!(stage.server.sql("select missing from files"), "t");
    let read = stage.desk.get(&format!("files/{a1}")).await;
    assert_eq!(read.status, StatusCode::NOT_FOUND, "{read:?}");
    assert_eq!(read.json(), json!({"code": "file_missing"}));

    uploaded(&stage.desk, M1).await;
    let held = stage.desk.cell(&a1, "file").await.expect("the file of a1");
    let outcome = attach(&stage.desk, &a1, M1, Some(&held.version)).await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    assert_eq!(stage.server.sql("select missing from files"), "f");
    stage.files_name_stored_objects().await;
}

#[tokio::test]
pub async fn restore_drops_uploads() {
    let stage = Stage::new().await;
    let a1 = attachment(&stage.desk).await;
    uploaded(&stage.desk, M1).await;
    let dump = stage.server.backup();
    stage.attached(&a1).await;
    stage.remove_file(&a1).await;
    due(&stage.server, M1);
    stage.collected(0).await;
    assert!(!stage.stored().await);

    let stage = stage.restored(&dump).await;
    let outcome = attach(&stage.desk, &a1, M1, None).await;
    assert_eq!(outcome["result"], json!("file_missing"), "{outcome}");
    assert_eq!(count(&stage.server, "files", M1), "0");
}

#[tokio::test]
pub async fn restore_queues_unnamed() {
    let stage = Stage::new().await;
    let dump = stage.server.backup();
    stage.registered().await;

    let stage = stage.restored(&dump).await;
    assert_eq!(count(&stage.server, "files", M1), "0");
    assert!(stage.stored().await);
    assert_eq!(stage.queue(), "queued");
    stage.collected(0).await;
    assert!(stage.stored().await, "a queued key waits");
    due(&stage.server, M1);
    stage.collected(0).await;
    assert!(!stage.stored().await);
}

#[tokio::test]
pub async fn restore_waits_for_deletes() {
    let stage = Stage::new().await;
    let key = digest(M1);
    let a1 = stage.registered().await;
    let dump = stage.server.backup();
    stage.remove_file(&a1).await;
    due(&stage.server, M1);
    stage.relay.plan(&key, &[Act::Lose]);
    stage.collected(1).await;
    let Stage {
        server,
        desk,
        relay,
    } = stage;
    let stopped = server.stop().await;
    stopped.restore(&dump);
    asks_to_wait(&stopped).await;
    stopped.bucket().delete(&key).await;

    let run = completed(&stopped, &["--accept-missing-files"]).await;
    assert!(run.log.contains("1 file is missing"), "{}", run.log);
    let stage = Stage::again(stopped, &desk, relay).await;
    assert_eq!(stage.server.sql("select missing from files"), "t");
}

#[tokio::test]
pub async fn restore_waits_for_forms() {
    let stage = Stage::new().await;
    let dump = stage.server.backup();
    let u1 = issue(&stage.desk, M1).await;
    let Stage {
        server,
        desk,
        relay,
    } = stage;
    let stopped = server.stop().await;
    stopped.restore(&dump);
    asks_to_wait(&stopped).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);

    completed(&stopped, &[]).await;
    let stage = Stage::again(stopped, &desk, relay).await;
    assert_eq!(count(&stage.server, "uploads", M1), "0");
    assert_eq!(stage.queue(), "queued");
}
