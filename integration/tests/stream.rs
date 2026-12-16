use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::Api;
use crate::support::fixtures::{bob, seed_listing, Listing};
use crate::support::ids::{ApiToken, Library, UserId};
use crate::support::seed::BOB;
use crate::support::server::{Keys, Server, ServerConfig, OWNER};
use crate::support::services::Services;
use crate::support::sessions::{log_in, log_out, set_password, Pair, PASSWORD};
use crate::support::websocket::{connect, Frame, WebSocket};

const DENIED: u16 = 4403;
const INVALID: u16 = 4400;
const ACCOUNT_FULL: u16 = 4429;
const ACCOUNT_SOCKETS: usize = 16;
const FORMER_HANDSHAKE_SLOTS: usize = 16;
const SUBSCRIPTION_WAIT: Duration = Duration::from_secs(5);

async fn streaming_server() -> Listing {
    let config = ServerConfig {
        streaming: true,
        ..ServerConfig::new(Keys::None)
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    Listing { server, key }
}

fn topic() -> String {
    topic_of(OWNER)
}

fn topic_of(user: UserId) -> String {
    format!("/users/{user}")
}

fn open(server: &Server<'_>) -> WebSocket {
    let mut socket = connect(&server.address(), &server.public_url())
        .unwrap_or_else(|status| panic!("upgrade answered {status}"));
    assert_eq!(
        socket.next(),
        Some(Frame::Text(json!({"event": "connected", "retry": 10000})))
    );
    socket
}

fn create_subscriptions(socket: &mut WebSocket, subscriptions: Value) {
    socket.send(&json!({"action": "createSubscriptions", "subscriptions": subscriptions}));
}

fn subscribe_with(socket: &mut WebSocket, token: &str) {
    create_subscriptions(socket, json!([{"apiKey": token}]));
}

fn acknowledged(socket: &mut WebSocket, user: UserId) {
    assert_eq!(
        socket.next(),
        Some(Frame::Text(json!({
            "event": "subscriptionsCreated",
            "subscriptions": [{"topics": [topic_of(user)]}],
            "errors": [],
        })))
    );
}

fn subscribed_as(server: &Server<'_>, token: &ApiToken, user: UserId) -> WebSocket {
    let mut socket = open(server);
    subscribe_with(&mut socket, token.as_str());
    acknowledged(&mut socket, user);
    socket
}

fn subscribed(server: &Server<'_>, token: &ApiToken) -> WebSocket {
    subscribed_as(server, token, OWNER)
}

fn updated(frame: &Frame) -> Option<i64> {
    let Frame::Text(event) = frame else {
        return None;
    };
    (event["event"] == "topicUpdated").then(|| {
        assert_eq!(event["topic"], topic().as_str(), "{event}");
        event["version"].as_i64().expect("numeric version")
    })
}

fn hears(socket: &mut WebSocket, version: i64) {
    loop {
        let frame = socket.next().expect("stream ended before the update");
        match updated(&frame) {
            Some(heard) if heard == version => return,
            Some(heard) if heard < version => {}
            _ => panic!("expected version {version}, got {frame:?}"),
        }
    }
}

fn closes(socket: &mut WebSocket, below: i64) -> u16 {
    let code = loop {
        let frame = socket.next().expect("stream ended without a close frame");
        match (&frame, updated(&frame)) {
            (Frame::Close(code), _) => break *code,
            (_, Some(version)) if version < below => {}
            _ => panic!("delivered {frame:?} after the session ended"),
        }
    };
    assert_eq!(socket.rest(), [], "frames after the close");
    code
}

async fn write(api: &Api, token: &ApiToken) -> i64 {
    let library = Library::User(OWNER);
    let listed = api
        .get(&library.path("/items?limit=1"))
        .bearer(token)
        .send()
        .await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let created = api
        .post(&library.path("/items"))
        .bearer(token)
        .header(
            "If-Unmodified-Since-Version",
            listed.single("Last-Modified-Version").expect("version"),
        )
        .json(&json!([{"itemType": "book", "title": "Streamed"}]))
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    created
        .single("Last-Modified-Version")
        .expect("written version")
        .parse()
        .expect("numeric version")
}

fn library_version(server: &Server<'_>) -> i64 {
    server
        .sql(&format!(
            "select l.version from library l \
             join personal_libraries p on p.library_id = l.id where p.user_id = {OWNER}"
        ))
        .trim()
        .parse()
        .expect("library version")
}

#[tokio::test]
async fn a_session_token_in_the_first_message_streams_its_users_writes() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let session = log_in(&api, "alice").await;

    let mut socket = subscribed(server, &session.access);
    let version = write(&api, &session.access).await;
    hears(&mut socket, version);
    let version = write(&api, &session.access).await;
    hears(&mut socket, version);
}

#[tokio::test]
async fn the_stream_refuses_tokens_that_do_not_open_a_live_session() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let expired = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set access_expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        expired.access.as_str()
    ));
    let refresh = log_in(&api, "alice").await.refresh;
    let unknown = format!("xoa{}", "0".repeat(64));

    for (what, token) in [
        ("unknown", unknown.as_str()),
        ("malformed", "xoa123"),
        ("expired", expired.access.as_str()),
        ("refresh token", refresh.as_str()),
        ("API key", listing.key.as_str()),
    ] {
        let mut socket = open(server);
        subscribe_with(&mut socket, token);
        assert_eq!(socket.next(), Some(Frame::Close(DENIED)), "{what}");
        assert_eq!(socket.rest(), [], "{what}");
    }
}

