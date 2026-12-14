use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::{
    body::{Body, Bytes, HttpBody},
    extract::{Request, State},
    http::{
        header::{AUTHORIZATION, CACHE_CONTROL, RETRY_AFTER, WWW_AUTHENTICATE},
        HeaderMap, HeaderValue, Method, StatusCode,
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::domain::{
    Access, AccessToken, LibraryAccess, Permissions, RequestContext, RequestCredential, TokenKind,
};
use crate::error::{database_failure, server_error};
use crate::handlers::account::{PASSWORD_PATH, SESSIONS_PATH};
use crate::handlers::auth::{ACCEPT_PATH, LOGIN_PATH, LOGOUT_PATH, REFRESH_PATH, TOKEN_PATH};
use crate::handlers::pages::{
    ACCEPT_SCRIPT_PATH, ACCOUNT_PATH, ACCOUNT_SCRIPT_PATH, AUTHORIZE_PATH, STYLE_PATH,
};
use crate::handlers::web_session;
use crate::http::access::{request_access_scope, request_library};
use crate::http::headers::{if_modified_since, version_headers};
use crate::http::validation::{
    is_attachment_permission_path, is_group_discovery_path, is_public_metadata_path,
    path_group_data_id, path_user_id, request_log_path,
};
use crate::{store, AppState};

pub(crate) const MAX_BODY: usize = 256 * 1024 * 1024;
const MAX_PUBLIC_BODY: usize = 1024 * 1024;
const INVALID_API_KEY: (StatusCode, &str) = (StatusCode::FORBIDDEN, "invalid API key");

// Admission precedes collection and spawning. The blocking job owns the permit:
// dropping its requesting future cannot admit another decoder while it runs.
static DECODERS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(4)));

const BODY_BUDGET_WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq)]
pub(crate) enum BodyError {
    Rejected(StatusCode),
    Busy,
}

impl From<StatusCode> for BodyError {
    fn from(status: StatusCode) -> Self {
        Self::Rejected(status)
    }
}

impl IntoResponse for BodyError {
    fn into_response(self) -> Response {
        match self {
            Self::Rejected(status) => status.into_response(),
            Self::Busy => (StatusCode::SERVICE_UNAVAILABLE, [(RETRY_AFTER, "1")]).into_response(),
        }
    }
}

struct Reservation {
    budget: Arc<Semaphore>,
    permit: Option<OwnedSemaphorePermit>,
}

impl Reservation {
    fn new(budget: Arc<Semaphore>) -> Self {
        Self {
            budget,
            permit: None,
        }
    }

