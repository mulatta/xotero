use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use crate::store::Holder;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, RawQuery, State},
    http::{header, HeaderMap, HeaderName, Method, StatusCode, Uri},
    middleware,
    response::IntoResponse,
    routing::{delete as route_delete, get, patch, post, put, MethodFilter, MethodRouter},
    Extension, Router,
};
use tower_http::cors::{Any, CorsLayer};

use crate::config::Config;
use crate::handlers::account::{self, PASSWORD_PATH, SESSIONS_PATH, SESSION_PATH};
use crate::handlers::auth::{self, ACCEPT_PATH, LOGIN_PATH, LOGOUT_PATH, REFRESH_PATH, TOKEN_PATH};
use crate::handlers::files::{file_get, file_patch, file_post, file_view_url};
use crate::handlers::fulltext::{
    fulltext_index, fulltext_item, fulltext_item_put, fulltext_versions, fulltext_write,
};
use crate::handlers::groups::{group_get, groups};
use crate::handlers::keys::{key_current, manage};
use crate::handlers::metadata::{
    creator_field_names, item_fields, item_type_creator_types, item_type_fields, item_types,
    new_item, schema, stamp_schema_version,
};
use crate::handlers::objects::{
    collection_children, collection_items, collection_items_top, collections_top, delete,
    item_children, items_get, items_top, items_trash, publications_items, publications_top, read,
    read_one, write, write_one,
};
use crate::handlers::pages::{
    self, ACCEPT_SCRIPT_PATH, ACCOUNT_PATH, ACCOUNT_SCRIPT_PATH, AUTHORIZE_PATH, STYLE_PATH,
};
use crate::handlers::settings::{
    deleted, setting_delete, setting_read, setting_write, settings_delete, settings_read,
    settings_write,
};
use crate::handlers::tags::{tags_delete, tags_route};
use crate::http::log::request_log;
use crate::http::middleware::{log_and_auth, not_found, not_modified, MAX_BODY};
use crate::query::{ListKind, Parent, TagScope};
use crate::s3;

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) config: Arc<Config>,
    pub(crate) store: crate::store::Store,
    pub(crate) admission: Arc<crate::http::admission::Admission>,
    pub(crate) stream: Option<Arc<crate::stream::Stream>>,
    pub(crate) storage: Arc<s3::Storage>,
    pub(crate) uploads: crate::turns::Turns<(), crate::domain::UserId>,
    pub(crate) request_bodies: Arc<tokio::sync::Semaphore>,
    pub(crate) write_work: crate::turns::Turns<(), crate::domain::UserId>,
    pub(crate) exporter: Option<Arc<crate::handlers::exports::Exporter>>,
}

