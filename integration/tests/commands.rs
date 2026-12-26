use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::limits::MAX_CELLS_READ;
use crate::support::api::Response;
use crate::support::locks::{blocked_by, Holder};
use crate::support::seed::{BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, OWNER_USERNAME};
use crate::support::sessions::{log_out, password_session};
use crate::support::sync::{
    alone, applied, create, digest, digest_of, family, id, invalid, moved, number, purge, refused,
    set, shared, tag, text, trash, with_item, wrote, Desk, Held, Shared,
};

const ELSEWHERE: &str = "https://elsewhere.example";

fn listed(response: &Response, name: &str) -> Vec<String> {
    response
        .headers
        .get_all(name)
        .iter()
        .flat_map(|value| value.to_str().expect("ASCII header value").split(','))
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn any_origin(response: &Response) {
    assert_eq!(
        response.single("Access-Control-Allow-Origin"),
        Ok("*"),
        "{response:?}"
    );
}

#[tokio::test]
pub async fn a_creation_and_an_edit_arrive_in_the_feed_with_their_numbers() {
    let (_server, desk) = alone().await;
    let (item, made, edit) = (id(), id(), id());
    let outcomes = desk
        .send(&[
            create(
                &made,
                "item",
                &item,
                None,
                json!({"title": "A title", "type": "book"}),
            ),
            set(&edit, &item, "title", "Another title", Some(&made)),
        ])
        .await;
    assert_eq!(outcomes, [wrote(&made, 1), wrote(&edit, 2)]);

    let page = desk.page(0).await;
    assert_eq!(page["through"], json!(2));
    assert_eq!(page["head"], json!(2));
    let entries = page["changes"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["number"], json!(1));
    assert_eq!(entries[0]["command"], json!(made));
    assert_eq!(entries[0]["record"], json!(item));
    assert_eq!(entries[0]["kind"], json!("item"));
    assert_eq!(
        entries[0]["cells"],
        json!({"purged": false, "type": "book"})
    );
    assert!(entries[0]["account"].is_string() && entries[0]["time"].is_string());
    assert_eq!(entries[1]["cells"], json!({"title": "Another title"}));
    assert_eq!(entries[1]["time"], Value::Null);
    assert_eq!(desk.page(2).await["changes"], json!([]));
}

#[tokio::test]
pub async fn a_repeated_command_gets_its_first_answer_and_changes_nothing() {
    let (_server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({})).await;
    let (first, later) = (id(), id());
    let command = set(&first, &item, "title", "first", None);
    assert_eq!(desk.one(command.clone()).await, wrote(&first, 2));
    assert_eq!(
        desk.one(set(&later, &item, "title", "later", Some(&first)))
            .await,
        wrote(&later, 3)
    );
    assert_eq!(desk.one(command.clone()).await, wrote(&first, 2));
    assert_eq!(
        desk.send(&[command.clone(), command]).await,
        [wrote(&first, 2), wrote(&first, 2)]
    );
    let held = desk.cell(&item, "title").await.unwrap();
    assert_eq!(
        (held.value, held.version, held.number),
        (json!("later"), later, 3)
    );
    assert_eq!(desk.head().await, 3);
    assert_eq!(desk.cell(&item, "purged").await.unwrap().version, made);
}

#[tokio::test]
pub async fn a_stale_base_with_another_value_is_a_conflict() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({"title": "x"})).await;
    let (hers, his) = (id(), id());
    assert_eq!(
        alice
            .one(set(&hers, &item, "title", "hers", Some(&made)))
            .await,
        wrote(&hers, 2)
    );
    assert_eq!(
        bob.one(set(&his, &item, "title", "his", Some(&made))).await,
        refused(&his, "conflict")
    );
    let held = bob.cell(&item, "title").await.unwrap();
    assert_eq!(
        (held.value, held.version, held.number),
        (json!("hers"), hers, 2)
    );
    assert_eq!(bob.head().await, 2);
    let unset = id();
    assert_eq!(
        bob.one(set(&unset, &item, "date", "2020", Some(&made)))
            .await,
        refused(&unset, "conflict")
    );
}

#[tokio::test]
pub async fn an_equal_value_is_applied_with_the_version_of_the_cell() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({"title": "x"})).await;
    let (hers, his, next) = (id(), id(), id());
    alice
        .one(set(&hers, &item, "title", "same", Some(&made)))
        .await;
    assert_eq!(
        bob.one(set(&his, &item, "title", "same", Some(&made)))
            .await,
        applied(&his, 2, &hers)
    );
    assert_eq!(bob.cell(&item, "title").await.unwrap().version, hers);
    assert_eq!(bob.head().await, 2);
    assert_eq!(
        bob.one(set(&next, &item, "title", "next", Some(&hers)))
            .await,
        wrote(&next, 3)
    );

    let (first, second) = (id(), id());
    assert_eq!(
        alice.one(tag(&first, &item, "to read", true, None)).await,
        wrote(&first, 4)
    );
    assert_eq!(
        bob.one(tag(&second, &item, "to read", true, None)).await,
        applied(&second, 4, &first)
    );

    let (note, born, long) = (id(), id(), "long ".repeat(40_000));
    alice
        .one(create(&born, "note", &note, None, json!({"text": long})))
        .await;
    let (same, other) = (id(), id());
    assert_eq!(
        bob.one(text(&same, &note, &long, None)).await,
        applied(&same, 5, &born)
    );
    assert_eq!(
        bob.one(text(&other, &note, "short", None)).await,
        refused(&other, "conflict")
    );
}

#[tokio::test]
pub async fn an_id_of_another_account_or_for_another_cell_or_value_is_invalid() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({})).await;
    let used = id();
    let command = set(&used, &item, "title", "hers", None);
    assert_eq!(alice.one(command.clone()).await, wrote(&used, 2));
    assert_eq!(bob.one(command.clone()).await, invalid(&used, "reused"));
    assert_eq!(
        alice.one(set(&used, &item, "title", "other", None)).await,
        invalid(&used, "reused")
    );
    assert_eq!(
        alice.one(set(&used, &item, "date", "hers", None)).await,
        invalid(&used, "reused")
    );
    assert_eq!(alice.one(command).await, wrote(&used, 2));
    for unfit in ["one", "00000000-0000-4000-8000-000000000001"] {
        assert_eq!(
            alice
                .one(set(unfit, &item, "title", "z", Some(&used)))
                .await,
            invalid(unfit, "id")
        );
    }
    assert_eq!(alice.cell(&item, "title").await.unwrap().version, used);
    assert_eq!(alice.cell(&item, "purged").await.unwrap().version, made);
}