    async fn cover(&mut self, bytes: usize) -> Result<(), BodyError> {
        let held = self
            .permit
            .as_ref()
            .map_or(0, |permit| permit.num_permits());
        let Some(missing) = bytes.checked_sub(held).filter(|missing| *missing > 0) else {
            return Ok(());
        };
        let missing = u32::try_from(missing).map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
        let more = tokio::time::timeout(
            BODY_BUDGET_WAIT,
            Arc::clone(&self.budget).acquire_many_owned(missing),
        )
        .await
        .map_err(|_| {
            tracing::warn!(bytes, "request body budget exhausted");
            BodyError::Busy
        })?
        .map_err(|error| {
            tracing::error!(%error, "body budget admission failed");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
        match &mut self.permit {
            Some(permit) => permit.merge(more),
            None => self.permit = Some(more),
        }
        Ok(())
    }

    fn hold(self, bytes: Vec<u8>) -> Bytes {
        Bytes::from_owner(Reserved {
            bytes,
            _permit: self.permit,
        })
    }
}

struct Reserved {
    bytes: Vec<u8>,
    _permit: Option<OwnedSemaphorePermit>,
}

impl AsRef<[u8]> for Reserved {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

fn grown_capacity(
    len: usize,
    capacity: usize,
    more: usize,
    ceiling: usize,
) -> Result<Option<usize>, StatusCode> {
    let needed = len + more;
    if needed > ceiling {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    Ok((needed > capacity).then(|| (needed * 2).min(ceiling)))
}

pub(crate) async fn buffered_body(
    budget: &Arc<Semaphore>,
    mut body: Body,
    headers: &HeaderMap,
    limit: usize,
) -> Result<Bytes, BodyError> {
    let gzip = match headers.get("content-encoding") {
        None => false,
        Some(value) if value.as_bytes().eq_ignore_ascii_case(b"gzip") => true,
        Some(value) if value.as_bytes().eq_ignore_ascii_case(b"identity") => false,
        Some(_) => return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE.into()),
    };
    let permit = if gzip {
        Some(
            Arc::clone(&DECODERS)
                .acquire_owned()
                .await
                .map_err(|error| {
                    tracing::error!(%error, "decoder admission failed");
                    StatusCode::INTERNAL_SERVER_ERROR
                })?,
        )
    } else {
        None
    };
    let ceiling = match body.size_hint().exact() {
        Some(declared) => usize::try_from(declared)
            .ok()
            .filter(|declared| *declared <= limit)
            .ok_or(StatusCode::PAYLOAD_TOO_LARGE)?,
        None => limit,
    };
    let mut reservation = Reservation::new(Arc::clone(budget));
    let mut raw = Vec::new();
    while let Some(frame) = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        let frame = frame.map_err(|_| StatusCode::BAD_REQUEST)?;
        if let Ok(data) = frame.into_data() {
            if let Some(capacity) = grown_capacity(raw.len(), raw.capacity(), data.len(), ceiling)?
            {
                reservation.cover(capacity).await?;
                raw.reserve_exact(capacity - raw.len());
            }
            raw.extend_from_slice(&data);
        }
    }
    let raw = reservation.hold(raw);
    let Some(permit) = permit else {
        return Ok(raw);
    };
    spawn_decoder(std::io::Cursor::new(raw), limit, permit, Arc::clone(budget)).await
}

async fn spawn_decoder(
    raw: impl Read + Send + 'static,
    limit: usize,
    permit: OwnedSemaphorePermit,
    budget: Arc<Semaphore>,
) -> Result<Bytes, BodyError> {
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let mut reservation = Reservation::new(budget);
        let decoded = decode_gzip(raw, limit, |capacity| {
            runtime.block_on(reservation.cover(capacity))
        })?;
        Ok(reservation.hold(decoded))
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "request decoder failed");
        StatusCode::INTERNAL_SERVER_ERROR
    })?
}

fn decode_gzip(
    raw: impl Read,
    limit: usize,
    mut cover: impl FnMut(usize) -> Result<(), BodyError>,
) -> Result<Vec<u8>, BodyError> {
    // MultiGzDecoder validates every member and its trailer; reading through EOF
    // checks an exact boundary, and output past the limit fails without truncation.
    let mut decoder = flate2::read::MultiGzDecoder::new(raw);
    let mut chunk = vec![0; 64 * 1024];
    let mut out = Vec::new();
    loop {
        let count = match decoder.read(&mut chunk) {
            Ok(0) => return Ok(out),
            Ok(count) => count,
            Err(_) => return Err(StatusCode::BAD_REQUEST.into()),
        };
        if let Some(capacity) = grown_capacity(out.len(), out.capacity(), count, limit)? {
            cover(capacity)?;
            out.reserve_exact(capacity - out.len());
        }
        out.extend_from_slice(&chunk[..count]);
    }
}

enum Presented<'a> {
    ApiKey {
        token: &'a str,
        allow_recovery: bool,
    },
    Session(&'a str),
}

impl<'a> Presented<'a> {
    fn new(token: &'a str, allow_recovery: bool) -> Self {
        if token.starts_with(Access::PREFIX) {
            Self::Session(token)
        } else {
            Self::ApiKey {
                token,
                allow_recovery,
            }
        }
    }
}

fn request_credential(
    headers: &HeaderMap,
) -> Result<Option<Presented<'_>>, (StatusCode, &'static str)> {
    const BEARER: &[u8] = b"bearer";

    let zotero_key = headers.get("zotero-api-key");
    if let Some(value) = zotero_key.filter(|value| !value.is_empty()) {
        let token = value.to_str().map_err(|_| INVALID_API_KEY)?;
        return Ok(Some(Presented::new(token, true)));
    }

    let bearer = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.as_bytes().split_at_checked(BEARER.len()))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case(BEARER));
    let Some((_, value)) = bearer else {
        return if zotero_key.is_some() {
            Err(INVALID_API_KEY)
        } else {
            Ok(None)
        };
    };
    let token = std::str::from_utf8(value)
        .ok()
        .and_then(|value| value.strip_prefix(' '))
        .map(|token| token.trim_start_matches(' '))
        .filter(|token| !token.is_empty() && token.bytes().all(|b| b.is_ascii_alphanumeric()))
        .ok_or((
            StatusCode::BAD_REQUEST,
            "Invalid Authorization header format",
        ))?;
    Ok(Some(Presented::new(token, false)))
}

