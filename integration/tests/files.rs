use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::files::{
    ask, attach, attachment, count, digest, due, file, issue, queue, set_file, set_image, uploaded,
    QUEUE_WAIT_SECONDS,
};
use crate::support::seed::{key_auth_server, personal_library, GROUP};
use crate::support::server::Server;
use crate::support::sync::{
    alone, create, digest as record_digest, id, invalid, purge, refused, set, shared, text, trash,
    wrote, Cells, Desk,
};

const BYTES: &[u8] = b"the bytes of one file";
const OTHER: &[u8] = b"the bytes of another.";

fn rows(server: &Server<'_>) -> String {
    server.sql(
        "select coalesce(string_agg(attachment_id || ' ' || sha256 || ' ' || size || ' ' || \
         content_type || ' ' || missing, ',' order by attachment_id), '') from files",
    )
}

async fn purged(desk: &Desk, record: &str) {
    let cells = desk.cells().await;
    let outcome = desk
        .one(purge(&id(), record, &record_digest(&cells, record)))
        .await;
    assert_eq!(outcome["result"], json!("applied"), "{outcome}");
}

fn word(n: u32) -> String {
    let letter = |place: u32| char::from(b'a' + (n / 26u32.pow(place) % 26) as u8);
    format!("{}{}{}{} ", letter(3), letter(2), letter(1), letter(0))
}

async fn put_text(desk: &Desk, record: &str, bytes: &[u8], text: &[u8]) -> StatusCode {
    said(desk, record, bytes, text).await.0
}

async fn said(desk: &Desk, record: &str, bytes: &[u8], text: &[u8]) -> (StatusCode, Value) {
    let answer = desk
        .request(
            Method::PUT,
            &format!("files/{record}/text?sha256={}", digest(bytes)),
        )
        .bytes(text.to_vec())
        .send()
        .await;
    let body = serde_json::from_slice(&answer.body).unwrap_or(Value::Null);
    (answer.status, body)
}

async fn found(desk: &Desk, words: &str) -> Vec<String> {
    let answer = desk
        .request(Method::GET, "search")
        .query(&[("q", words)])
        .send()
        .await;
    assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
    let body = answer.json();
    assert_eq!(body["more"], json!(false));
    let mut ids: Vec<String> = body["attachments"]
        .as_array()
        .expect("attachments")
        .iter()
        .map(|id| id.as_str().expect("an id").to_owned())
        .collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_finished_upload_is_attached_by_a_command_which_uses_it_up() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    let command = id();
    let outcome = desk.one(set_file(&command, &record, BYTES, None)).await;
    assert_eq!(
        outcome,
        json!({"id": command, "result": "applied", "number": 2, "version": command})
    );
    assert_eq!(
        rows(&server),
        format!(
            "{record} {} {} application/pdf false",
            digest(BYTES),
            BYTES.len()
        )
    );
    assert_eq!(count(&server, "uploads", BYTES), "0");
    let held = desk.cell(&record, "file").await.expect("the cell file");
    assert_eq!((held.value, held.version), (file(BYTES), command));
}

#[tokio::test]
async fn a_command_for_a_file_that_is_not_stored_is_file_missing_for_good() {
    let (server, desk) = alone().await;
    let record = attachment(&desk).await;
    let first = set_file(&id(), &record, BYTES, None);
    assert_eq!(
        desk.one(first.clone()).await["result"],
        json!("file_missing")
    );

    let upload = issue(&desk, BYTES).await;
    assert_eq!(upload.post(BYTES).await, StatusCode::CREATED);
    let unfinished = attach(&desk, &record, BYTES, None).await;
    assert_eq!(unfinished["result"], json!("file_missing"), "{unfinished}");
    assert_eq!(rows(&server), "");

    uploaded(&desk, OTHER).await;
    let finished = crate::support::files::finish(&desk, &upload.id).await;
    assert_eq!(finished.status, StatusCode::OK, "{finished:?}");
    assert_eq!(desk.one(first).await["result"], json!("file_missing"));
    let again = attach(&desk, &record, BYTES, None).await;
    assert_eq!(again["result"], json!("applied"), "{again}");
    assert_eq!(count(&server, "uploads", OTHER), "1");
}

