use std::future::Future;
use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

use axum::{
    body::{Body, Bytes, HttpBody},
    extract::{Request, State},
    http::{
        header::{
            CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER, UPGRADE, WWW_AUTHENTICATE,
        },
        HeaderMap, HeaderValue, StatusCode,
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use crate::domain::{GroupId, LibraryAccess, RequestContext, UserId};
use crate::error::{repeatable_error, Problem};
use crate::handlers::caller::{self, Credential, Refused, INVALID_TOKEN};
use crate::handlers::translation::failed;
use crate::http::headers::singleton;
use crate::http::routes::{Caller, Needs, Route, CLIENT_HEADER, OLDEST_CLIENT};
use crate::http::validation::path_library_id;
use crate::store::Holder;
use crate::{memory, store, AppState};

// Admission precedes collection and spawning. The blocking job owns the permit:
// dropping its requesting future cannot admit another decoder while it runs.
static DECODERS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(4)));

fn append(bytes: &mut Vec<u8>, more: &[u8], ceiling: usize) -> Result<(), StatusCode> {
    let needed = bytes.len() + more.len();
    if needed > ceiling {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    if needed > bytes.capacity() {
        bytes.reserve_exact((needed * 2).min(ceiling) - bytes.len());
    }
    bytes.extend_from_slice(more);
    Ok(())
}

pub(crate) async fn buffered_body(
    mut body: Body,
    headers: &HeaderMap,
    limit: usize,
) -> Result<Bytes, StatusCode> {
    let gzip = match headers.get("content-encoding") {
        None => false,
        Some(value) if value.as_bytes().eq_ignore_ascii_case(b"gzip") => true,
        Some(value) if value.as_bytes().eq_ignore_ascii_case(b"identity") => false,
        Some(_) => return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE),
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
    let mut raw = Vec::new();
    while let Some(frame) = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        let frame = frame.map_err(|_| StatusCode::BAD_REQUEST)?;
        if let Ok(data) = frame.into_data() {
            append(&mut raw, &data, ceiling)?;
        }
    }
    match permit {
        Some(permit) => spawn_decoder(std::io::Cursor::new(raw), limit, permit).await,
        None => Ok(raw.into()),
    }
}

async fn spawn_decoder(
    raw: impl Read + Send + 'static,
    limit: usize,
    permit: OwnedSemaphorePermit,
) -> Result<Bytes, StatusCode> {
    memory::blocking(move || {
        let _permit = permit;
        decode_gzip(raw, limit).map(Bytes::from)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "request decoder failed");
        StatusCode::INTERNAL_SERVER_ERROR
    })?
}

fn decode_gzip(raw: impl Read, limit: usize) -> Result<Vec<u8>, StatusCode> {
    // MultiGzDecoder validates every member and its trailer; reading through EOF
    // checks an exact boundary, and output past the limit fails without truncation.
    let mut decoder = flate2::read::MultiGzDecoder::new(raw);
    let mut chunk = vec![0; 64 * 1024];
    let mut out = Vec::new();
    loop {
        let count = match decoder.read(&mut chunk) {
            Ok(0) => return Ok(out),
            Ok(count) => count,
            Err(_) => return Err(StatusCode::BAD_REQUEST),
        };
        append(&mut out, &chunk[..count], limit)?;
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
        .run(async |conn| store::library_access(conn, user, context.api_key_id, library).await)
        .await
        .map_err(LibraryAccessError::Database)?;
    found.ok_or(LibraryAccessError::Missing)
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
        axum::Json(Problem::ClientTooOld {
            lowest: OLDEST_CLIENT,
        }),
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
    let token = match caller::presented(request.headers()) {
        Ok(Credential::Session(token)) => Some(token),
        Ok(Credential::Key(_)) | Err(_) => None,
    };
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
            parts
                .headers
                .insert(WWW_AUTHENTICATE, HeaderValue::from_static(INVALID_TOKEN));
            let body = serde_json::json!(Problem::DeleteCopy).to_string();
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

fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn busy() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, [(RETRY_AFTER, "1")]).into_response()
}

