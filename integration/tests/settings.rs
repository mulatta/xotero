use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, HeaderError, Response};
use crate::support::fixtures::{listing_server, send_fixture, Fixture, Scope};
use crate::support::ids::{ApiToken, Library, LibraryId, LibraryVersion};
use crate::support::login::web_session;
use crate::support::seed::{digest, key_auth_server, BOB, BOB_LIBRARY, GROUP, GROUP_LIBRARY};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::settings::verify_bulk_settings;

const PERSONAL: Library = Library::User(OWNER);

async fn start(owner: &ApiToken) -> Server<'static> {
    let config = ServerConfig::owner_keys(KeySpec::read_write(owner), vec![]);
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

async fn send(
    api: &Api,
    method: Method,
    path: &str,
    key: &ApiToken,
    guard: Option<LibraryVersion>,
    body: Option<Value>,
) -> Response {
    let mut request = api.request(method, &PERSONAL.path(path)).key(key);
    if let Some(guard) = guard {
        request = request.unmodified_since(guard);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.send().await
}

async fn get_json(api: &Api, path: &str, key: &ApiToken) -> Value {
    let response = send(api, Method::GET, path, key, None, None).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response.json()
}

#[tokio::test]
async fn settings_round_trip_through_write_read_and_delete() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    let api = server.api();
    let version = || server.library_version(OWNER_LIBRARY);
    let colors = json!([{"name": "x", "color": "#fff"}]);

    let before = version();
    let written = send(
        &api,
        Method::POST,
        "/settings",
        &owner,
        Some(before),
        Some(json!({"tagColors": {"value": colors}})),
    )
    .await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    let saved = version();
    assert_eq!(saved.get(), before.get() + 1);
    assert_eq!(written.version(), Ok(saved));
    let setting = json!({"value": colors, "version": saved.get()});
    let settings = json!({"tagColors": setting.clone()});
    for (path, expected) in [("/settings", &settings), ("/settings/tagColors", &setting)] {
        let read = send(&api, Method::GET, path, &owner, None, None).await;
        assert_eq!(read.status, StatusCode::OK, "{path}: {read:?}");
        assert_eq!(read.version(), Ok(saved));
        assert_eq!(read.header("content-type"), Some("application/json"));
        assert_eq!(&read.json(), expected);
    }
    let unchanged = api
        .get(&PERSONAL.path("/settings"))
        .key(&owner)
        .header("If-Modified-Since-Version", &saved.get().to_string())
        .send()
        .await;
    assert_eq!(unchanged.status, StatusCode::NOT_MODIFIED);
    assert_eq!(unchanged.version(), Ok(saved));
    assert!(unchanged.body.is_empty());
    assert_eq!(unchanged.header("content-type"), None);

    let stale = send(
        &api,
        Method::POST,
        "/settings",
        &owner,
        Some(before),
        Some(json!({"k": {"value": 1}})),
    )
    .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");
    assert_eq!(version(), saved);
    assert_eq!(get_json(&api, "/settings", &owner).await, settings);

    let removed = send(
        &api,
        Method::DELETE,
        "/settings?settingKey=tagColors",
        &owner,
        Some(saved),
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    assert_eq!(version().get(), saved.get() + 1);
    assert_eq!(removed.version(), Ok(version()));
    assert_eq!(get_json(&api, "/settings", &owner).await, json!({}));
    let deleted = get_json(&api, "/deleted?since=0", &owner).await;
    assert_eq!(deleted["settings"], json!(["tagColors"]), "{deleted}");
}

#[tokio::test]
async fn personal_bulk_settings_accept_an_omitted_version_guard() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    verify_bulk_settings(&server.api(), PERSONAL, &owner).await;
}

fn setting_state(server: &Server, library: LibraryId, key: &str) -> Value {
    serde_json::from_str(&server.sql(&format!(
        "select jsonb_build_object('library', l.version,
           'version', s.version, 'value', s.value, 'deleted', d.version)
         from library l
         left join setting s on s.library_id = l.id and s.key = '{key}'
         left join deletion d on d.library_id = l.id and d.kind = 'setting' and d.key = '{key}'
         where l.id = {library}"
    )))
    .expect("setting state is JSON")
}

fn seed_setting(
    server: &Server,
    library: LibraryId,
    key: &str,
    version: i64,
    value: &Value,
    library_version: i64,
) {
    server.sql(&format!(
        "insert into setting (library_id, key, version, value)
         values ({library}, '{key}', {version}, '{value}');
         update library set version = {library_version} where id = {library}",
        value = value.to_string().replace('\'', "''"),
    ));
}

