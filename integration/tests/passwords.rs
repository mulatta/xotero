use std::path::{Path, PathBuf};

use reqwest::StatusCode;
use serde_json::json;

use crate::support::server::{Server, ServerConfig, Uninitialized, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::LOGIN;

const PASSWORD: &str = "correct horse battery";

fn password_file(dir: &Path, name: &str, contents: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, contents).unwrap();
    path
}

fn init_with_password(username: &str, file: &Path) -> Vec<String> {
    vec![
        "init".into(),
        "--username".into(),
        username.into(),
        "--display-name".into(),
        "Administrator".into(),
        "--password-file".into(),
        file.display().to_string(),
    ]
}

fn set_password(username: &str, file: &Path) -> Vec<String> {
    vec![
        "user".into(),
        "set-password".into(),
        "--username".into(),
        username.into(),
        "--password-file".into(),
        file.display().to_string(),
    ]
}

#[tokio::test]
async fn init_with_a_password_file_stores_an_argon2id_hash_and_serves() {
    let services = Services::shared().await;
    let fresh = Uninitialized::new(services).await;
    let file = password_file(fresh.dir(), "password", &format!("{PASSWORD}\n"));

    let init = fresh.run(init_with_password("admin", &file)).await;
    assert!(init.status.success(), "{}", init.log);
    assert!(!init.log.contains(PASSWORD), "{}", init.log);

    let stored = fresh.sql("select password_hash from users where username = 'admin'");
    assert!(stored.starts_with("$argon2id$"), "{stored}");
    assert!(!stored.contains(PASSWORD), "{stored}");
    assert_eq!(fresh.sql("select count(*) from external_identities"), "0");
    assert_eq!(fresh.sql("select count(*) from instance_admins"), "1");

    let server = fresh.start(ServerConfig::new()).await;
    assert!(server.is_ok(), "{:?}", server.err());
}

#[tokio::test]
async fn init_refuses_a_password_outside_twelve_to_128_characters() {
    let services = Services::shared().await;
    let fresh = Uninitialized::new(services).await;
    for (name, contents) in [
        ("eleven", "a".repeat(11)),
        ("eleven-after-newline", format!("{}\n", "a".repeat(11))),
        ("too-long", "a".repeat(129)),
        ("empty", String::new()),
    ] {
        let file = password_file(fresh.dir(), name, &contents);
        let init = fresh.run(init_with_password("admin", &file)).await;
        assert!(!init.status.success(), "{name}: {}", init.log);
    }

    let twelve = password_file(fresh.dir(), "twelve", &"é".repeat(12));
    let init = fresh.run(init_with_password("admin", &twelve)).await;
    assert!(init.status.success(), "{}", init.log);
    assert_eq!(fresh.sql("select count(*) from users"), "1");
}

#[tokio::test]
async fn init_needs_a_password_and_takes_an_identity_only_as_a_pair() {
    let services = Services::shared().await;
    let fresh = Uninitialized::new(services).await;
    let file = password_file(fresh.dir(), "password", PASSWORD);
    let file = file.display().to_string();
    let base = [
        "init",
        "--username",
        "admin",
        "--display-name",
        "Administrator",
    ];
    let oidc = [
        "--oidc-issuer",
        "https://id.example.test",
        "--oidc-subject",
        "admin-subject",
    ];
    let password = ["--password-file", file.as_str()];

    let neither = fresh.run(base).await;
    assert_eq!(neither.status.code(), Some(2), "{}", neither.log);
    let issuer_only = fresh.run([&base[..], &oidc[..2], &password].concat()).await;
    assert_eq!(issuer_only.status.code(), Some(2), "{}", issuer_only.log);
    let subject_only = fresh.run([&base[..], &oidc[2..], &password].concat()).await;
    assert_eq!(subject_only.status.code(), Some(2), "{}", subject_only.log);

    let identity_only = fresh.run([&base[..], &oidc].concat()).await;
    assert_eq!(
        identity_only.status.code(),
        Some(2),
        "{}",
        identity_only.log
    );
    assert!(
        identity_only.log.contains("--password-file")
            && identity_only.log.contains("sign in with a password"),
        "{}",
        identity_only.log
    );

    let both = fresh.run([&base[..], &oidc, &password].concat()).await;
    assert!(both.status.success(), "{}", both.log);
    assert_eq!(
        fresh.sql(
            "select u.username || '|' || left(u.password_hash, 10) || '|' || \
             e.issuer || '|' || e.subject || '|' || \
             (select count(*) from instance_admins where user_id = u.id) \
             from users u join external_identities e on e.user_id = u.id"
        ),
        "admin|$argon2id$|https://id.example.test|admin-subject|1"
    );
    assert_eq!(fresh.sql("select count(*) from users"), "1");

    let server = fresh.start(ServerConfig::new()).await.unwrap();
    let login = server
        .api()
        .post(LOGIN)
        .json(&json!({"username": "admin", "password": PASSWORD}))
        .send()
        .await;
    assert_eq!(login.status, StatusCode::OK, "{login:?}");
}

#[tokio::test]
async fn set_password_replaces_the_stored_hash_of_an_existing_account() {
    let services = Services::shared().await;
    let server = Server::start(services, ServerConfig::new()).await.unwrap();
    let owner = server.owner();
    let hash = || {
        server.sql(&format!(
            "select coalesce(password_hash, 'none') from users where id = '{owner}'"
        ))
    };
    let initial = hash();

    let first = password_file(server.dir(), "first", &"é".repeat(128));
    let set = server.run(set_password(OWNER_USERNAME, &first)).await;
    assert!(set.status.success(), "{}", set.log);
    assert!(
        set.log.contains(&format!("Password set for user {owner}.")),
        "{}",
        set.log
    );
    let first_hash = hash();
    assert!(first_hash.starts_with("$argon2id$"), "{first_hash}");
    assert_ne!(first_hash, initial);
    assert_eq!(
        server.sql(&format!(
            "select count(*) from audit_events \
             where action = 'authority.set-password' and subject_user_id = '{owner}'"
        )),
        "1"
    );

    let second = password_file(server.dir(), "second", &format!("{PASSWORD}\n"));
    let upper = OWNER_USERNAME.to_uppercase();
    let set = server.run(set_password(&upper, &second)).await;
    assert!(set.status.success(), "{}", set.log);
    assert!(!set.log.contains(PASSWORD), "{}", set.log);
    let second_hash = hash();
    assert!(second_hash.starts_with("$argon2id$"), "{second_hash}");
    assert_ne!(second_hash, first_hash);

    let short = password_file(server.dir(), "short", "too short");
    let refused = server.run(set_password(OWNER_USERNAME, &short)).await;
    assert!(!refused.status.success(), "{}", refused.log);
    let unknown = server.run(set_password("nobody", &second)).await;
    assert!(!unknown.status.success(), "{}", unknown.log);
    assert!(unknown.log.contains("nobody"), "{}", unknown.log);
    assert_eq!(hash(), second_hash);
}

#[tokio::test]
async fn usernames_are_unique_without_regard_to_case() {
    let services = Services::shared().await;
    let server = Server::start(services, ServerConfig::new()).await.unwrap();
    let upper = OWNER_USERNAME.to_uppercase();
    let duplicate = server.try_sql(&format!(
        "insert into users(username, display_name) values ('{upper}', 'Upper')"
    ));
    assert!(duplicate.is_err(), "{duplicate:?}");
}