#[tokio::test]
async fn a_token_stream_takes_one_key_subscription_and_nothing_else() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let session = log_in(&api, "alice").await;
    let token = session.access.as_str();

    for (what, subscriptions) in [
        ("empty", json!([])),
        ("two keys", json!([{"apiKey": token}, {"apiKey": token}])),
        ("topics", json!([{"apiKey": token, "topics": [topic()]}])),
        ("not a string", json!([{"apiKey": 7}])),
    ] {
        let mut socket = open(server);
        create_subscriptions(&mut socket, subscriptions);
        assert_eq!(socket.next(), Some(Frame::Close(INVALID)), "{what}");
        assert_eq!(socket.rest(), [], "{what}");
    }
}

#[derive(Clone, Copy, Debug)]
enum End {
    LogOut,
    Expiry,
    DisabledUser,
}

impl End {
    async fn apply(self, server: &Server<'_>, api: &Api, session: &Pair) {
        match self {
            End::LogOut => log_out(api, session).await,
            End::Expiry => {
                server.sql(&format!(
                    "update sessions set expires_at = now() - interval '1 second' \
                     where access_hash = sha256('{}'::bytea)",
                    session.access.as_str()
                ));
            }
            End::DisabledUser => {
                server.sql(&format!(
                    "update users set disabled_at = now() where id = {OWNER}"
                ));
            }
        }
    }

    async fn change(self, server: &Server<'_>, api: &Api) -> i64 {
        match self {
            End::LogOut | End::Expiry => write(api, &log_in(api, "alice").await.access).await,
            End::DisabledUser => {
                let version = library_version(server) + 1;
                server.sql(&format!(
                    "select pg_notify('xotero_personal_item_version', \
                     json_build_array({OWNER}, {version})::text)"
                ));
                version
            }
        }
    }
}

#[tokio::test]
async fn the_stream_closes_without_delivering_once_the_session_ends() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;

    for end in [End::LogOut, End::Expiry, End::DisabledUser] {
        let session = log_in(&api, "alice").await;
        let mut socket = subscribed(server, &session.access);
        let version = write(&api, &session.access).await;
        hears(&mut socket, version);

        end.apply(server, &api, &session).await;
        let unseen = end.change(server, &api).await;
        assert_eq!(closes(&mut socket, unseen), DENIED, "{end:?}");
    }
}

#[tokio::test]
async fn the_session_outlives_its_access_token_on_an_open_socket() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let session = log_in(&api, "alice").await;

    let mut socket = subscribed(server, &session.access);
    server.sql(&format!(
        "update sessions set access_expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        session.access.as_str()
    ));
    let version = write(&api, &log_in(&api, "alice").await.access).await;
    hears(&mut socket, version);
}

#[tokio::test]
async fn one_account_holds_its_share_of_sockets_across_sessions() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    bob(server, &[]);
    set_password(server, "bob", PASSWORD).await;
    let sessions = [log_in(&api, "alice").await, log_in(&api, "alice").await];

    let mut held: Vec<WebSocket> = (0..ACCOUNT_SOCKETS)
        .map(|n| subscribed(server, &sessions[n % 2].access))
        .collect();
    for session in &sessions {
        let mut socket = open(server);
        subscribe_with(&mut socket, session.access.as_str());
        assert_eq!(socket.next(), Some(Frame::Close(ACCOUNT_FULL)));
        assert_eq!(socket.rest(), []);
    }
    let refusals: Vec<String> = server
        .log()
        .lines()
        .filter(|line| line.contains("stream pool full"))
        .map(str::to_owned)
        .collect();
    assert_eq!(refusals.len(), sessions.len(), "{}", server.log());
    for line in &refusals {
        assert!(line.contains(r#"pool="subscribed""#), "{line}");
        assert!(line.contains(" account_sockets=16"), "{line}");
        assert!(line.contains(" largest_account_sockets=16"), "{line}");
    }
    let other = log_in(&api, "bob").await;
    let _other = subscribed_as(server, &other.access, BOB);

    held.pop().expect("a held socket").close();
    held.push(subscribed(server, &sessions[0].access));
}

#[tokio::test]
async fn sockets_that_never_subscribe_leave_room_for_a_new_stream() {
    let listing = streaming_server().await;
    let server = &listing.server;
    let api = server.api();
    set_password(server, "alice", PASSWORD).await;
    let session = log_in(&api, "alice").await;

    let _idle: Vec<WebSocket> = (0..FORMER_HANDSHAKE_SLOTS).map(|_| open(server)).collect();
    let mut socket = subscribed(server, &session.access);
    let version = write(&api, &session.access).await;
    hears(&mut socket, version);
}

#[tokio::test]
async fn a_socket_that_does_not_subscribe_is_closed_after_the_wait() {
    let listing = streaming_server().await;
    let server = &listing.server;

    let mut socket = open(server);
    let opened = Instant::now();
    assert_eq!(socket.next(), Some(Frame::Close(INVALID)));
    let waited = opened.elapsed();
    assert!(
        (SUBSCRIPTION_WAIT - Duration::from_secs(1)..SUBSCRIPTION_WAIT + Duration::from_secs(1))
            .contains(&waited),
        "{waited:?}"
    );
    assert_eq!(socket.rest(), []);
}
