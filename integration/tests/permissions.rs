use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::Response;
use crate::support::files::{ask, attach, attachment, digest, finish, uploaded, Upload};
use crate::support::ids::ApiToken;
use crate::support::play::{restore, save};
use crate::support::scene::{Scene, CAROL};
use crate::support::seed::{BOB, GROUP, GROUP_LIBRARY};
use crate::support::sync::{
    create, id, id_at, pin, purge, refused, trash, with_item, wrote, Desk, DAY, PINNED,
};

const FILE: &[u8] = b"the bytes of the file on the shelf";
const WORD: &str = "quokka";
const UNKNOWN: &str = "0193a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const NO_DIGEST: &str = "0000000000000000000000000000000000000000000000000000000000000000";

static FILES: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Yes,
    Hidden,
    Denied,
    Refused(u16),
}

use Verdict::{Denied, Hidden, Refused, Yes};

fn one(answers: &[&str]) -> Verdict {
    let distinct: BTreeSet<&str> = answers.iter().copied().collect();
    assert_eq!(
        distinct.len(),
        1,
        "the routes of one cell differ: {answers:?}"
    );
    match answers[0] {
        "yes" => Yes,
        "hidden" => Hidden,
        "denied" => Denied,
        other => panic!("{other} is no verdict"),
    }
}

fn status(response: &Response) -> &'static str {
    match response.status.as_u16() {
        200 | 204 => "yes",
        404 => "hidden",
        403 if response.json() == json!({"code": "denied"}) => "denied",
        _ => panic!("{response:?}"),
    }
}

async fn outcome(desk: &Desk, command: Value) -> &'static str {
    let response = desk.post(&[command]).await;
    if response.status == StatusCode::NOT_FOUND {
        return "hidden";
    }
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let answered = response.json();
    match answered["outcomes"][0]["result"].as_str() {
        Some("applied") => "yes",
        Some("denied") => "denied",
        _ => panic!("{answered}"),
    }
}

struct Shelf {
    item: String,
    note: String,
    attachment: String,
}

async fn text_of(desk: &Desk, attachment: &str, bytes: &[u8]) -> Response {
    let path = format!("files/{attachment}/text?sha256={}", digest(bytes));
    desk.request(Method::PUT, &path)
        .bytes(format!("a {WORD} in the text").into_bytes())
        .send()
        .await
}

async fn shelf(owner: &Desk) -> Shelf {
    let (item, _) = with_item(owner, json!({"title": "A title"})).await;
    let note = id();
    let text = json!({"text": "<p>A note</p>"});
    assert_eq!(
        outcome(owner, create(&id(), "note", &note, None, text)).await,
        "yes"
    );
    let attachment = attachment(owner).await;
    uploaded(owner, FILE).await;
    let attached = attach(owner, &attachment, FILE, None).await;
    assert_eq!(attached["result"], json!("applied"), "{attached}");
    let stored = text_of(owner, &attachment, FILE).await;
    assert_eq!(stored.status, StatusCode::NO_CONTENT, "{stored:?}");
    Shelf {
        item,
        note,
        attachment,
    }
}

async fn reads_records(desk: &Desk, shelf: &Shelf) -> Verdict {
    let changes = desk
        .get(&format!("changes?epoch={}&after=0", desk.epoch))
        .await;
    let note = desk.get(&format!("notes/{}/text", shelf.note)).await;
    let export = desk
        .request(Method::POST, "export")
        .json(&json!({"records": [shelf.item], "format": "ris"}))
        .send()
        .await;
    let listed = if desk.listed().await { "yes" } else { "hidden" };
    one(&[status(&changes), status(&note), status(&export), listed])
}

async fn reads_files(desk: &Desk, shelf: &Shelf) -> Verdict {
    let file = desk.get(&format!("files/{}", shelf.attachment)).await;
    let search = desk.get(&format!("search?q={WORD}")).await;
    if search.status == StatusCode::OK {
        assert_eq!(
            search.json(),
            json!({"attachments": [shelf.attachment], "more": false})
        );
    }
    one(&[status(&file), status(&search)])
}

