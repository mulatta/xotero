use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};

use crate::config::Config;
use crate::domain::{
    GroupId, LibraryAccess, LibraryId, RequestContext, RequestCredential, SessionId, UserId,
};

use super::is_stored_file_attachment;
use super::mutation_authority::{Credential, FileMode, Permission};
use super::MutationProof;
use crate::s3::{UPLOAD_BODY_SECONDS, UPLOAD_POLICY_SECONDS};

#[derive(PartialEq, Eq)]
pub struct FileMeta {
    pub md5: String,
    pub blob_md5: String,
    pub mtime: i64,
    pub filesize: i64,
    pub compressed: bool,
    pub blob_key: String,
    pub content_type: Option<String>,
    pub filename: Option<String>,
}

pub async fn file_meta<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<Option<FileMeta>> {
    let row = sqlx::query(
        "select f.md5, f.blob_md5, f.mtime, f.filesize, f.compressed, f.blob_key, \
                o.data->>'contentType' as content_type, o.data->>'filename' as filename \
         from file f \
         join object o on o.library_id = f.library_id \
             and o.kind = 'item' \
             and o.key = f.item_key \
             and o.data->>'itemType' = 'attachment' \
             and o.data->>'linkMode' in ('imported_file', 'imported_url', 'embedded_image') \
         where f.library_id = $1 and f.item_key = $2",
    )
    .bind(library_id.get())
    .bind(item_key)
    .fetch_optional(executor)
    .await?;
    Ok(row.map(|r| FileMeta {
        md5: r.get("md5"),
        blob_md5: r.get("blob_md5"),
        mtime: r.get("mtime"),
        filesize: r.get("filesize"),
        compressed: r.get("compressed"),
        blob_key: r.get("blob_key"),
        content_type: r.get("content_type"),
        filename: r.get("filename"),
    }))
}

pub async fn stored_file_attachment_exists(
    pool: &PgPool,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<bool> {
    let data: Option<Value> = sqlx::query_scalar(
        "select data from object where library_id = $1 and kind = 'item' and key = $2",
    )
    .bind(library_id.get())
    .bind(item_key)
    .fetch_optional(pool)
    .await?;
    Ok(data.as_ref().is_some_and(is_stored_file_attachment))
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum PendingUploadState {
    Authorized,
    Uploading,
    Uploaded,
    Discarded,
}

#[derive(Clone)]
pub struct PendingUpload {
    pub library_id: LibraryId,
    pub group_id: Option<GroupId>,
    pub authorizer: UploadAuthorizer,
    pub item_key: String,
    pub expected_md5: Option<String>,
    pub blob_key: String,
    pub md5: String,
    pub upload_md5: String,
    pub filename: String,
    pub filesize: i64,
    pub mtime: i64,
    pub compressed: bool,
    pub state: PendingUploadState,
}

struct AuthorizerColumns<'a> {
    key_hash: Option<&'a [u8]>,
    bootstrap_user_id: Option<i64>,
    session_id: Option<i64>,
}

#[derive(Clone)]
pub enum UploadAuthorizer {
    Key {
        hash: Vec<u8>,
        bootstrap_user_id: Option<UserId>,
    },
    Session(SessionId),
}

impl UploadAuthorizer {
    fn credential(&self, caller: &RequestCredential) -> Option<Credential<'_>> {
        match (self, caller) {
            (
                Self::Key {
                    hash,
                    bootstrap_user_id,
                },
                RequestCredential::ApiKey(_),
            ) => Some(Credential::Key {
                hash,
                bootstrap_user_id: *bootstrap_user_id,
            }),
            (Self::Session(authorizer), RequestCredential::Session(session))
                if authorizer == session =>
            {
                Some(Credential::Session(*authorizer))
            }
            _ => None,
        }
    }

    pub fn admits(&self, caller: &RequestCredential) -> bool {
        self.credential(caller).is_some()
    }

    fn columns(&self) -> AuthorizerColumns<'_> {
        let none = AuthorizerColumns {
            key_hash: None,
            bootstrap_user_id: None,
            session_id: None,
        };
        match self {
            Self::Key {
                hash,
                bootstrap_user_id,
            } => AuthorizerColumns {
                key_hash: Some(hash),
                bootstrap_user_id: bootstrap_user_id.map(UserId::get),
                ..none
            },
            Self::Session(session) => AuthorizerColumns {
                session_id: Some(session.get()),
                ..none
            },
        }
    }

    fn from_row(row: &PgRow) -> Self {
        let key_hash: Option<Vec<u8>> = row.get("authorizer_key_hash");
        let session: Option<i64> = row.get("session_id");
        match (key_hash, session) {
            (Some(hash), None) => Self::Key {
                hash,
                bootstrap_user_id: row
                    .get::<Option<i64>, _>("bootstrap_user_id")
                    .map(|id| UserId::new(id).expect("pending upload user IDs are positive")),
            },
            (None, Some(session)) => Self::Session(
                SessionId::new(session).expect("pending upload session IDs are positive"),
            ),
            _ => unreachable!("pending upload authorizer constraint"),
        }
    }
}