#[tokio::test]
pub async fn a_request_of_another_epoch_is_refused_and_decides_nothing() {
    let (server, desk) = alone().await;
    let (item, made) = (id(), id());
    let command = create(&made, "item", &item, None, json!({}));
    let mut stale = desk.clone();
    stale.epoch = "00000000-0000-4000-8000-00000000e9e9".to_owned();
    for response in [
        stale.post(std::slice::from_ref(&command)).await,
        stale
            .get(&format!("changes?epoch={}&after=0", stale.epoch))
            .await,
    ] {
        assert_eq!(response.status, StatusCode::CONFLICT, "{response:?}");
        assert_eq!(response.json(), json!({"code": "epoch_changed"}));
    }
    assert_eq!(desk.head().await, 0);
    assert_eq!(desk.one(command.clone()).await, wrote(&made, 1));

    server.sql("update instance set epoch = gen_random_uuid()");
    let old = desk.post(std::slice::from_ref(&command)).await;
    assert_eq!(old.status, StatusCode::CONFLICT, "{old:?}");
    let old = desk
        .get(&format!("changes?epoch={}&after=0", desk.epoch))
        .await;
    assert_eq!(old.status, StatusCode::CONFLICT, "{old:?}");
    let listed = server.sql("select epoch from instance");
    assert_ne!(listed, desk.epoch);
    let mut fresh = desk.clone();
    fresh.epoch = listed;
    assert_eq!(fresh.one(command).await, wrote(&made, 1));
}

#[tokio::test]
pub async fn two_databases_never_share_an_epoch() {
    let ((_first, one), (_second, other)) = (alone().await, alone().await);
    assert_ne!(one.epoch, other.epoch);
    for epoch in [&one.epoch, &other.epoch] {
        assert_eq!(epoch.len(), 36, "{epoch}");
        assert_ne!(epoch, "00000000-0000-0000-0000-000000000000");
    }
}

#[tokio::test]
pub async fn the_list_of_libraries_names_the_epoch_and_each_head() {
    let Shared {
        server,
        keys,
        alice,
        ..
    } = shared().await;
    with_item(&alice, json!({"title": "x"})).await;
    let listed = server
        .api()
        .get("/v1/libraries")
        .bearer(&keys.bob_full.token)
        .send()
        .await
        .json();
    assert_eq!(listed["epoch"], json!(alice.epoch));
    let head = |library: &str| {
        listed["libraries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == library)
            .map(|entry| number(&entry["head"]))
    };
    assert_eq!(head(GROUP_LIBRARY), Some(1));
    assert_eq!(head(BOB_LIBRARY), Some(0));
}

#[tokio::test]
pub async fn an_account_that_may_not_write_is_denied_and_stays_denied() {
    let Shared {
        server, alice, bob, ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({"title": "x"})).await;
    server.sql(&format!(
        "update groups set library_editing = 'admins' where id = '{GROUP}'"
    ));
    let (denied, later) = (id(), id());
    let command = set(&denied, &item, "title", "his", Some(&made));
    assert_eq!(bob.one(command.clone()).await, refused(&denied, "denied"));
    assert_eq!(bob.pull(0).await.len(), 1);
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = '{GROUP}'"
    ));
    assert_eq!(bob.one(command).await, refused(&denied, "denied"));
    assert_eq!(
        bob.one(set(&later, &item, "title", "his", Some(&made)))
            .await,
        wrote(&later, 2)
    );
}

#[tokio::test]
pub async fn a_library_out_of_reach_is_not_found() {
    let Shared {
        server,
        keys,
        alice,
        ..
    } = shared().await;
    let hers = Desk::open(&server, &keys.owner.token, BOB_LIBRARY).await;
    let nowhere = Desk::open(&server, &keys.owner.token, &id()).await;
    for desk in [&hers, &nowhere] {
        let command = create(&id(), "item", &id(), None, json!({}));
        assert_eq!(desk.post(&[command]).await.status, StatusCode::NOT_FOUND);
        let changes = format!("changes?epoch={}&after=0", desk.epoch);
        assert_eq!(desk.get(&changes).await.status, StatusCode::NOT_FOUND);
        let note = format!("notes/{}/text", id());
        assert_eq!(desk.get(&note).await.status, StatusCode::NOT_FOUND);
    }
    assert_eq!(alice.head().await, 0);
}

#[tokio::test]
pub async fn a_request_that_cannot_be_read_fails_as_a_whole() {
    let (_server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({})).await;
    let good = set(&id(), &item, "title", "x", None);
    let unknown = json!({"id": id(), "type": "item.fly", "item": item});
    for body in [
        "{".to_owned(),
        json!({"commands": [good]}).to_string(),
        json!({"epoch": desk.epoch, "commands": [good, unknown]}).to_string(),
    ] {
        let response = desk.post_raw(body).await.unwrap();
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{response:?}");
        assert_eq!(response.json(), json!({"code": "malformed"}));
    }
    let many: Vec<Value> = (0..101)
        .map(|n| tag(&id(), &item, &format!("t{n}"), true, None))
        .collect();
    assert_eq!(desk.post(&many).await.status, StatusCode::PAYLOAD_TOO_LARGE);
    let long = "a".repeat(2 * 1024 * 1024);
    let notes: Vec<Value> = (0..9)
        .map(|_| create(&id(), "note", &id(), None, json!({"text": long})))
        .collect();
    let large = json!({"epoch": desk.epoch, "commands": notes}).to_string();
    if let Ok(response) = desk.post_raw(large).await {
        assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);
    }
    for query in ["changes", "changes?epoch=1&after=0", "changes?after=0"] {
        let response = desk.get(query).await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "{query}: {response:?}"
        );
    }
    let before = format!("changes?epoch={}&after=-1", desk.epoch);
    assert_eq!(desk.get(&before).await.status, StatusCode::BAD_REQUEST);
    assert_eq!(desk.head().await, 1);
    assert_eq!(desk.cell(&item, "purged").await.unwrap().version, made);
}

#[tokio::test]
pub async fn a_command_that_breaks_a_rule_does_not_hold_up_the_next() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let (unknown, long, good) = (id(), id(), id());
    let commands = [
        set(&unknown, &item, "colour of the cover", "red", None),
        set(&long, &item, "title", &"a".repeat(64 * 1024 + 1), None),
        set(&good, &item, "title", &"a".repeat(64 * 1024), None),
    ];
    let expected = [
        invalid(&unknown, "field"),
        invalid(&long, "limit"),
        wrote(&good, 2),
    ];
    assert_eq!(desk.send(&commands).await, expected);
    assert_eq!(desk.send(&commands).await, expected);
    assert_eq!(desk.head().await, 2);
}

#[tokio::test]
pub async fn a_purge_needs_the_digest_of_all_cells_and_leaves_a_tombstone() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({"title": "x", "date": "2020"})).await;
    let seen = digest(&alice.cells().await, &item);
    let (edit, hers, his) = (id(), id(), id());
    assert_eq!(
        bob.one(set(&edit, &item, "title", "his", Some(&made)))
            .await,
        wrote(&edit, 2)
    );
    assert_eq!(
        alice
            .one(set(&hers, &item, "date", "2021", Some(&made)))
            .await,
        wrote(&hers, 3)
    );
    let behind = digest(
        &{
            let mut cells = alice.cells().await;
            cells
                .get_mut(&(item.clone(), "title".to_owned()))
                .unwrap()
                .version = made.clone();
            cells
        },
        &item,
    );
    for stale in [&seen, &behind] {
        let refusal = id();
        assert_eq!(
            alice.one(purge(&refusal, &item, stale)).await,
            refused(&refusal, "conflict")
        );
    }
    assert_eq!(alice.cell(&item, "title").await.unwrap().version, edit);

    let whole = digest(&bob.cells().await, &item);
    assert_eq!(bob.one(purge(&his, &item, &whole)).await, wrote(&his, 4));
    let entries = alice.pull(0).await;
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0]["number"], json!(4));
    assert_eq!(entries[0]["command"], json!(his));
    assert_eq!(entries[0]["record"], json!(item));
    assert_eq!(entries[0]["cells"], json!({"purged": true}));
    let (late, again) = (id(), id());
    assert_eq!(
        alice
            .one(set(&late, &item, "title", "late", Some(&edit)))
            .await,
        refused(&late, "gone")
    );
    assert_eq!(
        alice
            .one(create(&again, "item", &item, None, json!({})))
            .await,
        refused(&again, "gone")
    );
}