async fn changes_records(desk: &Desk, shelf: &Shelf) -> Verdict {
    let item = id();
    let created = outcome(desk, create(&id(), "item", &item, None, json!({}))).await;
    let (target, cells) = match created {
        "yes" => (item.as_str(), digest_of(desk, &item).await),
        _ => (shelf.item.as_str(), NO_DIGEST.to_owned()),
    };
    let renamed = json!({"id": id(), "type": "item.retag", "item": target, "tag": "ice", "to": "snow", "base": null, "to_base": null});
    let renamed = outcome(desk, renamed).await;
    let (from, to) = (format!("ice {item}"), format!("snow {item}"));
    let recoloured = json!({"id": id(), "type": "tag.recolor", "tag": from, "to": to, "color": "#ff8800", "base": null, "to_base": null});
    let recoloured = outcome(desk, recoloured).await;
    let trashed = outcome(desk, trash(&id(), target, true, None)).await;
    let cells = match trashed {
        "yes" => digest_of(desk, target).await,
        _ => cells,
    };
    let purged = outcome(desk, purge(&id(), target, &cells)).await;
    one(&[created, renamed, recoloured, trashed, purged])
}

async fn digest_of(desk: &Desk, record: &str) -> String {
    crate::support::sync::digest(&desk.cells().await, record)
}

async fn changes_files(desk: &Desk, shelf: &Shelf) -> Verdict {
    let bytes = format!("file {}", FILES.fetch_add(1, Ordering::Relaxed)).into_bytes();
    let asked = ask(desk, &bytes).await;
    let finished = if asked.status == StatusCode::OK {
        let upload = Upload::of(&asked.json());
        assert_eq!(upload.post(&bytes).await, StatusCode::CREATED);
        finish(desk, &upload.id).await
    } else {
        finish(desk, UNKNOWN).await
    };
    let base = match asked.status {
        StatusCode::NOT_FOUND => None,
        _ => desk.cell(&shelf.attachment, "file").await,
    };
    let base = base.as_ref().map(|held| held.version.as_str());
    let command = crate::support::files::set_file(&id(), &shelf.attachment, &bytes, base);
    let attached = outcome(desk, command).await;
    let text = text_of(desk, &shelf.attachment, &bytes).await;
    one(&[status(&asked), status(&finished), attached, status(&text)])
}

fn group_verdict(answers: &[Response]) -> Verdict {
    let statuses: BTreeSet<u16> = answers
        .iter()
        .map(|response| response.status.as_u16())
        .collect();
    assert_eq!(statuses.len(), 1, "{answers:?}");
    match statuses.first() {
        Some(204) => Yes,
        Some(status) => Refused(*status),
        None => panic!("no request was sent"),
    }
}

async fn group_request(
    scene: &Scene,
    who: &ApiToken,
    method: Method,
    rest: &str,
    body: Option<Value>,
) -> Response {
    let request = scene
        .api
        .request(method, &format!("/v1/groups/{GROUP}{rest}"))
        .bearer(who)
        .header("If-Match", &scene.version().await);
    match body {
        Some(body) => request.json(&body).send().await,
        None => request.send().await,
    }
}

async fn changes_the_group(scene: &Scene, who: &ApiToken) -> Verdict {
    let mut answers = Vec::new();
    for body in [
        json!({"name": "Another name"}),
        json!({"description": "Another description"}),
        json!({"libraryEditing": "members", "fileEditing": "members"}),
    ] {
        answers.push(group_request(scene, who, Method::PATCH, "", Some(body)).await);
    }
    group_verdict(&answers)
}

async fn manages_the_group(scene: &Scene, who: &ApiToken, deletes: &ApiToken) -> Verdict {
    let carol = format!("/members/{CAROL}");
    let mut answers = Vec::new();
    for (method, rest, body) in [
        (Method::PUT, carol.as_str(), Some(json!({"role": "member"}))),
        (Method::PUT, carol.as_str(), Some(json!({"role": "admin"}))),
        (Method::DELETE, carol.as_str(), None),
        (Method::POST, "/owner", Some(json!({"ownerUserID": BOB}))),
    ] {
        answers.push(group_request(scene, who, method, rest, body).await);
    }
    answers.push(group_request(scene, deletes, Method::DELETE, "", None).await);
    group_verdict(&answers)
}

async fn lists_the_members(scene: &Scene, who: &ApiToken) -> Verdict {
    one(&[status(
        &group_request(scene, who, Method::GET, "/members", None).await,
    )])
}

async fn leaves(scene: &Scene, who: &ApiToken, user: &str) -> Verdict {
    let own = format!("/members/{user}");
    group_verdict(&[group_request(scene, who, Method::DELETE, &own, None).await])
}

async fn looks_up_and_converts(scene: &Scene, who: &ApiToken) -> Verdict {
    let lookup = scene
        .api
        .post("/v1/lookup")
        .bearer(who)
        .json(&json!({"identifier": "10.1234/example.5678"}))
        .send()
        .await;
    let convert = scene
        .api
        .post("/v1/convert")
        .bearer(who)
        .bytes(b"TY  - JOUR\nER  - \n".to_vec())
        .send()
        .await;
    one(&[status(&lookup), status(&convert)])
}

