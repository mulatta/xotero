use serde_json::{json, Value};

use crate::support::play::{Play, State, A, B};
use crate::support::sync::{applied, clock, refused, wrote, DAY, PINNED};

const F: &str = "title";
const G: &str = "date";
const T: i64 = PINNED;

fn big(letter: &str) -> String {
    letter.repeat(64 * 1024 + 1)
}

async fn with_item() -> (Play, String) {
    let mut play = Play::new().await;
    let (item, _) = play.born("item", None, json!({})).await;
    (play, item)
}

async fn with_start() -> (Play, String, String) {
    let mut play = Play::new().await;
    let (item, start) = play.born("item", None, json!({"title": "x"})).await;
    (play, item, start)
}

async fn with_note() -> (Play, String) {
    let mut play = Play::new().await;
    let (note, _) = play.born("note", None, json!({})).await;
    (play, note)
}

async fn version(play: &Play, record: &str, field: &str) -> Option<String> {
    play.held(record, field).await.map(|held| held.version)
}

#[tokio::test]
pub async fn repeated_command() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    assert_eq!(play.receive(A, true, false).await, [wrote(&a1, 2)]);
    play.pull(B).await;
    let b1 = play.edit(B, &item, F, Some(&a1), "b1");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 3)]);
    assert_eq!(play.receive(A, false, true).await, [wrote(&a1, 2)]);
    play.hear(A);
    let held = play.held(&item, F).await.unwrap();
    assert_eq!((held.version, held.number), (b1, 3));
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn conflict() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    let b1 = play.edit(B, &item, F, None, "b1");
    play.deliver(A).await;
    assert_eq!(play.deliver(B).await, [refused(&b1, "conflict")]);
    assert_eq!(version(&play, &item, F).await, Some(a1));
    assert_eq!(play.state(B, &b1), State::Refused);
}

#[tokio::test]
pub async fn stale_editor() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.deliver(A).await;
    play.pull(B).await;
    assert_eq!(play.copy(B, &item, F), Some((a1.clone(), json!("a1"))));
    let b1 = play.edit(B, &item, F, None, "b1");
    assert_eq!(play.deliver(B).await, [refused(&b1, "conflict")]);
    assert_eq!(version(&play, &item, F).await, Some(a1));
}

#[tokio::test]
pub async fn edit_on_own_pending_edit() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    let a2 = play.edit(A, &item, F, Some(&a1), "a2");
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2), wrote(&a2, 3)]);
    let held = play.held(&item, F).await.unwrap();
    assert_eq!((held.version, held.number), (a2, 3));
}

#[tokio::test]
pub async fn own_write_stays() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.deliver(A).await;
    assert_eq!(play.cursor(A), 1);
    assert_eq!(play.version(A, &a1), Some(a1.clone()));
    play.pull(A).await;
    assert_eq!(play.copy(A, &item, F), Some((a1, json!("a1"))));
}

#[tokio::test]
pub async fn feed_before_answer() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    play.receive(A, false, true).await;
    play.pull(A).await;
    assert_eq!(play.state(A, &a1), State::Applied);
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn late_request_after_restore() {
    let (mut play, item) = with_item().await;
    play.save();
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    play.restore();
    assert_eq!(play.receive(A, false, true).await, Vec::<Value>::new());
    assert_eq!(play.head().await, 1);
    assert_eq!(version(&play, &item, F).await, None);
    play.reset(A).await;
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    assert_eq!(version(&play, &item, F).await, Some(a1));
}

#[tokio::test]
pub async fn late_answer_after_restore() {
    let (mut play, item) = with_item().await;
    play.save();
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    assert_eq!(play.receive(A, false, true).await, [wrote(&a1, 2)]);
    play.restore();
    play.reset(A).await;
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Sent);
    assert_eq!(version(&play, &item, F).await, None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(version(&play, &item, F).await, Some(a1));
}

#[tokio::test]
pub async fn same_number_after_restore() {
    let (mut play, item) = with_item().await;
    play.save();
    let b1 = play.edit(B, &item, F, None, "b1");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 2)]);
    play.pull(A).await;
    let a1 = play.edit(A, &item, F, Some(&b1), "a1");
    play.restore();
    play.reset(B).await;
    let b2 = play.edit(B, &item, F, None, "b2");
    assert_eq!(play.deliver(B).await, [wrote(&b2, 2)]);
    play.reset(A).await;
    assert_eq!(play.deliver(A).await, [refused(&a1, "conflict")]);
    let held = play.held(&item, F).await.unwrap();
    assert_eq!((held.version, held.number), (b2, 2));
    assert_eq!(play.state(A, &a1), State::Refused);
}

#[tokio::test]
pub async fn first_copy_stays_while_rebuilding() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.deliver(A).await;
    play.pull(B).await;
    play.save();
    play.restore();
    play.reset(B).await;
    let b1 = play.edit(B, &item, F, Some(&a1), "b1");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 3)]);
    assert_eq!(version(&play, &item, F).await, Some(b1));
}

#[tokio::test]
pub async fn second_copy_loses_nothing() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    play.pull(B).await;
    play.save();
    play.restore();
    play.reset(A).await;
    play.reset(B).await;
    let head_at_reset = play.head().await;
    play.add_tags(B, &item, "s", 10).await;
    let b1 = play.edit(B, &item, F, Some(&a1), "b1");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 1_003)]);

    let first = play.pull(A).await;
    assert_eq!(
        (head_at_reset, &first["through"], &first["head"]),
        (2, &json!(1_001), &json!(1_003))
    );
    assert_eq!(play.copy(A, &item, F), None);

    play.add_tags(B, &item, "t", 10).await;
    let b2 = play.edit(B, &item, F, Some(&b1), "b2");
    assert_eq!(play.deliver(B).await, [wrote(&b2, 2_004)]);
    let second = play.pull(A).await;
    assert_eq!(
        (&second["through"], &second["head"]),
        (&json!(2_002), &json!(2_004))
    );
    assert_eq!(play.copy(A, &item, F), None);

    let third = play.pull(A).await;
    assert_eq!(third["through"], third["head"]);
    assert_eq!(play.copy(A, &item, F), Some((b2, json!("b2"))));
}