async fn with_family(desk: &Desk) -> [String; 4] {
    let (item, _) = with_item(desk, json!({"title": "x"})).await;
    let (note, paper, mark) = (id(), id(), id());
    let born = desk
        .send(&[
            create(&id(), "note", &note, Some(&item), json!({"text": "t"})),
            create(&id(), "attachment", &paper, Some(&item), json!({})),
            create(&id(), "annotation", &mark, Some(&paper), json!({})),
        ])
        .await;
    assert!(born.iter().all(|outcome| outcome["result"] == "applied"));
    [item, note, paper, mark]
}

fn left(cells: &crate::support::sync::Cells, records: &[String]) -> Vec<(String, Value)> {
    cells
        .iter()
        .filter(|((record, _), _)| records.contains(record))
        .map(|((_, field), held)| (field.clone(), held.value.clone()))
        .collect()
}

#[tokio::test]
pub async fn a_purge_takes_the_records_below_under_one_number() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let records = with_family(&alice).await;
    let [item, note, paper, mark] = &records;
    let (other, _) = with_item(&alice, json!({})).await;
    let seen = alice.cells().await;
    assert_eq!(family(&seen, item).len(), 4);
    let made = seen[&(note.clone(), "text".to_owned())].version.clone();
    let (gone, head) = (id(), alice.head().await);
    assert_eq!(
        alice.one(purge(&gone, item, &digest(&seen, item))).await,
        wrote(&gone, head + 1)
    );

    let mut entries = bob.pull(head).await;
    entries.sort_by_key(|entry| entry["kind"].as_str().map(str::to_owned));
    let tombstone = |record: &str, kind: &str| {
        let mut entry = json!({"number": head + 1, "command": gone, "record": record,
            "kind": kind, "cells": {"purged": true}});
        entry["account"] = entries[0]["account"].clone();
        entry["time"] = entries[0]["time"].clone();
        entry
    };
    assert_eq!(
        entries,
        [
            tombstone(mark, "annotation"),
            tombstone(paper, "attachment"),
            tombstone(item, "item"),
            tombstone(note, "note"),
        ]
    );
    assert_eq!(
        left(&bob.cells().await, &records),
        vec![("purged".to_owned(), json!(true)); 4]
    );
    let (late, into) = (id(), id());
    assert_eq!(
        bob.one(text(&late, note, "u", Some(&made))).await,
        refused(&late, "gone")
    );
    assert_eq!(
        bob.one(create(&into, "annotation", &id(), Some(paper), json!({})))
            .await,
        refused(&into, "gone")
    );
    assert_eq!(
        bob.cell(&other, "purged").await.unwrap().value,
        json!(false)
    );
}

#[tokio::test]
pub async fn a_purge_of_a_record_below_leaves_the_records_above_and_beside_it() {
    let (_server, desk) = alone().await;
    let records = with_family(&desk).await;
    let [item, note, paper, mark] = &records;
    let seen = desk.cells().await;
    let (gone, head) = (id(), desk.head().await);
    assert_eq!(
        desk.one(purge(&gone, paper, &digest(&seen, paper))).await,
        wrote(&gone, head + 1)
    );
    let after = desk.cells().await;
    assert_eq!(
        left(&after, &[paper.clone(), mark.clone()]),
        vec![("purged".to_owned(), json!(true)); 2]
    );
    let stay = [item.clone(), note.clone()];
    assert_eq!(left(&after, &stay), left(&seen, &stay));
    let last = id();
    assert_eq!(
        desk.one(purge(&last, item, &digest(&after, item))).await,
        wrote(&last, head + 2)
    );
}

#[tokio::test]
pub async fn the_digest_of_a_purge_names_the_cells_of_the_records_below() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let [item, note, paper, _] = with_family(&alice).await;
    let seen = alice.cells().await;
    let alone = id();
    assert_eq!(
        alice
            .one(purge(&alone, &item, &digest_of(&seen, &[&item])))
            .await,
        refused(&alone, "conflict")
    );

    let made = seen[&(note.clone(), "text".to_owned())].version.clone();
    let (theirs, stale) = (id(), id());
    assert_eq!(
        bob.one(text(&theirs, &note, "u", Some(&made))).await["result"],
        json!("applied")
    );
    assert_eq!(
        alice.one(purge(&stale, &item, &digest(&seen, &item))).await,
        refused(&stale, "conflict")
    );
    assert_eq!(alice.cell(&note, "text").await.unwrap().version, theirs);

    let before = alice.cells().await;
    let (late, unseen) = (id(), id());
    assert_eq!(
        bob.one(create(&id(), "annotation", &late, Some(&paper), json!({})))
            .await["result"],
        json!("applied")
    );
    assert_eq!(
        alice
            .one(purge(&unseen, &item, &digest(&before, &item)))
            .await,
        refused(&unseen, "conflict")
    );
    assert_eq!(
        alice.cell(&late, "purged").await.unwrap().value,
        json!(false)
    );

    let (gone, head) = (id(), alice.head().await);
    let whole = digest(&alice.cells().await, &item);
    assert_eq!(
        alice.one(purge(&gone, &item, &whole)).await,
        wrote(&gone, head + 1)
    );
    assert_eq!(
        alice.cell(&late, "purged").await.unwrap().value,
        json!(true)
    );
}

#[tokio::test]
pub async fn a_purge_that_is_refused_deletes_no_record_below() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let [item, ..] = with_family(&alice).await;
    let seen = alice.cells().await;
    let made = seen[&(item.clone(), "title".to_owned())].version.clone();
    assert_eq!(
        bob.one(set(&id(), &item, "title", "his", Some(&made)))
            .await["result"],
        json!("applied")
    );
    let (before, head) = (bob.cells().await, bob.head().await);
    let stays = id();
    assert_eq!(
        alice.one(purge(&stays, &item, &digest(&seen, &item))).await,
        refused(&stays, "conflict")
    );
    assert_eq!(alice.cells().await, before);
    assert_eq!(alice.head().await, head);
}

#[tokio::test]
async fn a_record_that_moves_into_a_family_goes_with_it_in_the_same_request() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let (paper, mark, born) = (id(), id(), id());
    desk.send(&[
        create(&born, "attachment", &paper, None, json!({})),
        create(&id(), "annotation", &mark, Some(&paper), json!({})),
    ])
    .await;
    let (enters, gone, head) = (id(), id(), desk.head().await);
    let mut shown = desk.cells().await;
    let place = shown
        .get_mut(&(paper.clone(), "parent".to_owned()))
        .unwrap();
    (place.value, place.version) = (json!(item), enters.clone());
    assert_eq!(family(&shown, &item).len(), 3);
    assert_eq!(
        desk.send(&[
            moved(&enters, &paper, Some(&item), Some(&born)),
            purge(&gone, &item, &digest(&shown, &item)),
        ])
        .await,
        [wrote(&enters, head + 1), wrote(&gone, head + 2)]
    );
    assert_eq!(
        left(&desk.cells().await, &[item, paper, mark]),
        vec![("purged".to_owned(), json!(true)); 3]
    );
}

