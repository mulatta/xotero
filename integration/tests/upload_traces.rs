use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;

use crate::support::files::{
    age, ask, attach, attachment, count, digest, due, finish, issue, queue, uploaded, BODY_SECONDS,
    FORM_SECONDS, MARGIN_SECONDS,
};
use crate::support::process::Process;
use crate::support::relay::{Act, Relay};
use crate::support::server::{Server, ServerConfig};
use crate::support::services::Services;
use crate::support::sync::{alone, digest as record_digest, id, purge, Desk};

const M1: &[u8] = b"the bytes that the model calls m1";
const GC_TIMEOUT: Duration = Duration::from_secs(60);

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

    fn collect(&self) -> Process {
        self.server.collect(&self.relay)
    }

    async fn collected(&self, code: i32) {
        ended(self.collect(), code).await;
    }

    async fn retry_later(&self) {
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
            Some(crate::support::files::base64(M1))
        );
    }
}

async fn ended(mut collector: Process, code: i32) {
    let status = collector
        .wait(GC_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("the collector still runs:\n{}", collector.log()));
    assert_eq!(status.code(), Some(code), "{}", collector.log());
}

#[tokio::test]
pub async fn overlap() {
    let stage = Stage::new().await;
    let (a1, a2) = (attachment(&stage.desk).await, attachment(&stage.desk).await);
    let u1 = issue(&stage.desk, M1).await;
    let u2 = issue(&stage.desk, M1).await;
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    assert_eq!(u2.post(M1).await, StatusCode::CREATED);
    for upload in [&u1, &u2] {
        let finished = finish(&stage.desk, &upload.id).await;
        assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
    }
    stage.attached(&a1).await;
    stage.attached(&a2).await;
    assert_eq!(count(&stage.server, "files", M1), "2");
    assert_eq!(count(&stage.server, "uploads", M1), "1");
    stage.files_name_stored_objects().await;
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
    assert_eq!(u1.post(M1).await, StatusCode::CREATED);
    for upload in [&u1, &u2] {
        assert_eq!(finish(&stage.desk, &upload.id).await.status, StatusCode::OK);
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
        if records.is_empty() {
            uploaded(desk, M1).await;
        }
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
