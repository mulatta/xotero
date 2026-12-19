use crate::domain::LibraryId;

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
