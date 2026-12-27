use std::collections::{BTreeMap, BTreeSet};

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::limits::{MAX_CELLS_READ, MAX_NAME, PAGE_ENTRIES};
use crate::support::play::{restore, save};
use crate::support::seed::personal_library;
use crate::support::server::Server;
use crate::support::sync::{
    alone, applied, clock, create, digest, id, id_at, invalid, number, pin, purge, refused, shared,
    tag, trash, wrote, Desk, Shared, DAY,
};

fn retag(
    id: &str,
    item: &str,
    tag: &str,
    to: &str,
    base: Option<&str>,
    to_base: Option<&str>,
) -> Value {
    json!({"id": id, "type": "item.retag", "item": item, "tag": tag, "to": to, "base": base, "to_base": to_base})
}

fn recolor(
    id: &str,
    tag: &str,
    to: &str,
    color: &str,
    base: Option<&str>,
    to_base: Option<&str>,
) -> Value {
    json!({"id": id, "type": "tag.recolor", "tag": tag, "to": to, "color": color, "base": base, "to_base": to_base})
}

fn color(id: &str, tag: &str, color: Option<&str>, base: Option<&str>) -> Value {
    json!({"id": id, "type": "tag.color", "tag": tag, "color": color, "base": base})
}

struct Item {
    id: String,
    made: String,
    after: i64,
    versions: Vec<String>,
}

async fn tagged(desk: &Desk, tags: &[&str]) -> Item {
    let after = desk.head().await;
    let (item, made) = (id(), id());
    let versions: Vec<String> = tags.iter().map(|_| id()).collect();
    let mut commands = vec![create(&made, "item", &item, None, json!({}))];
    for (name, version) in tags.iter().zip(&versions) {
        commands.push(tag(version, &item, name, true, None));
    }
    for outcome in desk.send(&commands).await {
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }
    Item {
        id: item,
        made,
        after,
        versions,
    }
}

fn on_in(entries: &[Value], item: &str) -> BTreeSet<String> {
    let mut on = BTreeSet::new();
    for entry in entries
        .iter()
        .filter(|entry| entry["record"] == json!(item))
    {
        for (cell, value) in entry["cells"].as_object().expect("cells") {
            match cell.strip_prefix("tag:") {
                Some(name) if value == &json!(true) => on.insert(name.to_owned()),
                Some(name) => on.remove(name),
                None => false,
            };
        }
    }
    on
}

fn cells_in(entries: &[Value], item: &str) -> BTreeMap<String, (Value, String, i64)> {
    let mut cells = BTreeMap::new();
    for entry in entries
        .iter()
        .filter(|entry| entry["record"] == json!(item))
    {
        let version = entry["command"].as_str().expect("a command").to_owned();
        for (cell, value) in entry["cells"].as_object().expect("cells") {
            let held = (value.clone(), version.clone(), number(&entry["number"]));
            cells.insert(cell.clone(), held);
        }
    }
    cells
}

async fn names(desk: &Desk, item: &Item) -> BTreeSet<String> {
    on_in(&desk.pull(item.after).await, &item.id)
}

fn set(names: &[&str]) -> BTreeSet<String> {
    names.iter().map(|name| (*name).to_owned()).collect()
}

fn short(outcome: &Value) -> String {
    let result = outcome["result"].as_str().expect("a result");
    match (&outcome["version"], &outcome["rule"]) {
        (Value::String(version), _) if outcome["id"] != json!(version) => {
            format!("{result} without a write")
        }
        (_, Value::String(rule)) => format!("{result} {rule}"),
        _ => result.to_owned(),
    }
}

fn older_tags(server: &Server<'_>, desk: &Desk, item: &Item, tags: usize) {
    server.sql(&format!(
        "insert into cells (number, changed_ms, library_id, record_id, command_id, account_id, \
                            kind, field, value) \
         select {number}, 1, '{library}', '{record}', '{made}', '{owner}', 0, 'tag:old ' || g, 'true' \
         from generate_series(1, {tags}) g",
        number = item.after + 1,
        library = desk.library,
        record = item.id,
        made = item.made,
        owner = server.owner(),
    ));
}

fn cells_of(cells: &crate::support::sync::Cells, record: &str) -> usize {
    cells.keys().filter(|(of, _)| of == record).count()
}

#[tokio::test]
pub async fn a_rename_is_one_number_one_version_and_one_entry_of_the_feed() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let head = alice.head().await;
    let renamed = id();
    let command = retag(
        &renamed,
        &item.id,
        "ice",
        "snow",
        Some(&item.versions[0]),
        None,
    );
    assert_eq!(alice.one(command).await, wrote(&renamed, head + 1));

    let page = bob.page(head).await;
    assert_eq!(page["head"], json!(head + 1));
    let entries = page["changes"].as_array().unwrap();
    assert_eq!(entries.len(), 1, "{page}");
    assert_eq!(entries[0]["number"], json!(head + 1));
    assert_eq!(entries[0]["command"], json!(renamed));
    assert_eq!(entries[0]["record"], json!(item.id));
    assert_eq!(entries[0]["kind"], json!("item"));
    assert_eq!(
        entries[0]["cells"],
        json!({"tag:ice": false, "tag:snow": true})
    );
    for cell in ["tag:ice", "tag:snow"] {
        let held = bob.cell(&item.id, cell).await.unwrap();
        assert_eq!((held.version, held.number), (renamed.clone(), head + 1));
    }
    assert_eq!(bob.page(head + 1).await["changes"], json!([]));
}

#[tokio::test]
async fn a_thousand_renames_fill_a_page_with_whole_entries() {
    let (_server, desk) = alone().await;
    let items: Vec<String> = (0..=PAGE_ENTRIES).map(|_| id()).collect();
    for hundred in items.chunks(100) {
        let created: Vec<Value> = hundred
            .iter()
            .map(|item| create(&id(), "item", item, None, json!({})))
            .collect();
        desk.send(&created).await;
    }
    let head = desk.head().await;
    for hundred in items.chunks(100) {
        let renamed: Vec<Value> = hundred
            .iter()
            .map(|item| retag(&id(), item, "ice", "snow", None, None))
            .collect();
        for outcome in desk.send(&renamed).await {
            assert_eq!(outcome["result"], json!("applied"), "{outcome}");
        }
    }
    let first = desk.page(head).await;
    let entries = first["changes"].as_array().unwrap();
    assert_eq!(entries.len(), PAGE_ENTRIES);
    assert_eq!(first["through"], json!(head + PAGE_ENTRIES as i64));
    for (at, entry) in entries.iter().enumerate() {
        assert_eq!(entry["number"], json!(head + 1 + at as i64));
        assert_eq!(
            entry["cells"],
            json!({"tag:ice": false, "tag:snow": true}),
            "{entry}"
        );
    }
    let rest = desk.page(number(&first["through"])).await;
    assert_eq!(rest["changes"].as_array().unwrap().len(), 1);
    assert_eq!(
        rest["changes"][0]["cells"],
        json!({"tag:ice": false, "tag:snow": true})
    );
}

