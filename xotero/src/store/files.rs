use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};

use crate::config::Config;
use crate::domain::{
    ApiKeyId, GroupId, LibraryAccess, LibraryId, Permissions, Principal, RequestContext,
    RequestCredential, UserId,
};

use super::is_stored_file_attachment;
use super::MutationProof;

#[derive(Debug)]
pub enum LegacyReconciliationError {
    Database(sqlx::Error),
    Storage(crate::s3::S3Error),
    Invalid(&'static str),
}

impl std::fmt::Display for LegacyReconciliationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => write!(formatter, "legacy reconciliation database: {error}"),
            Self::Storage(error) => write!(formatter, "legacy reconciliation storage: {error}"),
            Self::Invalid(reason) => write!(formatter, "legacy reconciliation: {reason}"),
        }
    }
}

impl std::error::Error for LegacyReconciliationError {}

impl From<sqlx::Error> for LegacyReconciliationError {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

impl From<crate::s3::S3Error> for LegacyReconciliationError {
    fn from(error: crate::s3::S3Error) -> Self {
        Self::Storage(error)
    }
}

/// Resolve the finite 0015 candidate set before serving or background cleanup.
/// The complete pass is atomic. Pages bound application descriptor memory; the
/// 4096-row ceiling also bounds lock cardinality (at most 8192 blob identities).
/// Larger installations fail explicitly rather than partially correcting data.
///
/// # Errors
/// Fails on stale/malformed descriptors, unavailable retirement targets, storage
/// errors, or unverifiable bytes. COMMIT errors have unknown outcome; callers
/// must never compensate by deleting storage objects.
pub async fn reconcile_legacy_blobs(
    connection: &mut sqlx::PgConnection,
    storage: &crate::s3::Storage,
    timeout: std::time::Duration,
) -> Result<(), LegacyReconciliationError> {
    let mut tx = sqlx::Connection::begin(connection).await?;
    // Only this reconciler writes markers. Serialize passes before acquiring
    // libraries; no operational path ever requests this marker table lock.
    sqlx::query("lock table legacy_blob_reconciliation in share row exclusive mode")
        .execute(&mut *tx)
        .await?;
    let count: i64 = sqlx::query_scalar("select count(*) from legacy_blob_reconciliation")
        .fetch_one(&mut *tx)
        .await?;
    if count > 4096 {
        return Err(LegacyReconciliationError::Invalid(
            "candidate count exceeds bounded startup limit of 4096",
        ));
    }
    // All earlier locks for the entire pass precede every blob lock. execute
    // drains rows without retaining an installation-sized descriptor vector.
    sqlx::query(
        "select l.id from library l where exists \
         (select 1 from legacy_blob_reconciliation r where r.library_id = l.id) \
         order by l.id for update of l",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "select o.key from object o join legacy_blob_reconciliation r \
         on r.library_id = o.library_id and r.item_key = o.key \
         where o.kind = 'item' order by o.library_id, o.key for update of o",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "select f.item_key from file f join legacy_blob_reconciliation r \
         using (library_id, item_key) order by f.library_id, f.item_key for update of f",
    )
    .execute(&mut *tx)
    .await?;
    // Same global two-int namespace as lock_blob_keys. Sorting the UNION of
    // both pointer sets on the database side establishes order across pages,
    // including hash collisions and shared bare keys.
    sqlx::query(
        "do $$ declare blob_id integer; begin \
         for blob_id in \
             select hashtext(blob_key) from legacy_blob_reconciliation \
             union select hashtext(item_key) from legacy_blob_reconciliation \
             order by 1 \
         loop perform pg_advisory_xact_lock(1481593922, blob_id); end loop; \
         end $$",
    )
    .execute(&mut *tx)
    .await?;
    let mut after = (0i64, String::new());
    loop {
        // Fresh READ COMMITTED snapshots follow every lock wait. Captured
        // pointer, byte hash, size and compression must still match exactly.
        let rows = sqlx::query(
            "select r.*, \
             (f.blob_key, f.blob_md5, f.filesize, f.compressed) is not distinct from \
             (r.blob_key, r.blob_md5, r.filesize, r.compressed) as unchanged, \
             exists (select 1 from blob_retirements b \
                 where b.blob_key = r.blob_key \
                 and b.state in ('claimed', 'deleted')) as current_blocked, \
             exists (select 1 from blob_retirements b \
                 where b.blob_key = r.item_key \
                 and b.state in ('claimed', 'deleted')) as bare_blocked \
             from legacy_blob_reconciliation r \
             left join file f using (library_id, item_key) \
             where (r.library_id, r.item_key) > ($1, $2) \
             order by r.library_id, r.item_key limit 32",
        )
        .bind(after.0)
        .bind(&after.1)
        .fetch_all(&mut *tx)
        .await?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let library: i64 = row.try_get("library_id")?;
            let key: String = row.try_get("item_key")?;
            let current: String = row.try_get("blob_key")?;
            let hash: String = row.try_get("blob_md5")?;
            let size: i64 = row.try_get("filesize")?;
            // Historical metadata has no item-key constraint. In particular,
            // an empty bare key would address the bucket rather than an object.
            if key.is_empty() || key.contains('/') || matches!(key.as_str(), "." | "..") {
                return Err(LegacyReconciliationError::Invalid(
                    "unsupported recorded legacy item key",
                ));
            }
            if !row.try_get::<bool, _>("unchanged")? {
                return Err(LegacyReconciliationError::Invalid(
                    "recorded file descriptor changed",
                ));
            }
            if row.try_get::<bool, _>("current_blocked")? {
                return Err(LegacyReconciliationError::Invalid(
                    "current object is claimed or deleted",
                ));
            }
            if size < 0 || hash.len() != 32 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(LegacyReconciliationError::Invalid(
                    "invalid recorded byte size or blob MD5",
                ));
            }
            let size = u64::try_from(size)
                .map_err(|_| LegacyReconciliationError::Invalid("invalid recorded byte size"))?;
            if !storage
                .verify_object(&current, size, &hash, timeout)
                .await?
            {
                if row.try_get::<bool, _>("bare_blocked")? {
                    return Err(LegacyReconciliationError::Invalid(
                        "bare object is claimed or deleted",
                    ));
                }
                if !storage.verify_object(&key, size, &hash, timeout).await? {
                    return Err(LegacyReconciliationError::Invalid(
                        "neither current nor bare object verifies",
                    ));
                }
                // Blob locks protect the fresh retirement checks and earlier
                // file locks protect every descriptor through publication.
                sqlx::query(
                    "update file set blob_key = $3 where library_id = $1 and item_key = $2",
                )
                .bind(library)
                .bind(&key)
                .bind(&key)
                .execute(&mut *tx)
                .await?;
                retire_blob(&mut tx, &current).await?;
            }
            sqlx::query(
                "delete from legacy_blob_reconciliation where library_id = $1 and item_key = $2",
            )
            .bind(library)
            .bind(&key)
            .execute(&mut *tx)
            .await?;
            after = (library, key);
        }
    }
    tx.commit().await?;
    Ok(())
}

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

