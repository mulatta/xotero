use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use tokio::task::JoinHandle;

use crate::support::api::{Api, HeaderError, Response};
use crate::support::ids::{ApiToken, GroupId, Library, LibraryId, LibraryVersion, UserId};
use crate::support::locks::{blocked_by, lock_waiters, Holder};
use crate::support::raw;
use crate::support::seed::{self, BOB, BOB_LIBRARY, DISABLED_MEMBER, GROUP, GROUP_LIBRARY};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::settings;
use crate::support::upload::Upload;

const GLOBAL_FIXTURES: &str = include_str!("../../contracts/data/global.json");
const FIXTURE_ORIGIN: &str = "https://library.example.test";
const SECOND_GROUP: GroupId = GroupId::new(304);
const SECOND_GROUP_LIBRARY: LibraryId = LibraryId::new(44);
const ABSENT_USER: UserId = UserId::new(999);
const ABSENT_GROUP: GroupId = GroupId::new(999);

fn group_entry(server: &Server, is_admin: bool) -> Value {
    json!({
        "id": 303,
        "version": 4,
        "links": {
            "self": {"href": format!("{}/groups/303", server.public_url()), "type": "application/json"},
            "alternate": {"href": format!("{}/library/groups/303", server.public_url()), "type": "text/html"},
        },
        "meta": {
            "created": "2024-01-02T03:04:05Z",
            "lastModified": "2024-02-03T04:05:06Z",
            "numItems": 2,
            "isAdmin": is_admin,
        },
        "data": {
            "id": 303,
            "version": 4,
            "name": "Alice Research Group",
            "owner": 101,
            "type": "Private",
            "description": "Private collaboration fixture",
            "url": "https://groups.example.test/alice-research",
            "libraryEditing": "admins",
            "libraryReading": "members",
            "fileEditing": "admins",
            "members": [202],
        },
    })
}

fn groups(user: UserId, query: &str) -> String {
    format!("/users/{user}/groups{query}")
}

async fn get(api: &Api, path: &str, key: &ApiToken) -> Response {
    api.get(path).key(key).send().await
}

async fn get_json(api: &Api, path: &str, key: &ApiToken) -> Value {
    let response = get(api, path, key).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response.json()
}

async fn head(api: &Api, path: &str, key: &ApiToken) -> Response {
    let response = api.request(Method::HEAD, path).key(key).send().await;
    assert_eq!(response.status, StatusCode::OK, "HEAD {path}: {response:?}");
    response
}

async fn status(api: &Api, path: &str, key: &ApiToken) -> StatusCode {
    get(api, path, key).await.status
}

fn alternate(response: &Response) -> bool {
    response
        .single("Link")
        .is_ok_and(|link| link.contains(r#"rel="alternate""#))
}

#[tokio::test]
async fn groups_endpoint_returns_empty_upstream_listing_shapes() {
    let owner = ApiToken::new("testtoken");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&owner), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({GROUP_LIBRARY}, 4, 'group');
         insert into groups
         (id, library_id, owner_user_id, name, type,
          library_reading, library_editing, file_editing, version)
         values ({GROUP}, {GROUP_LIBRARY}, {BOB}, 'Bob Group', 'Private',
                 'members', 'admins', 'admins', 4);
         insert into group_memberships (group_id, user_id, role)
         values ({GROUP}, {BOB}, 'owner')"
    ));
    assert_eq!(
        server.sql(&format!(
            "select count(*) from group_memberships where user_id = {OWNER}"
        )),
        "0"
    );
    let api = server.api();

    assert_eq!(get_json(&api, &groups(OWNER, ""), &owner).await, json!([]));
    assert_eq!(
        get_json(&api, &groups(OWNER, "?format=versions"), &owner).await,
        json!({})
    );
}

#[tokio::test]
async fn group_listings_intersect_user_membership_with_key_grants() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    assert_eq!(
        server.sql(&format!(
            "select g.library_id = {GROUP_LIBRARY} and g.version = 4 and l.version = 17
                    and g.owner_user_id = {OWNER}
             from groups g join library l on l.id = g.library_id where g.id = {GROUP}"
        )),
        "t"
    );

    let full_query = "?format=json&start=0&limit=100&sort=dateModified&direction=desc";
    for (user, key, is_admin) in [
        (OWNER, &keys.owner.token, true),
        (BOB, &keys.bob_reader.token, false),
    ] {
        let path = groups(user, full_query);
        let listing = get(&api, &path, key).await;
        assert_eq!(listing.status, StatusCode::OK, "{path}: {listing:?}");
        assert_eq!(
            listing.single("Content-Type"),
            Ok("application/json"),
            "{path}"
        );
        assert_eq!(listing.single("Total-Results"), Ok("1"), "{path}");
        assert_eq!(
            listing.json(),
            json!([group_entry(&server, is_admin)]),
            "{path}"
        );
        assert_eq!(
            get_json(&api, &groups(user, "?format=versions"), key).await,
            json!({"303": 4})
        );
    }

    let read_only = &keys.bob_read_only.token;
    assert_eq!(get_json(&api, &groups(BOB, ""), read_only).await, json!([]));
    assert_eq!(
        get_json(&api, &groups(BOB, "?format=versions"), read_only).await,
        json!({})
    );
    assert_eq!(
        status(&api, &Library::Group(GROUP).path(""), read_only).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get_json(&api, &groups(BOB, ""), &keys.owner.token).await,
        json!([group_entry(&server, true)])
    );
    assert_eq!(
        get_json(&api, &groups(OWNER, ""), &keys.bob_reader.token).await,
        json!([group_entry(&server, false)])
    );
    for user in [DISABLED_MEMBER, ABSENT_USER] {
        assert_eq!(
            status(&api, &groups(user, ""), &keys.owner.token).await,
            StatusCode::NOT_FOUND,
            "{user}"
        );
    }

    let listing_head = head(&api, &groups(OWNER, ""), &keys.owner.token).await;
    assert_eq!(listing_head.single("Total-Results"), Ok("1"));
    assert!(alternate(&listing_head), "{:?}", listing_head.headers);
    assert_eq!(listing_head.version(), Err(HeaderError::Missing));

    let path = groups(
        OWNER,
        "?format=versions&start=0&limit=100&sort=dateModified&direction=desc",
    );
    let versions = get(&api, &path, &keys.owner.token).await;
    assert_eq!(versions.status, StatusCode::OK, "{versions:?}");
    assert_eq!(versions.single("Content-Type"), Ok("application/json"));
    assert_eq!(versions.single("Total-Results"), Ok("1"));
    assert!(alternate(&versions), "{:?}", versions.headers);
    assert_eq!(versions.version(), Err(HeaderError::Missing));
    assert_eq!(versions.json(), json!({"303": 4}));
}

