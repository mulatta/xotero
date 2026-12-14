use serde_json::Value;
use sqlx::migrate::{Migrate, MigrateError, Migrator};
use sqlx::{Connection, PgConnection, Row};

use crate::domain::LibraryId;

mod admin;
mod audit;
mod auth;
mod caller;
mod files;
mod fulltext;
mod group_management;
mod groups;
mod identity;
mod invitations;
mod keys;
mod mutation_authority;
mod objects;
mod sessions;
mod settings;
mod tags;
mod versions;
mod web_sessions;
pub use admin::{admin_audit, deny_admin, AdminMutation, AdminResult};
pub use auth::{
    authenticate_access_token, authorize_login, change_password, exchange_code, live_sessions,
    logout_session, password_login, refresh_session, revoke_own_session, session_principal,
    CodeGrant, Lifetimes, Pair, PasswordChange, Renewal, Revocation, Verification,
};
pub use files::{
    claim_pending_upload, claim_pending_upload_garbage, claim_retired_blob, create_pending_upload,
    delete_pending_upload_garbage, due_blob_keys, file_for_signing, file_meta, finish_retired_blob,
    mark_pending_upload_uploaded, pending_upload, pending_upload_cleanup_cutoff,
    record_presign_ttl, register_file, stored_file_attachment_exists, upload_authorized, FileMeta,
    FileRegistration, FileRegistrationOutcome, FileSigningOutcome, PendingUpload,
    PendingUploadState, UploadAuthorizer,
};
pub use fulltext::{
    fulltext_item, fulltext_versions, write_fulltext, write_fulltext_item, FulltextItemWrite,
};
pub use group_management::{deny_group, group_guard, GroupDenial};
pub use groups::{
    active_user_exists, api_key_group_grants, group_for_user, groups_for_user,
    resolve_group_library, GroupGrant, GroupLibraryResolution, GroupMetadata,
};
pub use identity::{
    administrator_initialized, authenticate_api_key, initialize_administrator, recovery_principal,
    set_password,
};
pub use invitations::{accept_invitation, invitation_open, invite};
pub use keys::{admin_key_guard, deny_key, key_guard, own_key_guard};
pub use mutation_authority::MutationProof;
pub use objects::{
    child_metadata, collection_counts, delete, library_envelope, listing_snapshot, objects,
    query_items, query_named, write, write_one, BatchFailure, BatchMetadata, BatchObject,
    BatchOutcome, ListedObject, ObjectMutation, SingleObjectMutation, SingleObjectWrite,
};
pub use sessions::{
    cancel_login_session, complete_login_session, create_login_session, login_session,
    LoginSession, LoginSessionChange,
};
pub use settings::{delete_settings, settings, write_settings};
pub(crate) use settings::{edit_setting, setting, SettingEdit, SettingEditResult};
pub use tags::{collection_exists, delete_tags, tags};
pub(super) use versions::version_map;
pub use versions::{current_version, deleted};
pub use web_sessions::{
    admin_guard, authenticate_web_read, complete_web_login, create_web_challenge, deny_web_session,
    logout_web_session, AdminDenial, WebLogin, WebSessionAction,
};

pub enum Outcome<T> {
    Done(T),
    Conflict(i64),
    Denied,
}

pub fn child_types(data: &Value) -> Option<&'static [&'static str]> {
    match data["itemType"].as_str() {
        Some("attachment") => {
            if data["linkMode"] == "linked_url"
                || !matches!(
                    data["contentType"].as_str(),
                    Some("application/pdf" | "application/epub+zip" | "text/html")
                )
            {
                return None;
            }
            Some(&["annotation"])
        }
        Some("note") => Some(&["attachment"]),
        Some("annotation") => Some(&[]),
        _ => Some(&["note", "attachment"]),
    }
}

fn is_stored_file_attachment(value: &Value) -> bool {
    value.get("itemType").and_then(Value::as_str) == Some("attachment")
        && matches!(
            value.get("linkMode").and_then(Value::as_str),
            Some("imported_file" | "imported_url" | "embedded_image")
        )
}

/// Caller holds the live mutation guard's exclusive library lock. Reserve a
/// version only after authority validation, without taking earlier locks again.
pub(super) async fn guarded_version(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let current: i64 = sqlx::query("select version from library where id = $1")
        .bind(library_id.get())
        .fetch_one(&mut *conn)
        .await?
        .get("version");
    if matches!(expected, Some(v) if v != current) {
        return Ok(Outcome::Conflict(current));
    }
    Ok(Outcome::Done(advance_version(conn, library_id).await?))
}

