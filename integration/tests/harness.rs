use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::Api;
use crate::support::ids::{ApiToken, Library, LibraryVersion, ObjectKey};
use crate::support::locks::{blocked_by, lock_waiters, Holder};
use crate::support::login::web_session;
use crate::support::process::{NotReady, Probe, Process};
use crate::support::server::{
    DatabasePoolLimits, DatabaseTimeouts, KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY,
};
use crate::support::services::Services;
use crate::support::upload::Upload;

const GLOBAL_FIXTURES: &str = include_str!("../../contracts/data/global.json");

#[tokio::test]
async fn healthy_endpoint_and_stale_log_do_not_mark_a_new_child_ready() {
    let services = Services::shared().await;
    let tenant = services.tenant().await;
    let endpoint = services.s3_endpoint();
    let health = format!("{endpoint}/health/ready");
    let marker = "Startup endpoints ready";
    assert!(reqwest::get(&health).await.unwrap().status().is_success());

    let log = tenant.dir.join("probe.log");
    std::fs::write(&log, format!("{marker} {endpoint}\n")).unwrap();
    let mut child = Process::spawn(Command::new("sleep").arg("infinity"), &log);
    let ready = child
        .ready(
            Probe::HttpAfterLog {
                url: &health,
                marker,
                endpoint,
            },
            Duration::ZERO,
        )
        .await;
    assert!(matches!(ready, Err(NotReady::TimedOut)), "{ready:?}");
}

fn config(key: &ApiToken) -> ServerConfig {
    ServerConfig::owner_keys(KeySpec::read_write(key), vec![])
}