#[tokio::test]
pub async fn edit_between_restores() {
    let (mut play, item) = with_item().await;
    let first = play.epoch(A);
    play.save();
    play.restore();
    play.reset(A).await;
    let second = play.epoch(A);
    let a1 = play.edit(A, &item, F, None, "a1");
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    play.pull(A).await;
    play.restore();
    play.reset(A).await;
    play.reset(B).await;
    let third = play.epoch(A);
    assert!(first != second && second != third && first != third);
    play.pull(A).await;
    play.pull(B).await;
    assert_eq!(play.head().await, 1);
    assert_eq!(version(&play, &item, F).await, None);
    assert_eq!(play.state(A, &a1), State::Applied);
    assert!(play.settled().await);
}

#[tokio::test]
pub async fn edit_on_equal() {
    let (mut play, item) = with_item().await;
    let b1 = play.edit(B, &item, F, None, "x");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 2)]);
    let a1 = play.edit(A, &item, F, None, "x");
    assert_eq!(play.deliver(A).await, [applied(&a1, 2, &b1)]);
    let held = play.held(&item, F).await.unwrap();
    assert_eq!(
        (held.version, held.number, held.value),
        (b1.clone(), 2, json!("x"))
    );
    assert_eq!(play.head().await, 2);
    assert_eq!(play.version(A, &a1), Some(b1));
    let seen = play.version(A, &a1);
    let a2 = play.edit(A, &item, F, seen.as_deref(), "y");
    assert_eq!(play.deliver(A).await, [wrote(&a2, 3)]);
    assert_eq!(version(&play, &item, F).await, Some(a2));
}

#[tokio::test]
pub async fn purge_behind_own_edit() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, G, None, "a1");
    let b1 = play.edit(B, &item, F, None, "b1");
    play.deliver(B).await;
    let gone = play.purge(A, &item);
    assert_eq!(
        play.deliver(A).await,
        [wrote(&a1, 3), refused(&gone, "conflict")]
    );
    assert_eq!(
        play.held(&item, "purged").await.unwrap().value,
        json!(false)
    );
    assert_eq!(version(&play, &item, F).await, Some(b1));
}

#[tokio::test]
pub async fn late_answer_after_purge() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    play.receive(A, false, true).await;
    play.pull(B).await;
    let gone = play.purge(B, &item);
    assert_eq!(play.deliver(B).await, [wrote(&gone, 3)]);
    play.pull(A).await;
    play.hear(A);
    assert_eq!(play.copy(A, &item, F), None);
    assert_eq!(play.copy(A, &item, "purged"), Some((gone, json!(true))));
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn purge_hides_waiting() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    let gone = play.purge(B, &item);
    assert_eq!(play.deliver(B).await, [wrote(&gone, 2)]);
    play.pull(A).await;
    assert_eq!(play.copy(A, &item, "purged"), Some((gone, json!(true))));
    assert_eq!(play.outbox(A), std::slice::from_ref(&a1));
    assert_eq!(play.deliver(A).await, [refused(&a1, "gone")]);
    assert_eq!(play.state(A, &a1), State::Refused);
}

#[tokio::test]
pub async fn replace() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    let a2 = play.replace(A, &a1, &item, F, "a2");
    assert_eq!(play.outbox(A), std::slice::from_ref(&a2));
    assert_eq!(play.state(A, &a1), State::Replaced);
    assert_eq!(play.deliver(A).await, [wrote(&a2, 2)]);
    assert_eq!(version(&play, &item, F).await, Some(a2));
}

#[tokio::test]
pub async fn aside_yet_applied() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    assert_eq!(play.receive(A, false, false).await, [wrote(&a1, 2)]);
    play.put_aside(A);
    assert_eq!(play.state(A, &a1), State::Aside);
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(play.head().await, 2);
}

#[tokio::test]
pub async fn aside_chain_goes_on() {
    let (mut play, item) = with_item().await;
    let a1 = play.edit(A, &item, F, None, "a1");
    play.send(A);
    play.receive(A, false, false).await;
    let a2 = play.edit(A, &item, F, Some(&a1), "a2");
    play.send(A);
    play.put_aside(A);
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Aside, State::Held)
    );
    assert_eq!(
        play.receive(A, false, false).await,
        [wrote(&a1, 2), wrote(&a2, 3)]
    );
    play.answer_aside(A).await;
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Held)
    );
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &a2), State::Applied);
    play.pull(A).await;
    play.pull(B).await;
    assert!(play.settled().await);
    assert_eq!(version(&play, &item, F).await, Some(a2));
    assert_eq!(play.head().await, 3);
}

#[tokio::test]
pub async fn creation_put_aside() {
    let mut play = Play::new().await;
    let (item, made) = play.create(A, "item", None);
    let a2 = play.edit(A, &item, F, None, "a2");
    play.send(A);
    play.put_aside(A);
    assert_eq!(
        (play.state(A, &made), play.state(A, &a2)),
        (State::Aside, State::Held)
    );
    assert_eq!(
        play.receive(A, false, false).await,
        [wrote(&made, 1), wrote(&a2, 2)]
    );
    play.answer_aside(A).await;
    play.answer_aside(A).await;
    assert_eq!(
        (play.state(A, &made), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    assert_eq!(version(&play, &item, F).await, Some(a2));
    assert_eq!(play.head().await, 2);
}

async fn with_child() -> (Play, String, String) {
    let mut play = Play::new().await;
    let (note, top) = play.born("note", None, json!({})).await;
    (play, note, top)
}

#[tokio::test]
pub async fn replaced_move_waits() {
    let (mut play, note, top) = with_child().await;
    let (item, made) = play.create(A, "item", None);
    let a2 = play.move_to(A, &note, None, Some(&top));
    let a3 = play.replace_move(A, &a2, &note, Some(&item));
    play.send(A);
    play.lose_request(A);
    play.put_aside(A);
    assert_eq!(
        (play.state(A, &made), play.state(A, &a3)),
        (State::Aside, State::Held)
    );
    play.answer_aside(A).await;
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &a3), State::Applied);
    assert_eq!(play.held(&note, "parent").await.unwrap().value, json!(item));
}