#[tokio::test]
async fn a_record_that_moves_below_a_new_record_of_a_family_goes_with_it_in_the_same_request() {
    let (_server, desk) = alone().await;
    let (shelf, chest, inner, born) = (id(), id(), id(), id());
    desk.send(&[
        create(&id(), "collection", &shelf, None, json!({"name": "s"})),
        create(&born, "collection", &chest, None, json!({"name": "c"})),
        create(
            &id(),
            "collection",
            &inner,
            Some(&chest),
            json!({"name": "i"}),
        ),
    ])
    .await;
    let (fresh, made, enters, gone) = (id(), id(), id(), id());
    let head = desk.head().await;
    let mut shown = desk.cells().await;
    let of_shelf: Vec<(String, Held)> = shown
        .iter()
        .filter(|((of, _), _)| *of == shelf)
        .map(|((_, field), held)| (field.clone(), held.clone()))
        .collect();
    for (field, mut held) in of_shelf {
        held.version = made.clone();
        if field == "parent" {
            held.value = json!(shelf);
        }
        shown.insert((fresh.clone(), field), held);
    }
    let place = shown
        .get_mut(&(chest.clone(), "parent".to_owned()))
        .unwrap();
    (place.value, place.version) = (json!(fresh), enters.clone());
    assert_eq!(family(&shown, &shelf).len(), 4);
    assert_eq!(
        desk.send(&[
            create(
                &made,
                "collection",
                &fresh,
                Some(&shelf),
                json!({"name": "f"})
            ),
            moved(&enters, &chest, Some(&fresh), Some(&born)),
            purge(&gone, &shelf, &digest(&shown, &shelf)),
        ])
        .await,
        [
            wrote(&made, head + 1),
            wrote(&enters, head + 2),
            wrote(&gone, head + 3)
        ]
    );
    assert_eq!(
        left(&desk.cells().await, &[shelf, fresh, chest, inner]),
        vec![("purged".to_owned(), json!(true)); 4]
    );
}

#[tokio::test]
async fn a_record_that_moves_beside_a_purge_does_not_count_as_purged() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let (other, _) = with_item(&desk, json!({})).await;
    let (paper, born, note) = (id(), id(), id());
    desk.send(&[
        create(&born, "attachment", &paper, Some(&item), json!({})),
        create(&id(), "note", &note, None, json!({})),
    ])
    .await;
    let marks: Vec<Value> = (0..5_000)
        .map(|_| create(&id(), "annotation", &id(), Some(&paper), json!({})))
        .collect();
    for hundred in marks.chunks(100) {
        let outcomes = desk.send(hundred).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let seen = desk.cells().await;
    let moving: std::collections::HashSet<String> = family(&seen, &paper).into_iter().collect();
    let cells = seen.keys().filter(|(of, _)| moving.contains(of)).count();
    assert!(cells > 10_000, "{cells}");
    let (enters, gone, head) = (id(), id(), desk.head().await);
    assert_eq!(
        desk.send(&[
            moved(&enters, &paper, Some(&other), Some(&born)),
            purge(&gone, &note, &digest(&seen, &note)),
        ])
        .await,
        [wrote(&enters, head + 1), wrote(&gone, head + 2)]
    );
}