#[tokio::test]
async fn two_files_race_for_one_attachment_and_the_second_is_a_conflict() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    uploaded(&desk, OTHER).await;
    let record = attachment(&desk).await;
    let (one, other) = tokio::join!(
        attach(&desk, &record, BYTES, None),
        attach(&desk, &record, OTHER, None)
    );
    let (won, lost, kept) = if one["result"] == json!("applied") {
        (BYTES, &other, OTHER)
    } else {
        (OTHER, &one, BYTES)
    };
    assert_eq!(lost["result"], json!("conflict"), "{one} {other}");
    assert!(rows(&server).contains(&digest(won)), "{}", rows(&server));
    assert_eq!(server.sql("select count(*) from files"), "1");
    assert_eq!(count(&server, "uploads", won), "0");
    assert_eq!(count(&server, "uploads", kept), "1");

    let version = desk.cell(&record, "file").await.expect("the cell").version;
    let stale = attach(&desk, &record, kept, None).await;
    assert_eq!(stale["result"], json!("conflict"), "{stale}");
    let equal = attach(&desk, &record, won, None).await;
    assert_eq!(equal["result"], json!("applied"), "{equal}");
    assert_eq!(equal["version"], json!(version));
    let next = attach(&desk, &record, kept, Some(&version)).await;
    assert_eq!(next["result"], json!("applied"), "{next}");
    assert_eq!(queue(&server, won), "queued");
}

#[tokio::test]
async fn an_upload_of_another_account_or_library_attaches_nothing() {
    let shared = shared().await;
    shared.server.sql(&format!(
        "update groups set file_editing = 'members' where id = '{GROUP}'"
    ));
    uploaded(&shared.alice, BYTES).await;
    let record = attachment(&shared.alice).await;

    let other_account = attach(&shared.bob, &record, BYTES, None).await;
    assert_eq!(
        other_account["result"],
        json!("file_missing"),
        "{other_account}"
    );

    let own = personal_library(&shared.server, shared.server.owner());
    let elsewhere = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
    let there = attachment(&elsewhere).await;
    let other_library = attach(&elsewhere, &there, BYTES, None).await;
    assert_eq!(
        other_library["result"],
        json!("file_missing"),
        "{other_library}"
    );
    assert_eq!(rows(&shared.server), "");
    assert_eq!(count(&shared.server, "uploads", BYTES), "1");

    let owner = attach(&shared.alice, &record, BYTES, None).await;
    assert_eq!(owner["result"], json!("applied"), "{owner}");
}

#[tokio::test]
async fn one_object_serves_two_libraries_and_a_member_without_the_right_is_denied() {
    let shared = shared().await;
    uploaded(&shared.alice, BYTES).await;
    let record = attachment(&shared.alice).await;
    attach(&shared.alice, &record, BYTES, None).await;

    let denied = attach(&shared.bob, &record, BYTES, None).await;
    assert_eq!(denied["result"], json!("denied"), "{denied}");

    let own = personal_library(&shared.server, shared.server.owner());
    let elsewhere = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
    let present = ask(&elsewhere, BYTES).await;
    assert_eq!(present.json(), json!({"present": true}));
    let there = attachment(&elsewhere).await;
    let second = attach(&elsewhere, &there, BYTES, None).await;
    assert_eq!(second["result"], json!("applied"), "{second}");
    assert_eq!(count(&shared.server, "files", BYTES), "2");
    assert_eq!(count(&shared.server, "uploads", BYTES), "0");

    let wrong = id();
    let other_size = json!({"id": wrong, "type": "attachment.set_file", "attachment": there,
        "sha256": digest(BYTES), "size": BYTES.len() + 1, "filename": "paper.pdf",
        "content_type": "application/pdf", "base": second["version"]});
    assert_eq!(
        elsewhere.one(other_size).await,
        json!({"id": wrong, "result": "invalid", "rule": "value"})
    );
}

