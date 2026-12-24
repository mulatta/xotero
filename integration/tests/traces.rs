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