enum Refusal {
    ApiKey,
    AccessToken,
    Database(&'static str, sqlx::Error),
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::ApiKey => INVALID_API_KEY.into_response(),
            Self::AccessToken => (
                StatusCode::UNAUTHORIZED,
                [(WWW_AUTHENTICATE, r#"Bearer error="invalid_token""#)],
                "invalid access token",
            )
                .into_response(),
            Self::Database(operation, error) => server_error(operation, error),
        }
    }
}

async fn authenticate_request(
    state: &AppState,
    presented: Presented<'_>,
) -> Result<RequestContext, Refusal> {
    let (token, allow_recovery) = match presented {
        Presented::Session(token) => {
            let token = AccessToken::parse(token).ok_or(Refusal::AccessToken)?;
            return match store::authenticate_access_token(&state.pool, &token).await {
                Ok(Some((session, principal))) => Ok(RequestContext {
                    credential: RequestCredential::Session(session),
                    principal,
                    permissions: Permissions::FULL,
                    api_key_id: None,
                }),
                Ok(None) => Err(Refusal::AccessToken),
                Err(error) => Err(Refusal::Database("session authentication", error)),
            };
        }
        Presented::ApiKey {
            token,
            allow_recovery,
        } => (token, allow_recovery),
    };
    let digest = Sha256::digest(token.as_bytes());
    let recovery_grant = if allow_recovery {
        state.config.recovery_grant(&digest)
    } else {
        None
    };
    let context = if let Some((owner, permissions)) = recovery_grant {
        store::recovery_principal(&state.pool, owner)
            .await
            .map(|principal| {
                principal.map(|principal| RequestContext {
                    credential: RequestCredential::ApiKey(token.to_owned()),
                    principal,
                    permissions,
                    api_key_id: None,
                })
            })
    } else {
        store::authenticate_api_key(&state.pool, digest.as_slice())
            .await
            .map(|found| {
                found.map(|(api_key_id, principal, permissions)| RequestContext {
                    credential: RequestCredential::ApiKey(token.to_owned()),
                    principal,
                    permissions,
                    api_key_id: Some(api_key_id),
                })
            })
    };
    match context {
        Ok(Some(context)) => Ok(context),
        Ok(None) => Err(Refusal::ApiKey),
        Err(error) => Err(Refusal::Database("API key authentication", error)),
    }
}

enum LibraryAccessError {
    Missing,
    Denied(&'static str),
    Database(sqlx::Error),
}

impl IntoResponse for LibraryAccessError {
    fn into_response(self) -> Response {
        match self {
            Self::Missing => StatusCode::NOT_FOUND.into_response(),
            Self::Denied(message) => (StatusCode::FORBIDDEN, message).into_response(),
            Self::Database(error) => server_error("resolve group library", error),
        }
    }
}

pub(crate) fn personal_library_access(context: &RequestContext) -> Option<LibraryAccess> {
    context.permissions.library.then_some(LibraryAccess {
        library_id: context.principal.library_id,
        group_id: None,
        permissions: context.permissions,
        is_admin: true,
        file_write: context.permissions.write && context.permissions.files,
    })
}

async fn library_access(
    state: &AppState,
    path: &str,
    context: &RequestContext,
) -> Result<Option<LibraryAccess>, LibraryAccessError> {
    let is_group_discovery = is_group_discovery_path(path);
    match path_user_id(path) {
        Ok(Some(path_user_id)) if path_user_id == context.principal.user_id.get() => {}
        Ok(Some(_)) if is_group_discovery => {}
        Ok(Some(_)) => return Err(LibraryAccessError::Denied("user access denied")),
        Err(()) => return Err(LibraryAccessError::Missing),
        Ok(None) => {}
    }
    let group_id = match path_group_data_id(path) {
        Ok(group_id) => group_id,
        Err(()) => return Err(LibraryAccessError::Missing),
    };
    let access = if let Some(group_id) = group_id {
        match store::resolve_group_library(
            &state.pool,
            group_id,
            context.principal.user_id,
            context.api_key_id,
            context.api_key_id.is_none().then_some(context.permissions),
        )
        .await
        {
            Ok(store::GroupLibraryResolution::Allowed(access)) => Some(access),
            Ok(store::GroupLibraryResolution::Denied) => {
                return Err(LibraryAccessError::Denied("group access denied"));
            }
            Ok(store::GroupLibraryResolution::Missing) => {
                return Err(LibraryAccessError::Missing);
            }
            Err(error) => return Err(LibraryAccessError::Database(error)),
        }
    } else if path != "/keys/current" && !is_group_discovery {
        Some(
            personal_library_access(context)
                .ok_or(LibraryAccessError::Denied("library access denied"))?,
        )
    } else {
        None
    };
    let is_attachment_path = is_attachment_permission_path(path);
    if is_attachment_path && access.is_some_and(|access| !access.permissions.files) {
        return Err(LibraryAccessError::Denied("file access denied"));
    }
    Ok(access)
}

pub(crate) async fn not_modified(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let Some(since) = if_modified_since(request.headers()) else {
        return next.run(request).await;
    };
    match store::current_version(&state.pool, request_library()).await {
        Ok(current) if current <= since => {
            (StatusCode::NOT_MODIFIED, version_headers(current)).into_response()
        }
        Ok(_) => next.run(request).await,
        Err(error) => server_error("library version", error),
    }
}

pub(crate) async fn web_read(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let method = request.method();
    let path = request.uri().path();
    tracing::info!(%method, path, "web read");
    if !matches!(*method, Method::GET | Method::HEAD) {
        return next.run(request).await;
    }
    let proof = match web_session::session_proof(request.headers(), &state.config.web_origin, false)
    {
        Ok(proof) => Arc::new(proof),
        Err(status) => return status.into_response(),
    };
    let context = match store::authenticate_web_read(&state.pool, proof).await {
        Ok(Some((context, _))) => context,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(error) => return database_failure(&error, web_session::failure),
    };
    let access = if is_public_metadata_path(path) || path == web_session::WEB_CONFIG_PATH {
        None
    } else {
        match library_access(&state, path, &context).await {
            Ok(access) => access.map(|mut access| {
                access.permissions.write = false;
                access.file_write = false;
                access
            }),
            Err(error) => return error.into_response(),
        }
    };
    request.extensions_mut().insert(context);
    match access {
        Some(access) => request_access_scope(access, next.run(request)).await,
        None => next.run(request).await,
    }
}

pub(crate) async fn web_write(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let (mut parts, body) = request.into_parts();
    tracing::info!(method = %parts.method, path = parts.uri.path(), "web write");
    let proof = match web_session::session_proof(&parts.headers, &state.config.web_origin, true) {
        Ok(proof) => Arc::new(proof),
        Err(status) => return status.into_response(),
    };
    let context = match store::authenticate_web_read(&state.pool, proof).await {
        Ok(Some((context, true))) => context,
        Ok(Some((_, false))) => return StatusCode::FORBIDDEN.into_response(),
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(error) => return database_failure(&error, web_session::failure),
    };
    let access = match library_access(&state, parts.uri.path(), &context).await {
        Ok(Some(access)) if access.permissions.write => access,
        Ok(_) => return StatusCode::FORBIDDEN.into_response(),
        Err(error) => return error.into_response(),
    };
    let body = if parts.method == Method::PATCH && is_attachment_permission_path(parts.uri.path()) {
        body
    } else {
        let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, MAX_BODY).await
        {
            Ok(bytes) => bytes,
            Err(error) => return error.into_response(),
        };
        parts.headers.remove("content-encoding");
        parts.headers.remove("content-length");
        Body::from(bytes)
    };
    parts.extensions.insert(context);
    request_access_scope(access, next.run(Request::from_parts(parts, body))).await
}

/// Decode gzip write bodies, log safe routing metadata, and reject anything
/// without the configured key except bootstrap endpoints. Query strings, form
/// values, and content never enter logs because they can hold capability tokens
/// and private library data.
/// Unmatched paths skip the auth layer, so log them here.
pub(crate) async fn not_found(method: axum::http::Method, uri: axum::http::Uri) -> Response {
    tracing::info!(%method, path = %request_log_path(uri.path()), "request");
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

pub(crate) async fn log_and_auth(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string()
    };
    let method = parts.method.clone();
    let path = parts.uri.path().to_owned();
    let log_path = request_log_path(&path).to_owned();
    tracing::info!(
        %method,
        path = %log_path,
        api_version = %header("zotero-api-version"),
        if_unmod = %header("if-unmodified-since-version"),
        "request"
    );
    // These handlers use request parts only. Dispatch before any body polling;
    // Origin, browser binding, claims and CSRF are checked at their boundary.
    if (path == "/xotero/web/session"
        && matches!(method, axum::http::Method::GET | axum::http::Method::POST))
        || (path == "/xotero/web/session/logout" && method == axum::http::Method::POST)
    {
        return next.run(Request::from_parts(parts, body)).await;
    }
    // Admin handlers own the distinct live-session boundary and must see the
    // unpolled body. A data key cannot authorize these routes.
    if path.starts_with("/xotero/admin/")
        || path == "/xotero/groups"
        || path.starts_with("/xotero/groups/")
        || path == "/xotero/me/keys"
        || path.starts_with("/xotero/me/keys/")
        || path == SESSIONS_PATH
        || path
            .strip_prefix(SESSIONS_PATH)
            .is_some_and(|rest| rest.starts_with('/'))
        || path == PASSWORD_PATH
        || (path == "/keys/current" && method == axum::http::Method::DELETE)
    {
        return next.run(Request::from_parts(parts, body)).await;
    }

    let mut selected_access = None;
    let segments: Vec<_> = path.split('/').collect();
    let is_public_metadata = is_public_metadata_path(&path)
        && matches!(method, axum::http::Method::GET | axum::http::Method::HEAD);
    let is_bootstrap = is_public_metadata
        || (path == "/login"
            && matches!(
                method,
                axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::POST
            ))
        || (path == "/keys/sessions" && method == axum::http::Method::POST)
        || (matches!(
            path.as_str(),
            LOGIN_PATH | REFRESH_PATH | LOGOUT_PATH | ACCEPT_PATH | AUTHORIZE_PATH | TOKEN_PATH
        ) && method == axum::http::Method::POST)
        || (matches!(
            path.as_str(),
            AUTHORIZE_PATH
                | ACCEPT_PATH
                | STYLE_PATH
                | ACCEPT_SCRIPT_PATH
                | ACCOUNT_PATH
                | ACCOUNT_SCRIPT_PATH
        ) && matches!(method, axum::http::Method::GET | axum::http::Method::HEAD))
        || (matches!(segments.as_slice(), ["", "keys", "sessions", token] if !token.is_empty())
            && matches!(
                method,
                axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::DELETE
            ));
    let context = if !is_bootstrap || is_public_metadata {
        match request_credential(&parts.headers) {
            Ok(Some(presented)) => match authenticate_request(&state, presented).await {
                Ok(context) => Some(context),
                Err(refusal) => return refusal.into_response(),
            },
            Ok(None) if is_public_metadata => None,
            Ok(None) => return INVALID_API_KEY.into_response(),
            Err(error) => return error.into_response(),
        }
    } else {
        None
    };
    let session = !is_public_metadata
        && context
            .as_ref()
            .is_some_and(|context| matches!(context.credential, RequestCredential::Session(_)));
    let private = |mut response: Response| {
        if session {
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
        response
    };
    if let Some(context) = context.filter(|_| !is_public_metadata) {
        let access = match library_access(&state, &path, &context).await {
            Ok(access) => access,
            Err(error) => return private(error.into_response()),
        };
        let is_attachment_path = is_attachment_permission_path(&path);
        let mutating = matches!(
            parts.method,
            axum::http::Method::POST
                | axum::http::Method::PUT
                | axum::http::Method::PATCH
                | axum::http::Method::DELETE
        );
        if mutating && is_attachment_path && access.is_some_and(|access| !access.file_write) {
            return private((StatusCode::FORBIDDEN, "file editing denied").into_response());
        }
        if mutating && access.is_some_and(|access| !access.permissions.write) {
            return private((StatusCode::FORBIDDEN, "Write access denied").into_response());
        }
        selected_access = access;
        parts.extensions.insert(context);
    }

    let body = if method == axum::http::Method::PATCH && is_attachment_permission_path(&path) {
        body
    } else {
        let limit = if is_bootstrap {
            MAX_PUBLIC_BODY
        } else {
            MAX_BODY
        };
        let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, limit).await {
            Ok(bytes) => bytes,
            Err(error) => return private(error.into_response()),
        };
        parts.headers.remove("content-encoding");
        parts.headers.remove("content-length");
        Body::from(bytes)
    };
    let request = Request::from_parts(parts, body);
    let response = match selected_access {
        Some(access) => request_access_scope(access, next.run(request)).await,
        None => next.run(request).await,
    };
    let status = response.status();
    if status.is_client_error() || status.is_server_error() {
        tracing::warn!(
            %method,
            path = %log_path,
            status = status.as_u16(),
            "response error"
        );
    }
    private(response)
}

#[cfg(test)]
mod decoding_tests {
    use super::*;
    use std::io::Write;
    use tokio::sync::oneshot;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    fn decode(raw: &[u8], limit: usize) -> Result<Vec<u8>, BodyError> {
        decode_gzip(raw, limit, |_| Ok(()))
    }