#[tokio::test]
pub async fn a_rename_is_a_conflict_and_writes_neither_cell_when_one_cell_fits_no_base() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;

    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (on, off) = (id(), id());
    bob.send(&[
        tag(&on, &item.id, "snow", true, None),
        tag(&off, &item.id, "snow", false, Some(&on)),
    ])
    .await;
    let head = alice.head().await;
    for to_base in [None, Some(on.as_str())] {
        let renamed = id();
        let command = retag(&renamed, &item.id, "ice", "snow", Some(ice), to_base);
        assert_eq!(alice.one(command).await, refused(&renamed, "conflict"));
    }
    assert_eq!(alice.head().await, head);
    let held = alice.cell(&item.id, "tag:ice").await.unwrap();
    assert_eq!((held.value, held.version), (json!(true), ice.to_owned()));
    assert_eq!(alice.cell(&item.id, "tag:snow").await.unwrap().version, off);

    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (off, on) = (id(), id());
    bob.send(&[
        tag(&off, &item.id, "ice", false, Some(ice)),
        tag(&on, &item.id, "ice", true, Some(&off)),
    ])
    .await;
    let head = alice.head().await;
    for (base, to_base) in [(ice, None), (on.as_str(), Some(ice))] {
        let renamed = id();
        let command = retag(&renamed, &item.id, "ice", "snow", Some(base), to_base);
        assert_eq!(alice.one(command).await, refused(&renamed, "conflict"));
    }
    assert_eq!(alice.head().await, head);
    assert_eq!(alice.cell(&item.id, "tag:ice").await.unwrap().version, on);
    assert_eq!(alice.cell(&item.id, "tag:snow").await, None);
    assert_eq!(names(&alice, &item).await, set(&["ice"]));
}

#[tokio::test]
pub async fn a_rename_on_stale_bases_writes_both_cells_when_they_hold_its_values() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let head = alice.head().await;
    let (hers, his) = (id(), id());
    let command = |id: &str| retag(id, &item.id, "ice", "snow", Some(&item.versions[0]), None);
    assert_eq!(alice.one(command(&hers)).await, wrote(&hers, head + 1));
    assert_eq!(bob.one(command(&his)).await, wrote(&his, head + 2));
    for cell in ["tag:ice", "tag:snow"] {
        let held = bob.cell(&item.id, cell).await.unwrap();
        assert_eq!((held.version, held.number), (his.clone(), head + 2));
    }
    assert_eq!(names(&bob, &item).await, set(&["snow"]));
}

#[tokio::test]
pub async fn a_rename_does_not_need_the_old_name_on_the_item() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (hers, his) = (id(), id());
    let head = alice.head().await;
    assert_eq!(
        alice
            .one(retag(&hers, &item.id, "ice", "snow", Some(ice), None))
            .await,
        wrote(&hers, head + 1)
    );
    assert_eq!(
        bob.one(retag(&his, &item.id, "ice", "frost", Some(ice), None))
            .await,
        wrote(&his, head + 2)
    );
    assert_eq!(names(&alice, &item).await, set(&["frost", "snow"]));

    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (off, renamed, blind) = (id(), id(), id());
    let head = alice.head().await;
    assert_eq!(
        bob.one(tag(&off, &item.id, "ice", false, Some(ice))).await,
        wrote(&off, head + 1)
    );
    assert_eq!(
        alice
            .send(&[
                retag(&renamed, &item.id, "ice", "snow", Some(ice), None),
                retag(&blind, &item.id, "hail", "rain", None, None),
            ])
            .await,
        [wrote(&renamed, head + 2), wrote(&blind, head + 3)]
    );
    assert_eq!(names(&alice, &item).await, set(&["rain", "snow"]));
    let hail = alice.cell(&item.id, "tag:hail").await.unwrap();
    assert_eq!((hail.value, hail.version), (json!(false), blind));
}

#[tokio::test]
pub async fn a_repeated_rename_gets_its_first_answer_and_its_id_takes_no_other_names() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = Some(item.versions[0].as_str());
    let head = alice.head().await;
    let (renamed, back) = (id(), id());
    let first = retag(&renamed, &item.id, "ice", "snow", ice, None);
    assert_eq!(alice.one(first.clone()).await, wrote(&renamed, head + 1));
    let second = retag(
        &back,
        &item.id,
        "snow",
        "ice",
        Some(&renamed),
        Some(&renamed),
    );
    assert_eq!(bob.one(second).await, wrote(&back, head + 2));
    let rebased = retag(&renamed, &item.id, "ice", "snow", Some(&back), Some(&back));
    assert_eq!(
        alice.send(&[first.clone(), rebased]).await,
        [wrote(&renamed, head + 1), wrote(&renamed, head + 1)]
    );
    assert_eq!(alice.head().await, head + 2);
    for cell in ["tag:ice", "tag:snow"] {
        assert_eq!(alice.cell(&item.id, cell).await.unwrap().version, back);
    }

    for other in [
        retag(&renamed, &item.id, "ice", "sleet", ice, None),
        retag(&renamed, &item.id, "hail", "snow", ice, None),
        tag(&renamed, &item.id, "ice", false, ice),
        recolor(&renamed, "ice", "snow", "#ff8800", None, None),
    ] {
        assert_eq!(alice.one(other).await, invalid(&renamed, "reused"));
    }
    assert_eq!(bob.one(first).await, invalid(&renamed, "reused"));
    assert_eq!(alice.head().await, head + 2);
    assert_eq!(names(&alice, &item).await, set(&["ice"]));
}

#[tokio::test]
pub async fn a_rename_keeps_the_rules_of_item_tag_for_its_names_its_item_and_its_keys() {
    let Shared {
        server,
        keys,
        alice,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = Some(item.versions[0].as_str());
    let head = alice.head().await;

    let (same, empty, long, control, unknown, based, to_based) =
        (id(), id(), id(), id(), id(), id(), id());
    let over = "a".repeat(MAX_NAME + 1);
    let mut no_base = retag(&based, &item.id, "ice", "snow", None, None);
    no_base["base"] = json!("yesterday");
    let mut no_to_base = retag(&to_based, &item.id, "ice", "snow", ice, None);
    no_to_base["to_base"] = json!("yesterday");
    assert_eq!(
        alice
            .send(&[
                retag(&same, &item.id, "ice", "ice", ice, ice),
                retag(&empty, &item.id, "ice", "", ice, None),
                retag(&long, &item.id, "ice", &over, ice, None),
                retag(&control, &item.id, "a\u{7}", "snow", None, None),
                retag(&unknown, &id(), "ice", "snow", None, None),
                no_base,
                no_to_base,
            ])
            .await,
        [
            invalid(&same, "field"),
            invalid(&empty, "field"),
            invalid(&long, "limit"),
            invalid(&control, "field"),
            refused(&unknown, "gone"),
            invalid(&based, "base"),
            invalid(&to_based, "base"),
        ]
    );
    let (note, on_a_note, elsewhere) = (id(), id(), id());
    alice
        .one(create(&id(), "note", &note, None, json!({})))
        .await;
    assert_eq!(
        alice
            .one(retag(&on_a_note, &note, "ice", "snow", None, None))
            .await,
        invalid(&on_a_note, "kind")
    );
    let own = personal_library(&server, server.owner());
    let own = Desk::open(&server, &keys.owner.token, &own).await;
    assert_eq!(
        own.one(retag(&elsewhere, &item.id, "ice", "snow", ice, None))
            .await,
        refused(&elsewhere, "gone")
    );

    for without in ["to", "to_base", "base", "tag", "item"] {
        let mut command = retag(&id(), &item.id, "ice", "snow", ice, None);
        command.as_object_mut().unwrap().remove(without);
        let response = alice.post(&[command]).await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "without {without}"
        );
    }
    for (key, value) in [("present", json!(true)), ("to", json!(null))] {
        let mut command = retag(&id(), &item.id, "ice", "snow", ice, None);
        command[key] = value;
        assert_eq!(
            alice.post(&[command]).await.status,
            StatusCode::BAD_REQUEST,
            "{key}"
        );
    }
    assert_eq!(alice.head().await, head + 1);
    assert_eq!(names(&alice, &item).await, set(&["ice"]));
    assert_eq!(names(&own, &item).await, set(&[]));
}

