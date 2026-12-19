use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;

use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::Api;
use crate::support::fixtures::Fixture;
use crate::support::ids::ApiToken;
use crate::support::seed::{self};
use crate::support::server::{
    KeySpec, Server, ServerConfig, OWNER, OWNER_DISPLAY_NAME, OWNER_USERNAME,
};
use crate::support::services::Services;
use crate::support::sessions::password_session;

#[tokio::test]
async fn api_key_required_off_bootstrap_paths() {
    let owner = ApiToken::new("testtoken");
    let config = ServerConfig::owner_keys(KeySpec::read_write(&owner), vec![]);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();

    let anonymous = api.get("/keys/current").send().await;
    assert_eq!(anonymous.status, StatusCode::FORBIDDEN, "{anonymous:?}");
    let keyed = api.get("/keys/current").key(&owner).send().await;
    assert_eq!(keyed.status, StatusCode::OK, "{keyed:?}");
}

async fn status(api: &Api, path: &str, key: &ApiToken) -> StatusCode {
    api.get(path).key(key).send().await.status
}

#[tokio::test]
async fn current_key_introspection_returns_the_authenticated_owner() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let case = Fixture::global(&server, "key.current");
    assert_eq!(case.request.path, "/keys/current");
    assert!(case.request.headers.contains(&(
        "Zotero-API-Key".to_owned(),
        keys.owner.token.as_str().to_owned()
    )));
    for (key, expected) in [
        (&keys.owner, case.response.body),
        (
            &keys.bob_reader,
            json!({
                "key": keys.bob_reader.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {
                    "user": {"library": true, "files": true},
                    "groups": {"303": {"library": true, "write": false}}
                }
            }),
        ),
        (
            &keys.bob_full,
            json!({
                "key": keys.bob_full.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {
                    "user": {"library": true, "files": true, "notes": true, "write": true}
                }
            }),
        ),
        (
            &keys.bob_read_only,
            json!({
                "key": keys.bob_read_only.token.as_str(),
                "userID": 202,
                "username": "bob",
                "displayName": "Bob",
                "access": {"user": {"library": true, "files": true, "notes": true}}
            }),
        ),
    ] {
        let current = api.get(&case.request.path).key(&key.token).send().await;
        assert_eq!(current.status, case.response.status, "{current:?}");
        assert_eq!(current.single("Content-Type"), Ok("application/json"));
        assert_eq!(current.json(), expected);
    }
}