    fn unbounded() -> Arc<Semaphore> {
        Arc::new(Semaphore::new(Semaphore::MAX_PERMITS))
    }

    #[test]
    fn exact_decoded_limit_validates_trailer() {
        let raw = gzip(&[b'x'; 64]);
        assert_eq!(decode(&raw, 64).unwrap().len(), 64);
        assert_eq!(decode(&raw, 63), Err(StatusCode::PAYLOAD_TOO_LARGE.into()));
        let mut corrupt = raw.clone();
        let trailer = corrupt.len() - 8;
        corrupt[trailer] ^= 1;
        assert_eq!(decode(&corrupt, 64), Err(StatusCode::BAD_REQUEST.into()));
        assert_eq!(
            decode(&raw[..raw.len() - 1], 64),
            Err(StatusCode::BAD_REQUEST.into())
        );
    }

    #[test]
    fn concatenated_members_share_decoded_bound() {
        let mut raw = gzip(b"first");
        raw.extend(gzip(b"second"));
        assert_eq!(decode(&raw, 11).unwrap(), b"firstsecond");
        assert_eq!(decode(&raw, 10), Err(StatusCode::PAYLOAD_TOO_LARGE.into()));
        raw.extend(b"garbage");
        assert_eq!(decode(&raw, 64), Err(StatusCode::BAD_REQUEST.into()));
    }

