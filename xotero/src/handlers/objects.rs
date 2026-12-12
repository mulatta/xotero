use std::collections::HashMap;

use axum::{
    body::Bytes,
    extract::{Path, Query, RawQuery, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::PgConnection;

use crate::error::{listing_error, server_error};
use crate::http::access::{request_access, request_library, request_permissions};
use crate::http::headers::{
    conflict, csv_of, current_headers, header_value, json_version, link_header,
    object_precondition, optional_version_header, version_headers, versioned_json,
    versioned_no_content,
};
use crate::http::validation::valid_object_key;
use crate::metadata::SCHEMA;
use crate::{envelope, query, store, AppState};

use store::{SingleObjectMutation, SingleObjectWrite};

enum ListingFailure {
    Database(sqlx::Error),
    Missing,
    AttachmentType,
}

impl From<sqlx::Error> for ListingFailure {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

impl IntoResponse for ListingFailure {
    fn into_response(self) -> Response {
        match self {
            Self::Database(error) => server_error("listing", error),
            Self::Missing => (StatusCode::NOT_FOUND, "Not found").into_response(),
            Self::AttachmentType => (
                StatusCode::BAD_REQUEST,
                "/children can only be called on PDF, EPUB, and snapshot attachments",
            )
                .into_response(),
        }
    }
}

pub(crate) async fn write_one(
    state: &AppState,
    context: &crate::domain::RequestContext,
    kind: query::ListKind,
    key: &str,
    method: Method,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let parse = || -> Result<SingleObjectWrite, (StatusCode, &'static str)> {
        if !valid_object_key(key) {
            return Err((StatusCode::NOT_FOUND, "Not found"));
        }
        let bad_request = |message| (StatusCode::BAD_REQUEST, message);
        if method == Method::DELETE {
            let condition = object_precondition(headers, None).map_err(bad_request)?;
            let version = condition.ok_or((
                StatusCode::PRECONDITION_REQUIRED,
                "If-Unmodified-Since-Version required",
            ))?;
            return Ok(SingleObjectWrite::Delete { version });
        }
        let mut fields = serde_json::from_slice::<Map<String, Value>>(body)
            .map_err(|_| bad_request("Expected a JSON object"))?;
        if let Some(data) = fields.shift_remove("data") {
            let Value::Object(data) = data else {
                return Err(bad_request("Expected a JSON object in data"));
            };
            fields = data;
        }
        if let Some(provided_key) = fields.shift_remove("key") {
            let provided_key = provided_key
                .as_str()
                .filter(|value| valid_object_key(value))
                .ok_or_else(|| bad_request("Invalid JSON key"))?;
            if provided_key != key {
                return Err((
                    StatusCode::CONFLICT,
                    "JSON key does not match the request path",
                ));
            }
        }
        let version = object_precondition(headers, fields.shift_remove("version").as_ref())
            .map_err(bad_request)?;
        Ok(SingleObjectWrite::Update {
            version,
            fields,
            replace: method == Method::PUT,
        })
    };
    let error = |status, message| (status, Json(json!({ "error": message }))).into_response();
    let mutation = match parse() {
        Ok(mutation) => mutation,
        Err((status, message)) => return error(status, message),
    };
    match store::write_one(
        &state.pool,
        store::MutationProof {
            access: request_access(),
            context,
            config: &state.config,
        },
        kind,
        key,
        mutation,
    )
    .await
    {
        Ok(SingleObjectMutation::Done(version)) => versioned_no_content(version),
        Ok(SingleObjectMutation::Conflict(version)) => {
            let headers = version.map(version_headers).unwrap_or_default();
            let message = if version.is_some() {
                "Object has been modified"
            } else {
                "Object not found at specified version"
            };
            (
                StatusCode::PRECONDITION_FAILED,
                headers,
                Json(json!({ "error": message })),
            )
                .into_response()
        }
        Ok(SingleObjectMutation::MissingVersion) => error(
            StatusCode::PRECONDITION_REQUIRED,
            "If-Unmodified-Since-Version or JSON version required",
        ),
        Ok(SingleObjectMutation::Missing) => error(StatusCode::NOT_FOUND, "Not found"),
        Ok(SingleObjectMutation::Denied) => StatusCode::FORBIDDEN.into_response(),
        Ok(SingleObjectMutation::FileWriteDenied) => {
            (StatusCode::FORBIDDEN, "group file editing denied").into_response()
        }
        Ok(SingleObjectMutation::Rejected(failure)) => (
            StatusCode::from_u16(failure.code).unwrap_or(StatusCode::BAD_REQUEST),
            Json(json!({ "error": failure.message })),
        )
            .into_response(),
        Err(error) => server_error("single object write", error),
    }
}

pub(crate) async fn read_one(
    state: &AppState,
    kind: query::ListKind,
    key: &str,
    method: Method,
    raw: Option<&str>,
) -> Response {
    let params = query::Params::parse(raw);
    if !matches!(params.get("format"), None | Some("json")) {
        return listing_error(StatusCode::BAD_REQUEST, HeaderMap::new());
    }
    let not_found = || (StatusCode::NOT_FOUND, "Not found").into_response();
    if !valid_object_key(key) {
        return not_found();
    }
    let head = method == Method::HEAD;
    let result = async {
        let mut tx = store::listing_snapshot(&state.pool).await?;
        let object = store::ListedObject::by_key(
            &mut tx,
            request_library(),
            kind,
            key,
            request_permissions().notes,
            !head,
        )
        .await?;
        let response = if let Some(object) = object {
            let mut headers = version_headers(object.version);
            if head {
                headers.insert(
                    header::CONTENT_TYPE,
                    header::HeaderValue::from_static("application/json"),
                );
                (headers, ()).into_response()
            } else {
                let mut values = envelopes(
                    &mut tx,
                    state.config.link_bases(),
                    kind,
                    vec![object],
                    false,
                    None,
                )
                .await?;
                let value = values.pop().expect("one envelope for one object");
                (headers, Json(value)).into_response()
            }
        } else {
            not_found()
        };
        tx.commit().await?;
        Ok(response)
    }
    .await;
    result.unwrap_or_else(|error| server_error("object read", error))
}

/// `GET /collections` and `/searches`: the `?<kind>Key=a,b` batch read the sync
/// client sends with format json, or the listing.
pub(crate) async fn read(
    state: &AppState,
    kind: &str,
    params: HashMap<String, String>,
    raw: Option<&str>,
    path: &str,
    parent: query::Parent<'_>,
) -> Response {
    let list_kind = match kind {
        "collection" => query::ListKind::Collections,
        _ => query::ListKind::Searches,
    };
    let query_params = query::Params::parse(raw);
    let listing = match query::Listing::parse(&query_params, list_kind) {
        Ok(listing) => listing,
        Err(query::Unsupported) => return reject(state).await,
    };
    let keys = match listing.sort.key_parameter() {
        Some(key) => query_params
            .get(key)
            .unwrap_or_default()
            .split(',')
            .filter(|key| !key.is_empty())
            .map(String::from)
            .collect(),
        None => csv_of(&params, &format!("{kind}Key")),
    };
    if parent == query::Parent::Any
        && !keys.is_empty()
        && listing.format == query::Format::Json
        && key_only(&query_params, &[])
    {
        return batch_read(state, kind, &keys, true).await;
    }
    let name_q = query_params
        .get("q")
        .map(str::trim)
        .filter(|q| !q.is_empty() && list_kind == query::ListKind::Collections);
    listing_response(
        state,
        path,
        &query_params,
        &listing,
        list_kind,
        false,
        async |conn| {
            let library = request_library();
            if let query::Parent::Key(parent) = parent {
                if store::ListedObject::by_key(conn, library, list_kind, parent, true, true)
                    .await?
                    .is_none()
                {
                    return Err(ListingFailure::Missing);
                }
            }
            let selected = (!keys.is_empty()).then_some(keys.as_slice());
            Ok(store::query_named(conn, library, kind, &listing, name_q, selected, parent).await?)
        },
    )
    .await
    .unwrap_or_else(IntoResponse::into_response)
}

fn key_only(params: &query::Params, names: &[&str]) -> bool {
    ["q", "since", "sort", "order", "direction", "limit", "start"]
        .iter()
        .chain(names)
        .all(|name| params.get(name).is_none())
}

async fn reject(state: &AppState) -> Response {
    match current_headers(state).await {
        Ok(headers) => listing_error(StatusCode::BAD_REQUEST, headers),
        Err(error) => server_error("unsupported version", error),
    }
}

async fn batch_read(state: &AppState, kind: &str, keys: &[String], notes: bool) -> Response {
    match store::objects(
        &state.pool,
        request_access(),
        kind,
        keys,
        notes,
        &state.config.public_url,
    )
    .await
    {
        Ok((value, version)) => versioned_json(version, value),
        Err(error) => server_error("batch read", error),
    }
}

/// Answer a listing page in its format, always with `Total-Results` and, when
/// a page link applies, `Link` built against `path` (the public-URL endpoint).
/// versions is always 200 + map, never 304: the client's `getVersions` treats a
/// 304 as "no data" and restarts the sync forever.
async fn listing_response(
    state: &AppState,
    path: &str,
    params: &query::Params,
    listing: &query::Listing,
    kind: query::ListKind,
    publications: bool,
    fetch: impl AsyncFnOnce(
        &mut PgConnection,
    ) -> Result<(Vec<store::ListedObject>, i64), ListingFailure>,
) -> Result<Response, ListingFailure> {
    let export = if let Some(format) = listing.export {
        let Some(exporter) = &state.exporter else {
            return Ok(listing_error(
                StatusCode::SERVICE_UNAVAILABLE,
                HeaderMap::new(),
            ));
        };
        let Ok(permit) = exporter.slots.try_acquire() else {
            return Ok(listing_error(
                StatusCode::SERVICE_UNAVAILABLE,
                HeaderMap::new(),
            ));
        };
        Some((format, exporter, permit))
    } else {
        None
    };
    let mut tx = store::listing_snapshot(&state.pool).await?;
    let (objects, total) = fetch(&mut tx).await?;
    let version = store::current_version(&mut *tx, request_library()).await?;
    let mut headers = version_headers(version);
    headers.insert("total-results", header_value(&total.to_string()));
    let base = format!("{}{}", state.config.public_url, path);
    let link_params = listing.link_params(params);
    if let Some(link) = link_header(&base, &link_params, listing.start, listing.limit, total) {
        headers.insert("link", header_value(&link));
    }
    let response = match listing.format {
        query::Format::Json => {
            let mut values = envelopes(
                &mut tx,
                state.config.link_bases(),
                kind,
                objects,
                publications,
                export
                    .is_some()
                    .then_some(state.config.canonical_public_url.as_str()),
            )
            .await?;
            if let Some((format, exporter, _permit)) = export {
                tx.commit().await?;
                for value in &mut values {
                    let Value::Object(mut data) = value["data"].take() else {
                        return Ok(listing_error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            HeaderMap::new(),
                        ));
                    };
                    for field in ["creators", "tags"] {
                        data.entry(field)
                            .or_insert_with(|| Value::Array(Vec::new()));
                    }
                    data.swap_remove("notes");
                    data.swap_remove("attachments");
                    if !request_permissions().notes {
                        data.swap_remove("note");
                    }
                    *value = Value::Object(data);
                }
                return Ok(exporter.response(format, headers, &values).await);
            }
            (headers, Json(values)).into_response()
        }
        // Zotero's `getKeys()` splits the body on '\n'; upstream ends it with one.
        query::Format::Keys => {
            headers.insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static("text/plain"),
            );
            let mut body: String = objects
                .iter()
                .map(|object| object.key.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            body.push('\n');
            (headers, body).into_response()
        }
        query::Format::Versions => {
            let map: serde_json::Map<String, Value> = objects
                .into_iter()
                .map(|object| (object.key, Value::from(object.version)))
                .collect();
            (headers, Json(Value::Object(map))).into_response()
        }
    };
    tx.commit().await?;
    Ok(response)
}

async fn envelopes(
    conn: &mut PgConnection,
    bases: envelope::LinkBases<'_>,
    kind: query::ListKind,
    objects: Vec<store::ListedObject>,
    publications: bool,
    export_base: Option<&str>,
) -> sqlx::Result<Vec<Value>> {
    if objects.is_empty() {
        return Ok(Vec::new());
    }
    let library = store::library_envelope(conn, request_library()).await?;
    let keys: Vec<String> = objects.iter().map(|object| object.key.clone()).collect();
    Ok(match kind {
        query::ListKind::Items => {
            let access = request_access();
            let export_items_url = export_base.map(|base| library.objects_url(base, "items"));
            let children =
                store::child_counts(conn, access.library_id, &keys, publications).await?;
            let files = store::ListedObject::attachment_files(
                conn,
                access,
                objects
                    .iter()
                    .filter_map(|item| Some((item.key.as_str(), item.data.as_ref()?))),
            )
            .await?;
            objects
                .into_iter()
                .map(|item| {
                    let mut data = item.data.unwrap_or_default();
                    if let (Some(url), Some(fields)) = (&export_items_url, data.as_object_mut()) {
                        fields.insert("uri".into(), format!("{url}/{}", item.key).into());
                    }
                    let primary = data
                        .get("itemType")
                        .and_then(Value::as_str)
                        .and_then(|t| SCHEMA.primary_creator_type(t));
                    let mut value = envelope::item(
                        &library,
                        bases,
                        item.version,
                        data,
                        children.get(&item.key).copied().unwrap_or_default(),
                        access.permissions.notes,
                        primary,
                    );
                    if publications {
                        envelope::publication(&mut value, &library, bases);
                    }
                    if let Some(file) = files.get(&item.key) {
                        file.insert_enclosure(&library, bases.api, &mut value);
                    }
                    value
                })
                .collect()
        }
        query::ListKind::Collections => {
            let counts = store::collection_counts(conn, request_library(), &keys).await?;
            objects
                .into_iter()
                .map(|object| {
                    let (collections, items) = counts.get(&object.key).copied().unwrap_or_default();
                    envelope::collection(
                        &library,
                        bases,
                        object.version,
                        object.data.unwrap_or_default(),
                        collections,
                        items,
                    )
                })
                .collect()
        }
        query::ListKind::Searches => objects
            .into_iter()
            .map(|object| {
                envelope::search(
                    &library,
                    bases,
                    object.version,
                    object.data.unwrap_or_default(),
                )
            })
            .collect(),
    })
}

async fn item_listing(
    state: &AppState,
    path: &str,
    params: &query::Params,
    q: &query::ItemQuery,
    parent: Option<&str>,
) -> Response {
    listing_response(
        state,
        path,
        params,
        &q.listing,
        query::ListKind::Items,
        q.publications,
        async |conn| {
            let library = request_library();
            let notes = request_permissions().notes;
            let children = if let Some(key) = parent {
                let Some(parent) = store::ListedObject::by_key(
                    conn,
                    library,
                    query::ListKind::Items,
                    key,
                    notes,
                    true,
                )
                .await?
                else {
                    return Err(ListingFailure::Missing);
                };
                let data = parent.data.unwrap_or_default();
                Some((key, child_types(&data)?))
            } else {
                None
            };
            Ok(store::query_items(conn, library, q, notes, children).await?)
        },
    )
    .await
    .unwrap_or_else(IntoResponse::into_response)
}

fn child_types(data: &Value) -> Result<&'static [&'static str], ListingFailure> {
    match data["itemType"].as_str() {
        Some("attachment") => {
            if data["linkMode"] == "linked_url"
                || !matches!(
                    data["contentType"].as_str(),
                    Some("application/pdf" | "application/epub+zip" | "text/html")
                )
            {
                return Err(ListingFailure::AttachmentType);
            }
            Ok(&["annotation"])
        }
        Some("note") => Ok(&["attachment"]),
        Some("annotation") => Ok(&[]),
        _ => Ok(&["note", "attachment"]),
    }
}

pub(crate) async fn item_children(
    State(state): State<AppState>,
    uri: Uri,
    Path((_id, key)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
) -> Response {
    if !valid_object_key(&key) {
        return ListingFailure::Missing.into_response();
    }
    let params = query::Params::parse(raw.as_deref());
    let q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    item_listing(&state, uri.path(), &params, &q, Some(&key)).await
}

pub(crate) async fn items_get(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = query::Params::parse(raw.as_deref());
    let q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    item_listing(&state, uri.path(), &params, &q, None).await
}

pub(crate) async fn items_top(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = query::Params::parse(raw.as_deref());
    let mut q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    let batch_keys = q.item_keys.as_ref().filter(|_| {
        q.listing.format == query::Format::Json
            && q.listing.export.is_none()
            && key_only(&params, &["qmode", "itemType", "tag", "includeTrashed"])
    });
    if let Some(keys) = batch_keys {
        return batch_read(&state, "item", keys, request_permissions().notes).await;
    }
    q.top = true;
    item_listing(&state, uri.path(), &params, &q, None).await
}

pub(crate) async fn publications_items(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(raw): RawQuery,
) -> Response {
    publications_listing(&state, uri.path(), raw.as_deref(), false).await
}

pub(crate) async fn publications_top(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(raw): RawQuery,
) -> Response {
    publications_listing(&state, uri.path(), raw.as_deref(), true).await
}

async fn publications_listing(
    state: &AppState,
    path: &str,
    raw: Option<&str>,
    top: bool,
) -> Response {
    let params = query::Params::parse(raw);
    let mut q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(state).await,
    };
    q.top = top;
    q.publications = true;
    item_listing(state, path, &params, &q, None).await
}

pub(crate) async fn items_trash(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = query::Params::parse(raw.as_deref());
    let mut q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    q.trash = query::TrashFilter::Only;
    item_listing(&state, uri.path(), &params, &q, None).await
}

pub(crate) async fn collection_children(
    State(state): State<AppState>,
    uri: Uri,
    Path((_id, key)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
    RawQuery(raw): RawQuery,
) -> Response {
    if !valid_object_key(&key) {
        return ListingFailure::Missing.into_response();
    }
    read(
        &state,
        "collection",
        params,
        raw.as_deref(),
        uri.path(),
        query::Parent::Key(&key),
    )
    .await
}

pub(crate) async fn collections_top(
    State(state): State<AppState>,
    uri: Uri,
    Query(params): Query<HashMap<String, String>>,
    RawQuery(raw): RawQuery,
) -> Response {
    read(
        &state,
        "collection",
        params,
        raw.as_deref(),
        uri.path(),
        query::Parent::Top,
    )
    .await
}

pub(crate) async fn collection_items(
    State(state): State<AppState>,
    uri: Uri,
    Path((_id, key)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = query::Params::parse(raw.as_deref());
    let mut q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    q.collection = Some(key);
    item_listing(&state, uri.path(), &params, &q, None).await
}

/// `GET /users/<id>/collections/<key>/items/top`: top-level items in the
/// collection. The sync client requests this with `format=keys` when restoring a
/// previously-deleted collection (syncEngine.js `_restoreRestoredCollectionItems`).
pub(crate) async fn collection_items_top(
    State(state): State<AppState>,
    uri: Uri,
    Path((_id, key)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
) -> Response {
    let params = query::Params::parse(raw.as_deref());
    let mut q = match query::ItemQuery::from_params(&params) {
        Ok(q) => q,
        Err(query::Unsupported) => return reject(&state).await,
    };
    q.collection = Some(key);
    q.top = true;
    item_listing(&state, uri.path(), &params, &q, None).await
}

/// Both POST and PATCH create-or-update with merge semantics (see `store::write`):
/// the Zotero client uploads only an existing object's changed fields, so omitted
/// fields must be preserved.
fn batch_object(object: Value) -> Result<store::BatchObject, store::BatchFailure> {
    let failure = |key, message: &str| store::BatchFailure {
        key,
        code: 400,
        message: message.into(),
        data: None,
    };
    let Value::Object(mut fields) = object else {
        return Err(failure(None, "Expected a JSON object"));
    };
    if let Some(data) = fields.shift_remove("data") {
        let Value::Object(data) = data else {
            return Err(failure(None, "Expected a JSON object in data"));
        };
        fields = data;
    }
    let key = fields
        .shift_remove("key")
        .map(|value| match value {
            Value::String(key) if valid_object_key(&key) => Ok(key),
            Value::String(key) => Err(failure(Some(key), "Invalid JSON key")),
            _ => Err(failure(None, "Invalid JSON key")),
        })
        .transpose()?;
    let version = fields
        .shift_remove("version")
        .as_ref()
        .map(json_version)
        .transpose()
        .map_err(|message| failure(key.clone(), message))?;
    if version.is_some() && key.is_none() {
        return Err(failure(None, "JSON version requires a key"));
    }
    Ok(store::BatchObject {
        key,
        version,
        fields,
    })
}

fn batch_report(
    outcomes: Vec<store::BatchOutcome>,
    bases: envelope::LinkBases<'_>,
    metadata: Option<&store::BatchMetadata>,
) -> Value {
    let mut successful = Map::new();
    let mut success = Map::new();
    let mut unchanged = Map::new();
    let mut failed = Map::new();
    for (position, outcome) in outcomes.into_iter().enumerate() {
        let index = position.to_string();
        match outcome {
            store::BatchOutcome::Changed { key, version, data } => {
                let object = match metadata.expect("changed object has batch metadata") {
                    store::BatchMetadata::Items {
                        library,
                        children,
                        notes,
                    } => {
                        let primary = data
                            .get("itemType")
                            .and_then(Value::as_str)
                            .and_then(|kind| SCHEMA.primary_creator_type(kind));
                        envelope::item(
                            library,
                            bases,
                            version,
                            data,
                            children[&position],
                            *notes,
                            primary,
                        )
                    }
                    store::BatchMetadata::Collections { library, counts } => {
                        let (collections, items) = counts[&position];
                        envelope::collection(library, bases, version, data, collections, items)
                    }
                    store::BatchMetadata::Searches(library) => {
                        envelope::search(library, bases, version, data)
                    }
                };
                successful.insert(index.clone(), object);
                success.insert(index, Value::from(key));
            }
            store::BatchOutcome::Unchanged(key) => {
                unchanged.insert(index, Value::from(key));
            }
            store::BatchOutcome::Failed(error) => {
                failed.insert(index, json!(error));
            }
        }
    }
    json!({
        "successful": successful,
        "success": success,
        "unchanged": unchanged,
        "failed": failed,
    })
}

pub(crate) async fn write(
    state: &AppState,
    context: &crate::domain::RequestContext,
    kind: &str,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let batch: Vec<Value> = match serde_json::from_slice(&body) {
        Ok(batch) => batch,
        Err(error) => {
            tracing::warn!(%error, "malformed write body");
            return StatusCode::BAD_REQUEST.into_response();
        }
    };
    let expected = match optional_version_header(&headers) {
        Ok(version) => version,
        Err(message) => return (StatusCode::BAD_REQUEST, message).into_response(),
    };
    match store::write(
        &state.pool,
        store::MutationProof {
            access: request_access(),
            context,
            config: &state.config,
        },
        kind,
        batch.into_iter().map(batch_object).collect(),
        expected,
    )
    .await
    {
        Ok(store::ObjectMutation::Done(result)) => versioned_json(
            result.version,
            batch_report(
                result.outcomes,
                state.config.link_bases(),
                result.metadata.as_ref(),
            ),
        ),
        Ok(store::ObjectMutation::Conflict(current)) => conflict(current),
        Ok(store::ObjectMutation::Denied) => StatusCode::FORBIDDEN.into_response(),
        Ok(store::ObjectMutation::FileWriteDenied) => {
            (StatusCode::FORBIDDEN, "group file editing denied").into_response()
        }
        Err(error) => server_error("write", error),
    }
}

pub(crate) async fn delete(
    state: &AppState,
    context: &crate::domain::RequestContext,
    kind: &str,
    headers: HeaderMap,
    params: HashMap<String, String>,
) -> Response {
    let expected = match optional_version_header(&headers) {
        Ok(version) => version,
        Err(message) => return (StatusCode::BAD_REQUEST, message).into_response(),
    };
    let keys = csv_of(&params, &format!("{kind}Key"));
    let access = request_access();
    match store::delete(
        &state.pool,
        store::MutationProof {
            access,
            context,
            config: &state.config,
        },
        kind,
        &keys,
        expected,
    )
    .await
    {
        Ok(store::ObjectMutation::Done(version)) => versioned_no_content(version),
        Ok(store::ObjectMutation::Conflict(current)) => conflict(current),
        Ok(store::ObjectMutation::Denied) => StatusCode::FORBIDDEN.into_response(),
        Ok(store::ObjectMutation::FileWriteDenied) => {
            (StatusCode::FORBIDDEN, "group file editing denied").into_response()
        }
        Err(error) => server_error("delete", error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_payload_requires_valid_key_and_version() {
        for (input, key) in [
            (json!(null), None),
            (json!({"key": "SHORT"}), Some("SHORT")),
            (json!({"key": 2}), None),
            (json!({"version": 0}), None),
            (json!({"key": "SAME2222", "version": -1}), Some("SAME2222")),
            (
                json!({"key": "SAME2222", "version": "invalid"}),
                Some("SAME2222"),
            ),
            (json!({"key": "SAME2222", "data": "invalid"}), None),
            (json!({"data": {"key": "HASOABC2"}}), Some("HASOABC2")),
        ] {
            let failure = batch_object(input).err().unwrap();
            assert_eq!(failure.code, 400);
            assert_eq!(failure.key.as_deref(), key);
        }
        let generated = batch_object(json!({"itemType": "book"})).ok().unwrap();
        assert!(generated.key.is_none());
        assert!(generated.version.is_none());
        let edited = batch_object(json!({
            "data": {"key": "SAME2222", "version": 12, "title": "Winter"}
        }))
        .ok()
        .unwrap();
        assert_eq!(edited.key.as_deref(), Some("SAME2222"));
        assert_eq!(edited.version, Some(12));
        assert_eq!(
            edited.fields,
            json!({"title": "Winter"}).as_object().unwrap().clone()
        );
    }

    #[test]
    fn batch_payload_rejects_malformed_top_level_keys() {
        for key in ["HASOABC2", "HAS0ABC2", "SHORTKY", "TOOLONGKY", "lowercs2"] {
            let failure = batch_object(json!({"key": key, "itemType": "book"}))
                .err()
                .unwrap_or_else(|| panic!("accepted malformed key {key}"));
            assert_eq!(failure.code, 400);
            assert_eq!(failure.key.as_deref(), Some(key));
        }
    }

    #[test]
    fn batch_report_uses_original_indices() {
        let data = json!({"key": "FRESH222", "version": 13, "name": "Spring"});
        let library = envelope::Library {
            kind: envelope::LibraryKind::User,
            id: 101,
            name: "Alice".into(),
        };
        let base = envelope::LinkBases {
            api: "https://api.example.test",
            web: "https://library.example.test",
        };
        let search = envelope::search(&library, base, 13, data.clone());
        let metadata = store::BatchMetadata::Searches(library);
        let changed = store::BatchOutcome::Changed {
            key: "FRESH222".into(),
            version: 13,
            data: data.clone(),
        };
        let unchanged = store::BatchOutcome::Unchanged("SAME2222".into());
        let failed = store::BatchOutcome::Failed(store::BatchFailure {
            key: Some("STALE222".into()),
            code: 412,
            message: "Object has been modified since specified version".into(),
            data: None,
        });
        assert_eq!(
            batch_report(vec![changed, unchanged, failed], base, Some(&metadata)),
            json!({
                "successful": {"0": search},
                "success": {"0": "FRESH222"},
                "unchanged": {"1": "SAME2222"},
                "failed": {"2": {
                    "key": "STALE222",
                    "code": 412,
                    "message": "Object has been modified since specified version",
                }},
            })
        );
        assert_eq!(
            batch_report(vec![], base, None),
            json!({"successful": {}, "success": {}, "unchanged": {}, "failed": {}})
        );
    }
}