#[tokio::test]
async fn a_family_of_5000_notes_goes_in_parts_and_the_rest_after_the_device_died() {
    let (server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({"title": "x"})).await;
    let notes: Vec<String> = (0..5_000).map(|_| id()).collect();
    for hundred in notes.chunks(100) {
        let born: Vec<Value> = hundred
            .iter()
            .map(|note| create(&id(), "note", note, Some(&item), json!({"text": "t"})))
            .collect();
        let outcomes = desk.send(&born).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let seen = desk.cells().await;
    assert_eq!(seen.len(), 2 + 5_000 * 3);

    let whole = desk
        .post(&[purge(&id(), &item, &digest(&seen, &item))])
        .await;
    assert_eq!(whole.status, StatusCode::PAYLOAD_TOO_LARGE, "{whole:?}");
    assert_eq!(desk.cells().await, seen);

    let (first, rest) = notes.split_at(1_736);
    let mut outbox: Vec<Value> = first
        .iter()
        .map(|note| purge(&id(), note, &digest_of(&seen, &[note])))
        .collect();
    let mut last = vec![item.as_str()];
    last.extend(rest.iter().map(String::as_str));
    outbox.push(purge(&id(), &item, &digest_of(&seen, &last)));
    let posts: Vec<&[Value]> = outbox.chunks(100).collect();
    assert_eq!(posts.len(), 18);
    assert_eq!((posts[17].len() - 1) * 3 + 2 + rest.len() * 3, 9_902);

    for post in &posts[..9] {
        let outcomes = desk.send(post).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    desk.send(posts[9]).await;
    assert_eq!(
        desk.cell(&item, "purged").await.unwrap().value,
        json!(false)
    );
    assert_eq!(family(&desk.cells().await, &item).len(), 1 + 4_000);

    let again = desk.fresh(&server).await;
    for post in &posts[9..] {
        let outcomes = again.send(post).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let after = again.cells().await;
    assert_eq!(after.len(), 5_001);
    assert!(after
        .iter()
        .all(|((_, field), held)| field == "purged" && held.value == json!(true)));
    let gone = &outbox[outbox.len() - 1]["id"];
    let together = after.values().filter(|held| json!(held.version) == *gone);
    assert_eq!(together.count(), 1 + rest.len());
}

#[tokio::test]
async fn a_family_counts_its_cells_below_a_note_too() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let (note, last) = (id(), id());
    let mut made = vec![create(&id(), "note", &note, Some(&item), json!({}))];
    let values = json!({"title": "a.png", "url": "", "accessed": ""});
    made.extend(
        (0..1_999).map(|_| create(&id(), "attachment", &id(), Some(&note), values.clone())),
    );
    made.push(create(&id(), "attachment", &last, Some(&note), json!({})));
    made.push(trash(&id(), &note, true, None));
    for hundred in made.chunks(100) {
        let outcomes = desk.send(hundred).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let seen = desk.cells().await;
    assert_eq!(seen.len(), 10_001);
    assert_eq!(family(&seen, &note).len(), 2_001);
    let whole = desk
        .post(&[purge(&id(), &item, &digest(&seen, &item))])
        .await;
    assert_eq!(whole.status, StatusCode::PAYLOAD_TOO_LARGE, "{whole:?}");
    assert_eq!(desk.cells().await, seen);

    let (gone, head) = (id(), desk.head().await);
    assert_eq!(
        desk.one(purge(&id(), &last, &digest(&seen, &last))).await["result"],
        json!("applied")
    );
    let rest = digest(&desk.cells().await, &item);
    assert_eq!(
        desk.one(purge(&gone, &item, &rest)).await,
        wrote(&gone, head + 2)
    );
    assert!(desk
        .cells()
        .await
        .iter()
        .all(|((_, field), held)| field == "purged" && held.value == json!(true)));
}

const PAGE: &str = "https://example.org/paper";

fn address(id: &str, attachment: &str, value: &str, base: Option<&str>) -> Value {
    json!({"id": id, "type": "attachment.set", "attachment": attachment,
           "field": "url", "value": value, "base": base})
}

struct BelowNote {
    item: String,
    other: String,
    note: String,
    picture: String,
    paper: String,
    written: String,
    born: String,
    filed: String,
}

impl BelowNote {
    fn new() -> Self {
        let [item, other, note, picture, paper, written, born, filed] =
            std::array::from_fn(|_| id());
        Self {
            item,
            other,
            note,
            picture,
            paper,
            written,
            born,
            filed,
        }
    }

    fn made(&self) -> Vec<Value> {
        let Self { item, note, .. } = self;
        vec![
            create(&id(), "item", item, None, json!({})),
            create(&id(), "item", &self.other, None, json!({})),
            create(
                &self.written,
                "note",
                note,
                Some(item),
                json!({"text": "t"}),
            ),
            create(
                &self.born,
                "attachment",
                &self.picture,
                Some(note),
                json!({}),
            ),
            create(
                &self.filed,
                "attachment",
                &self.paper,
                Some(item),
                json!({}),
            ),
        ]
    }

    fn held(&self) -> Vec<(Value, &'static str)> {
        let Self {
            other,
            note,
            picture,
            paper,
            born,
            filed,
            ..
        } = self;
        let mark = create(&id(), "annotation", &id(), Some(picture), json!({}));
        vec![
            (mark, "parent"),
            (tag(&id(), picture, "to read", true, None), "kind"),
            (moved(&id(), picture, Some(other), Some(born)), "parent"),
            (moved(&id(), picture, None, Some(born)), "parent"),
            (moved(&id(), paper, Some(note), Some(filed)), "parent"),
        ]
    }

    fn linked(&self) -> Vec<(Value, &'static str)> {
        let link = json!({"title": "a page", "url": PAGE});
        vec![
            (
                create(&id(), "attachment", &id(), Some(&self.note), link),
                "parent",
            ),
            (address(&id(), &self.picture, PAGE, None), "parent"),
        ]
    }
}

async fn refused_after_and_with_the_creation(
    desk: &Desk,
    wrong: fn(&BelowNote) -> Vec<(Value, &'static str)>,
) -> BelowNote {
    let refusal = |(command, rule): &(Value, &str)| invalid(command["id"].as_str().unwrap(), rule);
    let after = BelowNote::new();
    let made = desk.send(&after.made()).await;
    assert!(made.iter().all(|outcome| outcome["result"] == "applied"));
    let before = desk.cells().await;
    for sent in wrong(&after) {
        assert_eq!(desk.one(sent.0.clone()).await, refusal(&sent), "{}", sent.0);
    }
    assert_eq!(desk.cells().await, before);

    let with = BelowNote::new();
    let (made, wrong) = (with.made(), wrong(&with));
    let both = made.iter().chain(wrong.iter().map(|(command, _)| command));
    let outcomes = desk.send(&both.cloned().collect::<Vec<_>>()).await;
    let (born, refused) = outcomes.split_at(made.len());
    assert!(born.iter().all(|outcome| outcome["result"] == "applied"));
    assert_eq!(refused, wrong.iter().map(refusal).collect::<Vec<_>>());
    assert_eq!(desk.head().await, 2 * made.len() as i64);
    after
}

#[tokio::test]
async fn an_attachment_below_a_note_takes_no_mark_and_no_tag_and_stays_there() {
    let (_server, desk) = alone().await;
    let after = refused_after_and_with_the_creation(&desk, BelowNote::held).await;
    let BelowNote {
        item,
        other,
        note,
        picture,
        paper,
        written,
        born,
        filed,
    } = &after;

    let (line, away, with_note, late) = (id(), id(), id(), id());
    assert_eq!(
        desk.send(&[
            create(&line, "annotation", &id(), Some(paper), json!({})),
            moved(&away, paper, Some(other), Some(filed)),
            moved(&with_note, note, Some(other), Some(written)),
            moved(&late, picture, Some(item), Some(born)),
        ])
        .await,
        [
            wrote(&line, 11),
            wrote(&away, 12),
            wrote(&with_note, 13),
            invalid(&late, "parent")
        ]
    );
    assert_eq!(
        desk.cell(picture, "parent").await.unwrap().value,
        json!(note)
    );
}

#[tokio::test]
async fn an_attachment_below_a_note_is_no_link() {
    let (_server, desk) = alone().await;
    let after = refused_after_and_with_the_creation(&desk, BelowNote::linked).await;
    let (link, beside, empty) = (id(), id(), id());
    let page = json!({"url": PAGE});
    assert_eq!(
        desk.send(&[
            create(&link, "attachment", &id(), Some(&after.item), page),
            address(&beside, &after.paper, PAGE, None),
            address(&empty, &after.picture, "", None),
        ])
        .await,
        [wrote(&link, 11), wrote(&beside, 12), wrote(&empty, 13)]
    );
}

#[tokio::test]
async fn a_move_of_an_image_to_its_own_note_is_applied() {
    let (_server, desk) = alone().await;
    let after = BelowNote::new();
    desk.send(&after.made()).await;
    let (repeat, again) = (id(), id());
    assert_eq!(
        desk.send(&[
            moved(&repeat, &after.picture, Some(&after.note), None),
            moved(&again, &after.picture, Some(&after.note), Some(&after.born)),
        ])
        .await,
        [applied(&repeat, 4, &after.born), wrote(&again, 6)]
    );

    let with = BelowNote::new();
    let stays = id();
    let together = [
        with.made(),
        vec![moved(&stays, &with.picture, Some(&with.note), None)],
    ]
    .concat();
    assert_eq!(
        desk.send(&together).await[5],
        applied(&stays, 10, &with.born)
    );
    assert_eq!(
        desk.cell(&with.picture, "parent").await.unwrap().value,
        json!(with.note)
    );
}

#[tokio::test]
pub async fn a_purge_and_a_child_refuse_each_other() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, _) = with_item(&alice, json!({})).await;
    let (other, _) = with_item(&alice, json!({})).await;
    let whole = digest(&alice.cells().await, &item);
    let (note, born, stays) = (id(), id(), id());
    assert_eq!(
        bob.one(create(
            &born,
            "note",
            &note,
            Some(&item),
            json!({"text": "t"})
        ))
        .await,
        wrote(&born, 3)
    );
    assert_eq!(
        alice.one(purge(&stays, &item, &whole)).await,
        refused(&stays, "conflict")
    );
    let (away, gone, back, late) = (id(), id(), id(), id());
    assert_eq!(
        bob.one(moved(&away, &note, Some(&other), Some(&born)))
            .await,
        wrote(&away, 4)
    );
    assert_eq!(
        alice.one(purge(&gone, &item, &whole)).await,
        wrote(&gone, 5)
    );
    assert_eq!(
        bob.one(moved(&back, &note, Some(&item), Some(&away))).await,
        refused(&back, "gone")
    );
    assert_eq!(
        bob.one(create(&late, "note", &id(), Some(&item), json!({})))
            .await,
        refused(&late, "gone")
    );
    let held = bob.cell(&note, "parent").await.unwrap();
    assert_eq!((held.value, held.version), (json!(other), away));
}

#[tokio::test]
pub async fn a_move_follows_the_base_and_refuses_a_cycle_and_a_parent_out_of_the_library() {
    let Shared {
        server,
        keys,
        alice,
        bob,
    } = shared().await;
    let (a, b, c) = (id(), id(), id());
    let (made_a, made_b, made_c) = (id(), id(), id());
    alice
        .send(&[
            create(&made_a, "collection", &a, None, json!({"name": "a"})),
            create(&made_b, "collection", &b, Some(&a), json!({"name": "b"})),
            create(&made_c, "collection", &c, Some(&b), json!({"name": "c"})),
        ])
        .await;
    for parent in [&c, &a] {
        let cycle = id();
        assert_eq!(
            alice
                .one(moved(&cycle, &a, Some(parent), Some(&made_a)))
                .await,
            invalid(&cycle, "cycle")
        );
    }
    let (first, stale, same) = (id(), id(), id());
    assert_eq!(
        alice.one(moved(&first, &c, Some(&a), Some(&made_c))).await,
        wrote(&first, 4)
    );
    assert_eq!(
        bob.one(moved(&stale, &c, None, Some(&made_c))).await,
        refused(&stale, "conflict")
    );
    assert_eq!(
        bob.one(moved(&same, &c, Some(&a), Some(&made_c))).await,
        applied(&same, 4, &first)
    );
    let (under, cycle) = (id(), id());
    assert_eq!(
        bob.send(&[
            moved(&under, &b, Some(&c), Some(&made_b)),
            moved(&cycle, &c, Some(&b), Some(&first)),
        ])
        .await,
        [wrote(&under, 5), invalid(&cycle, "cycle")]
    );

    let elsewhere = Desk::open(&server, &keys.bob_full.token, BOB_LIBRARY).await;
    let (shelf, built, abroad, born) = (id(), id(), id(), id());
    elsewhere
        .one(create(
            &built,
            "collection",
            &shelf,
            None,
            json!({"name": "his"}),
        ))
        .await;
    assert_eq!(
        bob.one(moved(&abroad, &c, Some(&shelf), Some(&first)))
            .await,
        refused(&abroad, "gone")
    );
    assert_eq!(
        bob.one(create(
            &born,
            "collection",
            &id(),
            Some(&shelf),
            json!({"name": "d"})
        ))
        .await,
        refused(&born, "gone")
    );
    let (item, _) = with_item(&alice, json!({})).await;
    let wrong = id();
    assert_eq!(
        alice
            .one(moved(&wrong, &c, Some(&item), Some(&first)))
            .await,
        invalid(&wrong, "parent")
    );
    assert_eq!(alice.cell(&c, "parent").await.unwrap().value, json!(a));
}

#[tokio::test]
pub async fn the_trash_follows_the_base() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (item, _) = with_item(&alice, json!({})).await;
    let (first, stale, same, out) = (id(), id(), id(), id());
    assert_eq!(
        alice.one(trash(&first, &item, true, None)).await,
        wrote(&first, 2)
    );
    assert_eq!(
        bob.one(trash(&stale, &item, false, None)).await,
        refused(&stale, "conflict")
    );
    assert_eq!(
        bob.one(trash(&same, &item, true, None)).await,
        applied(&same, 2, &first)
    );
    assert_eq!(
        bob.one(trash(&out, &item, false, Some(&first))).await,
        wrote(&out, 3)
    );
    assert_eq!(
        alice.cell(&item, "trashed").await.unwrap().value,
        json!(false)
    );
}

#[tokio::test]
pub async fn memberships_links_and_the_colour_of_a_tag_are_cells() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let (other, _) = with_item(&desk, json!({})).await;
    let (shelf, built, put, link, colour, lost) = (id(), id(), id(), id(), id(), id());
    let outcomes = desk
        .send(&[
            create(&built, "collection", &shelf, None, json!({"name": "s"})),
            json!({"id": put, "type": "item.collect", "item": item, "collection": shelf, "present": true, "base": null}),
            json!({"id": link, "type": "item.link", "item": other, "other": item, "present": true, "base": null}),
            json!({"id": colour, "type": "tag.color", "tag": "to read", "color": "#ff8800", "base": null}),
            json!({"id": lost, "type": "item.collect", "item": item, "collection": id(), "present": true, "base": null}),
        ])
        .await;
    assert_eq!(
        outcomes,
        [
            wrote(&built, 3),
            wrote(&put, 4),
            wrote(&link, 5),
            wrote(&colour, 6),
            refused(&lost, "gone")
        ]
    );
    let cells = desk.cells().await;
    let value = |record: &str, field: String| {
        cells
            .get(&(record.to_owned(), field))
            .map(|held| held.value.clone())
    };
    assert_eq!(
        value(&item, format!("collection:{shelf}")),
        Some(json!(true))
    );
    let (low, high) = if item < other {
        (&item, &other)
    } else {
        (&other, &item)
    };
    assert_eq!(value(low, format!("link:{high}")), Some(json!(true)));
    assert_eq!(
        value(&desk.library, "color:to read".to_owned()),
        Some(json!("#ff8800"))
    );
    let entry = desk.pull(5).await.remove(0);
    assert_eq!(entry["kind"], json!("library"));
    assert_eq!(entry["record"], json!(desk.library));
}

