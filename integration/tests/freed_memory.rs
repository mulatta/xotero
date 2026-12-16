use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::ids::{ApiToken, Library};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
use crate::support::services::Services;
use crate::support::write_report::{Outcome, WriteReport};

const WRITERS: usize = 4;
const WRITES_EACH: usize = 4;
const NOTES: usize = 50;
const NOTE_BYTES: usize = 200 * 1024;
const MIB: u64 = 1024 * 1024;
const IDLE_RESIDENT_LIMIT: u64 = 48 * MIB;
const SETTLE: Duration = Duration::from_secs(5);

fn resident(pid: u32) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap_or_else(|error| panic!("read /proc/{pid}/status: {error}"));
    let kib = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))
        .and_then(|value| value.trim().strip_suffix(" kB"))
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or_else(|| panic!("no VmRSS in /proc/{pid}/status"));
    kib * 1024
}

#[tokio::test]
async fn memory_freed_by_large_writes_returns_to_the_system() {
    let key = ApiToken::new("freed-memory-key");
    let server = Server::start(
        Services::shared().await,
        ServerConfig::owner_keys(KeySpec::read_write(&key), vec![]),
    )
    .await
    .expect("server starts");
    let note = format!("<p>{}</p>", "z".repeat(NOTE_BYTES));
    let notes = Value::Array(vec![json!({"itemType": "note", "note": note}); NOTES]);
    let writers: Vec<_> = (0..WRITERS)
        .map(|writer| {
            let (api, key, notes) = (server.api(), key.clone(), notes.clone());
            tokio::spawn(async move {
                for write in 0..WRITES_EACH {
                    let response = api
                        .post(&Library::User(OWNER).path("/items"))
                        .key(&key)
                        .json(&notes)
                        .send()
                        .await;
                    let label = format!("writer {writer} write {write}");
                    assert_eq!(response.status, StatusCode::OK, "{label}");
                    let report = WriteReport::parse(&notes, &response)
                        .unwrap_or_else(|error| panic!("{label}: {error}"));
                    let changed = report
                        .outcomes
                        .iter()
                        .filter(|outcome| matches!(outcome, Outcome::Changed { .. }))
                        .count();
                    assert_eq!(changed, NOTES, "{label}");
                }
            })
        })
        .collect();
    for writer in writers {
        writer.await.expect("writer finishes");
    }
    let deadline = Instant::now() + SETTLE;
    let mut bytes = resident(server.pid());
    while bytes > IDLE_RESIDENT_LIMIT && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
        bytes = resident(server.pid());
    }
    assert!(
        bytes <= IDLE_RESIDENT_LIMIT,
        "{} MiB resident {SETTLE:?} after the writes, limit {} MiB",
        bytes / MIB,
        IDLE_RESIDENT_LIMIT / MIB
    );
}
