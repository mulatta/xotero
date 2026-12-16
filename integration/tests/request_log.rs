use std::collections::HashMap;
use std::time::{Duration, Instant};

use reqwest::StatusCode;

use crate::support::api::Response;
use crate::support::ids::{ApiToken, Library};
use crate::support::locks::{blocked_by, Holder};
use crate::support::server::{
    DatabasePoolLimits, KeySpec, Server, ServerConfig, OWNER, OWNER_USERNAME,
};
use crate::support::services::Services;
use crate::support::sessions::password_session;

const KEY: &str = "request-log-key";
const QUERY_SECRET: &str = "query-value-6f1c2e";

struct Line {
    level: String,
    message: String,
    fields: HashMap<String, String>,
}

impl Line {
    fn field(&self, name: &str) -> Option<&str> {
        self.fields.get(name).map(String::as_str)
    }

    fn milliseconds(&self, name: &str) -> f64 {
        let value = self.field(name).unwrap_or_else(|| panic!("{name} missing"));
        let parsed: f64 = value.parse().unwrap_or_else(|_| panic!("{name}={value}"));
        assert!(parsed >= 0.0, "{name}={value}");
        parsed
    }
}

fn parse(line: &str) -> Option<Line> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let target = tokens.iter().position(|token| token.ends_with(':'))?;
    let message = tokens[target + 1..]
        .iter()
        .take_while(|token| !token.contains('='))
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let fields = tokens[target + 1..]
        .iter()
        .filter_map(|token| token.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    Some(Line {
        level: tokens[target.checked_sub(1)?].to_owned(),
        message,
        fields,
    })
}

fn request_lines(server: &Server<'_>, path: &str) -> Vec<Line> {
    server
        .log()
        .lines()
        .filter_map(parse)
        .filter(|line| line.message.starts_with("request") && line.field("path") == Some(path))
        .collect()
}

fn only_line(server: &Server<'_>, path: &str) -> Line {
    let mut lines = request_lines(server, path);
    assert_eq!(lines.len(), 1, "{path}:\n{}", server.log());
    lines.remove(0)
}

fn assert_answered(line: &Line, method: &str, route: Option<&str>, response: &Response) {
    let level = if response.status.is_server_error() {
        "WARN"
    } else {
        "INFO"
    };
    assert_eq!(line.level, level, "{response:?}");
    assert_eq!(line.message, "request");
    assert_eq!(line.field("method"), Some(method));
    assert_eq!(line.field("route"), route);
    assert_eq!(
        line.field("status"),
        Some(response.status.as_str()),
        "{response:?}"
    );
    assert_eq!(
        line.field("bytes"),
        Some(response.body.len().to_string().as_str())
    );
    line.milliseconds("duration_ms");
    line.milliseconds("pool_wait_ms");
}

async fn server(config: ServerConfig) -> Server<'static> {
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

fn config(key: &ApiToken) -> ServerConfig {
    ServerConfig::owner_keys(KeySpec::read_write(key), vec![])
}

#[tokio::test]
async fn each_request_logs_one_line_with_its_outcome_and_no_query_or_key() {
    let key = ApiToken::new(KEY);
    let server = server(config(&key)).await;
    let api = server.api();
    let library = Library::User(OWNER);

    let items = library.path("/items");
    let listed = api.get(&items).key(&key).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let line = only_line(&server, &items);
    assert_answered(&line, "GET", Some("/users/{id}/items"), &listed);
    assert_eq!(line.field("api_version"), Some("3"));

    let collections = library.path("/collections");
    let refused = api
        .get(&collections)
        .key(&ApiToken::new("not-a-known-key"))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    assert_answered(
        &only_line(&server, &collections),
        "GET",
        Some("/users/{id}/collections"),
        &refused,
    );

    let missing = "/xotero/request-log-missing";
    let unrouted = api.get(missing).key(&key).send().await;
    assert_eq!(unrouted.status, StatusCode::NOT_FOUND, "{unrouted:?}");
    assert_answered(&only_line(&server, missing), "GET", None, &unrouted);

    let top = library.path("/items/top");
    let queried = api
        .get(&top)
        .key(&key)
        .query(&[("q", QUERY_SECRET)])
        .send()
        .await;
    assert_eq!(queried.status, StatusCode::OK, "{queried:?}");
    assert_answered(
        &only_line(&server, &top),
        "GET",
        Some("/users/{id}/items/top"),
        &queried,
    );

    let log = server.log();
    assert!(!log.contains(QUERY_SECRET), "{log}");
    assert!(!log.contains(KEY), "{log}");
    assert!(!log.contains("not-a-known-key"), "{log}");
}