fn collected(id: &str, item: &str, collection: &str) -> Value {
    json!({"id": id, "type": "item.collect", "item": item, "collection": collection, "present": true, "base": null})
}

fn linked(id: &str, item: &str, other: &str) -> Value {
    json!({"id": id, "type": "item.link", "item": item, "other": other, "present": true, "base": null})
}

fn cells_of(cells: &crate::support::sync::Cells, record: &str) -> usize {
    cells.keys().filter(|(of, _)| of == record).count()
}

async fn tagged(desk: &Desk, item: &str, tags: usize) -> String {
    let tags: Vec<Value> = (0..tags)
        .map(|n| tag(&id(), item, &format!("t{n}"), true, None))
        .collect();
    for hundred in tags.chunks(100) {
        let outcomes = desk.send(hundred).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    tags[0]["id"].as_str().unwrap().to_owned()
}

fn older_tags(server: &Server<'_>, desk: &Desk, item: &str, made: &str, tags: usize) {
    server.sql(&format!(
        "insert into cells (number, changed_ms, library_id, record_id, command_id, account_id, \
                            kind, field, value) \
         select 1, 1, '{library}', '{item}', '{made}', '{owner}', 0, 'tag:old ' || g, 'true' \
         from generate_series(1, {tags}) g",
        library = desk.library,
        owner = server.owner(),
    ));
}

async fn purged(desk: &Desk, item: &str, number: i64) {
    let seen = desk.cells().await;
    let gone = id();
    assert_eq!(
        desk.one(purge(&gone, item, &digest(&seen, item))).await,
        wrote(&gone, number)
    );
    let after = desk.cells().await;
    assert_eq!(cells_of(&after, item), 1);
    assert_eq!(
        after[&(item.to_owned(), "purged".to_owned())].value,
        json!(true)
    );
}

#[tokio::test]
async fn an_item_with_every_field_takes_cells_up_to_the_number_that_a_purge_reads_and_is_purged() {
    const TEXTS: [&str; 26] = [
        "DOI",
        "ISBN",
        "ISSN",
        "PMID",
        "abstract",
        "accessed",
        "archive",
        "callNumber",
        "citationKey",
        "date",
        "edition",
        "extra",
        "institution",
        "issue",
        "language",
        "number",
        "pages",
        "place",
        "publication",
        "publisher",
        "rights",
        "series",
        "shortTitle",
        "title",
        "url",
        "volume",
    ];
    let (_server, desk) = alone().await;
    let mut values = json!({"type": "book", "creators": [{"role": "author", "name": "a"}]});
    for field in TEXTS {
        values[field] = json!("x");
    }
    let (item, _) = with_item(&desk, values).await;
    let (other, _) = with_item(&desk, json!({})).await;
    let (third, _) = with_item(&desk, json!({})).await;
    assert!(item < other && item < third);
    let (shelf, second, bin, out) = (id(), id(), id(), id());
    desk.send(&[
        create(&id(), "collection", &shelf, None, json!({"name": "s"})),
        create(&id(), "collection", &second, None, json!({"name": "t"})),
        trash(&bin, &item, true, None),
        trash(&out, &item, false, Some(&bin)),
    ])
    .await;
    let listed = 2 + 2 + TEXTS.len();
    assert_eq!(cells_of(&desk.cells().await, &item), listed);

    let first = tagged(&desk, &item, MAX_CELLS_READ - listed - 2).await;
    let (put, link, over, title) = (id(), id(), id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            collected(&put, &item, &shelf),
            linked(&link, &other, &item),
            tag(&over, &item, "over", true, None),
            set(&title, &other, "title", "y", None),
        ])
        .await,
        [
            wrote(&put, head + 1),
            wrote(&link, head + 2),
            invalid(&over, "cells"),
            wrote(&title, head + 3),
        ]
    );
    assert_eq!(cells_of(&desk.cells().await, &item), MAX_CELLS_READ);

    let (again, never, shelved, tied) = (id(), id(), id(), id());
    assert_eq!(
        desk.send(&[
            tag(&again, &item, "again", true, None),
            tag(&never, &item, "never there", false, None),
            collected(&shelved, &item, &second),
            linked(&tied, &item, &third),
        ])
        .await,
        [
            invalid(&again, "cells"),
            invalid(&never, "cells"),
            invalid(&shelved, "cells"),
            invalid(&tied, "cells"),
        ]
    );

    let (removed, back, trashed) = (id(), id(), id());
    assert_eq!(
        desk.send(&[
            tag(&removed, &item, "t0", false, Some(&first)),
            tag(&back, &item, "t0", true, Some(&removed)),
            trash(&trashed, &item, true, Some(&out)),
        ])
        .await,
        [
            wrote(&removed, head + 4),
            wrote(&back, head + 5),
            wrote(&trashed, head + 6),
        ]
    );
    assert_eq!(cells_of(&desk.cells().await, &item), MAX_CELLS_READ);
    purged(&desk, &item, head + 7).await;
    let fresh = id();
    assert_eq!(
        desk.send(&[
            tag(&over, &item, "over", true, None),
            tag(&fresh, &item, "over", true, None),
        ])
        .await,
        [invalid(&over, "cells"), refused(&fresh, "gone")]
    );
}