impl PendingUpload {
    fn authorizer(&self, context: &RequestContext) -> Option<Credential<'_>> {
        self.authorizer.credential(&context.credential)
    }
}

pub async fn upload_authorized(
    pool: &PgPool,
    access: LibraryAccess,
    context: &RequestContext,
    upload: &PendingUpload,
    config: &Config,
) -> sqlx::Result<bool> {
    let Some(authorizer) = upload.authorizer(context) else {
        return Ok(false);
    };
    let proof = MutationProof {
        access,
        context,
        config,
    };
    let mut tx = pool.begin().await?;
    let allowed = proof
        .lock_authority(&mut tx, Permission::File(FileMode::Write(Some(authorizer))))
        .await?
        .is_some();
    tx.rollback().await?;
    Ok(allowed)
}

pub enum FileSigningOutcome {
    Allowed(FileMeta),
    Missing,
    Denied,
}

/// The caller's transaction must span this validation, the policy update,
/// actual signing, and COMMIT. No URL may escape an unknown COMMIT outcome.
pub async fn file_for_signing(
    conn: &mut sqlx::PgConnection,
    item_key: &str,
    access: LibraryAccess,
    context: &RequestContext,
    config: &Config,
) -> sqlx::Result<FileSigningOutcome> {
    let proof = MutationProof {
        access,
        context,
        config,
    };
    if proof
        .lock_authority(conn, Permission::File(FileMode::Read))
        .await?
        .is_none()
    {
        return Ok(FileSigningOutcome::Denied);
    }
    // Separate statement after every authority/library wait sees the pointer
    // protected by the shared target-library lock, not discovery's snapshot.
    Ok(
        match file_meta(&mut *conn, access.library_id, item_key).await? {
            Some(meta) => FileSigningOutcome::Allowed(meta),
            None => FileSigningOutcome::Missing,
        },
    )
}

pub async fn record_presign_ttl(conn: &mut sqlx::PgConnection, ttl: u32) -> sqlx::Result<()> {
    // Policy is last in signer order. Retirement reads it without a row lock.
    sqlx::query(
        "update storage_policy \
         set max_issued_presign_ttl = greatest(max_issued_presign_ttl, $1) \
         where singleton",
    )
    .bind(i64::from(ttl))
    .execute(conn)
    .await?;
    Ok(())
}

