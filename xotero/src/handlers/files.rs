use std::collections::HashMap;
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::process::Stdio;

use axum::{
    extract::{Form, Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::{timeout_at, Instant};

use crate::domain::{LibraryId, RequestContext, RequestCredential};
use crate::error::{s3_error, server_error};
use crate::http::access::{request_access, request_library};
use crate::http::headers::{conflict, current_headers, header_value, version_headers};
use crate::http::validation::valid_key;
use crate::{store, upload_token, AppState};

const MAX_PDF_DELTA_BYTES: usize = 8 * 1024 * 1024;
const MAX_PDF_BYTES: u64 = 32 * 1024 * 1024;

fn upload_storage_key(library_id: LibraryId, upload_token: &str) -> String {
    format!("libraries/{}/uploads/{upload_token}", library_id.get())
}

fn key_hash(key: &str) -> Vec<u8> {
    Sha256::digest(key.as_bytes()).to_vec()
}

pub(crate) async fn file_post(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path((_id, key)): Path<(String, String)>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let access = request_access();
    let (authorizer_key_hash, web_session_hash) = match &context.credential {
        RequestCredential::ApiKey(token) => (key_hash(token), None),
        RequestCredential::WebSession { proof, key_digest }
            if access.group_id.is_none() && access.file_write && proof.csrf.is_some() =>
        {
            (key_digest.to_vec(), Some(proof.token.to_vec()))
        }
        RequestCredential::WebSession { .. } => return StatusCode::FORBIDDEN.into_response(),
    };
    if !valid_key(&key) {
        return (StatusCode::BAD_REQUEST, "invalid item key").into_response();
    }
    if let Some(token) = form.get("upload") {
        let token_hash = key_hash(token);
        let upload = match store::pending_upload(&state.pool, &token_hash).await {
            Ok(Some(upload)) => upload,
            Ok(None) => {
                return (StatusCode::BAD_REQUEST, "no pending upload").into_response();
            }
            Err(error) => return server_error("pending upload lookup", error),
        };
        if upload.item_key != key {
            return (StatusCode::BAD_REQUEST, "upload token does not match item").into_response();
        }
        if upload.library_id != access.library_id {
            return (StatusCode::FORBIDDEN, "upload token library mismatch").into_response();
        }
        if upload.group_id != access.group_id {
            return (StatusCode::FORBIDDEN, "upload token group mismatch").into_response();
        }
        if upload.web_session_hash != web_session_hash {
            return StatusCode::FORBIDDEN.into_response();
        }
        match upload.state {
            store::PendingUploadState::Uploaded => {}
            store::PendingUploadState::Authorized if web_session_hash.is_some() => {
                let result = tokio::spawn(seal_browser_upload(
                    state.clone(),
                    token_hash.clone(),
                    upload,
                ))
                .await;
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(response)) => return *response,
                    Err(error) => {
                        tracing::error!(%error, "seal browser upload");
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                }
            }
            _ => return (StatusCode::BAD_REQUEST, "no uploaded bytes").into_response(),
        }
        let outcome = store::register_file(
            &state.pool,
            &token_hash,
            &key,
            access,
            &context,
            &state.config,
            store::FileRegistration::Uploaded,
        )
        .await;
        return match outcome {
            Ok(store::FileRegistrationOutcome::Done(version)) => {
                (StatusCode::NO_CONTENT, version_headers(version)).into_response()
            }
            Ok(store::FileRegistrationOutcome::Conflict(current)) => {
                cleanup_pending_uploads(&state).await;
                conflict(current)
            }
            Ok(store::FileRegistrationOutcome::InvalidItem) => {
                cleanup_pending_uploads(&state).await;
                (StatusCode::CONFLICT, "attachment item changed").into_response()
            }
            Ok(store::FileRegistrationOutcome::InvalidUpload) => {
                (StatusCode::BAD_REQUEST, "no pending upload").into_response()
            }
            Ok(store::FileRegistrationOutcome::Denied) => {
                (StatusCode::FORBIDDEN, "upload access revoked").into_response()
            }
            Ok(store::FileRegistrationOutcome::TimedOut) => {
                StatusCode::REQUEST_TIMEOUT.into_response()
            }
            Err(error) => server_error("register file", error),
        };
    }

    // Authorization step. The client sends a precondition: `If-None-Match: *`
    // for a new file, or `If-Match: <oldmd5>` to replace an existing one. Without
    // either, the version guard would be bypassed (428, as zfs.js expects).
    let if_none_match = headers.contains_key("if-none-match");
    let if_match = headers
        .get("if-match")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    if !if_none_match && if_match.is_none() {
        return (
            StatusCode::PRECONDITION_REQUIRED,
            "If-Match or If-None-Match required",
        )
            .into_response();
    }
    match store::stored_file_attachment_exists(&state.pool, request_library(), &key).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return server_error("file attachment lookup", error),
    }

    let md5 = form.get("md5").cloned().unwrap_or_default();
    let zip_md5 = form.get("zipMD5").filter(|value| !value.is_empty());
    let zip_filename = form.get("zipFilename").filter(|value| !value.is_empty());
    if zip_md5.is_some() != zip_filename.is_some() {
        return (
            StatusCode::BAD_REQUEST,
            "zipMD5 and zipFilename must be provided together",
        )
            .into_response();
    }
    let compressed = zip_md5.is_some()
        || form
            .get("zip")
            .is_some_and(|value| !value.is_empty() && value != "0");
    let upload_md5 = zip_md5.cloned().unwrap_or_else(|| md5.clone());

    let browser_size = if web_session_hash.is_some() {
        let Some(size) = form
            .get("filesize")
            .and_then(|size| size.parse::<u32>().ok())
        else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let rename = !if_none_match
            && if_match
                .as_ref()
                .is_some_and(|want| want.eq_ignore_ascii_case(&md5));
        if !rename && u64::from(size) > state.config.upload_max_bytes {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
        if compressed || md5.len() != 32 || !md5.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return StatusCode::BAD_REQUEST.into_response();
        }
        if rename {
            let Some(filename) = form
                .get("filename")
                .filter(|name| !name.is_empty() && !name.contains('\0'))
            else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let Some(mtime) = form
                .get("mtime")
                .and_then(|value| value.parse::<i64>().ok())
                .filter(|&value| value > 0)
            else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let proof = store::MutationProof {
                access,
                context: &context,
                config: &state.config,
            };
            return match store::FileRegistrationOutcome::rename_existing(
                &state.pool,
                &proof,
                &key,
                &md5,
                filename,
                i64::from(size),
                mtime,
            )
            .await
            {
                Ok(store::FileRegistrationOutcome::Done(version)) => {
                    (version_headers(version), Json(json!({ "exists": 1 }))).into_response()
                }
                Ok(store::FileRegistrationOutcome::Conflict(version)) => conflict(version),
                Ok(store::FileRegistrationOutcome::InvalidItem) => {
                    StatusCode::NOT_FOUND.into_response()
                }
                Ok(store::FileRegistrationOutcome::InvalidUpload) => {
                    StatusCode::BAD_REQUEST.into_response()
                }
                Ok(store::FileRegistrationOutcome::Denied) => StatusCode::FORBIDDEN.into_response(),
                Ok(store::FileRegistrationOutcome::TimedOut) => {
                    StatusCode::REQUEST_TIMEOUT.into_response()
                }
                Err(error) => server_error("rename registered file", error),
            };
        }
        Some(size)
    } else {
        None
    };

    let stored_md5 = match store::file_meta(&state.pool, request_library(), &key).await {
        Ok(meta) => meta.map(|meta| meta.md5),
        Err(error) => return server_error("file auth", error),
    };
    // md5 hex compares case-insensitively, matching the verification in
    // upload_put (which lowercases) so dedup and replace agree on normalization.
    if if_none_match {
        // "Only if no file exists." Same md5 → already uploaded (dedup); a
        // different existing file → conflict.
        if let Some(existing) = &stored_md5 {
            if existing.eq_ignore_ascii_case(&md5) {
                return match current_headers(&state).await {
                    Ok(headers) => (headers, Json(json!({ "exists": 1 }))).into_response(),
                    Err(error) => server_error("file authorization version", error),
                };
            }
            return match store::current_version(&state.pool, request_library()).await {
                Ok(current) => conflict(current),
                Err(error) => server_error("file authorization version", error),
            };
        }
    } else if let Some(want) = &if_match {
        // "Only if the current md5 matches." Otherwise → conflict.
        if !stored_md5
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case(want))
        {
            return match store::current_version(&state.pool, request_library()).await {
                Ok(current) => conflict(current),
                Err(error) => server_error("file authorization version", error),
            };
        }
    }

    // Authorize: persist only the capability digest. Candidate bytes use a
    // separate random object ID so the database never stores the raw token.
    let Some(token) = upload_token() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let Some(candidate_id) = upload_token() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let upload = store::PendingUpload {
        library_id: request_library(),
        group_id: request_access().group_id,
        authorizer_key_hash,
        web_session_hash,
        bootstrap_user_id: context
            .api_key_id
            .is_none()
            .then_some(context.principal.user_id),
        item_key: key.clone(),
        expected_md5: if if_none_match {
            None
        } else {
            stored_md5.clone()
        },
        blob_key: upload_storage_key(request_library(), &candidate_id),
        md5,
        upload_md5,
        filename: form.get("filename").cloned().unwrap_or_default(),
        filesize: form
            .get("filesize")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        mtime: form.get("mtime").and_then(|s| s.parse().ok()).unwrap_or(0),
        compressed,
        state: store::PendingUploadState::Authorized,
    };
    let signed_upload =
        if let (Some(size), Some(staging_key)) = (browser_size, upload.browser_staging_key()) {
            match state
                .storage
                .signed_upload(&staging_key, size, &candidate_id)
                .await
            {
                Ok(body) => Some(body),
                Err(error) => return s3_error("sign browser upload", error),
            }
        } else {
            None
        };
    if let Err(error) = store::create_pending_upload(&state.pool, &key_hash(&token), &upload).await
    {
        return server_error("create pending upload", error);
    }
    if let Some(mut body) = signed_upload {
        body["uploadKey"] = json!(token);
        return Json(body).into_response();
    }
    // Empty prefix/suffix: the client PUTs the raw file bytes to url.
    Json(json!({
        "url": format!("{}/uploads/{}", state.config.public_url, token),
        "uploadKey": token,
        "contentType": if compressed { "application/zip" } else { "application/octet-stream" },
        "prefix": "",
        "suffix": "",
    }))
    .into_response()
}