/// Client-visible metadata and immutable object pointer for an attachment file.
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
             and o.data->>'linkMode' in ('imported_file', 'imported_url') \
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
    Deleting,
}

#[derive(Clone)]
pub struct PendingUpload {
    pub library_id: LibraryId,
    pub group_id: Option<GroupId>,
    pub authorizer_key_hash: Vec<u8>,
    pub bootstrap_user_id: Option<UserId>,
    pub web_session_hash: Option<Vec<u8>>,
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

fn browser_staging_key(blob_key: &str) -> String {
    format!("{blob_key}.post")
}

struct UploadAuthority {
    api_key_id: Option<ApiKeyId>,
    principal: Principal,
    permissions: Permissions,
}

#[derive(Clone, Copy)]
struct FileScope {
    library_id: LibraryId,
    group_id: Option<GroupId>,
    write: bool,
}

impl UploadAuthority {
    async fn resolve(
        conn: &mut sqlx::PgConnection,
        config: &Config,
        key_hash: &[u8],
        bootstrap_user_id: Option<UserId>,
    ) -> sqlx::Result<Option<Self>> {
        match bootstrap_user_id {
            Some(user_id) => {
                if user_id != config.user_id {
                    return Ok(None);
                }
                let Some(permissions) = config.recovery_permissions(key_hash) else {
                    return Ok(None);
                };
                Ok(super::bootstrap_principal(conn, user_id)
                    .await?
                    .map(|principal| Self {
                        api_key_id: None,
                        principal,
                        permissions,
                    }))
            }
            None => Ok(super::authenticate_api_key(conn, key_hash).await?.map(
                |(api_key_id, principal, permissions)| Self {
                    api_key_id: Some(api_key_id),
                    principal,
                    permissions,
                },
            )),
        }
    }

