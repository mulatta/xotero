use std::sync::Arc;
use std::time::Duration;

use crate::store::Holder;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderName, Method, StatusCode},
    middleware,
    response::IntoResponse,
    routing::{on, MethodFilter, MethodRouter},
    Router,
};
use tower_http::cors::{Any, CorsLayer};

use crate::config::Config;
use crate::handlers::{account, admin, auth, files, groups, keys, libraries, pages, sync};
use crate::http::log::request_log;
use crate::http::middleware::{copy_order, gate, not_found};
use crate::http::routes::{self, Caller, Id, Origins, Route, ROUTES};
use crate::s3;

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) config: Arc<Config>,
    pub(crate) store: crate::store::Store,
    pub(crate) admission: Arc<crate::http::admission::Admission>,
    pub(crate) storage: Arc<s3::Storage>,
    pub(crate) request_bodies: Arc<tokio::sync::Semaphore>,
    pub(crate) write_work: crate::turns::Turns<(), crate::domain::UserId>,
    pub(crate) translation: Arc<crate::translation::client::Translation>,
}

const DATA_API_HEADERS: [&str; 4] = [
    "authorization",
    "content-type",
    "if-match",
    routes::CLIENT_HEADER,
];

fn data_api_cors(methods: Vec<Method>) -> CorsLayer {
    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(methods)
        .allow_headers(DATA_API_HEADERS.map(HeaderName::from_static))
        .expose_headers(
            [
                "date",
                "etag",
                "retry-after",
                "total-results",
                "www-authenticate",
            ]
            .map(HeaderName::from_static),
        )
        .max_age(Duration::from_secs(86400))
}

async fn liveness() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        StatusCode::NO_CONTENT,
    )
}