#[tokio::test]
async fn settings_since_filters_each_setting_and_the_header_checks_the_library() {
    let listing = listing_server().await;
    let api = listing.server.api();
    for scope in Scope::BOTH {
        let colors = tag_colors(scope.name());
        seed_setting(&listing.server, scope.id(), "tagColors", 15, &colors, 18);
        seed_setting(
            &listing.server,
            scope.id(),
            "autoRenameFiles",
            17,
            &json!(true),
            18,
        );
        let recent = json!({"autoRenameFiles": {"value": true, "version": 17}});
        let mut all = recent.clone();
        all["tagColors"] = json!({"value": colors, "version": 15});
        let empty = json!({});
        let get = async |query: &str, header: Option<&str>| {
            let path = scope.library().path(&format!("/settings{query}"));
            let mut request = api.get(&path).key(&listing.key);
            if let Some(value) = header {
                request = request.header("If-Modified-Since-Version", value);
            }
            request.send().await
        };
        for (query, header, expected) in [
            ("", None, &all),
            ("?since=", None, &all),
            ("?since=0", None, &all),
            ("?since=14", None, &all),
            ("?since=15", None, &recent),
            ("?since=1.5e1", None, &recent),
            ("?since=15.5", None, &recent),
            ("?since=17", None, &empty),
            ("?since=18", None, &empty),
            ("?since=19", None, &empty),
            ("?since=15", Some("17"), &recent),
            ("?since=18", Some("17"), &empty),
            ("?since=15", Some("invalid"), &recent),
        ] {
            let response = get(query, header).await;
            let case = format!("{scope:?} {query} header={header:?}");
            assert_eq!(response.status, StatusCode::OK, "{case}");
            assert_eq!(response.version(), Ok(LibraryVersion::new(18)), "{case}");
            assert_eq!(&response.json(), expected, "{case}");
        }
        for value in ["18", "19"] {
            for query in ["?since=15", "?since=invalid"] {
                let response = get(query, Some(value)).await;
                assert_eq!(response.status, StatusCode::NOT_MODIFIED, "{response:?}");
                assert_eq!(response.version(), Ok(LibraryVersion::new(18)));
                assert!(response.body.is_empty());
            }
        }
        for query in ["?since=invalid", "?since=15&since=16"] {
            let response = get(query, None).await;
            assert_eq!(response.status, StatusCode::BAD_REQUEST, "{response:?}");
            assert_eq!(response.version(), Err(HeaderError::Missing));
            assert_eq!(
                response.body.as_slice(),
                b"Invalid value for 'since' parameter"
            );
        }
    }
}

async fn check_setting_fixture(server: &Server<'_>, fixture: &Fixture, key: &ApiToken) {
    let contract = &fixture.contract;
    let response = send_fixture(server, fixture, key).await;
    assert_eq!(
        response.status, fixture.response.status,
        "{contract}: {response:?}"
    );
    for name in ["Content-Type", "Last-Modified-Version"] {
        assert_eq!(
            response.single(name),
            fixture.header(name),
            "{contract} {name}"
        );
    }
    match &fixture.response.body {
        Value::Null => assert!(response.body.is_empty(), "{contract}: {response:?}"),
        body => assert_eq!(&response.json(), body, "{contract}"),
    }
}

#[tokio::test]
async fn personal_and_private_group_settings_read_and_single_writes_match_fixtures() {
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        let original = fixtures.get("setting.get").response.body;
        let version = original["version"].as_i64().expect("setting version");
        let read_version = fixtures.get("settings.read").response_version();
        for (suffix, method) in [
            ("settings.read", Method::GET),
            ("setting.get", Method::GET),
            ("setting.put", Method::PUT),
            ("setting.delete", Method::DELETE),
        ] {
            let listing = listing_server().await;
            let server = &listing.server;
            let fixture = fixtures.get(suffix);
            let contract = &fixture.contract;
            assert_eq!(fixture.request.method, method, "{contract}");
            assert!(fixture.request.query.is_empty(), "{contract}");
            let starting = if method == Method::GET {
                read_version
            } else {
                version
            };
            seed_setting(
                server,
                scope.id(),
                "tagColors",
                version,
                &original["value"],
                starting,
            );
            check_setting_fixture(server, &fixture, &listing.key).await;
            let target = match method {
                Method::GET => json!({
                    "library": read_version,
                    "version": version,
                    "value": original["value"],
                    "deleted": null,
                }),
                Method::PUT => {
                    let written = fixture.response_version();
                    json!({
                        "library": written,
                        "version": written,
                        "value": fixture.request.body["value"],
                        "deleted": null,
                    })
                }
                _ => {
                    let deleted = fixture.response_version();
                    json!({"library": deleted, "version": null, "value": null, "deleted": deleted})
                }
            };
            assert_eq!(
                setting_state(server, scope.id(), "tagColors"),
                target,
                "{contract}"
            );
        }
    }
}

const MEMBER_KEY_ID: i64 = 7109;

fn group_member(server: &Server, token: &ApiToken) {
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {BOB}, 'member');
         insert into api_keys (id, user_id, name, token_hash)
         values ({MEMBER_KEY_ID}, {BOB}, 'setting fixture member', decode('{hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library) values ({MEMBER_KEY_ID}, true);
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({MEMBER_KEY_ID}, {BOB}, {GROUP}, true, true)",
        hash = digest(token),
    ));
}