#[tokio::test]
async fn another_file_and_a_purge_queue_the_key_of_the_row_for_the_wait() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    uploaded(&desk, OTHER).await;
    let record = attachment(&desk).await;
    let first = attach(&desk, &record, BYTES, None).await;
    assert_eq!(queue(&server, BYTES), "");
    let second = attach(&desk, &record, OTHER, first["version"].as_str()).await;
    assert_eq!(second["result"], json!("applied"), "{second}");
    assert_eq!(queue(&server, BYTES), "queued");
    assert_eq!(
        server.sql(&format!(
            "select round(extract(epoch from not_before - clock_timestamp()) / 10) \
             from blob_retirements where blob_key = '{}'",
            digest(BYTES)
        )),
        (QUEUE_WAIT_SECONDS / 10).to_string()
    );
    assert!(rows(&server).contains(&digest(OTHER)));

    purged(&desk, &record).await;
    assert_eq!(rows(&server), "");
    assert_eq!(queue(&server, OTHER), "queued");
    let collected = server.run(["maintenance", "gc", "--once"]).await;
    assert!(collected.status.success(), "{}", collected.log);
    assert!(server.bucket().contains(&digest(BYTES)).await);
    assert!(server.bucket().contains(&digest(OTHER)).await);
}

#[tokio::test]
async fn a_purge_of_a_note_takes_its_files_and_leaves_those_of_its_item() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    uploaded(&desk, OTHER).await;
    let (item, note, picture, paper) = (id(), id(), id(), id());
    let made = desk
        .send(&[
            create(&id(), "item", &item, None, json!({})),
            create(
                &id(),
                "note",
                &note,
                Some(&item),
                json!({"text": "<p>No image is named</p>"}),
            ),
            create(&id(), "attachment", &picture, Some(&note), json!({})),
            create(&id(), "attachment", &paper, Some(&item), json!({})),
            set_image(&id(), &picture, BYTES, None),
            set_file(&id(), &paper, OTHER, None),
            trash(&id(), &note, true, None),
        ])
        .await;
    assert!(
        made.iter().all(|outcome| outcome["result"] == "applied"),
        "{made:?}"
    );
    purged(&desk, &note).await;
    let alive = |record: &str| {
        server.sql(&format!(
            "select value from cells where record_id = '{record}' and field = 'purged'"
        ))
    };
    assert_eq!(
        [&item, &note, &picture, &paper].map(|record| alive(record)),
        ["false", "true", "true", "false"]
    );
    assert_eq!(
        (queue(&server, BYTES), queue(&server, OTHER)),
        ("queued".to_owned(), String::new())
    );
    assert_eq!(count(&server, "files", BYTES), "0");
    assert_eq!(count(&server, "files", OTHER), "1");
}

#[tokio::test]
async fn a_note_takes_an_image_and_no_other_file() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    uploaded(&desk, OTHER).await;
    let (item, note, picture) = (id(), id(), id());
    let made = desk
        .send(&[
            create(&id(), "item", &item, None, json!({})),
            create(&id(), "note", &note, Some(&item), json!({"text": "t"})),
            create(&id(), "attachment", &picture, Some(&note), json!({})),
        ])
        .await;
    assert!(
        made.iter().all(|outcome| outcome["result"] == "applied"),
        "{made:?}"
    );
    let paper = id();
    assert_eq!(
        desk.one(set_file(&paper, &picture, BYTES, None)).await,
        invalid(&paper, "parent")
    );
    assert_eq!(rows(&server), "");
    assert_eq!(count(&server, "uploads", BYTES), "1");

    let first = id();
    assert_eq!(
        desk.one(set_image(&first, &picture, BYTES, None)).await,
        wrote(&first, 4)
    );
    let other = id();
    assert_eq!(
        desk.one(set_file(&other, &picture, OTHER, Some(&first)))
            .await,
        invalid(&other, "parent")
    );
    let row = format!("{} {} image/png false", digest(BYTES), BYTES.len());
    assert_eq!(rows(&server), format!("{picture} {row}"));
    assert_eq!(desk.cell(&picture, "file").await.unwrap().version, first);
    assert_eq!(count(&server, "uploads", OTHER), "1");

    let (late, wrong, right, replaced) = (id(), id(), id(), id());
    let together = desk
        .send(&[
            create(&id(), "attachment", &late, Some(&note), json!({})),
            set_file(&wrong, &late, OTHER, None),
            set_image(&right, &late, BYTES, None),
            set_file(&replaced, &late, OTHER, Some(&right)),
        ])
        .await;
    assert_eq!(
        together[1..],
        [
            invalid(&wrong, "parent"),
            wrote(&right, 6),
            invalid(&replaced, "parent")
        ]
    );
    let second = id();
    assert_eq!(
        desk.one(set_image(&second, &picture, OTHER, Some(&first)))
            .await,
        wrote(&second, 7)
    );
}