async fn readiness(State(state): State<AppState>) -> impl IntoResponse {
    let ready = tokio::time::timeout(Duration::from_secs(2), async {
        let (database, storage) = tokio::join!(
            state
                .store
                .on(Holder::Health)
                .run(async |conn| { sqlx::query("SELECT 1").execute(conn).await }),
            state.storage.bucket_accessible(),
        );
        database.is_ok() && storage
    })
    .await
    .unwrap_or(false);
    let status = if ready {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    ([(header::CACHE_CONTROL, "no-store")], status)
}

fn method(method: routes::Method) -> (MethodFilter, Method) {
    match method {
        routes::Method::Get => (MethodFilter::GET, Method::GET),
        routes::Method::Post => (MethodFilter::POST, Method::POST),
        routes::Method::Put => (MethodFilter::PUT, Method::PUT),
        routes::Method::Patch => (MethodFilter::PATCH, Method::PATCH),
        routes::Method::Delete => (MethodFilter::DELETE, Method::DELETE),
    }
}

fn endpoint(route: &Route) -> MethodRouter<AppState> {
    let (method, _) = method(route.method);
    match route.id {
        Id::Live => on(method, liveness),
        Id::Ready => on(method, readiness),
        Id::Login => on(method, auth::login),
        Id::Refresh => on(method, auth::refresh),
        Id::Logout => on(method, auth::logout),
        Id::Token => on(method, auth::token),
        Id::AcceptPage => on(method, pages::accept),
        Id::Accept => on(method, auth::accept),
        Id::AuthorizePage => on(method, pages::authorize),
        Id::Authorize => on(method, pages::login),
        Id::Style => on(method, pages::style),
        Id::AcceptScript => on(method, pages::accept_script),
        Id::AccountScript => on(method, pages::account_script),
        Id::AccountPage => on(method, pages::account),
        Id::Libraries => on(method, libraries::list),
        Id::Commands => on(method, sync::commands),
        Id::Changes => on(method, sync::changes),
        Id::NoteText => on(method, sync::note_text),
        Id::AskUpload => on(method, files::ask_upload),
        Id::FinishUpload => on(method, files::finish_upload),
        Id::Download => on(method, files::download),
        Id::FileText => on(method, files::put_text),
        Id::Search => on(method, files::search),
        Id::Export => on(method, crate::handlers::translation::export),
        Id::Lookup => on(method, crate::handlers::translation::lookup),
        Id::Convert => on(method, crate::handlers::translation::convert),
        Id::Sessions => on(method, account::sessions),
        Id::EndSession => on(method, account::revoke),
        Id::WithdrawCopyOrder => on(method, account::withdraw_copy_order),
        Id::Password => on(method, account::change_password),
        Id::Keys
        | Id::CreateKey
        | Id::RevokeOwnKey
        | Id::RevokeKey
        | Id::AdminKeys
        | Id::AdminRevokeKey => on(method, keys::manage),
        Id::Groups
        | Id::CreateGroup
        | Id::Group
        | Id::ChangeGroup
        | Id::DeleteGroup
        | Id::SetMember
        | Id::RemoveMember
        | Id::HandOver
        | Id::AdminGroups
        | Id::AdminCreateGroup
        | Id::AdminGroup
        | Id::AdminChangeGroup
        | Id::AdminDeleteGroup
        | Id::AdminSetMember
        | Id::AdminRemoveMember
        | Id::AdminHandOver => on(method, groups::manage),
        Id::AdminUsers
        | Id::AdminChangeUser
        | Id::AdminSetAdministrator
        | Id::AdminLinkIdentity
        | Id::AdminUnlinkIdentity => on(method, admin::users),
    }
}

fn gated(state: &AppState, route: &'static Route) -> MethodRouter<AppState> {
    let endpoint =
        endpoint(route).route_layer(middleware::from_fn_with_state((state.clone(), route), gate));
    if route.caller == Caller::Open {
        endpoint.route_layer(middleware::map_response(auth::no_store))
    } else {
        endpoint
    }
}

pub(crate) fn router(state: AppState) -> Router {
    let mut app = Router::new();
    let mut seen: Vec<&str> = Vec::new();
    for first in ROUTES {
        if seen.contains(&first.path) {
            continue;
        }
        seen.push(first.path);
        let rows = || ROUTES.iter().filter(|route| route.path == first.path);
        let endpoints = rows().fold(MethodRouter::new(), |endpoints, route| {
            endpoints.merge(gated(&state, route))
        });
        let endpoints = match first.origins {
            Origins::Any => endpoints.layer(data_api_cors(
                rows().map(|route| method(route.method).1).collect(),
            )),
            Origins::Own => endpoints,
        };
        app = app.route(first.path, endpoints);
    }
    let largest = ROUTES.iter().map(|route| route.body).max().unwrap_or(0);
    app.fallback(not_found)
        .layer(DefaultBodyLimit::max(largest))
        .layer(middleware::from_fn_with_state(state.clone(), copy_order))
        .layer(middleware::from_fn(request_log))
        .with_state(state)
}

#[cfg(test)]
mod body_tests {
    use super::*;
    use axum::body::Bytes;
    use std::convert::Infallible;
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::Poll;
    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::response::Response;
    use futures_util::stream;
    use tower::ServiceExt;

    fn test_router() -> Router {
        router(test_state("https://library.example.test"))
    }

    fn test_state(api_origin: &str) -> AppState {
        let storage_config = s3::Config {
            endpoint: "http://127.0.0.1:9000".into(),
            region: "us-east-1".into(),
            bucket: "test".into(),
            access_key: "test".into(),
            secret_key: "test".into(),
            path_style: true,
        };
        let config = Config {
            api_origin: api_origin.into(),
            ui_origins: Vec::new(),
            bind: "127.0.0.1:8189".into(),
            database_url: "postgres://localhost/test".into(),
            database_pool: Default::default(),
            s3: storage_config.clone(),
            upload_timeout: Duration::from_secs(300),
            request_body_budget: 1024 * 1024 * 1024,
            send_stall_timeout: Duration::from_secs(300),
            translation: crate::config::Translation {
                lookup_socket: None,
                files_socket: None,
                timeout: Duration::from_secs(30),
            },
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/test")
            .unwrap();
        AppState {
            config: Arc::new(config),
            admission: Arc::new(crate::http::admission::Admission::new(
                pool.options().get_acquire_timeout(),
            )),
            store: crate::store::Store::new(pool),
            storage: Arc::new(s3::Storage::new(&storage_config).unwrap()),
            request_bodies: Arc::new(tokio::sync::Semaphore::new(1024 * 1024 * 1024)),
            write_work: crate::turns::Turns::new(crate::http::middleware::WRITE_WORK_BUDGET),
            translation: Arc::new(crate::translation::client::Translation::new(
                None,
                None,
                Duration::from_secs(30),
            )),
        }
    }

    #[test]
    fn a_row_names_a_library_exactly_when_it_needs_a_right_in_one() {
        for route in ROUTES {
            assert_eq!(
                route.path.starts_with("/v1/libraries/{library}/"),
                route.needs.in_library(),
                "{route:?}"
            );
            assert_eq!(
                route.caller == Caller::Open,
                route.unsigned == 0,
                "{route:?}"
            );
        }
    }

    #[test]
    fn the_rows_of_one_path_answer_the_same_origins() {
        for route in ROUTES {
            for other in ROUTES.iter().filter(|other| other.path == route.path) {
                assert_eq!(route.origins, other.origins, "{}", route.path);
            }
        }
    }

    #[tokio::test]
    async fn a_client_that_is_too_old_is_answered_before_its_body_is_polled() {
        let polls = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&polls);
        let body = Body::from_stream(stream::poll_fn(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            Poll::<Option<Result<Bytes, Infallible>>>::Pending
        }));
        let request = Request::post("/v1/auth/login").body(body).unwrap();

        let response = tokio::time::timeout(Duration::from_secs(2), test_router().oneshot(request))
            .await
            .expect("the answer waited for the body")
            .unwrap();

        assert_eq!(response.status(), StatusCode::UPGRADE_REQUIRED);
        assert_eq!(polls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn missing_key_returns_forbidden_without_polling_incomplete_body() {
        let polls = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&polls);
        let body = Body::from_stream(stream::poll_fn(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            Poll::<Option<Result<Bytes, Infallible>>>::Pending
        }));
        let request = Request::get("/v1/libraries")
            .header(routes::CLIENT_HEADER, "1")
            .body(body)
            .unwrap();

        let response = tokio::time::timeout(Duration::from_secs(2), test_router().oneshot(request))
            .await
            .expect("authorization waited for incomplete body")
            .unwrap();

        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(polls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn public_prefix_lookalikes_are_rejected_before_body_poll() {
        for path in ["/uploadsuffix/token", "/uploads/token/extra"] {
            let polls = Arc::new(AtomicUsize::new(0));
            let observed = Arc::clone(&polls);
            let body = Body::from_stream(stream::poll_fn(move |_| {
                observed.fetch_add(1, Ordering::SeqCst);
                Poll::<Option<Result<Bytes, Infallible>>>::Pending
            }));
            let response = tokio::time::timeout(
                Duration::from_secs(2),
                test_router().oneshot(Request::post(path).body(body).unwrap()),
            )
            .await
            .expect("lookalike route waited for body")
            .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert_eq!(polls.load(Ordering::SeqCst), 0, "{path}");
        }
    }

    #[tokio::test]
    async fn data_api_distinguishes_malformed_bearer_from_other_schemes() {
        for (path, authorization, expected) in [
            ("/v1/libraries", "Bearer", StatusCode::BAD_REQUEST),
            ("/v1/libraries", "Bearer\tkey", StatusCode::BAD_REQUEST),
            (
                "/v1/libraries",
                "bEaReR  key=unknown",
                StatusCode::BAD_REQUEST,
            ),
            ("/v1/libraries", "Basic fixture", StatusCode::FORBIDDEN),
        ] {
            let request = Request::get(path)
                .header(routes::CLIENT_HEADER, "1")
                .header("authorization", authorization)
                .body(Body::empty())
                .unwrap();
            let response = test_router().oneshot(request).await.unwrap();
            assert_eq!(response.status(), expected, "{path} {authorization}");
        }
    }

    fn gzip_login_request(body: impl Into<Body>) -> Request<Body> {
        Request::post(crate::handlers::pages::AUTHORIZE_PATH)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("content-encoding", "gzip")
            .body(body.into())
            .unwrap()
    }

    fn gzip_login_form(decoded_size: usize) -> Vec<u8> {
        let mut form = b"padding=".to_vec();
        form.resize(decoded_size, b'x');
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&form).unwrap();
        encoder.finish().unwrap()
    }

    async fn rejected_body(response: Response) -> bool {
        response.status() == StatusCode::BAD_REQUEST
            && axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap()
                .is_empty()
    }

    #[tokio::test]
    async fn corrupt_gzip_is_bad_request_instead_of_raw_fallback() {
        let response = test_router()
            .oneshot(gzip_login_request("not gzip"))
            .await
            .unwrap();
        assert!(rejected_body(response).await);
    }

    #[tokio::test]
    async fn public_login_gzip_accepts_decoded_limit_and_rejects_extra_byte() {
        let router = test_router();
        let response = router
            .clone()
            .oneshot(gzip_login_request(gzip_login_form(1024 * 1024)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("This login link does not work"));

        let response = router
            .oneshot(gzip_login_request(gzip_login_form(1024 * 1024 + 1)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn public_login_gzip_validates_trailer_at_decoded_limit() {
        let mut truncated = gzip_login_form(1024 * 1024);
        let mut bad_crc = truncated.clone();
        let crc = bad_crc.len() - 8;
        bad_crc[crc] ^= 1;
        truncated.truncate(truncated.len() - 4);

        let router = test_router();
        let truncated_response = router
            .clone()
            .oneshot(gzip_login_request(truncated))
            .await
            .unwrap();
        let bad_crc_response = router.oneshot(gzip_login_request(bad_crc)).await.unwrap();
        assert!(rejected_body(truncated_response).await);
        assert!(rejected_body(bad_crc_response).await);
    }

    #[tokio::test]
    async fn public_encoded_limit_accepts_boundary_and_rejects_extra_byte() {
        for (size, encoding, expected) in [
            (1024 * 1024, "identity", StatusCode::BAD_REQUEST),
            (1024 * 1024 + 1, "identity", StatusCode::PAYLOAD_TOO_LARGE),
            (1024 * 1024 + 1, "gzip", StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let request = Request::post(crate::handlers::pages::AUTHORIZE_PATH)
                .header("content-type", "application/x-www-form-urlencoded")
                .header("content-encoding", encoding)
                .body(Body::from(vec![b'x'; size]))
                .unwrap();
            let response = test_router().oneshot(request).await.unwrap();
            assert_eq!(response.status(), expected, "{encoding} {size}");
        }
    }
}