async fn round_trip(api: &Api, key: &ApiToken, s3_endpoint: &str, bytes: &[u8]) -> Vec<u8> {
    let library = Library::User(OWNER);
    let item = ObjectKey::new("HARNESS2");
    let created = api
        .post(&library.path("/items"))
        .key(key)
        .unmodified_since(LibraryVersion::new(0))
        .json(&json!([{
            "key": item.to_string(),
            "itemType": "attachment",
            "linkMode": "imported_file",
            "filename": "t.txt",
            "contentType": "text/plain",
        }]))
        .send()
        .await;
    assert_eq!(
        created.json()["successful"]["0"]["key"],
        item.to_string().as_str(),
        "{created:?}"
    );
    let file = library.path(&format!("/items/{item}/file"));
    let md5 = format!("{:x}", Md5::digest(bytes));
    let size = bytes.len().to_string();
    let authorized = api
        .post(&file)
        .key(key)
        .header("If-None-Match", "*")
        .form(&[
            ("md5", md5.as_str()),
            ("filename", "t.txt"),
            ("filesize", size.as_str()),
            ("mtime", "1700000000000"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(api, bytes).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
    let registered = api
        .post(&file)
        .key(key)
        .header("If-None-Match", "*")
        .form(&[("upload", upload.key.as_str())])
        .send()
        .await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let redirect = api.get(&file).key(key).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{redirect:?}");
    assert_eq!(redirect.header("Zotero-File-MD5"), Some(md5.as_str()));
    let location = redirect.header("Location").expect("signed download URL");
    assert!(location.starts_with(s3_endpoint), "{location}");
    let download = api.url(Method::GET, location).send().await;
    assert_eq!(download.status, StatusCode::OK, "{download:?}");
    download.body
}

#[tokio::test]
async fn servers_on_separate_databases_serve_files_concurrently() {
    let services = Services::shared().await;
    let key = ApiToken::new("harnesskey");
    let (first, second) = tokio::join!(
        Server::start(services, config(&key)),
        Server::start(services, config(&key)),
    );
    let first = first.expect("first server starts");
    let second = second.expect("second server starts");

    let (first_api, second_api) = (first.api(), second.api());
    let (first_bytes, second_bytes) = tokio::join!(
        round_trip(&first_api, &key, services.s3_endpoint(), b"first server"),
        round_trip(&second_api, &key, services.s3_endpoint(), b"second server"),
    );
    assert_eq!(first_bytes, b"first server");
    assert_eq!(second_bytes, b"second server");

    let status = first.terminate().await;
    assert!(status.success(), "{status}");
    let current = second_api.get("/keys/current").key(&key).send().await;
    assert_eq!(current.status, StatusCode::OK, "{current:?}");
}

#[tokio::test]
async fn saturated_database_pool_times_out_and_recovers() {
    let key = ApiToken::new("pool-fixture-key");
    let mut config = config(&key);
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 1,
        acquire_timeout_seconds: 1,
    });
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let before = api.get("/keys/current").key(&key).send().await;
    assert_eq!(before.status, StatusCode::OK, "{before:?}");
    let (cookies, _) = web_session(&api, &server.public_url()).await;
    let web_config = || api.get("/xotero/web/config").header("Cookie", &cookies);
    let web_before = web_config().send().await;
    assert_eq!(web_before.status, StatusCode::OK, "{web_before:?}");

    let holder = Holder::begin(&server, "lock table users in access exclusive mode");
    let occupying = api.get("/keys/current").key(&key);
    let occupying = tokio::spawn(async move { occupying.send().await });
    let backend = blocked_by(&server, holder.pid, &[&occupying]).await;
    let started = Instant::now();
    let waiting = tokio::time::timeout(
        Duration::from_secs(6),
        api.get("/keys/current").key(&key).send(),
    )
    .await;
    let elapsed = started.elapsed();
    let web_waiting = tokio::time::timeout(Duration::from_secs(6), web_config().send()).await;
    let live = tokio::time::timeout(Duration::from_secs(3), api.get("/health/live").send()).await;
    let ready = tokio::time::timeout(Duration::from_secs(4), api.get("/health/ready").send()).await;
    let still_blocked = server.sql(&format!(
        "select {} = any(pg_blocking_pids({backend}))",
        holder.pid
    ));
    holder.rollback();
    let live = live.expect("liveness does not wait for the pool");
    assert_eq!(live.status, StatusCode::NO_CONTENT, "{live:?}");
    let ready = ready.expect("readiness has a bounded wait");
    assert_eq!(ready.status, StatusCode::SERVICE_UNAVAILABLE, "{ready:?}");
    assert_eq!(ready.single("Cache-Control"), Ok("no-store"));

    let waiting = waiting.expect("waiting request returns before the outer deadline");
    assert_eq!(
        waiting.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{waiting:?}"
    );
    let retry_after = waiting.single("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Ok(Ok(1..))), "{waiting:?}");
    assert!(waiting.body.is_empty(), "{waiting:?}");
    let web_waiting = web_waiting.expect("web request returns before the outer deadline");
    assert_eq!(
        web_waiting.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{web_waiting:?}"
    );
    let retry_after = web_waiting.single("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Ok(Ok(1..))), "{web_waiting:?}");
    assert!(web_waiting.body.is_empty(), "{web_waiting:?}");
    assert!(elapsed >= Duration::from_secs(1), "{elapsed:?}");
    assert_eq!(still_blocked, "t");
    let occupying = occupying.await.expect("occupying request finishes");
    assert_eq!(occupying.status, StatusCode::OK, "{occupying:?}");
    let recovered = api.get("/keys/current").key(&key).send().await;
    assert_eq!(recovered.status, StatusCode::OK, "{recovered:?}");
    assert_eq!(recovered.body, before.body);
    let ready = api.get("/health/ready").send().await;
    assert_eq!(ready.status, StatusCode::NO_CONTENT, "{ready:?}");
}

const POSTGRES_SOCKET: &str = ".s.PGSQL.5432";

fn drop_startup_options(dir: &Path, upstream: &Path) {
    std::fs::create_dir(dir).unwrap_or_else(|e| panic!("create {}: {e}", dir.display()));
    let listener = UnixListener::bind(dir.join(POSTGRES_SOCKET)).expect("bind pooler socket");
    let upstream = upstream.join(POSTGRES_SOCKET);
    std::thread::spawn(move || {
        for client in listener.incoming().flatten() {
            let upstream = upstream.clone();
            std::thread::spawn(move || relay_without_options(client, &upstream));
        }
    });
}

fn relay_without_options(mut client: UnixStream, upstream: &Path) -> std::io::Result<()> {
    let mut length = [0; 4];
    client.read_exact(&mut length)?;
    let mut startup = vec![0; u32::from_be_bytes(length) as usize - 4];
    client.read_exact(&mut startup)?;
    let (protocol, parameters) = startup.split_at(4);
    assert_eq!(protocol, 196_608u32.to_be_bytes(), "a plain 3.0 startup");
    let mut kept = protocol.to_vec();
    let mut fields = parameters.split(|&byte| byte == 0);
    while let (Some(name), Some(value)) = (fields.next(), fields.next()) {
        if name.is_empty() {
            break;
        }
        if name != b"options" {
            for field in [name, value] {
                kept.extend_from_slice(field);
                kept.push(0);
            }
        }
    }
    kept.push(0);
    let mut server = UnixStream::connect(upstream)?;
    server.write_all(&(kept.len() as u32 + 4).to_be_bytes())?;
    server.write_all(&kept)?;
    let (mut from_client, mut to_server) = (client.try_clone()?, server.try_clone()?);
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut from_client, &mut to_server);
        let _ = to_server.shutdown(Shutdown::Both);
    });
    std::io::copy(&mut server, &mut client)?;
    client.shutdown(Shutdown::Both)
}