fn coloured(id: &str, tag: &str) -> Value {
    json!({"id": id, "type": "tag.color", "tag": tag, "color": "#ff8800", "base": null})
}

#[tokio::test]
async fn a_library_takes_colours_past_the_number_that_bounds_a_record() {
    let (_server, desk) = alone().await;
    let colours: Vec<Value> = (0..MAX_CELLS_READ - 1)
        .map(|n| coloured(&id(), &format!("c{n}")))
        .collect();
    for hundred in colours.chunks(100) {
        let outcomes = desk.send(hundred).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let head = desk.head().await;
    for n in 1..=3 {
        let (colour, bin) = (id(), id());
        assert_eq!(
            desk.send(&[
                coloured(&colour, &format!("more {n}")),
                trash(&bin, &desk.library, true, None),
            ])
            .await,
            [wrote(&colour, head + n), refused(&bin, "gone")],
            "{n}"
        );
    }
    assert_eq!(
        cells_of(&desk.cells().await, &desk.library),
        MAX_CELLS_READ + 2
    );
}

#[tokio::test]
async fn an_item_keeps_one_cell_for_the_trash_until_it_was_there_and_is_purged_from_the_trash() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    tagged(&desk, &item, MAX_CELLS_READ - 3).await;
    let (last, over, title, trashed, late) = (id(), id(), id(), id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            tag(&last, &item, "last", true, None),
            tag(&over, &item, "over", true, None),
            set(&title, &item, "title", "first", None),
            trash(&trashed, &item, true, None),
            tag(&late, &item, "late", true, None),
        ])
        .await,
        [
            wrote(&last, head + 1),
            invalid(&over, "cells"),
            invalid(&title, "cells"),
            wrote(&trashed, head + 2),
            invalid(&late, "cells"),
        ]
    );
    assert_eq!(cells_of(&desk.cells().await, &item), MAX_CELLS_READ);
    purged(&desk, &item, head + 3).await;
}

#[tokio::test]
async fn an_item_of_an_older_database_that_a_purge_can_read_is_purged() {
    let (server, desk) = alone().await;
    let (fits, made) = with_item(&desk, json!({})).await;
    older_tags(&server, &desk, &fits, &made, MAX_CELLS_READ - 2);
    let (at_the_number, born) = with_item(&desk, json!({"title": "x"})).await;
    older_tags(&server, &desk, &at_the_number, &born, MAX_CELLS_READ - 2);
    let seen = desk.cells().await;
    assert_eq!(cells_of(&seen, &fits), MAX_CELLS_READ - 1);
    assert_eq!(cells_of(&seen, &at_the_number), MAX_CELLS_READ);

    let (trashed, refused, removed) = (id(), id(), id());
    assert_eq!(
        desk.send(&[
            trash(&trashed, &fits, true, None),
            trash(&refused, &at_the_number, true, None),
            tag(&removed, &at_the_number, "old 1", false, Some(&born)),
        ])
        .await,
        [
            wrote(&trashed, 3),
            invalid(&refused, "cells"),
            wrote(&removed, 4),
        ]
    );
    purged(&desk, &fits, 5).await;
    purged(&desk, &at_the_number, 6).await;
}

#[tokio::test]
async fn an_item_that_an_older_database_left_past_the_number_keeps_its_cells_and_its_guard() {
    let (server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({})).await;
    older_tags(&server, &desk, &item, &made, MAX_CELLS_READ);
    let seen = desk.cells().await;
    assert_eq!(cells_of(&seen, &item), 1 + MAX_CELLS_READ);

    let whole = desk
        .post(&[purge(&id(), &item, &digest(&seen, &item))])
        .await;
    assert_eq!(whole.status, StatusCode::PAYLOAD_TOO_LARGE, "{whole:?}");

    let (removed, added, trashed) = (id(), id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            tag(&removed, &item, "old 1", false, Some(&made)),
            tag(&added, &item, "new", true, None),
            trash(&trashed, &item, true, None),
        ])
        .await,
        [
            wrote(&removed, head + 1),
            invalid(&added, "cells"),
            invalid(&trashed, "cells"),
        ]
    );
    let seen = desk.cells().await;
    assert_eq!(cells_of(&seen, &item), 1 + MAX_CELLS_READ);
    let still = desk
        .post(&[purge(&id(), &item, &digest(&seen, &item))])
        .await;
    assert_eq!(still.status, StatusCode::PAYLOAD_TOO_LARGE, "{still:?}");
}

