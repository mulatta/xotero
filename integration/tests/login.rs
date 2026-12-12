use std::time::{Duration, Instant};

use hmac::{Hmac, Mac};
use reqwest::{Method, StatusCode};
use serde_json::json;
use sha2::Sha256;

use crate::support::api::{Api, Response};
use crate::support::ids::ApiToken;
use crate::support::login::{
    approve, completed, create_session, identity, minted_key, poll, set_cookie, web_login,
    SessionToken, KEY_ALPHABET,
};
use crate::support::seed::{self, BOB, BOB_LIBRARY};
use crate::support::server::{
    DatabaseTimeouts, KeySpec, Keys, Server, ServerConfig, StartFailure, LOGIN_KDF_KEY,
    OIDC_ISSUER, OIDC_SUBJECT, OWNER, OWNER_DISPLAY_NAME, OWNER_LIBRARY, OWNER_USERNAME,
};
use crate::support::services::Services;

const BOB_SUBJECT: &str = "bob-subject";

fn identity_owner(server: &Server) -> String {
    server.sql(&format!(
        "select string_agg(user_id::text, ',') from external_identities \
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ))
}

#[tokio::test]
async fn first_administrator_owns_the_allocated_personal_library() {
    let config = ServerConfig::new(Keys::None);
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");

    assert_eq!(
        server.sql(&format!(
            "select username || '|' || display_name from users where id = {OWNER}"
        )),
        format!("{OWNER_USERNAME}|{OWNER_DISPLAY_NAME}")
    );
    let library = server.sql(&format!(
        "select library_id from personal_libraries where user_id = {OWNER}"
    ));
    assert_eq!(library, OWNER_LIBRARY.to_string());
    assert_eq!(
        server.sql(&format!("select kind from library where id = {library}")),
        "personal"
    );
    assert_eq!(identity_owner(&server), OWNER.to_string());
    assert_eq!(
        server.sql(&format!(
            "select count(*) from external_identities where user_id = {OWNER}"
        )),
        "1"
    );
}

#[tokio::test]
async fn bootstrap_identity_stays_unique_across_restarts() {
    let recovery = ApiToken::new("recoverytoken");
    let config = || ServerConfig::owner_keys(KeySpec::read_write(&recovery), vec![]);
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");

    let server = server.restart(config()).await.expect("server restarts");

    assert_eq!(identity_owner(&server), OWNER.to_string());
}

#[tokio::test]
async fn completed_bootstrap_never_rewrites_changed_oidc_ownership() {
    let recovery = ApiToken::new("recoverytoken");
    let config = || ServerConfig::owner_keys(KeySpec::read_write(&recovery), vec![]);
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         update external_identities set user_id = {BOB}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));

    let server = server.restart(config()).await.expect("server restarts");

    assert_eq!(identity_owner(&server), BOB.to_string());
    server.sql(&format!(
        "update external_identities set user_id = {OWNER}
         where issuer = '{OIDC_ISSUER}' and subject = '{OIDC_SUBJECT}'"
    ));
    let server = server.restart(config()).await.expect("server restarts");
    assert_eq!(identity_owner(&server), OWNER.to_string());
    let current = server
        .api()
        .get("/keys/current")
        .key(&recovery)
        .send()
        .await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

fn owner_key_count(server: &Server) -> String {
    server.sql(&format!(
        "select count(*) from api_keys where user_id = {OWNER}"
    ))
}

fn session_row(server: &Server, session: &SessionToken, columns: &str) -> String {
    server.sql(&format!(
        "select {columns} from login_sessions where token_hash = decode('{}', 'hex')",
        session.digest()
    ))
}

fn full_access() -> serde_json::Value {
    json!({
        "user": {"library": true, "files": true, "notes": true, "write": true},
        "groups": {"all": {"library": true, "write": true}},
    })
}

async fn key_auth_server() -> Server<'static> {
    Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts")
}

fn add_bob_identity(server: &Server) {
    server.sql(&format!(
        "insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
         insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
         insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
         insert into external_identities (issuer, subject, user_id)
         values ('{OIDC_ISSUER}', '{BOB_SUBJECT}', {BOB})"
    ));
}

