use axum::{
    http::{header::WWW_AUTHENTICATE, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};

use crate::domain::{Access, AccessToken, TokenKind};
use crate::http::headers::singleton;
use crate::store::Holder;

pub(crate) fn presented_bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = singleton(headers, "authorization")?.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then(|| token.trim_start_matches(' '))
}

pub(crate) fn presented_access(headers: &HeaderMap) -> Option<String> {
    presented_bearer(headers)
        .filter(|token| token.starts_with(Access::PREFIX))
        .map(str::to_owned)
}

pub(crate) fn holder(headers: &HeaderMap) -> Holder {
    let token = singleton(headers, "authorization")
        .and_then(|value| value.split_once(' '))
        .map(|(_, token)| token.trim_start_matches(' '));
    token.map_or(Holder::Anonymous, |token| {
        Holder::credential(token.as_bytes())
    })
}

pub(crate) fn caller(headers: &HeaderMap) -> Result<AccessToken, StatusCode> {
    presented_access(headers)
        .and_then(|token| AccessToken::parse(&token))
        .ok_or(StatusCode::UNAUTHORIZED)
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