#[tokio::test]
async fn personal_and_private_group_setting_rejections_match_fixtures() {
    let member = ApiToken::new("fixture-member-key");
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        let color = fixtures.get("setting.get").response.body["value"].clone();
        let mut cases = vec![
            ("setting-missing", "tagColors", 18, None, false),
            ("setting-stale", "tagColors", 19, Some((18, color)), false),
        ];
        if let Scope::PrivateGroup = scope {
            cases.push((
                "admin-only-setting",
                "attachmentRenameTemplate",
                18,
                Some((17, json!("{{ creator }}"))),
                true,
            ));
        }
        for (suffix, key, starting, setting, as_member) in cases {
            let listing = listing_server().await;
            let server = &listing.server;
            group_member(server, &member);
            let fixture = fixtures.get(&format!("failure.{suffix}"));
            let contract = &fixture.contract;
            assert_eq!(fixture.path_key(), key, "{contract}");
            assert!(fixture.request.query.is_empty(), "{contract}");
            let before = match &setting {
                Some((version, value)) => {
                    seed_setting(server, scope.id(), key, *version, value, starting);
                    json!({"library": starting, "version": version, "value": value, "deleted": null})
                }
                None => {
                    server.sql(&format!(
                        "update library set version = {starting} where id = {}",
                        scope.id()
                    ));
                    json!({"library": starting, "version": null, "value": null, "deleted": null})
                }
            };
            assert_eq!(setting_state(server, scope.id(), key), before, "{contract}");
            let credentials = if as_member { &member } else { &listing.key };
            check_setting_fixture(server, &fixture, credentials).await;
            assert_eq!(setting_state(server, scope.id(), key), before, "{contract}");
        }
    }
}

#[tokio::test]
async fn personal_and_private_group_bulk_settings_record_fixture_response_media_types() {
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        let posted = fixtures.get("settings.bulk.post").request.body["tagColors"].clone();
        let version = posted["version"].as_i64().expect("posted version");
        for (suffix, method, seed) in [
            ("settings.bulk.post", Method::POST, json!([])),
            (
                "settings.bulk.delete",
                Method::DELETE,
                posted["value"].clone(),
            ),
        ] {
            let listing = listing_server().await;
            let server = &listing.server;
            let fixture = fixtures.get(suffix);
            let contract = &fixture.contract;
            assert_eq!(fixture.request.method, method, "{contract}");
            let query: &[(String, String)] = if method == Method::DELETE {
                &[("settingKey".to_owned(), "tagColors".to_owned())]
            } else {
                &[]
            };
            assert_eq!(fixture.request.query, query, "{contract}");
            seed_setting(server, scope.id(), "tagColors", version, &seed, version);
            let response = send_fixture(server, &fixture, &listing.key).await;
            assert_eq!(
                (response.status, fixture.response.status),
                (StatusCode::NO_CONTENT, StatusCode::NO_CONTENT),
                "{contract}: {response:?}"
            );
            assert!(response.body.is_empty(), "{contract}: {response:?}");
            assert_eq!(fixture.response.body, Value::Null, "{contract}");
            assert_eq!(
                response.single("Last-Modified-Version"),
                fixture.header("Last-Modified-Version"),
                "{contract}"
            );
            assert_eq!(
                (
                    fixture.header("Content-Type"),
                    response.single("Content-Type")
                ),
                (Err(HeaderError::Missing), Err(HeaderError::Missing)),
                "{contract}"
            );
            let written = fixture.response_version();
            let expected = if method == Method::POST {
                json!({"library": written, "version": written, "value": posted["value"], "deleted": null})
            } else {
                json!({"library": written, "version": null, "value": null, "deleted": written})
            };
            assert_eq!(
                setting_state(server, scope.id(), "tagColors"),
                expected,
                "{contract}"
            );
        }
    }
}

#[derive(Debug, PartialEq)]
struct Reply {
    status: StatusCode,
    version: Option<LibraryVersion>,
    body: Value,
}

impl Reply {
    fn head(&self) -> (StatusCode, Option<LibraryVersion>) {
        (self.status, self.version)
    }

    fn error(&self) -> &str {
        self.body["error"]
            .as_str()
            .unwrap_or_else(|| panic!("{self:?}"))
    }
}

fn written(status: StatusCode, version: i64) -> Reply {
    Reply {
        status,
        version: Some(LibraryVersion::new(version)),
        body: Value::Null,
    }
}

fn at(version: i64) -> Option<LibraryVersion> {
    Some(LibraryVersion::new(version))
}

struct Caller<'a> {
    api: &'a Api,
    key: &'a ApiToken,
}

impl Caller<'_> {
    async fn send(
        &self,
        method: Method,
        path: &str,
        data: Option<Value>,
        guard: Option<String>,
    ) -> Reply {
        let mut request = self.api.request(method, path).key(self.key);
        if let Some(guard) = guard {
            request = request.header("If-Unmodified-Since-Version", &guard);
        }
        if let Some(data) = data {
            request = request.json(&data);
        }
        let response = request.send().await;
        let version = match response.version() {
            Ok(version) => Some(version),
            Err(HeaderError::Missing) => None,
            Err(error) => panic!("{path}: {error:?} in {response:?}"),
        };
        let body = match response.single("Content-Type") {
            Ok("application/json") => response.json(),
            _ if response.body.is_empty() => Value::Null,
            _ => Value::String(String::from_utf8_lossy(&response.body).into_owned()),
        };
        Reply {
            status: response.status,
            version,
            body,
        }
    }

    async fn get(&self, path: &str) -> Reply {
        self.send(Method::GET, path, None, None).await
    }

    async fn put(&self, path: &str, data: Value, guard: Option<String>) -> Reply {
        self.send(Method::PUT, path, Some(data), guard).await
    }

    async fn delete(&self, path: &str, guard: Option<String>) -> Reply {
        self.send(Method::DELETE, path, None, guard).await
    }
}

fn guard(version: impl ToString) -> Option<String> {
    Some(version.to_string())
}

