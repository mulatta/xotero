use std::sync::Arc;
use std::time::Duration;

use crate::store::Holder;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderName, Method, StatusCode},
    middleware,
    response::IntoResponse,
    routing::{delete as route_delete, get, patch, post, put, MethodRouter},
    Router,
};
use tower_http::cors::{Any, CorsLayer};

use crate::config::Config;
use crate::handlers::account::{self, COPY_ORDER_PATH, PASSWORD_PATH, SESSIONS_PATH, SESSION_PATH};
use crate::handlers::auth::{self, ACCEPT_PATH, LOGIN_PATH, LOGOUT_PATH, REFRESH_PATH, TOKEN_PATH};
use crate::handlers::keys::manage;
use crate::handlers::pages::{
    self, ACCEPT_SCRIPT_PATH, ACCOUNT_PATH, ACCOUNT_SCRIPT_PATH, AUTHORIZE_PATH, STYLE_PATH,
};
use crate::http::log::request_log;
use crate::http::middleware::{copy_order, log_and_auth, not_found, MAX_BODY};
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

const DATA_API_HEADERS: [&str; 3] = ["authorization", "content-type", "if-match"];

fn data_api_cors() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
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

pub(crate) fn router(state: AppState) -> Router {
    let cors = |methods: &[Method]| data_api_cors().allow_methods(methods.to_vec());
    let renewal = Router::new()
        .route(REFRESH_PATH, post(auth::refresh))
        .route(LOGOUT_PATH, post(auth::logout))
        .route(TOKEN_PATH, post(auth::token))
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .layer(data_api_cors());
    let libraries = get(crate::handlers::libraries::list)
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .options(|| async { StatusCode::METHOD_NOT_ALLOWED })
        .layer(data_api_cors().allow_methods([Method::GET, Method::HEAD]));
    let records = |route: MethodRouter<AppState>, methods: &[Method]| {
        route
            .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
            .layer(cors(methods))
    };
    let sessions = Router::new()
        .route(LOGIN_PATH, post(auth::login))
        .route(ACCEPT_PATH, get(pages::accept).post(auth::accept))
        .route(AUTHORIZE_PATH, get(pages::authorize).post(pages::login))
        .route(STYLE_PATH, get(pages::style))
        .route(ACCEPT_SCRIPT_PATH, get(pages::accept_script))
        .route(ACCOUNT_PATH, get(pages::account))
        .route(ACCOUNT_SCRIPT_PATH, get(pages::account_script))
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .merge(renewal)
        .layer(middleware::map_response(auth::no_store));

    Router::new()
        .route(
            "/xotero/groups",
            get(crate::handlers::groups::manage)
                .post(crate::handlers::groups::manage)
                .layer(cors(&[Method::GET, Method::POST])),
        )
        .route(
            "/xotero/groups/{id}",
            get(crate::handlers::groups::manage)
                .patch(crate::handlers::groups::manage)
                .delete(crate::handlers::groups::manage)
                .layer(cors(&[Method::GET, Method::PATCH, Method::DELETE])),
        )
        .route(
            "/xotero/admin/groups",
            get(crate::handlers::groups::manage)
                .post(crate::handlers::groups::manage)
                .layer(cors(&[Method::GET, Method::POST])),
        )
        .route(
            "/xotero/admin/groups/{id}",
            get(crate::handlers::groups::manage)
                .patch(crate::handlers::groups::manage)
                .delete(crate::handlers::groups::manage)
                .layer(cors(&[Method::GET, Method::PATCH, Method::DELETE])),
        )
        .route(
            "/xotero/groups/{id}/members/{userId}",
            put(crate::handlers::groups::manage)
                .delete(crate::handlers::groups::manage)
                .layer(cors(&[Method::PUT, Method::DELETE])),
        )
        .route(
            "/xotero/admin/groups/{id}/members/{userId}",
            put(crate::handlers::groups::manage)
                .delete(crate::handlers::groups::manage)
                .layer(cors(&[Method::PUT, Method::DELETE])),
        )
        .route(
            "/xotero/groups/{id}/owner",
            post(crate::handlers::groups::manage).layer(cors(&[Method::POST])),
        )
        .route(
            "/xotero/admin/groups/{id}/owner",
            post(crate::handlers::groups::manage).layer(cors(&[Method::POST])),
        )
        .route(
            "/xotero/me/keys",
            get(manage)
                .post(manage)
                .layer(data_api_cors().allow_methods([Method::GET, Method::POST])),
        )
        .route(
            "/xotero/me/keys/current",
            route_delete(manage).layer(data_api_cors().allow_methods([Method::DELETE])),
        )
        .route(
            "/xotero/me/keys/{id}",
            route_delete(manage).layer(data_api_cors().allow_methods([Method::DELETE])),
        )
        .route(
            SESSIONS_PATH,
            get(account::sessions).layer(data_api_cors().allow_methods([Method::GET])),
        )
        .route(
            SESSION_PATH,
            route_delete(account::revoke).layer(data_api_cors().allow_methods([Method::DELETE])),
        )
        .route(
            COPY_ORDER_PATH,
            route_delete(account::withdraw_copy_order)
                .layer(data_api_cors().allow_methods([Method::DELETE])),
        )
        .route(
            PASSWORD_PATH,
            post(account::change_password).layer(data_api_cors().allow_methods([Method::POST])),
        )
        .route(
            "/xotero/admin/users/{id}/keys",
            get(manage).layer(cors(&[Method::GET])),
        )
        .route(
            "/xotero/admin/users/{id}/keys/{keyId}",
            route_delete(manage).layer(cors(&[Method::DELETE])),
        )
        .route(
            "/xotero/admin/users",
            get(crate::handlers::admin::users).layer(cors(&[Method::GET])),
        )
        .route(
            "/xotero/admin/users/{id}",
            patch(crate::handlers::admin::users).layer(cors(&[Method::PATCH])),
        )
        .route(
            "/xotero/admin/users/{id}/instance-admin",
            put(crate::handlers::admin::users).layer(cors(&[Method::PUT])),
        )
        .route(
            "/xotero/admin/users/{id}/identities",
            post(crate::handlers::admin::users)
                .delete(crate::handlers::admin::users)
                .layer(cors(&[Method::POST, Method::DELETE])),
        )
        // Route before authenticating: an unknown path is 404 whatever the
        // key, and only matched routes reach the auth layer.
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .route("/v1/libraries", libraries)
        .route(
            "/v1/libraries/{library}/commands",
            records(post(crate::handlers::sync::commands), &[Method::POST]),
        )
        .route(
            "/v1/libraries/{library}/changes",
            records(get(crate::handlers::sync::changes), &[Method::GET]),
        )
        .route(
            "/v1/libraries/{library}/notes/{note}/text",
            records(get(crate::handlers::sync::note_text), &[Method::GET]),
        )
        .route(
            "/v1/libraries/{library}/uploads",
            records(post(crate::handlers::files::ask_upload), &[Method::POST]),
        )
        .route(
            "/v1/libraries/{library}/uploads/{upload}/finish",
            records(post(crate::handlers::files::finish_upload), &[Method::POST]),
        )
        .route(
            "/v1/libraries/{library}/files/{attachment}",
            records(get(crate::handlers::files::download), &[Method::GET]),
        )
        .route(
            "/v1/libraries/{library}/files/{attachment}/text",
            records(put(crate::handlers::files::put_text), &[Method::PUT]),
        )
        .route(
            "/v1/libraries/{library}/search",
            records(get(crate::handlers::files::search), &[Method::GET]),
        )
        .route(
            "/v1/libraries/{library}/export",
            records(post(crate::handlers::translation::export), &[Method::POST]),
        )
        .route(
            "/v1/lookup",
            records(post(crate::handlers::translation::lookup), &[Method::POST]),
        )
        .route(
            "/v1/convert",
            records(post(crate::handlers::translation::convert), &[Method::POST]),
        )
        .merge(sessions)
        .route(
            "/health/live",
            get(|| async {
                (
                    [(header::CACHE_CONTROL, "no-store")],
                    StatusCode::NO_CONTENT,
                )
            }),
        )
        .route("/health/ready", get(readiness))
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_BODY))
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

    #[tokio::test]
    async fn missing_key_returns_forbidden_without_polling_incomplete_body() {
        let polls = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&polls);
        let body = Body::from_stream(stream::poll_fn(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            Poll::<Option<Result<Bytes, Infallible>>>::Pending
        }));
        let request = Request::get("/v1/libraries").body(body).unwrap();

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