#[tokio::test]
async fn user_group_listings_match_both_wire_fixtures() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let fixtures: Vec<Value> = serde_json::from_str(GLOBAL_FIXTURES).expect("global.json parses");
    let mut contracts = Vec::new();
    for case in fixtures.iter().filter(|case| {
        matches!(
            case["contract"].as_str(),
            Some("global.groups.list.json" | "global.groups.list.versions")
        )
    }) {
        contracts.push(case["contract"].as_str().expect("contract name"));
        let request = &case["request"];
        assert_eq!(request["method"], "GET");
        let query = request["query"]
            .as_object()
            .expect("fixture query")
            .iter()
            .map(|(name, value)| match value {
                Value::String(text) => format!("{name}={text}"),
                other => format!("{name}={other}"),
            })
            .collect::<Vec<_>>()
            .join("&");
        let path = format!(
            "{}?{query}",
            request["path"].as_str().expect("fixture path")
        );
        let expected: Value = serde_json::from_str(
            &case["response"]
                .to_string()
                .replace(FIXTURE_ORIGIN, &server.public_url()),
        )
        .expect("rewritten fixture parses");

        let response = get(&api, &path, &keys.owner.token).await;
        assert_eq!(
            Value::from(response.status.as_u16()),
            expected["status"],
            "{path}: {response:?}"
        );
        for (name, value) in expected["headers"].as_object().expect("fixture headers") {
            assert_eq!(
                response.single(name),
                Ok(value.as_str().expect("fixture header value")),
                "{path} {name}"
            );
        }
        assert_eq!(response.json(), expected["body"], "{path}");
    }
    assert_eq!(
        contracts,
        ["global.groups.list.json", "global.groups.list.versions"]
    );
}

#[tokio::test]
async fn group_listings_sort_and_page_the_live_visible_groups() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let owner = &keys.owner.token;
    let bob = &keys.bob_reader.token;
    server.sql(&format!(
        "insert into library (id, version, kind) values ({SECOND_GROUP_LIBRARY}, 12, 'group');
         insert into groups (id, library_id, owner_user_id, name, version, updated_at)
         values ({SECOND_GROUP}, {SECOND_GROUP_LIBRARY}, {OWNER}, 'Zulu Research Group', 2,
                 '2024-03-01 00:00:00+00');
         insert into group_memberships (group_id, user_id, role)
         values ({SECOND_GROUP}, {OWNER}, 'owner'), ({SECOND_GROUP}, {BOB}, 'admin')"
    ));
    let ids = |listing: Value| -> Vec<i64> {
        listing
            .as_array()
            .expect("group list")
            .iter()
            .map(|group| group["id"].as_i64().expect("group id"))
            .collect()
    };
    let path = groups(OWNER, "");
    assert_eq!(
        ids(get_json(
            &api,
            &groups(
                OWNER,
                "?format=json&start=0&limit=100&sort=dateModified&direction=desc"
            ),
            owner
        )
        .await),
        [304, 303]
    );
    assert_eq!(
        ids(get_json(
            &api,
            &groups(OWNER, "?sort=dateModified&direction=asc"),
            owner
        )
        .await),
        [303, 304]
    );

    let listing_url = format!("{}{path}", server.public_url());
    let first = format!("{path}?limit=1&sort=title");
    let second = format!("{first}&start=1");
    let first_url = format!("{}{first}", server.public_url());
    let second_url = format!("{}{second}", server.public_url());
    let alternate = format!(r#"<{listing_url}>; rel="alternate""#);
    let second_links =
        format!(r#"<{first_url}>; rel="first", <{first_url}>; rel="prev", {alternate}"#);
    for (page, group, link) in [
        (
            &first,
            303,
            format!(r#"<{second_url}>; rel="next", <{second_url}>; rel="last", {alternate}"#),
        ),
        (&second, 304, second_links.clone()),
    ] {
        let response = get(&api, page, owner).await;
        assert_eq!(response.status, StatusCode::OK, "{page}: {response:?}");
        assert_eq!(response.single("Total-Results"), Ok("2"), "{page}");
        assert_eq!(response.single("Link"), Ok(link.as_str()), "{page}");
        assert_eq!(ids(response.json()), [group], "{page}");
    }
    let page_head = head(&api, &second, owner).await;
    assert_eq!(page_head.single("Total-Results"), Ok("2"));
    assert_eq!(page_head.single("Link"), Ok(second_links.as_str()));

    let past_end = get(&api, &format!("{path}?limit=1&start=2"), owner).await;
    assert_eq!(past_end.status, StatusCode::OK, "{past_end:?}");
    assert_eq!(past_end.single("Total-Results"), Ok("2"));
    assert_eq!(past_end.json(), json!([]));

    let versions = get(&api, &format!("{path}?format=versions&limit=1"), owner).await;
    assert_eq!(versions.status, StatusCode::OK, "{versions:?}");
    assert_eq!(versions.single("Total-Results"), Ok("2"));
    let next_versions = format!("{listing_url}?format=versions&limit=1&start=1");
    assert_eq!(
        versions.single("Link"),
        Ok(
            format!(r#"<{next_versions}>; rel="next", <{next_versions}>; rel="last", {alternate}"#)
                .as_str()
        )
    );
    assert_eq!(versions.json(), json!({"304": 2}));
    assert_eq!(
        get_json(
            &api,
            &format!("{path}?format=versions&limit=1&start=1"),
            owner
        )
        .await,
        json!({"303": 4})
    );
    assert_eq!(
        get_json(&api, &format!("{path}?format=versions"), owner).await,
        json!({"303": 4, "304": 2})
    );
    for query in ["?format=keys", "?sort=creator", "?direction=sideways"] {
        assert_eq!(
            status(&api, &format!("{path}{query}"), owner).await,
            StatusCode::BAD_REQUEST,
            "{query}"
        );
    }

    let bob_versions = groups(BOB, "?format=versions&limit=1");
    assert_eq!(get_json(&api, &bob_versions, bob).await, json!({"303": 4}));
    server.sql(&format!(
        "insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({}, {BOB}, {SECOND_GROUP}, true, false)",
        keys.bob_reader.id
    ));
    assert_eq!(get_json(&api, &bob_versions, bob).await, json!({"304": 2}));
    let bob_first = groups(BOB, "?limit=1");
    assert_eq!(
        get_json(&api, &bob_first, bob).await[0]["meta"]["isAdmin"],
        true
    );
    server.sql(&format!(
        "update group_memberships set role = 'member'
         where group_id = {SECOND_GROUP} and user_id = {BOB}"
    ));
    assert_eq!(
        get_json(&api, &bob_first, bob).await[0]["meta"]["isAdmin"],
        false
    );
    server.sql(&format!(
        "delete from group_memberships where group_id = {SECOND_GROUP} and user_id = {BOB}"
    ));
    assert_eq!(get_json(&api, &bob_versions, bob).await, json!({"303": 4}));
    assert_eq!(
        get_json(&api, &bob_versions, owner).await,
        json!({"303": 4})
    );
    let second_group = Library::Group(SECOND_GROUP);
    assert_eq!(
        status(&api, &second_group.path(""), bob).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(&api, &second_group.path("/items?format=versions"), bob).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&api, &second_group.path(""), owner).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn group_metadata_and_head_use_upstream_wrapper_and_version() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let group = Library::Group(GROUP).path("");
    for (key, is_admin) in [(&keys.owner.token, true), (&keys.bob_reader.token, false)] {
        let metadata = get(&api, &group, key).await;
        assert_eq!(metadata.status, StatusCode::OK, "{metadata:?}");
        assert_eq!(metadata.version(), Ok(LibraryVersion::new(4)));
        assert_eq!(metadata.json(), group_entry(&server, is_admin));

        let metadata_head = head(&api, &group, key).await;
        assert_eq!(metadata_head.version(), Ok(LibraryVersion::new(4)));
        assert_eq!(
            metadata_head.single("Total-Results"),
            Err(HeaderError::Missing)
        );
    }
}

#[tokio::test]
async fn group_admins_receive_is_admin_and_admin_membership_metadata() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let group = Library::Group(GROUP).path("");
    let bob = &keys.bob_reader.token;
    server.sql(&format!(
        "update group_memberships set role = 'admin' where group_id = {GROUP} and user_id = {BOB}"
    ));
    let admin = get_json(&api, &group, bob).await;
    assert_eq!(admin["meta"]["isAdmin"], true);
    assert_eq!(admin["data"]["admins"], json!([202]));
    assert_eq!(admin["data"].get("members"), None);

    server.sql(&format!(
        "update group_memberships set role = 'member' where group_id = {GROUP} and user_id = {BOB}"
    ));
    assert_eq!(
        get_json(&api, &group, bob).await,
        group_entry(&server, false)
    );
}

#[tokio::test]
async fn membership_removal_immediately_revokes_explicit_group_discovery() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let owner = &keys.owner.token;
    let bob = &keys.bob_reader.token;
    let group = Library::Group(GROUP);
    server.sql(&format!(
        "delete from group_memberships where group_id = {GROUP} and user_id = {BOB}"
    ));
    assert_eq!(
        server.sql(&format!(
            "select count(*) from api_key_group_permissions
             where api_key_id = {} and user_id = {BOB} and group_id = {GROUP}",
            keys.bob_reader.id
        )),
        "0"
    );
    assert_eq!(
        get_json(&api, &groups(BOB, "?format=versions"), bob).await,
        json!({})
    );
    assert_eq!(
        status(&api, &group.path(""), bob).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(&api, &group.path("/items?format=versions"), bob).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get_json(&api, &groups(BOB, "?format=versions"), owner).await,
        json!({})
    );
    assert_eq!(
        get_json(&api, &groups(OWNER, "?format=versions"), bob).await,
        json!({})
    );
    assert_eq!(
        get_json(&api, &groups(OWNER, "?format=versions"), owner).await,
        json!({"303": 4})
    );
    assert_eq!(status(&api, &group.path(""), owner).await, StatusCode::OK);
}

#[tokio::test]
async fn disabled_private_group_owner_hides_the_group_from_members() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob = &keys.bob_reader.token;
    let group = Library::Group(GROUP).path("");
    let versions = groups(BOB, "?format=versions");
    server.sql(&format!(
        "update users set disabled_at = now() where id = {OWNER}"
    ));
    assert_eq!(get_json(&api, &versions, bob).await, json!({}));
    assert_eq!(status(&api, &group, bob).await, StatusCode::NOT_FOUND);

    server.sql(&format!(
        "update users set disabled_at = null where id = {OWNER}"
    ));
    assert_eq!(get_json(&api, &versions, bob).await, json!({"303": 4}));
    assert_eq!(status(&api, &group, bob).await, StatusCode::OK);
}