/// Call only inside a transaction, after all library/authority/object locks.
/// Sort actual advisory IDs so hash collisions serialize rather than deadlock.
pub(super) async fn lock_blob_keys(
    conn: &mut sqlx::PgConnection,
    keys: &[&str],
) -> sqlx::Result<()> {
    let ids: Vec<i32> = sqlx::query_scalar(
        "select distinct hashtext(key) as id from unnest($1::text[]) as key order by id",
    )
    .bind(keys)
    .fetch_all(&mut *conn)
    .await?;
    for id in ids {
        // Two-int namespace is disjoint from single-bigint identity locks.
        sqlx::query("select pg_advisory_xact_lock(1481593922, $1)")
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Caller holds the exclusive library lock. Lock every touched object's current
/// references before batch mutations, including intermediate duplicate-key
/// conversions and stale file rows hidden by the attachment metadata join.
pub(super) async fn lock_file_references(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    item_keys: &[&str],
) -> sqlx::Result<()> {
    sqlx::query(
        "select key from object where library_id = $1 and kind = 'item' \
         and key = any($2) order by key for update",
    )
    .bind(library_id.get())
    .bind(item_keys)
    .fetch_all(&mut *conn)
    .await?;
    let blobs: Vec<String> = sqlx::query_scalar(
        "select blob_key from file where library_id = $1 and item_key = any($2)",
    )
    .bind(library_id.get())
    .bind(item_keys)
    .fetch_all(&mut *conn)
    .await?;
    let keys: Vec<&str> = blobs.iter().map(String::as_str).collect();
    lock_blob_keys(conn, &keys).await
}

/// Caller holds ordered library/object locks and the complete batch blob-lock
/// set. Retire actual removals even while another global reference remains, so
/// the last reference's removal always renews the safe URL grace.
pub(super) async fn remove_file_reference(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<()> {
    let blob: Option<String> = sqlx::query_scalar(
        "delete from file where library_id = $1 and item_key = $2 returning blob_key",
    )
    .bind(library_id.get())
    .bind(item_key)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(blob) = blob {
        super::retirements::retire(conn, &blob).await?;
    }
    Ok(())
}

const PENDING_UPLOAD_COLUMNS: &str = "\
    library_id, group_id, authorizer_key_hash, bootstrap_user_id, \
    item_key, expected_md5, blob_key, md5, upload_md5, filename, filesize, \
    mtime, compressed, state, session_id";

fn pending_upload_from_row(row: PgRow) -> PendingUpload {
    PendingUpload {
        library_id: LibraryId::new(row.get("library_id"))
            .expect("pending upload library IDs are positive"),
        group_id: row
            .get::<Option<i64>, _>("group_id")
            .map(|id| GroupId::new(id).expect("pending upload group IDs are positive")),
        authorizer: UploadAuthorizer::from_row(&row),
        item_key: row.get("item_key"),
        expected_md5: row.get("expected_md5"),
        blob_key: row.get("blob_key"),
        md5: row.get("md5"),
        upload_md5: row.get("upload_md5"),
        filename: row.get("filename"),
        filesize: row.get("filesize"),
        mtime: row.get("mtime"),
        compressed: row.get("compressed"),
        state: match row.get::<String, _>("state").as_str() {
            "authorized" => PendingUploadState::Authorized,
            "uploading" => PendingUploadState::Uploading,
            "uploaded" => PendingUploadState::Uploaded,
            "discarded" => PendingUploadState::Discarded,
            _ => unreachable!("pending upload state constraint"),
        },
    }
}

pub async fn pending_upload(
    pool: &PgPool,
    token_hash: &[u8],
) -> sqlx::Result<Option<PendingUpload>> {
    let query = format!(
        "select {PENDING_UPLOAD_COLUMNS} \
         from pending_uploads where token_hash = $1 and expires_at > now()"
    );
    let row = sqlx::query(&query)
        .bind(token_hash)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(pending_upload_from_row))
}

pub async fn claim_pending_upload(
    pool: &PgPool,
    token_hash: &[u8],
    upload_timeout: std::time::Duration,
) -> sqlx::Result<bool> {
    // S3 may apply a request abandoned at the deadline up to one more timeout later.
    let changed = sqlx::query(
        "update pending_uploads set state = 'uploading', \
             expires_at = greatest(expires_at, clock_timestamp() + make_interval(secs => $2)) \
         where token_hash = $1 and state = 'authorized' and expires_at > now()",
    )
    .bind(token_hash)
    .bind((upload_timeout * 2).as_secs_f64())
    .execute(pool)
    .await?
    .rows_affected();
    Ok(changed == 1)
}

pub async fn mark_pending_upload_uploaded(
    pool: &PgPool,
    token_hash: &[u8],
    deadline: tokio::time::Instant,
) -> sqlx::Result<bool> {
    let prepare = async {
        let mut tx = pool.begin().await?;
        sqlx::query("select token_hash from pending_uploads where token_hash = $1 for update")
            .bind(token_hash)
            .fetch_optional(&mut *tx)
            .await?;
        let changed = sqlx::query(
            "update pending_uploads set state = 'uploaded' \
             where token_hash = $1 and state = 'uploading' and expires_at > clock_timestamp()",
        )
        .bind(token_hash)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        Ok::<_, sqlx::Error>((tx, changed == 1))
    };
    // Dropping preparation rolls back, including a row-lock wait. Cancellation
    // cannot interrupt COMMIT: a lost acknowledgement is an unknown outcome,
    // never authority to compensate a possibly published candidate.
    let (tx, changed) = tokio::select! {
        biased;
        _ = tokio::time::sleep_until(deadline) => return Ok(false),
        result = prepare => result?,
    };
    if tokio::time::Instant::now() >= deadline {
        return Ok(false);
    }
    tx.commit().await?;
    Ok(changed)
}

pub enum FileRegistrationOutcome {
    Done(i64),
    Conflict(i64),
    InvalidItem,
    InvalidUpload,
    Denied,
    TimedOut,
}

pub enum FileRegistration<'a> {
    Uploaded,
    PdfDelta {
        source: &'a FileMeta,
        deadline: tokio::time::Instant,
    },
}

impl FileRegistrationOutcome {
    pub async fn rename_existing(
        pool: &PgPool,
        proof: &MutationProof<'_>,
        item_key: &str,
        md5: &str,
        filename: &str,
        filesize: i64,
        mtime: i64,
    ) -> sqlx::Result<Self> {
        let access = proof.access;
        if !matches!(proof.context.credential, RequestCredential::Session(_)) {
            return Ok(Self::Denied);
        }
        let mut tx = pool.begin().await?;
        let Some((_, current_version)) = proof
            .lock_authority(&mut tx, Permission::File(FileMode::Write(None)))
            .await?
        else {
            return Ok(Self::Denied);
        };
        let library_id = access.library_id;
        let file = sqlx::query(
            "select f.md5, f.filename, f.filesize, f.compressed, o.version as item_version, \
                    o.data->>'filename' as item_filename \
             from object o left join file f on f.library_id = o.library_id and f.item_key = o.key \
             where o.library_id = $1 and o.kind = 'item' and o.key = $2 \
               and o.data->>'itemType' = 'attachment' \
               and o.data->>'linkMode' in ('imported_file', 'imported_url', 'embedded_image') \
             for update of o",
        )
        .bind(library_id.get())
        .bind(item_key)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(file) = file else {
            return Ok(Self::InvalidItem);
        };
        let Some(current_md5) = file
            .get::<Option<&str>, _>("md5")
            .filter(|value| value.eq_ignore_ascii_case(md5))
        else {
            return Ok(Self::Conflict(current_version));
        };
        if file.get::<bool, _>("compressed") || file.get::<i64, _>("filesize") != filesize {
            return Ok(Self::InvalidUpload);
        }
        if file.get::<&str, _>("filename") == filename
            && file.get::<Option<&str>, _>("item_filename") == Some(filename)
        {
            tx.commit().await?;
            return Ok(Self::Done(file.get("item_version")));
        }
        let version = current_version + 1;
        sqlx::query(
            "update file set filename = $3, mtime = $4, version = $5 \
             where library_id = $1 and item_key = $2",
        )
        .bind(library_id.get())
        .bind(item_key)
        .bind(filename)
        .bind(mtime)
        .bind(version)
        .execute(&mut *tx)
        .await?;
        stamp_attachment_file(
            &mut tx,
            library_id,
            item_key,
            version,
            current_md5,
            mtime,
            filename,
        )
        .await?;
        tx.commit().await?;
        Ok(Self::Done(version))
    }
}

/// Atomically make one immutable candidate the registered attachment and consume
/// its capability. Library serialization makes the file compare-and-swap safe
/// for both existing rows and concurrent first uploads.
pub async fn register_file(
    pool: &PgPool,
    token_hash: &[u8],
    item_key: &str,
    access: LibraryAccess,
    context: &RequestContext,
    config: &Config,
    registration: FileRegistration<'_>,
) -> sqlx::Result<FileRegistrationOutcome> {
    let prepare = async {
        let mut tx = pool.begin().await?;
        let outcome = prepare_file_registration(
            &mut tx,
            token_hash,
            item_key,
            access,
            context,
            config,
            &registration,
        )
        .await?;
        Ok::<_, sqlx::Error>((tx, outcome))
    };
    let (tx, outcome) = match registration {
        FileRegistration::Uploaded => prepare.await?,
        FileRegistration::PdfDelta { deadline, .. } => {
            match tokio::time::timeout_at(deadline, prepare).await {
                Ok(result) if tokio::time::Instant::now() < deadline => result?,
                _ => return Ok(FileRegistrationOutcome::TimedOut),
            }
        }
    };
    tx.commit().await?;
    Ok(outcome)
}

async fn prepare_file_registration(
    tx: &mut sqlx::PgConnection,
    token_hash: &[u8],
    item_key: &str,
    access: LibraryAccess,
    context: &RequestContext,
    config: &Config,
    registration: &FileRegistration<'_>,
) -> sqlx::Result<FileRegistrationOutcome> {
    let library_id = access.library_id;
    let query = format!(
        "select {PENDING_UPLOAD_COLUMNS}, expires_at > now() as valid \
         from pending_uploads where token_hash = $1 for update"
    );
    let pending = sqlx::query(&query)
        .bind(token_hash)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(pending) = pending else {
        return Ok(FileRegistrationOutcome::InvalidUpload);
    };
    let valid = pending.get::<bool, _>("valid");
    let upload = pending_upload_from_row(pending);
    if !valid {
        sqlx::query("update pending_uploads set state = 'discarded' where token_hash = $1")
            .bind(token_hash)
            .execute(&mut *tx)
            .await?;
        return Ok(FileRegistrationOutcome::InvalidUpload);
    }
    let expected_state = match registration {
        FileRegistration::Uploaded => PendingUploadState::Uploaded,
        FileRegistration::PdfDelta { .. } => PendingUploadState::Uploading,
    };
    if upload.state != expected_state
        || upload.library_id != library_id
        || upload.group_id != access.group_id
        || upload.item_key != item_key
    {
        return Ok(FileRegistrationOutcome::InvalidUpload);
    }

    let Some(authorizer) = upload.authorizer(context) else {
        return Ok(FileRegistrationOutcome::Denied);
    };
    let proof = MutationProof {
        access,
        context,
        config,
    };
    let Some((_, current_version)) = proof
        .lock_authority(tx, Permission::File(FileMode::Write(Some(authorizer))))
        .await?
    else {
        return Ok(FileRegistrationOutcome::Denied);
    };
    let item: Option<Value> = sqlx::query_scalar(
        "select data from object \
         where library_id = $1 and kind = 'item' and key = $2 for update",
    )
    .bind(library_id.get())
    .bind(item_key)
    .fetch_optional(&mut *tx)
    .await?;
    if item
        .as_ref()
        .is_none_or(|data| !is_stored_file_attachment(data))
    {
        sqlx::query("update pending_uploads set state = 'discarded' where token_hash = $1")
            .bind(token_hash)
            .execute(&mut *tx)
            .await?;
        return Ok(FileRegistrationOutcome::InvalidItem);
    }
    if let FileRegistration::PdfDelta { source, .. } = registration {
        if file_meta(&mut *tx, library_id, item_key).await?.as_ref() != Some(*source) {
            return Ok(FileRegistrationOutcome::Conflict(current_version));
        }
    }
    let current = current_file(&mut *tx, library_id, item_key).await?;
    if !precondition_holds(upload.expected_md5.as_deref(), current.as_ref()) {
        sqlx::query("update pending_uploads set state = 'discarded' where token_hash = $1")
            .bind(token_hash)
            .execute(&mut *tx)
            .await?;
        return Ok(FileRegistrationOutcome::Conflict(current_version));
    }
    lock_file_blobs(&mut *tx, &upload.blob_key, current.as_ref()).await?;
    if matches!(registration, FileRegistration::PdfDelta { .. }) {
        let still_valid: bool = sqlx::query_scalar(
            "select expires_at > clock_timestamp() from pending_uploads where token_hash = $1",
        )
        .bind(token_hash)
        .fetch_one(&mut *tx)
        .await?;
        if !still_valid {
            return Ok(FileRegistrationOutcome::InvalidUpload);
        }
    }
    let version = current_version + 1;
    publish_file(
        &mut *tx,
        library_id,
        item_key,
        version,
        &upload,
        current.as_ref(),
    )
    .await?;
    sqlx::query("delete from pending_uploads where token_hash = $1")
        .bind(token_hash)
        .execute(&mut *tx)
        .await?;
    Ok(FileRegistrationOutcome::Done(version))
}

struct CurrentFile {
    md5: String,
    blob_key: String,
}

async fn current_file(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    item_key: &str,
) -> sqlx::Result<Option<CurrentFile>> {
    let row = sqlx::query("select md5, blob_key from file where library_id = $1 and item_key = $2")
        .bind(library_id.get())
        .bind(item_key)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|row| CurrentFile {
        md5: row.get("md5"),
        blob_key: row.get("blob_key"),
    }))
}