#[derive(Deserialize)]
pub(crate) struct FilePatch {
    upload: String,
    algorithm: String,
}

pub(crate) async fn file_patch(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path((_id, key)): Path<(String, String)>,
    Query(patch): Query<FilePatch>,
    request: Request,
) -> Response {
    let access = request_access();
    let RequestCredential::WebSession { proof, .. } = &context.credential else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if access.group_id.is_some() || !access.file_write || proof.csrf.is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !valid_key(&key)
        || patch.algorithm != "xdelta"
        || patch.upload.len() != 32
        || !patch.upload.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let (parts, body) = request.into_parts();
    if parts
        .headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| {
            !value
                .as_bytes()
                .eq_ignore_ascii_case(b"application/octet-stream")
        })
        || parts
            .headers
            .get(header::CONTENT_ENCODING)
            .is_some_and(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let Some(if_match) = parts
        .headers
        .get(header::IF_MATCH)
        .and_then(|value| value.to_str().ok())
    else {
        return StatusCode::PRECONDITION_REQUIRED.into_response();
    };
    let token_hash = key_hash(&patch.upload);
    let upload = match store::pending_upload(&state.pool, &token_hash).await {
        Ok(Some(upload)) => upload,
        Ok(None) => return (StatusCode::BAD_REQUEST, "no pending upload").into_response(),
        Err(error) => return server_error("pending delta lookup", error),
    };
    if upload.library_id != access.library_id
        || upload.group_id.is_some()
        || upload.web_session_hash.as_deref() != Some(proof.token.as_slice())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if upload.item_key != key
        || upload.state != store::PendingUploadState::Authorized
        || upload.compressed
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(expected_md5) = &upload.expected_md5 else {
        return StatusCode::PRECONDITION_REQUIRED.into_response();
    };
    let source = match store::file_meta(&state.pool, access.library_id, &key).await {
        Ok(Some(source))
            if source.md5.eq_ignore_ascii_case(if_match)
                && expected_md5.eq_ignore_ascii_case(if_match) =>
        {
            source
        }
        Ok(_) => {
            return match current_headers(&state).await {
                Ok(headers) => (StatusCode::PRECONDITION_FAILED, headers).into_response(),
                Err(error) => server_error("delta base version", error),
            }
        }
        Err(error) => return server_error("delta base lookup", error),
    };
    if source.compressed
        || source.content_type.as_deref() != Some("application/pdf")
        || source.filename.as_deref() != Some(upload.filename.as_str())
        || !source.blob_md5.eq_ignore_ascii_case(&source.md5)
    {
        return (
            StatusCode::CONFLICT,
            "delta requires the existing uncompressed PDF",
        )
            .into_response();
    }
    let limit = MAX_PDF_BYTES.min(state.config.upload_max_bytes);
    let (Ok(source_size), Ok(target_size)) = (
        u64::try_from(source.filesize),
        u64::try_from(upload.filesize),
    ) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if source_size > limit || target_size > limit {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let deadline = Instant::now() + state.config.upload_timeout;
    let permit = match timeout_at(deadline, state.uploads.clone().acquire_owned()).await {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let patch = match timeout_at(
        deadline,
        crate::http::middleware::buffered_body(
            body,
            &parts.headers,
            MAX_PDF_DELTA_BYTES.min(limit as usize),
        ),
    )
    .await
    {
        Ok(Ok(patch)) => patch,
        Ok(Err(status)) => return status.into_response(),
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    if !bounded_delta(&patch, source_size as usize, target_size as usize) {
        return (StatusCode::BAD_REQUEST, "invalid xdelta window").into_response();
    }
    let modified = match timeout_at(
        deadline,
        decode_pdf_delta(
            &state,
            &source,
            &patch,
            source_size,
            target_size,
            &upload.md5,
        ),
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(response)) => return *response,
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let task = tokio::spawn(async move {
        let _permit = permit;
        match store::claim_pending_upload(&state.pool, &token_hash).await {
            Ok(true) => {}
            Ok(false) => return StatusCode::CONFLICT.into_response(),
            Err(error) => return server_error("claim delta upload", error),
        }
        let result = timeout_at(deadline, async {
            state
                .storage
                .put(
                    &upload.blob_key,
                    &mut io::Cursor::new(modified),
                    "application/pdf",
                    state.config.upload_parts,
                )
                .await?;
            state
                .storage
                .verify_object(
                    &upload.blob_key,
                    target_size,
                    &upload.md5,
                    state.config.upload_timeout,
                )
                .await
        })
        .await;
        let (response, uncertain) = match result {
            Ok(Ok(true)) => match store::register_file(
                &state.pool,
                &token_hash,
                &key,
                access,
                &context,
                &state.config,
                store::FileRegistration::PdfDelta {
                    source: &source,
                    deadline,
                },
            )
            .await
            {
                Ok(store::FileRegistrationOutcome::Done(version)) => {
                    return (StatusCode::NO_CONTENT, version_headers(version)).into_response();
                }
                Ok(store::FileRegistrationOutcome::Conflict(version)) => (conflict(version), false),
                Ok(store::FileRegistrationOutcome::Denied) => {
                    (StatusCode::FORBIDDEN.into_response(), false)
                }
                Ok(store::FileRegistrationOutcome::TimedOut) => {
                    (StatusCode::REQUEST_TIMEOUT.into_response(), false)
                }
                Ok(_) => (StatusCode::CONFLICT.into_response(), false),
                Err(error) => return server_error("register PDF delta", error),
            },
            Ok(Ok(false)) => (StatusCode::BAD_GATEWAY.into_response(), false),
            Ok(Err(error)) => (s3_error("store PDF delta", error), true),
            Err(_) => (StatusCode::REQUEST_TIMEOUT.into_response(), true),
        };
        if let Err(error) = store::discard_pending_upload(&state.pool, &token_hash, uncertain).await
        {
            tracing::warn!(%error, "discard failed PDF delta");
        }
        response
    });
    match task.await {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(%error, "PDF delta supervisor");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

struct DeltaSource(PathBuf);

impl DeltaSource {
    fn create() -> io::Result<(Self, tokio::fs::File)> {
        let name =
            upload_token().ok_or_else(|| io::Error::other("cannot create delta source name"))?;
        let path = std::env::temp_dir().join(format!("xotero-pdf-{name}"));
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        Ok((Self(path), tokio::fs::File::from_std(file)))
    }
}

impl Drop for DeltaSource {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn delta_io_error(operation: &str, error: io::Error) -> Box<Response> {
    tracing::error!(%error, operation, "PDF delta");
    StatusCode::INTERNAL_SERVER_ERROR.into_response().into()
}

async fn decode_pdf_delta(
    state: &AppState,
    source: &store::FileMeta,
    patch: &[u8],
    source_size: u64,
    target_size: u64,
    target_md5: &str,
) -> Result<Vec<u8>, Box<Response>> {
    let (path, mut file) =
        DeltaSource::create().map_err(|error| delta_io_error("create source", error))?;
    let verified = state
        .storage
        .copy_verified_object(
            &source.blob_key,
            source_size,
            &source.blob_md5,
            state.config.upload_timeout,
            &mut file,
        )
        .await
        .map_err(|error| s3_error("read PDF delta source", error))?;
    if !verified {
        return Err((
            StatusCode::CONFLICT,
            "stored PDF does not match its metadata",
        )
            .into_response()
            .into());
    }
    file.flush()
        .await
        .map_err(|error| delta_io_error("flush source", error))?;
    drop(file);
    apply_pdf_delta(&path, patch, target_size, target_md5).await
}

async fn apply_pdf_delta(
    source: &DeltaSource,
    patch: &[u8],
    target_size: u64,
    target_md5: &str,
) -> Result<Vec<u8>, Box<Response>> {
    let mut child =
        tokio::process::Command::new(option_env!("XOTERO_XDELTA3").unwrap_or("xdelta3"))
            .args(["-d", "-c", "-D", "-R", "-s"])
            .arg(&source.0)
            .env_remove("XDELTA")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| delta_io_error("start xdelta3", error))?;
    let mut stdin = child.stdin.take().expect("piped delta input");
    let mut stdout = child
        .stdout
        .take()
        .expect("piped delta output")
        .take(target_size + 1);
    let mut decoded = Vec::with_capacity(target_size as usize + 1);
    let write = async move { stdin.write_all(patch).await };
    let read = async {
        stdout.read_to_end(&mut decoded).await?;
        if decoded.len() as u64 > target_size {
            return Err(io::Error::other("xdelta output exceeds authorized size"));
        }
        Ok(())
    };
    let invalid = || Box::new((StatusCode::BAD_REQUEST, "invalid xdelta").into_response());
    tokio::try_join!(write, read).map_err(|_| invalid())?;
    if !child
        .wait()
        .await
        .map_err(|error| delta_io_error("wait for xdelta3", error))?
        .success()
    {
        return Err(invalid());
    }
    if decoded.len() as u64 != target_size
        || !decoded.starts_with(b"%PDF-")
        || !format!("{:x}", md5::Md5::digest(&decoded)).eq_ignore_ascii_case(target_md5)
    {
        return Err((
            StatusCode::CONFLICT,
            "patched PDF does not match authorized bytes",
        )
            .into_response()
            .into());
    }
    Ok(decoded)
}

fn delta_int(bytes: &mut &[u8]) -> Option<usize> {
    let mut value = 0usize;
    for _ in 0..4 {
        let (&byte, rest) = bytes.split_first()?;
        *bytes = rest;
        value = (value << 7) | usize::from(byte & 127);
        if byte & 128 == 0 {
            return Some(value);
        }
    }
    None
}

fn bounded_delta(patch: &[u8], source_size: usize, target_size: usize) -> bool {
    let parse = || {
        let mut windows = patch.strip_prefix(&[0xd6, 0xc3, 0xc4, 0, 0])?;
        let mut decoded = 0usize;
        while let Some((&flags, rest)) = windows.split_first() {
            windows = rest;
            let source_limit = match flags & !4 {
                0 => None,
                1 => Some(source_size),
                2 => Some(decoded),
                _ => return None,
            };
            if let Some(limit) = source_limit {
                let len = delta_int(&mut windows)?;
                let offset = delta_int(&mut windows)?;
                if offset + len > limit {
                    return None;
                }
            }
            let window_len = delta_int(&mut windows)?;
            let (mut window, rest) = windows.split_at_checked(window_len)?;
            windows = rest;
            let len = delta_int(&mut window)?;
            if len == 0 || len > target_size - decoded {
                return None;
            }
            window = window.strip_prefix(&[0])?;
            let sections =
                delta_int(&mut window)? + delta_int(&mut window)? + delta_int(&mut window)?;
            let checksum = if flags & 4 == 0 { 0 } else { 4 };
            if sections + checksum != window.len() {
                return None;
            }
            decoded += len;
        }
        Some(decoded == target_size && decoded != 0)
    };
    parse().unwrap_or(false)
}

#[cfg(test)]
mod delta_tests {
    use super::*;

    const OLD: &[u8] = b"%PDF-1.3\n";
    const NEW: &[u8] = b"%PDF-1.4\n";
    const DELTA: [u8; 19] = [
        0xd6, 0xc3, 0xc4, 0, 0, 1, 9, 0, 10, 9, 0, 2, 2, 1, b'4', b'\n', 23, 3, 0,
    ];

    #[test]
    fn rejects_windows_outside_authorized_sizes() {
        assert!(bounded_delta(&DELTA, OLD.len(), NEW.len()));
        assert!(!bounded_delta(&DELTA, OLD.len() - 1, NEW.len()));
        assert!(!bounded_delta(&DELTA, OLD.len(), NEW.len() - 1));
        assert!(!bounded_delta(
            &DELTA[..DELTA.len() - 1],
            OLD.len(),
            NEW.len()
        ));
        let mut bad_sections = DELTA;
        bad_sections[11] = 100;
        assert!(!bounded_delta(&bad_sections, OLD.len(), NEW.len()));
    }

    #[tokio::test]
    async fn decodes_pdf_delta_and_rejects_unverified_bytes() {
        let (source, mut file) = DeltaSource::create().unwrap();
        file.write_all(OLD).await.unwrap();
        file.flush().await.unwrap();
        drop(file);
        let new_hash = format!("{:x}", md5::Md5::digest(NEW));
        let old_hash = format!("{:x}", md5::Md5::digest(OLD));
        assert_eq!(
            apply_pdf_delta(&source, &DELTA, NEW.len() as u64, &new_hash)
                .await
                .unwrap(),
            NEW
        );
        let wrong_hash = apply_pdf_delta(&source, &DELTA, NEW.len() as u64, &old_hash)
            .await
            .unwrap_err();
        assert_eq!(wrong_hash.status(), StatusCode::CONFLICT);
    }
}

async fn seal_browser_upload(
    state: AppState,
    token_hash: Vec<u8>,
    upload: store::PendingUpload,
) -> Result<(), Box<Response>> {
    let deadline = tokio::time::Instant::now() + state.config.upload_timeout;
    let _permit = tokio::time::timeout_at(deadline, state.uploads.acquire())
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT.into_response())?
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())?;
    let Some(staging_key) = upload.browser_staging_key() else {
        return Err(StatusCode::BAD_REQUEST.into_response().into());
    };
    let size =
        u64::try_from(upload.filesize).map_err(|_| StatusCode::BAD_REQUEST.into_response())?;
    let claimed = store::claim_pending_upload(&state.pool, &token_hash)
        .await
        .map_err(|error| server_error("claim browser upload", error))?;
    if !claimed {
        return Err(StatusCode::CONFLICT.into_response().into());
    }
    let verified = tokio::time::timeout_at(deadline, async {
        if !state
            .storage
            .copy_upload(&staging_key, &upload.blob_key)
            .await?
        {
            return Ok(false);
        }
        state
            .storage
            .verify_object(
                &upload.blob_key,
                size,
                &upload.upload_md5,
                state.config.upload_timeout,
            )
            .await
    })
    .await;
    let uncertain = !matches!(verified, Ok(Ok(_)));
    let failure = match verified {
        Ok(Ok(true)) => {
            match store::mark_pending_upload_uploaded(
                &state.pool,
                &token_hash,
                deadline,
                std::future::pending(),
            )
            .await
            {
                Ok(true) => return Ok(()),
                Ok(false) => StatusCode::CONFLICT.into_response(),
                Err(error) => return Err(server_error("complete browser upload", error).into()),
            }
        }
        Ok(Ok(false)) => (
            StatusCode::BAD_REQUEST,
            "stored upload does not match authorized bytes",
        )
            .into_response(),
        Ok(Err(error)) => s3_error("verify browser upload", error),
        Err(_) => StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    if let Err(error) = store::discard_pending_upload(&state.pool, &token_hash, uncertain).await {
        tracing::warn!(%error, "discard failed browser upload");
    }
    Err(failure.into())
}

pub(crate) async fn cleanup_pending_uploads(state: &AppState) {
    let cutoff = match store::pending_upload_cleanup_cutoff(&state.pool).await {
        Ok(cutoff) => cutoff,
        Err(error) => {
            tracing::warn!(%error, "start pending upload cleanup");
            return;
        }
    };
    loop {
        let garbage = match store::claim_pending_upload_garbage(&state.pool, 32, &cutoff).await {
            Ok(garbage) => garbage,
            Err(error) => {
                tracing::warn!(%error, "claim pending upload garbage");
                return;
            }
        };
        if garbage.is_empty() {
            return;
        }
        for candidate in garbage {
            let deleted = tokio::time::timeout(state.config.upload_timeout, async {
                state.storage.delete(&candidate.blob_key).await?;
                if let Some(key) = &candidate.staging_key {
                    state.storage.delete(key).await?;
                }
                Ok::<_, crate::s3::S3Error>(())
            })
            .await;
            match deleted {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(%error, "delete pending upload candidate");
                    continue;
                }
                Err(_) => {
                    tracing::warn!("pending upload cleanup deadline");
                    continue;
                }
            }
            if let Err(error) =
                store::delete_pending_upload_garbage(&state.pool, &candidate.token_hash).await
            {
                tracing::warn!(%error, "finish pending upload cleanup");
            }
        }
    }
}

pub(crate) async fn pending_upload_cleanup_loop(state: AppState) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        cleanup_pending_uploads(&state).await;
    }
}

/// One finite due-work pass. The durable claim outlives this process and every
/// remote failure; only an acknowledged claim COMMIT authorizes deletion.
pub(crate) async fn cleanup_retired_blobs(
    pool: &sqlx::PgPool,
    storage: &crate::s3::Storage,
    timeout: std::time::Duration,
) -> sqlx::Result<bool> {
    let cutoff = store::pending_upload_cleanup_cutoff(pool).await?;
    let mut after = String::new();
    let mut complete = true;
    loop {
        let keys = store::due_blob_keys(pool, &cutoff, &after).await?;
        if keys.is_empty() {
            return Ok(complete);
        }
        for key in keys {
            after.clone_from(&key);
            let Some(claim) = store::claim_retired_blob(pool, &key).await? else {
                continue;
            };
            // No transaction or blob lock spans the S3 operation. A concurrent
            // publisher sees Claimed, including throughout deletion retries.
            match tokio::time::timeout(timeout, storage.delete(&claim.blob_key)).await {
                Ok(Ok(())) => store::finish_retired_blob(pool, claim).await?,
                Ok(Err(error)) => {
                    tracing::warn!(%error, "retired blob deletion will retry");
                    complete = false;
                }
                Err(error) => {
                    tracing::warn!(%error, "retired blob deletion deadline");
                    complete = false;
                }
            }
        }
    }
}

/// Receive the raw attachment bytes for a pending upload token, verify them
/// against the authorized md5/filesize, and store an immutable candidate.
/// Rejects an unknown token. Verifying here (where the bytes are in hand) keeps
/// the integrity check server-side now that the bytes go straight to S3.
pub(crate) async fn upload_put(
    State(state): State<AppState>,
    Path(token): Path<String>,
    request: Request,
) -> Response {
    let deadline = tokio::time::Instant::now() + state.config.upload_timeout;
    match tokio::time::timeout_at(deadline, receive_upload(state, token, request, deadline)).await {
        Ok(response) => response,
        Err(_) => StatusCode::REQUEST_TIMEOUT.into_response(),
    }
}

async fn receive_upload(
    state: AppState,
    token: String,
    request: Request,
    deadline: tokio::time::Instant,
) -> Response {
    let (parts, body) = request.into_parts();
    let (body, body_polls) = crate::upload::observed_body(body);
    let token_hash = key_hash(&token);
    let upload = match store::pending_upload(&state.pool, &token_hash).await {
        Ok(Some(upload)) => upload,
        Ok(None) => {
            return (StatusCode::BAD_REQUEST, "unknown upload token").into_response();
        }
        Err(error) => return server_error("pending upload lookup", error),
    };
    if upload.web_session_hash.is_some() || upload.state != store::PendingUploadState::Authorized {
        return (StatusCode::CONFLICT, "upload token already used").into_response();
    }
    match upload.authorized(&state.pool, &state.config).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::FORBIDDEN, "upload access revoked").into_response(),
        Err(error) => return server_error("upload authorization", error),
    }
    let size = match u64::try_from(upload.filesize) {
        Ok(size) if size <= state.config.upload_max_bytes => size,
        _ => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
    };
    // Admission owns no application bytes. Queuing is included in total deadline.
    let permit = match tokio::time::timeout_at(
        deadline,
        crate::upload::admit(state.uploads.clone(), &body_polls),
    )
    .await
    {
        Ok(Ok(permit)) => permit,
        Ok(Err(error)) => {
            tracing::error!(%error, "upload admission");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let mut reader = match crate::upload::attachment_reader(
        body,
        &parts.headers,
        state.config.upload_max_bytes,
        size,
        upload.upload_md5.clone(),
    ) {
        Ok(reader) => reader,
        Err(status) => return status.into_response(),
    };
    let (mut reply, response) = tokio::sync::oneshot::channel();
    // The supervisor survives a dropped HTTP future. It finishes the durable
    // claim before observing cancellation, then drops SDK work before cleanup.
    tokio::spawn(async move {
        let _permit = permit;
        let response = match store::claim_pending_upload(&state.pool, &token_hash).await {
            Ok(true) => {
                let content_type = if upload.compressed {
                    "application/zip"
                } else {
                    "application/octet-stream"
                };
                let transfer = tokio::select! {
                    biased;
                    _ = reply.closed() => Err(StatusCode::BAD_REQUEST.into_response()),
                    result = tokio::time::timeout_at(
                        deadline,
                        state.storage.put(
                            &upload.blob_key,
                            &mut reader,
                            content_type,
                            state.config.upload_parts,
                        ),
                    ) => match result {
                        Ok(Ok(())) => Ok(()),
                        Ok(Err(error)) => Err(match reader.error {
                            Some(status) => status.into_response(),
                            None => s3_error("store file", error),
                        }),
                        Err(_) => Err(StatusCode::REQUEST_TIMEOUT.into_response()),
                    }
                };
                match transfer {
                    Ok(()) => {
                        match store::mark_pending_upload_uploaded(
                            &state.pool,
                            &token_hash,
                            deadline,
                            reply.closed(),
                        )
                        .await
                        {
                            Ok(true) => StatusCode::CREATED.into_response(),
                            Ok(false) => {
                                discard_upload(&state, &token_hash, false).await;
                                StatusCode::CONFLICT.into_response()
                            }
                            // Unknown acknowledgement must never cause object deletion.
                            Err(error) => server_error("complete pending upload", error),
                        }
                    }
                    Err(response) => {
                        // Before the first SDK chunk is full, a reader error
                        // precedes any network request. Preserve small-file retries.
                        if reader.error.is_some() && reader.bytes < 8 * 1024 * 1024 {
                            if let Err(error) =
                                store::reset_pending_upload(&state.pool, &token_hash).await
                            {
                                tracing::warn!(%error, "reset unstarted upload");
                            }
                        } else {
                            discard_upload(&state, &token_hash, true).await;
                        }
                        response
                    }
                }
            }
            Ok(false) => StatusCode::CONFLICT.into_response(),
            Err(error) => {
                // A failed claim does not prove ownership. Another contender
                // may already own Uploading; startup resolves unknown claims.
                server_error("claim pending upload", error)
            }
        };
        if reply.send(response).is_err() {
            tracing::debug!("upload requester disconnected");
        }
    });
    response.await.unwrap_or_else(|error| {
        tracing::error!(%error, "upload supervisor");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

async fn discard_upload(state: &AppState, token_hash: &[u8], uncertain: bool) {
    if let Err(error) = store::discard_pending_upload(&state.pool, token_hash, uncertain).await {
        tracing::warn!(%error, "discard failed upload");
        return;
    }
    cleanup_pending_uploads(state).await;
}

/// The client reads md5/mtime from this response's headers and then downloads
/// the bytes from `Location` — a short-lived pre-signed GET URL pointing straight
/// at the bucket, so the read path bypasses this server entirely (and the URL is
/// an unguessable, expiring capability the client follows without an API key).
pub(crate) async fn file_get(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path((_id, key)): Path<(String, String)>,
) -> Response {
    serve_file(&state, &context, &key, FileResponse::Redirect).await
}

pub(crate) async fn file_view_url(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path((_id, key)): Path<(String, String)>,
) -> Response {
    serve_file(&state, &context, &key, FileResponse::Url).await
}

enum FileResponse {
    Redirect,
    Url,
}

fn download_content_type(compressed: bool, content_type: Option<&str>) -> &str {
    if compressed {
        return "application/zip";
    }
    let valid_name = |name: &str| {
        name.len() <= 127
            && name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&byte))
    };
    content_type
        .filter(|value| {
            value
                .split_once('/')
                .is_some_and(|(kind, subtype)| valid_name(kind) && valid_name(subtype))
        })
        .unwrap_or("application/octet-stream")
}

async fn serve_file(
    state: &AppState,
    context: &RequestContext,
    key: &str,
    response: FileResponse,
) -> Response {
    if !valid_key(key) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let mut tx = match state.pool.begin().await {
        Ok(tx) => tx,
        Err(error) => return server_error("begin file signing", error),
    };
    let meta = match store::file_for_signing(&mut tx, key, request_access(), context, &state.config)
        .await
    {
        Ok(store::FileSigningOutcome::Allowed(meta)) => meta,
        Ok(store::FileSigningOutcome::Missing) => return StatusCode::NOT_FOUND.into_response(),
        Ok(store::FileSigningOutcome::Denied) => return StatusCode::FORBIDDEN.into_response(),
        Err(error) => return server_error("authorize file signing", error),
    };
    if let Err(error) = store::record_presign_ttl(&mut tx, state.storage.presign_ttl()).await {
        return server_error("record file signing lifetime", error);
    }
    let content_type = download_content_type(meta.compressed, meta.content_type.as_deref());
    let url = match state
        .storage
        .presign_get(&meta.blob_key, content_type)
        .await
    {
        Ok(url) => url,
        Err(error) => return s3_error("presign download", error),
    };
    // The library shared lock protects actual signing, not just URL metadata
    // lookup. An unknown COMMIT outcome must not release this URL to the client.
    if let Err(error) = tx.commit().await {
        return server_error("commit file signing lifetime", error);
    }
    if matches!(response, FileResponse::Url) {
        return (
            [
                (header::CONTENT_TYPE, "text/plain"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            url,
        )
            .into_response();
    }
    let mut headers = HeaderMap::new();
    headers.insert("location", header_value(&url));
    headers.insert(
        "zotero-file-modification-time",
        header_value(&meta.mtime.to_string()),
    );
    headers.insert("zotero-file-md5", header_value(&meta.blob_md5));
    headers.insert("zotero-file-size", header_value(&meta.filesize.to_string()));
    headers.insert(
        "zotero-file-compressed",
        header_value(if meta.compressed { "Yes" } else { "No" }),
    );
    (StatusCode::FOUND, headers).into_response()
}

#[cfg(test)]
mod tests {
    use super::download_content_type;

    #[test]
    fn selects_signed_download_content_type() {
        for (compressed, stored_type, expected) in [
            (false, Some("application/pdf"), "application/pdf"),
            (false, Some("text/plain"), "text/plain"),
            (true, Some("application/pdf"), "application/zip"),
            (false, None, "application/octet-stream"),
            (false, Some(""), "application/octet-stream"),
            (false, Some("not-a-media-type"), "application/octet-stream"),
            (false, Some("text/*"), "application/octet-stream"),
        ] {
            assert_eq!(
                download_content_type(compressed, stored_type),
                expected,
                "compressed={compressed}, stored_type={stored_type:?}"
            );
        }
    }
}
