use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::Response;
use crate::support::locks::{blocked_by, Holder};
use crate::support::seed::{BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::OWNER_USERNAME;
use crate::support::sessions::{log_out, password_session};
use crate::support::sync::{
    alone, applied, create, digest, id, invalid, moved, number, purge, refused, set, shared, tag,
    text, trash, with_item, wrote, Desk, Shared,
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
