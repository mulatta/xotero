use axum::{
    http::{
        header::{CACHE_CONTROL, CONTENT_TYPE, WWW_AUTHENTICATE},
        HeaderMap, HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    Json,
};
use sha2::{Digest, Sha256};

use crate::domain::{Access, AccessToken, RequestContext, TokenKind};
use crate::error::Problem;
use crate::http::headers::singleton;
use crate::http::log::authenticated;
use crate::store::{self, Holder, Listing};
use crate::AppState;

pub(crate) const INVALID_TOKEN: &str = r#"Bearer error="invalid_token""#;

#[derive(Clone, Copy)]
pub(crate) enum Refused {
    Missing,
    Dead,
    Denied,
}

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        let challenged = |challenge| {
            (
                StatusCode::UNAUTHORIZED,
                [(CACHE_CONTROL, "no-store"), (WWW_AUTHENTICATE, challenge)],
            )
                .into_response()
        };
        match self {
            Self::Missing => challenged("Bearer"),
            Self::Dead => challenged(INVALID_TOKEN),
            Self::Denied => (
                StatusCode::FORBIDDEN,
                [(CACHE_CONTROL, "no-store")],
                Json(Problem::Denied),
            )
                .into_response(),
        }
    }
}

impl From<store::AdminDenial> for Refused {
    fn from(denial: store::AdminDenial) -> Self {
        match denial {
            store::AdminDenial::Unauthenticated => Self::Dead,
            store::AdminDenial::Unauthorized => Self::Denied,
        }
    }
}

pub(crate) enum Credential<'a> {
    Session(AccessToken),
    Key(&'a str),
}

pub(crate) fn presented(headers: &HeaderMap) -> Result<Credential<'_>, Refused> {
    if !headers.contains_key("authorization") {
        return Err(Refused::Missing);
    }
    let token = singleton(headers, "authorization")
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, token)| token.trim_start_matches(' '))
        .filter(|token| !token.is_empty() && token.bytes().all(|b| b.is_ascii_alphanumeric()))
        .ok_or(Refused::Dead)?;
    if token.starts_with(Access::PREFIX) {
        return AccessToken::parse(token)
            .map(Credential::Session)
            .ok_or(Refused::Dead);
    }
    Ok(Credential::Key(token))
}

type Live<T> = sqlx::Result<Result<T, Refused>>;

pub(crate) async fn live<'a>(
    state: &AppState,
    headers: &'a HeaderMap,
) -> Live<(Credential<'a>, RequestContext)> {
    let credential = match presented(headers) {
        Ok(credential) => credential,
        Err(refused) => return Ok(Err(refused)),
    };
    let context = match &credential {
        Credential::Session(token) => state
            .store
            .on(Holder::credential(token.as_str().as_bytes()))
            .run(async |conn| store::authenticate_access_token(conn, token).await)
            .await?
            .map(|(_, principal)| (principal, None)),
        Credential::Key(token) => state
            .store
            .on(Holder::credential(token.as_bytes()))
            .run(async |conn| store::use_api_key(conn, &digest(token)).await)
            .await?
            .map(|(key, principal)| (principal, Some(key))),
    };
    Ok(match context {
        Some((principal, api_key_id)) => {
            authenticated(principal.user_id);
            Ok((
                credential,
                RequestContext {
                    principal,
                    api_key_id,
                },
            ))
        }
        None => Err(Refused::Dead),
    })
}

pub(crate) async fn session(state: &AppState, headers: &HeaderMap) -> Live<AccessToken> {
    Ok(live(state, headers)
        .await?
        .and_then(|(credential, _)| match credential {
            Credential::Session(token) => Ok(token),
            Credential::Key(_) => Err(Refused::Denied),
        }))
}

pub(crate) async fn key<'a>(state: &AppState, headers: &'a HeaderMap) -> Live<&'a str> {
    Ok(live(state, headers)
        .await?
        .and_then(|(credential, _)| match credential {
            Credential::Key(token) => Ok(token),
            Credential::Session(_) => Err(Refused::Denied),
        }))
}

pub(crate) fn digest(key: &str) -> [u8; 32] {
    Sha256::digest(key.as_bytes()).into()
}

pub(crate) fn holder(headers: &HeaderMap) -> Holder {
    let token = singleton(headers, "authorization")
        .and_then(|value| value.split_once(' '))
        .map(|(_, token)| token.trim_start_matches(' '));
    token.map_or(Holder::Anonymous, |token| {
        Holder::credential(token.as_bytes())
    })
}

pub(crate) fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) fn listed(listing: Listing) -> Response {
    match listing.into_text() {
        Some(text) => ([(CONTENT_TYPE, "application/json")], text).into_response(),
        None => StatusCode::INSUFFICIENT_STORAGE.into_response(),
    }
}