    #[tokio::test]
    async fn encoded_limit_distinguishes_boundary_from_overflow() {
        let headers = HeaderMap::new();
        assert_eq!(
            buffered_body(&unbounded(), Body::from(vec![b'x'; 64]), &headers, 64)
                .await
                .unwrap()
                .len(),
            64
        );
        assert_eq!(
            buffered_body(&unbounded(), Body::from(vec![b'x'; 65]), &headers, 64)
                .await
                .unwrap_err(),
            StatusCode::PAYLOAD_TOO_LARGE.into()
        );
    }

    #[tokio::test]
    async fn decoded_bytes_hold_the_budget_until_dropped() {
        let raw = gzip(&[b'x'; 4096]);
        let mut headers = HeaderMap::new();
        headers.insert("content-encoding", "gzip".parse().unwrap());
        let budget = Arc::new(Semaphore::new(raw.len() + 4096));
        let decoded = buffered_body(&budget, Body::from(raw.clone()), &headers, 4096)
            .await
            .unwrap();
        assert_eq!(decoded.len(), 4096);
        assert_eq!(budget.available_permits(), raw.len());
        drop(decoded);
        assert_eq!(budget.available_permits(), raw.len() + 4096);

        let total = raw.len() + 4095;
        let short = Arc::new(Semaphore::new(total));
        assert_eq!(
            buffered_body(&short, Body::from(raw), &headers, 4096)
                .await
                .unwrap_err(),
            BodyError::Busy
        );
        assert_eq!(short.available_permits(), total);
    }