#[tokio::test]
pub async fn replaced_move_goes_on() {
    let (mut play, note, top) = with_child().await;
    let (item, made) = play.create(A, "item", None);
    let a2 = play.move_to(A, &note, Some(&item), Some(&top));
    let a3 = play.replace_move(A, &a2, &note, None);
    play.send(A);
    play.lose_request(A);
    play.put_aside(A);
    assert_eq!(play.state(A, &made), State::Aside);
    assert_eq!(play.outbox(A), std::slice::from_ref(&a3));
    assert_eq!(play.deliver(A).await[0]["result"], json!("applied"));
    assert_eq!(play.state(A, &a3), State::Applied);
    assert_eq!(play.held(&item, "purged").await, None);
}

#[tokio::test]
pub async fn held_waits_for_outbox() {
    let (mut play, note, top) = with_child().await;
    let (item, made) = play.create(A, "item", None);
    play.send(A);
    play.lose_request(A);
    let a2 = play.move_to(A, &note, None, Some(&top));
    play.send(A);
    play.lose_request(A);
    let a3 = play.move_to(A, &note, Some(&item), Some(&a2));
    play.put_aside(A);
    assert_eq!(
        [&made, &a2, &a3].map(|id| play.state(A, id)),
        [State::Aside, State::Sent, State::Held]
    );
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &made), State::Applied);
    play.deliver(A).await;
    assert_eq!(play.state(A, &a2), State::Applied);
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &a3), State::Applied);
    assert_eq!(play.held(&note, "parent").await.unwrap().value, json!(item));
}

async fn family(moved: bool, child_first: bool) {
    let (mut play, item) = with_item().await;
    let top = if moved {
        Some(play.born("note", None, json!({})).await)
    } else {
        None
    };
    let gone = play.purge(A, &item);
    let (note, enters) = match &top {
        Some((note, made)) => (note.clone(), play.enter(B, note, &item, Some(made))),
        None => play.create(B, "note", Some(&item)),
    };
    if child_first {
        assert_eq!(play.deliver(B).await[0]["result"], json!("applied"));
        assert_eq!(play.deliver(A).await, [refused(&gone, "conflict")]);
        assert_eq!(play.held(&note, "parent").await.unwrap().value, json!(item));
        assert_eq!(
            play.held(&item, "purged").await.unwrap().value,
            json!(false)
        );
    } else {
        assert_eq!(play.deliver(A).await[0]["result"], json!("applied"));
        assert_eq!(play.deliver(B).await, [refused(&enters, "gone")]);
        assert_eq!(play.held(&item, "purged").await.unwrap().value, json!(true));
        let parent = play.held(&note, "parent").await.map(|held| held.value);
        assert_eq!(parent, moved.then_some(Value::Null));
    }
}

#[tokio::test]
pub async fn purge_then_child_created() {
    family(false, false).await;
}

#[tokio::test]
pub async fn child_then_purge_created() {
    family(false, true).await;
}

#[tokio::test]
pub async fn purge_then_child_moved() {
    family(true, false).await;
}

#[tokio::test]
pub async fn child_then_purge_moved() {
    family(true, true).await;
}

async fn late_answer_after_family_purge(moved: bool) {
    let (mut play, item) = with_item().await;
    let top = if moved {
        Some(play.born("note", None, json!({})).await)
    } else {
        None
    };
    let (note, enters) = match &top {
        Some((note, made)) => (note.clone(), play.enter(A, note, &item, Some(made))),
        None => play.create(A, "note", Some(&item)),
    };
    play.send(A);
    let entered = play.receive(A, false, true).await;
    assert_eq!(entered[0]["result"], json!("applied"));
    play.pull(B).await;
    let gone = play.purge(B, &item);
    let after = play.head().await + 1;
    assert_eq!(play.deliver(B).await, [wrote(&gone, after)]);
    play.pull(A).await;
    play.hear(A);
    assert_eq!(play.state(A, &enters), State::Applied);
    assert_eq!(play.copy(A, &note, "parent"), None);
    for record in [&item, &note] {
        let held = (gone.clone(), json!(true));
        assert_eq!(play.copy(A, record, "purged"), Some(held));
    }
}

#[tokio::test]
pub async fn late_answer_after_family_purge_created() {
    late_answer_after_family_purge(false).await;
}

#[tokio::test]
pub async fn late_answer_after_family_purge_moved() {
    late_answer_after_family_purge(true).await;
}

async fn with_note_inside() -> (Play, String, String, String) {
    let mut play = Play::new().await;
    let (item, _) = play.born("item", None, json!({})).await;
    let (note, made) = play.born("note", Some(&item), json!({})).await;
    (play, item, note, made)
}

#[tokio::test]
pub async fn family_purge() {
    let (mut play, item, note, _) = with_note_inside().await;
    let gone = play.purge(A, &item);
    assert_eq!(play.deliver(A).await, [wrote(&gone, 3)]);
    for record in [&item, &note] {
        let held = play.held(record, "purged").await.unwrap();
        assert_eq!(
            (held.value, held.version, held.number),
            (json!(true), gone.clone(), 3)
        );
    }
    assert_eq!(play.held(&note, "parent").await, None);
    let page = play.pull(B).await;
    assert_eq!(page["changes"].as_array().unwrap().len(), 2);
    assert_eq!(page["through"], json!(3));
    for record in [&item, &note] {
        let held = (gone.clone(), json!(true));
        assert_eq!(play.copy(B, record, "purged"), Some(held));
    }
    assert_eq!(play.copy(B, &note, "parent"), None);
}