#[tokio::test]
async fn keyless_oidc_starts_without_an_implicit_recovery_credential() {
    let server = Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let api = server.api();
    assert_eq!(server.sql("select count(*) from api_keys"), "0");

    for token in ["", "xotero-dev-key", "recoverytoken", "unknown-token"] {
        let current = api
            .get("/keys/current")
            .header("Zotero-API-Key", token)
            .send()
            .await;
        assert_eq!(
            current.status,
            StatusCode::FORBIDDEN,
            "{token:?}: {current:?}"
        );
    }
    let session = create_session(&api).await;
    assert_eq!(
        approve(&api, &session, &identity(OIDC_SUBJECT)).await,
        StatusCode::OK
    );
    let result = completed(&api, &session).await;
    assert_eq!(result["userID"], OWNER.get());
    let key = minted_key(&result);
    let current = api.get("/keys/current").key(&key).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
    assert_eq!(current.json()["userID"], OWNER.get());
    assert_eq!(
        server.sql("select string_agg(encode(token_hash, 'hex'), ',') from api_keys"),
        seed::digest(&key)
    );

    let server = server
        .restart(ServerConfig::new(Keys::None))
        .await
        .expect("server restarts");
    let replay = completed(&server.api(), &session).await;
    assert_eq!(replay["apiKey"], key.as_str());
}

fn rejected_identities() -> Vec<Vec<(&'static str, String)>> {
    let issuer = ("X-Xotero-OIDC-Issuer", OIDC_ISSUER.to_owned());
    let subject = ("X-Xotero-OIDC-Subject", OIDC_SUBJECT.to_owned());
    vec![
        vec![],
        vec![issuer.clone()],
        vec![subject.clone()],
        vec![issuer.clone(), issuer.clone(), subject.clone()],
        vec![issuer.clone(), subject.clone(), subject.clone()],
        vec![("X-Auth-Request-Email", "owner@example.test".to_owned())],
        vec![
            issuer.clone(),
            ("X-Xotero-OIDC-Subject", "unknown-subject".to_owned()),
        ],
        vec![
            (
                "X-Xotero-OIDC-Issuer",
                "https://other-id.example.test".to_owned(),
            ),
            subject.clone(),
        ],
        vec![
            ("X-Xotero-OIDC-Issuer", format!("{OIDC_ISSUER}/")),
            subject.clone(),
        ],
    ]
}

#[tokio::test]
async fn identity_proxy_must_be_a_loopback_ip_reachable_on_the_listener() {
    for ip in ["", "localhost", "127.0.0.1:8189", "192.0.2.1", "::1"] {
        let mut config = ServerConfig::new(Keys::None);
        config.trusted_proxy_ip = Some(ip.to_owned());
        match Server::start(Services::shared().await, config).await {
            Err(StartFailure::Exited { status, log }) => {
                assert!(
                    !status.success() && log.contains("XOTERO_TRUSTED_PROXY_IP"),
                    "{ip}: {log}"
                );
            }
            Err(error) => panic!("{ip}: {error:?}"),
            Ok(_) => panic!("accepted proxy {ip:?}"),
        }
    }
}