#[tokio::test]
async fn group_data_routes_resolve_the_authorized_group_library() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob = &keys.bob_reader.token;
    let group = Library::Group(GROUP);
    let all_versions = group.path("/items?format=versions&since=0&includeTrashed=1");
    for key in [bob, &keys.owner.token, &seed::recovery()] {
        assert_eq!(
            get_json(&api, &all_versions, key).await,
            json!({"GRPBKK22": 17, "GRPTRS22": 17})
        );
    }

    let selected = group.path("/items?itemKey=GRPBKK22,GRPTRS22&format=json");
    let active = get_json(&api, &selected, bob).await;
    assert_eq!(active.as_array().map(Vec::len), Some(1), "{active}");
    assert_eq!(active[0]["key"], "GRPBKK22");
    assert_eq!(active[0]["data"]["title"], "Group fixture item");
    let with_trash = get_json(&api, &format!("{selected}&includeTrashed=1"), bob).await;
    let mut keys_with_trash: Vec<&str> = with_trash
        .as_array()
        .expect("item list")
        .iter()
        .map(|item| item["key"].as_str().expect("item key"))
        .collect();
    keys_with_trash.sort_unstable();
    assert_eq!(keys_with_trash, ["GRPBKK22", "GRPTRS22"]);

    assert_eq!(
        get_json(&api, &group.path("/settings"), bob).await["groupSetting"]["value"],
        "shared"
    );
    for route in ["/collections", "/searches", "/fulltext"] {
        assert_eq!(
            get_json(&api, &group.path(&format!("{route}?format=versions")), bob).await,
            json!({}),
            "{route}"
        );
    }
    assert_eq!(get_json(&api, &group.path("/tags"), bob).await, json!([]));
    let deleted = get_json(&api, &group.path("/deleted?since=0"), bob).await;
    let deleted = deleted.as_object().expect("deleted map");
    assert!(
        !deleted.is_empty() && deleted.values().all(|values| values == &json!([])),
        "{deleted:?}"
    );
    assert_eq!(
        status(
            &api,
            &group.path("/items?format=versions"),
            &keys.bob_full.token
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(
            &api,
            &Library::Group(ABSENT_GROUP).path("/items?format=versions"),
            &keys.owner.token
        )
        .await,
        StatusCode::NOT_FOUND
    );
}

const GROUP_WRITER_ID: i64 = 1008;
const HELLO_MD5: &str = "5d41402abc4b2a76b9719d911017c592";

