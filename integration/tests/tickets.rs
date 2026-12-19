use serde_json::json;

use crate::support::server::ServerConfig;
use crate::support::sync::{
    alone, applied, clock, id, id_at, pin, refused, set, shared, with_item, wrote, Shared, DAY,
    PINNED,
};

const T: i64 = PINNED;

#[tokio::test]
pub async fn a_command_just_under_90_days_old_is_decided_and_one_of_90_days_is_expired() {
    let (server, desk) = alone().await;
    let (item, _) = with_item(&desk, json!({})).await;
    pin(&server, &desk.library, T);
    let (old, young) = (id_at(T - 90 * DAY), id_at(T - 90 * DAY + 1));
    let expired = set(&old, &item, "title", "old", None);
    assert_eq!(desk.one(expired.clone()).await, refused(&old, "expired"));
    assert_eq!(desk.cell(&item, "title").await, None);
    assert_eq!(desk.head().await, 1);
    assert_eq!(
        desk.one(set(&young, &item, "title", "young", None)).await,
        wrote(&young, 2)
    );
    assert_eq!(desk.one(expired).await, refused(&old, "expired"));
    assert_eq!(desk.cell(&item, "title").await.unwrap().version, young);
}

#[tokio::test]
pub async fn a_command_more_than_a_day_ahead_is_early_with_those_that_build_on_it() {
    let (server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({"title": "x"})).await;
    pin(&server, &desk.library, T);
    let (ahead, early, back) = (id_at(T + DAY), id_at(T + DAY + 1), id_at(T));
    let chain = [
        set(&early, &item, "title", "y", Some(&made)),
        set(&back, &item, "title", "x", Some(&early)),
    ];
    assert_eq!(
        desk.send(&chain).await,
        [refused(&early, "early"), refused(&back, "early")]
    );
    assert_eq!(desk.cell(&item, "title").await.unwrap().version, made);
    assert_eq!(desk.head().await, 1);
    assert_eq!(
        desk.one(set(&ahead, &item, "date", "2020", None)).await,
        wrote(&ahead, 2)
    );
    pin(&server, &desk.library, T + 1);
    assert_eq!(desk.send(&chain).await, [wrote(&early, 3), wrote(&back, 4)]);
    let held = desk.cell(&item, "title").await.unwrap();
    assert_eq!((held.value, held.version), (json!("x"), back));
}

#[tokio::test]
pub async fn an_outcome_is_kept_for_91_days_and_looked_up_before_the_expiry() {
    let (server, desk) = alone().await;
    let (item, made) = with_item(&desk, json!({"title": "x"})).await;
    pin(&server, &desk.library, T);
    let edit = id_at(T);
    let command = set(&edit, &item, "title", "y", Some(&made));
    assert_eq!(desk.one(command.clone()).await, wrote(&edit, 2));
    let kept = || {
        server.sql(&format!(
            "select count(*) from outcomes where library_id = '{}'",
            desk.library
        ))
    };
    assert_eq!(kept(), "1");
    pin(&server, &desk.library, T + 91 * DAY - 1);
    assert_eq!(desk.one(command.clone()).await, wrote(&edit, 2));
    assert_eq!(kept(), "1");
    pin(&server, &desk.library, T + 91 * DAY);
    assert_eq!(desk.one(command).await, refused(&edit, "expired"));
    assert_eq!(kept(), "0");
    assert_eq!(desk.head().await, 2);
}

#[tokio::test]
pub async fn a_command_dated_a_day_ahead_is_not_decided_again_on_its_last_day() {
    let Shared {
        server, alice, bob, ..
    } = shared().await;
    let (item, made) = with_item(&alice, json!({"title": "x"})).await;
    pin(&server, &alice.library, T);
    let (hers, his) = (id_at(T), id_at(T + DAY));
    alice
        .one(set(&hers, &item, "title", "hers", Some(&made)))
        .await;
    let command = set(&his, &item, "title", "his", Some(&made));
    assert_eq!(bob.one(command.clone()).await, refused(&his, "conflict"));
    pin(&server, &alice.library, T + 90 * DAY);
    let same = id_at(T + 90 * DAY);
    assert_eq!(
        alice
            .one(set(&same, &item, "title", "his", Some(&hers)))
            .await,
        wrote(&same, 3)
    );
    assert_eq!(bob.one(command.clone()).await, refused(&his, "conflict"));
    pin(&server, &alice.library, T + 91 * DAY);
    assert_eq!(bob.one(command).await, refused(&his, "expired"));
}

#[tokio::test]
pub async fn the_time_of_the_server_never_goes_back_across_a_restart() {
    let (server, desk) = alone().await;
    let stored = |server: &crate::support::server::Server<'_>| -> i64 {
        server
            .sql(&format!(
                "select time_ms from library where id = '{}'",
                desk.library
            ))
            .parse()
            .unwrap()
    };
    let before = clock();
    let (item, made) = with_item(&desk, json!({"title": "x"})).await;
    assert!((before..=clock()).contains(&stored(&server)));

    pin(&server, &desk.library, T + 999);
    let (now, late, wall) = (id_at(T + 999), id_at(T + 999), id());
    let answer = desk
        .post(&[set(&now, &item, "title", "y", Some(&made))])
        .await;
    assert_eq!(answer.single("Date"), Ok("Fri, 01 Jan 2100 00:00:00 GMT"));
    assert_eq!(answer.json()["outcomes"], json!([wrote(&now, 2)]));
    let by_the_clock = set(&wall, &item, "title", "z", Some(&now));
    assert_eq!(
        desk.one(by_the_clock.clone()).await,
        refused(&wall, "expired")
    );

    let server = server
        .restart(ServerConfig::new())
        .await
        .expect("server restarts");
    let desk = desk.on(&server);
    assert_eq!(stored(&server), T + 999);
    let page = desk
        .get(&format!("changes?epoch={}&after=0", desk.epoch))
        .await;
    assert_eq!(page.single("Date"), Ok("Fri, 01 Jan 2100 00:00:00 GMT"));
    assert_eq!(desk.one(by_the_clock).await, refused(&wall, "expired"));
    assert_eq!(
        desk.one(set(&late, &item, "title", "z", Some(&now))).await,
        wrote(&late, 3)
    );
    assert_eq!(stored(&server), T + 999);
    assert_eq!(
        desk.one(set(&now, &item, "title", "y", Some(&made))).await,
        applied(&now, 2, &now)
    );
}
