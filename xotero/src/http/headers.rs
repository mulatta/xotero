use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use serde_json::Value;

use crate::{http::access::request_library, store, AppState};

pub(crate) fn singleton<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok().filter(|v| !v.is_empty())?;
    values.next().is_none().then_some(value)
}

pub(crate) struct VerifiedIdentity<'a> {
    pub(crate) issuer: &'a str,
    pub(crate) subject: &'a str,
}

pub(crate) fn verified_identity(
    headers: &HeaderMap,
    peer: SocketAddr,
    trusted_proxy_ip: Option<IpAddr>,
) -> Option<VerifiedIdentity<'_>> {
    if peer.ip() != trusted_proxy_ip? {
        return None;
    }
    Some(VerifiedIdentity {
        issuer: singleton(headers, "x-xotero-oidc-issuer")?,
        subject: singleton(headers, "x-xotero-oidc-subject")?,
    })
}

pub(crate) fn version_headers(version: i64) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "last-modified-version",
        version.to_string().parse().unwrap(),
    );
    headers
}

pub(crate) fn versioned_no_content(version: i64) -> Response {
    (StatusCode::NO_CONTENT, version_headers(version)).into_response()
}

pub(crate) fn versioned_json(version: i64, value: impl Serialize) -> Response {
    (version_headers(version), Json(value)).into_response()
}

pub(crate) async fn current_headers(state: &AppState) -> sqlx::Result<HeaderMap> {
    Ok(version_headers(
        store::current_version(&state.pool, request_library()).await?,
    ))
}

pub(crate) fn if_modified_since(headers: &HeaderMap) -> Option<i64> {
    headers
        .get("if-modified-since-version")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
}

pub(crate) fn header_value(text: &str) -> axum::http::HeaderValue {
    text.parse()
        .unwrap_or_else(|_| axum::http::HeaderValue::from_static(""))
}

const INVALID_VERSION_HEADER: &str = "Invalid If-Unmodified-Since-Version";

fn if_unmodified(headers: &HeaderMap) -> Result<Option<i64>, &'static str> {
    headers
        .get("if-unmodified-since-version")
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|s| s.parse().ok())
                .ok_or(INVALID_VERSION_HEADER)
        })
        .transpose()
}

pub(crate) fn required_version_header(
    headers: &HeaderMap,
) -> Result<i64, (StatusCode, &'static str)> {
    if_unmodified(headers)
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?
        .ok_or((
            StatusCode::PRECONDITION_REQUIRED,
            "If-Unmodified-Since-Version required",
        ))
}

pub(crate) fn object_precondition(
    headers: &HeaderMap,
    body_version: Option<&Value>,
) -> Result<Option<i64>, &'static str> {
    let header = optional_version_header(headers)?;
    let body = body_version.map(json_version).transpose()?;
    if let (Some(header), Some(body)) = (header, body) {
        if header != body {
            return Err("If-Unmodified-Since-Version and JSON version disagree");
        }
    }
    Ok(header.or(body))
}

pub(crate) fn optional_version_header(headers: &HeaderMap) -> Result<Option<i64>, &'static str> {
    let version = if_unmodified(headers)?;
    if version.is_some_and(|version| version < 0) {
        return Err(INVALID_VERSION_HEADER);
    }
    Ok(version)
}

pub(crate) fn json_version(value: &Value) -> Result<i64, &'static str> {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|version| *version >= 0)
        .ok_or("Invalid JSON version")
}

pub(crate) fn conflict(current: i64) -> Response {
    (StatusCode::PRECONDITION_FAILED, version_headers(current)).into_response()
}

