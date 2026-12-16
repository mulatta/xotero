use std::collections::HashMap;

use axum::{
    extract::{Path, Query, RawQuery, State},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, MethodRouter},
    Extension, Json,
};

use crate::error::{listing_error, server_error};
use crate::http::access::{request_access, request_holder, request_library, request_permissions};
use crate::http::headers::{
    conflict, current_headers, header_value, link_header, required_version_header, version_headers,
    versioned_no_content,
};
use crate::query::{Params, TagQuery, TagScope};
use crate::{store, AppState};

pub(crate) fn tags_route(scope: TagScope) -> MethodRouter<AppState> {
    get(
        move |State(state): State<AppState>,
              uri: Uri,
              Path(path): Path<HashMap<String, String>>,
              RawQuery(raw): RawQuery| async move {
            let params = Params::parse(raw.as_deref());
            let q = match TagQuery::parse(&params, scope, path.get("key").cloned()) {
                Ok(q) => q,
                Err(_) => {
                    return match current_headers(&state).await {
                        Ok(headers) => listing_error(StatusCode::BAD_REQUEST, headers),
                        Err(error) => server_error("tags version", error),
                    }
                }
            };
            match tags_listing(&state, uri.path(), &params, &q).await {
                Ok(response) => response,
                Err(error) => server_error("tags", error),
            }
        },
    )
}

async fn tags_listing(
    state: &AppState,
    path: &str,
    params: &Params,
    q: &TagQuery,
) -> sqlx::Result<Response> {
    let library_id = request_library();
    let mut tx = store::listing_snapshot(state.store.on(request_holder())).await?;
    if let Some(key) = &q.collection {
        if !store::collection_exists(&mut tx, library_id, key).await? {
            return Ok(StatusCode::NOT_FOUND.into_response());
        }
    }
    let (rows, total) = store::tags(&mut tx, library_id, q, request_permissions().notes).await?;
    let version = store::current_version(&mut *tx, library_id).await?;
    tx.commit().await?;

    let origin = &state.config.public_url;
    let library_path = path.splitn(4, '/').take(3).collect::<Vec<_>>().join("/");
    let library_url = format!("{origin}{library_path}");
    let tags = rows
        .into_iter()
        .map(|row| {
            let tag = row.tag;
            let encoded =
                serde_urlencoded::to_string([("tag", &tag)]).expect("a string pair is encodable");
            let encoded = encoded["tag=".len()..].replace('*', "%2A");
            let mut response = serde_json::json!({
                "tag": tag,
                "links": {
                    "self": {
                        "href": format!("{library_url}/tags/{encoded}"),
                        "type": "application/json",
                    },
                    "alternate": state.config.link_bases().alternate(
                        &format!("{library_path}/tags?tag={encoded}")
                    ),
                },
                "meta": {
                    "type": row.tag_type,
                    "numItems": row.num_items,
                },
            });
            if q.items.is_none() {
                response["numItems"] = row.num_items.into();
            }
            response
        })
        .collect::<Vec<_>>();

    let mut headers = version_headers(version);
    headers.insert("total-results", header_value(&total.to_string()));
    if let Some(link) = link_header(
        &format!("{origin}{path}"),
        &q.link_params(params),
        q.start,
        q.limit,
        total,
    ) {
        headers.insert("link", header_value(&link));
    }
    Ok((headers, Json(tags)).into_response())
}

/// `DELETE /tags?tags=a || b` — remove tags library-wide under the version
/// guard: strip them from every item and record each in the deletion log. Tags
/// are not objects (no key), so they are addressed by name and split on the
/// Zotero ` || ` separator, with `\||` standing for a literal `||`. The sync
/// client sends `tags`; the public API documents `tag`, so accept either.
pub(crate) async fn tags_delete(
    State(state): State<AppState>,
    Extension(context): Extension<crate::domain::RequestContext>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let expected = match required_version_header(&headers) {
        Ok(v) => v,
        Err(rejection) => return rejection.into_response(),
    };
    let tags: Vec<String> = params
        .get("tags")
        .or_else(|| params.get("tag"))
        .map(|raw| {
            raw.split(" || ")
                .filter(|t| !t.is_empty())
                .map(|t| t.replace(r"\||", "||"))
                .collect()
        })
        .unwrap_or_default();
    match store::delete_tags(
        &state.store,
        store::MutationProof {
            access: request_access(),
            context: &context,
            config: &state.config,
        },
        &tags,
        Some(expected),
    )
    .await
    {
        Ok(store::Outcome::Done(version)) => versioned_no_content(version),
        Ok(store::Outcome::Conflict(current)) => conflict(current),
        Ok(store::Outcome::Denied) => StatusCode::FORBIDDEN.into_response(),
        Err(error) => server_error("tags delete", error),
    }
}
