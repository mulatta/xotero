use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::locks::{blocked_by, Holder};
use crate::support::sync::{
    alone, create, digest, id, number, purge, set, tag, text, with_item, wrote,
};

const ITEM_TEXTS: [&str; 26] = [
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

#[tokio::test]
pub async fn a_full_page_ends_at_a_whole_number_and_the_next_begins_after_it() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    for request in 0..12 {
        let commands: Vec<Value> = (0..100)
            .map(|n| tag(&id(), &item, &format!("t{request}-{n}"), true, None))
            .collect();
        let outcomes = desk.send(&commands).await;
        assert!(outcomes
            .iter()
            .all(|outcome| outcome["result"] == "applied"));
    }
    let first = desk.page(0).await;
    assert_eq!(first["changes"].as_array().unwrap().len(), 1_000);
    assert_eq!(
        (&first["through"], &first["head"]),
        (&json!(1_000), &json!(1_201))
    );
    let second = desk.page(1_000).await;
    assert_eq!(second["changes"].as_array().unwrap().len(), 201);
    assert_eq!(
        (&second["through"], &second["head"]),
        (&json!(1_201), &json!(1_201))
    );
    let numbers: Vec<i64> = desk
        .pull(0)
        .await
        .iter()
        .map(|entry| number(&entry["number"]))
        .collect();
    assert_eq!(numbers, (1..=1_201).collect::<Vec<i64>>());
    assert_eq!(desk.cells().await.len(), 1_201);
}