#[tokio::test]
pub async fn change_then_family_purge() {
    let (mut play, item, note, _) = with_note_inside().await;
    let gone = play.purge(A, &item);
    let b1 = play.edit(B, &item, F, None, "b1");
    assert_eq!(play.deliver(B).await, [wrote(&b1, 3)]);
    assert_eq!(play.deliver(A).await, [refused(&gone, "conflict")]);
    assert_eq!(play.state(A, &gone), State::Refused);
    for record in [&item, &note] {
        let lives = play.held(record, "purged").await.unwrap().value;
        assert_eq!(lives, json!(false));
    }
    assert_eq!(play.held(&note, "parent").await.unwrap().value, json!(item));
    assert_eq!(version(&play, &item, F).await, Some(b1));
    assert_eq!(play.head().await, 3);
}

#[tokio::test]
pub async fn family_purge_then_change() {
    let (mut play, item, note, _) = with_note_inside().await;
    let gone = play.purge(A, &item);
    let b1 = play.edit(B, &item, F, None, "b1");
    assert_eq!(play.deliver(A).await, [wrote(&gone, 3)]);
    assert_eq!(play.deliver(B).await, [refused(&b1, "gone")]);
    assert_eq!(play.state(B, &b1), State::Refused);
    for record in [&item, &note] {
        let held = play.held(record, "purged").await.unwrap();
        assert_eq!((held.value, held.version), (json!(true), gone.clone()));
    }
    assert_eq!(version(&play, &item, F).await, None);
}

#[tokio::test]
pub async fn child_left_then_family_purge() {
    let (mut play, item, note, made) = with_note_inside().await;
    let gone = play.purge(A, &item);
    let b1 = play.move_to(B, &note, None, Some(&made));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 3)]);
    assert_eq!(play.deliver(A).await, [refused(&gone, "conflict")]);
    for record in [&item, &note] {
        let lives = play.held(record, "purged").await.unwrap().value;
        assert_eq!(lives, json!(false));
    }
    let place = play.held(&note, "parent").await.unwrap();
    assert_eq!((place.value, place.version), (Value::Null, b1));
}

#[tokio::test]
pub async fn last_day() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    let b1 = play.edit(B, &item, F, Some(&start), "y");
    play.at(T + 90 * DAY - 1);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    play.at(T + 90 * DAY);
    assert_eq!(play.deliver(B).await, [refused(&b1, "expired")]);
    assert_eq!(play.state(B, &b1), State::Expired);
}

#[tokio::test]
pub async fn ahead() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.made(T + DAY).edit(A, &item, F, Some(&start), "y");
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    let a2 = play.made(T + DAY + 1).edit(A, &item, F, Some(&a1), "x");
    play.send(A);
    assert_eq!(play.receive(A, false, true).await, [refused(&a2, "early")]);
    play.hear(A);
    assert_eq!(play.state(A, &a2), State::Sent);
    play.at(T + 1);
    play.send(A);
    assert_eq!(play.receive(A, false, false).await, [wrote(&a2, 3)]);
    assert_eq!(version(&play, &item, F).await, Some(a2));
}

#[tokio::test]
pub async fn early_chain() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.made(T + DAY + 1).edit(A, &item, F, Some(&start), "y");
    let a2 = play.edit(A, &item, F, Some(&a1), "x");
    play.send(A);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "early"), refused(&a2, "early")]
    );
    play.hear(A);
    assert_eq!(play.outbox(A).len(), 2);
    assert_eq!(version(&play, &item, F).await, Some(start));
    play.at(T + 1);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2), wrote(&a2, 3)]);
    let held = play.held(&item, F).await.unwrap();
    assert_eq!((held.version, held.value), (a2.clone(), json!("x")));
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
}

async fn forgotten() -> (Play, String, String) {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    assert_eq!(play.lose(A).await, [wrote(&a1, 2)]);
    play.at(T + 91 * DAY);
    (play, item, a1)
}

#[tokio::test]
pub async fn expired_then_feed() {
    let (mut play, _, a1) = forgotten().await;
    assert_eq!(play.deliver(A).await, [refused(&a1, "expired")]);
    assert_eq!(play.state(A, &a1), State::Expired);
    play.pull(A).await;
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(play.head().await, 2);
}

#[tokio::test]
pub async fn feed_then_expired() {
    let (mut play, _, a1) = forgotten().await;
    play.send(A);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "expired")]
    );
    play.pull(A).await;
    assert_eq!(play.state(A, &a1), State::Applied);
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn expired_then_base() {
    let (mut play, item, a1) = forgotten().await;
    play.deliver(A).await;
    assert_eq!(play.state(A, &a1), State::Expired);
    let a2 = play.edit(A, &item, F, Some(&a1), "x");
    assert_eq!(play.deliver(A).await, [wrote(&a2, 3)]);
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    assert_eq!(version(&play, &item, F).await, Some(a2));
}

#[tokio::test]
pub async fn base_then_expired() {
    let (mut play, item, a1) = forgotten().await;
    let a2 = play.edit(A, &item, F, Some(&a1), "x");
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), wrote(&a2, 3)]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
}

#[tokio::test]
pub async fn equal_proves_nothing() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    let a2 = play.edit(A, &item, F, Some(&a1), "x");
    play.at(T + 90 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), refused(&a2, "expired")]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Expired, State::Expired)
    );
    assert_eq!(play.head().await, 1);
}

#[tokio::test]
pub async fn equal_after_expired() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    play.at(T + 60 * DAY);
    let a2 = play.edit(A, &item, F, Some(&a1), "x");
    play.at(T + 90 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), applied(&a2, 1, &start)]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Expired, State::Applied)
    );
    assert_eq!(play.version(A, &a2), Some(start));
    assert_eq!(play.head().await, 1);
}

#[tokio::test]
pub async fn clock_back() {
    let (mut play, _, a1) = forgotten().await;
    assert!(clock() < play.time());
    assert_eq!(play.deliver(A).await, [refused(&a1, "expired")]);
    assert_eq!(play.state(A, &a1), State::Expired);
    assert_eq!(play.head().await, 2);
}

