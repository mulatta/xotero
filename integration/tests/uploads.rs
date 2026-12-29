use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::files::{
    ask, attach, attachment, digest, finish, issue, queue, uploaded, Upload, BODY_SECONDS,
    FORM_SECONDS, KEPT_SECONDS,
};
use crate::support::seed::personal_library;
use crate::support::server::{Server, ServerConfig};
use crate::support::sync::{alone, shared, Desk};

const BYTES: &[u8] = b"the bytes of one file";
const OTHER: &[u8] = b"the bytes of another.";

fn state(server: &Server<'_>, bytes: &[u8]) -> String {
    server.sql(&format!(
        "select coalesce(string_agg(case when finished then 'finished' else 'authorized' end, \
         ' '), '') from uploads where sha256 = '{}'",
        digest(bytes)
    ))
}

#[tokio::test]
async fn an_upload_is_signed_posted_and_finished_and_then_kept_for_seven_days() {
    let (server, desk) = alone().await;
    let answer = ask(&desk, BYTES).await;
    assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
    let body = answer.json();
    let upload = Upload::of(&body);
    assert!(body["expires"].as_str().is_some_and(|at| at.ends_with('Z')));
    assert_eq!(state(&server, BYTES), "authorized");
    assert_eq!(
        server.sql(&format!(
            "select round(extract(epoch from expires_at - clock_timestamp()) / 10) \
             from uploads where id = '{}'",
            upload.id
        )),
        (FORM_SECONDS / 10).to_string()
    );
    assert!(!server.bucket().contains(&digest(BYTES)).await);

    assert_eq!(upload.post(BYTES).await, StatusCode::CREATED);
    let finished = finish(&desk, &upload.id).await;
    assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
    assert_eq!(finished.json()["finished"], json!(true));
    assert_eq!(state(&server, BYTES), "finished");
    assert_eq!(
        server.sql(&format!(
            "select round(extract(epoch from expires_at - clock_timestamp()) / 60) \
             from uploads where id = '{}'",
            upload.id
        )),
        (KEPT_SECONDS / 60).to_string()
    );

    let again = finish(&desk, &upload.id).await;
    assert_eq!(again.status, StatusCode::OK, "{again:?}");
    assert_eq!(again.json(), finished.json());
    assert_eq!(server.sql("select count(*) from files"), "0");
}

#[tokio::test]
async fn an_upload_is_not_finished_before_its_bytes_are_in_the_bucket() {
    let (server, desk) = alone().await;
    let upload = issue(&desk, BYTES).await;
    let early = finish(&desk, &upload.id).await;
    assert_eq!(early.status, StatusCode::CONFLICT, "{early:?}");
    assert_eq!(early.json(), json!({"code": "not_uploaded"}));

    let refused = upload.post(OTHER).await;
    assert!(refused.is_client_error(), "{refused}");
    assert!(!server.bucket().contains(&digest(BYTES)).await);
    let still = finish(&desk, &upload.id).await;
    assert_eq!(still.status, StatusCode::CONFLICT, "{still:?}");
    assert_eq!(state(&server, BYTES), "authorized");
}

#[tokio::test]
async fn a_form_takes_only_the_size_that_the_request_named() {
    let (server, desk) = alone().await;
    let answer = desk
        .request(Method::POST, "uploads")
        .json(&json!({"sha256": digest(BYTES), "size": BYTES.len() + 1}))
        .send()
        .await;
    let refused = Upload::of(&answer.json()).post(BYTES).await;
    assert!(refused.is_client_error(), "{refused}");
    assert!(!server.bucket().contains(&digest(BYTES)).await);
}

#[tokio::test]
async fn an_upload_of_another_account_or_library_is_refused_at_finish() {
    let shared = shared().await;
    shared
        .server
        .sql("update groups set file_editing = 'members'");
    let upload = issue(&shared.alice, BYTES).await;
    assert_eq!(upload.post(BYTES).await, StatusCode::CREATED);

    let other_account = finish(&shared.bob, &upload.id).await;
    assert_eq!(
        other_account.status,
        StatusCode::NOT_FOUND,
        "{other_account:?}"
    );

    let own = personal_library(&shared.server, shared.server.owner());
    let elsewhere = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
    let other_library = finish(&elsewhere, &upload.id).await;
    assert_eq!(
        other_library.status,
        StatusCode::NOT_FOUND,
        "{other_library:?}"
    );

    let unknown = finish(&shared.alice, "00000000-0000-4000-8000-000000000000").await;
    assert_eq!(unknown.status, StatusCode::NOT_FOUND, "{unknown:?}");
    assert_eq!(state(&shared.server, BYTES), "authorized");
    assert_eq!(shared.server.sql("select count(*) from files"), "0");

    let finished = finish(&shared.alice, &upload.id).await;
    assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
}