#[tokio::test]
pub async fn commands_on_one_library_take_their_numbers_in_turn() {
    let Shared {
        server, alice, bob, ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({})).await;
    let holder = Holder::begin(&server, "lock table outcomes in access exclusive mode");
    let (first, second) = (id(), id());
    let send = |desk: &Desk, command: Value| {
        let desk = desk.clone();
        tokio::spawn(async move { desk.post(&[command]).await })
    };
    let hers = send(&alice, set(&first, &item, "title", "hers", None));
    blocked_by(&server, holder.pid, &[&hers]).await;
    let his = send(&bob, set(&second, &item, "date", "2020", None));
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    blocked_by(&server, holder.pid, &[&hers, &his]).await;
    assert_eq!(alice.pull(0).await.len(), 1);
    assert_eq!(alice.head().await, 1);
    holder.rollback();
    let (hers, his) = (hers.await.unwrap().json(), his.await.unwrap().json());
    assert_eq!(hers["outcomes"], json!([wrote(&first, 2)]));
    assert_eq!(his["outcomes"], json!([wrote(&second, 3)]));
    let numbers: Vec<i64> = alice
        .pull(0)
        .await
        .iter()
        .map(|entry| number(&entry["number"]))
        .collect();
    assert_eq!(numbers, [1, 2, 3]);
    assert_eq!(alice.cell(&item, "purged").await.unwrap().version, made);
}

#[tokio::test]
pub async fn a_command_waits_for_the_row_of_its_library_and_decides_on_what_it_reads_then() {
    let (server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let library = &desk.library;
    let mut holder = Holder::begin(
        &server,
        &format!("select id from library where id = '{library}' for share"),
    );
    let edit = id();
    let late = {
        let (desk, command) = (desk.clone(), set(&edit, &item, "title", "late", None));
        tokio::spawn(async move { desk.post(&[command]).await })
    };
    blocked_by(&server, holder.pid, &[&late]).await;
    holder.run(&format!(
        "update cells set value = 'true', number = 2, command_id = '{}' \
         where library_id = '{library}' and record_id = '{item}' and field = 'purged'; \
         update library set head = 2 where id = '{library}'; commit",
        id()
    ));
    let late = late.await.unwrap().json();
    assert_eq!(late["outcomes"], json!([refused(&edit, "gone")]));
    assert_eq!(desk.head().await, 2);
}

#[tokio::test]
pub async fn a_database_that_goes_away_is_busy_and_the_command_is_decided_later() {
    let (server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let command = set(&id(), &item, "title", "x", None);
    for locked in ["api_keys", "library", "outcomes", "cells"] {
        let holder = Holder::begin(
            &server,
            &format!("lock table {locked} in access exclusive mode"),
        );
        let request = {
            let (desk, command) = (desk.clone(), command.clone());
            tokio::spawn(async move {
                if locked != "cells" {
                    desk.post(&[command]).await
                } else {
                    desk.get(&format!("changes?epoch={}&after=0", desk.epoch))
                        .await
                }
            })
        };
        let backend = blocked_by(&server, holder.pid, &[&request]).await;
        server.sql(&format!("select pg_terminate_backend({backend})"));
        let answer = request.await.unwrap();
        assert_eq!(
            answer.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{locked}: {answer:?}"
        );
        assert!(answer.single("Retry-After").is_ok(), "{locked}");
        holder.rollback();
    }
    assert_eq!(desk.head().await, 1);
    assert_eq!(desk.one(command).await["result"], json!("applied"));
}

#[tokio::test]
pub async fn a_session_of_a_page_sends_commands_and_reads_the_date_from_another_origin() {
    let (server, key) = alone().await;
    let session = password_session(&server, OWNER_USERNAME).await.access;
    let page = Desk::open(&server, &session, &key.library).await;
    let (item, made, edit) = (id(), id(), id());
    assert_eq!(
        page.one(create(
            &made,
            "item",
            &item,
            None,
            json!({"title": "From a page"})
        ))
        .await,
        wrote(&made, 1)
    );
    assert_eq!(page.pull(0).await, key.pull(0).await);
    assert_eq!(page.pull(0).await.len(), 1);

    let answer = server
        .api()
        .post(&page.path("commands"))
        .bearer(&session)
        .header("Origin", ELSEWHERE)
        .json(&json!({
            "epoch": page.epoch,
            "commands": [set(&edit, &item, "title", "Again", Some(&made))],
        }))
        .send()
        .await;
    assert_eq!(answer.status, StatusCode::OK, "{answer:?}");
    assert_eq!(answer.json()["outcomes"], json!([wrote(&edit, 2)]));
    assert!(answer.single("Date").is_ok(), "{answer:?}");
    assert!(
        listed(&answer, "Access-Control-Expose-Headers").contains(&"date".to_owned()),
        "{answer:?}"
    );
}

#[tokio::test]
pub async fn the_routes_of_a_library_answer_a_preflight_that_carries_no_credential() {
    let (server, desk) = alone().await;
    let api = server.api();
    for (method, rest) in [
        ("POST", "commands".to_owned()),
        ("GET", "changes".to_owned()),
        ("GET", format!("notes/{}/text", id())),
    ] {
        let answer = api
            .request(Method::OPTIONS, &desk.path(&rest))
            .header("Origin", ELSEWHERE)
            .header("Access-Control-Request-Method", method)
            .header(
                "Access-Control-Request-Headers",
                "authorization,content-type",
            )
            .send()
            .await;
        assert!(answer.status.is_success(), "{rest}: {answer:?}");
        any_origin(&answer);
        assert!(
            listed(&answer, "Access-Control-Allow-Methods").contains(&method.to_ascii_lowercase()),
            "{rest}: {answer:?}"
        );
        let headers = listed(&answer, "Access-Control-Allow-Headers");
        for header in ["authorization", "content-type"] {
            assert!(headers.contains(&header.to_owned()), "{rest}: {answer:?}");
        }
    }

    let changes = format!("changes?epoch={}&after=0", desk.epoch);
    let unsigned = api
        .get(&desk.path(&changes))
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(unsigned.status, StatusCode::UNAUTHORIZED, "{unsigned:?}");
    any_origin(&unsigned);

    let page = password_session(&server, OWNER_USERNAME).await;
    log_out(&api, &page).await;
    let ended = api
        .get(&desk.path(&changes))
        .bearer(&page.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(ended.status, StatusCode::UNAUTHORIZED, "{ended:?}");
    any_origin(&ended);
    assert!(ended.single("WWW-Authenticate").is_ok(), "{ended:?}");
    assert!(
        listed(&ended, "Access-Control-Expose-Headers").contains(&"www-authenticate".to_owned()),
        "{ended:?}"
    );

    let elsewhere = api
        .get(&format!(
            "/v1/libraries/{BOB_LIBRARY}/changes?epoch={}&after=0",
            desk.epoch
        ))
        .bearer(&password_session(&server, OWNER_USERNAME).await.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(elsewhere.status, StatusCode::NOT_FOUND, "{elsewhere:?}");
    any_origin(&elsewhere);
}