/// The `since` read cursor (defaults to 0, the initial pull).
pub(crate) fn since_of(params: &HashMap<String, String>) -> i64 {
    params
        .get("since")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// Zotero CSV query params (`itemKey=A,B`, `tag=x,y`) with empty parts ignored.
pub(crate) fn csv_of(params: &HashMap<String, String>, key: &str) -> Vec<String> {
    params
        .get(key)
        .map(|s| {
            s.split(',')
                .filter(|v| !v.is_empty())
                .map(|v| v.to_string())
                .collect()
        })
        .unwrap_or_default()
}

/// Upstream `buildLinks`/`buildLinkHeader` for a listing page at `base` (the
/// public URL plus path). `params` are the sorted non-default parameters
/// without `start`. `alternate` is never emitted: it names the zotero.org
/// website, which xotero does not have. `None` when no link applies.
pub(crate) fn link_header(
    base: &str,
    params: &[(String, String)],
    start: i64,
    limit: i64,
    total: i64,
) -> Option<String> {
    // Upstream drops a non-positive start from every link URL.
    let url = |start: i64| {
        let mut pairs = params.to_vec();
        if start > 0 {
            pairs.push(("start".into(), start.to_string()));
            pairs.sort_by(|a, b| a.0.cmp(&b.0));
        }
        if pairs.is_empty() {
            return base.to_string();
        }
        format!(
            "{base}?{}",
            serde_urlencoded::to_string(&pairs).unwrap_or_default()
        )
    };
    let this = url(start);
    let mut parts = Vec::new();
    let first = url(0);
    if first != this {
        parts.push(format!("<{first}>; rel=\"first\""));
    }
    if start > 0 {
        parts.push(format!("<{}>; rel=\"prev\"", url(start - limit)));
    }
    if (start > 0 || limit < total) && limit != 0 {
        if start.saturating_add(limit) < total {
            parts.push(format!("<{}>; rel=\"next\"", url(start + limit)));
        }
        let last_start = if start >= total || total % limit == 0 {
            total - limit
        } else {
            total - total % limit
        };
        let last = url(last_start);
        if last != this {
            parts.push(format!("<{last}>; rel=\"last\""));
        }
    }
    (!parts.is_empty()).then(|| parts.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "B/users/101/items";

    #[tokio::test]
    async fn versioned_no_content_returns_only_the_version_header() {
        let response = versioned_no_content(18);
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(response.headers().len(), 1);
        assert_eq!(response.headers()["last-modified-version"], "18");
        let body = axum::body::to_bytes(response.into_body(), 0).await.unwrap();
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn versioned_json_preserves_the_json_body_and_headers() {
        let response = versioned_json(18, serde_json::json!({"ITEMABC2": 17}));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["last-modified-version"], "18");
        assert_eq!(response.headers()["content-type"], "application/json");
        let body = axum::body::to_bytes(response.into_body(), 64)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), br#"{"ITEMABC2":17}"#);
    }

    #[tokio::test]
    async fn missing_malformed_and_stale_versions_have_distinct_responses() {
        let response = required_version_header(&HeaderMap::new())
            .expect_err("required precondition")
            .into_response();
        assert_eq!(response.status(), StatusCode::PRECONDITION_REQUIRED);
        assert!(!response.headers().contains_key("last-modified-version"));
        assert_eq!(
            response.headers()["content-type"],
            "text/plain; charset=utf-8"
        );
        let body = axum::body::to_bytes(response.into_body(), 64)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"If-Unmodified-Since-Version required");

        let mut headers = HeaderMap::new();
        headers.insert("if-unmodified-since-version", header_value("invalid"));
        let response = required_version_header(&headers)
            .expect_err("malformed precondition")
            .into_response();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(!response.headers().contains_key("last-modified-version"));
        let body = axum::body::to_bytes(response.into_body(), 64)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"Invalid If-Unmodified-Since-Version");

        let response = conflict(18);
        assert_eq!(response.status(), StatusCode::PRECONDITION_FAILED);
        assert_eq!(response.headers()["last-modified-version"], "18");
        assert!(!response.headers().contains_key("content-type"));
        let body = axum::body::to_bytes(response.into_body(), 0).await.unwrap();
        assert!(body.is_empty());
    }

    #[test]
    fn object_preconditions_validate_both_version_sources() {
        let cases = [
            (None, None, Ok(None)),
            (Some("0"), None, Ok(Some(0))),
            (None, Some(serde_json::json!(0)), Ok(Some(0))),
            (Some("3"), Some(serde_json::json!("3")), Ok(Some(3))),
            (
                Some("3"),
                Some(serde_json::json!(4)),
                Err("If-Unmodified-Since-Version and JSON version disagree"),
            ),
            (
                Some("-1"),
                Some(serde_json::json!(3)),
                Err("Invalid If-Unmodified-Since-Version"),
            ),
            (
                Some("3"),
                Some(serde_json::json!(null)),
                Err("Invalid JSON version"),
            ),
        ];
        for (header, body, expected) in cases {
            let mut headers = HeaderMap::new();
            if let Some(value) = header {
                headers.insert("if-unmodified-since-version", header_value(value));
            }
            assert_eq!(object_precondition(&headers, body.as_ref()), expected);
        }
    }

    fn params(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn link_first_page_has_next_and_last() {
        assert_eq!(
            link_header(BASE, &params(&[("sort", "title")]), 0, 25, 28).as_deref(),
            Some("<B/users/101/items?sort=title&start=25>; rel=\"next\", <B/users/101/items?sort=title&start=25>; rel=\"last\"")
        );
        assert_eq!(
            link_header(BASE, &params(&[("format", "keys"), ("limit", "25"), ("sort", "title")]), 0, 25, 28).as_deref(),
            Some("<B/users/101/items?format=keys&limit=25&sort=title&start=25>; rel=\"next\", <B/users/101/items?format=keys&limit=25&sort=title&start=25>; rel=\"last\"")
        );
    }

    #[test]
    fn link_last_page_has_first_and_prev() {
        assert_eq!(
            link_header(BASE, &params(&[("sort", "date")]), 25, 25, 28).as_deref(),
            Some("<B/users/101/items?sort=date>; rel=\"first\", <B/users/101/items?sort=date>; rel=\"prev\"")
        );
    }

    #[test]
    fn link_single_page_and_unlimited_are_empty() {
        assert_eq!(link_header(BASE, &[], 0, 25, 3), None);
        assert_eq!(link_header(BASE, &[], 0, 0, 28), None);
        assert_eq!(link_header(BASE, &[], 0, 25, 0), None);
    }

    #[test]
    fn link_edge_cases() {
        assert_eq!(
            link_header(BASE, &[], 0, 25, 50).as_deref(),
            Some("<B/users/101/items?start=25>; rel=\"next\", <B/users/101/items?start=25>; rel=\"last\"")
        );
        assert_eq!(
            link_header(BASE, &[], 100, 25, 28).as_deref(),
            Some("<B/users/101/items>; rel=\"first\", <B/users/101/items?start=75>; rel=\"prev\", <B/users/101/items?start=3>; rel=\"last\"")
        );
        assert_eq!(
            link_header(BASE, &[], 10, 0, 28).as_deref(),
            Some("<B/users/101/items>; rel=\"first\", <B/users/101/items?start=10>; rel=\"prev\"")
        );
        assert_eq!(
            link_header(BASE, &params(&[("q", "a b"), ("tag", "x")]), 0, 1, 2).as_deref(),
            Some("<B/users/101/items?q=a+b&start=1&tag=x>; rel=\"next\", <B/users/101/items?q=a+b&start=1&tag=x>; rel=\"last\"")
        );
    }
}
