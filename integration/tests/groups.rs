use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, HeaderError, Response};
use crate::support::ids::{ApiToken, GroupId, Library, LibraryId, LibraryVersion, UserId};
use crate::support::seed::{self, BOB, DISABLED_MEMBER, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, OWNER};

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
            "alternate": {"href": "https://www.zotero.org/groups/303", "type": "text/html"},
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