async fn seed_through_api(alice: &Caller<'_>, path: &str, name: &str, value: Value) -> i64 {
    let read = alice.get(path).await;
    assert_eq!(read.status, StatusCode::OK, "{path}: {read:?}");
    let version = read.version.expect("settings version").get();
    let saved = alice
        .send(
            Method::POST,
            path,
            Some(json!({name: {"value": value}})),
            guard(version),
        )
        .await;
    assert_eq!(
        saved,
        written(StatusCode::NO_CONTENT, version + 1),
        "{path}"
    );
    version + 1
}

#[tokio::test]
async fn single_settings_use_object_versions_and_isolate_personal_and_group_writes() {
    let listing = listing_server().await;
    let server = &listing.server;
    let member_key = ApiToken::new("bob-settings-writer");
    let reader_key = ApiToken::new("bob-settings-reader");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into api_keys (id, user_id, name, token_hash) values
         (7201, {BOB}, 'Bob writer', decode('{member_hash}', 'hex')),
         (7202, {BOB}, 'Bob reader', decode('{reader_hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values (7201, true, true, true, true), (7202, true, true, false, true);
         insert into api_key_all_groups_permissions (api_key_id, library, write)
         values (7201, true, true), (7202, true, false)",
        member_hash = digest(&member_key),
        reader_hash = digest(&reader_key),
    ));
    let api = server.api();
    let alice = Caller {
        api: &api,
        key: &listing.key,
    };
    let member = Caller {
        api: &api,
        key: &member_key,
    };
    let reader = Caller {
        api: &api,
        key: &reader_key,
    };
    let personal = Scope::Personal.library().path("/settings");
    let group = Scope::PrivateGroup.library().path("/settings");
    let key = "tagColors";
    let personal_setting = format!("{personal}/{key}");
    let group_setting = format!("{group}/{key}");
    let protected_setting = format!("{group}/attachmentRenameTemplate");
    let personal_colors = json!([{"name": "personal", "color": "#ff6666"}]);
    let group_colors = json!([{"name": "group", "color": "#6666ff"}]);

    let personal_version = seed_through_api(&alice, &personal, key, personal_colors.clone()).await;
    let group_version = seed_through_api(&alice, &group, key, group_colors.clone()).await;
    let library = seed_through_api(&alice, &group, "autoRenameFiles", json!(true)).await;
    assert_eq!(
        (personal_version, group_version, library),
        (15, 15, 16),
        "personal and group libraries start at the seed version"
    );

    for (path, version, value) in [
        (&personal_setting, personal_version, &personal_colors),
        (&group_setting, group_version, &group_colors),
    ] {
        assert_eq!(
            alice.get(path).await,
            Reply {
                status: StatusCode::OK,
                version: at(version),
                body: json!({"value": value, "version": version}),
            },
            "{path}"
        );
    }
    for path in [&personal, &group] {
        let missing = alice.get(&format!("{path}/missing")).await;
        assert_eq!(missing.head(), (StatusCode::NOT_FOUND, None), "{path}");
        assert_eq!(missing.error(), "Setting not found", "{path}");
    }

    for data in [
        json!({"value": []}),
        json!({"value": group_colors, "version": null}),
    ] {
        assert_eq!(
            alice.put(&group_setting, data.clone(), None).await.head(),
            (StatusCode::PRECONDITION_REQUIRED, None),
            "{data}"
        );
    }
    for (version, expected) in [
        (
            json!(-1),
            (StatusCode::PRECONDITION_FAILED, at(group_version)),
        ),
        (
            json!("-1"),
            (StatusCode::PRECONDITION_FAILED, at(group_version)),
        ),
        (json!("invalid"), (StatusCode::BAD_REQUEST, None)),
    ] {
        let data = json!({"value": group_colors, "version": version});
        assert_eq!(
            alice.put(&group_setting, data, None).await.head(),
            expected,
            "body version {version}"
        );
    }
    for (data, condition, expected) in [
        (
            json!({"value": group_colors}),
            "-1".to_owned(),
            (StatusCode::PRECONDITION_FAILED, at(group_version)),
        ),
        (
            json!({"value": [], "version": group_version}),
            "invalid".to_owned(),
            (StatusCode::BAD_REQUEST, None),
        ),
        (
            json!({"value": []}),
            (group_version - 1).to_string(),
            (StatusCode::PRECONDITION_FAILED, at(group_version)),
        ),
        (
            json!({"value": [], "version": group_version}),
            (group_version + 1).to_string(),
            (StatusCode::BAD_REQUEST, None),
        ),
    ] {
        assert_eq!(
            alice
                .put(&group_setting, data.clone(), guard(&condition))
                .await
                .head(),
            expected,
            "{data} under {condition}"
        );
    }
    assert_eq!(
        alice.get(&group).await.head(),
        (StatusCode::OK, at(library))
    );

    for data in [
        json!({"value": group_colors}),
        json!({"value": group_colors, "version": group_version.to_string()}),
        json!({"value": group_colors, "version": null}),
    ] {
        assert_eq!(
            alice
                .put(&group_setting, data.clone(), guard(group_version))
                .await,
            written(StatusCode::NO_CONTENT, library),
            "an unchanged {data} keeps the library version"
        );
    }
    assert_eq!(
        alice.get(&group_setting).await.head(),
        (StatusCode::OK, at(group_version))
    );

    server.sql(&format!(
        "insert into group_memberships (group_id, user_id, role) values ({GROUP}, {BOB}, 'member')"
    ));
    assert_eq!(
        reader.get(&group_setting).await.head(),
        (StatusCode::OK, at(group_version))
    );
    assert_eq!(
        member.delete(&protected_setting, None).await.head(),
        (StatusCode::NOT_FOUND, None)
    );
    assert_eq!(
        reader.delete(&protected_setting, None).await.status,
        StatusCode::FORBIDDEN
    );
    let denied = member
        .put(&protected_setting, json!({"value": "{{ title }}"}), None)
        .await;
    assert_eq!(denied.head(), (StatusCode::FORBIDDEN, None));
    assert_eq!(denied.error(), "Setting write denied");
    assert_eq!(
        member
            .put(
                &group_setting,
                json!({"value": personal_colors, "version": group_version.to_string()}),
                None,
            )
            .await,
        written(StatusCode::NO_CONTENT, library + 1)
    );
    let stale = alice
        .put(
            &group_setting,
            json!({"value": group_colors}),
            guard(group_version),
        )
        .await;
    assert_eq!(
        stale.head(),
        (StatusCode::PRECONDITION_FAILED, at(library + 1))
    );
    assert_eq!(stale.error(), "Setting version does not match");
    assert_eq!(
        alice.get(&group).await.head(),
        (StatusCode::OK, at(library + 1))
    );
    assert_eq!(
        alice.get(&group_setting).await,
        Reply {
            status: StatusCode::OK,
            version: at(library + 1),
            body: json!({"value": personal_colors, "version": library + 1}),
        }
    );

    assert_eq!(
        reader.delete(&group_setting, None).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        alice.delete(&group_setting, None).await,
        written(StatusCode::NO_CONTENT, library + 2)
    );
    assert_eq!(
        alice.delete(&group_setting, None).await.head(),
        (StatusCode::NOT_FOUND, None)
    );
    assert_eq!(
        alice.get(&group_setting).await.head(),
        (StatusCode::NOT_FOUND, None)
    );
    let remaining = alice.get(&group).await;
    assert_eq!(remaining.head(), (StatusCode::OK, at(library + 2)));
    assert_eq!(remaining.body.get(key), None, "{remaining:?}");
    assert_eq!(
        remaining.body["autoRenameFiles"]["value"], true,
        "{remaining:?}"
    );
    let deleted_since = Scope::PrivateGroup
        .library()
        .path(&format!("/deleted?since={}", library + 1));
    let deleted = alice.get(&deleted_since).await;
    assert_eq!(deleted.status, StatusCode::OK, "{deleted:?}");
    assert_eq!(deleted.body["settings"], json!([key]), "{deleted:?}");
    assert_eq!(
        alice.get(&personal_setting).await,
        Reply {
            status: StatusCode::OK,
            version: at(personal_version),
            body: json!({"value": personal_colors, "version": personal_version}),
        },
        "the group delete left the personal setting alone"
    );

    assert_eq!(
        alice
            .put(&group_setting, json!({"value": group_colors}), guard(1))
            .await
            .status,
        StatusCode::PRECONDITION_FAILED
    );
    for (version, status) in [
        (json!(-1), StatusCode::PRECONDITION_FAILED),
        (json!("-1"), StatusCode::PRECONDITION_FAILED),
        (json!("0.5"), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(
            alice
                .put(
                    &group_setting,
                    json!({"value": group_colors, "version": version}),
                    None
                )
                .await
                .status,
            status,
            "recreate with body version {version}"
        );
    }
    assert_eq!(
        alice.get(&group).await.head(),
        (StatusCode::OK, at(library + 2))
    );
    let create = json!({"value": group_colors});
    let (first, second) = tokio::join!(
        alice.put(&group_setting, create.clone(), None),
        member.put(&group_setting, create.clone(), None),
    );
    let mut statuses = [first.status, second.status];
    statuses.sort_unstable();
    assert_eq!(
        statuses,
        [StatusCode::NO_CONTENT, StatusCode::PRECONDITION_REQUIRED],
        "{first:?} {second:?}"
    );
    assert_eq!(
        alice.get(&group_setting).await,
        Reply {
            status: StatusCode::OK,
            version: at(library + 3),
            body: json!({"value": group_colors, "version": library + 3}),
        }
    );
    let deleted = alice.get(&deleted_since).await;
    assert_eq!(deleted.status, StatusCode::OK, "{deleted:?}");
    assert_eq!(deleted.body["settings"], json!([]), "{deleted:?}");

    let stale = alice
        .put(
            &personal_setting,
            json!({"value": []}),
            guard(personal_version - 1),
        )
        .await;
    assert_eq!(
        stale.head(),
        (StatusCode::PRECONDITION_FAILED, at(personal_version))
    );
    assert_eq!(stale.error(), "Setting version does not match");
    assert_eq!(
        alice.get(&personal_setting).await,
        Reply {
            status: StatusCode::OK,
            version: at(personal_version),
            body: json!({"value": personal_colors, "version": personal_version}),
        }
    );
    assert_eq!(
        alice
            .put(
                &personal_setting,
                json!({"value": group_colors}),
                guard(personal_version)
            )
            .await,
        written(StatusCode::NO_CONTENT, personal_version + 1)
    );
    assert_eq!(
        alice.delete(&personal_setting, None).await,
        written(StatusCode::NO_CONTENT, personal_version + 2)
    );
    assert_eq!(
        alice
            .put(
                &personal_setting,
                json!({"value": personal_colors, "version": null}),
                guard(-1)
            )
            .await,
        written(StatusCode::NO_CONTENT, personal_version + 3)
    );
    assert_eq!(
        alice.delete(&personal_setting, guard("invalid")).await,
        written(StatusCode::NO_CONTENT, personal_version + 4)
    );
    assert_eq!(
        alice.get(&group_setting).await.head(),
        (StatusCode::OK, at(library + 3)),
        "personal writes left the group setting alone"
    );

    let protected_version = library + 4;
    assert_eq!(
        alice
            .put(
                &protected_setting,
                json!({"value": "{{ title }}", "version": 0}),
                None
            )
            .await,
        written(StatusCode::NO_CONTENT, protected_version)
    );
    let denied = member.delete(&protected_setting, None).await;
    assert_eq!(denied.head(), (StatusCode::FORBIDDEN, None));
    assert_eq!(denied.error(), "Setting write denied");
    assert_eq!(
        alice.get(&protected_setting).await,
        Reply {
            status: StatusCode::OK,
            version: at(protected_version),
            body: json!({"value": "{{ title }}", "version": protected_version}),
        }
    );
    assert_eq!(
        alice.get(&group).await.head(),
        (StatusCode::OK, at(protected_version))
    );
    assert_eq!(
        alice.delete(&protected_setting, None).await,
        written(StatusCode::NO_CONTENT, protected_version + 1)
    );
}

#[tokio::test]
async fn web_gateway_scopes_tag_colors_and_tag_deletions_to_the_writable_group() {
    let (server, _) = key_auth_server().await;
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    seed_setting(
        &server,
        OWNER_LIBRARY,
        "tagColors",
        7,
        &tag_colors("Personal"),
        7,
    );
    let personal = setting_state(&server, OWNER_LIBRARY, "tagColors");
    server.sql(&format!(
        r#"update object set data = data || '{{"tags":[{{"tag":"Shared"}},{{"tag":"Keep"}}]}}'::jsonb
            where library_id in ({OWNER_LIBRARY},{GROUP_LIBRARY}) and kind='item' and key='GRPBKK22'"#
    ));
    let web = |method, library: Library, path: &str| {
        api.request(method, &format!("/xotero/web/api{}", library.path(path)))
            .header("Origin", &origin)
            .header("Cookie", &cookies)
            .header("X-Xotero-CSRF", &csrf)
    };
    let group = Library::Group(GROUP);
    let colors = |method| web(method, group, "/settings/tagColors");
    let put = || {
        colors(Method::PUT)
            .unmodified_since(LibraryVersion::new(0))
            .json(&json!({"value":tag_colors("Shared")}))
            .send()
    };
    let delete = |version| {
        web(Method::DELETE, group, "/tags?tag=Shared")
            .unmodified_since(version)
            .send()
    };
    let read = |library| web(Method::GET, library, "/items/GRPBKK22").send();
    let before = read(PERSONAL).await.json();
    let written = put().await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    let version = written.version().expect("tag color version");
    assert_eq!(
        colors(Method::GET).send().await.json(),
        json!({"version":version.get(),"value":tag_colors("Shared")})
    );
    assert_eq!(put().await.status, StatusCode::PRECONDITION_FAILED);
    let grant = |write: bool| {
        server.sql(&format!(
            "update api_key_all_groups_permissions set write={write}
             where api_key_id in (select api_key_id from web_sessions where user_id={OWNER})"
        ));
    };
    grant(false);
    assert_eq!(put().await.status, StatusCode::FORBIDDEN);
    assert_eq!(
        colors(Method::DELETE).send().await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(delete(version).await.status, StatusCode::FORBIDDEN);
    assert_eq!(server.library_version(GROUP_LIBRARY), version);
    grant(true);
    let cleared = colors(Method::DELETE).send().await;
    assert_eq!(cleared.status, StatusCode::NO_CONTENT, "{cleared:?}");
    assert_eq!(
        colors(Method::GET).send().await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        delete(version).await.status,
        StatusCode::PRECONDITION_FAILED
    );
    let deleted = delete(cleared.version().expect("color deletion version")).await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(
        read(group).await.json()["data"]["tags"],
        json!([{"tag":"Keep"}])
    );
    assert_eq!(setting_state(&server, OWNER_LIBRARY, "tagColors"), personal);
    assert_eq!(read(PERSONAL).await.json(), before);
}

#[tokio::test]
async fn web_gateway_writes_reader_settings_to_the_personal_library() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let web = |method: Method, library: Library, key: &str| {
        let path = library.path(&format!("/settings/{key}"));
        api.request(method, &format!("/xotero/web/api{path}"))
            .header("Origin", &origin)
            .header("Cookie", &cookies)
    };
    let put = |library: Library, key: &str, value: &Value| {
        web(Method::PUT, library, key)
            .header("X-Xotero-CSRF", &csrf)
            .unmodified_since(LibraryVersion::new(0))
            .json(&json!({ "value": value }))
            .send()
    };
    let themes = json!([{"id": "custom1", "label": "Sepia",
                         "background": "#f4ecd8", "foreground": "#5b4636"}]);

    for (key, value) in [
        ("lastPageIndex_u_WEBPDF22", json!(1)),
        ("lastPageIndex_g303_WEBPDF22", json!(4)),
        ("readerCustomThemes", themes.clone()),
    ] {
        let written = put(PERSONAL, key, &value).await;
        assert_eq!(written.status, StatusCode::NO_CONTENT, "{key}: {written:?}");
        let stored = json!({"value": value, "version": written.version().expect("version").get()});
        let read = web(Method::GET, PERSONAL, key).send().await;
        assert_eq!(read.status, StatusCode::OK, "{key}: {read:?}");
        assert_eq!(read.json(), stored, "{key}");
        let path = format!("/settings/{key}");
        assert_eq!(get_json(&api, &path, &owner).await, stored, "{key}");
    }

    let without_csrf = web(Method::PUT, PERSONAL, "lastPageIndex_u_WEBPDF22")
        .unmodified_since(LibraryVersion::new(0))
        .json(&json!({"value": 2}))
        .send()
        .await;
    assert_eq!(
        without_csrf.status,
        StatusCode::FORBIDDEN,
        "{without_csrf:?}"
    );
    for (library, key) in [
        (PERSONAL, "other"),
        (PERSONAL, "feeds"),
        (PERSONAL, "lastRead_g303_WEBPDF22"),
        (Library::Group(GROUP), "lastPageIndex_u_WEBPDF22"),
        (Library::Group(GROUP), "lastPageIndex_g303_WEBPDF22"),
        (Library::Group(GROUP), "readerCustomThemes"),
    ] {
        let refused = put(library, key, &json!(2)).await;
        assert_eq!(
            refused.status,
            StatusCode::METHOD_NOT_ALLOWED,
            "{key}: {refused:?}"
        );
    }
    let page = get_json(&api, "/settings/lastPageIndex_u_WEBPDF22", &owner).await;
    assert_eq!(page["value"], json!(1), "{page}");
    for key in ["other", "feeds", "lastRead_g303_WEBPDF22"] {
        let missing = send(
            &api,
            Method::GET,
            &format!("/settings/{key}"),
            &owner,
            None,
            None,
        )
        .await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND, "{key}: {missing:?}");
    }

    let removed = web(Method::DELETE, PERSONAL, "readerCustomThemes")
        .header("X-Xotero-CSRF", &csrf)
        .send()
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{removed:?}");
    let gone = web(Method::GET, PERSONAL, "readerCustomThemes")
        .send()
        .await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND, "{gone:?}");
}

