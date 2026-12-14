use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::baseline::SingleObject;
use crate::support::fixtures::{bob, seed_listing, BobKey, Scope};
use crate::support::ids::{ApiToken, ObjectKey};
use crate::support::login::web_session;
use crate::support::seed::{BOB, GROUP};
use crate::support::server::{Keys, Server, ServerConfig, StatementLogging};
use crate::support::services::Services;
use crate::support::sessions::password_session;
use crate::support::upload::Upload;

async fn logging_server(services: &Services) -> (StatementLogging<'_>, ApiToken) {
    let server = Server::start(services, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    let server = server
        .log_statements(ServerConfig::new(Keys::None))
        .await
        .expect("server logs statements");
    (server, key)
}

fn locks(statements: &[String]) -> Vec<(&str, &str)> {
    let mut locks = Vec::new();
    for statement in statements {
        let words: Vec<_> = statement.split_whitespace().collect();
        if let [.., "for", mode @ ("share" | "update")] = words.as_slice() {
            let table = words
                .iter()
                .skip_while(|word| **word != "from")
                .nth(1)
                .unwrap_or_else(|| panic!("missing table in {statement}"));
            locks.push((*table, *mode));
        }
    }
    locks.dedup();
    locks
}

#[tokio::test]
async fn item_writes() {
    let services = Services::dedicated().await;
    let (server, key) = logging_server(&services).await;
    let api = server.api();
    let mut personal = SingleObject::seed(&server, Scope::Personal, ObjectKey::new("PERS2222"));
    let mut group = SingleObject::seed(&server, Scope::PrivateGroup, ObjectKey::new("GRPP2222"));

    let (_, statements) = server.statements_during(personal.patch(&api, &key)).await;
    assert_eq!(
        locks(&statements),
        [
            ("library", "update"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("api_keys", "share"),
            ("api_key_user_permissions", "share"),
            ("object", "update"),
        ]
    );
    let (_, statements) = server.statements_during(group.patch(&api, &key)).await;
    assert_eq!(
        locks(&statements),
        [
            ("library", "share"),
            ("library", "update"),
            ("groups", "share"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("api_keys", "share"),
            ("api_key_user_permissions", "share"),
            ("group_memberships", "share"),
            ("api_key_all_groups_permissions", "share"),
            ("api_key_group_permissions", "share"),
            ("object", "update"),
        ]
    );

    let session = password_session(&server, "alice").await;
    let (_, statements) = server
        .statements_during(personal.patch(&api, &session.access))
        .await;
    assert_eq!(
        locks(&statements),
        [
            ("library", "update"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("sessions", "share"),
            ("object", "update"),
        ]
    );
    let (_, statements) = server
        .statements_during(group.patch(&api, &session.access))
        .await;
    assert_eq!(
        locks(&statements),
        [
            ("library", "share"),
            ("library", "update"),
            ("groups", "share"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("sessions", "share"),
            ("group_memberships", "share"),
            ("object", "update"),
        ]
    );

    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let path = Scope::PrivateGroup.library().path("/items/GRPP2222");
    let patch = api
        .patch(&format!("/xotero/web/api{path}"))
        .header("Origin", &origin)
        .header("Cookie", &cookies)
        .header("X-Xotero-CSRF", &csrf)
        .unmodified_since(group.version())
        .json(&json!({"title": "Web edit"}));
    let (response, statements) = server.statements_during(patch.send()).await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    assert_eq!(
        locks(&statements),
        [
            ("library", "share"),
            ("library", "update"),
            ("groups", "share"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("external_identities", "share"),
            ("api_keys", "share"),
            ("api_key_user_permissions", "share"),
            ("group_memberships", "share"),
            ("api_key_all_groups_permissions", "share"),
            ("api_key_group_permissions", "share"),
            ("web_sessions", "share"),
            ("object", "update"),
        ]
    );
}

#[tokio::test]
async fn upload_registration_and_signing() {
    let services = Services::dedicated().await;
    let (server, owner) = logging_server(&services).await;
    let member = ApiToken::new("MemberUpload23456789");
    bob(
        &server,
        &[BobKey {
            id: 7201,
            token: &member,
            notes: false,
            files: false,
        }],
    );
    server.sql(&format!(
        "update groups set file_editing = 'members' where id = {GROUP};
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {BOB}, 'member');
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values (7201, {BOB}, {GROUP}, true, true)"
    ));
    let api = server.api();
    for (scope, authorizer) in [(Scope::Personal, &owner), (Scope::PrivateGroup, &member)] {
        server.sql(&format!(
            r#"insert into object (library_id, kind, key, version, data)
               values ({}, 'item', 'FILE2222', 0,
                       '{{"key":"FILE2222","itemType":"attachment","linkMode":"imported_file"}}')"#,
            scope.id()
        ));
        let path = scope.library().path("/items/FILE2222/file");
        let authorize = api
            .post(&path)
            .key(authorizer)
            .header("If-None-Match", "*")
            .form(&[
                ("md5", "5d41402abc4b2a76b9719d911017c592"),
                ("filename", "file.txt"),
                ("filesize", "5"),
                ("mtime", "1"),
            ]);
        let (response, statements) = server.statements_during(authorize.send()).await;
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        assert_eq!(locks(&statements), []);
        let upload = Upload::parse(&response.json());
        let uploaded = upload.send(&api, b"hello").await;
        assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");

        let register = api
            .post(&path)
            .key(&owner)
            .form(&[("upload", upload.key.as_str())]);
        let (response, statements) = server.statements_during(register.send()).await;
        assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
        match scope {
            Scope::Personal => assert_eq!(
                locks(&statements),
                [
                    ("library", "update"),
                    ("users", "share"),
                    ("personal_libraries", "share"),
                    ("api_keys", "share"),
                    ("api_key_user_permissions", "share"),
                    ("pending_uploads", "update"),
                    ("library", "update"),
                    ("users", "share"),
                    ("personal_libraries", "share"),
                    ("api_keys", "share"),
                    ("api_key_user_permissions", "share"),
                    ("object", "update"),
                ]
            ),
            Scope::PrivateGroup => assert_eq!(
                locks(&statements),
                [
                    ("library", "share"),
                    ("library", "update"),
                    ("groups", "share"),
                    ("users", "share"),
                    ("personal_libraries", "share"),
                    ("api_keys", "share"),
                    ("api_key_user_permissions", "share"),
                    ("group_memberships", "share"),
                    ("api_key_all_groups_permissions", "share"),
                    ("api_key_group_permissions", "share"),
                    ("pending_uploads", "update"),
                    ("library", "share"),
                    ("library", "update"),
                    ("groups", "share"),
                    ("users", "share"),
                    ("personal_libraries", "share"),
                    ("api_keys", "share"),
                    ("api_key_user_permissions", "share"),
                    ("group_memberships", "share"),
                    ("api_key_all_groups_permissions", "share"),
                    ("api_key_group_permissions", "share"),
                    ("object", "update"),
                ]
            ),
        }
    }
    let session = password_session(&server, "alice").await;
    let path = Scope::Personal.library().path("/items/SESS2222/file");
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data)
           values ({}, 'item', 'SESS2222', 0,
                   '{{"key":"SESS2222","itemType":"attachment","linkMode":"imported_file"}}')"#,
        Scope::Personal.id()
    ));
    let authorized = api
        .post(&path)
        .bearer(&session.access)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", "5d41402abc4b2a76b9719d911017c592"),
            ("filename", "file.txt"),
            ("filesize", "5"),
            ("mtime", "1"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(&api, b"hello").await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let register = api
        .post(&path)
        .bearer(&session.access)
        .form(&[("upload", upload.key.as_str())]);
    let (response, statements) = server.statements_during(register.send()).await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let session_file_write = [
        ("library", "update"),
        ("users", "share"),
        ("personal_libraries", "share"),
        ("sessions", "share"),
        ("api_keys", "share"),
        ("api_key_user_permissions", "share"),
    ];
    assert_eq!(
        locks(&statements),
        [
            &session_file_write[..],
            &[("pending_uploads", "update")],
            &session_file_write[..],
            &[("object", "update")],
        ]
        .concat()
    );

    let path = Scope::Personal.library().path("/items/FILE2222/file");
    let (response, statements) = server
        .statements_during(api.get(&path).key(&owner).send())
        .await;
    assert_eq!(response.status, StatusCode::FOUND, "{response:?}");
    assert_eq!(
        locks(&statements),
        [
            ("library", "share"),
            ("users", "share"),
            ("personal_libraries", "share"),
            ("api_keys", "share"),
            ("api_key_user_permissions", "share"),
        ]
    );
    let url = response.header("Location").expect("signed download URL");
    let download = api.url(Method::GET, url).send().await;
    assert_eq!(download.status, StatusCode::OK, "{download:?}");
    assert_eq!(download.body, b"hello");
}

#[tokio::test]
async fn key_revocation() {
    let services = Services::dedicated().await;
    let (server, _) = logging_server(&services).await;
    let api = server.api();
    let scope = json!({
        "user": {"library": true, "notes": false, "write": false, "files": false},
        "groups": {"all": {"library": false, "write": false}, "individual": []}
    });
    server.sql("select setval(pg_get_serial_sequence('api_keys', 'id'), 8000)");
    let session = password_session(&server, "alice").await;
    let mut targets = Vec::new();
    for name in ["Key target", "Session target", "Cookie target"] {
        let issued = api
            .post("/xotero/me/keys")
            .bearer(&session.access)
            .json(&json!({"name": name, "access": scope}))
            .send()
            .await;
        assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
        let issued = issued.json();
        targets.push((
            issued["id"].as_i64().expect("issued key ID"),
            ApiToken::new(issued["token"].as_str().expect("issued token")),
        ));
    }
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let path = |id: i64| format!("/xotero/me/keys/{id}");

    let (response, statements) = server
        .statements_during(api.delete("/keys/current").key(&targets[0].1).send())
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_itself = locks(&statements);
    let (response, statements) = server
        .statements_during(
            api.delete(&path(targets[1].0))
                .bearer(&session.access)
                .send(),
        )
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_session = locks(&statements);
    let (response, statements) = server
        .statements_during(
            api.delete(&path(targets[2].0))
                .header("Origin", &origin)
                .header("Cookie", &cookies)
                .header("X-Xotero-CSRF", &csrf)
                .send(),
        )
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let by_cookie = locks(&statements);

    let before = [
        ("library", "share"),
        ("groups", "share"),
        ("users", "share"),
        ("personal_libraries", "share"),
    ];
    let grants = [
        ("api_key_user_permissions", "share"),
        ("group_memberships", "share"),
    ];
    assert_eq!(
        by_itself,
        [&before[..], &[("api_keys", "update")], &grants[..]].concat()
    );
    assert_eq!(
        by_session,
        [
            &before[..],
            &[("sessions", "share"), ("api_keys", "update")],
            &grants[..],
        ]
        .concat()
    );
    assert_eq!(
        by_cookie,
        [
            &before[..],
            &[
                ("external_identities", "share"),
                ("api_keys", "update"),
                ("api_keys", "share"),
            ],
            &grants[..],
            &[("web_sessions", "share")],
        ]
        .concat()
    );
}