struct Group {
    scene: Scene,
    shelf: Shelf,
}

async fn group() -> Group {
    let scene = Scene::new().await;
    let shelf = shelf(&scene.desk(&scene.alice, GROUP_LIBRARY).await).await;
    Group { scene, shelf }
}

impl Group {
    async fn desk(&self, who: &ApiToken) -> Desk {
        self.scene.desk(who, GROUP_LIBRARY).await
    }
}

struct Own {
    scene: Scene,
    shelf: Shelf,
}

async fn own() -> Own {
    let scene = Scene::new().await;
    let shelf = shelf(&scene.desk(&scene.alice, &scene.own).await).await;
    Own { scene, shelf }
}

impl Own {
    async fn desk(&self, who: &ApiToken) -> Desk {
        self.scene.desk(who, &self.scene.own).await
    }

    async fn key(&self, name: &str, write: bool, files: bool) -> Desk {
        let owner = self.scene.server.owner();
        let key = self
            .scene
            .key(owner, name, &[(self.scene.own.as_str(), write, files)]);
        self.desk(&key).await
    }
}

#[tokio::test]
pub async fn the_owner_of_a_library_reads_its_records() {
    let own = own().await;
    let desk = own.desk(&own.scene.alice).await;
    assert_eq!(reads_records(&desk, &own.shelf).await, Yes);
}

