use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::limits::MAX_FILES_DELETED;
use crate::support::api::{Api, Request, Response};
use crate::support::files::ask;
use crate::support::ids::ApiToken;
use crate::support::locks::{blocked_by, Holder};
use crate::support::scene::{Scene, CAROL, CAROL_LIBRARY};
use crate::support::seed::{self, BOB, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::password_session;
use crate::support::sync::{create, id, wrote, Desk};

const GROUPS: &str = "/v1/groups";
const UNKNOWN: &str = "0193a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";

fn members(group: &str) -> String {
    format!("{GROUPS}/{group}/members")
}

fn member(id: &str, name: &str, role: &str) -> Value {
    json!({"userID": id, "displayName": name, "role": role})
}

fn joins(server: &Server<'_>, group: &str, user: &str, role: &str) {
    server.sql(&format!(
        "insert into group_memberships (group_id, user_id, role) \
         values ('{group}', '{user}', '{role}')"
    ));
}

fn version(server: &Server<'_>, group: &str) -> String {
    server.sql(&format!(
        "select '\"' || version || '\"' from groups where id = '{group}'"
    ))
}

fn audited(server: &Server<'_>, action: &str) -> Vec<String> {
    let rows = server.sql(&format!(
        "select concat_ws(' ', outcome, actor_user_id, subject_user_id, subject_group_id) \
         from audit_events where action::text = '{action}' order by occurred_at"
    ));
    rows.lines().map(str::to_owned).collect()
}

async fn list(scene: &Scene, who: &ApiToken, group: &str) -> Response {
    scene.api.get(&members(group)).bearer(who).send().await
}

async fn remove(scene: &Scene, who: &ApiToken, user: &str) -> Response {
    scene
        .api
        .delete(&format!("{}/{user}", members(GROUP)))
        .bearer(who)
        .header("If-Match", &version(&scene.server, GROUP))
        .send()
        .await
}

fn creation(api: &Api, who: &ApiToken, body: &Value) -> Request {
    api.post(GROUPS).bearer(who).json(body)
}

fn same_answer(one: &Response, other: &Response) {
    let told = |response: &Response| {
        let mut headers = response.headers.clone();
        headers.remove("date");
        headers.remove("x-request-id");
        (response.status, headers, response.body.clone())
    };
    assert_eq!(told(one), told(other));
}

#[tokio::test]
async fn every_member_of_a_group_gets_the_names_and_the_roles_of_all_of_them() {
    let scene = Scene::new().await;
    joins(&scene.server, GROUP, CAROL, "admin");
    let owner = scene.server.owner();
    let all = json!([
        member(owner, "Owner", "owner"),
        member(BOB, "Bob", "member"),
        member(CAROL, "Carol", "admin"),
    ]);
    scene.server.sql(&format!(
        "update group_memberships set created_at = now() + case user_id \
         when '{owner}' then interval '1 second' when '{BOB}' then interval '2 seconds' \
         else interval '3 seconds' end"
    ));
    for who in [&scene.alice, &scene.bob, &scene.carol] {
        let listed = list(&scene, who, GROUP).await;
        assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
        assert_eq!(listed.json(), all);
        assert_eq!(listed.single("Total-Results"), Ok("3"));
        assert_eq!(listed.single("Cache-Control"), Ok("no-store"));
    }
    assert_eq!(
        audited(&scene.server, "groups.list-members")[1],
        format!("success {BOB} {GROUP}")
    );

    scene.server.sql(&format!(
        "update users set disabled_at = now() where id = '{CAROL}'"
    ));
    assert_eq!(list(&scene, &scene.bob, GROUP).await.json(), all);
}

#[tokio::test]
async fn nobody_outside_a_group_learns_from_its_list_of_members_that_it_exists() {
    let scene = Scene::new().await;
    let unknown = list(&scene, &scene.carol, UNKNOWN).await;
    assert_eq!(unknown.status, StatusCode::NOT_FOUND, "{unknown:?}");
    assert!(unknown.body.is_empty(), "{unknown:?}");
    same_answer(&list(&scene, &scene.carol, GROUP).await, &unknown);

    let made = json!({"groupID": id(), "name": "Of Bob alone"});
    let made = creation(&scene.api, &scene.bob, &made).send().await.json();
    let bobs = made["groupID"].as_str().expect("a group");
    let administrator = list(&scene, &scene.alice, bobs).await;
    same_answer(&administrator, &unknown);

    let left = remove(&scene, &scene.alice, BOB).await;
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
    same_answer(&list(&scene, &scene.bob, GROUP).await, &unknown);
}

async fn outside_after(removal: impl AsyncFnOnce(&Scene) -> Response, by: impl Fn(&Scene) -> &str) {
    let scene = Scene::new().await;
    scene.rules("members", "members");
    let key = &scene.keys.bob_full.token;
    let [by_session, by_key] = [
        scene.desk(&scene.bob, GROUP_LIBRARY).await,
        scene.desk(key, GROUP_LIBRARY).await,
    ];
    let (item, command) = (id(), id());
    let made = create(&command, "item", &item, None, json!({}));
    assert_eq!(by_session.one(made.clone()).await, wrote(&command, 1));

    let removed = removal(&scene).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert!(removed.body.is_empty(), "{removed:?}");

    for desk in [&by_session, &by_key] {
        assert!(!desk.listed().await);
        let changes = format!("changes?epoch={}&after=0", desk.epoch);
        assert_eq!(desk.get(&changes).await.status, StatusCode::NOT_FOUND);
        let command = create(&id(), "item", &id(), None, json!({}));
        assert_eq!(desk.post(&[command]).await.status, StatusCode::NOT_FOUND);
    }
    let own = scene.api.get("/v1/libraries").bearer(&scene.bob).send();
    let own = own.await.json();
    assert_eq!(own["libraries"].as_array().map(Vec::len), Some(1), "{own}");
    let feed = scene.desk(&scene.alice, GROUP_LIBRARY).await.cells().await;
    assert!(
        feed.keys().any(|(record, _)| *record == item),
        "what Bob wrote stays"
    );
    assert_eq!(version(&scene.server, GROUP), "\"2\"");
    assert_eq!(
        audited(&scene.server, "groups.remove-member"),
        [format!("success {} {BOB} {GROUP}", by(&scene))]
    );

    joins(&scene.server, GROUP, BOB, "member");
    assert!(by_key.listed().await, "the key kept its entry");
    assert_eq!(by_session.one(made).await, wrote(&command, 1));
}

#[tokio::test]
async fn a_member_who_leaves_is_as_far_outside_as_one_who_was_removed() {
    outside_after(
        async |scene| remove(scene, &scene.alice, BOB).await,
        |scene| scene.server.owner(),
    )
    .await;
    outside_after(async |scene| remove(scene, &scene.bob, BOB).await, |_| BOB).await;
}

#[tokio::test]
async fn an_owner_leaves_only_after_handing_the_group_over() {
    let scene = Scene::new().await;
    let owner = scene.server.owner().to_owned();
    let refused = remove(&scene, &scene.alice, &owner).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{refused:?}");
    assert_eq!(version(&scene.server, GROUP), "\"1\"");
    let handed = scene
        .api
        .post(&format!("{GROUPS}/{GROUP}/owner"))
        .bearer(&scene.alice)
        .header("If-Match", "\"1\"")
        .json(&json!({"ownerUserID": BOB}))
        .send()
        .await;
    assert_eq!(handed.status, StatusCode::NO_CONTENT, "{handed:?}");
    let left = remove(&scene, &scene.alice, &owner).await;
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
    assert_eq!(
        list(&scene, &scene.bob, GROUP).await.json(),
        json!([member(BOB, "Bob", "owner")])
    );
}

#[tokio::test]
async fn a_member_who_leaves_names_the_version_of_the_group() {
    let scene = Scene::new().await;
    let path = format!("{}/{BOB}", members(GROUP));
    for (named, status) in [
        (None, StatusCode::PRECONDITION_REQUIRED),
        (Some("\"7\""), StatusCode::PRECONDITION_FAILED),
        (Some("\"1\""), StatusCode::NO_CONTENT),
    ] {
        let mut request = scene.api.delete(&path).bearer(&scene.bob);
        if let Some(named) = named {
            request = request.header("If-Match", named);
        }
        assert_eq!(request.send().await.status, status, "{named:?}");
    }
}

#[tokio::test]
async fn a_creation_that_is_repeated_answers_like_the_first_and_makes_nothing() {
    let scene = Scene::new().await;
    let group = id();
    let body = json!({"groupID": group, "name": "Rivers", "fileEditing": "admins"});
    let first = creation(&scene.api, &scene.bob, &body).send().await;
    assert_eq!(first.status, StatusCode::CREATED, "{first:?}");
    assert_eq!(first.json()["groupID"], json!(group));
    let made = || {
        scene
            .server
            .sql("select count(*) || ' ' || (select count(*) from library) from groups")
    };
    let after_the_first = made();
    same_answer(
        &creation(&scene.api, &scene.bob, &body).send().await,
        &first,
    );

    joins(&scene.server, &group, CAROL, "member");
    for (method, path, change) in [
        (
            Method::PATCH,
            format!("{GROUPS}/{group}"),
            json!({"name": "Lakes"}),
        ),
        (
            Method::POST,
            format!("{GROUPS}/{group}/owner"),
            json!({"ownerUserID": CAROL}),
        ),
    ] {
        let changed = scene
            .api
            .request(method, &path)
            .bearer(&scene.bob)
            .header("If-Match", &version(&scene.server, &group))
            .json(&change)
            .send()
            .await;
        assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    }
    same_answer(
        &creation(&scene.api, &scene.bob, &body).send().await,
        &first,
    );
    assert_eq!(made(), after_the_first);
    assert_eq!(
        scene.server.sql(&format!(
            "select name, version, owner_user_id = '{CAROL}' from groups where id = '{group}'"
        )),
        "Lakes|3|t"
    );
    let event = |outcome| format!("{outcome} {BOB} {BOB} {group}");
    assert_eq!(
        audited(&scene.server, "groups.create"),
        [event("success"), event("noop"), event("noop")]
    );
}

#[tokio::test]
async fn one_creation_that_arrives_many_times_at_once_makes_one_group() {
    let scene = Scene::new().await;
    let group = id();
    let body = json!({"groupID": group, "name": "Rivers"});
    let mut asked = tokio::task::JoinSet::new();
    for _ in 0..8 {
        asked.spawn(creation(&scene.api, &scene.bob, &body).send());
    }
    let answers = asked.join_all().await;
    for answer in &answers {
        assert_eq!(answer.status, StatusCode::CREATED, "{answer:?}");
        assert_eq!(answer.json(), answers[0].json());
    }
    assert_eq!(
        scene.server.sql(
            "select (select count(*) from groups), (select count(*) from library \
             where kind = 'group')"
        ),
        "2|2"
    );
}

#[tokio::test]
async fn an_id_that_was_used_is_refused_alike_whoever_used_it_and_whatever_became_of_the_group() {
    let scene = Scene::new().await;
    let [living, gone] = [id(), id()];
    let body = |group: &str| json!({"groupID": group, "name": "Rivers"});
    for group in [&living, &gone] {
        let made = creation(&scene.api, &scene.bob, &body(group)).send().await;
        assert_eq!(made.status, StatusCode::CREATED, "{made:?}");
    }
    let deleted = scene
        .api
        .delete(&format!("{GROUPS}/{gone}"))
        .bearer(&scene.bob)
        .header("If-Match", "\"1\"")
        .send()
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");

    let used = creation(&scene.api, &scene.carol, &body(&living));
    let used = used.send().await;
    assert_eq!(used.status, StatusCode::CONFLICT, "{used:?}");
    assert!(used.body.is_empty(), "{used:?}");
    let other_name = json!({"groupID": living, "name": "Lakes"});
    for (who, body) in [
        (&scene.carol, body(&gone)),
        (&scene.bob, body(&gone)),
        (&scene.bob, other_name),
        (&scene.carol, body(GROUP)),
    ] {
        same_answer(&creation(&scene.api, who, &body).send().await, &used);
    }
    assert_eq!(
        scene.server.sql(
            "select (select count(*) from groups), (select count(*) from library \
             where kind = 'group')"
        ),
        "2|2"
    );
    assert_eq!(
        audited(&scene.server, "groups.create")[2],
        format!("denied {CAROL} {CAROL}")
    );
}

#[tokio::test]
async fn a_creation_without_an_id_of_the_right_form_is_refused() {
    let scene = Scene::new().await;
    for body in [
        json!({"name": "Rivers"}),
        json!({"name": "Rivers", "groupID": null}),
        json!({"name": "Rivers", "groupID": "rivers"}),
        json!({"name": "Rivers", "groupID": id().to_uppercase()}),
        json!({"name": "Rivers", "id": id()}),
    ] {
        let refused = creation(&scene.api, &scene.bob, &body).send().await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
    }
    let refused = scene
        .api
        .post("/v1/admin/groups")
        .bearer(&scene.alice)
        .json(&json!({"name": "Rivers", "ownerUserID": BOB}))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
}

#[tokio::test]
async fn an_administrator_who_repeats_a_creation_for_another_account_makes_one_group() {
    let scene = Scene::new().await;
    let body = |group: &str, owner: &str| json!({"groupID": group, "name": "Rivers", "ownerUserID": owner});
    let send = async |body: Value| {
        let asked = scene.api.post("/v1/admin/groups").bearer(&scene.alice);
        asked.json(&body).send().await
    };
    let group = id();
    let first = send(body(&group, BOB)).await;
    assert_eq!(first.status, StatusCode::CREATED, "{first:?}");
    same_answer(&send(body(&group, BOB)).await, &first);
    let other = send(body(&group, CAROL)).await;
    assert_eq!(other.status, StatusCode::CONFLICT, "{other:?}");
    let by_the_owner = json!({"groupID": group, "name": "Rivers"});
    let by_the_owner = creation(&scene.api, &scene.bob, &by_the_owner).send().await;
    same_answer(&by_the_owner, &other);
}

fn files(server: &Server<'_>, library: &str, first: usize, count: usize) {
    server.sql(&format!(
        "insert into files (size, library_id, attachment_id, sha256, content_type) \
         select 1, '{library}', gen_random_uuid(), encode(sha256(g::text::bytea), 'hex'), \
                'application/pdf' \
         from generate_series({first}, {first} + {count} - 1) g"
    ));
}

async fn everyday(desk: Desk, api: Api, who: ApiToken) {
    let title = json!({"title": "a"});
    let written = desk.one(create(&id(), "item", &id(), None, title)).await;
    assert_eq!(written["result"], json!("applied"), "{written}");
    let asked = ask(&desk, id().as_bytes()).await;
    assert_eq!(asked.status, StatusCode::OK, "{asked:?}");
    let made = json!({"groupID": id(), "name": "Rivers"});
    let made = creation(&api, &who, &made).send().await;
    assert_eq!(made.status, StatusCode::CREATED, "{made:?}");
    assert!(desk.listed().await);
}

#[tokio::test]
async fn two_groups_at_the_limit_of_files_are_deleted_at_once_on_a_postgresql_with_its_defaults() {
    let services = Services::with_default_postgres().await;
    let server = Server::start(&services, ServerConfig::new())
        .await
        .expect("server starts");
    seed::key_auth(&server);
    let api = server.api();
    let alice = password_session(&server, OWNER_USERNAME).await.access;
    let bob = password_session(&server, "bob").await.access;
    server.sql(&format!(
        "insert into users (id, username, display_name) values ('{CAROL}', 'carol', 'Carol'); \
         insert into library (id, kind) values ('{CAROL_LIBRARY}', 'personal'); \
         insert into personal_libraries (user_id, library_id) \
         values ('{CAROL}', '{CAROL_LIBRARY}')"
    ));
    let carol = password_session(&server, "carol").await.access;
    let made = json!({"groupID": id(), "name": "Of Bob alone"});
    let made = creation(&api, &bob, &made).send().await.json();
    let of = |key: &str| made[key].as_str().expect("an id").to_owned();
    let (other, other_library) = (of("groupID"), of("libraryID"));

    let delete = |who: &ApiToken, group: &str| {
        let request = api.delete(&format!("{GROUPS}/{group}")).bearer(who);
        tokio::spawn(request.header("If-Match", "\"1\"").send())
    };
    files(&server, GROUP_LIBRARY, 1, MAX_FILES_DELETED + 1);
    let refused = delete(&alice, GROUP).await.expect("an answer");
    assert_eq!(
        refused.status,
        StatusCode::INSUFFICIENT_STORAGE,
        "{refused:?}"
    );

    server.sql("delete from files where sha256 = encode(sha256('1'), 'hex')");
    files(&server, &other_library, 100_000, MAX_FILES_DELETED);
    let mut held = Vec::new();
    for (who, group, library) in [
        (&alice, GROUP, GROUP_LIBRARY),
        (&bob, other.as_str(), other_library.as_str()),
    ] {
        let row = format!(
            "select 1 from files where library_id = '{library}' order by attachment_id limit 1 \
             for update"
        );
        let holder = Holder::begin(&server, &row);
        let deletion = delete(who, group);
        blocked_by(&server, holder.pid, &[&deletion]).await;
        held.push((holder, deletion));
    }
    assert_eq!(
        server
            .sql("select count(*) from pg_locks where locktype = 'advisory' and granted")
            .parse::<usize>()
            .expect("a count")
            / 100,
        2 * MAX_FILES_DELETED / 100,
        "both deletions hold every lock"
    );
    let desk = Desk::open(&server, &carol, CAROL_LIBRARY).await;
    let mut requests = tokio::task::JoinSet::new();
    for _ in 0..20 {
        requests.spawn(everyday(desk.clone(), api.clone(), carol.clone()));
    }
    requests.join_all().await;

    for (holder, deletion) in held {
        holder.rollback();
        let deleted = deletion.await.expect("an answer");
        assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    }
    assert_eq!(server.sql("select count(*) from files"), "0");
}