#[tokio::test]
pub async fn two_names_are_one_name_when_their_decoded_texts_have_the_same_bytes() {
    let (_server, desk) = alone().await;
    let item = tagged(&desk, &["ice", "\u{e9}"]).await;
    let (ice, acute) = (item.versions[0].as_str(), item.versions[1].as_str());
    let head = desk.head().await;
    let raw = |id: &str, tag: &str, to: &str, base: &str| {
        format!(
            r#"{{"epoch":"{}","commands":[{{"id":"{id}","type":"item.retag","item":"{}","tag":"{tag}","to":"{to}","base":"{base}","to_base":null}}]}}"#,
            desk.epoch, item.id
        )
    };
    let escape = |code: &str| format!("{}u{code}", '\\');
    let (escaped, twice, cased, combined) = (id(), id(), id(), id());
    for (command, tag, to, base) in [
        (&escaped, format!("{}ce", escape("0069")), "ice", ice),
        (&twice, escape("00e9"), "\u{e9}", acute),
    ] {
        let answered = desk.post_raw(raw(command, &tag, to, base)).await;
        assert_eq!(
            answered.expect("an answer").json()["outcomes"],
            json!([invalid(command, "field")]),
            "{tag} to {to}"
        );
    }
    assert_eq!(desk.head().await, head);

    assert_eq!(
        desk.one(retag(&cased, &item.id, "ice", "Ice", Some(ice), None))
            .await,
        wrote(&cased, head + 1)
    );
    let apart = format!("e{}", escape("0301"));
    let answered = desk.post_raw(raw(&combined, &escape("00e9"), &apart, acute));
    assert_eq!(
        answered.await.expect("an answer").json()["outcomes"],
        json!([wrote(&combined, head + 2)])
    );
    assert_eq!(names(&desk, &item).await, set(&["Ice", "e\u{301}"]));
    for (cell, value, version) in [
        ("tag:ice", false, &cased),
        ("tag:Ice", true, &cased),
        ("tag:\u{e9}", false, &combined),
        ("tag:e\u{301}", true, &combined),
    ] {
        let held = desk.cell(&item.id, cell).await.expect(cell);
        assert_eq!(
            (held.value, &held.version),
            (json!(value), version),
            "{cell}"
        );
    }
}

#[tokio::test]
pub async fn a_key_of_another_command_that_holds_null_refuses_the_whole_request() {
    let (_server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = Some(item.versions[0].as_str());
    let red = id();
    desk.one(color(&red, "ice", Some("#ff0000"), None)).await;
    let head = desk.head().await;
    let mut renamed = retag(&id(), &item.id, "ice", "snow", ice, None);
    renamed["present"] = json!(null);
    let mut moved = recolor(&id(), "ice", "snow", "#ff0000", Some(&red), None);
    moved["item"] = json!(null);
    let mut tagged_to = tag(&id(), &item.id, "ice", false, ice);
    tagged_to["to"] = json!(null);
    for refused in [renamed, moved, tagged_to] {
        let valid = tag(&id(), &item.id, "hail", true, None);
        let response = desk.post(&[valid, refused.clone()]).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST, "{refused}");
        assert_eq!(response.json(), json!({"code": "malformed"}), "{refused}");
    }
    assert_eq!(desk.head().await, head);
    assert_eq!(names(&desk, &item).await, set(&["ice"]));
    let cells = desk.cells().await;
    let colour = |name: &str| cells.get(&(desk.library.clone(), format!("color:{name}")));
    assert_eq!(colour("ice").map(|held| &held.version), Some(&red));
    assert_eq!(colour("snow"), None);
    assert!(!cells.contains_key(&(item.id.clone(), "tag:hail".to_owned())));
}