#[tokio::test]
pub async fn restore_loses_decision() {
    let (mut play, item, start) = with_start().await;
    play.save();
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    assert_eq!(play.lose(A).await, [wrote(&a1, 2)]);
    play.restore();
    assert_eq!(play.head().await, 1);
    play.reset(A).await;
    assert_eq!(play.deliver(A).await, [wrote(&a1, 2)]);
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn late_answer() {
    let (mut play, item, start) = with_start().await;
    play.at(T);
    let a1 = play.edit(A, &item, F, Some(&start), "y");
    play.send(A);
    assert_eq!(play.receive(A, true, true).await, [wrote(&a1, 2)]);
    play.at(T + 91 * DAY);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "expired")]
    );
    play.hear_newest(A);
    assert_eq!(play.state(A, &a1), State::Expired);
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn text_after_edit() {
    let (mut play, note) = with_note().await;
    let large = json!({"large": true});
    let b1 = play.write(B, &note, None, &big("x"));
    play.deliver(B).await;
    play.pull(A).await;
    assert_eq!(
        play.copy(A, &note, "text"),
        Some((b1.clone(), large.clone()))
    );
    play.ask_text(A, &note).await;
    let b2 = play.write(B, &note, Some(&b1), &big("y"));
    play.deliver(B).await;
    play.pull(A).await;
    assert!(!play.take_text(A));
    assert_eq!(play.copy(A, &note, "text"), Some((b2.clone(), large)));
    play.ask_text(A, &note).await;
    assert!(play.take_text(A));
    assert_eq!(
        play.copy(A, &note, "text"),
        Some((b2.clone(), json!(big("y"))))
    );
    let a1 = play.write(A, &note, Some(&b2), &big("x"));
    assert_eq!(play.deliver(A).await, [wrote(&a1, 4)]);
}

#[tokio::test]
pub async fn text_after_purge() {
    let (mut play, note) = with_note().await;
    play.write(B, &note, None, &big("x"));
    play.deliver(B).await;
    play.pull(A).await;
    play.ask_text(A, &note).await;
    let gone = play.purge(B, &note);
    assert_eq!(play.deliver(B).await, [wrote(&gone, 3)]);
    play.pull(A).await;
    assert!(!play.take_text(A));
    assert_eq!(play.copy(A, &note, "text"), None);
}

#[tokio::test]
pub async fn text_after_restore() {
    let (mut play, note) = with_note().await;
    play.save();
    play.write(B, &note, None, &big("x"));
    play.deliver(B).await;
    play.pull(A).await;
    play.ask_text(A, &note).await;
    play.restore();
    play.reset(A).await;
    assert!(!play.take_text(A));
    assert_eq!(play.copy(A, &note, "text"), None);
}

#[tokio::test]
pub async fn own_text_stays() {
    let (mut play, note) = with_note().await;
    let a1 = play.write(A, &note, None, &big("x"));
    play.deliver(A).await;
    let page = play.pull(A).await;
    assert_eq!(page["changes"][0]["command"], json!(a1));
    assert_eq!(page["changes"][0]["large"], json!(["text"]));
    assert_eq!(play.copy(A, &note, "text"), Some((a1, json!(big("x")))));
}

const ICE: &str = "tag:ice";
const SNOW: &str = "tag:snow";

async fn with_ice() -> (Play, String, String) {
    let (mut play, item) = with_item().await;
    let on = play.tag(A, &item, "ice", true, None);
    assert_eq!(play.deliver(A).await, [wrote(&on, 2)]);
    play.pull(A).await;
    play.pull(B).await;
    (play, item, on)
}

async fn both_written(play: &Play, item: &str, by: &str, number: i64) {
    for (cell, value) in [(ICE, false), (SNOW, true)] {
        let held = play.held(item, cell).await.unwrap();
        assert_eq!(
            (held.value, held.version, held.number),
            (json!(value), by.to_owned(), number),
            "{cell}"
        );
    }
}

#[tokio::test]
pub async fn rename() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    let page = play.pull(B).await;
    let entries = page["changes"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0]["cells"],
        json!({"tag:ice": false, "tag:snow": true})
    );
    both_written(&play, &item, &a1, 3).await;
    for cell in [ICE, SNOW] {
        let copied = play.copy(B, &item, cell).map(|(version, _)| version);
        assert_eq!(copied, Some(a1.clone()), "{cell}");
    }
    assert_eq!(play.state(A, &a1), State::Applied);
}

#[tokio::test]
pub async fn rename_refused_whole() {
    let cases = [
        (false, false, false),
        (false, true, false),
        (true, false, false),
        (true, false, true),
    ];
    for (pulled, lost, back) in cases {
        let (mut play, item, on) = with_ice().await;
        let (cell, name, first) = if back {
            (ICE, "ice", false)
        } else {
            (SNOW, "snow", true)
        };
        let b1 = play.tag(B, &item, name, first, back.then_some(on.as_str()));
        let b2 = play.tag(B, &item, name, !first, Some(&b1));
        assert_eq!(play.deliver(B).await, [wrote(&b1, 3), wrote(&b2, 4)]);
        if pulled {
            play.pull(A).await;
            assert_eq!(
                play.shown(A, &item, cell),
                Some((b2.clone(), json!(!first)))
            );
        }
        let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
        if lost {
            assert_eq!(play.lose(A).await, [refused(&a1, "conflict")]);
            assert_eq!(play.outbox(A), std::slice::from_ref(&a1));
        }
        let case = format!("pulled {pulled}, lost {lost}, back {back}");
        assert_eq!(play.deliver(A).await, [refused(&a1, "conflict")], "{case}");
        assert_eq!(play.state(A, &a1), State::Refused, "{case}");
        assert_eq!(play.outbox(A), Vec::<String>::new(), "{case}");
        let both = vec![
            (ICE.to_owned(), json!(false)),
            (SNOW.to_owned(), json!(true)),
        ];
        assert_eq!(play.refused(A), [(a1, both)], "{case}");
        let (ice, snow) = if back {
            (Some(b2), None)
        } else {
            (Some(on), Some(b2))
        };
        assert_eq!(version(&play, &item, ICE).await, ice, "{case}");
        assert_eq!(version(&play, &item, SNOW).await, snow, "{case}");
        assert_eq!(play.head().await, 4, "{case}");
    }
}