fn group_writer(server: &Server) -> ApiToken {
    let token = ApiToken::new("BobGrpRW23456789AbCdEfGh");
    server.sql(&format!(
        "insert into api_keys (id, user_id, name, token_hash)
         values ({GROUP_WRITER_ID}, {BOB}, 'Bob explicit group writer',
                 decode('{}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values ({GROUP_WRITER_ID}, false, false, false, false)",
        seed::digest(&token)
    ));
    grant_group_writer(server);
    token
}

fn grant_group_writer(server: &Server) {
    server.sql(&format!(
        "insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({GROUP_WRITER_ID}, {BOB}, {GROUP}, true, true)"
    ));
}

fn revoke_group_writer(server: &Server) {
    server.sql(&format!(
        "delete from api_key_group_permissions where api_key_id = {GROUP_WRITER_ID}"
    ));
}

fn group_item_snapshot(server: &Server) -> Value {
    let snapshot = server.sql(&format!(
        "select jsonb_build_object(
           'version', (select version from library where id = {GROUP_LIBRARY}),
           'objects', (select coalesce(jsonb_object_agg(key, to_jsonb(o)), '{{}}')
                       from object o where library_id = {GROUP_LIBRARY} and kind = 'item'),
           'deleted', (select jsonb_agg(d order by kind, key)
                       from deletion d where library_id = {GROUP_LIBRARY}),
           'files', (select jsonb_agg(f order by item_key)
                     from file f where library_id = {GROUP_LIBRARY}),
           'uploads', (select jsonb_agg(p order by token_hash)
                       from pending_uploads p where library_id = {GROUP_LIBRARY}))"
    ));
    serde_json::from_str(&snapshot).expect("group snapshot is JSON")
}

fn snapshot_version(snapshot: &Value) -> LibraryVersion {
    LibraryVersion::new(snapshot["version"].as_i64().expect("library version"))
}

async fn send(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: Option<&str>,
    body: Option<Value>,
) -> Response {
    let mut request = api.request(method, path).key(key);
    if let Some(guard) = guard {
        request = request.header("If-Unmodified-Since-Version", guard);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.send().await
}

async fn write(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: LibraryVersion,
    body: Option<Value>,
) -> Response {
    send(api, method, path, key, Some(&guard.to_string()), body).await
}

async fn group_batch(api: &Api, key: &ApiToken, guard: LibraryVersion, body: Value) -> Response {
    let items = Library::Group(GROUP).path("/items");
    write(api, Method::POST, &items, key, guard, Some(body)).await
}

fn failures(report: &Value) -> Value {
    let failed = report["failed"].as_object().expect("failed map");
    Value::Object(
        failed
            .iter()
            .map(|(index, error)| {
                let failure = json!({"key": error["key"], "code": error["code"]});
                (index.clone(), failure)
            })
            .collect(),
    )
}

#[tokio::test]
async fn added_by_orders_group_items_by_display_name_and_falls_back_per_library() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let group = Library::Group(GROUP);
    let personal = Library::User(OWNER);
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         select id, 'item', key, 4, jsonb_build_object('itemType', 'book', 'dateAdded', added)
         from (values ({GROUP_LIBRARY}), ({OWNER_LIBRARY})) libraries(id)
         cross join (values ('ADDBY222', '2024-01-03T00:00:00Z'),
                            ('ADDBY333', '2024-01-04T00:00:00Z'),
                            ('ADDBY444', '2024-01-02T00:00:00Z'),
                            ('ADDBY555', '2024-01-01T00:00:00Z')) items(key, added)"
    ));
    let ordered = async |library: Library, items: &str, options: &str| {
        let path = library.path(&format!(
            "/items?sort=addedBy&format=keys&itemKey={items}{options}"
        ));
        let response = get(&api, &path, &keys.owner.token).await;
        assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
        std::str::from_utf8(&response.body)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let all = "ADDBY222,ADDBY333,ADDBY444,ADDBY555";
    let by_date = ["ADDBY555", "ADDBY444", "ADDBY222", "ADDBY333"];
    assert_eq!(ordered(group, all, "").await, by_date);
    server.sql(&format!(
        "update users set display_name = 'Ada' where id = {OWNER};
         update object set created_by_user_id = case key
             when 'ADDBY222' then {BOB} when 'ADDBY333' then {OWNER} end
         where library_id = {GROUP_LIBRARY} and key in ('ADDBY222', 'ADDBY333')"
    ));
    assert_eq!(ordered(personal, all, "").await, by_date);
    assert_eq!(
        ordered(group, all, "").await,
        ["ADDBY333", "ADDBY222", "ADDBY444", "ADDBY555"]
    );
    assert_eq!(
        ordered(group, all, "&direction=desc").await,
        ["ADDBY555", "ADDBY444", "ADDBY222", "ADDBY333"]
    );
    assert_eq!(
        ordered(group, "ADDBY444,ADDBY555", "").await,
        ["ADDBY444", "ADDBY555"]
    );
    let page = get_json(
        &api,
        &group.path("/items/top?sort=addedBy&start=1&limit=1"),
        &keys.owner.token,
    )
    .await;
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["meta"]["createdByUser"]["name"], "Bob");
}

#[tokio::test]
async fn group_items_show_the_creator_and_only_a_different_last_editor() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let owner = &keys.owner.token;
    let bob = group_writer(&server);
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = {GROUP}"
    ));
    let group = Library::Group(GROUP);
    let existing = group.path("/items/GRPBKK22");
    let item = group.path("/items/AUTHBK22");
    let initial = LibraryVersion::new(17);
    let before = get_json(&api, &existing, owner).await;
    assert!(before["meta"].get("createdByUser").is_none());
    assert!(before["meta"].get("lastModifiedByUser").is_none());

    let created = group_batch(
        &api,
        &bob,
        initial,
        json!([{"key": "AUTHBK22", "itemType": "book", "title": "First"}]),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    let report = created.json();
    let submitted = &report["successful"]["0"];
    assert_eq!(submitted["key"], "AUTHBK22");

    let patch = async |path: &str, key: &ApiToken, version, title: &str| {
        let body = json!({"title": title});
        write(&api, Method::PATCH, path, key, version, Some(body)).await
    };
    let version = |response: &Response| response.version().expect("item version");
    let edited = patch(&item, owner, version(&created), "Second").await;
    assert_eq!(edited.status, StatusCode::NO_CONTENT, "{edited:?}");
    let single = get_json(&api, &item, &bob).await;
    let page = get_json(&api, &group.path("/items?itemKey=AUTHBK22"), owner).await;
    let compact = get_json(&api, &group.path("/items/top?itemKey=AUTHBK22"), owner).await;
    assert_eq!(compact[0]["key"], "AUTHBK22");
    assert!(compact[0].get("meta").is_none());

    let updated = patch(&existing, owner, initial, "Edited").await;
    assert_eq!(updated.status, StatusCode::NO_CONTENT, "{updated:?}");
    let legacy = get_json(&api, &existing, &bob).await;

    let returned = patch(&item, &bob, version(&edited), "Third").await;
    assert_eq!(returned.status, StatusCode::NO_CONTENT, "{returned:?}");
    server.sql(&format!(
        "delete from group_memberships where group_id = {GROUP} and user_id = {BOB}"
    ));
    let denied = patch(&item, &bob, version(&returned), "Rejected").await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{denied:?}");
    assert_eq!(status(&api, &item, &bob).await, StatusCode::FORBIDDEN);
    let latest = get_json(&api, &item, owner).await;
    assert_eq!(latest["data"]["title"], "Third");

    let user = |id: UserId, username: &str, name: &str| {
        json!({
            "id": id.get(), "username": username, "name": name,
            "links": {"alternate": {
                "type": "text/html",
                "href": format!("{}/library/users/{id}", server.public_url()),
            }},
        })
    };
    let creator = user(BOB, "bob", "Bob");
    let editor = user(OWNER, "owner", "Owner");
    for item in [submitted, &latest] {
        assert_eq!(item["meta"]["createdByUser"], creator);
        assert!(item["meta"].get("lastModifiedByUser").is_none());
    }
    for item in [&single, &page[0]] {
        assert_eq!(item["meta"]["createdByUser"], creator);
        assert_eq!(item["meta"]["lastModifiedByUser"], editor);
    }
    assert!(legacy["meta"].get("createdByUser").is_none());
    assert_eq!(legacy["meta"]["lastModifiedByUser"], editor);

    server.sql(&format!(
        "update users set display_name = 'Robert' where id = {BOB}"
    ));
    let renamed = get_json(&api, &item, owner).await;
    assert_eq!(renamed["meta"]["createdByUser"], user(BOB, "bob", "Robert"));
}

