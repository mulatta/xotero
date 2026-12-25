use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    body::HttpBody,
    extract::{MatchedPath, Request},
    http::{Method, StatusCode},
    middleware::Next,
    response::Response,
};
use tracing::{field::display, Instrument};

use crate::domain::UserId;

tokio::task_local! {
    static POOL_WAIT: Arc<AtomicU64>;
    static ACCOUNT: Arc<OnceLock<UserId>>;
}

pub(crate) fn authenticated(user: UserId) {
    let _ = ACCOUNT.try_with(|account| account.set(user));
}

pub(crate) fn waited_for_connection(waited: Duration) {
    let micros = u64::try_from(waited.as_micros()).unwrap_or(u64::MAX);
    let _ = POOL_WAIT.try_with(|wait| wait.fetch_add(micros, Ordering::Relaxed));
}

struct RequestLine {
    method: Method,
    path: String,
    route: Option<MatchedPath>,
    started: Instant,
    pool_wait: Arc<AtomicU64>,
    account: Arc<OnceLock<UserId>>,
    answered: Option<(StatusCode, Option<u64>)>,
}

fn milliseconds(duration: Duration) -> f64 {
    (duration.as_secs_f64() * 10_000.0).round() / 10.0
}

impl Drop for RequestLine {
    fn drop(&mut self) {
        let method = &self.method;
        let path = &self.path;
        let route = self.route.as_ref().map(|route| display(route.as_str()));
        let duration_ms = milliseconds(self.started.elapsed());
        let pool_wait_ms = milliseconds(Duration::from_micros(
            self.pool_wait.load(Ordering::Relaxed),
        ));
        let account = self
            .account
            .get()
            .map_or_else(|| "none".to_owned(), |user| user.to_string());
        match &self.answered {
            Some((status, bytes)) => {
                macro_rules! answered {
                    ($level:expr) => {
                        tracing::event!(
                            $level,
                            %method,
                            %path,
                            route,
                            status = status.as_u16(),
                            duration_ms,
                            bytes,
                            pool_wait_ms,
                            %account,
                            "request"
                        )
                    };
                }
                if status.is_server_error() {
                    answered!(tracing::Level::WARN)
                } else {
                    answered!(tracing::Level::INFO)
                }
            }
            None => tracing::info!(
                %method,
                %path,
                route,
                duration_ms,
                pool_wait_ms,
                %account,
                "request canceled"
            ),
        }
    }
}

/// Query strings, form values, credentials and content never enter logs because
/// they can hold capability tokens and private library data.
pub(crate) async fn request_log(request: Request, next: Next) -> Response {
    let pool_wait = Arc::new(AtomicU64::new(0));
    let account = Arc::new(OnceLock::new());
    let mut line = RequestLine {
        method: request.method().clone(),
        path: request.uri().path().to_owned(),
        route: request.extensions().get::<MatchedPath>().cloned(),
        started: Instant::now(),
        pool_wait: Arc::clone(&pool_wait),
        account: Arc::clone(&account),
        answered: None,
    };
    let route = line.route.as_ref().map(|route| display(route.as_str()));
    let span = tracing::error_span!("request", method = %line.method, route);
    let handled = next.run(request).instrument(span);
    let response = POOL_WAIT
        .scope(pool_wait, ACCOUNT.scope(account, handled))
        .await;
    line.answered = Some((response.status(), response.body().size_hint().exact()));
    response
}