fn precondition_holds(expected: Option<&str>, current: Option<&CurrentFile>) -> bool {
    match (expected, current) {
        (None, None) => true,
        (Some(expected), Some(current)) => expected.eq_ignore_ascii_case(&current.md5),
        _ => false,
    }
}

async fn lock_file_blobs(
    conn: &mut sqlx::PgConnection,
    blob_key: &str,
    current: Option<&CurrentFile>,
) -> sqlx::Result<()> {
    let mut blobs = vec![blob_key];
    blobs.extend(current.map(|current| current.blob_key.as_str()));
    lock_blob_keys(conn, &blobs).await
}

async fn publish_file(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    item_key: &str,
    version: i64,
    upload: &PendingUpload,
    current: Option<&CurrentFile>,
) -> sqlx::Result<()> {
    if let Some(current) = current.filter(|current| current.blob_key != upload.blob_key) {
        super::retirements::retire(&mut *conn, &current.blob_key).await?;
    }
    sqlx::query(
        "insert into file \
         (library_id, item_key, blob_key, md5, blob_md5, filename, filesize, mtime, \
          compressed, version) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
         on conflict (library_id, item_key) \
         do update set blob_key = $3, md5 = $4, blob_md5 = $5, filename = $6, \
                       filesize = $7, mtime = $8, compressed = $9, version = $10",
    )
    .bind(library_id.get())
    .bind(item_key)
    .bind(&upload.blob_key)
    .bind(&upload.md5)
    .bind(&upload.upload_md5)
    .bind(&upload.filename)
    .bind(upload.filesize)
    .bind(upload.mtime)
    .bind(upload.compressed)
    .bind(version)
    .execute(&mut *conn)
    .await?;
    stamp_attachment_file(
        conn,
        library_id,
        item_key,
        version,
        &upload.md5,
        upload.mtime,
        &upload.filename,
    )
    .await
}

