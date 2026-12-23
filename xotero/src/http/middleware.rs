use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::{
    body::{Body, Bytes, HttpBody},
    extract::{Request, State},
    http::{
        header::{
            AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER, UPGRADE,
            WWW_AUTHENTICATE,
        },
        HeaderMap, HeaderValue, StatusCode,
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use crate::domain::{Access, AccessToken, LibraryAccess, RequestContext, TokenKind, DELETE_COPY};
use crate::error::repeatable_error;
use crate::handlers::caller::{presented_access, refused};
use crate::http::headers::singleton;
use crate::http::log::authenticated;
use crate::http::routes::{Caller, Needs, Route, CLIENT_HEADER, OLDEST_CLIENT};
use crate::http::validation::path_library_id;
use crate::store::Holder;
use crate::{store, AppState};

pub(crate) const MAX_BODY: usize = 256 * 1024 * 1024;
const WORK_PER_BODY_BYTE: usize = 4;
pub(crate) const WRITE_WORK_BUDGET: usize = WORK_PER_BODY_BYTE * MAX_BODY;
const INVALID_API_KEY: &str = "invalid API key";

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
    ApiKey(&'a str),
    Session(&'a str),
}

fn request_credential(
    headers: &HeaderMap,
) -> Result<Option<Presented<'_>>, (StatusCode, &'static str)> {
    const BEARER: &[u8] = b"bearer";

    let bearer = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.as_bytes().split_at_checked(BEARER.len()))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case(BEARER));
    let Some((_, value)) = bearer else {
        return Ok(None);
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
    Ok(Some(if token.starts_with(Access::PREFIX) {
        Presented::Session(token)
    } else {
        Presented::ApiKey(token)
    }))
}

enum Refusal {
    ApiKey,
    AccessToken,
    Database(&'static str, sqlx::Error),
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::ApiKey => (StatusCode::FORBIDDEN, INVALID_API_KEY).into_response(),
            Self::AccessToken => (
                StatusCode::UNAUTHORIZED,
                [(WWW_AUTHENTICATE, r#"Bearer error="invalid_token""#)],
                "invalid access token",
            )
                .into_response(),
            Self::Database(operation, error) => repeatable_error(operation, error),
        }
    }
}

async fn authenticate_request(
    state: &AppState,
    presented: Presented<'_>,
) -> Result<RequestContext, Refusal> {
    match presented {
        Presented::Session(token) => {
            let db = state.store.on(Holder::credential(token.as_bytes()));
            let token = AccessToken::parse(token).ok_or(Refusal::AccessToken)?;
            match db
                .run(async |conn| store::authenticate_access_token(conn, &token).await)
                .await
            {
                Ok(Some((_, principal))) => Ok(RequestContext {
                    principal,
                    api_key_id: None,
                }),
                Ok(None) => Err(Refusal::AccessToken),
                Err(error) => Err(Refusal::Database("session authentication", error)),
            }
        }
        Presented::ApiKey(token) => {
            let digest = Sha256::digest(token.as_bytes());
            let db = state.store.on(Holder::credential(token.as_bytes()));
            match db
                .run(async |conn| store::authenticate_api_key(conn, digest.as_slice()).await)
                .await
            {
                Ok(Some((api_key_id, principal))) => Ok(RequestContext {
                    principal,
                    api_key_id: Some(api_key_id),
                }),
                Ok(None) => Err(Refusal::ApiKey),
                Err(error) => Err(Refusal::Database("API key authentication", error)),
            }
        }
    }
}

enum LibraryAccessError {
    Missing,
    Database(sqlx::Error),
}

impl IntoResponse for LibraryAccessError {
    fn into_response(self) -> Response {
        match self {
            Self::Missing => StatusCode::NOT_FOUND.into_response(),
            Self::Database(error) => repeatable_error("resolve library", error),
        }
    }
}

async fn library_access(
    state: &AppState,
    path: &str,
    context: &RequestContext,
) -> Result<LibraryAccess, LibraryAccessError> {
    let library = path_library_id(path)
        .flatten()
        .ok_or(LibraryAccessError::Missing)?;
    let user = context.principal.user_id;
    let found = state
        .store
        .on(Holder::Account(user))
        .run(async |conn| {
            store::library_access(conn, user, context.api_key_id, Some(library)).await
        })
        .await
        .map_err(LibraryAccessError::Database)?;
    found.into_iter().next().ok_or(LibraryAccessError::Missing)
}

pub(crate) fn denied() -> Response {
    (
        StatusCode::FORBIDDEN,
        axum::Json(serde_json::json!({ "code": "denied" })),
    )
        .into_response()
}

fn speaks_an_accepted_protocol(headers: &HeaderMap) -> bool {
    singleton(headers, CLIENT_HEADER)
        .filter(|number| number.bytes().all(|digit| digit.is_ascii_digit()))
        .and_then(|number| number.parse::<u32>().ok())
        .is_some_and(|number| number >= OLDEST_CLIENT)
}

fn too_old() -> Response {
    (
        StatusCode::UPGRADE_REQUIRED,
        [(UPGRADE, format!("xotero/{OLDEST_CLIENT}"))],
        axum::Json(serde_json::json!({ "code": "client_too_old", "lowest": OLDEST_CLIENT })),
    )
        .into_response()
}

pub(crate) fn row(extensions: &axum::http::Extensions) -> Option<&'static Route> {
    extensions.get::<&'static Route>().copied()
}

fn permitted(needs: Needs, context: &RequestContext, access: Option<&LibraryAccess>) -> bool {
    match (needs, access) {
        (Needs::SignedIn, _) => context.api_key_id.is_none(),
        (_, Some(access)) => access.allows(needs),
        (Needs::Nothing, None) => true,
        (_, None) => false,
    }
}

pub(crate) async fn copy_order(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let token = presented_access(request.headers()).and_then(|token| AccessToken::parse(&token));
    let response = next.run(request).await;
    let Some(token) = token.filter(|_| response.status() == StatusCode::UNAUTHORIZED) else {
        return response;
    };
    let ordered = state
        .store
        .on(Holder::credential(token.as_str().as_bytes()))
        .run(async |conn| store::deliver_copy_order(conn, &token).await)
        .await;
    match ordered {
        Ok(true) => {
            let (mut parts, _) = response.into_parts();
            parts.headers.remove(CONTENT_LENGTH);
            parts
                .headers
                .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            parts.headers.insert(
                WWW_AUTHENTICATE,
                HeaderValue::from_static(r#"Bearer error="invalid_token""#),
            );
            let body = serde_json::json!({ "code": DELETE_COPY }).to_string();
            Response::from_parts(parts, Body::from(body))
        }
        Ok(false) => response,
        Err(error) => {
            tracing::warn!(%error, "deliver an order to delete the copy");
            response
        }
    }
}

pub(crate) async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

pub(crate) async fn gate(
    State((state, route)): State<(AppState, &'static Route)>,
    req: Request,
    next: Next,
) -> Response {
    let (mut parts, body) = req.into_parts();
    parts.extensions.insert(route);
    if route.client && !speaks_an_accepted_protocol(&parts.headers) {
        return too_old();
    }
    let context = match route.caller {
        Caller::Session | Caller::Admin | Caller::OwnKey => {
            return next.run(Request::from_parts(parts, body)).await;
        }
        Caller::Open => None,
        Caller::Either => match request_credential(&parts.headers) {
            Ok(Some(presented)) => match authenticate_request(&state, presented).await {
                Ok(context) => {
                    authenticated(context.principal.user_id);
                    Some(context)
                }
                Err(refusal) => return refusal.into_response(),
            },
            Ok(None) => return (refused(route.unsigned), INVALID_API_KEY).into_response(),
            Err(error) => return error.into_response(),
        },
    };
    let session = context
        .as_ref()
        .is_some_and(|context| context.api_key_id.is_none());
    let private = |mut response: Response| {
        if session {
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
        response
    };
    let mut writer = None;
    let mut admitted = None;
    let mut work = None;
    if let Some(context) = context {
        let access = if route.needs.in_library() {
            match library_access(&state, parts.uri.path(), &context).await {
                Ok(access) => Some(access),
                Err(error) => return private(error.into_response()),
            }
        } else {
            None
        };
        if !permitted(route.needs, &context, access.as_ref()) {
            return private(denied());
        }
        if let Some(access) = access.filter(|_| route.needs.writes()) {
            match state
                .admission
                .admit(context.principal.user_id, access.library_id)
                .await
            {
                Ok(slot) => admitted = Some(slot),
                Err(refusal) => {
                    tracing::warn!(
                        library = %access.library_id,
                        reason = refusal.reason(),
                        "write admission refused"
                    );
                    return private(
                        (StatusCode::SERVICE_UNAVAILABLE, [(RETRY_AFTER, "1")]).into_response(),
                    );
                }
            }
        }
        writer = access.map(|_| context.principal.user_id);
        parts.extensions.insert(context);
    }

    let bytes = match buffered_body(&state.request_bodies, body, &parts.headers, route.body).await {
        Ok(bytes) => bytes,
        Err(error) => return private(error.into_response()),
    };
    if let Some(account) = writer.filter(|_| admitted.is_some() && !bytes.is_empty()) {
        let deadline = Instant::now() + state.store.acquire_timeout();
        let weight = WORK_PER_BODY_BYTE * bytes.len();
        work = state
            .write_work
            .wait_for_weight((), account, weight, deadline)
            .await;
        if work.is_none() {
            tracing::warn!(bytes = bytes.len(), "write work budget exhausted");
            return private(BodyError::Busy.into_response());
        }
    }
    parts.headers.remove("content-encoding");
    parts.headers.remove("content-length");
    let request = Request::from_parts(parts, Body::from(bytes));
    let response = next.run(request).await;
    drop(work);
    drop(admitted);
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
