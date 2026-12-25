use std::path::PathBuf;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;

use crate::authorize::{authorized, exchanged};
use crate::bucket_mark::warned_of;
use crate::support::api::Api;
use crate::support::files::{attach, attachment, digest, issue, uploaded};
use crate::support::ids::ApiToken;
use crate::support::locks::Holder;
use crate::support::process::Process;
use crate::support::relay::Relay;
use crate::support::seed::{BOB, GROUP};
use crate::support::server::{Finished, Server, ServerConfig, Stopped, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{
    device_cookie, log_in, password_session, set_password, with_device, LOGIN, PASSWORD, REFRESH,
};
use crate::support::sync::{alone, Desk};

pub const COMMAND: [&str; 4] = ["restored", "--passwords", "keep", "--accept-late-uploads"];
const MARK: &str = "xotero-mark";
const WILL_DELETE: &str = "The collector deletes every file in the bucket that this database does \
                           not name, also the files of another installation";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

fn succeeded(run: &Finished) {
    assert_eq!(run.status.code(), Some(0), "{}", run.log);
}

fn stopped_with(run: &Finished, words: &str) {
    assert_eq!(run.status.code(), Some(1), "{}", run.log);
    assert!(run.log.contains(words), "{words}: {}", run.log);
}

fn epoch(stopped: &Stopped<'_>) -> String {
    stopped.sql("select epoch from instance")
}

fn missing(stopped: &Stopped<'_>, bytes: &[u8]) -> String {
    stopped.sql(&format!(
        "select missing from files where sha256 = '{}'",
        digest(bytes)
    ))
}

fn queued(stopped: &Stopped<'_>) -> Vec<String> {
    stopped
        .sql("select blob_key from blob_retirements where not_before is not null order by 1")
        .lines()
        .map(str::to_owned)
        .collect()
}

async fn with_files(files: &[&[u8]]) -> (Server<'static>, Desk) {
    let (server, desk) = alone().await;
    for bytes in files {
        let record = attachment(&desk).await;
        uploaded(&desk, bytes).await;
        let outcome = attach(&desk, &record, bytes, None).await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }
    (server, desk)
}

async fn status(api: &Api, token: &ApiToken) -> StatusCode {
    api.get("/v1/libraries").bearer(token).send().await.status
}

async fn refused(api: &Api, token: &ApiToken) {
    let status = status(api, token).await;
    assert!(
        matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
        "{status}"
    );
}

async fn sign_in(api: &Api, password: &str, device: Option<&str>) -> StatusCode {
    let request = api
        .post(LOGIN)
        .json(&json!({"username": OWNER_USERNAME, "password": password}));
    match device {
        Some(cookie) => with_device(request, cookie),
        None => request,
    }
    .send()
    .await
    .status
}

#[tokio::test]
async fn everything_that_gave_access_ends_and_a_password_stays() {
    let config = || ServerConfig {
        ui_origins: Some("https://ui.example.test".to_owned()),
        ..ServerConfig::new()
    };
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    let session = password_session(&server, OWNER_USERNAME).await;
    let api = server.api();
    let signed_in = api
        .post(LOGIN)
        .json(&json!({"username": OWNER_USERNAME, "password": PASSWORD}))
        .send()
        .await;
    let device = device_cookie(&signed_in);
    let key = {
        let library = crate::support::seed::personal_library(&server, server.owner());
        let made = api
            .post("/v1/me/keys")
            .bearer(&session.access)
            .json(&json!({"name": "script",
                "libraries": [{"library": library, "write": true, "files": true}]}))
            .send()
            .await;
        assert_eq!(made.status, StatusCode::CREATED, "{made:?}");
        ApiToken::new(made.json()["token"].as_str().expect("token"))
    };
    let invited = server
        .run([
            "user",
            "invite",
            "--username",
            "bob",
            "--display-name",
            "Bob",
        ])
        .await;
    let invitation = invited
        .log
        .lines()
        .find_map(|line| line.strip_prefix("link: /v1/auth/accept#"))
        .unwrap_or_else(|| panic!("{}", invited.log))
        .to_owned();
    let used = exchanged(&api, &authorized(&api, false).await).await;
    assert_eq!(used.status, StatusCode::OK, "{used:?}");
    let code = authorized(&api, false).await;
    assert_eq!(status(&api, &key).await, StatusCode::OK);
    assert_eq!(status(&api, &session.access).await, StatusCode::OK);
    server.sql("update users set failed_logins = 5, locked_until = now() + interval '1 hour'");
    assert_eq!(
        sign_in(&api, PASSWORD, None).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(sign_in(&api, PASSWORD, Some(&device)).await, StatusCode::OK);

    let dump = server.backup();
    let stopped = server.stop().await;
    stopped.restore(&dump);
    succeeded(&stopped.run(&COMMAND).await);
    let server = stopped.start(config()).await.expect("the server starts");
    let api = server.api();

    refused(&api, &key).await;
    refused(&api, &session.access).await;
    let renewed = api
        .post(REFRESH)
        .json(&json!({"refreshToken": session.refresh}))
        .send()
        .await;
    assert_eq!(renewed.status, StatusCode::UNAUTHORIZED, "{renewed:?}");
    let accepted = api
        .post("/v1/auth/accept")
        .json(&json!({"token": invitation, "password": "a password of an old invitation"}))
        .send()
        .await;
    assert!(accepted.status.is_client_error(), "{accepted:?}");
    assert_eq!(
        server.sql("select count(*) from users where username = 'bob'"),
        "0"
    );
    let late = exchanged(&api, &code).await;
    assert_eq!(late.status, StatusCode::BAD_REQUEST, "{late:?}");
    assert_eq!(
        sign_in(&api, PASSWORD, Some(&device)).await,
        StatusCode::UNAUTHORIZED
    );
    server.sql("update users set failed_logins = 0, locked_until = null");
    assert_eq!(sign_in(&api, PASSWORD, None).await, StatusCode::OK);
}

#[tokio::test]
async fn a_new_password_for_everyone_leaves_no_old_one() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    password_session(&server, OWNER_USERNAME).await;
    let stopped = server.stop().await;
    let run = stopped
        .run(&["restored", "--passwords", "reset", "--accept-late-uploads"])
        .await;
    succeeded(&run);
    assert!(run.log.contains("xotero user set-password"), "{}", run.log);
    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
    let api = server.api();
    assert_eq!(
        sign_in(&api, PASSWORD, None).await,
        StatusCode::UNAUTHORIZED
    );
    set_password(&server, OWNER_USERNAME, "a password after the restore").await;
    assert_eq!(
        sign_in(&api, "a password after the restore", None).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn an_order_to_delete_a_copy_outlives_a_restore() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let lost = password_session(&server, OWNER_USERNAME).await;
    let own = log_in(&server.api(), OWNER_USERNAME).await;
    let session = server.sql("select id from sessions order by created_at limit 1");
    let ordered = server
        .api()
        .delete(&format!("/v1/me/sessions/{session}"))
        .query(&[("copy", "delete")])
        .bearer(&own.access)
        .send()
        .await;
    assert_eq!(ordered.status, StatusCode::NO_CONTENT, "{ordered:?}");
    let stopped = server.stop().await;
    succeeded(&stopped.run(&COMMAND).await);
    let server = stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
    let told = server
        .api()
        .post(REFRESH)
        .json(&json!({"refreshToken": lost.refresh}))
        .send()
        .await;
    assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{told:?}");
    assert_eq!(told.json()["code"], json!("delete_copy"), "{told:?}");
}

#[tokio::test]
async fn a_running_server_keeps_the_command_out() {
    let (server, _) = with_files(&[b"kept"]).await;
    let before = server.sql("select epoch from instance");
    let run = server.run(COMMAND).await;
    stopped_with(&run, "another xotero server or migration is active");
    assert_eq!(server.sql("select epoch from instance"), before);
    assert_eq!(
        server.sql("select count(*) from api_keys where revoked_at is null"),
        "3"
    );
}

#[tokio::test]
async fn a_running_collector_keeps_the_command_out() {
    let (server, desk) = with_files(&[]).await;
    let bytes = b"retired";
    issue(&desk, bytes).await.post(bytes).await;
    server.sql(&format!(
        "delete from uploads; insert into blob_retirements (blob_key, not_before) \
         values ('{}', now())",
        digest(bytes)
    ));
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    relay.hold(&digest(bytes), 0);
    let mut collector = server.collect(&relay);
    relay.wait_for(&digest(bytes), 1).await;
    let stopped = server.stop().await;
    let before = epoch(&stopped);
    let run = stopped.run(&COMMAND).await;
    stopped_with(&run, "a collector is running");
    assert_eq!(epoch(&stopped), before);
    relay.release(&digest(bytes), 0);
    let ended = collector.wait(COMMAND_TIMEOUT).await.expect("it ends");
    assert_eq!(ended.code(), Some(0), "{}", collector.log());
    succeeded(&stopped.run(&COMMAND).await);
}

#[tokio::test]
async fn a_running_command_keeps_the_collector_out() {
    let (server, desk) = with_files(&[]).await;
    let bytes = b"due while the command runs";
    issue(&desk, bytes).await.post(bytes).await;
    let stopped = server.stop().await;
    let holder = Holder::over(
        stopped.session(),
        "lock table groups in access exclusive mode",
    );
    let mut command = stopped.spawn(&ServerConfig::new(), &COMMAND, "");
    waits_for(&stopped, &holder, &mut command, "the command").await;
    stopped.sql(&format!(
        "update blob_retirements set not_before = now() - interval '1 second' \
         where blob_key = '{}'",
        digest(bytes)
    ));
    let collected = stopped.run(&["maintenance", "gc", "--once"]).await;
    stopped_with(&collected, "xotero restored is running");
    assert!(stopped.bucket().contains(&digest(bytes)).await);
    holder.rollback();
    let ended = command.wait(COMMAND_TIMEOUT).await.expect("it ends");
    assert_eq!(ended.code(), Some(0), "{}", command.log());
    succeeded(&stopped.run(&["maintenance", "gc", "--once"]).await);
    assert!(!stopped.bucket().contains(&digest(bytes)).await);
}

#[tokio::test]
async fn a_lost_a_changed_and_an_unstated_object_are_told_apart() {
    let files: [&[u8]; 5] = [
        b"held",
        b"lost",
        b"changed",
        b"copied without a checksum",
        b"changed without a checksum",
    ];
    let (server, _) = with_files(&files).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    bucket.delete(&digest(files[1])).await;
    bucket
        .put_with_checksum(&digest(files[2]), b"CHANGED")
        .await;
    bucket.put(&digest(files[3]), files[3]).await;
    bucket
        .put(&digest(files[4]), b"CHANGED without a checksum")
        .await;

    let run = stopped.run(&COMMAND).await;
    stopped_with(&run, "--accept-missing-files");
    for bytes in [files[1], files[2], files[4]] {
        let line = run
            .log
            .lines()
            .find(|line| line.contains(&digest(bytes)))
            .unwrap_or_else(|| panic!("{}", run.log));
        assert!(line.contains("paper.pdf"), "{line}");
    }
    for bytes in [files[0], files[3]] {
        assert!(!run.log.contains(&digest(bytes)), "{}", run.log);
    }
    let before = epoch(&stopped);
    let refused = stopped.refused(ServerConfig::new()).await;
    assert_eq!(refused.status.code(), Some(78), "{}", refused.log);

    let mut accepted = COMMAND.to_vec();
    accepted.push("--accept-missing-files");
    succeeded(&stopped.run(&accepted).await);
    assert_ne!(epoch(&stopped), before);
    for (bytes, expected) in files.iter().zip(["f", "t", "t", "f", "t"]) {
        assert_eq!(missing(&stopped, bytes), expected);
    }
    let mut unnamed = vec![digest(files[2]), digest(files[4])];
    unnamed.sort();
    assert_eq!(queued(&stopped), unnamed);
}

#[tokio::test]
async fn a_copy_that_was_made_in_parts_is_told_apart_by_its_bytes() {
    let files: [&[u8]; 2] = [b"copied in parts", b"changed in parts"];
    let (server, _) = with_files(&files).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    bucket.put_in_parts(&digest(files[0]), files[0]).await;
    bucket
        .put_in_parts(&digest(files[1]), b"CHANGED in parts")
        .await;
    for bytes in files {
        let stated = bucket.sha256(&digest(bytes)).await.expect("a checksum");
        assert!(stated.ends_with("-1"), "a checksum of parts: {stated}");
    }
    let mut accepted = COMMAND.to_vec();
    accepted.push("--accept-missing-files");
    succeeded(&stopped.run(&accepted).await);
    assert_eq!(missing(&stopped, files[0]), "f");
    assert_eq!(missing(&stopped, files[1]), "t");
    assert_eq!(queued(&stopped), [digest(files[1])]);
}

#[tokio::test]
async fn every_lost_file_is_marked_when_there_are_more_than_one_page() {
    let (server, _) = with_files(&[b"held"]).await;
    server.sql(
        "insert into files (library_id, attachment_id, sha256, size, content_type) \
         select (select library_id from files), gen_random_uuid(), \
                encode(sha256(number::text::bytea), 'hex'), 1, 'text/plain' \
         from generate_series(1, 600) as number",
    );
    let stopped = server.stop().await;
    let run = stopped.run(&COMMAND).await;
    stopped_with(&run, "600 files are missing");
    assert_eq!(
        stopped.sql("select count(*) from files where missing"),
        "600"
    );
    assert_eq!(missing(&stopped, b"held"), "f");
}

#[tokio::test]
async fn a_command_that_has_begun_its_work_keeps_the_server_out_of_a_new_bucket() {
    let (server, _) = with_files(&[b"gone"]).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    bucket.delete(&digest(b"gone")).await;
    bucket.delete(MARK).await;
    stopped_with(&stopped.run(&COMMAND).await, "--accept-missing-files");
    let refused = stopped.refused(ServerConfig::new()).await;
    assert_eq!(refused.status.code(), Some(78), "{}", refused.log);
}

#[tokio::test]
async fn a_file_that_came_back_is_no_longer_missing() {
    let (server, _) = with_files(&[b"back again"]).await;
    server.sql("update files set missing = true");
    let stopped = server.stop().await;
    succeeded(&stopped.run(&COMMAND).await);
    assert_eq!(missing(&stopped, b"back again"), "f");
    assert_eq!(queued(&stopped), Vec::<String>::new());
}

#[tokio::test]
async fn a_bucket_that_fails_loses_no_file() {
    let (server, _) = with_files(&[b"behind a bucket that fails"]).await;
    let stopped = server.stop().await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    let through = ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::new()
    };
    let before = epoch(&stopped);
    let mut accepted = COMMAND.to_vec();
    accepted.push("--accept-missing-files");
    for broken in ["GET", "PUT", "HEAD"] {
        relay.break_method(broken);
        let mut command = stopped.spawn(&through, &accepted, "");
        let status = command
            .wait(Duration::from_secs(60))
            .await
            .expect("it ends");
        assert_eq!(status.code(), Some(1), "{broken}: {}", command.log());
        relay.mend();
        assert_eq!(missing(&stopped, b"behind a bucket that fails"), "f");
        assert_eq!(epoch(&stopped), before, "{broken}");
    }
    succeeded(&stopped.run(&COMMAND).await);
}

#[tokio::test]
async fn a_bucket_that_never_answers_a_read_ends_the_command() {
    let bytes = b"behind a bucket that is silent";
    let (server, _) = with_files(&[bytes]).await;
    let stopped = server.stop().await;
    stopped.bucket().put(&digest(bytes), bytes).await;
    let relay = Relay::start(Services::shared().await.s3_endpoint());
    relay.silence("GET", &digest(bytes));
    let through = ServerConfig {
        s3_endpoint: Some(relay.endpoint()),
        ..ServerConfig::new()
    };
    let mut command = stopped.spawn(&through, &COMMAND, "");
    let status = command.wait(Duration::from_secs(80)).await;
    let status = status.unwrap_or_else(|| panic!("it never ends: {}", command.log()));
    assert_eq!(status.code(), Some(1), "{}", command.log());
    assert_eq!(missing(&stopped, bytes), "f");
}

#[tokio::test]
async fn every_object_without_a_row_is_queued_and_the_mark_and_foreign_objects_stay() {
    let (server, _) = with_files(&[b"named"]).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    let mut orphans: Vec<String> = Vec::new();
    let mut puts = tokio::task::JoinSet::new();
    for number in 0..1_100 {
        let bytes = format!("orphan {number}").into_bytes();
        orphans.push(digest(&bytes));
        let bucket = stopped.bucket();
        puts.spawn(async move { bucket.put(&digest(&bytes), &bytes).await });
        if puts.len() == 16 {
            puts.join_next()
                .await
                .expect("a put")
                .expect("it is stored");
        }
    }
    while let Some(put) = puts.join_next().await {
        put.expect("it is stored");
    }
    orphans.sort();
    bucket.put("dumps/before.dump", b"an operator's own").await;

    let run = stopped.run(&COMMAND).await;
    succeeded(&run);
    assert_eq!(queued(&stopped), orphans);
    assert!(run.log.contains("dumps/before.dump"), "{}", run.log);
    assert!(!run.log.contains(MARK), "{}", run.log);

    stopped.sql(&format!(
        "update blob_retirements set not_before = now() - interval '1 second' \
         where blob_key = '{}'",
        orphans[0]
    ));
    let collected = stopped.run(&["maintenance", "gc", "--once"]).await;
    succeeded(&collected);
    let mut left = orphans.split_off(1);
    left.extend([
        digest(b"named"),
        MARK.to_owned(),
        "dumps/before.dump".into(),
    ]);
    left.sort();
    assert_eq!(bucket.keys().await, left);
}

#[tokio::test]
async fn a_queued_and_a_marked_key_wait_again() {
    let (server, _) = with_files(&[]).await;
    let stopped = server.stop().await;
    let (first, second) = (digest(b"queued long ago"), digest(b"marked long ago"));
    stopped.sql(&format!(
        "insert into blob_retirements (blob_key, not_before) \
         values ('{first}', now() - interval '2 hours'); \
         insert into blob_retirements (blob_key, mark, quiet_until) \
         values ('{second}', 7, now() + interval '30 seconds')"
    ));
    succeeded(&stopped.run(&COMMAND).await);
    let mut both = vec![first, second];
    both.sort();
    assert_eq!(queued(&stopped), both);
    assert_eq!(
        stopped.sql(
            "select bool_and(not_before > now() + interval '3600 seconds') from blob_retirements"
        ),
        "t"
    );
}

#[tokio::test]
async fn questions_are_answered_by_a_person_or_in_advance() {
    let (server, _) = with_files(&[b"gone"]).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    bucket.delete(&digest(b"gone")).await;
    let before = epoch(&stopped);
    let marked = bucket.get(MARK).await;
    let state = || {
        stopped.sql(
            "select (select count(*) from api_keys where revoked_at is null) || '/' \
             || (select bucket_mark from instance)",
        )
    };
    let untouched = state();

    let unanswered = stopped.answer(&["restored"], "").await;
    stopped_with(&unanswered, "--accept-late-uploads");
    let unanswered = stopped
        .answer(&["restored", "--accept-late-uploads"], "")
        .await;
    stopped_with(&unanswered, "--passwords");
    let refused = stopped.answer(&["restored"], "no\n").await;
    stopped_with(&refused, "can still arrive");
    assert_eq!(state(), untouched);
    assert_eq!(bucket.get(MARK).await, marked);
    assert_eq!(missing(&stopped, b"gone"), "f");

    let refused = stopped.answer(&["restored"], "yes\nno\nno\n").await;
    stopped_with(&refused, "1 file is missing");
    assert_eq!(epoch(&stopped), before);
    let done = stopped.answer(&["restored"], "y\nn\ny\n").await;
    succeeded(&done);
    assert_ne!(epoch(&stopped), before);
    assert_eq!(
        stopped.sql("select count(*) from users where password_hash is null"),
        "1"
    );
    for arguments in [
        &["restored", "--passwords"][..],
        &["restored", "--passwords", "new"],
        &["restored", "--passwords", "keep", "--passwords", "keep"],
        &["restored", "now"],
    ] {
        let run = stopped.run(arguments).await;
        assert_eq!(run.status.code(), Some(2), "{arguments:?}: {}", run.log);
    }
}

#[tokio::test]
async fn the_command_waits_for_uploads_only_while_one_can_arrive() {
    let (server, _) = with_files(&[]).await;
    let bucket = server.bucket();
    let stopped = server.stop().await;
    let mark = bucket.get(MARK).await.expect("the mark");
    let mut mark: serde_json::Value = serde_json::from_slice(&mark).expect("a JSON mark");
    let served = mark["served_ms"].as_i64().expect("a time");
    let keep = ["restored", "--passwords", "keep"];
    for (seconds, waits) in [(0, true), (3_690, true), (3_721, false)] {
        mark["served_ms"] = json!(served - seconds * 1000);
        bucket.put(MARK, mark.to_string().as_bytes()).await;
        let run = stopped.run(&keep).await;
        if waits {
            stopped_with(&run, "can still arrive");
        } else {
            succeeded(&run);
        }
    }
}

#[tokio::test]
async fn the_command_prints_who_may_do_what_as_the_backup_has_it() {
    let (server, _) = crate::support::seed::key_auth_server().await;
    server.sql(&format!(
        "insert into instance_admins (user_id) values ('{BOB}'); \
         update users set disabled_at = now() where id = '{BOB}'; \
         update groups set name = E'Lab\\nadministrators: eve' where id = '{GROUP}'; \
         update audit_events set occurred_at = '2026-03-04T05:06:07Z'; \
         update library set time_ms = 0; \
         update library set time_ms = extract(epoch from timestamptz '2026-04-05T06:07:08Z') * 1000 \
         where id = (select min(id::text)::uuid from library)"
    ));
    let stopped = server.stop().await;
    let run = stopped.run(&COMMAND).await;
    succeeded(&run);
    let latest = "Last change in this database: 2026-04-05T06:07:08Z";
    assert!(run.log.contains(latest), "{}", run.log);
    stopped.sql("update library set time_ms = 0");
    let run = stopped.run(&COMMAND).await;
    succeeded(&run);
    for expected in [
        "Last change in this database: 2026-03-04T05:06:07Z",
        "accounts: \"bob\", \"owner\"",
        "administrators: \"bob\", \"owner\"",
        "disabled accounts: \"bob\"",
        "group \"Lab\\nadministrators: eve\": \"bob\" member, \"owner\" owner",
    ] {
        assert!(
            run.log.lines().any(|line| line.starts_with(expected)),
            "{expected}: {}",
            run.log
        );
    }
}

pub async fn on_bucket(stopped: &Stopped<'_>, bucket: &str, arguments: &[&str]) -> Finished {
    let config = ServerConfig {
        environment: vec![("XOTERO_S3_BUCKET", bucket.to_owned())],
        ..ServerConfig::new()
    };
    let mut command = stopped.spawn(&config, arguments, "yes\nyes\nyes\nyes\n");
    let status = command.wait(COMMAND_TIMEOUT).await.expect("it ends");
    Finished {
        status,
        log: command.log(),
    }
}

#[tokio::test]
async fn a_bucket_of_another_installation_keeps_its_files_until_the_operator_takes_it_over() {
    let (theirs, _) = with_files(&[b"a file of another installation"]).await;
    let theirs = theirs.stop().await;
    let (server, _) = with_files(&[b"a file of this installation"]).await;
    let stopped = server.stop().await;
    let bucket = theirs.bucket();
    let (keys, marked) = (bucket.keys().await, bucket.get(MARK).await);
    let before = epoch(&stopped);
    let other = theirs.sql("select id from instance");
    let own = stopped.sql("select id from instance");

    let all = [&COMMAND[..], &["--accept-missing-files"]].concat();
    for arguments in [&["restored"][..], &all] {
        let run = on_bucket(&stopped, bucket.name(), arguments).await;
        stopped_with(&run, "also the files of another installation");
        warned_of(&run.log, &own, Some(&other));
        assert!(run.log.contains("Nothing was changed"), "{}", run.log);
        assert_eq!(queued(&stopped), Vec::<String>::new());
        assert_eq!(epoch(&stopped), before);
        assert_eq!(bucket.keys().await, keys);
        assert_eq!(bucket.get(MARK).await, marked);
    }

    let confirmed = [&all[..], &["--take-over-bucket"]].concat();
    let run = on_bucket(&stopped, bucket.name(), &confirmed).await;
    succeeded(&run);
    warned_of(&run.log, &own, Some(&other));
    assert!(run.log.contains("replaces that mark"), "{}", run.log);
    assert!(
        run.log.contains("A server worked with this bucket"),
        "{}",
        run.log
    );
    assert!(run.log.contains(WILL_DELETE), "{}", run.log);
    assert_eq!(
        queued(&stopped),
        [digest(b"a file of another installation")]
    );
    assert_ne!(epoch(&stopped), before);
    let run = on_bucket(&stopped, bucket.name(), &all).await;
    succeeded(&run);
    assert!(!run.log.contains("another"), "{}", run.log);
}

#[tokio::test]
async fn a_mark_that_cannot_be_read_stops_the_command_and_a_missing_one_does_not() {
    let (server, _) = with_files(&[b"kept"]).await;
    let stopped = server.stop().await;
    let bucket = stopped.bucket();
    let before = epoch(&stopped);
    let own = stopped.sql("select id from instance");
    for unreadable in [&b"not a mark"[..], b"", br#"{"number":1}"#] {
        bucket.put(MARK, unreadable).await;
        let run = stopped.run(&COMMAND).await;
        stopped_with(&run, "also the files of another installation");
        warned_of(&run.log, &own, None);
        assert_eq!(epoch(&stopped), before);
        assert_eq!(bucket.get(MARK).await.as_deref(), Some(unreadable));
    }
    let confirmed = [&COMMAND[..], &["--take-over-bucket"]].concat();
    let run = stopped.run(&confirmed).await;
    succeeded(&run);
    warned_of(&run.log, &own, None);
    assert!(run.log.contains(WILL_DELETE), "{}", run.log);
    bucket.delete(MARK).await;
    let run = stopped.run(&COMMAND).await;
    succeeded(&run);
    for words in [
        "This bucket has no mark",
        "cannot tell whether another installation uses it",
        "Check the name of the bucket.",
        WILL_DELETE,
    ] {
        assert!(run.log.contains(words), "{words}: {}", run.log);
    }
}

async fn waits_for(stopped: &Stopped<'_>, holder: &Holder, command: &mut Process, step: &str) {
    let deadline = std::time::Instant::now() + COMMAND_TIMEOUT;
    while stopped.sql(&format!(
        "select count(*) from pg_stat_activity where {} = any(pg_blocking_pids(pid))",
        holder.pid
    )) == "0"
    {
        assert!(command.exited().is_none(), "{step}: {}", command.log());
        assert!(std::time::Instant::now() < deadline, "{step} never waits");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

struct Killed {
    step: &'static str,
    lock: String,
}

fn steps() -> Vec<Killed> {
    let step = |step, lock: &str| Killed {
        step,
        lock: lock.to_owned(),
    };
    vec![
        step("the uploads", "lock table uploads in access exclusive mode"),
        step("the files", "select from files for update"),
        step(
            "the bucket",
            &format!(
                "insert into blob_retirements (blob_key, not_before) values ('{}', now())",
                digest(b"orphan")
            ),
        ),
        step("the access", "lock table sessions in access exclusive mode"),
        step("the roles", "lock table groups in access exclusive mode"),
        step("the epoch", "select from instance for update"),
    ]
}

async fn before_a_kill() -> (Stopped<'static>, PathBuf) {
    let (server, desk) = with_files(&[b"held", b"lost"]).await;
    password_session(&server, OWNER_USERNAME).await;
    uploaded(&desk, b"finished and unused").await;
    let dump = server.backup();
    uploaded(&desk, b"orphan").await;
    let stopped = server.stop().await;
    stopped.bucket().delete(&digest(b"lost")).await;
    (stopped, dump)
}

fn left_by(stopped: &Stopped<'_>) -> String {
    stopped.sql(
        "select (select count(*) from uploads) || '|' \
         || (select string_agg(sha256 || missing, ',' order by sha256) from files) || '|' \
         || (select string_agg(blob_key || (mark is null), ',' order by blob_key) \
             from blob_retirements) || '|' \
         || (select count(*) from sessions where revoked_at is null) || '|' \
         || (select count(*) from api_keys where revoked_at is null) || '|' \
         || (select count(*) from trusted_devices)",
    )
}

#[tokio::test]
async fn the_command_ends_in_one_state_wherever_it_was_killed() {
    let mut accepted = COMMAND.to_vec();
    accepted.push("--accept-missing-files");
    let (stopped, dump) = before_a_kill().await;
    stopped.restore(&dump);
    succeeded(&stopped.run(&accepted).await);
    let expected = left_by(&stopped);
    assert!(expected.starts_with("0|"), "{expected}");
    assert!(expected.ends_with("|0|0|0"), "{expected}");
    assert!(expected.contains(&digest(b"orphan")), "{expected}");
    assert!(
        expected.contains(&format!("{}true", digest(b"finished and unused"))),
        "{expected}"
    );

    for Killed { step, lock } in steps() {
        stopped.restore(&dump);
        let before = epoch(&stopped);
        let holder = Holder::over(stopped.session(), &lock);
        let mut command = stopped.spawn(&ServerConfig::new(), &accepted, "");
        waits_for(&stopped, &holder, &mut command, step).await;
        let deadline = std::time::Instant::now() + COMMAND_TIMEOUT;
        command.kill();
        holder.rollback();
        while stopped.sql(
            "select count(*) from pg_locks where locktype = 'advisory' and granted \
             and database = (select oid from pg_database where datname = current_database())",
        ) != "0"
        {
            assert!(std::time::Instant::now() < deadline, "{step} never ends");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(epoch(&stopped), before, "{step}");
        let refused = stopped.refused(ServerConfig::new()).await;
        assert_eq!(refused.status.code(), Some(78), "{step}: {}", refused.log);

        succeeded(&stopped.run(&accepted).await);
        assert_eq!(left_by(&stopped), expected, "{step}");
        assert_ne!(epoch(&stopped), before, "{step}");
        succeeded(&stopped.run(&accepted).await);
        assert_eq!(left_by(&stopped), expected, "{step}, a second time");
    }
    stopped
        .start(ServerConfig::new())
        .await
        .expect("the server starts");
}