async fn advance_version(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
) -> sqlx::Result<i64> {
    sqlx::query_scalar("update library set version = version + 1 where id = $1 returning version")
        .bind(library_id.get())
        .fetch_one(conn)
        .await
}

pub(crate) async fn lock_startup(url: &str) -> sqlx::Result<Option<PgConnection>> {
    let mut connection = PgConnection::connect(url).await?;
    let acquired = sqlx::query_scalar::<_, bool>("select pg_try_advisory_lock(1481593923, 1)")
        .fetch_one(&mut connection)
        .await?;
    Ok(acquired.then_some(connection))
}

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(PartialEq, Eq)]
pub(crate) enum DatabaseSchema {
    Empty,
    Current,
}

type SchemaError = Box<dyn std::error::Error + Send + Sync>;

pub(crate) async fn database_schema(
    connection: &mut PgConnection,
) -> Result<DatabaseSchema, SchemaError> {
    let mut tx = connection.begin().await?;
    sqlx::query("set transaction isolation level repeatable read, read only")
        .execute(&mut *tx)
        .await?;
    let (in_public, has_ledger): (bool, bool) = sqlx::query_as(
        "select current_schema() is not distinct from 'public', \
         to_regclass('public._sqlx_migrations') is not null",
    )
    .fetch_one(&mut *tx)
    .await?;
    if !in_public {
        return Err("the database schema must resolve to public".into());
    }

    if has_ledger {
        if let Some(version) = tx.dirty_version().await? {
            return Err(format!("incomplete migration: {}", MigrateError::Dirty(version)).into());
        }
        let applied = tx.list_applied_migrations().await?;
        if !applied.is_empty() {
            for entry in &applied {
                let Some(migration) = MIGRATOR.iter().find(|m| m.version == entry.version) else {
                    return Err(format!(
                        "unsupported migration history: {}",
                        MigrateError::VersionMissing(entry.version)
                    )
                    .into());
                };
                if migration.checksum != entry.checksum {
                    return Err(format!(
                        "invalid migration checksum: {}",
                        MigrateError::VersionMismatch(entry.version)
                    )
                    .into());
                }
            }
            if applied.len() != MIGRATOR.iter().len() {
                return Err(
                    "unsupported migration history: the current schema is incomplete".into(),
                );
            }
            tx.commit().await?;
            return Ok(DatabaseSchema::Current);
        }
    }

    let has_objects: bool = sqlx::query_scalar(
        "select exists (\
             select 1 from pg_catalog.pg_class \
             join pg_catalog.pg_namespace on pg_namespace.oid = relnamespace \
             where nspname <> 'information_schema' and not starts_with(nspname, 'pg_') \
             and relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'c') \
             and not (nspname = 'public' and relname = '_sqlx_migrations') \
             union all select 1 from pg_catalog.pg_proc where pronamespace = 'public'::regnamespace \
             union all select 1 from pg_catalog.pg_type \
             where typnamespace = 'public'::regnamespace and typtype in ('d', 'e', 'm', 'r') \
             union all select 1 from pg_catalog.pg_collation where collnamespace = 'public'::regnamespace \
         )",
    )
    .fetch_one(&mut *tx)
    .await?;
    if has_objects {
        return Err("unversioned application schema; xotero requires a fresh database".into());
    }
    tx.commit().await?;
    Ok(DatabaseSchema::Empty)
}

pub(crate) async fn migrate(connection: &mut PgConnection) -> Result<(), SchemaError> {
    if database_schema(connection).await? == DatabaseSchema::Empty {
        let misplaced_trigram: bool = sqlx::query_scalar(
            "select exists (select 1 from pg_catalog.pg_extension e \
             join pg_catalog.pg_namespace n on n.oid = e.extnamespace \
             where e.extname = 'pg_trgm' and n.nspname <> 'public')",
        )
        .fetch_one(&mut *connection)
        .await?;
        if misplaced_trigram {
            return Err("pg_trgm must be installed in the public schema".into());
        }
        MIGRATOR.run(connection).await?;
    }
    Ok(())
}

pub(super) async fn no_change(
    conn: &mut sqlx::PgConnection,
    library_id: LibraryId,
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let current: i64 = sqlx::query_scalar("select version from library where id=$1")
        .bind(library_id.get())
        .fetch_one(conn)
        .await?;
    Ok(match expected {
        Some(v) if v != current => Outcome::Conflict(current),
        _ => Outcome::Done(current),
    })
}