#[tokio::test]
pub async fn the_owner_of_a_group_reads_its_records() {
    let group = group().await;
    let desk = group.desk(&group.scene.alice).await;
    assert_eq!(reads_records(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_admin_of_a_group_reads_its_records() {
    let group = group().await;
    group.scene.bob_is("admin");
    let desk = group.desk(&group.scene.bob).await;
    assert_eq!(reads_records(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn a_member_reads_the_records_also_when_only_admins_edit() {
    let group = group().await;
    group.scene.rules("admins", "none");
    let desk = group.desk(&group.scene.bob).await;
    assert_eq!(reads_records(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_account_outside_a_group_reads_none_of_its_records() {
    let group = group().await;
    let desk = group.desk(&group.scene.carol).await;
    assert_eq!(reads_records(&desk, &group.shelf).await, Hidden);
}

#[tokio::test]
pub async fn a_key_reads_the_records_of_a_library_that_it_names() {
    let own = own().await;
    let naming = own.key("Naming", false, false).await;
    assert_eq!(reads_records(&naming, &own.shelf).await, Yes);
    let owner = own.scene.server.owner();
    let elsewhere = own
        .scene
        .key(owner, "Elsewhere", &[(GROUP_LIBRARY, true, true)]);
    let elsewhere = own.desk(&elsewhere).await;
    assert_eq!(reads_records(&elsewhere, &own.shelf).await, Hidden);
}

#[tokio::test]
pub async fn the_owner_of_a_library_reads_its_files() {
    let own = own().await;
    let desk = own.desk(&own.scene.alice).await;
    assert_eq!(reads_files(&desk, &own.shelf).await, Yes);
}

#[tokio::test]
pub async fn the_owner_of_a_group_reads_its_files_also_when_files_are_off() {
    let group = group().await;
    group.scene.rules("members", "none");
    let desk = group.desk(&group.scene.alice).await;
    assert_eq!(reads_files(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_admin_of_a_group_reads_its_files() {
    let group = group().await;
    group.scene.bob_is("admin");
    let desk = group.desk(&group.scene.bob).await;
    assert_eq!(reads_files(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn a_member_reads_the_files_also_when_members_change_none() {
    let group = group().await;
    group.scene.rules("admins", "admins");
    let desk = group.desk(&group.scene.bob).await;
    assert_eq!(reads_files(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_account_outside_a_group_reads_none_of_its_files() {
    let group = group().await;
    let desk = group.desk(&group.scene.carol).await;
    assert_eq!(reads_files(&desk, &group.shelf).await, Hidden);
}

#[tokio::test]
pub async fn a_key_reads_files_only_with_its_flag_files() {
    let own = own().await;
    let with = own.key("With", false, true).await;
    assert_eq!(reads_files(&with, &own.shelf).await, Yes);
    let without = own.key("Without", true, false).await;
    assert_eq!(reads_files(&without, &own.shelf).await, Denied);
    assert_eq!(reads_records(&without, &own.shelf).await, Yes);
}

#[tokio::test]
pub async fn the_owner_of_a_library_changes_its_records() {
    let own = own().await;
    let desk = own.desk(&own.scene.alice).await;
    assert_eq!(changes_records(&desk, &own.shelf).await, Yes);
}

#[tokio::test]
pub async fn the_owner_of_a_group_changes_its_records_whatever_the_rules() {
    let group = group().await;
    group.scene.rules("admins", "none");
    let desk = group.desk(&group.scene.alice).await;
    assert_eq!(changes_records(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_admin_of_a_group_changes_its_records_whatever_the_rules() {
    let group = group().await;
    group.scene.rules("admins", "none");
    group.scene.bob_is("admin");
    let desk = group.desk(&group.scene.bob).await;
    assert_eq!(changes_records(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn a_member_changes_records_only_if_members_may_edit() {
    let group = group().await;
    let desk = group.desk(&group.scene.bob).await;
    group.scene.rules("members", "none");
    assert_eq!(changes_records(&desk, &group.shelf).await, Yes);
    group.scene.rules("admins", "members");
    assert_eq!(changes_records(&desk, &group.shelf).await, Denied);
}

#[tokio::test]
pub async fn an_account_outside_a_group_changes_none_of_its_records() {
    let group = group().await;
    group.scene.rules("members", "members");
    let desk = group.desk(&group.scene.carol).await;
    assert_eq!(changes_records(&desk, &group.shelf).await, Hidden);
}

#[tokio::test]
pub async fn a_key_changes_records_only_with_its_flag_write() {
    let own = own().await;
    let with = own.key("With", true, false).await;
    assert_eq!(changes_records(&with, &own.shelf).await, Yes);
    let without = own.key("Without", false, true).await;
    assert_eq!(changes_records(&without, &own.shelf).await, Denied);
}

#[tokio::test]
pub async fn the_owner_of_a_library_changes_its_files() {
    let own = own().await;
    let desk = own.desk(&own.scene.alice).await;
    assert_eq!(changes_files(&desk, &own.shelf).await, Yes);
}

#[tokio::test]
pub async fn the_owner_of_a_group_changes_its_files_unless_files_are_off() {
    let group = group().await;
    let desk = group.desk(&group.scene.alice).await;
    for rule in ["admins", "members"] {
        group.scene.rules("admins", rule);
        assert_eq!(changes_files(&desk, &group.shelf).await, Yes, "{rule}");
    }
    group.scene.rules("members", "none");
    assert_eq!(changes_files(&desk, &group.shelf).await, Denied);
}

#[tokio::test]
pub async fn an_admin_of_a_group_changes_its_files_unless_files_are_off() {
    let group = group().await;
    group.scene.bob_is("admin");
    let desk = group.desk(&group.scene.bob).await;
    for rule in ["admins", "members"] {
        group.scene.rules("admins", rule);
        assert_eq!(changes_files(&desk, &group.shelf).await, Yes, "{rule}");
    }
    group.scene.rules("members", "none");
    assert_eq!(changes_files(&desk, &group.shelf).await, Denied);
}

#[tokio::test]
pub async fn a_member_changes_files_only_if_members_may_change_files() {
    let group = group().await;
    let desk = group.desk(&group.scene.bob).await;
    group.scene.rules("members", "members");
    assert_eq!(changes_files(&desk, &group.shelf).await, Yes);
    for (records, files) in [
        ("members", "admins"),
        ("members", "none"),
        ("admins", "members"),
    ] {
        group.scene.rules(records, files);
        assert_eq!(
            changes_files(&desk, &group.shelf).await,
            Denied,
            "{records} {files}"
        );
    }
}

#[tokio::test]
pub async fn an_account_outside_a_group_changes_none_of_its_files() {
    let group = group().await;
    group.scene.rules("members", "members");
    let desk = group.desk(&group.scene.carol).await;
    assert_eq!(changes_files(&desk, &group.shelf).await, Hidden);
}

#[tokio::test]
pub async fn a_key_changes_files_only_with_write_and_files() {
    let own = own().await;
    let both = own.key("Both", true, true).await;
    assert_eq!(changes_files(&both, &own.shelf).await, Yes);
    let writes = own.key("Writes", true, false).await;
    assert_eq!(changes_files(&writes, &own.shelf).await, Denied);
    let files = own.key("Files", false, true).await;
    assert_eq!(changes_files(&files, &own.shelf).await, Denied);
}

#[tokio::test]
pub async fn the_owner_changes_name_description_and_editing_rules() {
    let scene = Scene::new().await;
    assert_eq!(changes_the_group(&scene, &scene.alice).await, Yes);
    assert_eq!(
        scene.server.sql(&format!(
            "select name, description, library_editing, file_editing \
             from groups where id = '{GROUP}'"
        )),
        "Another name|Another description|members|members"
    );
}

#[tokio::test]
pub async fn an_admin_changes_name_description_and_editing_rules() {
    let scene = Scene::new().await;
    scene.bob_is("admin");
    assert_eq!(changes_the_group(&scene, &scene.bob).await, Yes);
}

#[tokio::test]
pub async fn a_member_changes_neither_name_nor_rules() {
    let scene = Scene::new().await;
    assert_eq!(changes_the_group(&scene, &scene.bob).await, Refused(403));
}

#[tokio::test]
pub async fn an_account_outside_a_group_changes_neither_name_nor_rules() {
    let scene = Scene::new().await;
    assert_eq!(changes_the_group(&scene, &scene.carol).await, Refused(403));
}

#[tokio::test]
pub async fn a_key_changes_neither_name_nor_rules() {
    let scene = Scene::new().await;
    let key = &scene.keys.owner.token;
    assert_eq!(changes_the_group(&scene, key).await, Refused(403));
}

#[tokio::test]
pub async fn the_owner_adds_promotes_and_removes_members_hands_over_and_deletes() {
    let scene = Scene::new().await;
    assert_eq!(
        manages_the_group(&scene, &scene.alice, &scene.bob).await,
        Yes
    );
    assert_eq!(scene.server.sql("select count(*) from groups"), "0");
}

#[tokio::test]
pub async fn an_admin_manages_no_member_and_neither_deletes_nor_hands_over() {
    let scene = Scene::new().await;
    scene.bob_is("admin");
    let bob = &scene.bob;
    assert_eq!(manages_the_group(&scene, bob, bob).await, Refused(403));
}

#[tokio::test]
pub async fn a_member_manages_no_member_and_neither_deletes_nor_hands_over() {
    let scene = Scene::new().await;
    let bob = &scene.bob;
    assert_eq!(manages_the_group(&scene, bob, bob).await, Refused(403));
}

#[tokio::test]
pub async fn an_account_outside_a_group_manages_nothing_of_it() {
    let scene = Scene::new().await;
    let carol = &scene.carol;
    assert_eq!(manages_the_group(&scene, carol, carol).await, Refused(403));
}

#[tokio::test]
pub async fn a_key_manages_nothing_of_a_group() {
    let scene = Scene::new().await;
    let key = &scene.keys.owner.token;
    assert_eq!(manages_the_group(&scene, key, key).await, Refused(403));
    assert_eq!(
        scene.server.sql(&format!(
            "select owner_user_id = '{}' from groups where id = '{GROUP}'",
            scene.server.owner()
        )),
        "t"
    );
}

#[tokio::test]
pub async fn the_owner_lists_the_members() {
    let scene = Scene::new().await;
    assert_eq!(lists_the_members(&scene, &scene.alice).await, Yes);
}

#[tokio::test]
pub async fn an_admin_lists_the_members() {
    let scene = Scene::new().await;
    scene.bob_is("admin");
    assert_eq!(lists_the_members(&scene, &scene.bob).await, Yes);
}

#[tokio::test]
pub async fn a_member_lists_the_members_whatever_the_rules() {
    let scene = Scene::new().await;
    scene.rules("admins", "none");
    assert_eq!(lists_the_members(&scene, &scene.bob).await, Yes);
}

#[tokio::test]
pub async fn an_account_outside_a_group_lists_none_of_its_members() {
    let scene = Scene::new().await;
    assert_eq!(lists_the_members(&scene, &scene.carol).await, Hidden);
}

#[tokio::test]
pub async fn a_key_lists_no_members() {
    let scene = Scene::new().await;
    let key = &scene.keys.owner.token;
    assert_eq!(lists_the_members(&scene, key).await, Denied);
}

#[tokio::test]
pub async fn the_owner_leaves_only_after_handing_over() {
    let scene = Scene::new().await;
    let owner = scene.server.owner().to_owned();
    assert_eq!(leaves(&scene, &scene.alice, &owner).await, Refused(409));
    let handed = json!({"ownerUserID": BOB});
    let handed = group_request(&scene, &scene.alice, Method::POST, "/owner", Some(handed));
    assert_eq!(handed.await.status, StatusCode::NO_CONTENT);
    let version = scene.server.sql(&format!(
        "select '\"' || version || '\"' from groups where id = '{GROUP}'"
    ));
    let left = scene
        .api
        .delete(&format!("/v1/groups/{GROUP}/members/{owner}"))
        .bearer(&scene.alice)
        .header("If-Match", &version)
        .send()
        .await;
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
}

#[tokio::test]
pub async fn an_admin_leaves() {
    let scene = Scene::new().await;
    scene.bob_is("admin");
    assert_eq!(leaves(&scene, &scene.bob, BOB).await, Yes);
}

#[tokio::test]
pub async fn a_member_leaves() {
    let scene = Scene::new().await;
    assert_eq!(leaves(&scene, &scene.bob, BOB).await, Yes);
}

#[tokio::test]
pub async fn an_account_outside_a_group_leaves_nothing() {
    let scene = Scene::new().await;
    assert_eq!(leaves(&scene, &scene.carol, CAROL).await, Refused(403));
}

#[tokio::test]
pub async fn a_key_does_not_leave_a_group() {
    let scene = Scene::new().await;
    let key = &scene.keys.bob_full.token;
    assert_eq!(leaves(&scene, key, BOB).await, Refused(403));
}

#[tokio::test]
pub async fn any_signed_in_account_looks_up_and_converts() {
    let scene = Scene::new().await;
    for who in [&scene.alice, &scene.bob, &scene.carol] {
        assert_eq!(looks_up_and_converts(&scene, who).await, Yes);
    }
}

#[tokio::test]
pub async fn a_key_neither_looks_up_nor_converts() {
    let scene = Scene::new().await;
    let key = &scene.keys.owner.token;
    assert_eq!(looks_up_and_converts(&scene, key).await, Denied);
}

#[tokio::test]
pub async fn a_key_never_has_more_than_its_owner() {
    let group = group().await;
    let key = &group.scene.keys.bob_full.token;
    let desk = group.desk(key).await;
    group.scene.rules("admins", "admins");
    assert_eq!(changes_records(&desk, &group.shelf).await, Denied);
    assert_eq!(changes_files(&desk, &group.shelf).await, Denied);
    group.scene.rules("members", "members");
    assert_eq!(changes_records(&desk, &group.shelf).await, Yes);
    assert_eq!(changes_files(&desk, &group.shelf).await, Yes);
}

#[tokio::test]
pub async fn an_instance_administrator_manages_a_group_and_reads_no_library_without_a_membership() {
    let group = group().await;
    let scene = &group.scene;
    let made = scene
        .api
        .post("/v1/groups")
        .bearer(&scene.bob)
        .json(&json!({"groupID": id(), "name": "Of Bob alone"}))
        .send()
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{made:?}");
    let made = made.json();
    let (other, library) = (
        made["groupID"].as_str().expect("the group"),
        made["libraryID"].as_str().expect("its library"),
    );
    let path = format!("/v1/admin/groups/{other}");
    let read = scene.api.get(&path).bearer(&scene.alice).send().await;
    let renamed = scene
        .api
        .request(Method::PATCH, &path)
        .bearer(&scene.alice)
        .header("If-Match", read.single("ETag").expect("its version"))
        .json(&json!({"name": "Renamed by the administrator"}))
        .send()
        .await;
    assert_eq!(renamed.status, StatusCode::NO_CONTENT, "{renamed:?}");
    let desk = scene.desk(&scene.alice, library).await;
    assert_eq!(reads_records(&desk, &group.shelf).await, Hidden);
    assert_eq!(reads_files(&desk, &group.shelf).await, Hidden);
    assert_eq!(changes_records(&desk, &group.shelf).await, Hidden);
}

const T: i64 = PINNED;

struct Denial {
    scene: Scene,
    desk: Desk,
    command: Value,
    id: String,
}

async fn denial(before: impl FnOnce(&Scene)) -> Denial {
    let scene = Scene::new().await;
    scene.rules("admins", "admins");
    scene.bob_is("admin");
    let desk = scene.desk(&scene.bob, GROUP_LIBRARY).await;
    pin(&scene.server, GROUP_LIBRARY, T);
    let (item, made) = (id(), id_at(T));
    assert_eq!(
        outcome(&desk, create(&made, "item", &item, None, json!({}))).await,
        "yes"
    );
    before(&scene);
    scene.bob_is("member");
    let id = id_at(T);
    let command = trash(&id, &item, true, None);
    assert_eq!(desk.one(command.clone()).await, refused(&id, "denied"));
    Denial {
        scene,
        desk,
        command,
        id,
    }
}

#[tokio::test]
pub async fn a_denied_command_stays_denied_when_it_is_sent_again_after_the_role_came_back() {
    let Denial {
        scene,
        desk,
        command,
        id,
    } = denial(|_| ()).await;
    scene.bob_is("admin");
    assert_eq!(desk.one(command.clone()).await, refused(&id, "denied"));
    assert_eq!(desk.head().await, 1);
    let mut anew = command;
    let fresh = id_at(T);
    anew["id"] = json!(fresh);
    assert_eq!(desk.one(anew).await, wrote(&fresh, 2));
}

#[tokio::test]
pub async fn a_denied_command_is_expired_once_the_server_has_forgotten_it() {
    let Denial {
        scene,
        desk,
        command,
        id,
    } = denial(|_| ()).await;
    scene.bob_is("admin");
    pin(&scene.server, GROUP_LIBRARY, T + 91 * DAY - 1);
    assert_eq!(desk.one(command.clone()).await, refused(&id, "denied"));
    pin(&scene.server, GROUP_LIBRARY, T + 91 * DAY);
    assert_eq!(desk.one(command).await, refused(&id, "expired"));
    assert_eq!(desk.head().await, 1);
}

#[tokio::test]
pub async fn after_a_restore_a_denied_command_is_decided_anew() {
    let Denial {
        scene,
        desk,
        command,
        id,
    } = denial(|scene| save(&scene.server)).await;
    restore(&scene.server);
    scene.bob_is("admin");
    let old_epoch = desk.post(std::slice::from_ref(&command)).await;
    assert_eq!(old_epoch.status, StatusCode::CONFLICT, "{old_epoch:?}");
    let desk = desk.fresh(&scene.server).await;
    assert_eq!(desk.one(command).await, wrote(&id, 2));
}

type Cell = (&'static str, &'static str, &'static str, &'static [fn()]);

const RECORDS: &str = "Read records, notes, changes, export";
const FILES_READ: &str = "Read files and their text, search in it";
const CHANGES: &str = "Change records, trash and purge";
const FILES_CHANGED: &str = "Change files and their text";
const RULES: &str = "Change name, description and editing rules";
const MEMBERS: &str = "Add, remove and promote members, delete, hand over";
const NAMES: &str = "List the members with their names and roles";
const LEAVE: &str = "Leave the group";
const LOOKUP: &str = "Lookup and conversion";

const OWN: &str = "Own library";
const OWNER: &str = "Group: owner";
const ADMIN: &str = "Group: admin";
const MEMBER: &str = "Group: member";
const OUTSIDE: &str = "Not a member";
const KEY: &str = "API key";

pub const CELLS: &[Cell] = &[
    (
        RECORDS,
        OWN,
        "Yes",
        &[the_owner_of_a_library_reads_its_records],
    ),
    (
        RECORDS,
        OWNER,
        "Yes",
        &[the_owner_of_a_group_reads_its_records],
    ),
    (
        RECORDS,
        ADMIN,
        "Yes",
        &[an_admin_of_a_group_reads_its_records],
    ),
    (
        RECORDS,
        MEMBER,
        "Yes",
        &[a_member_reads_the_records_also_when_only_admins_edit],
    ),
    (
        RECORDS,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_reads_none_of_its_records],
    ),
    (
        RECORDS,
        KEY,
        "If it names the library",
        &[a_key_reads_the_records_of_a_library_that_it_names],
    ),
    (
        FILES_READ,
        OWN,
        "Yes",
        &[the_owner_of_a_library_reads_its_files],
    ),
    (
        FILES_READ,
        OWNER,
        "Yes",
        &[the_owner_of_a_group_reads_its_files_also_when_files_are_off],
    ),
    (
        FILES_READ,
        ADMIN,
        "Yes",
        &[an_admin_of_a_group_reads_its_files],
    ),
    (
        FILES_READ,
        MEMBER,
        "Yes",
        &[a_member_reads_the_files_also_when_members_change_none],
    ),
    (
        FILES_READ,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_reads_none_of_its_files],
    ),
    (
        FILES_READ,
        KEY,
        "If it also has files",
        &[a_key_reads_files_only_with_its_flag_files],
    ),
    (
        CHANGES,
        OWN,
        "Yes",
        &[the_owner_of_a_library_changes_its_records],
    ),
    (
        CHANGES,
        OWNER,
        "Yes",
        &[the_owner_of_a_group_changes_its_records_whatever_the_rules],
    ),
    (
        CHANGES,
        ADMIN,
        "Yes",
        &[an_admin_of_a_group_changes_its_records_whatever_the_rules],
    ),
    (
        CHANGES,
        MEMBER,
        "If members may edit",
        &[a_member_changes_records_only_if_members_may_edit],
    ),
    (
        CHANGES,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_changes_none_of_its_records],
    ),
    (
        CHANGES,
        KEY,
        "If it also may write",
        &[a_key_changes_records_only_with_its_flag_write],
    ),
    (
        FILES_CHANGED,
        OWN,
        "Yes",
        &[the_owner_of_a_library_changes_its_files],
    ),
    (
        FILES_CHANGED,
        OWNER,
        "Unless files are off",
        &[the_owner_of_a_group_changes_its_files_unless_files_are_off],
    ),
    (
        FILES_CHANGED,
        ADMIN,
        "Unless files are off",
        &[an_admin_of_a_group_changes_its_files_unless_files_are_off],
    ),
    (
        FILES_CHANGED,
        MEMBER,
        "If members may change files",
        &[a_member_changes_files_only_if_members_may_change_files],
    ),
    (
        FILES_CHANGED,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_changes_none_of_its_files],
    ),
    (
        FILES_CHANGED,
        KEY,
        "If it has write and files",
        &[a_key_changes_files_only_with_write_and_files],
    ),
    (
        RULES,
        OWNER,
        "Yes",
        &[the_owner_changes_name_description_and_editing_rules],
    ),
    (
        RULES,
        ADMIN,
        "Yes",
        &[an_admin_changes_name_description_and_editing_rules],
    ),
    (
        RULES,
        MEMBER,
        "No",
        &[a_member_changes_neither_name_nor_rules],
    ),
    (
        RULES,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_changes_neither_name_nor_rules],
    ),
    (RULES, KEY, "No", &[a_key_changes_neither_name_nor_rules]),
    (
        MEMBERS,
        OWNER,
        "Yes",
        &[the_owner_adds_promotes_and_removes_members_hands_over_and_deletes],
    ),
    (
        MEMBERS,
        ADMIN,
        "No",
        &[an_admin_manages_no_member_and_neither_deletes_nor_hands_over],
    ),
    (
        MEMBERS,
        MEMBER,
        "No",
        &[a_member_manages_no_member_and_neither_deletes_nor_hands_over],
    ),
    (
        MEMBERS,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_manages_nothing_of_it],
    ),
    (MEMBERS, KEY, "No", &[a_key_manages_nothing_of_a_group]),
    (NAMES, OWNER, "Yes", &[the_owner_lists_the_members]),
    (NAMES, ADMIN, "Yes", &[an_admin_lists_the_members]),
    (
        NAMES,
        MEMBER,
        "Yes",
        &[a_member_lists_the_members_whatever_the_rules],
    ),
    (
        NAMES,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_lists_none_of_its_members],
    ),
    (NAMES, KEY, "No", &[a_key_lists_no_members]),
    (
        LEAVE,
        OWNER,
        "After handing it over",
        &[the_owner_leaves_only_after_handing_over],
    ),
    (LEAVE, ADMIN, "Yes", &[an_admin_leaves]),
    (LEAVE, MEMBER, "Yes", &[a_member_leaves]),
    (
        LEAVE,
        OUTSIDE,
        "No",
        &[an_account_outside_a_group_leaves_nothing],
    ),
    (LEAVE, KEY, "No", &[a_key_does_not_leave_a_group]),
    (
        LOOKUP,
        OWN,
        "Any signed-in account",
        &[any_signed_in_account_looks_up_and_converts],
    ),
    (LOOKUP, KEY, "No", &[a_key_neither_looks_up_nor_converts]),
];

fn cells_of_the_decision() -> BTreeSet<(String, String, String)> {
    let adr = include_str!("../../docs/adr/1005-accounts-and-devices.md");
    let (_, decision) = adr.split_once("\n## Decision\n").expect("the decision");
    let (decision, _) = decision.split_once("\n## ").expect("the next section");
    let cut = |line: &str| -> Vec<String> {
        let inner = line.trim().trim_start_matches('|').trim_end_matches('|');
        inner
            .split('|')
            .map(|cell| cell.trim().to_owned())
            .collect()
    };
    let mut lines = decision.lines().skip_while(|line| !line.starts_with("| |"));
    let columns = cut(lines.next().expect("the head of the table"));
    lines
        .skip(1)
        .take_while(|line| line.starts_with('|'))
        .flat_map(|line| {
            let row = cut(line);
            assert_eq!(row.len(), columns.len(), "{line}");
            let named: Vec<_> = columns.iter().cloned().zip(row.iter().cloned()).collect();
            named
                .into_iter()
                .skip(1)
                .filter(|(_, cell)| !cell.is_empty())
                .map(move |(column, cell)| (row[0].clone(), column, cell))
        })
        .collect()
}

#[test]
fn every_cell_of_the_table_of_adr_1005_has_a_test() {
    let listed: BTreeSet<(String, String, String)> = CELLS
        .iter()
        .map(|(row, column, cell, _)| ((*row).to_owned(), (*column).to_owned(), (*cell).to_owned()))
        .collect();
    assert_eq!(listed.len(), CELLS.len(), "a cell is listed twice");
    assert_eq!(listed, cells_of_the_decision());
    let untested: Vec<_> = CELLS
        .iter()
        .filter(|(.., tests)| tests.is_empty())
        .map(|(row, column, ..)| (row, column))
        .collect();
    assert_eq!(untested, Vec::<(&&str, &&str)>::new());
    assert_eq!(CELLS.len(), 46);
}