#[tokio::test]
pub async fn a_rename_that_breaks_a_rule_of_its_form_is_early_behind_an_early_command() {
    let (server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let now = clock();
    let (early, same, colourless, alone) = (id_at(now + 2 * DAY), id(), id(), id());
    let ahead = [
        retag(&early, &item.id, "ice", "snow", Some(ice), None),
        retag(&same, &item.id, "ice", "ice", Some(ice), Some(&early)),
        recolor(&colourless, "ice", "snow", "red", Some(&early), None),
    ];
    let unbound = retag(&alone, &item.id, "ice", "ice", Some(ice), None);
    let head = desk.head().await;
    for _ in 0..2 {
        let mut request = ahead.to_vec();
        request.push(unbound.clone());
        assert_eq!(
            desk.send(&request).await,
            [
                refused(&early, "early"),
                refused(&same, "early"),
                refused(&colourless, "early"),
                invalid(&alone, "field"),
            ]
        );
    }
    assert_eq!(
        desk.send(&ahead[1..]).await,
        [invalid(&same, "field"), invalid(&colourless, "value")]
    );
    assert_eq!(desk.head().await, head);

    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (early, same) = (id_at(now + 2 * DAY), id());
    let ahead = [
        retag(&early, &item.id, "ice", "snow", Some(ice), None),
        retag(&same, &item.id, "ice", "ice", Some(ice), Some(&early)),
    ];
    let head = desk.head().await;
    assert_eq!(
        desk.send(&ahead).await,
        [refused(&early, "early"), refused(&same, "early")]
    );
    pin(&server, &desk.library, now + DAY);
    assert_eq!(
        desk.send(&ahead).await,
        [wrote(&early, head + 1), invalid(&same, "field")]
    );
    assert_eq!(names(&desk, &item).await, set(&["snow"]));
}

#[tokio::test]
pub async fn a_rename_that_breaks_a_rule_of_its_form_expires_behind_an_early_command() {
    let (server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let now = clock();
    let (early, same) = (id_at(now + 2 * DAY), id_at(now));
    let ahead = [
        retag(&early, &item.id, "ice", "snow", Some(ice), None),
        retag(&same, &item.id, "ice", "ice", Some(ice), Some(&early)),
    ];
    let head = desk.head().await;
    assert_eq!(
        desk.send(&ahead).await,
        [refused(&early, "early"), refused(&same, "early")]
    );
    pin(&server, &desk.library, now + 90 * DAY);
    assert_eq!(
        desk.send(&ahead).await,
        [wrote(&early, head + 1), refused(&same, "expired")]
    );
    assert_eq!(names(&desk, &item).await, set(&["snow"]));
}

#[tokio::test]
pub async fn a_rename_of_a_trashed_item_is_applied_and_one_of_a_purged_item_is_gone() {
    let (_server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (bin, renamed, gone, late) = (id(), id(), id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.one(trash(&bin, &item.id, true, None)).await,
        wrote(&bin, head + 1)
    );
    let before = digest(&desk.cells().await, &item.id);
    assert_eq!(
        desk.one(retag(&renamed, &item.id, "ice", "snow", Some(ice), None))
            .await,
        wrote(&renamed, head + 2)
    );
    assert_eq!(names(&desk, &item).await, set(&["snow"]));
    let stale = id();
    assert_eq!(
        desk.one(purge(&stale, &item.id, &before)).await,
        refused(&stale, "conflict")
    );
    let seen = digest(&desk.cells().await, &item.id);
    assert_eq!(
        desk.one(purge(&gone, &item.id, &seen)).await,
        wrote(&gone, head + 3)
    );
    let back = retag(
        &late,
        &item.id,
        "snow",
        "ice",
        Some(&renamed),
        Some(&renamed),
    );
    assert_eq!(desk.one(back).await, refused(&late, "gone"));
    assert_eq!(cells_of(&desk.cells().await, &item.id), 1);
}

#[tokio::test]
pub async fn a_rename_that_is_dated_ahead_waits_and_one_that_is_too_old_expires() {
    let (server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let now = clock();
    let (early, back, old) = (id_at(now + 2 * DAY), id(), id_at(now - 90 * DAY));
    let ahead = [
        retag(&early, &item.id, "ice", "snow", Some(ice), None),
        retag(&back, &item.id, "snow", "ice", Some(&early), Some(&early)),
    ];
    let expired = retag(&old, &item.id, "ice", "frost", Some(ice), None);
    let head = desk.head().await;
    for _ in 0..2 {
        assert_eq!(
            desk.send(&[ahead[0].clone(), ahead[1].clone(), expired.clone()])
                .await,
            [
                refused(&early, "early"),
                refused(&back, "early"),
                refused(&old, "expired"),
            ]
        );
    }
    assert_eq!(desk.head().await, head);
    assert_eq!(names(&desk, &item).await, set(&["ice"]));

    pin(&server, &desk.library, now + DAY);
    assert_eq!(
        desk.send(&ahead).await,
        [wrote(&early, head + 1), wrote(&back, head + 2)]
    );
    assert_eq!(names(&desk, &item).await, set(&["ice"]));
    for cell in ["tag:ice", "tag:snow"] {
        assert_eq!(desk.cell(&item.id, cell).await.unwrap().version, back);
    }

    pin(&server, &desk.library, now + 93 * DAY);
    assert_eq!(
        desk.send(&ahead).await,
        [refused(&early, "expired"), refused(&back, "expired")]
    );
    assert_eq!(desk.head().await, head + 2);
}

#[tokio::test]
pub async fn a_rename_counts_twice_in_the_names_and_cells_of_a_request() {
    let (_server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let creators = |count: usize| -> Value {
        (0..count)
            .map(|_| json!({"role": "author", "name": "A"}))
            .collect()
    };
    let named = |left: usize| -> Vec<Value> {
        let mut commands: Vec<Value> = (0..4)
            .map(|_| json!({"id": id(), "type": "item.set", "item": item.id, "field": "creators", "value": creators(3_999), "base": null}))
            .collect();
        commands.push(json!({"id": id(), "type": "item.set", "item": item.id, "field": "creators", "value": creators(3_999 - left), "base": null}));
        commands
    };
    let rename = || retag(&id(), &item.id, "hail", "rain", None, None);
    let one = || tag(&id(), &item.id, "sleet", true, None);
    for (left, more, status) in [
        (2, vec![one(), one()], StatusCode::OK),
        (2, vec![rename()], StatusCode::OK),
        (
            2,
            vec![recolor(&id(), "hail", "rain", "#ff8800", None, None)],
            StatusCode::OK,
        ),
        (1, vec![one()], StatusCode::OK),
        (1, vec![rename()], StatusCode::PAYLOAD_TOO_LARGE),
        (
            1,
            vec![recolor(&id(), "fog", "mist", "#ff8800", None, None)],
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
        (2, vec![rename(), one()], StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let mut commands = named(left);
        let last = more.len();
        commands.extend(more);
        let response = desk.post(&commands).await;
        assert_eq!(response.status, status, "{left} left, {last} more");
    }
    assert_eq!(names(&desk, &item).await, set(&["ice", "rain", "sleet"]));
}

#[tokio::test]
pub async fn a_rename_takes_room_for_each_cell_that_it_adds_and_leaves_one_for_the_trash() {
    let (server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    older_tags(&server, &desk, &item, MAX_CELLS_READ - 5);
    assert_eq!(cells_of(&desk.cells().await, &item.id), MAX_CELLS_READ - 3);

    let (two, over, one, none, bin, late) = (id(), id(), id(), id(), id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            retag(&two, &item.id, "hail", "rain", None, None),
            retag(&over, &item.id, "fog", "mist", None, None),
            retag(&one, &item.id, "ice", "snow", Some(ice), None),
            retag(&none, &item.id, "rain", "hail", Some(&two), Some(&two)),
            trash(&bin, &item.id, true, None),
            retag(&late, &item.id, "ice", "snow", Some(ice), None),
        ])
        .await,
        [
            wrote(&two, head + 1),
            invalid(&over, "cells"),
            invalid(&one, "cells"),
            wrote(&none, head + 2),
            wrote(&bin, head + 3),
            invalid(&late, "cells"),
        ]
    );
    let seen = desk.cells().await;
    assert_eq!(cells_of(&seen, &item.id), MAX_CELLS_READ);
    for never in ["tag:fog", "tag:mist", "tag:snow"] {
        assert!(
            !seen.contains_key(&(item.id.clone(), never.to_owned())),
            "{never}"
        );
    }
    let gone = id();
    assert_eq!(
        desk.one(purge(&gone, &item.id, &digest(&seen, &item.id)))
            .await,
        wrote(&gone, head + 4)
    );

    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    older_tags(&server, &desk, &item, MAX_CELLS_READ - 4);
    let (over, one) = (id(), id());
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            retag(&over, &item.id, "hail", "rain", None, None),
            retag(&one, &item.id, "ice", "snow", Some(ice), None),
        ])
        .await,
        [invalid(&over, "cells"), wrote(&one, head + 1)]
    );
    assert_eq!(cells_of(&desk.cells().await, &item.id), MAX_CELLS_READ - 1);
}

#[tokio::test]
pub async fn a_colour_moves_to_another_name_whole_or_not_at_all() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let (red, moved) = (id(), id());
    alice.one(color(&red, "ice", Some("#ff0000"), None)).await;
    let head = alice.head().await;
    let command = recolor(&moved, "ice", "snow", "#ff0000", Some(&red), None);
    assert_eq!(alice.one(command.clone()).await, wrote(&moved, head + 1));
    let entries = bob.pull(head).await;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["kind"], json!("library"));
    assert_eq!(entries[0]["record"], json!(alice.library));
    assert_eq!(entries[0]["number"], json!(head + 1));
    assert_eq!(entries[0]["command"], json!(moved));
    assert_eq!(
        entries[0]["cells"],
        json!({"color:ice": null, "color:snow": "#ff0000"})
    );
    assert_eq!(alice.one(command).await, wrote(&moved, head + 1));

    let (blue, late) = (id(), id());
    bob.one(color(&blue, "hail", Some("#0000ff"), None)).await;
    let head = alice.head().await;
    let command = recolor(&late, "snow", "hail", "#ff0000", Some(&moved), None);
    assert_eq!(alice.one(command).await, refused(&late, "conflict"));
    assert_eq!(alice.head().await, head);
    let held = |cell: &'static str| {
        let desk = alice.clone();
        async move {
            desk.cell(&desk.library, cell)
                .await
                .map(|held| (held.value, held.version))
        }
    };
    assert_eq!(
        held("color:snow").await,
        Some((json!("#ff0000"), moved.clone()))
    );
    assert_eq!(
        held("color:hail").await,
        Some((json!("#0000ff"), blue.clone()))
    );

    let (stale, over) = (id(), id());
    let command = recolor(&stale, "snow", "hail", "#ff0000", Some(&moved), Some(&red));
    assert_eq!(alice.one(command).await, refused(&stale, "conflict"));
    let command = recolor(&over, "snow", "hail", "#ff0000", Some(&moved), Some(&blue));
    assert_eq!(alice.one(command).await, wrote(&over, head + 1));
    assert_eq!(held("color:snow").await, Some((json!(null), over.clone())));
    assert_eq!(
        held("color:hail").await,
        Some((json!("#ff0000"), over.clone()))
    );
    let entries = bob.pull(head).await;
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0]["cells"],
        json!({"color:snow": null, "color:hail": "#ff0000"})
    );

    let (same, joined, changed, bare) = (id(), id(), id(), id());
    bob.one(color(&same, "rain", Some("#ff0000"), None)).await;
    let head = alice.head().await;
    let command = recolor(&joined, "hail", "rain", "#ff0000", Some(&over), None);
    assert_eq!(alice.one(command).await, wrote(&joined, head + 1));
    assert_eq!(
        bob.one(color(&changed, "rain", Some("#0000ff"), Some(&same)))
            .await,
        refused(&changed, "conflict")
    );
    assert_eq!(
        held("color:hail").await,
        Some((json!(null), joined.clone()))
    );
    assert_eq!(held("color:rain").await, Some((json!("#ff0000"), joined)));
    assert_eq!(
        alice
            .one(recolor(&bare, "fog", "mist", "#00ff00", None, None))
            .await,
        wrote(&bare, head + 2)
    );

    let (twice, bad, capital) = (id(), id(), id());
    assert_eq!(
        alice
            .send(&[
                recolor(&twice, "fog", "fog", "#ff0000", None, None),
                recolor(&bad, "fog", "dew", "red", None, None),
                recolor(&capital, "fog", "dew", "#FF0000", None, None),
            ])
            .await,
        [
            invalid(&twice, "field"),
            invalid(&bad, "value"),
            invalid(&capital, "value"),
        ]
    );
    let mut none = recolor(&id(), "fog", "dew", "#ff0000", None, None);
    none["color"] = json!(null);
    assert_eq!(alice.post(&[none]).await.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
pub async fn review_5_the_first_rename_never_arrives_and_expires_before_the_rename_back() {
    let Shared {
        server: _server,
        alice,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let mut trace = vec![format!("start {:?}", names(&alice, &item).await)];

    let late = id_at(clock() - 91 * DAY);
    let (back, mine, again) = (id(), id(), id());
    let first = retag(&late, &item.id, "ice", "snow", Some(ice), None);
    let second = retag(&back, &item.id, "snow", "ice", Some(&late), Some(&late));

    let steps = [
        (
            "the rename of 91 days ago arrives",
            first.clone(),
            "expired",
        ),
        (
            "the rename back, on the first one",
            second.clone(),
            "conflict",
        ),
        (
            "use my version of the first one, on what the feed shows",
            retag(&mine, &item.id, "ice", "snow", Some(ice), None),
            "applied",
        ),
        ("the rename back is sent again", second, "conflict"),
        ("the first one is sent again", first, "expired"),
        (
            "use my version of the rename back",
            retag(&again, &item.id, "snow", "ice", Some(&mine), Some(&mine)),
            "applied",
        ),
    ];
    for (what, command, result) in steps {
        let outcome = alice.one(command).await;
        let on = names(&alice, &item).await;
        trace.push(format!("{what}: {} -> {on:?}", short(&outcome)));
        assert_eq!(outcome["result"], json!(result), "{what}");
        assert_eq!(on.len(), 1, "{what}: {trace:#?}");
    }
    assert_eq!(names(&alice, &item).await, set(&["ice"]));
    println!("review 5, never arrived:\n  {}", trace.join("\n  "));
}

#[tokio::test]
pub async fn review_5_the_answer_to_the_first_rename_is_lost_for_92_days() {
    let Shared { server, alice, .. } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let mut trace = vec![format!("start {:?}", names(&alice, &item).await)];
    let now = clock();
    let renamed = id_at(now);
    let first = retag(&renamed, &item.id, "ice", "snow", Some(ice), None);
    let outcome = alice.one(first.clone()).await;
    trace.push(format!("the rename, answer lost: {}", short(&outcome)));
    assert_eq!(outcome["result"], json!("applied"));

    let later = now + 92 * DAY;
    pin(&server, &alice.library, later);
    let (back, mine) = (id_at(later), id_at(later));
    let second = retag(
        &back,
        &item.id,
        "snow",
        "ice",
        Some(&renamed),
        Some(&renamed),
    );
    let steps = [
        ("the rename back, 92 days later", second.clone(), "applied"),
        ("the first rename is sent again", first, "expired"),
        (
            "use my version of the first one, on the bases of the first try",
            retag(&id_at(later), &item.id, "ice", "snow", Some(ice), None),
            "conflict",
        ),
        (
            "use my version of the first one, on what the feed shows",
            retag(&mine, &item.id, "ice", "snow", Some(&back), Some(&back)),
            "applied",
        ),
        ("the rename back is sent again", second, "applied"),
    ];
    for (what, command, result) in steps {
        let outcome = alice.one(command).await;
        let on = names(&alice, &item).await;
        trace.push(format!("{what}: {} -> {on:?}", short(&outcome)));
        assert_eq!(outcome["result"], json!(result), "{what}");
        assert_eq!(on.len(), 1, "{what}: {trace:#?}");
    }
    assert_eq!(names(&alice, &item).await, set(&["snow"]));
    println!("review 5, answer lost:\n  {}", trace.join("\n  "));
}

#[tokio::test]
pub async fn review_6_an_applied_rename_back_with_a_lost_answer_and_a_decision_on_stale_bases() {
    let Shared {
        server: _server,
        alice,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let mut trace = vec![format!("start {:?}", names(&alice, &item).await)];
    let (renamed, back) = (id(), id());
    let first = retag(&renamed, &item.id, "ice", "snow", Some(ice), None);
    let second = retag(
        &back,
        &item.id,
        "snow",
        "ice",
        Some(&renamed),
        Some(&renamed),
    );
    let guesses: [(&str, Option<&str>, Option<&str>); 4] = [
        ("the first versions", Some(ice), None),
        ("the versions of the rename", Some(&renamed), Some(&renamed)),
        ("no version at all", None, None),
        ("the versions of the rename back", Some(&back), Some(&back)),
    ];
    let mut steps = vec![
        ("the rename".to_owned(), first.clone()),
        ("the rename back, answer lost".to_owned(), second.clone()),
        ("the rename back, sent again".to_owned(), second.clone()),
    ];
    for (believed, base, to_base) in guesses {
        steps.push((
            format!("use my version of the rename, on {believed}"),
            retag(&id(), &item.id, "ice", "snow", base, to_base),
        ));
        steps.push(("the rename back, sent again".to_owned(), second.clone()));
        steps.push(("the rename, sent again".to_owned(), first.clone()));
    }
    let mut results = Vec::new();
    for (what, command) in steps {
        let outcome = alice.one(command).await;
        let on = names(&alice, &item).await;
        trace.push(format!("{what}: {} -> {on:?}", short(&outcome)));
        assert_eq!(on.len(), 1, "{what}: {trace:#?}");
        results.push(outcome["result"].as_str().unwrap().to_owned());
    }
    let decided: Vec<&str> = results
        .iter()
        .step_by(3)
        .skip(1)
        .map(String::as_str)
        .collect();
    assert_eq!(decided, ["conflict", "conflict", "conflict", "applied"]);
    assert_eq!(names(&alice, &item).await, set(&["snow"]));
    println!("review 6:\n  {}", trace.join("\n  "));
}

#[tokio::test]
pub async fn review_7_a_delayed_rename_arrives_after_the_rename_back_that_names_it() {
    let Shared {
        server: _server,
        alice,
        ..
    } = shared().await;
    for delayed_last in [false, true] {
        let item = tagged(&alice, &["ice"]).await;
        let ice = item.versions[0].as_str();
        let mut trace = vec![format!("start {:?}", names(&alice, &item).await)];
        let (delayed, back) = (id(), id());
        let first = retag(&delayed, &item.id, "ice", "snow", Some(ice), None);
        let second = retag(
            &back,
            &item.id,
            "snow",
            "ice",
            Some(&delayed),
            Some(&delayed),
        );
        let mut steps = vec![
            ("the rename back arrives first", second.clone(), "conflict"),
            ("the delayed rename arrives", first.clone(), "applied"),
            ("the rename back is sent again", second.clone(), "conflict"),
        ];
        if delayed_last {
            steps.swap(1, 2);
        }
        for (what, command, result) in steps {
            let outcome = alice.one(command).await;
            let on = names(&alice, &item).await;
            trace.push(format!("{what}: {} -> {on:?}", short(&outcome)));
            assert_eq!(outcome["result"], json!(result), "{what}");
            assert_eq!(on.len(), 1, "{what}: {trace:#?}");
        }
        assert_eq!(names(&alice, &item).await, set(&["snow"]));
        println!("review 7:\n  {}", trace.join("\n  "));
    }
}

#[tokio::test]
pub async fn another_account_takes_the_new_name_off_before_the_rename_and_after_it() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;

    for blind in [false, true] {
        let item = tagged(&alice, &["ice", "snow"]).await;
        let (ice, snow) = (item.versions[0].as_str(), item.versions[1].as_str());
        let to_base = if blind { None } else { Some(snow) };
        let (off, renamed) = (id(), id());
        let head = alice.head().await;
        assert_eq!(
            bob.one(tag(&off, &item.id, "snow", false, Some(snow)))
                .await,
            wrote(&off, head + 1)
        );
        let command = retag(&renamed, &item.id, "ice", "snow", Some(ice), to_base);
        assert_eq!(alice.one(command).await, refused(&renamed, "conflict"));
        assert_eq!(names(&alice, &item).await, set(&["ice"]));

        let item = tagged(&alice, &["ice", "snow"]).await;
        let (ice, snow) = (item.versions[0].as_str(), item.versions[1].as_str());
        let to_base = if blind { None } else { Some(snow) };
        let (off, renamed, seen) = (id(), id(), id());
        let head = alice.head().await;
        let command = retag(&renamed, &item.id, "ice", "snow", Some(ice), to_base);
        assert_eq!(alice.one(command).await, wrote(&renamed, head + 1));
        assert_eq!(
            bob.one(tag(&off, &item.id, "snow", false, Some(snow)))
                .await,
            refused(&off, "conflict")
        );
        assert_eq!(names(&alice, &item).await, set(&["snow"]));

        let shown: Vec<Value> = bob
            .pull(head)
            .await
            .into_iter()
            .filter(|entry| entry["command"] == json!(renamed))
            .collect();
        assert_eq!(shown.len(), 1);
        assert_eq!(
            shown[0]["cells"],
            json!({"tag:ice": false, "tag:snow": true})
        );
        assert_eq!(
            bob.one(tag(&seen, &item.id, "snow", false, Some(&renamed)))
                .await,
            wrote(&seen, head + 2)
        );
        assert_eq!(names(&alice, &item).await, set(&[]));
    }
}

struct Step {
    label: &'static str,
    by: usize,
    command: Value,
}

fn orders(count: usize) -> Vec<Vec<usize>> {
    if count == 0 {
        return vec![Vec::new()];
    }
    let mut all = Vec::new();
    for shorter in orders(count - 1) {
        for at in 0..count {
            let mut order = shorter.clone();
            order.insert(at, count - 1);
            all.push(order);
        }
    }
    all
}

type Build = fn(&Item) -> Vec<Step>;

async fn judged(desk: &Desk, item: &Item, command: &Value) -> Option<(Value, &'static str)> {
    if command["type"] != json!("item.tag") {
        return None;
    }
    let cells = cells_in(&desk.pull(item.after).await, &item.id);
    let name = command["tag"].as_str().expect("a tag");
    let (value, version, number) = &cells[&format!("tag:{name}")];
    let id = command["id"].as_str().expect("an id");
    Some(if command["base"] == json!(version) {
        (wrote(id, desk.head().await + 1), "writes")
    } else if value == &command["present"] {
        (applied(id, *number, version), "holds")
    } else {
        (refused(id, "conflict"), "conflict")
    })
}

fn one_name(item: &Item) -> Vec<Step> {
    let ice = Some(item.versions[0].as_str());
    let (first, back, again, his) = (id(), id(), id(), id());
    vec![
        Step {
            label: "A ice>snow",
            by: 0,
            command: retag(&first, &item.id, "ice", "snow", ice, None),
        },
        Step {
            label: "A snow>ice on 1",
            by: 0,
            command: retag(&back, &item.id, "snow", "ice", Some(&first), Some(&first)),
        },
        Step {
            label: "A ice>snow on 2",
            by: 0,
            command: retag(&again, &item.id, "ice", "snow", Some(&back), Some(&back)),
        },
        Step {
            label: "B ice>frost",
            by: 1,
            command: retag(&his, &item.id, "ice", "frost", ice, None),
        },
    ]
}

fn merge_and_removal_of_the_new_name(item: &Item) -> Vec<Step> {
    let (ice, snow) = (
        Some(item.versions[0].as_str()),
        Some(item.versions[1].as_str()),
    );
    let (first, back, off, his) = (id(), id(), id(), id());
    vec![
        Step {
            label: "A ice>snow",
            by: 0,
            command: retag(&first, &item.id, "ice", "snow", ice, snow),
        },
        Step {
            label: "A snow>ice on 1",
            by: 0,
            command: retag(&back, &item.id, "snow", "ice", Some(&first), Some(&first)),
        },
        Step {
            label: "B -snow",
            by: 1,
            command: tag(&off, &item.id, "snow", false, snow),
        },
        Step {
            label: "B snow>sleet",
            by: 1,
            command: retag(&his, &item.id, "snow", "sleet", snow, None),
        },
    ]
}

fn merge_unseen_and_removal_of_the_old_name(item: &Item) -> Vec<Step> {
    let ice = Some(item.versions[0].as_str());
    let (first, back, off, again) = (id(), id(), id(), id());
    vec![
        Step {
            label: "A ice>snow blind",
            by: 0,
            command: retag(&first, &item.id, "ice", "snow", ice, None),
        },
        Step {
            label: "A snow>ice on 1",
            by: 0,
            command: retag(&back, &item.id, "snow", "ice", Some(&first), Some(&first)),
        },
        Step {
            label: "B -ice",
            by: 1,
            command: tag(&off, &item.id, "ice", false, ice),
        },
        Step {
            label: "A ice>snow blind 2",
            by: 0,
            command: retag(&again, &item.id, "ice", "snow", None, None),
        },
    ]
}

const CASES: [(&str, &[&str], Build); 3] = [
    ("one name", &["ice"], one_name),
    (
        "both names, the other account takes the new one off",
        &["ice", "snow"],
        merge_and_removal_of_the_new_name,
    ),
    (
        "both names, the other account takes the old one off",
        &["ice", "snow"],
        merge_unseen_and_removal_of_the_old_name,
    ),
];

#[tokio::test]
pub async fn every_order_of_arrival_with_a_resend_after_each_step_keeps_a_name() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let desks = [alice, bob];
    let mut table = Vec::new();
    for (case, tags, build) in CASES {
        let mut ends: BTreeSet<BTreeSet<String>> = BTreeSet::new();
        let mut judgements = BTreeSet::new();
        let all = orders(4);
        for order in &all {
            let item = tagged(&desks[0], tags).await;
            let steps = build(&item);
            let mut answers: Vec<(usize, Value)> = Vec::new();
            let mut line = Vec::new();
            for at in order {
                let step = &steps[*at];
                let expected = judged(&desks[0], &item, &step.command).await;
                let outcome = desks[step.by].one(step.command.clone()).await;
                line.push(format!("{} {}", step.label, short(&outcome)));
                if let Some((expected, judgement)) = expected {
                    assert_eq!(outcome, expected, "{case}: {line:?}");
                    judgements.insert(judgement);
                }
                answers.push((*at, outcome));
                let on = names(&desks[0], &item).await;
                let head = desks[0].head().await;
                assert!(!on.is_empty(), "{case}: {line:?} leaves no name");
                for (sent, first) in &answers {
                    let again = desks[steps[*sent].by]
                        .one(steps[*sent].command.clone())
                        .await;
                    assert_eq!(&again, first, "{case}: {line:?}");
                }
                assert_eq!(names(&desks[0], &item).await, on, "{case}: {line:?}");
                assert_eq!(desks[0].head().await, head, "{case}: {line:?}");
            }
            let end = names(&desks[0], &item).await;
            table.push(format!("{case} | {} | {end:?}", line.join(", ")));
            ends.insert(end);
        }
        if !judgements.is_empty() {
            assert_eq!(
                judgements,
                BTreeSet::from(["conflict", "holds", "writes"]),
                "{case}"
            );
        }
        table.push(format!(
            "{case}: {} orders, every one keeps a name, the ends are {ends:?}",
            all.len()
        ));
    }
    println!("every order:\n  {}", table.join("\n  "));
}

#[tokio::test]
pub async fn every_order_with_a_backup_and_a_restore_between_keeps_a_name() {
    let Shared {
        server, alice, bob, ..
    } = shared().await;
    let mut desks = [alice, bob];
    let mut table = Vec::new();
    for (case, tags, build) in CASES {
        let (mut runs, mut undone) = (0, 0);
        let mut ends: BTreeSet<BTreeSet<String>> = BTreeSet::new();
        for order in orders(4) {
            for saved in 0..4 {
                for restored in saved + 1..=4 {
                    let item = tagged(&desks[0], tags).await;
                    let steps = build(&item);
                    let mut line = Vec::new();
                    let mut answers = Vec::new();
                    let mut backup = None;
                    for (at, of) in order.iter().enumerate().take(restored) {
                        if at == saved {
                            save(&server);
                            let fed = desks[0].pull(item.after).await;
                            backup = Some((desks[0].head().await, cells_in(&fed, &item.id)));
                            line.push("backup".to_owned());
                        }
                        let step = &steps[*of];
                        let outcome = desks[step.by].one(step.command.clone()).await;
                        line.push(format!("{} {}", step.label, short(&outcome)));
                        answers.push(outcome);
                        let on = names(&desks[0], &item).await;
                        assert!(!on.is_empty(), "{case}: {line:?} leaves no name");
                    }
                    let (head, cells) = backup.expect("a backup");
                    undone += usize::from(desks[0].head().await > head);
                    restore(&server);
                    line.push("restore".to_owned());
                    for desk in &mut desks {
                        *desk = desk.fresh(&server).await;
                    }
                    assert_eq!(desks[0].head().await, head, "{case}: {line:?}");
                    let fed = desks[0].pull(item.after).await;
                    assert_eq!(cells_in(&fed, &item.id), cells, "{case}: {line:?}");
                    for (of, first) in order.iter().zip(&answers).take(saved) {
                        let step = &steps[*of];
                        let again = desks[step.by].one(step.command.clone()).await;
                        assert_eq!(&again, first, "{case}: {line:?}");
                    }
                    assert_eq!(desks[0].head().await, head, "{case}: {line:?}");
                    for (at, of) in order.iter().enumerate() {
                        let step = &steps[*of];
                        let outcome = desks[step.by].one(step.command.clone()).await;
                        line.push(format!("{} {}", step.label, short(&outcome)));
                        if let Some(first) = answers.get(at) {
                            assert_eq!(&outcome, first, "{case}: {line:?}");
                        }
                        let on = names(&desks[0], &item).await;
                        assert!(!on.is_empty(), "{case}: {line:?} leaves no name");
                    }
                    ends.insert(names(&desks[0], &item).await);
                    runs += 1;
                    if runs % 40 == 1 {
                        table.push(format!("{case} | {}", line.join(", ")));
                    }
                }
            }
        }
        assert!(undone > 0, "{case}: no restore took a write back");
        table.push(format!(
            "{case}: {runs} runs with a restore, {undone} of them took a write back, every one \
             keeps a name, the ends are {ends:?}"
        ));
    }
    println!("every order with a restore:\n  {}", table.join("\n  "));
}

#[tokio::test]
pub async fn attack_two_accounts_merge_two_names_in_opposite_directions() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let mut lines = Vec::new();
    for (hers_blind, his_blind, his_first, together) in [
        (false, false, false, false),
        (false, false, true, false),
        (true, true, false, false),
        (true, true, true, false),
        (true, false, false, false),
        (false, true, true, false),
        (true, true, false, true),
    ] {
        let item = tagged(&alice, &["ice", "snow"]).await;
        let (ice, snow) = (item.versions[0].as_str(), item.versions[1].as_str());
        let (hers, his) = (id(), id());
        let into_snow = retag(
            &hers,
            &item.id,
            "ice",
            "snow",
            Some(ice),
            (!hers_blind).then_some(snow),
        );
        let into_ice = retag(
            &his,
            &item.id,
            "snow",
            "ice",
            Some(snow),
            (!his_blind).then_some(ice),
        );
        let outcomes = if together {
            alice.send(&[into_snow, into_ice]).await
        } else if his_first {
            vec![bob.one(into_ice).await, alice.one(into_snow).await]
        } else {
            vec![alice.one(into_snow).await, bob.one(into_ice).await]
        };
        let on = names(&alice, &item).await;
        lines.push(format!(
            "she knows snow is on: {}, he knows ice is on: {}, his arrives first: {his_first}, \
             one request: {together}: {} then {} -> {on:?}",
            !hers_blind,
            !his_blind,
            short(&outcomes[0]),
            short(&outcomes[1])
        ));
        assert_eq!(outcomes[0]["result"], json!("applied"), "{lines:#?}");
        assert_eq!(outcomes[1]["result"], json!("conflict"), "{lines:#?}");
        assert_eq!(on.len(), 1, "{lines:#?}");
    }

    let item = tagged(&alice, &["ice", "snow"]).await;
    let (ice, snow) = (item.versions[0].as_str(), item.versions[1].as_str());
    let pairs = [
        alice.one(tag(&id(), &item.id, "snow", true, None)).await,
        bob.one(tag(&id(), &item.id, "ice", true, None)).await,
        alice
            .one(tag(&id(), &item.id, "ice", false, Some(ice)))
            .await,
        bob.one(tag(&id(), &item.id, "snow", false, Some(snow)))
            .await,
    ];
    let said: Vec<String> = pairs.iter().map(short).collect();
    let left = names(&alice, &item).await;
    lines.push(format!(
        "the same two merges as pairs of item.tag: {said:?} -> {left:?}"
    ));
    assert_eq!(left, set(&[]));
    println!("attack, opposite merges:\n  {}", lines.join("\n  "));
}