type Change = fn(&Cells, &str, &str) -> Value;

fn version(cells: &Cells, record: &str, field: &str) -> String {
    cells[&(record.to_owned(), field.to_owned())]
        .version
        .clone()
}

fn another_title(cells: &Cells, item: &str, _: &str) -> Value {
    let base = version(cells, item, "title");
    set(&id(), item, "title", "Streams", Some(&base))
}

fn out_of_the_trash(cells: &Cells, item: &str, _: &str) -> Value {
    trash(&id(), item, false, Some(&version(cells, item, "trashed")))
}

fn another_text(cells: &Cells, _: &str, note: &str) -> Value {
    text(&id(), note, "another", Some(&version(cells, note, "text")))
}

#[tokio::test]
async fn a_late_deletion_takes_an_item_with_its_note_its_file_and_the_bytes_or_nothing() {
    let shared = shared().await;
    let (server, alice, bob) = (&shared.server, &shared.alice, &shared.bob);
    let changes: [(&str, Change); 3] = [
        ("title", another_title),
        ("trash", out_of_the_trash),
        ("note", another_text),
    ];
    for (name, change) in changes {
        for deletion_first in [false, true] {
            let bytes = format!("the bytes of the file, {name}, {deletion_first}").into_bytes();
            uploaded(alice, &bytes).await;
            let (item, note, paper) = (id(), id(), id());
            let made = alice
                .send(&[
                    create(&id(), "item", &item, None, json!({"title": "Rivers"})),
                    create(&id(), "note", &note, Some(&item), json!({"text": "a note"})),
                    create(&id(), "attachment", &paper, Some(&item), json!({})),
                    set_file(&id(), &paper, &bytes, None),
                    trash(&id(), &item, true, None),
                ])
                .await;
            assert!(made.iter().all(|outcome| outcome["result"] == "applied"));
            let records = [item.clone(), note.clone(), paper.clone()];
            let of_family = |cells: &Cells| -> Vec<(String, String, Value)> {
                cells
                    .iter()
                    .filter(|((record, _), _)| records.contains(record))
                    .map(|((record, field), held)| {
                        (record.clone(), field.clone(), held.value.clone())
                    })
                    .collect()
            };
            let seen = alice.cells().await;
            let deletion = purge(&id(), &item, &record_digest(&seen, &item));
            let other = change(&bob.cells().await, &item, &note);

            if deletion_first {
                assert_eq!(alice.one(deletion).await["result"], json!("applied"));
                let late = bob.one(other.clone()).await;
                assert_eq!(late, refused(other["id"].as_str().unwrap(), "gone"));
                let both = (alice.cells().await, bob.cells().await);
                assert_eq!(both.0, both.1);
                let mut gone = records.to_vec();
                gone.sort();
                let purged = |record: String| (record, "purged".to_owned(), json!(true));
                let gone: Vec<_> = gone.into_iter().map(purged).collect();
                assert_eq!(of_family(&both.0), gone, "{name}");
                assert_eq!(count(server, "files", &bytes), "0", "{name}");
                assert_eq!(queue(server, &bytes), "queued", "{name}");
                due(server, &bytes);
                let collected = server.run(["maintenance", "gc", "--once"]).await;
                assert!(collected.status.success(), "{}", collected.log);
                assert!(!server.bucket().contains(&digest(&bytes)).await, "{name}");
            } else {
                assert_eq!(bob.one(other).await["result"], json!("applied"));
                let before = of_family(&bob.cells().await);
                assert_eq!(before.len(), of_family(&seen).len());
                let late = alice.one(deletion.clone()).await;
                assert_eq!(late, refused(deletion["id"].as_str().unwrap(), "conflict"));
                let both = (alice.cells().await, bob.cells().await);
                assert_eq!(both.0, both.1);
                assert_eq!(of_family(&both.0), before, "{name}");
                assert_eq!(count(server, "files", &bytes), "1", "{name}");
                assert_eq!(queue(server, &bytes), "", "{name}");
                let collected = server.run(["maintenance", "gc", "--once"]).await;
                assert!(collected.status.success(), "{}", collected.log);
                assert!(server.bucket().contains(&digest(&bytes)).await, "{name}");
                let signed = bob.get(&format!("files/{paper}")).await;
                assert_eq!(signed.status, StatusCode::OK, "{name} {signed:?}");
            }
        }
    }
}