fn library_settings(server: &Server, library: LibraryId) -> Value {
    serde_json::from_str(&server.sql(&format!(
        "select jsonb_build_object('library', l.version, 'settings',
           coalesce((select jsonb_object_agg(s.key, s.value) from setting s
                     where s.library_id = l.id), '{{}}'::jsonb))
         from library l where l.id = {library}"
    )))
    .expect("library settings are JSON")
}

fn tag_colors(name: &str) -> Value {
    json!([{"name": name, "color": "#fff"}])
}

fn refused_personal_settings() -> Vec<(&'static str, Value)> {
    vec![
        ("other", json!("x")),
        ("lastPageIndex_u_SHORT", json!(1)),
        ("lastPageIndex_u_abcd2345", json!(1)),
        ("lastPageIndex_g_ABCD2345", json!(1)),
        ("lastRead_u_ABCD2345", json!(1)),
        ("tagColors", json!([])),
        ("tagColors", json!({"name": "x"})),
        ("readerCustomThemes", json!("dark")),
        ("feeds", json!([1])),
        ("lastReadAloudPosition_u_ABCD2345", json!(3)),
        ("lastRead_g12_ABCD2345", json!(1.5)),
        ("lastRead_g12_ABCD2345", json!("1700000000")),
        ("autoRenameFiles", json!("true")),
        ("attachmentRenameTemplate", json!("")),
        ("attachmentRenameTemplate", json!(1)),
        ("attachmentRenameTemplate", Value::Null),
        ("lastPageIndex_u_ABCD2345", json!(100.5)),
        ("lastPageIndex_u_ABCD2345", json!(-0.5)),
        ("lastPageIndex_u_ABCD2345", json!(12.34)),
        ("lastPageIndex_u_ABCD2345", json!(u64::MAX)),
        ("lastPageIndex_u_ABCD2345", json!("")),
        ("lastPageIndex_u_ABCD2345", json!(true)),
        ("attachmentRenameTemplate", json!("a".repeat(30001))),
        ("tagColors", tag_colors(&"가".repeat(4996))),
    ]
}

