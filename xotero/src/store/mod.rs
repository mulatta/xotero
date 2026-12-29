use sqlx::migrate::{Migrate, MigrateError, Migrator};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

mod admin;
mod audit;
mod auth;
mod bucket_mark;
mod caller;
mod files;
mod group_management;
mod handle;
mod identity;
mod invitations;
mod keys;
mod late;
mod libraries;
mod listing;
mod lock_plan;
mod restored;
mod retirements;
mod sync;
pub use admin::{admin_audit, admin_guard, administers, deny_admin, AdminMutation, AdminResult};
pub use auth::{
    authenticate_access_token, authorize_login, change_password, deliver_copy_order, exchange_code,
    listed_sessions, logout_session, password_changed_at, password_login, refresh_session,
    revoke_own_session, withdraw_copy_order, CodeGrant, Device, Lifetimes, Pair, PasswordChange,
    Renewal, Revocation, Verification, Withdrawal, DEVICE_SECONDS,
};
#[cfg(test)]
pub use auth::{CopyOrder, ListedSession};
pub use bucket_mark::{
    begin_epoch, position, unmarked_for_the_command, waiting_deletes, Fault, MarkKeeper, Whose,
    UNMARKED_FOR_THE_COLLECTOR,
};
pub use caller::AdminDenial;
pub use files::{
    ask_upload, finish_upload, held_file, pending_upload, put_text, search_text, Asked, Found,
    Held, Pending, Texted,
};
#[cfg(test)]
pub use group_management::Member;
pub use group_management::{deny_group, group_allows, group_guard, GroupDenial};
pub use handle::{Db, Holder, Store, Tx};
pub use identity::{
    administrator_initialized, authenticate_api_key, initialize_administrator, set_password,
    use_api_key,
};
pub use invitations::{accept_invitation, invitation_open, invite};
pub use keys::{admin_key_guard, deny_key, key_guard, own_key_guard, KeyRecord};
pub use late::{queue_late_objects, Looked};
pub use libraries::{each_library, library_access};
pub use listing::Listing;
pub use restored::{
    end_access, forget_uploads, mark_files, queue_unnamed, roles, stored_files, Roles,
};
pub use retirements::{collect_retired_blobs, queue_abandoned_uploads, Collected};
pub use sync::{decide_commands, epoch, read_items, read_note_text, read_page, Answer, Items};

pub(crate) async fn lock_startup(url: &str) -> sqlx::Result<Option<PgConnection>> {
    let mut connection = PgConnection::connect(url).await?;
    let acquired = sqlx::query_scalar::<_, bool>("select pg_try_advisory_lock(1481593923, 1)")
        .fetch_one(&mut connection)
        .await?;
    Ok(acquired.then_some(connection))
}

const COLLECTOR_LOCK: &str = "(1481593923, 2)";

pub(crate) async fn lock_as_collector(url: &str) -> sqlx::Result<Option<PgConnection>> {
    let mut connection = PgConnection::connect(url).await?;
    let acquired = sqlx::query_scalar::<_, bool>(AssertSqlSafe(format!(
        "select pg_try_advisory_lock_shared{COLLECTOR_LOCK}"
    )))
    .fetch_one(&mut connection)
    .await?;
    Ok(acquired.then_some(connection))
}

pub(crate) async fn lock_out_collectors(connection: &mut PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "select pg_try_advisory_lock{COLLECTOR_LOCK}"
    )))
    .fetch_one(connection)
    .await
}

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(PartialEq, Eq)]
pub(crate) enum DatabaseSchema {
    Empty,
    Behind,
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
        let baseline = MIGRATOR.iter().map(|migration| migration.version).min();
        let applied = tx.list_applied_migrations(&MIGRATOR.table_name).await?;
        if applied.iter().any(|entry| Some(entry.version) < baseline) {
            return Err(
                "this database belongs to the first generation of xotero, which this version \
                 neither reads nor converts; it needs a new database and a new bucket"
                    .into(),
            );
        }
        if let Some(version) = tx.dirty_version(&MIGRATOR.table_name).await? {
            return Err(format!("incomplete migration: {}", MigrateError::Dirty(version)).into());
        }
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
            let known = MIGRATOR.iter().map(|migration| migration.version);
            let versions = applied.iter().map(|entry| entry.version);
            if !known.take(applied.len()).eq(versions) {
                return Err(
                    "unsupported migration history: the current schema is incomplete".into(),
                );
            }
            tx.commit().await?;
            return Ok(if applied.len() == MIGRATOR.iter().len() {
                DatabaseSchema::Current
            } else {
                DatabaseSchema::Behind
            });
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
             and not exists (select 1 from pg_catalog.pg_depend \
                 where classid = 'pg_catalog.pg_proc'::regclass and objid = pg_proc.oid \
                 and deptype = 'e') \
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

async fn index_extension(connection: &mut PgConnection) -> Result<(), SchemaError> {
    let (role, created, shipped, permitted): (String, bool, bool, bool) = sqlx::query_as(
        "select current_user::text, \
         exists (select 1 from pg_catalog.pg_extension where extname = 'btree_gin'), \
         exists (select 1 from pg_catalog.pg_available_extensions where name = 'btree_gin'), \
         (select rolsuper from pg_catalog.pg_roles where rolname = current_user) \
         or (has_database_privilege(current_database(), 'CREATE') and exists (\
             select 1 from pg_catalog.pg_available_extension_versions v \
             join pg_catalog.pg_available_extensions e \
             on e.name = v.name and e.default_version = v.version \
             where v.name = 'btree_gin' and v.trusted))",
    )
    .fetch_one(connection)
    .await?;
    if created || (shipped && permitted) {
        return Ok(());
    }
    let needs = "the database needs the PostgreSQL extension btree_gin";
    if !shipped {
        return Err(format!(
            "{needs}, which this PostgreSQL server does not have; it ships with PostgreSQL, \
             in some distributions as the contrib package"
        )
        .into());
    }
    Err(format!(
        "{needs}, which the role {role} may not create; make the role the owner of the \
         database, or run CREATE EXTENSION btree_gin in the database as a superuser"
    )
    .into())
}

pub(crate) async fn migrate(connection: &mut PgConnection) -> Result<(), SchemaError> {
    let schema = database_schema(connection).await?;
    if schema == DatabaseSchema::Empty {
        index_extension(connection).await?;
    }
    if schema != DatabaseSchema::Current {
        MIGRATOR.run(connection).await?;
    }
    Ok(())
}

pub(crate) async fn catch_up(connection: &mut PgConnection) -> Result<(), SchemaError> {
    if database_schema(connection).await? == DatabaseSchema::Behind {
        MIGRATOR.run(connection).await?;
    }
    Ok(())
}