#[tokio::test]
pub async fn attack_a_rename_that_changes_no_value_moves_two_versions() {
    let Shared {
        server: _server,
        alice,
        bob,
        ..
    } = shared().await;
    let item = tagged(&alice, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let (first, bin, same, back, gone) = (id(), id(), id(), id(), id());
    let head = alice.head().await;
    alice
        .send(&[
            retag(&first, &item.id, "ice", "snow", Some(ice), None),
            trash(&bin, &item.id, true, None),
        ])
        .await;
    let prepared = digest(&bob.cells().await, &item.id);
    assert_eq!(
        alice
            .one(retag(&same, &item.id, "ice", "snow", Some(ice), None))
            .await,
        wrote(&same, head + 3)
    );
    assert_eq!(names(&alice, &item).await, set(&["snow"]));

    let puts_back = tag(&back, &item.id, "ice", true, Some(&first));
    assert_eq!(bob.one(puts_back).await, refused(&back, "conflict"));
    assert_eq!(
        bob.one(purge(&gone, &item.id, &prepared)).await,
        refused(&gone, "conflict")
    );
    assert_eq!(names(&alice, &item).await, set(&["snow"]));
    let (again, now) = (id(), id());
    assert_eq!(
        bob.one(tag(&again, &item.id, "ice", true, Some(&same)))
            .await,
        wrote(&again, head + 4)
    );
    let seen = digest(&bob.cells().await, &item.id);
    assert_eq!(
        bob.one(purge(&now, &item.id, &seen)).await,
        wrote(&now, head + 5)
    );
    println!(
        "attack, a rename of equal values: the second rename is applied under its own number, an \
         edit and a purge that another device prepared on the first one are conflicts once, and \
         both pass on the versions of the second"
    );
}

async fn other_entries(desk: &Desk, count: usize) {
    let fill: Vec<Value> = (0..count)
        .map(|_| create(&id(), "item", &id(), None, json!({})))
        .collect();
    for hundred in fill.chunks(100) {
        desk.send(hundred).await;
    }
}

fn entries_of(page: &Value) -> &[Value] {
    page["changes"].as_array().expect("changes")
}

#[tokio::test]
pub async fn attack_a_page_that_ends_between_a_rename_and_a_rename_of_the_new_name() {
    let (_server, desk) = alone().await;
    let full = PAGE_ENTRIES as i64;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let after = desk.head().await;
    let mut copy = desk.pull(item.after).await;
    assert_eq!(on_in(&copy, &item.id), set(&["ice"]));
    other_entries(&desk, PAGE_ENTRIES - 1).await;
    let (first, second) = (id(), id());
    assert_eq!(
        desk.one(retag(&first, &item.id, "ice", "snow", Some(ice), None))
            .await,
        wrote(&first, after + full)
    );
    other_entries(&desk, PAGE_ENTRIES).await;
    assert_eq!(
        desk.one(retag(
            &second,
            &item.id,
            "snow",
            "frost",
            Some(&first),
            None
        ))
        .await,
        wrote(&second, after + 2 * full + 1)
    );
    assert_eq!(names(&desk, &item).await, set(&["frost"]));

    let one = desk.page(after).await;
    assert_eq!(one["through"], json!(after + full));
    let last = entries_of(&one).last().unwrap();
    assert_eq!(last["command"], json!(first));
    assert_eq!(last["cells"], json!({"tag:ice": false}));
    copy.extend(entries_of(&one).iter().cloned());
    assert_eq!(on_in(&copy, &item.id), set(&[]));

    let two = desk.page(after + full).await;
    assert_eq!(two["through"], json!(after + 2 * full));
    assert!(number(&two["through"]) < number(&two["head"]));
    assert_eq!(entries_of(&two).len(), PAGE_ENTRIES);
    let of_the_item = entries_of(&two)
        .iter()
        .filter(|entry| entry["record"] == json!(item.id));
    assert_eq!(of_the_item.count(), 0);
    copy.extend(entries_of(&two).iter().cloned());
    assert_eq!(on_in(&copy, &item.id), set(&[]));

    let three = desk.page(after + 2 * full).await;
    assert_eq!(three["through"], three["head"]);
    assert_eq!(entries_of(&three).len(), 1);
    assert_eq!(three["changes"][0]["command"], json!(second));
    assert_eq!(
        three["changes"][0]["cells"],
        json!({"tag:snow": false, "tag:frost": true})
    );
    copy.extend(entries_of(&three).iter().cloned());
    assert_eq!(on_in(&copy, &item.id), set(&["frost"]));
    println!(
        "attack, pages between two renames: the page that ends at the first rename shows {}, the \
         next page holds {} other entries and no cell of the item, and a copy holds no name of \
         the item until the third page",
        last["cells"],
        entries_of(&two).len()
    );
}

#[tokio::test]
pub async fn attack_a_page_that_ends_between_a_rename_and_a_later_command_on_its_old_name() {
    let (_server, desk) = alone().await;
    let item = tagged(&desk, &["ice"]).await;
    let ice = item.versions[0].as_str();
    let after = desk.head().await;
    let mut copy = desk.pull(item.after).await;
    other_entries(&desk, PAGE_ENTRIES - 1).await;
    let (first, second) = (id(), id());
    assert_eq!(
        desk.send(&[
            retag(&first, &item.id, "ice", "snow", Some(ice), None),
            retag(&second, &item.id, "ice", "hail", Some(&first), None),
        ])
        .await,
        [
            wrote(&first, after + PAGE_ENTRIES as i64),
            wrote(&second, after + PAGE_ENTRIES as i64 + 1),
        ]
    );
    assert_eq!(names(&desk, &item).await, set(&["hail", "snow"]));

    let one = desk.page(after).await;
    assert_eq!(one["through"], json!(after + PAGE_ENTRIES as i64));
    let last = entries_of(&one).last().unwrap();
    assert_eq!(last["command"], json!(first));
    assert_eq!(last["cells"], json!({"tag:snow": true}));
    copy.extend(entries_of(&one).iter().cloned());
    assert_eq!(on_in(&copy, &item.id), set(&["ice", "snow"]));
    copy.extend(desk.pull(number(&one["through"])).await);
    assert_eq!(on_in(&copy, &item.id), set(&["hail", "snow"]));
}

#[tokio::test]
pub async fn an_edit_of_the_old_name_after_an_unsent_move_of_its_colour_goes_on_the_move() {
    let (_server, desk) = alone().await;
    let colour = |name: &'static str| {
        let desk = desk.clone();
        async move {
            desk.cell(&desk.library, name)
                .await
                .map(|held| (held.value, held.version))
        }
    };

    let (red, alone) = (id(), id());
    desk.one(color(&red, "ice", Some("#ff0000"), None)).await;
    let head = desk.head().await;
    let in_its_place = color(&alone, "ice", Some("#0000ff"), Some(&red));
    assert_eq!(desk.one(in_its_place).await, wrote(&alone, head + 1));
    assert_eq!(colour("color:ice").await, Some((json!("#0000ff"), alone)));
    assert_eq!(colour("color:snow").await, None);

    let (red, moved, blue) = (id(), id(), id());
    desk.one(color(&red, "fog", Some("#ff0000"), None)).await;
    let head = desk.head().await;
    assert_eq!(
        desk.send(&[
            recolor(&moved, "fog", "mist", "#ff0000", Some(&red), None),
            color(&blue, "fog", Some("#0000ff"), Some(&moved)),
        ])
        .await,
        [wrote(&moved, head + 1), wrote(&blue, head + 2)]
    );
    assert_eq!(colour("color:fog").await, Some((json!("#0000ff"), blue)));
    assert_eq!(colour("color:mist").await, Some((json!("#ff0000"), moved)));
}