#[tokio::test]
async fn a_credential_that_may_not_change_files_gets_no_form() {
    let shared = shared().await;
    let limited = Desk::open(
        &shared.server,
        &shared.keys.bob_limited.token,
        &shared.bob.library,
    )
    .await;
    for desk in [&shared.bob, &limited] {
        let answer = ask(desk, BYTES).await;
        assert_eq!(answer.status, StatusCode::FORBIDDEN, "{answer:?}");
        assert_eq!(answer.json(), json!({"code": "denied"}));
    }
    assert_eq!(shared.server.sql("select count(*) from uploads"), "0");
}

#[tokio::test]
async fn a_request_for_an_upload_names_a_digest_and_a_size_within_one_form() {
    let (server, desk) = alone().await;
    let sha = digest(BYTES);
    for body in [
        json!({"sha256": sha}),
        json!({"sha256": sha.to_uppercase(), "size": 1}),
        json!({"sha256": &sha[1..], "size": 1}),
        json!({"sha256": sha, "size": -1}),
        json!({"sha256": sha, "size": 0}),
        json!({"sha256": sha, "size": "1"}),
        json!({"sha256": sha, "size": 1, "filename": "a"}),
    ] {
        let answer = desk
            .request(Method::POST, "uploads")
            .json(&body)
            .send()
            .await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{body}: {answer:?}");
        assert_eq!(answer.json(), json!({"code": "malformed"}));
    }
    let large = desk
        .request(Method::POST, "uploads")
        .json(&json!({"sha256": sha, "size": 4_294_967_296_u64}))
        .send()
        .await;
    assert_eq!(large.status, StatusCode::PAYLOAD_TOO_LARGE, "{large:?}");
    assert_eq!(large.json(), json!({"code": "file_too_large"}));
    assert_eq!(server.sql("select count(*) from uploads"), "0");
}

#[tokio::test]
async fn an_upload_can_be_finished_after_its_form_and_not_after_its_body_time() {
    let (server, desk) = alone().await;
    let upload = issue(&desk, BYTES).await;
    assert_eq!(upload.post(BYTES).await, StatusCode::CREATED);
    let back = |seconds: i64| {
        server.sql(&format!(
            "update uploads set expires_at = clock_timestamp() - interval '{seconds} seconds'"
        ));
    };
    back(BODY_SECONDS);
    let late = finish(&desk, &upload.id).await;
    assert_eq!(late.status, StatusCode::NOT_FOUND, "{late:?}");
    assert_eq!(state(&server, BYTES), "authorized");
    back(BODY_SECONDS - 5);
    let in_time = finish(&desk, &upload.id).await;
    assert_eq!(in_time.status, StatusCode::OK, "{in_time:?}");
}

#[tokio::test]
async fn the_update_ends_the_uploads_of_a_baseline_database_and_keeps_its_files() {
    const UNPOSTED: &[u8] = b"the bytes of an upload that never posted";
    const MARKED: &[u8] = b"the bytes of a key that the collector marked";
    let (server, desk) = alone().await;
    let kept = attachment(&desk).await;
    uploaded(&desk, BYTES).await;
    uploaded(&desk, BYTES).await;
    let applied = attach(&desk, &kept, BYTES, None).await;
    assert_eq!(applied["result"], json!("applied"), "{applied}");
    let waiting = uploaded(&desk, OTHER).await;
    issue(&desk, UNPOSTED).await;
    issue(&desk, UNPOSTED).await;
    issue(&desk, MARKED).await;
    assert_eq!(server.sql("select count(*) from uploads"), "5");
    let stopped = server.stop().await;
    stopped.sql(&format!(
        "delete from _sqlx_migrations where version = 1001; \
         insert into blob_retirements (blob_key, not_before) \
         values ('{}', clock_timestamp() - interval '1 second'); \
         insert into blob_retirements (blob_key, mark, quiet_until) \
         values ('{}', 7, clock_timestamp() + interval '1 minute')",
        digest(OTHER),
        digest(MARKED)
    ));

    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server");
    let desk = desk.on(&server);
    assert_eq!(
        server.sql("select string_agg(version::text, ',' order by version) from _sqlx_migrations"),
        "1000,1001"
    );
    assert_eq!(server.sql("select count(*) from uploads"), "0");
    let mut queued = [digest(OTHER), digest(UNPOSTED)];
    queued.sort_unstable();
    assert_eq!(
        server.sql(&format!(
            "select string_agg(blob_key, ',' order by blob_key) from blob_retirements \
             where mark is null and not_before >= clock_timestamp() + interval '{} seconds'",
            FORM_SECONDS + BODY_SECONDS
        )),
        queued.join(",")
    );
    assert_eq!(queue(&server, BYTES), "");
    assert_eq!(
        server.sql(&format!(
            "select mark from blob_retirements where blob_key = '{}'",
            digest(MARKED)
        )),
        "7"
    );
    assert_eq!(
        desk.get(&format!("files/{kept}")).await.status,
        StatusCode::OK
    );
    assert!(server.bucket().contains(&digest(BYTES)).await);

    let ended = finish(&desk, &waiting.id).await;
    assert_eq!(ended.status, StatusCode::NOT_FOUND, "{ended:?}");
    let later = attachment(&desk).await;
    let missing = attach(&desk, &later, OTHER, None).await;
    assert_eq!(missing["result"], json!("file_missing"), "{missing}");
}