#[tokio::test]
pub async fn a_creation_with_many_cells_at_the_limit_of_a_page_arrives_under_one_number() {
    let (_server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    for request in 0..10 {
        let count = if request == 0 { 98 } else { 100 };
        let commands: Vec<Value> = (0..count)
            .map(|n| tag(&id(), &item, &format!("t{request}-{n}"), true, None))
            .collect();
        desk.send(&commands).await;
    }
    let mut values = serde_json::Map::new();
    for field in ITEM_TEXTS {
        values.insert(field.to_owned(), json!(format!("the {field}")));
    }
    values.insert("type".to_owned(), json!("book"));
    values.insert(
        "creators".to_owned(),
        json!([{"role": "author", "family": "Doe", "given": "Jane"}]),
    );
    let (many, born) = (id(), id());
    let after = tag(&id(), &item, "after", true, None);
    let outcomes = desk
        .send(&[
            create(&born, "item", &many, None, Value::Object(values.clone())),
            after,
        ])
        .await;
    assert_eq!(outcomes[0], wrote(&born, 1_000));

    let page = desk.page(0).await;
    let entries = page["changes"].as_array().unwrap();
    assert_eq!(entries.len(), 1_000);
    assert_eq!(
        (&page["through"], &page["head"]),
        (&json!(1_000), &json!(1_001))
    );
    let last = &entries[999];
    assert_eq!(
        (&last["number"], &last["record"]),
        (&json!(1_000), &json!(many))
    );
    values.insert("purged".to_owned(), json!(false));
    assert_eq!(last["cells"], Value::Object(values));
    assert_eq!(
        desk.page(1_000).await["changes"].as_array().unwrap().len(),
        1
    );
}

#[tokio::test]
pub async fn a_page_stops_at_its_bytes_with_whole_creations() {
    let (_server, desk) = alone().await;
    let long = "a".repeat(64 * 1024);
    let mut values = serde_json::Map::new();
    for field in ITEM_TEXTS {
        values.insert(field.to_owned(), json!(long));
    }
    let records = [id(), id(), id()];
    for record in &records {
        let outcome = desk
            .one(create(
                &id(),
                "item",
                record,
                None,
                Value::Object(values.clone()),
            ))
            .await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
    }
    let first = desk.page(0).await;
    let second = desk.page(2).await;
    assert_eq!((&first["through"], &first["head"]), (&json!(2), &json!(3)));
    assert_eq!(
        (&second["through"], &second["head"]),
        (&json!(3), &json!(3))
    );
    let entries: Vec<&Value> = [&first, &second]
        .iter()
        .flat_map(|page| page["changes"].as_array().unwrap())
        .collect();
    assert_eq!(entries.len(), 3);
    for (entry, record) in entries.iter().zip(&records) {
        assert_eq!(entry["record"], json!(record));
        assert_eq!(
            entry["cells"].as_object().unwrap().len(),
            ITEM_TEXTS.len() + 1
        );
    }
}

#[tokio::test]
pub async fn a_cell_that_changed_twice_appears_once_at_its_last_number() {
    let (_server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({"title": "x", "date": "2020"})).await;
    let (first, second) = (id(), id());
    desk.send(&[
        set(&first, &item, "title", "y", Some(&made)),
        set(&second, &item, "title", "z", Some(&first)),
    ])
    .await;
    let entries = desk.pull(0).await;
    assert_eq!(entries.len(), 2);
    assert_eq!(
        entries[0]["cells"],
        json!({"purged": false, "date": "2020"})
    );
    assert_eq!(
        (&entries[1]["number"], &entries[1]["command"]),
        (&json!(3), &json!(second))
    );
    assert_eq!(entries[1]["cells"], json!({"title": "z"}));
    assert_eq!(desk.pull(1).await, entries[1..]);
    assert_eq!(desk.pull(3).await, Vec::<Value>::new());
}

#[tokio::test]
pub async fn the_text_of_a_large_note_is_left_out_of_the_entry_and_read_from_its_route() {
    let (_server, desk) = alone().await;
    let (small, large, quoted) = (id(), id(), id());
    let (born, edit) = (id(), id());
    let at_limit = "a".repeat(64 * 1024);
    let above = "a".repeat(64 * 1024 + 1);
    let quotes = "\"".repeat(40 * 1024);
    desk.send(&[
        create(&id(), "note", &small, None, json!({"text": at_limit})),
        create(&born, "note", &large, None, json!({"text": above})),
        create(&id(), "note", &quoted, None, json!({"text": quotes})),
    ])
    .await;
    let entries = desk.pull(0).await;
    assert_eq!(entries[0]["cells"]["text"], json!(at_limit));
    assert_eq!(entries[0]["large"], Value::Null);
    assert_eq!(
        entries[1]["cells"],
        json!({"purged": false, "parent": null})
    );
    assert_eq!(entries[1]["large"], json!(["text"]));
    assert_eq!(entries[2]["cells"]["text"], json!(quotes));

    let route = format!("notes/{large}/text");
    let read = desk.get(&route).await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert!(read.single("Date").is_ok());
    assert_eq!(
        read.json(),
        json!({"epoch": desk.epoch, "version": born, "number": 2, "text": above})
    );
    let longer = format!("{above}b");
    assert_eq!(
        desk.one(text(&edit, &large, &longer, Some(&born))).await,
        wrote(&edit, 4)
    );
    assert_eq!(
        desk.get(&route).await.json(),
        json!({"epoch": desk.epoch, "version": edit, "number": 4, "text": longer})
    );

    let (item, _) = with_item(&desk, json!({"title": "x"})).await;
    for other in [item, id()] {
        let missing = desk.get(&format!("notes/{other}/text")).await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND, "{missing:?}");
    }
    let whole = digest(&desk.cells().await, &large);
    assert_eq!(
        desk.one(purge(&id(), &large, &whole)).await["result"],
        json!("applied")
    );
    assert_eq!(desk.get(&route).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
pub async fn a_page_is_read_from_one_snapshot() {
    let (server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    let mut holder = Holder::begin(&server, "lock table cells in access exclusive mode");
    let reader = {
        let desk = desk.clone();
        tokio::spawn(async move {
            desk.get(&format!("changes?epoch={}&after=0", desk.epoch))
                .await
        })
    };
    blocked_by(&server, holder.pid, &[&reader]).await;
    holder.run(&format!(
        "insert into cells (number, changed_ms, library_id, record_id, command_id, account_id, \
                            kind, field, value) \
         values (2, 0, '{library}', '{item}', '{command}', '{account}', 0, 'title', '\"late\"'); \
         update library set head = 2 where id = '{library}'; commit",
        library = desk.library,
        command = id(),
        account = server.owner(),
    ));
    let page = reader.await.unwrap().json();
    assert_eq!(
        (&page["through"], &page["head"]),
        (&json!(1), &json!(1)),
        "{page}"
    );
    assert_eq!(page["changes"].as_array().unwrap().len(), 1, "{page}");
    let next = desk.page(1).await;
    assert_eq!((&next["through"], &next["head"]), (&json!(2), &json!(2)));
    assert_eq!(next["changes"][0]["cells"], json!({"title": "late"}));
}