#[tokio::test]
pub async fn late_removal() {
    let (mut play, item, on) = with_ice().await;
    let b1 = play.tag(B, &item, "snow", true, None);
    assert_eq!(play.deliver(B).await, [wrote(&b1, 3)]);
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 4)]);
    let b2 = play.tag(B, &item, "snow", false, Some(&b1));
    assert_eq!(play.deliver(B).await, [refused(&b2, "conflict")]);
    both_written(&play, &item, &a1, 4).await;
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(play.state(B, &b2), State::Refused);
}

#[tokio::test]
pub async fn rename_twice() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    let b1 = play.rename(B, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    both_written(&play, &item, &b1, 4).await;
    assert_eq!(play.state(B, &b1), State::Applied);
}

#[tokio::test]
pub async fn name_taken_off() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    play.pull(B).await;
    let (seen, _) = play.copy(B, &item, SNOW).expect("the new name in the copy");
    assert_eq!(seen, a1);
    let b1 = play.tag(B, &item, "snow", false, Some(&seen));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    let ice = play.held(&item, ICE).await.unwrap();
    let snow = play.held(&item, SNOW).await.unwrap();
    assert_eq!((ice.value, ice.version), (json!(false), a1.clone()));
    assert_eq!((snow.value, snow.version), (json!(false), b1.clone()));
    let (seen, _) = play.shown(A, &item, SNOW).expect("the new name");
    assert_eq!(seen, a1);
    let a2 = play.tag(A, &item, "snow", false, Some(&seen));
    assert_eq!(play.deliver(A).await, [applied(&a2, 4, &b1)]);
    assert_eq!(play.shown(A, &item, SNOW), Some((b1, json!(false))));
    assert_eq!(play.head().await, 4);
}

#[tokio::test]
pub async fn name_taken_off_after_rewrite() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    play.pull(B).await;
    let b1 = play.tag(B, &item, "snow", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    let b2 = play.tag(B, &item, "snow", false, Some(&b1));
    assert_eq!(play.deliver(B).await, [wrote(&b2, 5)]);
    let ice = play.held(&item, ICE).await.unwrap();
    let snow = play.held(&item, SNOW).await.unwrap();
    assert_eq!((ice.value, ice.version), (json!(false), a1));
    assert_eq!((snow.value, snow.version), (json!(false), b2));
}

fn shows_its_copy(play: &Play, who: usize, item: &str) {
    for cell in [ICE, SNOW] {
        assert_eq!(play.shown(who, item, cell), play.copy(who, item, cell));
    }
}

#[tokio::test]
pub async fn rename_proved_by_new_name() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.lose(A).await, [wrote(&a1, 3)]);
    play.pull(B).await;
    play.add_tags(B, &item, "other", 20).await;
    let b1 = play.tag(B, &item, "ice", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 2004)]);
    for through in [1002, 2002] {
        play.pull(A).await;
        assert_eq!(play.cursor(A), through);
        assert_eq!(play.state(A, &a1), State::Applied);
        assert_eq!(play.shown(A, &item, SNOW), Some((a1.clone(), json!(true))));
        assert_eq!(play.shown(A, &item, ICE), Some((on.clone(), json!(true))));
    }
    let (seen, _) = play.shown(A, &item, ICE).expect("the old name");
    let a2 = play.tag(A, &item, "ice", false, Some(&seen));
    assert_eq!(play.deliver(A).await, [refused(&a2, "conflict")]);
    play.pull(A).await;
    assert_eq!(play.copy(A, &item, ICE), Some((b1, json!(true))));
    shows_its_copy(&play, A, &item);
}

async fn with_lost_rename() -> (Play, String, String, String) {
    let (mut play, item, on) = with_ice().await;
    play.at(T);
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.lose(A).await, [wrote(&a1, 3)]);
    (play, item, on, a1)
}

async fn with_removal_on_lost_rename() -> (Play, String, String, String) {
    let (mut play, item, _, a1) = with_lost_rename().await;
    play.at(T + 60 * DAY);
    let a2 = play.tag(A, &item, "snow", false, Some(&a1));
    play.at(T + 91 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), wrote(&a2, 4)]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    (play, item, a1, a2)
}

#[tokio::test]
pub async fn rename_proved_by_removal() {
    let (mut play, item, a1, a2) = with_removal_on_lost_rename().await;
    assert_eq!(play.cursor(A), 2);
    assert_eq!(play.shown(A, &item, ICE), play.copy(A, &item, ICE));
    assert_eq!(play.shown(A, &item, SNOW), Some((a2.clone(), json!(false))));
    let (seen, _) = play.shown(A, &item, ICE).expect("the old name");
    let a3 = play.tag(A, &item, "ice", false, Some(&seen));
    assert_eq!(play.deliver(A).await, [applied(&a3, 3, &a1)]);
    assert_eq!(play.shown(A, &item, ICE), Some((a1, json!(false))));
    assert_eq!(play.shown(A, &item, SNOW), Some((a2, json!(false))));
}

#[tokio::test]
pub async fn rename_proved_through_removal() {
    let (mut play, item, _, a1) = with_lost_rename().await;
    play.at(T + 30 * DAY);
    let a2 = play.tag(A, &item, "snow", false, Some(&a1));
    assert_eq!(play.lose(A).await, [wrote(&a1, 3), wrote(&a2, 4)]);
    play.at(T + 100 * DAY);
    let a3 = play.tag(A, &item, "snow", true, Some(&a2));
    play.at(T + 121 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [
            refused(&a1, "expired"),
            refused(&a2, "expired"),
            wrote(&a3, 5)
        ]
    );
    for edit in [&a1, &a2, &a3] {
        assert_eq!(play.state(A, edit), State::Applied);
    }
    assert_eq!(play.shown(A, &item, ICE), play.copy(A, &item, ICE));
    assert_eq!(play.shown(A, &item, SNOW), Some((a3, json!(true))));
    play.pull(A).await;
    assert_eq!(play.copy(A, &item, ICE), Some((a1, json!(false))));
    shows_its_copy(&play, A, &item);
}