    async fn allows(
        &self,
        conn: &mut sqlx::PgConnection,
        scope: FileScope,
        grant_rows: (bool, bool),
    ) -> sqlx::Result<bool> {
        let Some(group_id) = scope.group_id else {
            return Ok(self.principal.library_id == scope.library_id
                && self.permissions.library
                && (!scope.write || self.permissions.write)
                && self.permissions.files);
        };
        match super::groups::resolve_group_library_with_grants(
            conn,
            group_id,
            self.principal.user_id,
            self.api_key_id,
            self.api_key_id.is_none().then_some(self.permissions),
            grant_rows,
        )
        .await?
        {
            super::GroupLibraryResolution::Allowed(access) => {
                Ok(access.library_id == scope.library_id && (!scope.write || access.file_write))
            }
            super::GroupLibraryResolution::Denied | super::GroupLibraryResolution::Missing => {
                Ok(false)
            }
        }
    }
}

impl PendingUpload {
    pub(crate) fn browser_staging_key(&self) -> Option<String> {
        self.web_session_hash
            .as_ref()
            .map(|_| browser_staging_key(&self.blob_key))
    }

    pub(crate) async fn authorized(&self, pool: &PgPool, config: &Config) -> sqlx::Result<bool> {
        let mut conn = pool.acquire().await?;
        let Some(authority) = UploadAuthority::resolve(
            &mut conn,
            config,
            &self.authorizer_key_hash,
            self.bootstrap_user_id,
        )
        .await?
        else {
            return Ok(false);
        };
        authority
            .allows(
                &mut conn,
                FileScope {
                    library_id: self.library_id,
                    group_id: self.group_id,
                    write: true,
                },
                (true, true),
            )
            .await
    }
}

/// Discovery supplies lock candidates only. Rebinding discovered identities
/// fails closed rather than acquiring an earlier library lock out of order.
async fn lock_file_authorities(
    conn: &mut sqlx::PgConnection,
    access: LibraryAccess,
    context: &RequestContext,
    upload: Option<&PendingUpload>,
    write: bool,
    config: &Config,
) -> sqlx::Result<Option<i64>> {
    let scope = FileScope {
        library_id: access.library_id,
        group_id: access.group_id,
        write,
    };
    let (caller_hash, session) = match &context.credential {
        RequestCredential::ApiKey(token) => (Sha256::digest(token.as_bytes()).into(), None),
        RequestCredential::WebSession { proof, key_digest } => {
            let Some(candidate) =
                super::web_sessions::SessionCandidate::discover(conn, proof).await?
            else {
                return Ok(None);
            };
            if Some(candidate.key) != context.api_key_id.map(ApiKeyId::get)
                || candidate.user() != context.principal.user_id.get()
                || candidate.library() != context.principal.library_id.get()
            {
                return Ok(None);
            }
            (*key_digest, Some((proof, candidate)))
        }
    };
    if let Some(upload) = upload {
        let session_hash = session.as_ref().map(|(proof, _)| proof.token.as_slice());
        if upload.web_session_hash.as_deref() != session_hash {
            return Ok(None);
        }
    }
    let mut credentials = vec![(
        caller_hash.as_slice(),
        context
            .api_key_id
            .is_none()
            .then_some(context.principal.user_id),
    )];
    if let Some(upload) = upload {
        credentials.push((
            upload.authorizer_key_hash.as_slice(),
            upload.bootstrap_user_id,
        ));
    }
    let mut authorities = Vec::with_capacity(2);
    for &(hash, bootstrap_user_id) in &credentials {
        let Some(authority) =
            UploadAuthority::resolve(&mut *conn, config, hash, bootstrap_user_id).await?
        else {
            return Ok(None);
        };
        if authorities.is_empty()
            && (authority.api_key_id != context.api_key_id
                || authority.principal.user_id != context.principal.user_id
                || authority.principal.library_id != context.principal.library_id)
        {
            return Ok(None);
        }
        authorities.push(authority);
    }
    let mut libraries = vec![scope.library_id.get()];
    let mut users = Vec::new();
    let mut keys = Vec::new();
    for authority in &authorities {
        libraries.push(authority.principal.library_id.get());
        users.push(authority.principal.user_id.get());
        if let Some(key) = authority.api_key_id {
            keys.push(key.get());
        }
    }
    libraries.sort_unstable();
    libraries.dedup();
    let mut current_version = None;
    for library in libraries {
        let query = if library == scope.library_id.get() && scope.write {
            "select version from library where id = $1 for update"
        } else {
            "select version from library where id = $1 for share"
        };
        let version: Option<i64> = sqlx::query_scalar(query)
            .bind(library)
            .fetch_optional(&mut *conn)
            .await?;
        let Some(version) = version else {
            return Ok(None);
        };
        if library == scope.library_id.get() {
            current_version = Some(version);
        }
    }
    if let Some(group) = scope.group_id {
        let owner: Option<i64> = sqlx::query_scalar(
            "select owner_user_id from groups where id = $1 and library_id = $2 for share",
        )
        .bind(group.get())
        .bind(scope.library_id.get())
        .fetch_optional(&mut *conn)
        .await?;
        let Some(owner) = owner else {
            return Ok(None);
        };
        users.push(owner);
    }
    users.sort_unstable();
    users.dedup();
    sqlx::query("select id from users where id = any($1) order by id for share")
        .bind(&users)
        .fetch_all(&mut *conn)
        .await?;
    // Only the two credential owners need personal ownership mappings.
    let mut owners: Vec<i64> = authorities
        .iter()
        .map(|authority| authority.principal.user_id.get())
        .collect();
    owners.sort_unstable();
    owners.dedup();
    let mappings = sqlx::query(
        "select user_id from personal_libraries \
         where user_id = any($1) order by user_id for share",
    )
    .bind(&owners)
    .fetch_all(&mut *conn)
    .await?;
    if mappings.len() != owners.len() {
        return Ok(None);
    }
    if let Some((_, candidate)) = &session {
        if !candidate.lock_identity(conn).await? {
            return Ok(None);
        }
    }
    keys.sort_unstable();
    keys.dedup();
    for query in [
        "select id from api_keys where id = any($1) order by id for share",
        "select api_key_id from api_key_user_permissions \
         where api_key_id = any($1) order by api_key_id for share",
    ] {
        let rows = sqlx::query(query).bind(&keys).fetch_all(&mut *conn).await?;
        if rows.len() != keys.len() {
            return Ok(None);
        }
    }
    let mut all_grants: Vec<i64> = Vec::new();
    let mut explicit_grants: Vec<i64> = Vec::new();
    if let Some(group) = scope.group_id {
        let memberships = sqlx::query(
            "select user_id from group_memberships \
             where group_id = $1 and user_id = any($2) order by user_id for share",
        )
        .bind(group.get())
        .bind(&owners)
        .fetch_all(&mut *conn)
        .await?;
        if memberships.len() != owners.len() {
            return Ok(None);
        }
        all_grants = sqlx::query_scalar(
            "select api_key_id from api_key_all_groups_permissions \
             where api_key_id = any($1) order by api_key_id for share",
        )
        .bind(&keys)
        .fetch_all(&mut *conn)
        .await?;
        explicit_grants = sqlx::query_scalar(
            "select api_key_id from api_key_group_permissions \
             where group_id = $1 and api_key_id = any($2) order by api_key_id for share",
        )
        .bind(group.get())
        .bind(&keys)
        .fetch_all(&mut *conn)
        .await?;
    }
    // Re-read after all waits. Missing optional grants must not become new,
    // unlocked positive evidence if a concurrent transaction inserts them.
    for ((hash, bootstrap_user_id), discovered) in credentials.into_iter().zip(authorities) {
        let Some(current) =
            UploadAuthority::resolve(&mut *conn, config, hash, bootstrap_user_id).await?
        else {
            return Ok(None);
        };
        if current.api_key_id != discovered.api_key_id
            || current.principal.user_id != discovered.principal.user_id
            || current.principal.library_id != discovered.principal.library_id
        {
            return Ok(None);
        }
        let grant_rows = (
            current
                .api_key_id
                .is_some_and(|id| all_grants.contains(&id.get())),
            current
                .api_key_id
                .is_some_and(|id| explicit_grants.contains(&id.get())),
        );
        if !current.allows(&mut *conn, scope, grant_rows).await? {
            return Ok(None);
        }
    }
    if let Some((proof, candidate)) = session {
        let valid = if scope.write {
            let Some(csrf) = &proof.csrf else {
                return Ok(None);
            };
            candidate.valid_item_write(conn, proof, csrf).await?
        } else {
            candidate.valid_read(conn, proof).await?
        };
        if !valid {
            return Ok(None);
        }
    }
    Ok(current_version)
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
    if lock_file_authorities(conn, access, context, None, false, config)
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

/// Caller holds exclusive libraries and the complete sorted blob-lock set.
/// Later batch removal callers must acquire that set before retiring any key.
pub(super) async fn retire_blob(conn: &mut sqlx::PgConnection, blob_key: &str) -> sqlx::Result<()> {
    // This fresh statement follows blob waits too. Transaction-start time and
    // a policy snapshot taken before a delayed signer are not safe clocks.
    sqlx::query(
        "insert into blob_retirements (blob_key, not_before) \
         select $1, clock_timestamp() \
             + (max_issued_presign_ttl + 60) * interval '1 second' \
         from storage_policy where singleton \
         on conflict (blob_key) do update \
         set not_before = greatest(blob_retirements.not_before, excluded.not_before)",
    )
    .bind(blob_key)
    .execute(conn)
    .await?;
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
        retire_blob(conn, &blob).await?;
    }
    Ok(())
}

const PENDING_UPLOAD_COLUMNS: &str = "\
    library_id, group_id, authorizer_key_hash, bootstrap_user_id, \
    item_key, expected_md5, blob_key, md5, upload_md5, filename, filesize, \
    mtime, compressed, state, web_session_hash";

fn pending_upload_from_row(row: PgRow) -> PendingUpload {
    let bootstrap_user_id = row
        .get::<Option<i64>, _>("bootstrap_user_id")
        .map(|id| UserId::new(id).expect("pending upload user IDs are positive"));
    PendingUpload {
        library_id: LibraryId::new(row.get("library_id"))
            .expect("pending upload library IDs are positive"),
        group_id: row
            .get::<Option<i64>, _>("group_id")
            .map(|id| GroupId::new(id).expect("pending upload group IDs are positive")),
        authorizer_key_hash: row.get("authorizer_key_hash"),
        bootstrap_user_id,
        web_session_hash: row.get("web_session_hash"),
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
            "deleting" => PendingUploadState::Deleting,
            _ => unreachable!("pending upload state constraint"),
        },
    }
}

