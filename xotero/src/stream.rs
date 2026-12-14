use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sqlx::postgres::PgListener;
use sqlx::PgPool;
use tokio::sync::{broadcast, watch, OwnedSemaphorePermit, Semaphore};
use tokio::time::{sleep, timeout, Instant};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::app::AppState;
use crate::domain::{AccessToken, LibraryId, SessionId, UserId, WebSessionProof};
use crate::handlers::web_session::session_proof;
use crate::http::headers::singleton;
use crate::http::middleware::personal_library_access;
use crate::store;

pub(crate) const PATH: &str = "/xotero/web/stream";
const CHANNEL: &str = "xotero_personal_item_version";
const NOTICE_CAPACITY: usize = 64;
const DB_TIMEOUT: Duration = Duration::from_secs(3);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_secs(20);
const PONG_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
struct Version(i64);

impl Version {
    fn new(value: i64) -> Option<Self> {
        (1..=9_007_199_254_740_991)
            .contains(&value)
            .then_some(Self(value))
    }
}

#[derive(Clone, Copy)]
struct Notice {
    user_id: UserId,
    version: Version,
}

impl Notice {
    fn parse(payload: &str) -> Option<Self> {
        let (user_id, version) = serde_json::from_str::<(i64, i64)>(payload).ok()?;
        Some(Self {
            user_id: UserId::new(user_id)?,
            version: Version::new(version)?,
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum ClientMessage {
    CreateSubscriptions { subscriptions: Subscriptions },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Subscriptions {
    Cookie([(); 0]),
    Key([KeySubscription; 1]),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeySubscription {
    api_key: String,
}

#[derive(Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
enum Event {
    Connected {
        retry: u32,
    },
    SubscriptionsCreated {
        subscriptions: [TopicSubscription; 1],
        errors: [(); 0],
    },
    TopicUpdated {
        topic: String,
        version: Version,
    },
}

#[derive(Serialize)]
struct TopicSubscription {
    topics: [String; 1],
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct PersonalLibrary {
    user_id: UserId,
    library_id: LibraryId,
}

impl PersonalLibrary {
    fn topic(self) -> String {
        format!("/users/{}", self.user_id.get())
    }
}

#[derive(Clone)]
enum Credential {
    Cookie(Arc<WebSessionProof>),
    Login(SessionId),
}

#[derive(Clone)]
struct Session {
    credential: Credential,
    library: PersonalLibrary,
}

impl Session {
    async fn check(&self, stream: &Stream, pool: &PgPool) -> Result<(), StatusCode> {
        if stream.authorize(pool, &self.credential).await? == self.library {
            Ok(())
        } else {
            Err(StatusCode::FORBIDDEN)
        }
    }
}

fn access_close(status: StatusCode) -> (u16, &'static str) {
    match status {
        StatusCode::SERVICE_UNAVAILABLE => (close_code::AGAIN, "session check unavailable"),
        StatusCode::BAD_REQUEST => (4400, "invalid subscription"),
        _ => (4403, "session access denied"),
    }
}

struct Subscription {
    notices: broadcast::Receiver<Notice>,
    listener: watch::Receiver<bool>,
    sent: Option<Version>,
}

enum Update {
    Committed(Version),
    Snapshot,
}

pub(crate) struct Stream {
    notices: broadcast::Sender<Notice>,
    listener: watch::Sender<bool>,
    sockets: Arc<Semaphore>,
    handshakes: Arc<Semaphore>,
    database_checks: Semaphore,
    cancel: CancellationToken,
    tasks: TaskTracker,
}

impl Stream {
    pub(crate) fn new() -> Self {
        Self {
            notices: broadcast::channel(NOTICE_CAPACITY).0,
            listener: watch::channel(false).0,
            sockets: Arc::new(Semaphore::new(128)),
            handshakes: Arc::new(Semaphore::new(16)),
            database_checks: Semaphore::new(4),
            cancel: CancellationToken::new(),
            tasks: TaskTracker::new(),
        }
    }

    pub(crate) fn start(self: &Arc<Self>, database: String) {
        let stream = self.clone();
        self.tasks.spawn(async move {
            tokio::select! {
                () = stream.cancel.cancelled() => {}
                () = stream.listen(&database) => {}
            }
        });
    }

    pub(crate) async fn shutdown(&self) {
        self.cancel.cancel();
        self.tasks.close();
        if timeout(Duration::from_secs(6), self.tasks.wait())
            .await
            .is_err()
        {
            tracing::warn!("stream tasks exceeded shutdown deadline");
        }
    }

    async fn listen(&self, database: &str) {
        loop {
            match timeout(DB_TIMEOUT, listen_for_items(database)).await {
                Ok(Ok(mut listener)) => {
                    self.listener.send_replace(true);
                    tracing::info!("personal item stream listening");
                    while let Ok(Some(notice)) = listener.try_recv().await {
                        if let Some(notice) = Notice::parse(notice.payload()) {
                            let _ = self.notices.send(notice);
                        }
                    }
                    self.listener.send_replace(false);
                    tracing::warn!("personal item stream lost its listener");
                }
                Ok(Err(_)) | Err(_) => tracing::warn!("personal item stream could not listen"),
            }
            sleep(Duration::from_secs(1)).await;
        }
    }

    async fn checked<T>(
        &self,
        check: impl Future<Output = Result<T, StatusCode>>,
    ) -> Result<T, StatusCode> {
        timeout(DB_TIMEOUT, async {
            let _permit = self
                .database_checks
                .acquire()
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            check.await
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    }

    async fn authorize(
        &self,
        pool: &PgPool,
        credential: &Credential,
    ) -> Result<PersonalLibrary, StatusCode> {
        self.checked(authorize(pool, credential)).await
    }

    async fn admit(
        &self,
        pool: &PgPool,
        cookie: Option<&Session>,
        request: Subscriptions,
    ) -> Result<Session, StatusCode> {
        match (cookie, request) {
            (Some(session), Subscriptions::Cookie([])) => {
                session.check(self, pool).await?;
                Ok(session.clone())
            }
            (None, Subscriptions::Key([key])) => {
                let token = AccessToken::parse(&key.api_key).ok_or(StatusCode::UNAUTHORIZED)?;
                self.checked(log_in(pool, token)).await
            }
            _ => Err(StatusCode::BAD_REQUEST),
        }
    }

    async fn version(
        &self,
        pool: &PgPool,
        session: &Session,
        update: Update,
    ) -> Result<Option<Version>, StatusCode> {
        self.checked(async {
            if authorize(pool, &session.credential).await? != session.library {
                return Err(StatusCode::FORBIDDEN);
            }

            match update {
                Update::Committed(version) => Ok(Some(version)),
                Update::Snapshot => {
                    let version = store::current_version(pool, session.library.library_id)
                        .await
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    Ok(Version::new(version))
                }
            }
        })
        .await
    }
}

async fn listen_for_items(database: &str) -> sqlx::Result<PgListener> {
    let mut listener = PgListener::connect(database).await?;
    listener.eager_reconnect(false);
    listener.listen(CHANNEL).await?;
    Ok(listener)
}

async fn authorize(pool: &PgPool, credential: &Credential) -> Result<PersonalLibrary, StatusCode> {
    match credential {
        Credential::Cookie(proof) => {
            let (context, _) = store::authenticate_web_read(pool, proof.clone())
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                .ok_or(StatusCode::UNAUTHORIZED)?;
            let access = personal_library_access(&context).ok_or(StatusCode::FORBIDDEN)?;
            Ok(PersonalLibrary {
                user_id: context.principal.user_id,
                library_id: access.library_id,
            })
        }
        Credential::Login(session) => {
            let principal = store::session_principal(pool, *session)
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                .ok_or(StatusCode::UNAUTHORIZED)?;
            Ok(PersonalLibrary {
                user_id: principal.user_id,
                library_id: principal.library_id,
            })
        }
    }
}

async fn log_in(pool: &PgPool, token: AccessToken) -> Result<Session, StatusCode> {
    let (session, principal) = store::authenticate_access_token(pool, &token)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(Session {
        credential: Credential::Login(session),
        library: PersonalLibrary {
            user_id: principal.user_id,
            library_id: principal.library_id,
        },
    })
}

pub(crate) async fn upgrade(
    State(state): State<AppState>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    let stream = state.stream.ok_or(StatusCode::NOT_FOUND)?;
    let task = stream.tasks.token();
    if stream.cancel.is_cancelled() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let cookie = session_proof(&headers, &state.config.web_origin, false);
    let origin = singleton(&headers, header::ORIGIN.as_str());
    let web_origin = state.config.web_origin.as_str();
    let admitted = match &cookie {
        Ok(_) => origin == Some(web_origin),
        Err(_) => origin.is_some_and(|origin| {
            origin == web_origin || state.config.ui_origins.iter().any(|ui| ui == origin)
        }),
    };
    if !admitted {
        return Err(StatusCode::FORBIDDEN);
    }
    if query.is_some_and(|query| !query.is_empty()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let proof = cookie.ok();
    let permits = if proof.is_some() {
        &stream.sockets
    } else {
        &stream.handshakes
    };
    let permit = permits
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let cookie = match proof {
        Some(proof) => {
            let credential = Credential::Cookie(Arc::new(proof));
            Some(Session {
                library: stream.authorize(&state.pool, &credential).await?,
                credential,
            })
        }
        None => None,
    };
    Ok(upgrade
        .max_frame_size(4096)
        .max_message_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(8192)
        .on_upgrade(move |mut socket| async move {
            let _task = task;
            let mut permit = permit;
            let end = tokio::select! {
                () = stream.cancel.cancelled() => Some((close_code::AWAY, "server stopping")),
                end = serve(&mut socket, &stream, &state.pool, cookie, &mut permit) => end,
            };
            if let Some((code, reason)) = end {
                let _ = send(
                    &mut socket,
                    Message::Close(Some(CloseFrame {
                        code,
                        reason: reason.into(),
                    })),
                )
                .await;
            }
        })
        .into_response())
}

async fn send(socket: &mut WebSocket, message: Message) -> Option<()> {
    timeout(WRITE_TIMEOUT, socket.send(message))
        .await
        .ok()?
        .ok()
}

async fn event(socket: &mut WebSocket, event: Event) -> Option<()> {
    send(
        socket,
        Message::Text(serde_json::to_string(&event).ok()?.into()),
    )
    .await
}

fn acknowledge(library: PersonalLibrary) -> Event {
    Event::SubscriptionsCreated {
        subscriptions: [TopicSubscription {
            topics: [library.topic()],
        }],
        errors: [],
    }
}

async fn serve(
    socket: &mut WebSocket,
    stream: &Stream,
    pool: &PgPool,
    cookie: Option<Session>,
    permit: &mut OwnedSemaphorePermit,
) -> Option<(u16, &'static str)> {
    event(socket, Event::Connected { retry: 10_000 }).await?;
    let subscribed = timeout(SUBSCRIBE_TIMEOUT, async {
        loop {
            match socket.recv().await? {
                Ok(Message::Text(text)) => return Some(parse_subscription(&text)),
                Ok(Message::Ping(_) | Message::Pong(_)) => {}
                _ => return None,
            }
        }
    })
    .await;
    let request = match subscribed {
        Ok(Some(Some(request))) => request,
        Ok(Some(None)) => return Some((4400, "invalid subscription")),
        Ok(None) => return None,
        Err(_) => return Some((4400, "subscription timed out")),
    };
    let mut session = match stream.admit(pool, cookie.as_ref(), request).await {
        Ok(session) => session,
        Err(status) => return Some(access_close(status)),
    };
    if cookie.is_none() {
        let Ok(socket_permit) = stream.sockets.clone().try_acquire_owned() else {
            return Some((close_code::AGAIN, "stream busy"));
        };
        *permit = socket_permit;
    }
    let mut sub = Subscription {
        notices: stream.notices.subscribe(),
        listener: stream.listener.subscribe(),
        sent: None,
    };
    event(socket, acknowledge(session.library)).await?;
    if *sub.listener.borrow_and_update() {
        sub.deliver(socket, stream, pool, &session, Update::Snapshot)
            .await?;
    }
    let heartbeat = sleep(PING_INTERVAL);
    tokio::pin!(heartbeat);
    let mut awaiting_pong = false;
    loop {
        tokio::select! {
            () = &mut heartbeat => {
                if awaiting_pong {
                    return Some((close_code::AWAY, "heartbeat timed out"));
                }
                send(socket, Message::Ping(b"xotero".as_slice().into())).await?;
                awaiting_pong = true;
                heartbeat.as_mut().reset(Instant::now() + PONG_TIMEOUT);
            }
            message = socket.recv() => match message? {
                Ok(Message::Text(text)) => {
                    let Some(request) = parse_subscription(&text) else {
                        return Some((4400, "invalid subscription"));
                    };
                    match stream.admit(pool, cookie.as_ref(), request).await {
                        Ok(again) if again.library == session.library => session = again,
                        Ok(_) => return Some((4400, "invalid subscription")),
                        Err(status) => return Some(access_close(status)),
                    }
                    event(socket, acknowledge(session.library)).await?;
                }
                Ok(Message::Ping(_)) => {}
                Ok(Message::Pong(bytes)) if awaiting_pong && bytes.as_ref() == b"xotero" => {
                    awaiting_pong = false;
                    heartbeat.as_mut().reset(Instant::now() + PING_INTERVAL);
                }
                Ok(Message::Pong(_)) => {}
                Ok(Message::Close(_)) | Err(_) => return None,
                _ => return Some((4400, "invalid subscription")),
            },
            changed = sub.listener.changed() => {
                changed.ok()?;
                if *sub.listener.borrow_and_update() {
                    sub.deliver(socket, stream, pool, &session, Update::Snapshot).await?;
                }
            }
            notice = sub.notices.recv() => {
                if !*sub.listener.borrow() {
                    continue;
                }
                if let Some(update) = sub.pending_update(session.library.user_id, notice) {
                    sub.deliver(socket, stream, pool, &session, update).await?;
                }
            }
        }
    }
}

impl Subscription {
    fn pending_update(
        &mut self,
        user_id: UserId,
        first: Result<Notice, broadcast::error::RecvError>,
    ) -> Option<Update> {
        let mut version = match first {
            Ok(notice) if notice.user_id == user_id => Some(notice.version),
            Ok(_) => None,
            Err(broadcast::error::RecvError::Lagged(_)) => return Some(Update::Snapshot),
            Err(broadcast::error::RecvError::Closed) => return None,
        };
        for _ in 0..NOTICE_CAPACITY {
            match self.notices.try_recv() {
                Ok(notice) if notice.user_id == user_id => {
                    version = version.max(Some(notice.version))
                }
                Ok(_) => {}
                Err(broadcast::error::TryRecvError::Lagged(_)) => return Some(Update::Snapshot),
                Err(_) => break,
            }
        }
        version.map(Update::Committed)
    }

    async fn deliver(
        &mut self,
        socket: &mut WebSocket,
        stream: &Stream,
        pool: &PgPool,
        session: &Session,
        update: Update,
    ) -> Option<()> {
        if matches!(update, Update::Committed(version) if self.sent >= Some(version)) {
            return Some(());
        }
        match stream.version(pool, session, update).await {
            Ok(Some(version)) if self.sent < Some(version) => {
                event(
                    socket,
                    Event::TopicUpdated {
                        topic: session.library.topic(),
                        version,
                    },
                )
                .await?;
                self.sent = Some(version);
            }
            Ok(_) => {}
            Err(status) => {
                let (code, reason) = access_close(status);
                let _ = send(
                    socket,
                    Message::Close(Some(CloseFrame {
                        code,
                        reason: reason.into(),
                    })),
                )
                .await;
                return None;
            }
        }
        Some(())
    }
}

fn parse_subscription(text: &str) -> Option<Subscriptions> {
    let ClientMessage::CreateSubscriptions { subscriptions } = serde_json::from_str(text).ok()?;
    Some(subscriptions)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn personal_subscription_uses_the_web_library_exchange() {
        assert!(matches!(
            parse_subscription(r#"{"action":"createSubscriptions","subscriptions":[]}"#),
            Some(Subscriptions::Cookie([]))
        ));
        assert!(matches!(
            parse_subscription(
                r#"{"action":"createSubscriptions","subscriptions":[{"apiKey":"xoa1"}]}"#
            ),
            Some(Subscriptions::Key([KeySubscription { api_key }])) if api_key == "xoa1"
        ));
        for invalid in [
            r#"{"action":"createSubscriptions"}"#,
            r#"{"action":"createSubscriptions","subscriptions":null}"#,
            r#"{"action":"createSubscriptions","subscriptions":[null]}"#,
            r#"{"action":"deleteSubscriptions","subscriptions":[]}"#,
            r#"{"action":"createSubscriptions","subscriptions":[{"apiKey":7}]}"#,
            r#"{"action":"createSubscriptions","subscriptions":[{"apiKey":"a"},{"apiKey":"b"}]}"#,
            r#"{"action":"createSubscriptions","subscriptions":[{"apiKey":"a","topics":[]}]}"#,
        ] {
            assert!(parse_subscription(invalid).is_none(), "{invalid}");
        }
        let library = PersonalLibrary {
            user_id: UserId::new(101).unwrap(),
            library_id: LibraryId::new(7).unwrap(),
        };
        assert_eq!(
            serde_json::to_value(Event::Connected { retry: 10_000 }).unwrap(),
            json!({"event": "connected", "retry": 10000})
        );
        assert_eq!(
            serde_json::to_value(acknowledge(library)).unwrap(),
            json!({"event": "subscriptionsCreated", "subscriptions": [{"topics": ["/users/101"]}], "errors": []})
        );
        assert_eq!(
            serde_json::to_value(Event::TopicUpdated {
                topic: library.topic(),
                version: Version::new(12).unwrap(),
            })
            .unwrap(),
            json!({"event": "topicUpdated", "topic": "/users/101", "version": 12})
        );
    }

    #[test]
    fn database_notices_require_a_user_and_an_exact_positive_wire_version() {
        let notice = Notice::parse("[101,9007199254740991]").unwrap();
        assert_eq!(notice.user_id.get(), 101);
        assert_eq!(notice.version.0, 9_007_199_254_740_991);
        for invalid in [
            "[0,1]",
            "[101,0]",
            "[101,-1]",
            "[101,9007199254740992]",
            "[101,1,2]",
            "[true,2]",
        ] {
            assert!(Notice::parse(invalid).is_none(), "{invalid}");
        }
    }
}