#[tokio::test]
pub async fn rename_proved_after_both_cells_changed() {
    let (mut play, item, on, a1) = with_lost_rename().await;
    play.pull(B).await;
    let b1 = play.tag(B, &item, "ice", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    play.add_tags(B, &item, "other", 10).await;
    play.at(T + 60 * DAY);
    let a2 = play.tag(A, &item, "snow", false, Some(&a1));
    play.at(T + 91 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), wrote(&a2, 1005)]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    assert_eq!(play.shown(A, &item, ICE), Some((on.clone(), json!(true))));
    assert_eq!(play.shown(A, &item, SNOW), Some((a2.clone(), json!(false))));
    let (seen, _) = play.shown(A, &item, ICE).expect("the old name");
    let a3 = play.tag(A, &item, "ice", false, Some(&seen));
    assert_eq!(play.deliver(A).await, [refused(&a3, "conflict")]);
    play.pull(A).await;
    assert_eq!(play.cursor(A), 1003);
    assert_eq!(play.shown(A, &item, ICE), Some((b1, json!(true))));
    assert_eq!(play.shown(A, &item, SNOW), Some((a2, json!(false))));
    play.pull(A).await;
    assert_eq!(play.cursor(A), 1005);
    shows_its_copy(&play, A, &item);
}

#[tokio::test]
pub async fn rename_unproved_when_new_name_changed() {
    let (mut play, item, on, a1) = with_lost_rename().await;
    play.pull(B).await;
    play.add_tags(B, &item, "other", 10).await;
    let b1 = play.tag(B, &item, "snow", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 1004)]);
    play.at(T + 60 * DAY);
    let a2 = play.tag(A, &item, "snow", false, Some(&a1));
    play.at(T + 91 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), refused(&a2, "conflict")]
    );
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Expired, State::Refused)
    );
    assert_eq!(play.shown(A, &item, ICE), Some((on, json!(true))));
    assert_eq!(play.shown(A, &item, SNOW), None);
    assert_eq!(play.head().await, 1004);
    play.pull(A).await;
    assert_eq!(play.cursor(A), 1002);
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(play.shown(A, &item, ICE), Some((a1, json!(false))));
    assert_eq!(play.shown(A, &item, SNOW), None);
    play.pull(A).await;
    assert_eq!(play.shown(A, &item, SNOW), Some((b1, json!(true))));
    shows_its_copy(&play, A, &item);
}

#[tokio::test]
pub async fn equal_edit_on_the_copy() {
    let (mut play, item, on, a1) = with_lost_rename().await;
    play.pull(B).await;
    let b1 = play.tag(B, &item, "ice", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    play.at(T + 91 * DAY);
    play.send(A);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "expired")]
    );
    let (seen, _) = play.shown(A, &item, SNOW).expect("the new name");
    assert_eq!(seen, a1);
    let a2 = play.tag(A, &item, "snow", false, Some(&seen));
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Expired);
    play.send(A);
    assert_eq!(play.receive(A, false, true).await, [wrote(&a2, 5)]);
    let (seen, _) = play.shown(A, &item, ICE).expect("the old name");
    assert_eq!(seen, on);
    let a3 = play.tag(A, &item, "ice", true, Some(&seen));
    play.hear(A);
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    assert_eq!(play.deliver(A).await, [applied(&a3, 4, &b1)]);
    assert_eq!(play.shown(A, &item, ICE), Some((b1, json!(true))));
}

#[tokio::test]
pub async fn answer_after_whole_page() {
    let (mut play, item, _, a1) = with_lost_rename().await;
    play.pull(B).await;
    let b1 = play.tag(B, &item, "ice", true, Some(&a1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4)]);
    play.at(T + 60 * DAY);
    let a2 = play.tag(A, &item, "snow", false, Some(&a1));
    play.at(T + 91 * DAY);
    play.send(A);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "expired"), wrote(&a2, 5)]
    );
    play.pull(B).await;
    let b2 = play.tag(B, &item, "snow", true, Some(&a2));
    assert_eq!(play.deliver(B).await, [wrote(&b2, 6)]);
    play.pull(A).await;
    assert_eq!(play.cursor(A), 6);
    play.hear(A);
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Applied)
    );
    assert_eq!(play.shown(A, &item, ICE), Some((b1, json!(true))));
    assert_eq!(play.shown(A, &item, SNOW), Some((b2, json!(true))));
    shows_its_copy(&play, A, &item);
}

#[tokio::test]
pub async fn later_edit_in_the_answer() {
    for unrelated in [false, true] {
        let (mut play, item, _, a1) = with_lost_rename().await;
        play.at(T + 60 * DAY);
        let a2 = play.tag(A, &item, "snow", false, Some(&a1));
        assert_eq!(play.lose(A).await, [wrote(&a1, 3), wrote(&a2, 4)]);
        play.pull(B).await;
        let b1 = play.tag(B, &item, "ice", true, Some(&a1));
        assert_eq!(play.deliver(B).await, [wrote(&b1, 5)]);
        play.at(T + 91 * DAY);
        play.read_feed(A).await;
        let mut answer = vec![refused(&a1, "expired"), wrote(&a2, 4)];
        if unrelated {
            let a3 = play.tag(A, &item, "frost", true, None);
            answer.push(wrote(&a3, 6));
        }
        assert_eq!(play.deliver(A).await, answer, "unrelated {unrelated}");
        assert_eq!(
            (play.state(A, &a1), play.state(A, &a2)),
            (State::Applied, State::Applied)
        );
        play.take_page(A);
        assert_eq!(play.cursor(A), 5);
        assert_eq!(
            play.shown(A, &item, ICE),
            Some((b1, json!(true))),
            "unrelated {unrelated}"
        );
        shows_its_copy(&play, A, &item);
    }
}