#[tokio::test]
async fn group_item_editors_follow_content_changes_in_batch_order() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let owner = &keys.owner.token;
    let bob = group_writer(&server);
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = {GROUP}"
    ));
    let group = Library::Group(GROUP);
    let item = group.path("/items/AUTHBK23");
    let book = json!({"itemType": "book", "title": "First"});
    let create = write(
        &api,
        Method::PUT,
        &item,
        owner,
        LibraryVersion::new(0),
        Some(book.clone()),
    )
    .await;
    assert_eq!(create.status, StatusCode::NO_CONTENT, "{create:?}");
    let batch = group_batch(
        &api,
        &bob,
        create.version().unwrap(),
        json!([
            {"key":"AUTHBK23","relations":{"dc:relation":"http://zotero.org/users/1/items/RELATED2"}},
            {"key":"AUTHBK23","title":"Second"},
            {"key":"AUTHBK23","relations":{}},
            {"key":"AUTHBK23","title":"Second"}
        ]),
    )
    .await;
    assert_eq!(batch.status, StatusCode::OK, "{batch:?}");
    let report = batch.json();
    assert_eq!(report["failed"], json!({}));
    assert_eq!(report["unchanged"], json!({"3": "AUTHBK23"}));
    let written = &report["successful"];
    for index in ["0", "1", "2"] {
        assert_eq!(written[index]["meta"]["createdByUser"]["id"], OWNER.get());
    }
    assert!(written["0"]["meta"].get("lastModifiedByUser").is_none());
    for index in ["1", "2"] {
        assert_eq!(
            written[index]["meta"]["lastModifiedByUser"]["id"],
            BOB.get()
        );
    }

    let revision = LibraryVersion::new(written["2"]["version"].as_i64().unwrap());
    let unchanged = write(
        &api,
        Method::PATCH,
        &item,
        owner,
        revision,
        Some(json!({"title":"Second"})),
    )
    .await;
    assert_eq!(unchanged.status, StatusCode::NO_CONTENT);
    let saved = get_json(&api, &item, owner).await;
    assert_eq!(saved["meta"]["lastModifiedByUser"]["id"], BOB.get());

    let removed = write(&api, Method::DELETE, &item, owner, revision, None).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    let restored = write(
        &api,
        Method::PUT,
        &item,
        &bob,
        LibraryVersion::new(0),
        Some(book),
    )
    .await;
    assert_eq!(restored.status, StatusCode::NO_CONTENT, "{restored:?}");
    let saved = get_json(&api, &item, owner).await;
    assert_eq!(saved["meta"]["createdByUser"]["id"], OWNER.get());
    assert_eq!(saved["meta"]["lastModifiedByUser"]["id"], BOB.get());
}

#[tokio::test]
async fn group_item_collection_changes_only_credit_an_editor_when_detaching_a_child() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob = group_writer(&server);
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = {GROUP}"
    ));
    let owner = &keys.owner.token;
    let collection = write(
        &api,
        Method::PUT,
        &Library::Group(GROUP).path("/collections/CQLL2222"),
        owner,
        LibraryVersion::new(0),
        Some(json!({"name":"Notes"})),
    )
    .await;
    assert_eq!(collection.status, StatusCode::NO_CONTENT, "{collection:?}");
    let date = "2024-01-01T00:00:00Z";
    let created = group_batch(
        &api,
        owner,
        collection.version().unwrap(),
        json!([
            {"key":"FREE2222","itemType":"note","note":"Free","parentItem":false,"dateModified":date},
            {"key":"CHLD2222","itemType":"note","note":"Child","parentItem":"GRPBKK22","dateModified":date}
        ]),
    )
    .await;
    assert_eq!(created.json()["failed"], json!({}));
    let moved = group_batch(
        &api,
        &bob,
        created.version().unwrap(),
        json!([
            {"key":"FREE2222","collections":["CQLL2222"]},
            {"key":"CHLD2222","parentItem":false,"collections":["CQLL2222"]}
        ]),
    )
    .await;
    let report = moved.json();
    assert_eq!(report["failed"], json!({}), "{report}");
    let written = &report["successful"];
    for index in ["0", "1"] {
        assert_eq!(written[index]["data"]["collections"], json!(["CQLL2222"]));
        assert!(written[index]["data"].get("parentItem").is_none());
        assert_eq!(written[index]["meta"]["createdByUser"]["id"], OWNER.get());
    }
    assert!(written["0"]["meta"].get("lastModifiedByUser").is_none());
    assert_eq!(written["0"]["data"]["dateModified"], date);
    assert_eq!(written["1"]["meta"]["lastModifiedByUser"]["id"], BOB.get());
    assert_ne!(written["1"]["data"]["dateModified"], date);
}