async fn within_the_total(
    state: &AppState,
    route: &Route,
    holder: Holder,
    deadline: Instant,
    request: impl Future<Output = Response>,
) -> Response {
    match state
        .memory
        .run(holder, route.work, deadline, request)
        .await
    {
        Some(response) => response,
        None => {
            tracing::warn!(work = ?route.work, "no memory for a request in time");
            busy()
        }
    }
}

async fn account_holder(
    state: &AppState,
    route: &Route,
    path: &str,
    headers: &HeaderMap,
) -> sqlx::Result<Option<Holder>> {
    let context = match (route.caller, caller::live(state, headers).await?) {
        (Caller::OwnKey, Ok((Credential::Key(_), context)))
        | (Caller::Session | Caller::Admin, Ok((Credential::Session(_), context))) => context,
        _ => return Ok(None),
    };
    let user = context.principal.user_id;
    let holder = Holder::of(&context);
    let db = state.store.on(holder);
    let allowed = match (route.caller, route.needs) {
        (Caller::Admin, _) => {
            db.run(async |conn| store::administers(conn, user).await)
                .await
        }
        (_, Needs::Member | Needs::Manager | Needs::Owner | Needs::OwnerOrSelf) => {
            let mut named = path.split('/').skip(3).step_by(2);
            let group = named.next().and_then(GroupId::parse);
            let member = named.next().and_then(UserId::parse);
            db.run(async |conn| store::group_allows(conn, user, group, member, route.needs).await)
                .await
        }
        _ => Ok(true),
    }?;
    Ok(allowed.then_some(holder))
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
    let deadline = Instant::now() + state.store.acquire_timeout();
    let context = match route.caller {
        Caller::Session | Caller::Admin | Caller::OwnKey => {
            let path = parts.uri.path();
            let holder = match account_holder(&state, route, path, &parts.headers).await {
                Ok(holder) => holder,
                Err(error) => return private(repeatable_error("check a caller", error)),
            };
            let request = next.run(Request::from_parts(parts, body));
            return match holder {
                Some(holder) => {
                    private(within_the_total(&state, route, holder, deadline, request).await)
                }
                None => request.await,
            };
        }
        Caller::Open => None,
        Caller::Either => match caller::live(&state, &parts.headers).await {
            Ok(Ok((_, context))) => Some(context),
            Ok(Err(refused)) => return refused.into_response(),
            Err(error) => return repeatable_error("authenticate", error),
        },
    };
    let session = context
        .as_ref()
        .is_some_and(|context| context.api_key_id.is_none());
    let private = |response| {
        if session {
            private(response)
        } else {
            response
        }
    };
    let holder = context.as_ref().map_or(Holder::Anonymous, Holder::of);
    let mut admitted = None;
    if let Some(context) = context {
        let account = context.principal.user_id;
        let access = if route.needs.in_library() {
            match library_access(&state, parts.uri.path(), &context).await {
                Ok(access) => Some(access),
                Err(error) => return private(error.into_response()),
            }
        } else {
            None
        };
        if !permitted(route.needs, &context, access.as_ref()) {
            return private(Refused::Denied.into_response());
        }
        if let Some(access) = access.filter(|_| route.needs.writes()) {
            match state.admission.admit(account, access.library_id).await {
                Ok(slot) => admitted = Some(slot),
                Err(refusal) => {
                    tracing::warn!(
                        library = %access.library_id,
                        reason = refusal.reason(),
                        "write admission refused"
                    );
                    return private(busy());
                }
            }
        }
        if let Err(failure) = state
            .translation
            .admit(route.work, account, deadline, &mut parts.extensions)
            .await
        {
            return private(failed(failure));
        }
        parts.extensions.insert(context);
    }

    let request = async {
        let bytes = match buffered_body(body, &parts.headers, route.body).await {
            Ok(bytes) => bytes,
            Err(status) => return status.into_response(),
        };
        parts.headers.remove("content-encoding");
        parts.headers.remove("content-length");
        next.run(Request::from_parts(parts, Body::from(bytes)))
            .await
    };
    let response = within_the_total(&state, route, holder, deadline, request).await;
    drop(admitted);
    private(response)
}