fn read_routes(state: &AppState) -> Router<AppState> {
    let listing = |route: MethodRouter<AppState>| {
        route.route_layer(middleware::from_fn_with_state(state.clone(), not_modified))
    };
    let objects = |kind: &'static str| {
        listing(get(
            move |State(state): State<AppState>,
                  uri: Uri,
                  Query(p): Query<HashMap<String, String>>,
                  RawQuery(raw): RawQuery| async move {
                read(&state, kind, p, raw.as_deref(), uri.path(), Parent::Any).await
            },
        ))
    };
    let object = |kind| {
        get(
            move |State(state): State<AppState>,
                  Path((_id, key)): Path<(String, String)>,
                  method: Method,
                  RawQuery(raw): RawQuery| async move {
                read_one(&state, kind, &key, method, raw.as_deref()).await
            },
        )
    };
    let mut routes = Router::new()
        .route("/schema", get(schema))
        .route("/itemTypes", get(item_types))
        .route("/itemFields", get(item_fields))
        .route("/creatorFields", get(creator_field_names))
        .route("/itemTypeFields", get(item_type_fields))
        .route("/itemTypeCreatorTypes", get(item_type_creator_types))
        .route("/items/new", get(new_item))
        .route(
            "/users/{id}/publications/items",
            listing(get(publications_items)),
        )
        .route(
            "/users/{id}/publications/items/top",
            listing(get(publications_top)),
        )
        .route(
            "/users/{id}/publications/items/tags",
            listing(tags_route(TagScope::Publications)),
        )
        .route("/users/{id}/groups", get(groups))
        .route("/groups/{id}", get(group_get).head(group_get));
    for scope in ["users", "groups"] {
        let library = format!("/{scope}/{{id}}");
        routes = routes
            .route(&format!("{library}/settings"), listing(get(settings_read)))
            .route(&format!("{library}/settings/{{key}}"), get(setting_read))
            .route(
                &format!("{library}/collections/{{key}}"),
                object(ListKind::Collections),
            )
            .route(
                &format!("{library}/searches/{{key}}"),
                object(ListKind::Searches),
            )
            .route(&format!("{library}/items/{{key}}"), object(ListKind::Items))
            .route(
                &format!("{library}/items/{{key}}/children"),
                listing(get(item_children)),
            )
            .route(&format!("{library}/collections"), objects("collection"))
            .route(
                &format!("{library}/collections/top"),
                listing(get(collections_top)),
            )
            .route(
                &format!("{library}/collections/{{key}}/collections"),
                listing(get(collection_children)),
            )
            .route(
                &format!("{library}/collections/{{key}}/items"),
                listing(get(collection_items)),
            )
            .route(
                &format!("{library}/collections/{{key}}/items/top"),
                listing(get(collection_items_top)),
            )
            .route(&format!("{library}/searches"), objects("search"))
            .route(&format!("{library}/items"), listing(get(items_get)))
            .route(&format!("{library}/items/top"), listing(get(items_top)))
            .route(&format!("{library}/items/trash"), listing(get(items_trash)))
            .route(
                &format!("{library}/items/tags"),
                listing(tags_route(TagScope::Items)),
            )
            .route(
                &format!("{library}/items/top/tags"),
                listing(tags_route(TagScope::Top)),
            )
            .route(
                &format!("{library}/items/trash/tags"),
                listing(tags_route(TagScope::Trash)),
            )
            .route(
                &format!("{library}/collections/{{key}}/items/tags"),
                listing(tags_route(TagScope::Collection)),
            )
            .route(
                &format!("{library}/collections/{{key}}/items/top/tags"),
                listing(tags_route(TagScope::CollectionTop)),
            )
            .route(
                &format!("{library}/tags"),
                listing(tags_route(TagScope::Library)),
            )
            .route(&format!("{library}/fulltext"), get(fulltext_versions))
            .route(&format!("{library}/fulltext/index"), get(fulltext_index))
            .route(
                &format!("{library}/items/{{key}}/fulltext"),
                get(fulltext_item),
            )
            .route(&format!("{library}/items/{{key}}/file"), get(file_get))
            .route(
                &format!("{library}/items/{{key}}/file/view/url"),
                get(file_view_url),
            )
            .route(&format!("{library}/deleted"), get(deleted));
    }
    routes
}

fn batch_write(kind: &'static str, methods: MethodFilter) -> MethodRouter<AppState> {
    axum::routing::on(
        methods,
        move |State(state): State<AppState>,
              Extension(context): Extension<crate::domain::RequestContext>,
              headers: HeaderMap,
              body: Bytes| async move { write(&state, &context, kind, headers, body).await },
    )
}

fn single_write(kind: ListKind, methods: MethodFilter) -> MethodRouter<AppState> {
    axum::routing::on(
        methods,
        move |State(state): State<AppState>,
              Extension(context): Extension<crate::domain::RequestContext>,
              Path((_id, key)): Path<(String, String)>,
              method: Method,
              headers: HeaderMap,
              body: Bytes| async move {
            write_one(&state, &context, kind, &key, method, &headers, &body).await
        },
    )
}