#[tokio::test]
pub async fn rename_early_then_late() {
    let (mut play, item, on) = with_ice().await;
    play.at(T);
    let a1 = play
        .made(T + 2 * DAY)
        .rename(A, &item, "ice", "snow", Some(&on), None);
    play.send(A);
    assert_eq!(play.receive(A, true, true).await, [refused(&a1, "early")]);
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Sent);
    assert_eq!(play.outbox(A), std::slice::from_ref(&a1));
    assert_eq!(play.shown(A, &item, ICE), Some((a1.clone(), json!(false))));
    assert_eq!(play.shown(A, &item, SNOW), Some((a1.clone(), json!(true))));
    play.at(T + DAY);
    assert_eq!(play.receive(A, true, true).await, [wrote(&a1, 3)]);
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Applied);
    play.at(T + 93 * DAY);
    assert_eq!(
        play.receive(A, false, true).await,
        [refused(&a1, "expired")]
    );
    play.hear(A);
    assert_eq!(play.state(A, &a1), State::Applied);
    assert_eq!(play.shown(A, &item, ICE), Some((a1.clone(), json!(false))));
    both_written(&play, &item, &a1, 3).await;
}

#[tokio::test]
pub async fn equal_edit_after_rename() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    let b1 = play.tag(B, &item, "snow", true, None);
    assert_eq!(play.deliver(B).await, [applied(&b1, 3, &a1)]);
    assert_eq!(play.version(B, &b1), Some(a1.clone()));
    assert_eq!(play.head().await, 3);
    both_written(&play, &item, &a1, 3).await;
}

#[tokio::test]
pub async fn half_rename_under_later_edit() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.tag(A, &item, "snow", true, None);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3)]);
    let b1 = play.rename(B, &item, "ice", "snow", Some(&on), None);
    let b2 = play.tag(B, &item, "ice", true, Some(&b1));
    assert_eq!(play.deliver(B).await, [wrote(&b1, 4), wrote(&b2, 5)]);
    let ice = play.held(&item, ICE).await.unwrap();
    let snow = play.held(&item, SNOW).await.unwrap();
    assert_eq!((ice.value, ice.version, ice.number), (json!(true), b2, 5));
    assert_eq!(
        (snow.value, snow.version, snow.number),
        (json!(true), b1, 4)
    );
}

#[tokio::test]
pub async fn rename_proves_no_base() {
    for third in [false, true] {
        let (mut play, item, on) = with_ice().await;
        play.at(T);
        let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
        let b1 = play.tag(B, &item, "snow", true, None);
        let b2 = play.tag(B, &item, "snow", false, Some(&b1));
        assert_eq!(play.deliver(B).await, [wrote(&b1, 3), wrote(&b2, 4)]);
        play.at(T + 60 * DAY);
        let (to, to_base) = if third {
            ("frost", None)
        } else {
            ("ice", Some(a1.as_str()))
        };
        let a2 = play.rename(A, &item, "snow", to, Some(&a1), to_base);
        play.at(T + 90 * DAY);
        assert_eq!(
            play.deliver(A).await,
            [refused(&a1, "expired"), wrote(&a2, 5)],
            "to {to}"
        );
        assert_eq!(
            (play.state(A, &a1), play.state(A, &a2)),
            (State::Expired, State::Applied),
            "to {to}"
        );
        play.pull(A).await;
        assert_eq!(play.state(A, &a1), State::Expired, "to {to}");
        let ice = play.held(&item, ICE).await.unwrap();
        assert_eq!(ice.value, json!(true), "to {to}");
        assert_ne!(ice.version, a1, "to {to}");
        assert_eq!(
            version(&play, &item, SNOW).await,
            Some(a2.clone()),
            "to {to}"
        );
        if !third {
            for (cell, value) in [(ICE, true), (SNOW, false)] {
                let held = play.held(&item, cell).await.unwrap();
                let found = (held.value, held.version, held.number);
                assert_eq!(found, (json!(value), a2.clone(), 5), "{cell}");
            }
        }
    }
}

#[tokio::test]
pub async fn rename_back_hides_applied() {
    let (mut play, item, on) = with_ice().await;
    play.at(T);
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    assert_eq!(play.lose(A).await, [wrote(&a1, 3)]);
    play.at(T + 60 * DAY);
    let a2 = play.rename(A, &item, "snow", "ice", Some(&a1), Some(&a1));
    play.at(T + 91 * DAY);
    assert_eq!(
        play.deliver(A).await,
        [refused(&a1, "expired"), wrote(&a2, 4)]
    );
    play.pull(A).await;
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Expired, State::Applied)
    );
    for cell in [ICE, SNOW] {
        assert_eq!(version(&play, &item, cell).await, Some(a2.clone()));
    }
}

#[tokio::test]
pub async fn rename_is_not_replaced() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.rename(A, &item, "ice", "snow", Some(&on), None);
    let a2 = play.replace_tag(A, &a1, &item, "ice", true);
    assert_eq!(play.outbox(A), [a1.clone(), a2.clone()]);
    assert_eq!(play.state(A, &a1), State::New);
    assert_eq!(play.deliver(A).await, [wrote(&a1, 3), wrote(&a2, 4)]);
    let ice = play.held(&item, ICE).await.unwrap();
    let snow = play.held(&item, SNOW).await.unwrap();
    assert_eq!((ice.value, ice.version), (json!(true), a2));
    assert_eq!((snow.value, snow.version), (json!(true), a1));
}

#[tokio::test]
pub async fn rename_held_behind_new_name() {
    let (mut play, item, on) = with_ice().await;
    let a1 = play.tag(A, &item, "snow", true, None);
    let a2 = play.rename(A, &item, "ice", "snow", Some(&on), Some(&a1));
    play.send(A);
    play.put_aside(A);
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Aside, State::Held)
    );
    assert_eq!(play.outbox(A), Vec::<String>::new());
    assert_eq!(
        play.receive(A, false, false).await,
        [wrote(&a1, 3), wrote(&a2, 4)]
    );
    play.answer_aside(A).await;
    assert_eq!(
        (play.state(A, &a1), play.state(A, &a2)),
        (State::Applied, State::Held)
    );
    play.answer_aside(A).await;
    assert_eq!(play.state(A, &a2), State::Applied);
    both_written(&play, &item, &a2, 4).await;
}