#[tokio::test]
async fn a_file_row_marked_missing_makes_nothing_present() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    let first = attach(&desk, &record, BYTES, None).await;
    server.sql("update files set missing = true");

    let lost = desk.get(&format!("files/{record}")).await;
    assert_eq!(lost.status, StatusCode::NOT_FOUND, "{lost:?}");
    assert_eq!(lost.json(), json!({"code": "file_missing"}));
    let other = attachment(&desk).await;
    let from_row = attach(&desk, &other, BYTES, None).await;
    assert_eq!(from_row["result"], json!("file_missing"), "{from_row}");

    uploaded(&desk, BYTES).await;
    let healed = attach(&desk, &record, BYTES, first["version"].as_str()).await;
    assert_eq!(healed["result"], json!("applied"), "{healed}");
    assert!(rows(&server).ends_with("false"), "{}", rows(&server));
    assert_eq!(
        desk.get(&format!("files/{record}")).await.status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn a_download_is_signed_with_its_disposition_and_a_type_from_the_list() {
    let shared = shared().await;
    uploaded(&shared.alice, BYTES).await;
    uploaded(&shared.alice, OTHER).await;
    let record = attachment(&shared.alice).await;
    attach(&shared.alice, &record, BYTES, None).await;
    let page = attachment(&shared.alice).await;
    let unlisted = json!({"id": id(), "type": "attachment.set_file", "attachment": page,
        "sha256": digest(OTHER), "size": OTHER.len(), "filename": "page.html",
        "content_type": "text/html", "base": null});
    assert_eq!(shared.alice.one(unlisted).await["result"], json!("applied"));

    for (record, bytes, served) in [
        (&record, BYTES, "application/pdf"),
        (&page, OTHER, "application/octet-stream"),
    ] {
        let signed = shared.bob.get(&format!("files/{record}")).await;
        assert_eq!(signed.status, StatusCode::OK, "{signed:?}");
        assert_eq!(signed.header("Cache-Control"), Some("no-store"));
        let body = signed.json();
        assert!(body["expires"].as_str().is_some_and(|at| at.ends_with('Z')));
        let download = reqwest::get(body["url"].as_str().expect("a url"))
            .await
            .expect("the bucket answers");
        assert_eq!(download.status(), StatusCode::OK);
        let header = |name: &str| {
            download
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        };
        assert_eq!(header("Content-Disposition").as_deref(), Some("attachment"));
        assert_eq!(header("Content-Type").as_deref(), Some(served));
        assert_eq!(header("Cache-Control").as_deref(), Some("no-store"));
        assert_eq!(download.bytes().await.expect("the bytes").as_ref(), bytes);
    }

    let limited = Desk::open(
        &shared.server,
        &shared.keys.bob_limited.token,
        &shared.bob.library,
    )
    .await;
    let denied = limited.get(&format!("files/{record}")).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    assert_eq!(denied.json(), json!({"code": "denied"}));
    let none = attachment(&shared.alice).await;
    assert_eq!(
        shared.alice.get(&format!("files/{none}")).await.status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn the_text_of_a_file_is_kept_for_its_digest_and_found_in_its_library_only() {
    let shared = shared().await;
    uploaded(&shared.alice, BYTES).await;
    uploaded(&shared.alice, OTHER).await;
    let record = attachment(&shared.alice).await;
    let first = attach(&shared.alice, &record, BYTES, None).await;
    let bare = attachment(&shared.alice).await;

    assert_eq!(
        put_text(&shared.alice, &bare, BYTES, b"alpha").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        said(&shared.alice, &record, OTHER, b"alpha").await,
        (StatusCode::CONFLICT, json!({"code": "file_changed"}))
    );
    assert_eq!(
        said(&shared.bob, &record, BYTES, b"alpha").await,
        (StatusCode::FORBIDDEN, json!({"code": "denied"}))
    );
    let text = "Alpha beta, gamma. \u{d55c}\u{ae00} \u{bcf8}\u{bb38}";
    assert_eq!(
        put_text(&shared.alice, &record, BYTES, text.as_bytes()).await,
        StatusCode::NO_CONTENT
    );
    for (words, hit) in [
        ("beta", true),
        ("ALPHA gamma", true),
        ("\"alpha beta\"", true),
        ("\"beta alpha\"", false),
        ("\u{bcf8}\u{bb38}", true),
        ("delta", false),
        ("alpha -gamma", false),
    ] {
        let expected = if hit { vec![record.clone()] } else { vec![] };
        assert_eq!(found(&shared.bob, words).await, expected, "{words}");
    }
    let own = personal_library(&shared.server, shared.server.owner());
    let elsewhere = Desk::open(&shared.server, &shared.keys.owner.token, &own).await;
    assert_eq!(found(&elsewhere, "beta").await, Vec::<String>::new());

    assert_eq!(
        put_text(&shared.alice, &record, BYTES, b"epsilon").await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(found(&shared.alice, "beta").await, Vec::<String>::new());
    assert_eq!(
        found(&shared.alice, "epsilon").await,
        std::slice::from_ref(&record)
    );

    let renamed = json!({"id": id(), "type": "attachment.set_file", "attachment": record,
        "sha256": digest(BYTES), "size": BYTES.len(), "filename": "renamed.pdf",
        "content_type": "application/pdf", "base": first["version"]});
    let renamed = shared.alice.one(renamed).await;
    assert_eq!(renamed["result"], json!("applied"), "{renamed}");
    assert_eq!(
        found(&shared.alice, "epsilon").await,
        std::slice::from_ref(&record)
    );

    let other = attach(&shared.alice, &record, OTHER, renamed["version"].as_str()).await;
    assert_eq!(other["result"], json!("applied"), "{other}");
    assert_eq!(found(&shared.alice, "epsilon").await, Vec::<String>::new());
    assert_eq!(
        put_text(&shared.alice, &record, OTHER, b"zeta").await,
        StatusCode::NO_CONTENT
    );
    purged(&shared.alice, &record).await;
    assert_eq!(found(&shared.alice, "zeta").await, Vec::<String>::new());
    assert_eq!(shared.server.sql("select count(*) from file_text"), "0");
}

#[tokio::test]
async fn a_text_with_more_distinct_words_than_the_index_takes_is_refused_by_name() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    attach(&desk, &record, BYTES, None).await;
    assert_eq!(
        put_text(&desk, &record, BYTES, b"kept").await,
        StatusCode::NO_CONTENT
    );
    let words: String = (0..140_000).map(word).collect();
    assert!(words.len() < crate::support::files::TEXT_BYTES);
    assert_eq!(
        said(&desk, &record, BYTES, words.as_bytes()).await,
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"code": "too_many_words"})
        )
    );
    assert_eq!(found(&desk, "kept").await, std::slice::from_ref(&record));
    assert_eq!(server.sql("select count(*) from file_text"), "1");
    let fewer: String = (0..20_000).map(word).collect();
    assert_eq!(
        put_text(&desk, &record, BYTES, fewer.as_bytes()).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(found(&desk, word(19_999).trim()).await, [record]);
}

#[tokio::test]
async fn a_text_that_the_index_does_not_take_in_time_is_refused_by_name() {
    let (server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    attach(&desk, &record, BYTES, None).await;
    assert_eq!(
        put_text(&desk, &record, BYTES, b"kept").await,
        StatusCode::NO_CONTENT
    );
    let joined = "a_".repeat(crate::support::files::TEXT_BYTES / 2);
    let started = std::time::Instant::now();
    assert_eq!(
        said(&desk, &record, BYTES, joined.as_bytes()).await,
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"code": "text_too_slow"})
        )
    );
    let took = started.elapsed().as_secs();
    let deadline = crate::support::files::TEXT_INDEX_SECONDS;
    assert!((deadline..deadline * 3).contains(&took), "{took} s");
    assert_eq!(found(&desk, "kept").await, std::slice::from_ref(&record));
    assert_eq!(server.sql("select count(*) from file_text"), "1");
    assert_eq!(
        put_text(&desk, &record, BYTES, b"after").await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(found(&desk, "after").await, [record]);
}