fn batch_write_and_delete(kind: &'static str, methods: MethodFilter) -> MethodRouter<AppState> {
    batch_write(kind, methods).delete(
        move |State(state): State<AppState>,
              Extension(context): Extension<crate::domain::RequestContext>,
              headers: HeaderMap,
              Query(p): Query<HashMap<String, String>>| async move {
            delete(&state, &context, kind, headers, p).await
        },
    )
}

fn write_routes() -> Router<AppState> {
    let objects = |kind| batch_write_and_delete(kind, MethodFilter::POST.or(MethodFilter::PATCH));
    let object = |kind| {
        single_write(
            kind,
            MethodFilter::PUT
                .or(MethodFilter::PATCH)
                .or(MethodFilter::DELETE),
        )
    };
    let mut routes = Router::new();
    for scope in ["users", "groups"] {
        let library = format!("/{scope}/{{id}}");
        routes = routes
            .route(
                &format!("{library}/settings"),
                post(settings_write).delete(settings_delete),
            )
            .route(
                &format!("{library}/settings/{{key}}"),
                put(setting_write).delete(setting_delete),
            )
            .route(&format!("{library}/collections"), objects("collection"))
            .route(&format!("{library}/searches"), objects("search"))
            .route(&format!("{library}/items"), objects("item"))
            .route(
                &format!("{library}/collections/{{key}}"),
                object(ListKind::Collections),
            )
            .route(
                &format!("{library}/searches/{{key}}"),
                object(ListKind::Searches),
            )
            .route(&format!("{library}/items/{{key}}"), object(ListKind::Items))
            .route(&format!("{library}/tags"), route_delete(tags_delete))
            .route(&format!("{library}/fulltext"), post(fulltext_write))
            .route(
                &format!("{library}/items/{{key}}/fulltext"),
                put(fulltext_item_put),
            )
            .route(
                &format!("{library}/items/{{key}}/file"),
                if scope == "users" {
                    post(file_post).patch(file_patch)
                } else {
                    post(file_post)
                },
            );
    }
    routes
}

const DATA_API_HEADERS: [&str; 10] = [
    "authorization",
    "content-type",
    "if-match",
    "if-none-match",
    "if-modified-since-version",
    "if-unmodified-since-version",
    "zotero-api-key",
    "zotero-api-version",
    "zotero-schema-version",
    "zotero-write-token",
];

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
                "backoff",
                "etag",
                "last-modified-version",
                "link",
                "retry-after",
                "total-results",
                "www-authenticate",
                "zotero-api-version",
                "zotero-full-text-reindexing",
                "zotero-schema-version",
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
    let stream_routes = if state.stream.is_some() {
        Router::new().route(crate::stream::PATH, get(crate::stream::upgrade))
    } else {
        Router::new()
    };
    let cors = |methods: &[Method]| data_api_cors().allow_methods(methods.to_vec());
    let data_api = read_routes(&state)
        .merge(write_routes())
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .layer(data_api_cors());
    let renewal = Router::new()
        .route(REFRESH_PATH, post(auth::refresh))
        .route(LOGOUT_PATH, post(auth::logout))
        .route(TOKEN_PATH, post(auth::token))
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .layer(data_api_cors());
    let current_key = get(key_current)
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .options(|| async { StatusCode::METHOD_NOT_ALLOWED })
        .layer(data_api_cors().allow_methods([Method::GET, Method::HEAD]))
        .merge(
            route_delete(manage)
                .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth)),
        );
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
        // Attachment uploads exceed the default 2 MiB extractor limit; raise it
        // to MAX_BODY; middleware and the capability handler enforce body bounds.
        // Route before authenticating, as dataserver does: an unknown path is
        // 404 whatever the key, and only matched routes reach the auth layer.
        .route_layer(middleware::from_fn_with_state(state.clone(), log_and_auth))
        .route("/keys/current", current_key)
        .merge(data_api)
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
        .merge(stream_routes)
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(middleware::map_response(stamp_schema_version))
        .layer(middleware::from_fn(request_log))
        .with_state(state)
}