fn accepted_personal_settings() -> Vec<(&'static str, Value)> {
    vec![
        ("lastPageIndex_u_ABCD2345", json!(3)),
        ("lastPageIndex_g12_ABCD2345", json!("epubcfi(/6/4)")),
        ("lastPageIndex_u_SNAP2345", json!(12.5)),
        ("lastPageIndex_g12_SNAP2345", json!(100.0)),
        ("lastRead_g12_ABCD2345", json!(1700000000)),
        ("lastReadAloudPosition_u_ABCD2345", json!({"pageIndex": 0})),
        ("feeds", json!({})),
        ("autoRenameFiles", json!(false)),
        ("attachmentRenameTemplate", json!("a".repeat(30000))),
        ("autoRenameFilesFileTypes", json!("application/pdf")),
        ("tagColors", tag_colors(&"가".repeat(4995))),
        (
            "readerCustomThemes",
            json!([{"id": "custom1", "label": "Sepia"}]),
        ),
    ]
}

async fn assert_refused(
    caller: &Caller<'_>,
    server: &Server<'_>,
    scope: Scope,
    name: &str,
    value: &Value,
) {
    let settings = scope.library().path("/settings");
    let before = library_settings(server, scope.id());
    let single = caller
        .put(&format!("{settings}/{name}"), json!({"value": value}), None)
        .await;
    assert_eq!(single.head(), (StatusCode::BAD_REQUEST, None), "PUT {name}");
    single.error();
    let companion = "autoRenameFilesFileTypes";
    let bulk = caller
        .send(
            Method::POST,
            &settings,
            Some(json!({companion: {"value": "application/pdf"}, name: {"value": value}})),
            None,
        )
        .await;
    assert_eq!(bulk.head(), (StatusCode::BAD_REQUEST, None), "POST {name}");
    bulk.error();
    assert_eq!(library_settings(server, scope.id()), before, "{name}");
}