#[tokio::test]
async fn a_server_error_logs_its_line_at_warn() {
    let key = ApiToken::new(KEY);
    let mut config = config(&key);
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 1,
        acquire_timeout_seconds: 1,
    });
    let server = server(config).await;
    let api = server.api();
    let warm = api.get("/keys/current").key(&key).send().await;
    assert_eq!(warm.status, StatusCode::OK, "{warm:?}");

    let holder = Holder::begin(&server, "lock table users in access exclusive mode");
    let occupying = api.get("/keys/current").key(&key);
    let occupying = tokio::spawn(async move { occupying.send().await });
    blocked_by(&server, holder.pid, &[&occupying]).await;
    let items = Library::User(OWNER).path("/items");
    let refused = api.get(&items).key(&key).send().await;
    holder.rollback();
    let occupying = occupying.await.expect("occupying request finishes");
    assert_eq!(occupying.status, StatusCode::OK, "{occupying:?}");
    assert_eq!(
        refused.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{refused:?}"
    );

    let line = only_line(&server, &items);
    assert_eq!(line.level, "WARN", "{}", server.log());
    assert_answered(&line, "GET", Some("/users/{id}/items"), &refused);
    assert_eq!(line.field("api_version"), Some("3"));
}

#[tokio::test]
async fn pool_wait_counts_the_time_a_request_waited_for_a_connection() {
    let key = ApiToken::new(KEY);
    let mut config = config(&key);
    config.database_pool_limits = Some(DatabasePoolLimits {
        max_connections: 1,
        acquire_timeout_seconds: 30,
    });
    let server = server(config).await;
    let api = server.api();
    let warm = api.get("/keys/current").key(&key).send().await;
    assert_eq!(warm.status, StatusCode::OK, "{warm:?}");

    let held = Duration::from_millis(1500);
    let holder = Holder::begin(&server, "lock table users in access exclusive mode");
    let occupying = api.get("/keys/current").key(&key);
    let occupying = tokio::spawn(async move { occupying.send().await });
    blocked_by(&server, holder.pid, &[&occupying]).await;
    let items = Library::User(OWNER).path("/items");
    let waiting = api.get(&items).key(&key);
    let started = Instant::now();
    let waiting = tokio::spawn(async move { waiting.send().await });
    tokio::time::sleep(held).await;
    holder.rollback();
    let waiting = waiting.await.expect("waiting request finishes");
    let elapsed = started.elapsed();
    assert_eq!(waiting.status, StatusCode::OK, "{waiting:?}");
    let occupying = occupying.await.expect("occupying request finishes");
    assert_eq!(occupying.status, StatusCode::OK, "{occupying:?}");

    let line = only_line(&server, &items);
    assert_answered(&line, "GET", Some("/users/{id}/items"), &waiting);
    let pool_wait = line.milliseconds("pool_wait_ms");
    let duration = line.milliseconds("duration_ms");
    assert!(
        pool_wait >= held.as_millis() as f64 / 2.0,
        "{pool_wait} ms of {elapsed:?}"
    );
    assert!(pool_wait <= duration, "{pool_wait} > {duration}");
    assert!(duration <= elapsed.as_secs_f64() * 1000.0, "{duration} ms");

    let occupied = request_lines(&server, "/keys/current")
        .into_iter()
        .map(|line| line.milliseconds("pool_wait_ms"))
        .fold(0.0, f64::max);
    assert!(occupied < held.as_millis() as f64 / 2.0, "{occupied} ms");
}

