use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Row};

use crate::{domain::LibraryId, query::TagQuery};

use super::objects::{escape_like, push_item_filters};
use super::{guarded_version, no_change, Outcome};

pub async fn collection_exists(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "select exists (select 1 from object where library_id = $1 and kind = 'collection' and key = $2)",
    )
    .bind(library_id.get())
    .bind(key)
    .fetch_one(conn)
    .await
}

#[derive(serde::Deserialize)]
pub struct TagRow {
    pub tag: String,
    pub tag_type: i32,
    pub num_items: i64,
}

pub async fn tags(
    conn: &mut PgConnection,
    library_id: LibraryId,
    q: &TagQuery,
    include_notes: bool,
) -> sqlx::Result<(Vec<TagRow>, i64)> {
    let mut sql: QueryBuilder<Postgres> = QueryBuilder::new(
        "with facets as (
            select entry->>'tag' as tag,
                   case when entry->>'type' = '1' then 1 else 0 end as tag_type,
                   count(distinct key) as num_items,
                   min(version) as first_version,
                   max(version) as last_version
            from object cross join lateral jsonb_array_elements(
                case when jsonb_typeof(data->'tags') = 'array'
                     then data->'tags' else '[]'::jsonb end
            ) as entry
            where entry->>'tag' is not null and ",
    );
    if let Some(items) = &q.items {
        push_item_filters(&mut sql, library_id, items, include_notes);
    } else {
        sql.push("library_id = ")
            .push_bind(library_id.get())
            .push(" and kind = 'item' and not deleted");
    }

    if let Some(key) = &q.collection {
        sql.push(" and (collection_keys @> ")
            .push_bind(vec![key.clone()]);
        if q.items.as_ref().is_some_and(|items| !items.top) {
            sql.push(
                " or (item_type in ('note', 'attachment') and exists (
                    select 1 from object parent
                    where parent.library_id = object.library_id
                      and parent.kind = 'item' and parent.key = object.data->>'parentItem'
                      and parent.collection_keys @> ",
            )
            .push_bind(vec![key.clone()])
            .push("))");
        }
        sql.push(")");
    }
    if let Some(names) = &q.names {
        sql.push(" and entry->>'tag' = any(")
            .push_bind(names)
            .push(")");
    }
    for term in &q.terms {
        let term = escape_like(term);
        let pattern = if q.starts_with {
            format!("{term}%")
        } else {
            format!("%{term}%")
        };
        sql.push(" and entry->>'tag' ilike ")
            .push_bind(pattern)
            .push(" escape '\\'");
    }
    sql.push(" group by 1, 2), matching as (select * from facets where true");
    if let Some(since) = q.since {
        sql.push(" and last_version > ").push_bind(since);
    }
    if !q.include_types.is_empty() {
        sql.push(" and tag_type = any(")
            .push_bind(&q.include_types)
            .push(")");
    }
    if !q.exclude_types.is_empty() {
        sql.push(" and tag_type <> all(")
            .push_bind(&q.exclude_types)
            .push(")");
    }
    let order = format!("{} {}, tag, tag_type", q.sort.sql(), q.direction.sql());
    sql.push(
        ") select (select count(*) from matching) as total,
                      coalesce(jsonb_agg(jsonb_build_object(
                          'tag', tag, 'tag_type', tag_type, 'num_items', num_items
                      ) order by ",
    )
    .push(&order)
    .push("), '[]'::jsonb) as tags from (select * from matching order by ")
    .push(&order)
    .push(" limit ")
    .push_bind(q.limit)
    .push(" offset ")
    .push_bind(q.start)
    .push(") as page");
    let row = sql.build().fetch_one(conn).await?;
    let tags: sqlx::types::Json<Vec<TagRow>> = row.get("tags");
    Ok((tags.0, row.get("total")))
}

/// Delete tags library-wide: strip each tag from every item that carries it
/// (bumping those items to the new version) and record the tag in the deletion
/// log so `/deleted` propagates the removal. A tag has no object of its own, so
/// an orphaned tag with zero items still needs its deletion-log entry for
/// clients to purge it — the deletion is recorded regardless of matches.
/// Returns the new library version or a conflict.
pub async fn delete_tags(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    tags: &[String],
    expected: Option<i64>,
) -> sqlx::Result<Outcome<i64>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    if super::mutation_authority::lock_mutation_authority(&mut tx, &proof)
        .await?
        .is_none()
    {
        return Ok(Outcome::Denied);
    }
    if tags.is_empty() {
        return no_change(&mut tx, library_id, expected).await;
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(Outcome::Conflict(current)),
        Outcome::Denied => return Ok(Outcome::Denied),
    };
    for tag in tags {
        // Drop the matching entry from each item's data.tags array; the
        // tag_names generated column and its index update automatically.
        sqlx::query(
            "update object set version = $3, data = jsonb_set(data, '{tags}', coalesce((\
                 select jsonb_agg(t) \
                 from jsonb_array_elements(data->'tags') t \
                 where t->>'tag' is distinct from $2\
             ), '[]'::jsonb)) \
             where library_id = $1 and kind = 'item' and tag_names @> array[$2]",
        )
        .bind(library_id.get())
        .bind(tag)
        .bind(version)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "insert into deletion (library_id, kind, key, version) values ($1, 'tag', $2, $3) \
             on conflict (library_id, kind, key) do update set version = $3",
        )
        .bind(library_id.get())
        .bind(tag)
        .bind(version)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Outcome::Done(version))
}
