use axum::{
    http::{header::WWW_AUTHENTICATE, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};

use super::web_session::session_proof;
use crate::domain::{Access, AccessToken, Caller, TokenKind};
use crate::http::headers::singleton;

pub(crate) fn presented_access(headers: &HeaderMap) -> Option<String> {
    let token = if headers.contains_key("zotero-api-key") {
        singleton(headers, "zotero-api-key")?
    } else {
        let (scheme, token) = singleton(headers, "authorization")?.split_once(' ')?;
        if !scheme.eq_ignore_ascii_case("bearer") {
            return None;
        }
        token.trim_start_matches(' ')
    };
    token.starts_with(Access::PREFIX).then(|| token.to_owned())
}

pub(crate) fn caller(
    headers: &HeaderMap,
    web_origin: &str,
    mutation: bool,
) -> Result<Caller, StatusCode> {
    match presented_access(headers) {
        Some(token) => AccessToken::parse(&token)
            .map(Caller::Login)
            .ok_or(StatusCode::UNAUTHORIZED),
        None => session_proof(headers, web_origin, mutation).map(Caller::Cookie),
    }
}

pub(crate) fn sealed(mut response: Response, access: bool) -> Response {
    if access && response.status() == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(
            WWW_AUTHENTICATE,
            HeaderValue::from_static(r#"Bearer error="invalid_token""#),
        );
    }
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}