#[tokio::test]
async fn group_mutations_enforce_key_grants_role_policy_and_file_policy() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let group = Library::Group(GROUP);
    let initial = group_item_snapshot(&server);
    let initial_version = snapshot_version(&initial);
    assert_eq!(initial_version, LibraryVersion::new(17));
    for guard in [initial_version.get(), initial_version.get() - 1] {
        let denied = group_batch(
            &api,
            &keys.bob_reader.token,
            LibraryVersion::new(guard),
            json!([{"key": "DENIED22", "itemType": "book"}]),
        )
        .await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{guard}: {denied:?}");
        assert_eq!(group_item_snapshot(&server), initial, "{guard}");
    }

    let writer = group_writer(&server);
    let address = server.address();
    let file = group.path("/items/GRPBKK22/file");
    let before_routes = seed::admission_snapshot(&server);
    let read = raw::route(&address, "GET", &file, &writer);
    assert_eq!(read.status, 404);
    let put = raw::route(&address, "PUT", &file, &writer);
    assert_eq!(put.status, 403);
    assert_eq!(put.header("Location"), None);
    assert_eq!(seed::admission_snapshot(&server), before_routes);

    let explicit = group_batch(
        &api,
        &writer,
        initial_version,
        json!([{"key": "EXPRW222", "itemType": "book", "title": "explicit write"}]),
    )
    .await;
    assert_eq!(explicit.status, StatusCode::OK, "{explicit:?}");
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data)
           values ({GROUP_LIBRARY}, 'item', 'XLDATT22', 18,
                   '{{"key":"XLDATT22","version":18,"itemType":"attachment",
                     "linkMode":"imported_file","filename":"existing.pdf"}}')"#
    ));
    let before = group_item_snapshot(&server);
    let version = snapshot_version(&before);
    assert_eq!(version, LibraryVersion::new(18));
    let create_attachment = json!({
        "key": "GRPATT22",
        "itemType": "attachment",
        "linkMode": "imported_file",
        "filename": "private.pdf",
    });
    let edit_attachment = json!({"key": "XLDATT22", "title": "Renamed"});

    let refused = group_batch(
        &api,
        &writer,
        version,
        json!([create_attachment, edit_attachment]),
    )
    .await;
    assert_eq!(refused.status, StatusCode::OK, "{refused:?}");
    assert_eq!(refused.version(), Ok(version));
    let report = refused.json();
    for map in ["success", "successful", "unchanged"] {
        assert_eq!(report[map], json!({}), "{map}");
    }
    assert_eq!(
        failures(&report),
        json!({
            "0": {"key": "GRPATT22", "code": 403},
            "1": {"key": "XLDATT22", "code": 403},
        })
    );
    assert_eq!(group_item_snapshot(&server), before);

    let stale = group_batch(
        &api,
        &writer,
        LibraryVersion::new(version.get() - 1),
        json!([create_attachment]),
    )
    .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(stale.version(), Ok(version));
    assert_eq!(group_item_snapshot(&server), before);

    let mut stale_object = edit_attachment.clone();
    stale_object["version"] = json!(version.get() - 1);
    let stale_object = group_batch(&api, &writer, version, json!([stale_object])).await;
    assert_eq!(stale_object.status, StatusCode::OK, "{stale_object:?}");
    assert_eq!(stale_object.version(), Ok(version));
    let report = stale_object.json();
    for map in ["success", "successful", "unchanged"] {
        assert_eq!(report[map], json!({}), "{map}");
    }
    assert_eq!(
        failures(&report),
        json!({"0": {"key": "XLDATT22", "code": 412}})
    );
    assert_eq!(group_item_snapshot(&server), before);

    let mixed = group_batch(
        &api,
        &writer,
        version,
        json!([edit_attachment, {"key": "GRPMIX22", "itemType": "book"}]),
    )
    .await;
    assert_eq!(mixed.status, StatusCode::OK, "{mixed:?}");
    let version = LibraryVersion::new(version.get() + 1);
    assert_eq!(mixed.version(), Ok(version));
    let report = mixed.json();
    assert_eq!(report["success"], json!({"1": "GRPMIX22"}));
    let successful = report["successful"].as_object().expect("successful map");
    assert_eq!(successful.keys().collect::<Vec<_>>(), ["1"]);
    assert_eq!(report["unchanged"], json!({}));
    assert_eq!(
        failures(&report),
        json!({"0": {"key": "XLDATT22", "code": 403}})
    );
    let after = group_item_snapshot(&server);
    let mut without_book = after.clone();
    let book = without_book["objects"]
        .as_object_mut()
        .expect("object map")
        .remove("GRPMIX22")
        .expect("GRPMIX22 stored");
    assert_eq!(book["version"], json!(version.get()));
    assert_eq!(successful["1"]["version"], json!(version.get()));
    assert_eq!(book["data"], successful["1"]["data"]);
    let mut expected = before.clone();
    expected["version"] = json!(version.get());
    assert_eq!(without_book, expected);

    let delete = write(
        &api,
        Method::DELETE,
        &group.path("/items?itemKey=XLDATT22"),
        &writer,
        version,
        None,
    )
    .await;
    assert_eq!(delete.status, StatusCode::FORBIDDEN, "{delete:?}");
    let kept = get_json(
        &api,
        &group.path("/items?itemKey=XLDATT22&format=json"),
        &writer,
    )
    .await;
    assert_eq!(kept[0]["data"]["itemType"], "attachment");
    assert_eq!(group_item_snapshot(&server), after);

    let settings = group.path("/settings");
    let template = json!({"attachmentRenameTemplate": {"value": "{{ title }}"}});
    let next = |step: i64| LibraryVersion::new(version.get() + step);
    for (label, method, path, key, guard, body, status) in [
        (
            "writer template",
            Method::POST,
            settings.clone(),
            &writer,
            next(0),
            Some(template.clone()),
            StatusCode::FORBIDDEN,
        ),
        (
            "writer member setting",
            Method::POST,
            settings.clone(),
            &writer,
            next(0),
            Some(json!({"tagColors": {"value": [{"name": "allowed", "color": "#fff"}]}})),
            StatusCode::NO_CONTENT,
        ),
        (
            "owner template",
            Method::POST,
            settings.clone(),
            &keys.owner.token,
            next(1),
            Some(template),
            StatusCode::NO_CONTENT,
        ),
        (
            "writer template delete",
            Method::DELETE,
            group.path("/settings?settingKey=attachmentRenameTemplate"),
            &writer,
            next(2),
            None,
            StatusCode::FORBIDDEN,
        ),
    ] {
        let response = write(&api, method, &path, key, guard, body).await;
        assert_eq!(response.status, status, "{label}: {response:?}");
    }

    let bob_full = &keys.bob_full.token;
    server.sql(&format!(
        "insert into api_key_all_groups_permissions (api_key_id, library, write)
         values ({}, true, true)",
        keys.bob_full.id
    ));
    let before_role_denial = group_item_snapshot(&server);
    for guard in [next(2), next(1)] {
        let denied = group_batch(
            &api,
            bob_full,
            guard,
            json!([{"key": "ALLRW222", "itemType": "book"}]),
        )
        .await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{guard}: {denied:?}");
        assert_eq!(group_item_snapshot(&server), before_role_denial, "{guard}");
    }
    server.sql(&format!(
        "update groups set library_editing = 'members' where id = {GROUP}"
    ));
    let allowed = group_batch(
        &api,
        bob_full,
        next(2),
        json!([{"key": "ALLRW222", "itemType": "book"}]),
    )
    .await;
    assert_eq!(allowed.status, StatusCode::OK, "{allowed:?}");
    assert_eq!(allowed.json()["success"], json!({"0": "ALLRW222"}));
}

async fn authorize_upload(api: &Api, item: &str, key: &ApiToken) -> Response {
    api.post(&Library::Group(GROUP).path(&format!("/items/{item}/file")))
        .key(key)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", HELLO_MD5),
            ("filename", "group.pdf"),
            ("filesize", "5"),
            ("mtime", "1700000000000"),
        ])
        .send()
        .await
}

async fn upload_key(api: &Api, item: &str, key: &ApiToken) -> Upload {
    let authorized = authorize_upload(api, item, key).await;
    assert_eq!(authorized.status, StatusCode::OK, "{item}: {authorized:?}");
    Upload::parse(&authorized.json())
}

async fn upload(api: &Api, upload: &Upload) -> StatusCode {
    upload.send(api, b"hello").await.status
}

async fn register(api: &Api, item: &str, key: &ApiToken, upload: &str) -> StatusCode {
    api.post(&Library::Group(GROUP).path(&format!("/items/{item}/file")))
        .key(key)
        .form(&[("upload", upload)])
        .send()
        .await
        .status
}

fn count(server: &Server, table: &str, item: &str) -> String {
    server.sql(&format!(
        "select count(*) from {table} where library_id = {GROUP_LIBRARY} and item_key = '{item}'"
    ))
}