pub enum UploadAuthorization {
    Exists(i64),
    RetryAfter(u64),
    Issued,
    Conflict(i64),
    InvalidItem,
    Denied,
}

pub async fn authorize_upload(
    pool: &PgPool,
    proof: &MutationProof<'_>,
    token_hash: &[u8],
    upload: &PendingUpload,
) -> sqlx::Result<UploadAuthorization> {
    let library_id = upload.library_id;
    let mut tx = pool.begin().await?;
    let Some((_, current_version)) = proof
        .lock_authority(&mut tx, Permission::File(FileMode::Write(None)))
        .await?
    else {
        return Ok(UploadAuthorization::Denied);
    };
    let item: Option<Value> = sqlx::query_scalar(
        "select data from object \
         where library_id = $1 and kind = 'item' and key = $2 for update",
    )
    .bind(library_id.get())
    .bind(&upload.item_key)
    .fetch_optional(&mut *tx)
    .await?;
    if item
        .as_ref()
        .is_none_or(|data| !is_stored_file_attachment(data))
    {
        return Ok(UploadAuthorization::InvalidItem);
    }
    let current = current_file(&mut tx, library_id, &upload.item_key).await?;
    if !precondition_holds(upload.expected_md5.as_deref(), current.as_ref()) {
        return Ok(UploadAuthorization::Conflict(current_version));
    }
    lock_file_blobs(&mut tx, &upload.blob_key, current.as_ref()).await?;
    let held: bool = sqlx::query_scalar(
        "select exists (select 1 from file where blob_key = $1 and filesize = $2)",
    )
    .bind(&upload.blob_key)
    .bind(upload.filesize)
    .fetch_one(&mut *tx)
    .await?;
    if held {
        let version = current_version + 1;
        publish_file(
            &mut tx,
            library_id,
            &upload.item_key,
            version,
            upload,
            current.as_ref(),
        )
        .await?;
        tx.commit().await?;
        return Ok(UploadAuthorization::Exists(version));
    }
    if let super::retirements::Reclaim::RetryAfter(seconds) =
        super::retirements::reclaim(&mut tx, &upload.blob_key).await?
    {
        return Ok(UploadAuthorization::RetryAfter(seconds));
    }
    let authorizer = upload.authorizer.columns();
    sqlx::query(
        "insert into pending_uploads ( \
             token_hash, library_id, group_id, authorizer_key_hash, bootstrap_user_id, \
             item_key, expected_md5, blob_key, md5, upload_md5, filename, \
             filesize, mtime, compressed, session_id, state, expires_at \
         ) values ( \
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, \
             'authorized', clock_timestamp() + $16 * interval '1 second' \
         )",
    )
    .bind(token_hash)
    .bind(library_id.get())
    .bind(upload.group_id.map(GroupId::get))
    .bind(authorizer.key_hash)
    .bind(authorizer.bootstrap_user_id)
    .bind(&upload.item_key)
    .bind(&upload.expected_md5)
    .bind(&upload.blob_key)
    .bind(&upload.md5)
    .bind(&upload.upload_md5)
    .bind(&upload.filename)
    .bind(upload.filesize)
    .bind(upload.mtime)
    .bind(upload.compressed)
    .bind(authorizer.session_id)
    .bind(f64::from(UPLOAD_POLICY_SECONDS + UPLOAD_BODY_SECONDS))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(UploadAuthorization::Issued)
}

async fn stamp_attachment_file(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    item_key: &str,
    version: i64,
    md5: &str,
    mtime: i64,
    filename: &str,
) -> sqlx::Result<()> {
    sqlx::query("update library set version = $2 where id = $1")
        .bind(library_id.get())
        .bind(version)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "update object set version = $3, \
         data = data || jsonb_build_object( \
             'md5', $4::text, 'mtime', $5::bigint, 'filename', $6::text, 'version', $3) \
         where library_id = $1 and kind = 'item' and key = $2",
    )
    .bind(library_id.get())
    .bind(item_key)
    .bind(version)
    .bind(md5)
    .bind(mtime)
    .bind(filename)
    .execute(conn)
    .await?;
    Ok(())
}