#[tokio::test]
async fn unknown_and_revoked_keys_fail_closed() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();

    assert_eq!(
        status(&api, "/keys/current", &ApiToken::new("unknown-token")).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&api, "/keys/current", &keys.revoked.token).await,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn revocation_takes_effect_on_the_next_request() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    assert_eq!(
        status(&api, "/keys/current", &keys.owner.token).await,
        StatusCode::OK
    );

    server.sql(&format!(
        "update api_keys set revoked_at = now() where id = {}",
        keys.owner.id
    ));

    assert_eq!(
        status(&api, "/keys/current", &keys.owner.token).await,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn static_recovery_key_remains_bound_to_the_bootstrap_user() {
    let recovery = seed::recovery();
    let server = Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts");

    let current = server
        .api()
        .get("/keys/current")
        .key(&recovery)
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
    assert_eq!(
        current.json(),
        json!({
            "key": recovery.as_str(),
            "userID": OWNER.get(),
            "username": OWNER_USERNAME,
            "displayName": OWNER_DISPLAY_NAME,
            "access": {
                "user": {"library": true, "files": true, "notes": true, "write": true},
                "groups": {"all": {"library": true, "write": true}},
            },
        })
    );
}

#[tokio::test]
async fn invalid_recovery_configuration_fails_before_listening() {
    let server = Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts");
    let stopped = server.stop().await;
    let root = stopped.dir().join("config");
    std::fs::create_dir(&root).expect("create config directory");
    let contents: [(&str, &[u8]); 7] = [
        ("rw", b"RECOVERY_RW_MARKER_417\n"),
        ("ro", b"RECOVERY_RO_MARKER_628\n"),
        ("same", b"RECOVERY_RW_MARKER_417\n"),
        ("empty", b""),
        ("blank", b" \t\r\n"),
        ("multiline", b"alpha\nbeta\n"),
        ("bad-utf8", b"\xff"),
    ];
    for (name, content) in contents {
        std::fs::write(root.join(name), content).expect("write config file");
    }
    let path = |name: &str| root.join(name).display().to_string();
    let (rw, ro, same) = (path("rw"), path("ro"), path("same"));
    let owner = OWNER.to_string();
    let entries = "XOTERO_KEYS requires nonempty role:path entries";
    let role = "XOTERO_KEYS role must be exactly rw or ro";
    let token = "recovery key file must contain one nonempty token";
    let unreadable = "cannot read recovery key file as UTF-8";
    let manifests = [
        (String::new(), entries),
        (",".to_owned(), entries),
        (format!(",rw:{rw}"), entries),
        (format!("rw:{rw},"), entries),
        (format!("rw:{rw},,ro:{ro}"), entries),
        ("rw".to_owned(), entries),
        ("rw:".to_owned(), "recovery key file path must be nonempty"),
        (format!(":{rw}"), role),
        (format!("admin:{rw}"), role),
        (format!("RW:{rw}"), role),
        (format!("read:{rw}"), role),
        ("MANIFEST_SECRET_MARKER_83".to_owned(), entries),
        (
            format!("rw:{rw},ro:{same}"),
            "recovery token has conflicting roles",
        ),
        (
            format!("ro:{same},rw:{rw}"),
            "recovery token has conflicting roles",
        ),
        (format!("rw:{}", path("empty")), token),
        (format!("rw:{}", path("blank")), token),
        (format!("rw:{}", path("multiline")), token),
        (format!("rw:{}", path("bad-utf8")), unreadable),
        (format!("rw:{}", path("missing")), unreadable),
    ];
    let mut cases: Vec<(String, &OsStr, &str)> = manifests
        .iter()
        .enumerate()
        .map(|(index, (manifest, error))| {
            (format!("manifest-{index}"), OsStr::new(manifest), *error)
        })
        .collect();
    cases.push((
        "non-unicode".to_owned(),
        OsStr::from_bytes(b"\xff"),
        "XOTERO_KEYS must be Unicode",
    ));
    let secrets: Vec<&[u8]> = contents
        .iter()
        .map(|(_, content)| content.trim_ascii())
        .chain([b"MANIFEST_SECRET_MARKER_83".as_slice()])
        .filter(|secret| !secret.is_empty())
        .collect();

    for (label, manifest, error) in &cases {
        let rejected = stopped
            .serve_with(&[
                ("XOTERO_RECOVERY_USER_ID", Some(OsStr::new(&owner))),
                ("XOTERO_KEYS", Some(manifest)),
            ])
            .await;
        assert!(
            rejected.status.is_some_and(|status| !status.success()),
            "{label}: {:?}\n{}",
            rejected.status,
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(
            rejected.contains(error.as_bytes()),
            "{label}: expected {error:?} in\n{}",
            String::from_utf8_lossy(&rejected.log)
        );
        assert!(!rejected.contains(b"connect to database"), "{label}");
        assert!(!rejected.contains(b"xotero listening"), "{label}");
        for secret in &secrets {
            assert!(
                !rejected.contains(secret),
                "{label}: secret {} leaked",
                String::from_utf8_lossy(secret)
            );
        }
    }

    let server = stopped
        .start(seed::key_auth_config())
        .await
        .expect("the same tenant serves with a valid configuration");
    let current = server
        .api()
        .get("/keys/current")
        .key(&seed::recovery())
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

#[tokio::test]
async fn database_stores_only_fixed_length_key_digests() {
    let (server, keys) = seed::key_auth_server().await;
    let first = issued_key(&server, OWNER_USERNAME).await;
    let second = issued_key(&server, OWNER_USERNAME).await;
    let bob = issued_key(&server, "bob").await;

    let mut issued: Vec<String> = [
        &keys.owner.token,
        &keys.bob_reader.token,
        &keys.bob_read_only.token,
        &keys.bob_full.token,
        &keys.bob_no_notes_writer.token,
        &keys.revoked.token,
        &first,
        &second,
        &bob,
    ]
    .map(seed::digest)
    .to_vec();
    issued.sort_unstable();
    assert_eq!(
        server.sql(
            "select string_agg(encode(token_hash, 'hex'), ',' order by encode(token_hash, 'hex')) \
             from api_keys"
        ),
        issued.join(",")
    );
    assert_eq!(
        server.sql("select count(*) from api_keys where octet_length(token_hash) = 32"),
        "9"
    );
    assert_eq!(
        server
            .sql("select count(*) from api_keys where encode(token_hash, 'escape') like '%token%'"),
        "0"
    );
}

async fn issued_key(server: &Server<'_>, username: &str) -> ApiToken {
    let session = password_session(server, username).await;
    let issued = server
        .api()
        .post("/xotero/me/keys")
        .bearer(&session.access)
        .json(&json!({
            "name": "Issued",
            "access": {
                "user": {"library": true, "notes": true, "write": true, "files": true},
                "groups": {"all": {"library": false, "write": false}, "individual": []},
            },
        }))
        .send()
        .await;
    assert_eq!(issued.status, StatusCode::CREATED, "{issued:?}");
    ApiToken::new(issued.json()["token"].as_str().expect("issued token"))
}