    struct HeldReader {
        bytes: std::io::Cursor<Vec<u8>>,
        started: Option<oneshot::Sender<()>>,
        release: std::sync::mpsc::Receiver<()>,
    }

    impl Read for HeldReader {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            if let Some(started) = self.started.take() {
                started.send(()).unwrap();
                self.release.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            self.bytes.read(out)
        }
    }

    #[tokio::test]
    async fn canceled_request_holds_decoder_permit_until_job_exits() {
        let semaphore = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&semaphore).acquire_owned().await.unwrap();
        let (started, running) = oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let reader = HeldReader {
            bytes: std::io::Cursor::new(gzip(b"body")),
            started: Some(started),
            release: held,
        };
        let request = tokio::spawn(spawn_decoder(reader, 64, permit, unbounded()));
        tokio::time::timeout(Duration::from_secs(3), running)
            .await
            .unwrap()
            .unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(Arc::clone(&semaphore).try_acquire_owned().is_err());
        release.send(()).unwrap();
        let resumed = tokio::time::timeout(
            Duration::from_secs(3),
            Arc::clone(&semaphore).acquire_owned(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            spawn_decoder(
                std::io::Cursor::new(gzip(b"resumed")),
                64,
                resumed,
                unbounded()
            )
            .await
            .unwrap()
            .as_ref(),
            b"resumed"
        );
    }
}