pub async fn create_pending_upload(
    pool: &PgPool,
    token_hash: &[u8],
    upload: &PendingUpload,
) -> sqlx::Result<()> {
    sqlx::query(
        "insert into pending_uploads ( \
             token_hash, library_id, group_id, authorizer_key_hash, bootstrap_user_id, \
             item_key, expected_md5, blob_key, md5, upload_md5, filename, \
             filesize, mtime, compressed, web_session_hash, state \
         ) values ( \
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, \
             'authorized' \
         )",
    )
    .bind(token_hash)
    .bind(upload.library_id.get())
    .bind(upload.group_id.map(GroupId::get))
    .bind(&upload.authorizer_key_hash)
    .bind(upload.bootstrap_user_id.map(UserId::get))
    .bind(&upload.item_key)
    .bind(&upload.expected_md5)
    .bind(&upload.blob_key)
    .bind(&upload.md5)
    .bind(&upload.upload_md5)
    .bind(&upload.filename)
    .bind(upload.filesize)
    .bind(upload.mtime)
    .bind(upload.compressed)
    .bind(&upload.web_session_hash)
    .execute(pool)
    .await?;
    Ok(())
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

pub async fn claim_pending_upload(pool: &PgPool, token_hash: &[u8]) -> sqlx::Result<bool> {
    let changed = sqlx::query(
        "update pending_uploads set state = 'uploading' \
         where token_hash = $1 and state = 'authorized' and expires_at > now()",
    )
    .bind(token_hash)
    .execute(pool)
    .await?
    .rows_affected();
    Ok(changed == 1)
}

pub async fn reset_pending_upload(pool: &PgPool, token_hash: &[u8]) -> sqlx::Result<()> {
    sqlx::query(
        "update pending_uploads \
         set state = case when expires_at > now() then 'authorized' else 'discarded' end \
         where token_hash = $1 and state = 'uploading'",
    )
    .bind(token_hash)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn discard_pending_upload(
    pool: &PgPool,
    token_hash: &[u8],
    uncertain: bool,
) -> sqlx::Result<()> {
    sqlx::query(
        "update pending_uploads set state = 'discarded', gc_attempted_at = null, \
             expires_at = case when $2 then 'infinity'::timestamptz else expires_at end \
         where token_hash = $1 and state = 'uploading'",
    )
    .bind(token_hash)
    .bind(uncertain)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn mark_pending_upload_uploaded(
    pool: &PgPool,
    token_hash: &[u8],
    deadline: tokio::time::Instant,
    cancelled: impl std::future::Future<Output = ()>,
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
        _ = cancelled => return Ok(false),
        _ = tokio::time::sleep_until(deadline) => return Ok(false),
        result = prepare => result?,
    };
    if tokio::time::Instant::now() >= deadline {
        return Ok(false);
    }
    tx.commit().await?;
    Ok(changed)
}

pub async fn reset_interrupted_pending_uploads(
    connection: &mut sqlx::PgConnection,
) -> sqlx::Result<()> {
    // Infinite expiry is a non-purgeable cleanup identity, never a live token:
    // Discarded/Deleting cannot publish. Remote initiation may finish after a
    // canceled request's first empty listing, so uncertain identities survive.
    sqlx::query(
        "update pending_uploads set state = 'discarded', expires_at = 'infinity', \
             gc_attempted_at = null \
         where state = 'uploading' or expires_at = 'infinity'::timestamptz",
    )
    .execute(connection)
    .await?;
    Ok(())
}

pub struct PendingUploadGarbage {
    pub token_hash: Vec<u8>,
    pub blob_key: String,
    pub staging_key: Option<String>,
}

pub async fn pending_upload_cleanup_cutoff(pool: &PgPool) -> sqlx::Result<String> {
    sqlx::query_scalar("select clock_timestamp()::text")
        .fetch_one(pool)
        .await
}

pub async fn claim_pending_upload_garbage(
    pool: &PgPool,
    limit: i64,
    cutoff: &str,
) -> sqlx::Result<Vec<PendingUploadGarbage>> {
    // Retained identities recur, but a pass must not revisit its own attempts.
    // The global fence also covers expired registration changing Deleting to
    // Discarded; monotonic attempts preserve it across overlapping passes.
    let rows = sqlx::query(
        "with candidates as ( \
             select token_hash from pending_uploads \
             where created_at <= $2::text::timestamptz \
               and (gc_attempted_at is null or gc_attempted_at < $2::text::timestamptz) \
               and (web_session_hash is null or expires_at <= $2::text::timestamptz \
                    or expires_at = 'infinity'::timestamptz) \
               and ((state = 'discarded' and (expires_at <> 'infinity'::timestamptz \
                    or gc_attempted_at is null \
                    or gc_attempted_at < $2::text::timestamptz - interval '1 minute')) \
                or (expires_at <= $2::text::timestamptz and state not in ('uploading', 'deleting')) \
                or (state = 'deleting' \
                    and coalesce(gc_attempted_at, '-infinity') \
                        < $2::text::timestamptz - interval '1 minute')) \
             order by coalesce(gc_attempted_at, created_at), token_hash \
             limit $1 for update skip locked \
         ) \
         update pending_uploads p set state = 'deleting', \
             gc_attempted_at = greatest(p.gc_attempted_at, clock_timestamp(), $2::text::timestamptz) \
         from candidates c where p.token_hash = c.token_hash \
         returning p.token_hash, p.blob_key, p.web_session_hash is not null as browser",
    )
    .bind(limit)
    .bind(cutoff)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let blob_key: String = row.get("blob_key");
            PendingUploadGarbage {
                token_hash: row.get("token_hash"),
                staging_key: row
                    .get::<bool, _>("browser")
                    .then(|| browser_staging_key(&blob_key)),
                blob_key,
            }
        })
        .collect())
}