#[cfg(test)]
mod decoding_tests {
    use super::*;
    use crate::http::routes::Work;
    use std::io::Write;
    use std::time::Duration;
    use tokio::sync::oneshot;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn exact_decoded_limit_validates_trailer() {
        let raw = gzip(&[b'x'; 64]);
        assert_eq!(decode_gzip(raw.as_slice(), 64).unwrap().len(), 64);
        assert_eq!(
            decode_gzip(raw.as_slice(), 63),
            Err(StatusCode::PAYLOAD_TOO_LARGE)
        );
        let mut corrupt = raw.clone();
        let trailer = corrupt.len() - 8;
        corrupt[trailer] ^= 1;
        assert_eq!(
            decode_gzip(corrupt.as_slice(), 64),
            Err(StatusCode::BAD_REQUEST)
        );
        assert_eq!(
            decode_gzip(&raw[..raw.len() - 1], 64),
            Err(StatusCode::BAD_REQUEST)
        );
    }

    #[test]
    fn concatenated_members_share_decoded_bound() {
        let mut raw = gzip(b"first");
        raw.extend(gzip(b"second"));
        assert_eq!(decode_gzip(raw.as_slice(), 11).unwrap(), b"firstsecond");
        assert_eq!(
            decode_gzip(raw.as_slice(), 10),
            Err(StatusCode::PAYLOAD_TOO_LARGE)
        );
        raw.extend(b"garbage");
        assert_eq!(
            decode_gzip(raw.as_slice(), 64),
            Err(StatusCode::BAD_REQUEST)
        );
    }

    #[tokio::test]
    async fn encoded_limit_distinguishes_boundary_from_overflow() {
        let headers = HeaderMap::new();
        assert_eq!(
            buffered_body(Body::from(vec![b'x'; 64]), &headers, 64)
                .await
                .unwrap()
                .len(),
            64
        );
        assert_eq!(
            buffered_body(Body::from(vec![b'x'; 65]), &headers, 64)
                .await
                .unwrap_err(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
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

    async fn finds_memory(memory: &memory::Memory, wait: Duration) -> Option<Response> {
        let request = async { StatusCode::OK.into_response() };
        let deadline = Instant::now() + wait;
        memory
            .run(Holder::Anonymous, Work::Small, deadline, request)
            .await
    }

    #[tokio::test]
    async fn canceled_request_holds_decoder_permit_and_memory_until_job_exits() {
        let semaphore = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&semaphore).acquire_owned().await.unwrap();
        let (started, running) = oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let reader = HeldReader {
            bytes: std::io::Cursor::new(gzip(b"body")),
            started: Some(started),
            release: held,
        };
        let memory = Arc::new(memory::Memory::new(Work::Small.reserve()));
        let request = tokio::spawn({
            let memory = Arc::clone(&memory);
            async move {
                let decoded = async {
                    let decoded = spawn_decoder(reader, 64, permit).await;
                    decoded.unwrap().into_response()
                };
                let deadline = Instant::now() + Duration::from_secs(3);
                memory
                    .run(Holder::Anonymous, Work::Small, deadline, decoded)
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(3), running)
            .await
            .unwrap()
            .unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(Arc::clone(&semaphore).try_acquire_owned().is_err());
        assert!(finds_memory(&memory, Duration::ZERO).await.is_none());
        release.send(()).unwrap();
        assert!(finds_memory(&memory, Duration::from_secs(3))
            .await
            .is_some());
        let resumed = tokio::time::timeout(
            Duration::from_secs(3),
            Arc::clone(&semaphore).acquire_owned(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            spawn_decoder(std::io::Cursor::new(gzip(b"resumed")), 64, resumed)
                .await
                .unwrap()
                .as_ref(),
            b"resumed"
        );
    }
}