#[cfg(test)]
mod body_tests {
    use super::*;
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
            presign_ttl: 300,
        };
        let config = Config {
            api_origin: api_origin.into(),
            web_origin: "https://library.example.test".into(),
            ui_origins: Vec::new(),
            recovery_keys: None,
            bind: "127.0.0.1:8189".into(),
            public_url: "http://localhost:8189".into(),
            canonical_public_url: "http://localhost:8189".into(),
            database_url: "postgres://localhost/test".into(),
            database_pool: Default::default(),
            s3: storage_config.clone(),
            upload_concurrency: 4,
            upload_parts: 2,
            upload_max_bytes: 256 * 1024 * 1024,
            upload_timeout: Duration::from_secs(300),
            request_body_budget: 1024 * 1024 * 1024,
            send_stall_timeout: Duration::from_secs(300),
            translation_addr: None,
            streaming: false,
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/test")
            .unwrap();
        AppState {
            config: Arc::new(config),
            stream: None,
            admission: Arc::new(crate::http::admission::Admission::new(
                pool.options().get_acquire_timeout(),
            )),
            store: crate::store::Store::new(pool),
            storage: Arc::new(s3::Storage::new(&storage_config).unwrap()),
            uploads: crate::turns::Turns::new(4),
            request_bodies: Arc::new(tokio::sync::Semaphore::new(1024 * 1024 * 1024)),
            write_work: crate::turns::Turns::new(crate::http::middleware::WRITE_WORK_BUDGET),
            exporter: None,
        }
    }

    mod public_metadata {
        use std::collections::BTreeSet;

        use axum::body::{to_bytes, Body};
        use axum::http::{header, Request, StatusCode};
        use axum::response::Response;
        use axum::Router;
        use serde_json::{json, Value};
        use tower::ServiceExt;
        use xotero_model::metadata::SCHEMA_JSON;

        use super::test_router;

        async fn get(router: &Router, path: &str) -> Response {
            router
                .clone()
                .oneshot(Request::get(path).body(Body::empty()).unwrap())
                .await
                .unwrap()
        }

        async fn get_json(router: &Router, path: &str) -> Value {
            let response = get(router, path).await;
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(
                response.headers()[header::CONTENT_TYPE],
                "application/json",
                "{path}"
            );
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            serde_json::from_slice(&body).unwrap_or_else(|error| panic!("{path}: {error}"))
        }

        fn column<'a>(rows: &'a [Value], key: &str) -> Vec<&'a str> {
            rows.iter().map(|row| row[key].as_str().unwrap()).collect()
        }

        fn assert_template(actual: &Value, expected: &Value, case: &str) {
            assert_eq!(
                actual.as_object().unwrap().iter().collect::<Vec<_>>(),
                expected.as_object().unwrap().iter().collect::<Vec<_>>(),
                "{case}"
            );
        }

        #[tokio::test]
        async fn global_lists_follow_the_pinned_schema() {
            let router = test_router();
            let schema: Value = serde_json::from_slice(SCHEMA_JSON).unwrap();
            let item_types = schema["itemTypes"].as_array().unwrap();

            let body = get_json(&router, "/itemTypes?locale=fr").await;
            let listed = body.as_array().unwrap();
            let expected_types: BTreeSet<_> = column(item_types, "itemType")
                .into_iter()
                .filter(|name| !matches!(*name, "attachment" | "annotation"))
                .collect();
            assert_eq!(listed.len(), expected_types.len());
            assert_eq!(
                column(listed, "itemType")
                    .into_iter()
                    .collect::<BTreeSet<_>>(),
                expected_types
            );
            assert!(column(listed, "localized").is_sorted());
            assert!(listed.contains(&json!({
                "itemType": "book",
                "localized": schema["locales"]["fr-FR"]["itemTypes"]["book"],
            })));

            let fallback = get_json(&router, "/itemTypes?locale=xx-YY").await;
            assert!(fallback.as_array().unwrap().contains(&json!({
                "itemType": "book", "localized": "Book",
            })));

            let body = get_json(&router, "/itemFields").await;
            let fields = body.as_array().unwrap();
            let used: BTreeSet<_> = item_types
                .iter()
                .flat_map(|item_type| column(item_type["fields"].as_array().unwrap(), "field"))
                .collect();
            assert_eq!(fields.len(), used.len());
            assert_eq!(
                column(fields, "field").into_iter().collect::<BTreeSet<_>>(),
                used
            );
            assert!(fields.contains(&json!({"field": "title", "localized": "Title"})));

            assert_eq!(
                get_json(&router, "/creatorFields?locale=fr-FR").await,
                json!([
                    {"field": "firstName", "localized": "First"},
                    {"field": "lastName", "localized": "Last"},
                    {"field": "name", "localized": "Name"},
                ])
            );
            assert_eq!(
                get_json(&router, "/itemTypeCreatorTypes?itemType=note").await,
                json!([])
            );
        }

        #[tokio::test]
        async fn regular_templates_and_mappings_follow_each_schema_type() {
            let router = test_router();
            let schema: Value = serde_json::from_slice(SCHEMA_JSON).unwrap();
            let french = &schema["locales"]["fr-FR"]["creatorTypes"];

            for item_type in schema["itemTypes"].as_array().unwrap() {
                let name = item_type["itemType"].as_str().unwrap();
                if matches!(name, "note" | "attachment" | "annotation") {
                    continue;
                }
                let fields = column(item_type["fields"].as_array().unwrap(), "field");
                let creator_types = item_type["creatorTypes"].as_array().unwrap();
                let primary = creator_types
                    .iter()
                    .find(|creator| creator["primary"] == true)
                    .unwrap()["creatorType"]
                    .as_str()
                    .unwrap();

                let template = get_json(&router, &format!("/items/new?itemType={name}")).await;
                let mut keys = vec!["itemType", fields[0], "creators"];
                keys.extend_from_slice(&fields[1..]);
                keys.extend(["tags", "collections", "relations"]);
                let actual_keys: Vec<_> = template
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(String::as_str)
                    .collect();
                assert_eq!(actual_keys, keys, "{name}");
                assert_eq!(template["itemType"], name);
                assert_eq!(
                    template["creators"],
                    json!([{"creatorType": primary, "firstName": "", "lastName": ""}]),
                    "{name}"
                );
                for field in &fields {
                    assert_eq!(template[field], "", "{name}.{field}");
                }
                assert_eq!(template["tags"], json!([]), "{name}");
                assert_eq!(template["collections"], json!([]), "{name}");
                assert_eq!(template["relations"], json!({}), "{name}");

                let mapping = get_json(&router, &format!("/itemTypeFields?itemType={name}")).await;
                assert_eq!(
                    column(mapping.as_array().unwrap(), "field"),
                    fields,
                    "{name}"
                );

                let path = format!("/itemTypeCreatorTypes?itemType={name}&locale=fr-FR");
                let mapping = get_json(&router, &path).await;
                let creators = mapping.as_array().unwrap();
                assert_eq!(creators[0]["creatorType"], primary, "{name}");
                assert_eq!(creators.len(), creator_types.len(), "{name}");
                assert_eq!(
                    column(creators, "creatorType")
                        .into_iter()
                        .collect::<BTreeSet<_>>(),
                    column(creator_types, "creatorType").into_iter().collect(),
                    "{name}"
                );
                assert!(column(&creators[1..], "localized").is_sorted(), "{name}");
                for creator in creators {
                    let creator_type = creator["creatorType"].as_str().unwrap();
                    let localized = french[creator_type].as_str().unwrap_or(creator_type);
                    assert_eq!(creator["localized"], localized, "{name}.{creator_type}");
                }
            }
        }

        #[tokio::test]
        async fn note_and_attachment_templates_have_ordered_defaults() {
            let router = test_router();
            assert_template(
                &get_json(&router, "/items/new?itemType=note").await,
                &json!({"itemType": "note", "note": "", "tags": [], "collections": [], "relations": {}}),
                "note",
            );

            let imported = json!({"filename": "", "md5": null, "mtime": null});
            for (mode, extra) in [
                ("imported_file", imported.clone()),
                ("imported_url", imported),
                ("linked_file", json!({"path": ""})),
                ("linked_url", json!({})),
            ] {
                let mut expected = json!({
                    "itemType": "attachment", "linkMode": mode, "title": "", "accessDate": "",
                    "note": "", "tags": [], "collections": [], "relations": {},
                    "contentType": "", "charset": "",
                });
                let fields = expected.as_object_mut().unwrap();
                if matches!(mode, "imported_url" | "linked_url") {
                    fields.shift_insert(4, "url".into(), json!(""));
                }
                fields.extend(extra.as_object().unwrap().clone());

                let path = format!("/items/new?itemType=attachment&linkMode={mode}");
                assert_template(&get_json(&router, &path).await, &expected, mode);
            }

            let path = "/items/new?itemType=attachment&linkMode=embedded_image";
            assert_template(
                &get_json(&router, path).await,
                &json!({
                    "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "",
                    "contentType": "", "filename": "", "md5": null, "mtime": null,
                }),
                "embedded_image",
            );
        }

        #[tokio::test]
        async fn annotation_templates_have_ordered_defaults() {
            let router = test_router();
            for kind in ["highlight", "note", "image", "ink", "underline", "text"] {
                let position = match kind {
                    "ink" => json!({"pageIndex": 0, "paths": [], "width": 2}),
                    "image" => json!({"pageIndex": 0, "rects": [], "width": 0, "height": 0}),
                    _ => json!({"pageIndex": 0, "rects": []}),
                };
                let mut expected = json!({
                    "itemType": "annotation", "parentItem": "", "annotationType": kind,
                    "annotationComment": "", "annotationColor": "", "annotationPageLabel": "",
                    "annotationSortIndex": "00000|000000|00000", "annotationPosition": position,
                    "tags": [],
                });
                if matches!(kind, "highlight" | "underline") {
                    expected.as_object_mut().unwrap().shift_insert(
                        3,
                        "annotationText".into(),
                        json!(""),
                    );
                }

                let path = format!("/items/new?itemType=annotation&annotationType={kind}");
                assert_template(&get_json(&router, &path).await, &expected, kind);
            }
        }

        #[tokio::test]
        async fn invalid_queries_return_bad_request_with_the_message() {
            let router = test_router();
            for (path, message) in [
                ("/items/new", "'itemType' not provided"),
                ("/items/new?itemType=nope", "Invalid item type 'nope'"),
                (
                    "/items/new?itemType=attachment",
                    "linkMode required for itemType=attachment",
                ),
                (
                    "/items/new?itemType=attachment&linkMode=nope",
                    "Invalid linkMode 'nope'",
                ),
                (
                    "/items/new?itemType=annotation",
                    "annotationType required for itemType=annotation",
                ),
                (
                    "/items/new?itemType=annotation&annotationType=nope",
                    "Invalid annotationType 'nope'",
                ),
                ("/itemTypeFields", "'itemType' not provided"),
                (
                    "/itemTypeFields?itemType=annotation",
                    "Invalid item type 'annotation'",
                ),
                (
                    "/itemTypeCreatorTypes?itemType=nope",
                    "Invalid item type 'nope'",
                ),
            ] {
                let response = get(&router, path).await;
                assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path}");
                let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
                assert_eq!(body, message, "{path}");
            }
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
        let request = Request::post("/users/1/items").body(body).unwrap();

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
            ("/itemTypes", "Bearer", StatusCode::BAD_REQUEST),
            ("/itemTypes", "Bearer\tkey", StatusCode::BAD_REQUEST),
            ("/itemTypes", "Basic fixture", StatusCode::OK),
            (
                "/users/1/items",
                "bEaReR  key=unknown",
                StatusCode::BAD_REQUEST,
            ),
            ("/users/1/items", "Basic fixture", StatusCode::FORBIDDEN),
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