pub async fn delete_pending_upload_garbage(pool: &PgPool, token_hash: &[u8]) -> sqlx::Result<()> {
    sqlx::query(
        "with removed as ( \
             delete from pending_uploads where token_hash = $1 and state = 'deleting' \
                 and expires_at <> 'infinity'::timestamptz \
         ) \
         update pending_uploads set state = 'discarded', \
             gc_attempted_at = greatest(gc_attempted_at, clock_timestamp()) \
         where token_hash = $1 and state = 'deleting' \
             and expires_at = 'infinity'::timestamptz",
    )
    .bind(token_hash)
    .execute(pool)
    .await?;
    Ok(())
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
        if access.group_id.is_some()
            || !matches!(
                proof.context.credential,
                RequestCredential::WebSession { .. }
            )
        {
            return Ok(Self::Denied);
        }
        let mut tx = pool.begin().await?;
        let Some(current_version) =
            lock_file_authorities(&mut tx, access, proof.context, None, true, proof.config).await?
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
               and o.data->>'linkMode' in ('imported_file', 'imported_url') \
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

pub async fn due_blob_keys(pool: &PgPool, cutoff: &str, after: &str) -> sqlx::Result<Vec<String>> {
    // Discovery takes no queue-row locks. Keyset pagination makes a pass finite
    // even when live references prevent claiming the earliest due rows.
    sqlx::query_scalar(
        "select blob_key from blob_retirements \
         where blob_key > $1 and state <> 'deleted' \
           and not_before <= $2::text::timestamptz \
           and retry_after <= $2::text::timestamptz \
         order by blob_key limit 32",
    )
    .bind(after)
    .bind(cutoff)
    .fetch_all(pool)
    .await
}

pub struct ClaimedBlob {
    pub blob_key: String,
}

pub async fn claim_retired_blob(
    pool: &PgPool,
    blob_key: &str,
) -> sqlx::Result<Option<ClaimedBlob>> {
    let mut tx = pool.begin().await?;
    lock_blob_keys(&mut tx, &[blob_key]).await?;
    // Never fold the advisory lock into this statement: READ COMMITTED needs a
    // new snapshot after waiting for a publisher. Count every file row globally.
    let due: Option<bool> = sqlx::query_scalar(
        "select state <> 'deleted' and not_before <= clock_timestamp() \
             and retry_after <= clock_timestamp() \
             and not exists (select 1 from file where blob_key = $1) \
         from blob_retirements where blob_key = $1 for update",
    )
    .bind(blob_key)
    .fetch_optional(&mut *tx)
    .await?;
    if due != Some(true) {
        return Ok(None);
    }
    sqlx::query(
        "update blob_retirements set state = 'claimed', attempts = attempts + 1, \
             retry_after = clock_timestamp() + interval '1 minute' \
         where blob_key = $1",
    )
    .bind(blob_key)
    .execute(&mut *tx)
    .await?;
    // An error here is unknown outcome: only a later freshly checked pass may
    // delete. The caller receives no claim until COMMIT is acknowledged.
    tx.commit().await?;
    Ok(Some(ClaimedBlob {
        blob_key: blob_key.to_owned(),
    }))
}

pub async fn finish_retired_blob(pool: &PgPool, claim: ClaimedBlob) -> sqlx::Result<()> {
    // Claimed remains a permanent publication barrier even if delete succeeded
    // but this statement/acknowledgement fails. Retrying S3 delete is idempotent.
    sqlx::query(
        "update blob_retirements set state = 'deleted', deleted_at = clock_timestamp() \
         where blob_key = $1 and state = 'claimed'",
    )
    .bind(claim.blob_key)
    .execute(pool)
    .await?;
    Ok(())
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

    let Some(current_version) =
        lock_file_authorities(&mut *tx, access, context, Some(&upload), true, config).await?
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
    let current =
        sqlx::query("select md5, blob_key from file where library_id = $1 and item_key = $2")
            .bind(library_id.get())
            .bind(item_key)
            .fetch_optional(&mut *tx)
            .await?;
    let current_md5 = current.as_ref().map(|row| row.get::<&str, _>("md5"));
    let old_blob = current.as_ref().map(|row| row.get::<&str, _>("blob_key"));
    let precondition_matches = match (upload.expected_md5.as_deref(), current_md5) {
        (None, None) => true,
        (Some(expected), Some(current)) => expected.eq_ignore_ascii_case(current),
        _ => false,
    };
    if !precondition_matches {
        sqlx::query("update pending_uploads set state = 'discarded' where token_hash = $1")
            .bind(token_hash)
            .execute(&mut *tx)
            .await?;
        return Ok(FileRegistrationOutcome::Conflict(current_version));
    }
    let mut blobs = vec![upload.blob_key.as_str()];
    if let Some(old_blob) = old_blob {
        blobs.push(old_blob);
    }
    let staging_key = upload.browser_staging_key();
    if let Some(key) = &staging_key {
        blobs.push(key);
    }
    lock_blob_keys(&mut *tx, &blobs).await?;
    // Fresh post-lock state forbids publication after a GC claim, including a
    // failed deletion or crash between remote success and tombstone persistence.
    let blocked: bool = sqlx::query_scalar(
        "select exists (select 1 from blob_retirements \
         where blob_key = $1 and state in ('claimed', 'deleted'))",
    )
    .bind(&upload.blob_key)
    .fetch_one(&mut *tx)
    .await?;
    if blocked {
        return Ok(FileRegistrationOutcome::InvalidUpload);
    }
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
    if let Some(old_blob) = old_blob.filter(|key| *key != upload.blob_key) {
        retire_blob(&mut *tx, old_blob).await?;
    }
    let version = current_version + 1;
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
    .execute(&mut *tx)
    .await?;
    stamp_attachment_file(
        tx,
        library_id,
        item_key,
        version,
        &upload.md5,
        upload.mtime,
        &upload.filename,
    )
    .await?;
    if let Some(staging_key) = staging_key {
        sqlx::query(
            "insert into blob_retirements (blob_key, not_before) \
             select $2, expires_at from pending_uploads where token_hash = $1",
        )
        .bind(token_hash)
        .bind(staging_key)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("delete from pending_uploads where token_hash = $1")
        .bind(token_hash)
        .execute(&mut *tx)
        .await?;
    Ok(FileRegistrationOutcome::Done(version))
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