#[tokio::test]
async fn identity_proxy_is_required_for_approval_and_web_login() {
    for proxy in [None, Some("127.0.0.2")] {
        let (server, keys) = seed::key_auth_server().await;
        let mut config = seed::key_auth_config();
        config.trusted_proxy_ip = proxy.map(str::to_owned);
        let server = server
            .restart(config)
            .await
            .expect("server restarts with the new proxy setting");
        let api = server.api();
        let current = api.get("/keys/current").key(&keys.owner.token).send().await;
        assert_eq!(current.status, StatusCode::OK);
        assert_eq!(current.json()["key"], keys.owner.token.as_str());
        let keys_before = owner_key_count(&server);
        let session = create_session(&api).await;
        let mut headers = identity(OIDC_SUBJECT).to_vec();
        headers.extend([
            ("Origin", server.public_url()),
            ("Forwarded", "for=127.0.0.2".to_owned()),
            ("X-Forwarded-For", "127.0.0.2".to_owned()),
        ]);
        assert_eq!(
            approve(&api, &session, &headers).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(poll(&api, &session).await.json()["status"], "pending");
        let (_, login) = web_login(&api, &server.public_url(), &[]).await;
        assert_eq!(login.status, StatusCode::FORBIDDEN, "{login:?}");
        assert_eq!(login.header("Set-Cookie"), None);
        assert_eq!(server.sql("select count(*) from web_sessions"), "0");
        assert_eq!(owner_key_count(&server), keys_before);
    }
}

#[tokio::test]
async fn oidc_approval_requires_the_exact_bootstrap_identity() {
    let server = key_auth_server().await;
    let api = server.api();
    let session = create_session(&api).await;
    let keys_before = owner_key_count(&server);

    for headers in &rejected_identities() {
        assert_eq!(
            approve(&api, &session, headers).await,
            StatusCode::FORBIDDEN,
            "{headers:?}"
        );
    }
    let polled = poll(&api, &session).await;
    assert_eq!(polled.status, StatusCode::OK, "{polled:?}");
    let result = polled.json();
    assert_eq!(result["status"], "pending");
    assert!(result["apiKey"].is_null(), "{result}");
    assert_eq!(owner_key_count(&server), keys_before);
    assert_eq!(
        session_row(
            &server,
            &session,
            "status = 'pending' and api_key_id is null"
        ),
        "t"
    );
}

#[tokio::test]
async fn browser_login_mints_distinct_hashed_full_access_keys() {
    let server = key_auth_server().await;
    let api = server.api();
    let recovery = seed::recovery();
    let initial: i64 = owner_key_count(&server).parse().expect("count");
    let owner_keys = |server: &Server| -> i64 { owner_key_count(server).parse().expect("count") };
    let first = create_session(&api).await;
    let second = create_session(&api).await;
    assert_ne!(first, second);

    for session in [&first, &second] {
        let digest = session.digest();
        assert_eq!(
            session_row(
                &server,
                session,
                &format!(
                    "status = 'pending' and api_key_id is null \
                     and encode(token_hash, 'hex') = '{digest}'"
                )
            ),
            "t"
        );
        assert_eq!(
            session_row(
                &server,
                session,
                &format!(
                    "position('{}' in row_to_json(login_sessions)::text) = 0",
                    session.as_str()
                )
            ),
            "t"
        );
    }

    assert_eq!(
        approve(&api, &first, &identity(OIDC_SUBJECT)).await,
        StatusCode::OK
    );
    let first_result = completed(&api, &first).await;
    assert_eq!(first_result["userID"], OWNER.get());
    assert_eq!(first_result["username"], OWNER_USERNAME);
    let first_key = minted_key(&first_result);
    assert_ne!(first_key, recovery);
    assert_eq!(owner_keys(&server), initial + 1);
    let first_key_id = session_row(&server, &first, "api_key_id");
    assert!(!first_key_id.is_empty());

    assert_eq!(
        approve(&api, &first, &identity(OIDC_SUBJECT)).await,
        StatusCode::CONFLICT
    );
    assert_eq!(owner_keys(&server), initial + 1);
    assert_eq!(session_row(&server, &first, "api_key_id"), first_key_id);

    assert_eq!(
        approve(&api, &second, &identity(OIDC_SUBJECT)).await,
        StatusCode::OK
    );
    let second_result = completed(&api, &second).await;
    assert_eq!(second_result["userID"], OWNER.get());
    assert_eq!(second_result["username"], OWNER_USERNAME);
    let second_key = minted_key(&second_result);
    assert_ne!(second_key, first_key);
    assert_ne!(second_key, recovery);
    assert_eq!(owner_keys(&server), initial + 2);

    for (session, key) in [(&first, &first_key), (&second, &second_key)] {
        assert_eq!(
            server.sql(&format!(
                "select ls.status = 'completed'
                        and ls.user_id = {OWNER}
                        and ls.api_key_id = k.id
                        and k.user_id = {OWNER}
                        and encode(ls.token_hash, 'hex') = '{session_digest}'
                        and encode(k.token_hash, 'hex') = '{key_digest}'
                        and octet_length(ls.token_hash) = 32
                        and octet_length(k.token_hash) = 32
                        and p.library and p.notes and p.write and p.files
                        and gp.library and gp.write
                 from login_sessions ls
                 join api_keys k on k.id = ls.api_key_id
                 join api_key_user_permissions p on p.api_key_id = k.id
                 join api_key_all_groups_permissions gp on gp.api_key_id = k.id
                 where ls.token_hash = decode('{session_digest}', 'hex')",
                session_digest = session.digest(),
                key_digest = seed::digest(key),
            )),
            "t"
        );
        assert_eq!(
            server.sql(&format!(
                "select position('{session}' in row_to_json(ls)::text) = 0
                        and position('{key}' in row_to_json(ls)::text) = 0
                        and position('{session}' in row_to_json(k)::text) = 0
                        and position('{key}' in row_to_json(k)::text) = 0
                 from login_sessions ls
                 join api_keys k on k.id = ls.api_key_id
                 where ls.token_hash = decode('{digest}', 'hex')",
                session = session.as_str(),
                key = key.as_str(),
                digest = session.digest(),
            )),
            "t"
        );
        let current = api.get("/keys/current").key(key).send().await;
        assert_eq!(current.status, StatusCode::OK, "{current:?}");
        let current = current.json();
        assert_eq!(current["userID"], OWNER.get());
        assert_eq!(current["username"], OWNER_USERNAME);
        assert_eq!(current["displayName"], OWNER_DISPLAY_NAME);
        assert_eq!(current["access"], full_access());
    }

    assert_eq!(
        server.sql(&format!(
            "select count(*) from api_keys where token_hash = decode('{}', 'hex')",
            seed::digest(&recovery)
        )),
        "0"
    );
    let current = api.get("/keys/current").key(&recovery).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

#[tokio::test]
async fn mapped_non_bootstrap_identity_mints_a_key_for_bob() {
    let server = key_auth_server().await;
    add_bob_identity(&server);
    let api = server.api();
    let bob_keys = || format!("select count(*) from api_keys where user_id = {BOB}");
    assert_eq!(server.sql(&bob_keys()), "0");
    let owner_keys = owner_key_count(&server);

    let session = create_session(&api).await;
    assert_eq!(
        approve(&api, &session, &identity(BOB_SUBJECT)).await,
        StatusCode::OK
    );
    let result = completed(&api, &session).await;
    assert_eq!(result["userID"], BOB.get());
    assert_eq!(result["username"], "bob");
    let key = minted_key(&result);
    assert_eq!(server.sql(&bob_keys()), "1");
    assert_eq!(owner_key_count(&server), owner_keys);
    assert_eq!(
        server.sql(&format!(
            "select ls.status = 'completed'
                    and ls.user_id = {BOB}
                    and ls.api_key_id = k.id
                    and k.user_id = {BOB}
                    and encode(k.token_hash, 'hex') = '{key_digest}'
                    and p.library and p.notes and p.write and p.files
                    and gp.library and gp.write
             from login_sessions ls
             join api_keys k on k.id = ls.api_key_id
             join api_key_user_permissions p on p.api_key_id = k.id
             join api_key_all_groups_permissions gp on gp.api_key_id = k.id
             where ls.token_hash = decode('{session_digest}', 'hex')",
            key_digest = seed::digest(&key),
            session_digest = session.digest(),
        )),
        "t"
    );
    let current = api.get("/keys/current").key(&key).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
    assert_eq!(
        current.json(),
        json!({
            "key": key.as_str(),
            "userID": BOB.get(),
            "username": "bob",
            "displayName": "Bob",
            "access": full_access(),
        })
    );
}

#[tokio::test]
async fn expired_login_sessions_are_terminal_without_minting_a_key() {
    let server = key_auth_server().await;
    let api = server.api();
    let session = create_session(&api).await;
    let keys_before = owner_key_count(&server);
    server.sql(&format!(
        "update login_sessions
         set created_at = now() - interval '1 hour', expires_at = now() - interval '1 second'
         where token_hash = decode('{}', 'hex') and status = 'pending'",
        session.digest()
    ));
    assert_eq!(
        session_row(
            &server,
            &session,
            "expires_at < now() and status = 'pending' and api_key_id is null"
        ),
        "t"
    );

    let path = format!("/keys/sessions/{}", session.as_str());
    let polled = api.get(&path).send().await;
    assert_eq!(polled.status, StatusCode::GONE, "{polled:?}");
    let deleted = api.delete(&path).send().await;
    assert_eq!(deleted.status, StatusCode::CONFLICT, "{deleted:?}");
    assert_eq!(owner_key_count(&server), keys_before);
}

#[tokio::test]
async fn login_approval_expires_while_waiting_for_library_authority() {
    let config = ServerConfig {
        database_timeouts: Some(DatabaseTimeouts {
            statement_seconds: 30,
            lock_seconds: 30,
        }),
        ..seed::key_auth_config()
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let session = create_session(&api).await;
    let keys_before = owner_key_count(&server);
    let this_session = format!("token_hash = decode('{}', 'hex')", session.digest());
    let mut blocker = server.session();
    let pid = blocker.query(&format!(
        "begin; select pg_backend_pid() from library where id = \
         (select library_id from personal_libraries where user_id = {OWNER}) for update;"
    ));
    server.sql(&format!(
        "update login_sessions set expires_at = clock_timestamp() + interval '8 seconds' \
         where {this_session}"
    ));
    let request = {
        let api = Api::new(server.public_url());
        let session = session.clone();
        tokio::spawn(async move { approve(&api, &session, &identity(OIDC_SUBJECT)).await })
    };
    let waiting = format!(
        "exists(select 1 from pg_stat_activity, login_sessions \
         where {this_session} and xact_start < expires_at \
         and {pid} = any(pg_blocking_pids(pg_stat_activity.pid)) \
         and query like '%from library%for share%')"
    );
    let deadline = Instant::now() + Duration::from_secs(6);
    while server.sql(&format!("select {waiting}")) != "t" {
        assert!(
            Instant::now() < deadline,
            "approval never waited on the library lock"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    server.sql(&format!(
        "select pg_sleep_until(expires_at) from login_sessions where {this_session}"
    ));
    assert_eq!(
        server.sql(&format!(
            "select {waiting} and (select expires_at <= clock_timestamp() \
             from login_sessions where {this_session})"
        )),
        "t"
    );
    assert_eq!(blocker.query("commit; select 'released';"), "released");
    assert_eq!(request.await.expect("approval task"), StatusCode::GONE);

    let polled = poll(&api, &session).await;
    assert_eq!(polled.status, StatusCode::GONE, "{polled:?}");
    assert_eq!(
        session_row(
            &server,
            &session,
            "status = 'pending' and user_id is null and api_key_id is null \
             and completed_at is null"
        ),
        "t"
    );
    assert_eq!(owner_key_count(&server), keys_before);
}

#[tokio::test]
async fn disabled_bootstrap_user_cannot_approve_a_login_session() {
    let server = key_auth_server().await;
    let api = server.api();
    let session = create_session(&api).await;
    let keys_before = owner_key_count(&server);
    server.sql(&format!(
        "update users set disabled_at = now() where id = {OWNER}"
    ));

    assert_eq!(
        approve(&api, &session, &identity(OIDC_SUBJECT)).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(owner_key_count(&server), keys_before);
    assert_eq!(
        session_row(
            &server,
            &session,
            "status = 'pending' and api_key_id is null"
        ),
        "t"
    );
    server.sql(&format!(
        "update users set disabled_at = null where id = {OWNER}"
    ));
    let current = api.get("/keys/current").key(&seed::recovery()).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

fn derived_login_key(session: &SessionToken) -> ApiToken {
    let alphabet = KEY_ALPHABET.as_bytes();
    let mut key = String::new();
    let mut counter: u32 = 0;
    while key.len() < 24 {
        let mut mac = Hmac::<Sha256>::new_from_slice(LOGIN_KDF_KEY.as_bytes())
            .expect("HMAC accepts any key length");
        mac.update(b"xotero login api key\0");
        mac.update(session.as_str().as_bytes());
        mac.update(&counter.to_be_bytes());
        key.extend(
            mac.finalize()
                .into_bytes()
                .iter()
                .filter(|&&byte| byte < 231)
                .map(|&byte| char::from(alphabet[usize::from(byte) % alphabet.len()])),
        );
        counter += 1;
    }
    key.truncate(24);
    ApiToken::new(&key)
}

#[tokio::test]
async fn login_collision_detection_compares_the_configured_recovery_digest() {
    let server = key_auth_server().await;
    let session = create_session(&server.api()).await;
    let collision = derived_login_key(&session);
    let count = server.sql("select count(*) from api_keys");
    let server = server
        .restart(ServerConfig::owner_keys(
            KeySpec::read_write(&collision),
            vec![],
        ))
        .await
        .expect("server restarts with the colliding recovery key");
    let api = server.api();

    assert_eq!(
        approve(&api, &session, &identity(OIDC_SUBJECT)).await,
        StatusCode::CONFLICT
    );
    assert_eq!(server.sql("select count(*) from api_keys"), count);
    let polled = poll(&api, &session).await;
    assert_eq!(polled.status, StatusCode::OK, "{polled:?}");
    assert_eq!(polled.json()["status"], "pending");

    let server = server
        .restart(seed::key_auth_config())
        .await
        .expect("server restarts");
    let api = server.api();
    assert_eq!(
        approve(&api, &session, &identity(OIDC_SUBJECT)).await,
        StatusCode::OK
    );
    assert_eq!(minted_key(&completed(&api, &session).await), collision);
}

async fn poll_json(api: &Api, session: &SessionToken) -> serde_json::Value {
    let polled = poll(api, session).await;
    assert_eq!(polled.status, StatusCode::OK, "{polled:?}");
    assert_eq!(polled.single("Content-Type"), Ok("application/json"));
    polled.json()
}

#[tokio::test]
async fn login_session_hands_out_the_key_only_after_authorization() {
    let recovery = ApiToken::new("recoverytoken");
    let config = || ServerConfig::owner_keys(KeySpec::read_write(&recovery), vec![]);
    let server = Server::start(Services::shared().await, config())
        .await
        .expect("server starts");
    let api = server.api();

    let created = api.post("/keys/sessions").json(&json!({})).send().await;
    assert_eq!(created.status, StatusCode::CREATED, "{created:?}");
    assert_eq!(created.single("Content-Type"), Ok("application/json"));
    let created = created.json();
    let session = SessionToken::new(created["sessionToken"].as_str().expect("session token"));
    assert!(!session.as_str().is_empty());
    let login_url = created["loginURL"].as_str().expect("login URL");
    assert_eq!(
        login_url,
        format!("{}/login?session={}", server.public_url(), session.as_str())
    );
    let page = api.url(Method::GET, login_url).send().await;
    assert_eq!(page.status, StatusCode::OK, "{page:?}");
    assert_eq!(page.single("Content-Type"), Ok("text/html; charset=utf-8"));
    assert!(
        String::from_utf8_lossy(&page.body).contains("Authorize"),
        "{page:?}"
    );
    let pending = json!({"status": "pending"});
    assert_eq!(poll_json(&api, &session).await, pending);

    let server = server.restart(config()).await.expect("server restarts");
    let api = server.api();
    assert_eq!(poll_json(&api, &session).await, pending);
    let mut foreign = identity(OIDC_SUBJECT).to_vec();
    foreign.push(("Origin", "https://evil.example".to_owned()));
    assert_eq!(
        approve(&api, &session, &foreign).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(poll_json(&api, &session).await, pending);
    for headers in &rejected_identities() {
        assert_eq!(
            approve(&api, &session, headers).await,
            StatusCode::FORBIDDEN,
            "{headers:?}"
        );
        assert_eq!(poll_json(&api, &session).await, pending, "{headers:?}");
    }

    let approved = api
        .post("/login")
        .header("Origin", &server.public_url())
        .header("X-Xotero-OIDC-Issuer", OIDC_ISSUER)
        .header("X-Xotero-OIDC-Subject", OIDC_SUBJECT)
        .form(&[("session", session.as_str())])
        .send()
        .await;
    assert_eq!(approved.status, StatusCode::OK, "{approved:?}");
    assert_eq!(
        approved.single("Content-Type"),
        Ok("text/plain; charset=utf-8")
    );
    let result = poll_json(&api, &session).await;
    let key = minted_key(&result);
    assert_ne!(key, recovery);
    let completed = json!({
        "status": "completed",
        "apiKey": key.as_str(),
        "userID": OWNER.get(),
        "username": OWNER_USERNAME,
    });
    assert_eq!(result, completed);

    let server = server.restart(config()).await.expect("server restarts");
    let api = server.api();
    assert_eq!(poll_json(&api, &session).await, completed);
    let current = api.get("/keys/current").key(&key).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
    assert_eq!(
        current.json(),
        json!({
            "key": key.as_str(),
            "userID": OWNER.get(),
            "username": OWNER_USERNAME,
            "displayName": OWNER_DISPLAY_NAME,
            "access": full_access(),
        })
    );
    let path = format!("/keys/sessions/{}", session.as_str());
    let refused = api.delete(&path).send().await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{refused:?}");
    assert_eq!(poll_json(&api, &session).await, completed);

    let cancelled = create_session(&api).await;
    let path = format!("/keys/sessions/{}", cancelled.as_str());
    let deleted = api.delete(&path).send().await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert!(deleted.body.is_empty(), "{deleted:?}");
    assert_eq!(
        poll_json(&api, &cancelled).await,
        json!({"status": "cancelled"})
    );
    let again = api.delete(&path).send().await;
    assert_eq!(again.status, StatusCode::CONFLICT, "{again:?}");
}

#[tokio::test]
async fn the_login_consent_endpoint_validates_the_session_token() {
    let server = key_auth_server().await;
    let api = server.api();
    let unknown = SessionToken::new("nope");

    let missing = api.get("/login").send().await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST, "{missing:?}");
    let page = api.get("/login?session=nope").send().await;
    assert_eq!(page.status, StatusCode::NOT_FOUND, "{page:?}");
    assert_eq!(
        approve(&api, &unknown, &identity(OIDC_SUBJECT)).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(poll(&api, &unknown).await.status, StatusCode::NOT_FOUND);
}

const UNKNOWN_SESSION: &str =
    "__Host-xotero-session=0000000000000000000000000000000000000000000000000000000000000000";

fn session_cookie(login: &Response) -> String {
    format!(
        "__Host-xotero-session={}",
        set_cookie(login, "__Host-xotero-session")
    )
}

async fn signed_in(api: &Api, browser: &str, login: &Response) -> StatusCode {
    api.get("/xotero/web/config")
        .header("Cookie", &format!("{browser}; {}", session_cookie(login)))
        .send()
        .await
        .status
}

async fn web_server() -> Server<'static> {
    Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts")
}

#[tokio::test]
async fn web_login_ignores_a_session_cookie_the_server_does_not_know() {
    let server = web_server().await;
    let api = server.api();

    let (browser, login) =
        web_login(&api, &server.public_url(), &[UNKNOWN_SESSION.to_owned()]).await;

    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    assert_eq!(signed_in(&api, &browser, &login).await, StatusCode::OK);
}

#[tokio::test]
async fn web_login_after_logout_accepts_the_revoked_session_cookie() {
    let server = web_server().await;
    let api = server.api();
    let origin = server.public_url();
    let (browser, first) = web_login(&api, &origin, &[]).await;
    assert_eq!(first.status, StatusCode::OK, "{first:?}");
    let revoked = session_cookie(&first);
    let logout = api
        .post("/xotero/web/session/logout")
        .header("Origin", &origin)
        .header("Cookie", &format!("{browser}; {revoked}"))
        .header(
            "X-Xotero-CSRF",
            first.json()["csrfToken"].as_str().expect("session csrf"),
        )
        .send()
        .await;
    assert_eq!(logout.status, StatusCode::NO_CONTENT, "{logout:?}");

    let (browser, login) = web_login(&api, &origin, &[browser, revoked]).await;

    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    assert_eq!(signed_in(&api, &browser, &login).await, StatusCode::OK);
}

#[tokio::test]
async fn web_login_replaces_an_expired_session_whatever_cookie_it_carries() {
    let server = web_server().await;
    let api = server.api();
    let origin = server.public_url();
    let (browser, first) = web_login(&api, &origin, &[]).await;
    assert_eq!(first.status, StatusCode::OK, "{first:?}");
    server.sql(
        "update web_sessions set created_at = now() - interval '9 hours', \
         expires_at = now() - interval '1 hour'",
    );

    let (browser, login) = web_login(&api, &origin, &[browser, UNKNOWN_SESSION.to_owned()]).await;

    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    assert_eq!(signed_in(&api, &browser, &login).await, StatusCode::OK);
}

#[tokio::test]
async fn web_login_without_the_session_cookie_replaces_the_live_session() {
    let server = web_server().await;
    let api = server.api();
    let origin = server.public_url();
    let (browser, first) = web_login(&api, &origin, &[]).await;
    assert_eq!(first.status, StatusCode::OK, "{first:?}");

    let (_, lost) = web_login(&api, &origin, std::slice::from_ref(&browser)).await;
    let (_, forged) = web_login(
        &api,
        &origin,
        &[browser.clone(), UNKNOWN_SESSION.to_owned()],
    )
    .await;

    assert_eq!(lost.status, StatusCode::OK, "{lost:?}");
    assert_eq!(forged.status, StatusCode::OK, "{forged:?}");
    assert_eq!(
        signed_in(&api, &browser, &first).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        signed_in(&api, &browser, &lost).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(signed_in(&api, &browser, &forged).await, StatusCode::OK);
}