#[tokio::test]
async fn api_key_setting_writes_refuse_names_and_values_the_dataserver_refuses() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = Caller {
        api: &api,
        key: &listing.key,
    };
    for (name, value) in refused_personal_settings() {
        assert_refused(&caller, server, Scope::Personal, name, &value).await;
    }

    let settings = Scope::Personal.library().path("/settings");
    for (name, value) in accepted_personal_settings() {
        let path = format!("{settings}/{name}");
        let written = caller.put(&path, json!({"value": value}), None).await;
        assert_eq!(
            written.status,
            StatusCode::NO_CONTENT,
            "{name}: {written:?}"
        );
        let read = caller.get(&path).await;
        assert_eq!(read.body["value"], value, "{name}");
    }
    let before = library_settings(server, Scope::Personal.id());
    let bulk: serde_json::Map<String, Value> = accepted_personal_settings()
        .into_iter()
        .map(|(name, value)| (name.to_owned(), json!({"value": value})))
        .collect();
    let written = caller
        .send(Method::POST, &settings, Some(Value::Object(bulk)), None)
        .await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    assert_eq!(
        library_settings(server, Scope::Personal.id())["settings"],
        before["settings"]
    );

    for entry in [json!("bare"), json!({"version": 0}), json!({"value": null})] {
        let before = library_settings(server, Scope::Personal.id());
        let refused = caller
            .send(
                Method::POST,
                &settings,
                Some(json!({"attachmentRenameTemplate": entry})),
                None,
            )
            .await;
        assert_eq!(refused.head(), (StatusCode::BAD_REQUEST, None), "{entry}");
        assert_eq!(library_settings(server, Scope::Personal.id()), before);
    }
}