#[tokio::test]
async fn a_request_the_client_abandons_still_leaves_a_line() {
    let key = ApiToken::new(KEY);
    let server = server(config(&key)).await;
    let api = server.api();
    let settings = Library::User(OWNER).path("/settings");

    let holder = Holder::begin(&server, "lock table users in access exclusive mode");
    let abandoned = api
        .get(&settings)
        .key(&key)
        .timeout(Duration::from_millis(500));
    let abandoned = tokio::spawn(async move { abandoned.try_send().await });
    blocked_by(&server, holder.pid, &[]).await;
    assert!(abandoned
        .await
        .expect("abandoned request ends")
        .is_err_and(|error| error.is_timeout()));
    let deadline = Instant::now() + Duration::from_secs(5);
    let lines = loop {
        let lines = request_lines(&server, &settings);
        if !lines.is_empty() || Instant::now() > deadline {
            break lines;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    holder.rollback();
    let [line] = &lines[..] else {
        panic!("{settings}:\n{}", server.log());
    };
    assert_eq!(line.message, "request canceled");
    assert_eq!(line.level, "INFO");
    assert_eq!(line.field("method"), Some("GET"));
    assert_eq!(line.field("status"), None);
    line.milliseconds("duration_ms");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        request_lines(&server, &settings).len(),
        1,
        "{}",
        server.log()
    );
}

#[tokio::test]
async fn each_line_names_the_authenticated_account_and_nothing_else_about_it() {
    let key = ApiToken::new(KEY);
    let server = server(config(&key)).await;
    let api = server.api();
    let library = Library::User(OWNER);
    let owner = OWNER.to_string();

    let items = library.path("/items");
    let keyed = api.get(&items).key(&key).send().await;
    assert_eq!(keyed.status, StatusCode::OK, "{keyed:?}");
    assert_eq!(
        only_line(&server, &items).field("account"),
        Some(owner.as_str())
    );

    let session = password_session(&server, OWNER_USERNAME).await;
    let collections = library.path("/collections");
    let bearer = api.get(&collections).bearer(&session.access).send().await;
    assert_eq!(bearer.status, StatusCode::OK, "{bearer:?}");
    assert_eq!(
        only_line(&server, &collections).field("account"),
        Some(owner.as_str())
    );

    let keys = "/xotero/me/keys";
    let listed = api.get(keys).bearer(&session.access).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    assert_eq!(
        only_line(&server, keys).field("account"),
        Some(owner.as_str())
    );

    let searches = library.path("/searches");
    let anonymous = api.get(&searches).send().await;
    assert_eq!(anonymous.status, StatusCode::FORBIDDEN, "{anonymous:?}");
    assert_eq!(only_line(&server, &searches).field("account"), Some("none"));

    let tags = library.path("/tags");
    let refused = api
        .get(&tags)
        .key(&ApiToken::new("not-a-known-key"))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{refused:?}");
    assert_eq!(only_line(&server, &tags).field("account"), Some("none"));

    let log = server.log();
    assert!(!log.contains(session.access.as_str()), "{log}");
}

#[tokio::test]
async fn an_abandoned_request_still_names_its_account() {
    let key = ApiToken::new(KEY);
    let server = server(config(&key)).await;
    let api = server.api();
    let settings = Library::User(OWNER).path("/settings");

    let holder = Holder::begin(&server, "lock table setting in access exclusive mode");
    let abandoned = api
        .get(&settings)
        .key(&key)
        .timeout(Duration::from_millis(500));
    let abandoned = tokio::spawn(async move { abandoned.try_send().await });
    blocked_by(&server, holder.pid, &[]).await;
    assert!(abandoned
        .await
        .expect("abandoned request ends")
        .is_err_and(|error| error.is_timeout()));
    let deadline = Instant::now() + Duration::from_secs(5);
    let lines = loop {
        let lines = request_lines(&server, &settings);
        if !lines.is_empty() || Instant::now() > deadline {
            break lines;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    holder.rollback();
    let [line] = &lines[..] else {
        panic!("{settings}:\n{}", server.log());
    };
    assert_eq!(line.message, "request canceled");
    assert_eq!(line.field("account"), Some(OWNER.to_string().as_str()));
}