#[tokio::test]
async fn a_text_is_utf8_without_a_zero_byte_and_within_its_limit() {
    let (_server, desk) = alone().await;
    uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    attach(&desk, &record, BYTES, None).await;
    for text in [&b"a\xffb"[..], &b"a\0b"[..]] {
        assert_eq!(
            said(&desk, &record, BYTES, text).await,
            (StatusCode::BAD_REQUEST, json!({"code": "malformed"}))
        );
    }
    let unnamed = desk
        .request(Method::PUT, &format!("files/{record}/text"))
        .bytes(b"a".to_vec())
        .send()
        .await;
    assert_eq!(unnamed.status, StatusCode::BAD_REQUEST, "{unnamed:?}");
    let limit = crate::support::files::TEXT_BYTES;
    assert_eq!(
        put_text(&desk, &record, BYTES, &vec![b'a'; limit]).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        put_text(&desk, &record, BYTES, &vec![b'a'; limit + 1]).await,
        StatusCode::PAYLOAD_TOO_LARGE
    );
}

#[tokio::test]
async fn a_search_names_words_and_returns_at_most_a_thousand_attachments() {
    let shared = shared().await;
    for words in ["", " ", &"a".repeat(257)] {
        let answer = shared
            .alice
            .request(Method::GET, "search")
            .query(&[("q", words)])
            .send()
            .await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{words:?}");
    }
    let unasked = shared.alice.get("search").await;
    assert_eq!(unasked.status, StatusCode::BAD_REQUEST, "{unasked:?}");
    let limited = Desk::open(
        &shared.server,
        &shared.keys.bob_limited.token,
        &shared.bob.library,
    )
    .await;
    let denied = limited.get("search?q=a").await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");

    shared.server.sql(&format!(
        "insert into files (size, library_id, attachment_id, sha256, content_type) \
         select 1, '{library}', gen_random_uuid(), repeat('a', 64), 'text/plain' \
         from generate_series(1, 1001); \
         insert into file_text (library_id, attachment_id, sha256, words) \
         select library_id, attachment_id, sha256, to_tsvector('simple', 'common') from files",
        library = shared.alice.library
    ));
    let answer = shared.alice.get("search?q=common").await;
    assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
    let body = answer.json();
    assert_eq!(body["attachments"].as_array().map(Vec::len), Some(1000));
    assert_eq!(body["more"], json!(true));
}