#[tokio::test]
async fn group_libraries_refuse_reader_positions_and_keep_shared_settings() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let caller = Caller {
        api: &api,
        key: &listing.key,
    };
    for (name, value) in [
        ("lastPageIndex_u_ABCD2345", json!(1)),
        ("lastPageIndex_g303_ABCD2345", json!(1)),
        ("lastRead_g303_ABCD2345", json!(1700000000)),
        ("tagColors", json!([])),
        ("other", json!("x")),
    ] {
        assert_refused(&caller, server, Scope::PrivateGroup, name, &value).await;
    }
    let settings = Scope::PrivateGroup.library().path("/settings");
    for (name, value) in [
        (
            "lastReadAloudPosition_g303_ABCD2345",
            json!({"pageIndex": 1}),
        ),
        ("tagColors", tag_colors("shared")),
    ] {
        let written = caller
            .put(&format!("{settings}/{name}"), json!({"value": value}), None)
            .await;
        assert_eq!(
            written.status,
            StatusCode::NO_CONTENT,
            "{name}: {written:?}"
        );
    }
}

#[tokio::test]
async fn web_gateway_setting_writes_refuse_invalid_values() {
    let owner = ApiToken::new("testtoken");
    let server = start(&owner).await;
    let api = server.api();
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let put = |key: &str, value: &Value| {
        api.request(
            Method::PUT,
            &format!(
                "/xotero/web/api{}",
                PERSONAL.path(&format!("/settings/{key}"))
            ),
        )
        .header("Origin", &origin)
        .header("Cookie", &cookies)
        .header("X-Xotero-CSRF", &csrf)
        .json(&json!({ "value": value }))
        .send()
    };
    for (key, value) in [
        ("lastPageIndex_u_WEBPDF22", json!(100.5)),
        ("lastPageIndex_u_WEBPDF22", json!(0.25)),
        ("lastPageIndex_u_WEBPDF22", json!("")),
        ("lastPageIndex_u_WEBPDF22", json!({"page": 1})),
        ("tagColors", json!([])),
        ("readerCustomThemes", json!({"id": "custom1"})),
    ] {
        let before = library_settings(&server, OWNER_LIBRARY);
        let refused = put(key, &value).await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{key} {value}: {refused:?}"
        );
        assert_eq!(library_settings(&server, OWNER_LIBRARY), before, "{key}");
    }
    let written = put("lastPageIndex_u_WEBPDF22", &json!(12.5)).await;
    assert_eq!(written.status, StatusCode::NO_CONTENT, "{written:?}");
    assert_eq!(
        get_json(&api, "/settings/lastPageIndex_u_WEBPDF22", &owner).await["value"],
        json!(12.5)
    );
}