async fn held_library_lock_answers_503(timeouts: DatabaseTimeouts, sqlstate: &str, message: &str) {
    let deadline = Duration::from_secs(u64::from(
        timeouts.statement_seconds.min(timeouts.lock_seconds),
    ));
    let key = ApiToken::new("deadline-fixture-key");
    let services = Services::shared().await;
    let server = Server::start(services, config(&key))
        .await
        .expect("server starts");
    let pooler = server.dir().join("pooler");
    drop_startup_options(&pooler, services.socket_dir());
    let mut config = config(&key);
    config.database_timeouts = Some(timeouts);
    config.database_socket_dir = Some(pooler);
    let server = server
        .restart(config)
        .await
        .expect("server restarts behind a pooler that drops startup options");
    let api = server.api();
    let before = server.library_version(OWNER_LIBRARY);
    let objects = format!("select count(*) from object where library_id = {OWNER_LIBRARY}");
    let objects_before = server.sql(&objects);
    let write = || {
        api.post(&Library::User(OWNER).path("/items"))
            .key(&key)
            .unmodified_since(before)
            .json(&json!([{"key": "DEADLN22", "itemType": "book"}]))
    };

    let holder = Holder::begin(
        &server,
        &format!("select id from library where id = {OWNER_LIBRARY} for update"),
    );
    let started = Instant::now();
    let blocked = tokio::time::timeout(deadline + Duration::from_secs(5), write().send()).await;
    let elapsed = started.elapsed();
    holder.rollback();

    let blocked = blocked.expect("the write answers by the database deadline");
    assert_eq!(
        blocked.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{blocked:?}"
    );
    let retry_after = blocked.single("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Ok(Ok(1..))), "{blocked:?}");
    assert!(blocked.body.is_empty(), "{blocked:?}");
    assert!(elapsed >= deadline, "{elapsed:?}");
    assert_eq!(server.sql_errors(sqlstate), [message]);
    assert_eq!(server.library_version(OWNER_LIBRARY), before);
    assert_eq!(server.sql(&objects), objects_before);

    let retried = write().send().await;
    assert_eq!(retried.status, StatusCode::OK, "{retried:?}");
    assert_eq!(
        retried.json()["successful"]["0"]["key"],
        "DEADLN22",
        "{retried:?}"
    );
    assert_eq!(
        server.library_version(OWNER_LIBRARY),
        LibraryVersion::new(before.get() + 1)
    );
}

#[tokio::test]
async fn a_write_past_the_lock_timeout_answers_503_and_applies_nothing() {
    held_library_lock_answers_503(
        DatabaseTimeouts {
            statement_seconds: 60,
            lock_seconds: 2,
        },
        "55P03",
        "canceling statement due to lock timeout",
    )
    .await;
}

#[tokio::test]
async fn a_write_past_the_statement_timeout_answers_503_and_applies_nothing() {
    held_library_lock_answers_503(
        DatabaseTimeouts {
            statement_seconds: 2,
            lock_seconds: 60,
        },
        "57014",
        "canceling statement due to statement timeout",
    )
    .await;
}

#[tokio::test]
async fn a_write_canceled_as_a_deadlock_victim_answers_503_and_applies_nothing() {
    let key = ApiToken::new("deadlock-fixture-key");
    let services = Services::shared().await;
    let server = Server::start(services, config(&key))
        .await
        .expect("server starts");
    let database = server.sql("select current_database()");
    services.psql(
        "postgres",
        "postgres",
        &format!("alter database {database} set deadlock_timeout = '1ms'"),
    );
    let server = server
        .restart(config(&key))
        .await
        .expect("restart with the test database timeout");
    let api = server.api();
    server.sql(&format!(
        r##"insert into setting (library_id, key, version, value)
           values ({OWNER_LIBRARY}, 'tagColors', 1, '[{{"name":"old","color":"#000"}}]')"##
    ));
    let before = server.library_version(OWNER_LIBRARY);
    let stored = format!(
        "select value from setting where library_id = {OWNER_LIBRARY} and key = 'tagColors'"
    );
    let stored_before = server.sql(&stored);
    let colors = json!([{"name": "new", "color": "#fff"}]);
    let write = || {
        let (api, key) = (api.clone(), key.clone());
        let body = json!({"tagColors": {"value": colors}});
        tokio::spawn(async move {
            api.post(&Library::User(OWNER).path("/settings"))
                .key(&key)
                .json(&body)
                .send()
                .await
        })
    };

    let mut holder = services.session("postgres", &database);
    let holder_pid: i32 = holder
        .query(&format!(
            "begin;
             set local deadlock_timeout = '60s';
             set local lock_timeout = '20s';
             select pg_backend_pid() from setting
             where library_id = {OWNER_LIBRARY} and key = 'tagColors' for update;"
        ))
        .parse()
        .expect("holder PID is an integer");
    let gate = Holder::begin(&server, "lock table setting in share mode");
    let writing = write();
    let writer = lock_waiters(&server, gate.pid, "insert into setting", 1, &[&writing]).await[0];
    holder.send(&format!(
        "select id from library where id = {OWNER_LIBRARY} for update; rollback;"
    ));
    assert_eq!(blocked_by(&server, writer, &[&writing]).await, holder_pid);
    gate.rollback();
    assert_eq!(holder.receive(), OWNER_LIBRARY.to_string());

    let victim = writing.await.expect("settings task");
    assert_eq!(victim.status, StatusCode::SERVICE_UNAVAILABLE, "{victim:?}");
    let retry_after = victim.single("Retry-After").map(str::parse::<u64>);
    assert!(matches!(retry_after, Ok(Ok(1..))), "{victim:?}");
    assert!(victim.body.is_empty(), "{victim:?}");
    assert_eq!(server.sql_errors("40P01"), ["deadlock detected"]);
    assert_eq!(server.library_version(OWNER_LIBRARY), before);
    assert_eq!(server.sql(&stored), stored_before);

    let retried = write().await.expect("retry task");
    assert_eq!(retried.status, StatusCode::NO_CONTENT, "{retried:?}");
    assert_eq!(
        serde_json::from_str::<Value>(&server.sql(&stored)).expect("stored tag colors"),
        colors
    );
    assert_eq!(
        server.library_version(OWNER_LIBRARY),
        LibraryVersion::new(before.get() + 1)
    );
}

#[tokio::test]
async fn health_probes_match_the_global_fixtures() {
    let key = ApiToken::new("probekey");
    let server = Server::start(Services::shared().await, config(&key))
        .await
        .expect("server starts");
    let api = server.api();
    let fixtures: Vec<Value> = serde_json::from_str(GLOBAL_FIXTURES).expect("global.json parses");
    let probes: Vec<&Value> = fixtures
        .iter()
        .filter(|case| {
            matches!(
                case["contract"].as_str(),
                Some("global.health.live" | "global.health.ready")
            )
        })
        .collect();
    assert_eq!(probes.len(), 2);
    for case in probes {
        let request = &case["request"];
        let expected = &case["response"];
        assert_eq!(request["method"], "GET");
        let path = request["path"].as_str().expect("fixture path");
        let response = api.get(path).send().await;
        assert_eq!(
            Value::from(response.status.as_u16()),
            expected["status"],
            "{path}: {response:?}"
        );
        let headers = expected["headers"].as_object().expect("fixture headers");
        for (name, value) in headers {
            assert_eq!(
                response.single(name),
                Ok(value.as_str().expect("fixture header value")),
                "{path} {name}"
            );
        }
        assert!(response.header("Content-Type").is_none(), "{response:?}");
        assert_eq!(expected["body"], Value::Null);
        assert!(response.body.is_empty(), "{response:?}");
    }
}

#[tokio::test]
async fn server_connects_as_a_database_owner_without_superuser() {
    let key = ApiToken::new("harnesskey");
    let server = Server::start(Services::shared().await, config(&key))
        .await
        .expect("server starts");

    assert_eq!(
        server.sql("select rolsuper from pg_roles where rolname = current_user"),
        "f"
    );
    assert_eq!(
        server.sql(
            "select pg_get_userbyid(datdba) = current_user \
             from pg_database where datname = current_database()"
        ),
        "t"
    );
    assert_eq!(
        server.sql(
            "select count(*) > 0 from pg_stat_activity \
             where datname = current_database() and usename = current_user \
             and pid <> pg_backend_pid()"
        ),
        "t"
    );
}

#[tokio::test]
async fn restart_keeps_the_library_and_applies_new_keys() {
    let before = ApiToken::new("beforekey");
    let after = ApiToken::new("afterkey");
    let server = Server::start(Services::shared().await, config(&before))
        .await
        .expect("server starts");
    let items = Library::User(OWNER).path("/items");
    let written = server
        .api()
        .post(&items)
        .key(&before)
        .unmodified_since(LibraryVersion::new(0))
        .json(&json!([{"key": "RSTRT222", "itemType": "book"}]))
        .send()
        .await;
    assert_eq!(written.status, StatusCode::OK, "{written:?}");

    let server = server
        .restart(ServerConfig::owner_keys(KeySpec::read_only(&after), vec![]))
        .await
        .expect("server restarts");
    let api = server.api();
    let refused = api.get("/keys/current").key(&before).send().await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    let listed = api
        .get(&format!("{items}?format=versions&since=0"))
        .key(&after)
        .send()
        .await
        .json();
    let keys = listed
        .as_object()
        .map(|versions| versions.keys().map(String::as_str).collect::<Vec<_>>());
    assert_eq!(keys, Some(vec!["RSTRT222"]), "{listed}");
}

#[tokio::test]
async fn dedicated_services_stop_without_touching_shared_ones() {
    let key = ApiToken::new("harnesskey");
    let shared = Services::shared().await;
    let survivor = Server::start(shared, config(&key))
        .await
        .expect("shared server starts");
    let dedicated = Services::dedicated().await;
    assert_ne!(dedicated.s3_endpoint(), shared.s3_endpoint());
    let isolated = Server::start(&dedicated, config(&key))
        .await
        .expect("dedicated server starts");
    let bytes = round_trip(&isolated.api(), &key, dedicated.s3_endpoint(), b"dedicated").await;
    assert_eq!(bytes, b"dedicated");

    drop(isolated);
    drop(dedicated);
    let bytes = round_trip(&survivor.api(), &key, shared.s3_endpoint(), b"shared").await;
    assert_eq!(bytes, b"shared");
}