#[tokio::test]
async fn the_log_of_an_upload_and_a_download_holds_no_signed_address_and_no_key() {
    let (server, keys) = key_auth_server().await;
    let key = &keys.owner.token;
    let library = personal_library(&server, server.owner());
    let desk = Desk::open(&server, key, &library).await;
    let upload = uploaded(&desk, BYTES).await;
    let record = attachment(&desk).await;
    attach(&desk, &record, BYTES, None).await;
    let path = format!("files/{record}");
    let signed = desk.get(&path).await;
    assert_eq!(signed.status, StatusCode::OK, "{signed:?}");
    let address = signed.json()["url"].as_str().expect("a url").to_owned();
    let (_, signed_with) = address
        .split_once("X-Amz-Signature=")
        .expect("the address is signed");
    let signature = signed_with.split('&').next().expect("a signature");
    let field = |name: &str| {
        let (_, value) = upload
            .fields
            .iter()
            .find(|(field, _)| field == name)
            .unwrap_or_else(|| panic!("the form has no {name}"));
        value.as_str()
    };

    let log = server.log();
    for asked in ["/uploads", path.as_str()] {
        assert!(log.contains(asked), "{asked}: {log}");
    }
    for (name, secret) in [
        ("the key", key.as_str()),
        ("the signature of the download", signature),
        ("the signature of the form", field("x-amz-signature")),
        ("the policy of the form", field("Policy")),
    ] {
        assert!(secret.len() >= 16, "{name}: {secret}");
        assert!(!log.contains(secret), "{name}: {log}");
    }
}