#[tokio::test]
async fn all_groups_file_access_follows_the_live_role_and_membership() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let key = &keys.bob_full.token;
    let group = Library::Group(GROUP);
    let item = group.path("/items/PRIVATCH");
    let file = format!("{item}/file");
    let view = format!("{file}/view/url");
    let membership = format!("where group_id = {GROUP} and user_id = {BOB}");
    server.sql(&format!(
        "insert into api_key_all_groups_permissions (api_key_id, library, write)
         values ({}, true, true);
         insert into object (library_id, kind, key, version, data)
         select {GROUP_LIBRARY}, kind, key, version, data - 'collections'
         from object where library_id = {BOB_LIBRARY} and kind = 'item' and key = 'PRIVATCH'",
        keys.bob_full.id
    ));
    let authorize = || authorize_upload(&api, "PRIVATCH", key);
    assert_eq!(authorize().await.status, StatusCode::FORBIDDEN);

    server.sql(&format!(
        "update group_memberships set role = 'admin' {membership}"
    ));
    let pending = upload_key(&api, "PRIVATCH", key).await;
    assert_eq!(upload(&api, &pending).await, StatusCode::CREATED);
    assert_eq!(
        register(&api, "PRIVATCH", key, &pending.key).await,
        StatusCode::NO_CONTENT
    );

    server.sql(&format!(
        "update group_memberships set role = 'member' {membership}"
    ));
    let before = seed::admission_snapshot(&server);
    assert_eq!(authorize().await.status, StatusCode::FORBIDDEN);
    assert_eq!(status(&api, &item, key).await, StatusCode::OK);
    let view_url = get(&api, &view, key).await;
    assert_eq!(view_url.status, StatusCode::OK);
    let view_href = std::str::from_utf8(&view_url.body).expect("file view URL");
    let redirect = get(&api, &file, key).await;
    assert_eq!(redirect.status, StatusCode::FOUND);
    let url = redirect.single("Location").expect("signed download");
    let response = api.url(Method::GET, view_href).send().await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, b"hello");

    server.sql(&format!("delete from group_memberships {membership}"));
    assert_eq!(
        status(&api, &group.path(""), key).await,
        StatusCode::NOT_FOUND
    );
    for path in [&item, &file, &view] {
        let denied = get(&api, path, key).await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{path}");
        assert_eq!(denied.header("Location"), None);
        assert_eq!(denied.body, b"group access denied");
    }
    let denied = api.request(Method::HEAD, &file).key(key).send().await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);
    assert_eq!(denied.header("Location"), None);
    assert!(denied.body.is_empty());
    assert_eq!(authorize().await.status, StatusCode::FORBIDDEN);
    assert_eq!(seed::admission_snapshot(&server), before);
    let original = api.url(Method::GET, url).send().await;
    assert_eq!(original.status, StatusCode::OK);
    assert_eq!(original.body, response.body);
    assert_eq!(
        status(&api, &file, &keys.owner.token).await,
        StatusCode::FOUND
    );
}

#[tokio::test]
async fn group_files_revalidate_policy_and_grants_across_upload_steps() {
    let (server, keys) = seed::key_auth_server().await;
    let writer = group_writer(&server);
    server.sql(&format!(
        r#"update library set version = 18 where id = {GROUP_LIBRARY};
           insert into object (library_id, kind, key, version, data)
           values ({GROUP_LIBRARY}, 'item', 'XLDATT22', 18,
                   '{{"key":"XLDATT22","version":18,"itemType":"attachment",
                     "linkMode":"imported_file","filename":"existing.pdf"}}'),
                  ({GROUP_LIBRARY}, 'item', 'STALAT22', 21,
                   '{{"key":"STALAT22","version":21,"itemType":"attachment",
                     "linkMode":"imported_file","filename":"stale.pdf"}}')"#
    ));
    let api = server.api();
    let owner = &keys.owner.token;
    let reader = &keys.bob_reader.token;
    let group = Library::Group(GROUP);
    let file = group.path("/items/XLDATT22/file");

    let stale_item = upload_key(&api, "STALAT22", owner).await;
    assert_eq!(upload(&api, &stale_item).await, StatusCode::CREATED);
    server.sql(&format!(
        r#"update object set data = data || '{{"itemType":"book"}}'
           where library_id = {GROUP_LIBRARY} and kind = 'item' and key = 'STALAT22'"#
    ));
    assert_eq!(
        register(&api, "STALAT22", owner, &stale_item.key).await,
        StatusCode::CONFLICT
    );
    assert_eq!(count(&server, "file", "STALAT22"), "0");
    assert_eq!(
        server.sql(&format!(
            "select string_agg(state, ',') from pending_uploads
             where library_id = {GROUP_LIBRARY} and item_key = 'STALAT22'"
        )),
        "discarded"
    );

    let refused = authorize_upload(&api, "XLDATT22", &writer).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");

    server.sql(&format!(
        "update groups set file_editing = 'members' where id = {GROUP}"
    ));
    let revoked_before_register = upload_key(&api, "XLDATT22", &writer).await;
    assert_eq!(
        upload(&api, &revoked_before_register).await,
        StatusCode::CREATED
    );
    let server = server
        .restart(seed::key_auth_config())
        .await
        .expect("server restarts");
    let api = server.api();
    revoke_group_writer(&server);
    assert_eq!(
        register(&api, "XLDATT22", &writer, &revoked_before_register.key).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(count(&server, "file", "XLDATT22"), "0");
    grant_group_writer(&server);
    server.sql(&format!(
        "update groups set file_editing = 'admins' where id = {GROUP}"
    ));

    let owner_upload = upload_key(&api, "XLDATT22", owner).await;
    assert_eq!(upload(&api, &owner_upload).await, StatusCode::CREATED);
    assert_eq!(
        register(&api, "XLDATT22", owner, &owner_upload.key).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(status(&api, &file, reader).await, StatusCode::FOUND);
    let blob_key = server.sql(&format!(
        "select blob_key from file where library_id = {GROUP_LIBRARY} and item_key = 'XLDATT22'"
    ));
    assert!(
        blob_key.starts_with(&format!("libraries/{GROUP_LIBRARY}/uploads/")),
        "{blob_key}"
    );

    let items = group.path("/items");
    let removed = write(
        &api,
        Method::DELETE,
        &group.path("/items?itemKey=XLDATT22"),
        owner,
        server.library_version(GROUP_LIBRARY),
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert_eq!(count(&server, "file", "XLDATT22"), "0");
    assert_eq!(status(&api, &file, reader).await, StatusCode::NOT_FOUND);

    let restored = write(
        &api,
        Method::POST,
        &items,
        owner,
        server.library_version(GROUP_LIBRARY),
        Some(json!([{
            "key": "XLDATT22", "itemType": "attachment",
            "linkMode": "imported_file", "filename": "existing.pdf"
        }])),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{restored:?}");
    assert_eq!(restored.json()["failed"], json!({}), "{restored:?}");
    assert_eq!(status(&api, &file, reader).await, StatusCode::NOT_FOUND);
    let replacement = upload_key(&api, "XLDATT22", owner).await;
    assert_eq!(upload(&api, &replacement).await, StatusCode::CREATED);
    assert_eq!(
        register(&api, "XLDATT22", owner, &replacement.key).await,
        StatusCode::NO_CONTENT
    );

    let deleted = write(
        &api,
        Method::DELETE,
        &group.path("/items?itemKey=XLDATT22"),
        owner,
        server.library_version(GROUP_LIBRARY),
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(count(&server, "file", "XLDATT22"), "0");
    assert_eq!(status(&api, &file, reader).await, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn private_group_bulk_settings_accept_an_omitted_version_guard() {
    let (server, keys) = seed::key_auth_server().await;
    settings::verify_bulk_settings(&server.api(), Library::Group(GROUP), &keys.owner.token).await;
}

#[tokio::test]
async fn deleting_a_group_file_attachment_drops_every_members_page_setting() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data) values
        ({GROUP_LIBRARY}, 'item', 'GPDF2222', 17,
         '{{"key":"GPDF2222","version":17,"itemType":"attachment","linkMode":"imported_file"}}'),
        ({GROUP_LIBRARY}, 'item', 'GLNK2222', 17,
         '{{"key":"GLNK2222","version":17,"itemType":"attachment","linkMode":"linked_url"}}');
        insert into setting (library_id, key, version, value)
        select library_id, key, 1, '1'
        from (values ({OWNER_LIBRARY}), ({BOB_LIBRARY})) as libraries (library_id)
        cross join (values ('lastPageIndex_g{GROUP}_GPDF2222'),
                           ('lastPageIndex_g{GROUP}_GLNK2222'),
                           ('lastPageIndex_u_GPDF2222')) as keys (key)"#,
        BOB_LIBRARY = seed::BOB_LIBRARY,
    ));
    let personal = || {
        server.sql(&format!(
            "select string_agg(id || ':' || version, ',' order by id) from library
             where id in ({OWNER_LIBRARY}, {})",
            seed::BOB_LIBRARY
        ))
    };
    let before = personal();

    let deleted = send(
        &api,
        Method::DELETE,
        &Library::Group(GROUP).path("/items?itemKey=GPDF2222,GLNK2222"),
        &keys.owner.token,
        Some("17"),
        None,
    )
    .await;

    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(
        server.sql(&format!(
            "select string_agg(library_id || ':' || key, ',' order by library_id, key)
             from setting where library_id in ({OWNER_LIBRARY}, {})",
            seed::BOB_LIBRARY
        )),
        format!(
            "{o}:lastPageIndex_g{GROUP}_GLNK2222,{o}:lastPageIndex_u_GPDF2222,\
             {b}:lastPageIndex_g{GROUP}_GLNK2222,{b}:lastPageIndex_u_GPDF2222",
            b = seed::BOB_LIBRARY,
            o = OWNER_LIBRARY,
        )
    );
    assert_eq!(personal(), before);
    assert_eq!(
        server.sql(&format!(
            "select count(*) from deletion where library_id in ({OWNER_LIBRARY}, {})",
            seed::BOB_LIBRARY
        )),
        "0"
    );
}

#[tokio::test]
async fn a_bulk_page_settings_write_crossing_a_group_attachment_delete_never_answers_500() {
    let body = json!({
        format!("lastPageIndex_g{GROUP}_GPDFB222"): {"value": 5},
        format!("lastPageIndex_g{GROUP}_GPDFA222"): {"value": 5},
    });
    page_settings_crossing_a_group_attachment_delete(Method::POST, String::new(), Some(body)).await;
}

#[tokio::test]
async fn a_bulk_page_settings_delete_crossing_a_group_attachment_delete_never_answers_500() {
    let query =
        format!("?settingKey=lastPageIndex_g{GROUP}_GPDFB222,lastPageIndex_g{GROUP}_GPDFA222");
    page_settings_crossing_a_group_attachment_delete(Method::DELETE, query, None).await;
}

async fn page_settings_crossing_a_group_attachment_delete(
    method: Method,
    query: String,
    body: Option<Value>,
) {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let bob_library = seed::BOB_LIBRARY;
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data) values
        ({GROUP_LIBRARY}, 'item', 'GPDFA222', 17,
         '{{"key":"GPDFA222","version":17,"itemType":"attachment","linkMode":"imported_file"}}'),
        ({GROUP_LIBRARY}, 'item', 'GPDFB222', 17,
         '{{"key":"GPDFB222","version":17,"itemType":"attachment","linkMode":"imported_file"}}');
        insert into setting (library_id, key, version, value) values
        ({bob_library}, 'lastPageIndex_g{GROUP}_GPDFA222', 1, '1'),
        ({bob_library}, 'lastPageIndex_g{GROUP}_GPDFB222', 1, '1');
        insert into deletion (library_id, kind, key, version)
        values ({GROUP_LIBRARY}, 'item', 'GPDFB222', 1)"#
    ));
    let bob_before = server.library_version(bob_library);
    let remove = {
        let (api, key) = (api.clone(), keys.owner.token.clone());
        move || {
            let (api, key) = (api.clone(), key.clone());
            tokio::spawn(async move {
                let path = Library::Group(GROUP).path("/items?itemKey=GPDFA222,GPDFB222");
                send(&api, Method::DELETE, &path, &key, Some("17"), None).await
            })
        }
    };
    let write = {
        let (api, key) = (api.clone(), keys.bob_full.token.clone());
        let path = Library::User(BOB).path(&format!("/settings{query}"));
        move || {
            let (api, key, path) = (api.clone(), key.clone(), path.clone());
            let (method, body) = (method.clone(), body.clone());
            tokio::spawn(async move { send(&api, method, &path, &key, None, body).await })
        }
    };

    let holder = Holder::begin(
        &server,
        &format!(
            "select 1 from deletion
             where library_id = {GROUP_LIBRARY} and kind = 'item' and key = 'GPDFB222'
             for update"
        ),
    );
    let deleting = remove();
    let delete_pid =
        lock_waiters(&server, holder.pid, "insert into deletion", 1, &[&deleting]).await[0];
    let writing = write();
    blocked_by(&server, delete_pid, &[&deleting, &writing]).await;
    holder.rollback();

    let deleted = deleting.await.expect("delete task");
    let written = writing.await.expect("settings task");
    settled(&server, "attachment delete", deleted, remove).await;
    settled(&server, "settings write", written, write).await;
    assert_eq!(
        server.sql(&format!(
            "select count(*) from object
             where library_id = {GROUP_LIBRARY} and key in ('GPDFA222', 'GPDFB222')"
        )),
        "0"
    );
    assert_eq!(
        server.library_version(bob_library),
        LibraryVersion::new(bob_before.get() + 1)
    );
    assert_eq!(server.sql_errors("40P01"), Vec::<String>::new());
}

async fn settled(
    server: &Server<'_>,
    name: &str,
    answered: Response,
    retry: impl FnOnce() -> JoinHandle<Response>,
) {
    let answered = if answered.status == StatusCode::SERVICE_UNAVAILABLE {
        let delay = answered.single("Retry-After").map(str::parse::<u64>);
        assert!(matches!(delay, Ok(Ok(1..))), "{name}: {answered:?}");
        retry().await.expect("retry task")
    } else {
        answered
    };
    assert_eq!(
        answered.status,
        StatusCode::NO_CONTENT,
        "{name}: {answered:?}; deadlocks: {:?}",
        server.sql_errors("40P01")
    );
}
