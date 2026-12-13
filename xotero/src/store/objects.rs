use std::collections::HashMap;

use serde_json::{Map, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Row, Transaction};
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

use crate::domain::{LibraryAccess, LibraryId, RequestCredential};
use crate::envelope::{
    is_trashed, AttachmentFile, BestAttachment, Children, ItemAuthors, Library, LibraryKind,
};
use crate::metadata::{LINK_MODES, SCHEMA};
use crate::query::{
    Direction, Format, ItemQuery, ListKind, Listing, Parent, QMode, Sort, TrashFilter,
};

use super::mutation_authority::Permission;
use super::{guarded_version, is_stored_file_attachment, no_change, Outcome};

fn object_json(row: PgRow, kind: &str) -> Value {
    let version = row.get("version");
    serde_json::json!({
        "key": row.get::<String, _>("key"),
        "version": version,
        "data": read_data(kind, row.get("data"), version),
    })
}

fn is_embedded_image(data: &Value) -> bool {
    data["itemType"] == "attachment" && data["linkMode"] == "embedded_image"
}

fn normalize_data(kind: &str, data: &mut Value) {
    if kind == "collection" && data.is_object() && data["parentCollection"].is_null() {
        data["parentCollection"] = Value::Bool(false);
    }
    if kind != "item" {
        return;
    }
    let embedded = is_embedded_image(data);
    let can_have_parent = matches!(
        data["itemType"].as_str(),
        Some("note" | "attachment" | "annotation")
    );
    if let Some(fields) = data.as_object_mut() {
        if can_have_parent && fields.get("parentItem") == Some(&Value::Bool(false)) {
            fields.shift_remove("parentItem");
        }
        let child = can_have_parent
            && fields
                .get("parentItem")
                .is_some_and(|key| !key.is_null() && key != "");
        if embedded {
            fields.shift_remove("tags");
            fields.shift_remove("relations");
        } else {
            let tags = fields.entry("tags").or_insert_with(|| Value::Array(vec![]));
            if let Some(tags) = tags.as_array_mut() {
                for tag in tags.iter_mut().filter_map(Value::as_object_mut) {
                    if tag.get("type").and_then(Value::as_u64) == Some(0) {
                        tag.shift_remove("type");
                    }
                }
            }
            fields
                .entry("relations")
                .or_insert_with(|| Value::Object(Map::new()));
        }
        if embedded || child {
            fields.shift_remove("collections");
        } else {
            fields
                .entry("collections")
                .or_insert_with(|| Value::Array(vec![]));
        }
    }
}

fn read_data(kind: &str, mut data: Value, version: i64) -> Value {
    normalize_data(kind, &mut data);
    if let Some(stored_version) = data.get_mut("version") {
        *stored_version = Value::from(version);
    }
    order_fields(data)
}

/// Zotero's `fromJSON` processes fields in object order and requires a
/// discriminator field first: an attachment needs `linkMode` before
/// `filename`/`path` ("Link mode must be set before setting attachment path"),
/// and an annotation needs `annotationType` before its other `annotation*` fields
/// ("annotationType must be set before other annotation properties"). jsonb
/// storage sorts keys alphabetically, putting both after their dependents, so
/// re-emit them first. Relies on serde_json's preserve_order feature.
fn order_fields(data: Value) -> Value {
    const FIRST: [&str; 2] = ["annotationType", "linkMode"];
    let Value::Object(map) = &data else {
        return data;
    };
    if !FIRST.iter().any(|k| map.contains_key(*k)) {
        return data;
    }
    let mut ordered = Map::new();
    for key in FIRST {
        if let Some(value) = map.get(key) {
            ordered.insert(key.to_string(), value.clone());
        }
    }
    for (key, value) in map {
        if !FIRST.contains(&key.as_str()) {
            ordered.insert(key.clone(), value.clone());
        }
    }
    Value::Object(ordered)
}

fn generate_key() -> String {
    use std::io::Read;
    const ALPHABET: &[u8] = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";
    let mut buf = [0u8; 8];
    let _ = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf));
    buf.iter()
        .map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char)
        .collect()
}

pub enum ObjectMutation<T> {
    Done(T),
    Conflict(i64),
    FileWriteDenied,
    Denied,
}

pub enum SingleObjectWrite {
    Update {
        version: Option<i64>,
        fields: Map<String, Value>,
        replace: bool,
    },
    Delete {
        version: i64,
    },
}

pub enum SingleObjectMutation {
    Done(i64),
    Conflict(Option<i64>),
    Missing,
    MissingVersion,
    FileWriteDenied,
    Denied,
    Rejected(BatchFailure),
}

fn object_kind(kind: ListKind) -> &'static str {
    match kind {
        ListKind::Items => "item",
        ListKind::Collections => "collection",
        ListKind::Searches => "search",
    }
}

pub async fn listing_snapshot(pool: &PgPool) -> sqlx::Result<Transaction<'static, Postgres>> {
    pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
}

pub async fn objects(
    pool: &PgPool,
    access: LibraryAccess,
    kind: &str,
    keys: &[String],
    include_notes: bool,
    base: &str,
) -> sqlx::Result<(Value, i64)> {
    let mut tx = listing_snapshot(pool).await?;
    let rows = sqlx::query(
        "select key, version, data from object \
         where library_id = $1 and kind = $2 and key = any($3) \
         and ($4 or kind <> 'item' or item_type is distinct from 'note')",
    )
    .bind(access.library_id.get())
    .bind(kind)
    .bind(keys)
    .bind(include_notes)
    .fetch_all(&mut *tx)
    .await?;
    let mut objects: Vec<_> = rows.into_iter().map(|row| object_json(row, kind)).collect();
    if kind == "item" {
        let files = ListedObject::attachment_files(
            &mut tx,
            access,
            objects
                .iter()
                .filter_map(|item| Some((item["key"].as_str()?, &item["data"]))),
        )
        .await?;
        if !files.is_empty() {
            let library = library_envelope(&mut tx, access.library_id).await?;
            for item in &mut objects {
                let key = item["key"].as_str().expect("object key is a string");
                if let Some(file) = files.get(key) {
                    file.insert_enclosure(&library, base, item);
                }
            }
        }
    }
    let version = super::current_version(&mut *tx, access.library_id).await?;
    tx.commit().await?;
    Ok((Value::Array(objects), version))
}

pub(super) fn escape_like(term: &str) -> String {
    term.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

const NOTE_TITLE: &str = r#"case when item_type = 'note' and jsonb_typeof(data->'note') = 'string' then (
    select case when length(title_bytes) <= 79
        then convert_from(title_bytes, 'UTF8')
        else convert_from(substring(title_bytes for (
            select max(n) from generate_series(76, 79) as n
            where get_byte(title_bytes, n) not between 128 and 191
        )), 'UTF8')
    end
    from (select convert_to(split_part(
        case when strpos(note_text, '&') = 0 then note_text else (
            select string_agg(case
                when codepoint <> 39 and (
                    codepoint in (9, 10, 13) or codepoint between 32 and 126
                    or codepoint between 160 and 55295 or codepoint between 57344 and 1114111
                ) then chr(codepoint)
                when parts[4] = 'lt' then '<'
                when parts[4] = 'gt' then '>'
                when parts[4] = 'quot' then '"'
                when parts[4] = 'nbsp' then chr(160)
                when parts[4] = 'amp' then '&'
                else parts[1]
            end, '' order by ordinal)
            from regexp_matches(note_text,
                '(&#0*([0-9]{1,7});|&#[xX]0*([A-Fa-f0-9]{1,6});|&(lt|gt|quot|nbsp|amp);|[^&]+|&)',
                'g'
            ) with ordinality as entity(parts, ordinal)
            cross join lateral (select coalesce(parts[2]::int,
                ('x' || lpad(parts[3], 8, '0'))::bit(32)::int) as codepoint) decoded
        ) end,
        chr(10), 1
    ), 'UTF8') as title_bytes
    from (select regexp_replace(
        regexp_replace(left(data->>'note', 395), '</p>[[:space:]]*<p>', E'</p>\n<p>', 'g'),
        $tags$<!--(?:[^-]|-(?!->))*(?:-->|$)|<[[:alpha:]/!?](?:[^<>"']|"[^"]*"|'[^']*')*(?:>|$)$tags$,
        '', 'g'
    ) as note_text) as plain_note offset 0) as note_title
) end"#;

pub(super) fn push_item_filters(
    sql: &mut QueryBuilder<Postgres>,
    library_id: LibraryId,
    q: &ItemQuery,
    include_notes: bool,
) {
    sql.push("library_id = ")
        .push_bind(library_id.get())
        .push(" and kind = 'item'");

    if let Some(keys) = &q.item_keys {
        sql.push(" and key = any(")
            .push_bind(keys.clone())
            .push(")");
    }

    // Zotero's notes capability hides note items from every item search shape.
    // Annotations remain visible: upstream treats only itemType=note as scoped.
    if !include_notes {
        sql.push(" and item_type is distinct from 'note'");
    }

    match (q.publications, &q.trash) {
        (true, _) => {
            sql.push(" and not deleted and data->'inPublications' = 'true'::jsonb");
        }
        (false, TrashFilter::Exclude) => {
            sql.push(" and not deleted");
        }
        (false, TrashFilter::Only) => {
            sql.push(" and deleted");
        }
        (false, TrashFilter::Include) => {}
    }

    if let Some(term) = &q.q {
        let like = format!("%{}%", escape_like(term));
        sql.push(" and (search_text ilike ")
            .push_bind(like.clone())
            .push(" escape '\\'");
        if include_notes {
            sql.push(" or (")
                .push(NOTE_TITLE)
                .push(" ilike ")
                .push_bind(like.clone())
                .push(" escape '\\')");
        }
        if q.qmode == QMode::Everything {
            sql.push(
                " or exists (select 1 from fulltext f \
                 where f.library_id = object.library_id and f.item_key = object.key \
                 and f.content ilike ",
            )
            .push_bind(like.clone())
            .push(" escape '\\')");
        }
        sql.push(")");
    }

    if !q.item_type.include.is_empty() {
        sql.push(" and item_type = any(")
            .push_bind(q.item_type.include.clone())
            .push(")");
    }
    if !q.item_type.exclude.is_empty() {
        sql.push(" and item_type <> all(")
            .push_bind(q.item_type.exclude.clone())
            .push(")");
    }

    if q.tags.iter().any(|group| group.negated) {
        sql.push(" and item_type is distinct from 'annotation'");
    }
    for group in &q.tags {
        if group.negated {
            sql.push(" and not (tag_names && ")
                .push_bind(group.names.clone())
                .push(")");
        } else {
            sql.push(" and tag_names && ")
                .push_bind(group.names.clone());
        }
    }

    if let Some(since) = q.listing.since {
        sql.push(" and version > ").push_bind(since);
    }

    if q.top {
        sql.push(" and is_top");
    }

    if let Some(key) = &q.collection {
        sql.push(" and collection_keys @> ")
            .push_bind(vec![key.clone()]);
    }
}

const ITEM_AUTHORS: &str = "
    (select (id, username, display_name) from users where id = created_by_user_id) as creator,
    (select (id, username, display_name) from users where id = last_modified_by_user_id
     and id is distinct from created_by_user_id) as editor";

fn item_authors(row: &PgRow) -> ItemAuthors {
    ItemAuthors {
        creator: row.get("creator"),
        editor: row.get("editor"),
    }
}

pub struct ListedObject {
    pub key: String,
    pub version: i64,
    pub data: Option<Value>,
    pub authors: ItemAuthors,
}

impl ListedObject {
    fn select(kind: &str, with_data: bool) -> String {
        let mut sql = String::from("select key, version");
        if with_data {
            sql.push_str(", data");
            if kind == "item" {
                sql.push_str(", ");
                sql.push_str(ITEM_AUTHORS);
            }
        }
        sql.push_str(" from object");
        sql
    }

    fn read(row: PgRow, kind: &str, with_data: bool) -> Self {
        let version = row.get("version");
        Self {
            key: row.get("key"),
            version,
            data: with_data.then(|| read_data(kind, row.get("data"), version)),
            authors: if with_data && kind == "item" {
                item_authors(&row)
            } else {
                ItemAuthors::default()
            },
        }
    }

    pub async fn by_key(
        conn: &mut PgConnection,
        library_id: LibraryId,
        kind: ListKind,
        key: &str,
        include_notes: bool,
        with_data: bool,
    ) -> sqlx::Result<Option<Self>> {
        let kind = object_kind(kind);
        let mut sql = Self::select(kind, with_data);
        sql.push_str(
            " where library_id = $1 and kind = $2 and key = $3 \
             and ($4 or kind <> 'item' or item_type is distinct from 'note')",
        );
        let row = sqlx::query(&sql)
            .bind(library_id.get())
            .bind(kind)
            .bind(key)
            .bind(include_notes)
            .fetch_optional(conn)
            .await?;
        Ok(row.map(|row| Self::read(row, kind, with_data)))
    }

    pub async fn attachment_files<'a>(
        conn: &mut PgConnection,
        access: LibraryAccess,
        items: impl Iterator<Item = (&'a str, &'a Value)>,
    ) -> sqlx::Result<HashMap<String, AttachmentFile>> {
        if !access.permissions.files {
            return Ok(HashMap::new());
        }
        let keys: Vec<_> = items
            .filter(|(_, data)| is_stored_file_attachment(data))
            .map(|(key, _)| key)
            .collect();
        if keys.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = sqlx::query(
            "select item_key, filename, filesize, compressed from file \
             where library_id = $1 and item_key = any($2)",
        )
        .bind(access.library_id.get())
        .bind(keys)
        .fetch_all(conn)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                (
                    row.get("item_key"),
                    AttachmentFile {
                        filename: row.get("filename"),
                        filesize: row.get("filesize"),
                        compressed: row.get("compressed"),
                    },
                )
            })
            .collect())
    }
}

/// Count, then fetch one ordered page of the objects `filters` selects.
/// `total` is counted separately from the page so it stays correct even when
/// `start` runs past the end (a window count would vanish with the rows).
async fn fetch_page(
    conn: &mut PgConnection,
    kind: &str,
    listing: &Listing,
    order: impl FnOnce(&mut QueryBuilder<Postgres>),
    filters: impl Fn(&mut QueryBuilder<Postgres>),
) -> sqlx::Result<(Vec<ListedObject>, i64)> {
    let mut count: QueryBuilder<Postgres> = QueryBuilder::new("select count(*) from object where ");
    filters(&mut count);
    let total: i64 = count.build().fetch_one(&mut *conn).await?.get(0);

    let with_data = listing.format == Format::Json;
    let mut sql = QueryBuilder::new(ListedObject::select(kind, with_data));
    if kind == "item" && listing.sort == Sort::AddedBy {
        sql.push(" left join users adder on adder.id = object.created_by_user_id");
    }
    sql.push(" where ");
    filters(&mut sql);
    sql.push(" order by ");
    order(&mut sql);
    if listing.limit > 0 {
        sql.push(" limit ").push_bind(listing.limit);
    }
    sql.push(" offset ").push_bind(listing.start);

    let objects = sql
        .build()
        .fetch_all(conn)
        .await?
        .into_iter()
        .map(|row| ListedObject::read(row, kind, with_data))
        .collect();
    Ok((objects, total))
}

fn order_by_key_list(sql: &mut QueryBuilder<'_, Postgres>, keys: &[String], direction: Direction) {
    sql.push("array_position(")
        .push_bind(keys.to_vec())
        .push(", key) ")
        .push(direction.sql());
}

fn order_by_adder(sql: &mut QueryBuilder<'_, Postgres>, library_id: LibraryId, listing: &Listing) {
    sql.push("case when exists (select 1 from object where library_id = ")
        .push_bind(library_id.get())
        .push(
            " and kind = 'item' and created_by_user_id is not null)
             then adder.display_name
             else nullif(data->>'dateAdded', '') end collate public.xotero_item_sort ",
        )
        .push(listing.direction.sql())
        .push(", ")
        .push(listing.order_by(None));
}

pub async fn query_items(
    conn: &mut PgConnection,
    library_id: LibraryId,
    q: &ItemQuery,
    include_notes: bool,
    children: Option<(&str, &'static [&'static str])>,
) -> sqlx::Result<(Vec<ListedObject>, i64)> {
    fetch_page(
        conn,
        "item",
        &q.listing,
        |sql| {
            if let (Sort::ItemKeyList, Some(keys)) = (q.listing.sort, &q.item_keys) {
                order_by_key_list(sql, keys, q.listing.direction);
            } else if q.listing.sort == Sort::AddedBy {
                order_by_adder(sql, library_id, &q.listing);
            } else {
                let order_expr = q.listing.sort.order_expr();
                if let (Sort::Title, Some(expr), true) = (q.listing.sort, order_expr, include_notes)
                {
                    let note_sort =
                        format!("coalesce({expr}, {NOTE_TITLE}) collate public.xotero_item_sort");
                    sql.push(q.listing.order_by(Some(&note_sort)));
                } else {
                    sql.push(q.listing.order_by(order_expr));
                }
            }
        },
        |sql| {
            push_item_filters(sql, library_id, q, include_notes);
            if let Some((parent, types)) = children {
                sql.push(" and data->>'parentItem' = ")
                    .push_bind(parent.to_owned())
                    .push(" and item_type = any(")
                    .push_bind(types)
                    .push(")");
            }
        },
    )
    .await
}

/// Run a collection or search listing. `name_q` matches the name, as upstream
/// `q` does for collections.
pub async fn query_named(
    conn: &mut PgConnection,
    library_id: LibraryId,
    kind: &str,
    listing: &Listing,
    name_q: Option<&str>,
    keys: Option<&[String]>,
    parent: Parent<'_>,
) -> sqlx::Result<(Vec<ListedObject>, i64)> {
    fetch_page(
        conn,
        kind,
        listing,
        |sql| {
            if let (Some(_), Some(keys)) = (listing.sort.key_parameter(), keys) {
                order_by_key_list(sql, keys, listing.direction);
            } else {
                sql.push(listing.order_by(listing.sort.named_order_expr()));
            }
        },
        |sql| {
            sql.push("library_id = ")
                .push_bind(library_id.get())
                .push(" and kind = ")
                .push_bind(kind.to_string());
            match parent {
                Parent::Any => {}
                Parent::Top => {
                    sql.push(
                        " and jsonb_typeof(data->'parentCollection') is distinct from 'string'",
                    );
                }
                Parent::Key(parent) => {
                    sql.push(" and data->>'parentCollection' = ")
                        .push_bind(parent.to_owned());
                }
            }
            if let Some(keys) = keys {
                sql.push(" and key = any(")
                    .push_bind(keys.to_vec())
                    .push(")");
            }
            if let Some(since) = listing.since {
                sql.push(" and version > ").push_bind(since);
            }
            if let Some(term) = name_q {
                sql.push(" and data->>'name' ilike ")
                    .push_bind(format!("%{}%", escape_like(term)))
                    .push(" escape '\\'");
            }
        },
    )
    .await
}

pub async fn collection_counts(
    conn: &mut PgConnection,
    library_id: LibraryId,
    keys: &[String],
) -> sqlx::Result<HashMap<String, (i64, i64)>> {
    let rows = sqlx::query(
        "select data->>'parentCollection' as key, count(*) as n, 'collections' as what \
         from object where library_id = $1 and kind = 'collection' \
         and data->>'parentCollection' = any($2) group by 1 \
         union all \
         select k, count(*), 'items' from object, unnest(collection_keys) as k \
         where library_id = $1 and kind = 'item' and not deleted \
         and collection_keys && $2 and k = any($2) group by 1",
    )
    .bind(library_id.get())
    .bind(keys)
    .fetch_all(conn)
    .await?;
    let mut counts: HashMap<String, (i64, i64)> = HashMap::new();
    for row in rows {
        let entry = counts.entry(row.get("key")).or_default();
        let n: i64 = row.get("n");
        if row.get::<String, _>("what") == "collections" {
            entry.0 = n;
        } else {
            entry.1 = n;
        }
    }
    Ok(counts)
}

pub async fn library_envelope(
    conn: &mut PgConnection,
    library_id: LibraryId,
) -> sqlx::Result<Library> {
    let row = sqlx::query(
        "select 'group' as kind, id, name from groups where library_id = $1 \
         union all \
         select 'user', u.id, u.display_name from personal_libraries p \
         join users u on u.id = p.user_id where p.library_id = $1",
    )
    .bind(library_id.get())
    .fetch_one(conn)
    .await?;
    Ok(Library {
        kind: if row.get::<String, _>("kind") == "group" {
            LibraryKind::Group
        } else {
            LibraryKind::User
        },
        id: row.get("id"),
        name: row.get("name"),
    })
}

#[derive(Default)]
pub struct ChildMetadata {
    pub counts: HashMap<String, Children>,
    pub attachments: HashMap<String, BestAttachment>,
}

pub async fn child_metadata(
    conn: &mut PgConnection,
    library_id: LibraryId,
    parents: &[String],
    publications: bool,
    roots: &[ListedObject],
) -> sqlx::Result<ChildMetadata> {
    let urls: HashMap<_, _> = roots
        .iter()
        .filter_map(|item| {
            let data = item.data.as_ref()?;
            if matches!(
                data["itemType"].as_str()?,
                "note" | "attachment" | "annotation"
            ) {
                return None;
            }
            let url = data["url"].as_str().filter(|v| !v.is_empty());
            Some((item.key.as_str(), url))
        })
        .collect();
    let counts = r#"with children as (
            select data->>'parentItem' as parent, item_type, key, data
              from object
             where library_id = $1 and kind = 'item' and not deleted
               and item_type in ('note', 'attachment', 'annotation')
               and data->>'parentItem' = any($2)
               and (not $3 or data->'inPublications' = 'true'::jsonb)
        ), counts as (
            select parent, item_type, count(*) as n
              from children group by parent, item_type
        )"#;
    let sql = if urls.is_empty() {
        format!("{counts} select *, null::text as item_key from counts")
    } else {
        format!(
            r#"{counts}, preferred as (
            select distinct on (parent) parent, key, data->>'contentType' as content_type
              from children
             where item_type = 'attachment' and $4::jsonb ? parent
               and data->>'linkMode' in ('imported_file', 'imported_url', 'embedded_image')
             order by parent,
                      (coalesce(data->>'contentType', '') collate public.xotero_item_sort = 'application/pdf') desc,
                      (nullif(data->>'url', '') collate public.xotero_item_sort =
                       coalesce($4::jsonb ->> parent, '')) desc nulls last,
                      data->>'dateAdded', key collate "C"
        )
        select c.parent, c.item_type, c.n, f.item_key, p.content_type,
               case when not f.compressed then f.filesize end as attachment_size
          from counts c
          left join preferred p on c.item_type = 'attachment' and p.parent = c.parent
          left join file f on f.library_id = $1 and f.item_key = p.key"#
        )
    };
    let mut query = sqlx::query(&sql)
        .bind(library_id.get())
        .bind(parents)
        .bind(publications);
    if !urls.is_empty() {
        query = query.bind(sqlx::types::Json(urls));
    }
    let rows = query.fetch_all(conn).await?;
    let mut children = ChildMetadata::default();
    for row in rows {
        if let Some(key) = row.get("item_key") {
            children.attachments.insert(
                row.get("parent"),
                BestAttachment {
                    key,
                    content_type: row.get("content_type"),
                    size: row.get("attachment_size"),
                },
            );
        }
        let entry = children.counts.entry(row.get("parent")).or_default();
        let n: i64 = row.get("n");
        match row.get::<Option<String>, _>("item_type").as_deref() {
            Some("note") => entry.notes += n,
            Some("attachment") => entry.attachments += n,
            Some("annotation") => entry.annotations += n,
            _ => {}
        }
    }
    Ok(children)
}

pub struct BatchObject {
    pub key: Option<String>,
    pub version: Option<i64>,
    pub fields: Map<String, Value>,
}

#[derive(serde::Serialize)]
pub struct BatchFailure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub code: u16,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<FailureData>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureData {
    Collection(String),
    ParentItem(String),
}

enum WriteRefusal {
    Item(&'static str),
    InvalidItemField(&'static str, Value),
    InvalidDate(&'static str, Value),
    Invalid(&'static str),
    Missing(String),
    Itself(String),
    ImageParentSelf(String),
    MissingImageParent(String),
    InvalidImageParent(String),
}

fn field_value(value: Value) -> String {
    match value {
        Value::String(text) => text,
        Value::Number(number) => number.to_string(),
        Value::Bool(true) => "1".into(),
        _ => String::new(),
    }
}

impl WriteRefusal {
    fn failure(self, key: Option<String>) -> BatchFailure {
        let (code, message, data) = match self {
            Self::Item(message) => (400, message.into(), None),
            Self::InvalidItemField(field, value) => (
                400,
                format!("'{}' is not a valid {field}", field_value(value)),
                None,
            ),
            Self::InvalidDate(field, value) => {
                let value = field_value(value);
                (
                    400,
                    format!("'{field}' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format ({value})"),
                    None,
                )
            }
            Self::Invalid(kind) => (
                400,
                format!("'parentCollection' must be a collection key or FALSE ({kind})"),
                None,
            ),
            Self::Missing(parent) => (
                409,
                format!("Parent collection {parent} not found"),
                Some(FailureData::Collection(parent)),
            ),
            Self::ImageParentSelf(key) => {
                (400, format!("Item {key} cannot be a child of itself"), None)
            }
            Self::MissingImageParent(parent) => (
                409,
                format!("Parent item {parent} not found"),
                Some(FailureData::ParentItem(parent)),
            ),
            Self::InvalidImageParent(parent) => (
                409,
                "Parent item cannot be a note or attachment".into(),
                Some(FailureData::ParentItem(parent)),
            ),
            Self::Itself(collection) => (
                400,
                format!("Collection {collection} cannot be a child of itself"),
                None,
            ),
        };
        BatchFailure {
            key,
            code,
            message,
            data,
        }
    }
}

fn parent_type_refusal(fields: &Map<String, Value>) -> Option<WriteRefusal> {
    let kind = match fields.get("parentCollection")? {
        Value::Null | Value::Bool(false) | Value::String(_) => return None,
        Value::Bool(true) => "boolean",
        Value::Number(number) if number.is_f64() => "double",
        Value::Number(_) => "integer",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    };
    Some(WriteRefusal::Invalid(kind))
}

/// Upstream `Zotero_Collection::save` refuses a missing parent and lifts a descendant chosen as parent.
async fn collection_parent(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    previous: Option<&Value>,
    object: &Value,
) -> sqlx::Result<Result<Option<String>, WriteRefusal>> {
    let parent = match &object["parentCollection"] {
        Value::String(parent)
            if previous.map(|data| &data["parentCollection"])
                != Some(&object["parentCollection"]) =>
        {
            parent
        }
        _ => return Ok(Ok(None)),
    };
    if previous.is_some() && parent == key {
        return Ok(Err(WriteRefusal::Itself(key.into())));
    }
    let ancestors: Vec<Option<String>> = sqlx::query_scalar(
        "with recursive up(key, parent) as ( \
           select key, data->>'parentCollection' from object \
           where library_id = $1 and kind = 'collection' and key = $2 \
           union \
           select object.key, object.data->>'parentCollection' from object join up \
           on object.key = up.parent \
           where object.library_id = $1 and object.kind = 'collection') \
         select parent from up",
    )
    .bind(library_id.get())
    .bind(parent)
    .fetch_all(conn)
    .await?;
    if ancestors.is_empty() {
        return Ok(Err(WriteRefusal::Missing(parent.clone())));
    }
    let below = ancestors
        .iter()
        .any(|ancestor| ancestor.as_deref() == Some(key));
    Ok(Ok(below.then(|| parent.clone())))
}

async fn would_orphan_children(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    data: &Value,
) -> sqlx::Result<bool> {
    let after = super::child_types(data).unwrap_or_default();
    sqlx::query_scalar(
        "select exists (select from object
         where library_id = $1 and kind = 'item' and data->>'parentItem' = $2
           and item_type <> all($3))",
    )
    .bind(library_id.get())
    .bind(key)
    .bind(after)
    .fetch_one(conn)
    .await
}

async fn validate_parent(
    conn: &mut PgConnection,
    library_id: LibraryId,
    kind: &str,
    key: &str,
    previous: Option<&Value>,
    data: &Value,
) -> sqlx::Result<Result<Option<String>, WriteRefusal>> {
    if kind == "collection" {
        return collection_parent(conn, library_id, key, previous, data).await;
    }
    if kind != "item" {
        return Ok(Ok(None));
    }
    if previous.is_some_and(|item| item["itemType"] != data["itemType"])
        && would_orphan_children(conn, library_id, key, data).await?
    {
        return Ok(Err(WriteRefusal::Item(
            "Cannot change item type while it has incompatible children",
        )));
    }
    if !is_embedded_image(data) {
        return Ok(Ok(None));
    }
    let existing = previous.filter(|item| is_embedded_image(item));
    if existing.is_some_and(|image| image["parentItem"] != data["parentItem"]) {
        return Ok(Err(WriteRefusal::Item(
            "Cannot change parent item of embedded-image attachment",
        )));
    }
    let Some(parent) = data["parentItem"].as_str().filter(|key| !key.is_empty()) else {
        return Ok(Err(WriteRefusal::Item(
            "Embedded-image attachment must have a parent item",
        )));
    };
    if !data["contentType"]
        .as_str()
        .is_some_and(|value| value.starts_with("image/"))
    {
        return Ok(Err(WriteRefusal::Item(
            "Embedded-image attachment must have an image content type",
        )));
    }
    if existing.is_some() {
        return Ok(Ok(None));
    }
    if key == parent {
        return Ok(Err(WriteRefusal::ImageParentSelf(key.into())));
    }
    let valid: Option<bool> = sqlx::query_scalar(
        "select item_type is not null and item_type not in ('attachment', 'annotation')
         from object where library_id = $1 and kind = 'item' and key = $2",
    )
    .bind(library_id.get())
    .bind(parent)
    .fetch_optional(conn)
    .await?;
    Ok(match valid {
        Some(true) => Ok(None),
        Some(false) => Err(WriteRefusal::InvalidImageParent(parent.into())),
        None => Err(WriteRefusal::MissingImageParent(parent.into())),
    })
}

async fn lift_to_top(
    conn: &mut PgConnection,
    library_id: LibraryId,
    key: &str,
    version: i64,
) -> sqlx::Result<Value> {
    sqlx::query_scalar(
        "update object set version = $3, \
         data = data || jsonb_build_object('parentCollection', false, 'version', $3) \
         where library_id = $1 and kind = 'collection' and key = $2 returning data",
    )
    .bind(library_id.get())
    .bind(key)
    .bind(version)
    .fetch_one(conn)
    .await
}

pub enum BatchOutcome {
    Changed {
        key: String,
        version: i64,
        data: Value,
        authors: ItemAuthors,
    },
    Unchanged(String),
    Failed(BatchFailure),
}

pub struct BatchWrite {
    pub version: i64,
    pub outcomes: Vec<BatchOutcome>,
    pub metadata: Option<BatchMetadata>,
}

pub enum BatchMetadata {
    Items {
        library: Library,
        children: HashMap<usize, Children>,
        notes: bool,
    },
    Collections {
        library: Library,
        counts: HashMap<usize, (i64, i64)>,
    },
    Searches(Library),
}

struct CountedChild {
    parent: String,
    kind: ChildKind,
}

enum ChildKind {
    Note,
    Attachment,
    Annotation,
}

impl CountedChild {
    fn from_data(data: &Value) -> Option<Self> {
        if is_trashed(data) {
            return None;
        }
        let kind = match data["itemType"].as_str()? {
            "note" => ChildKind::Note,
            "attachment" => ChildKind::Attachment,
            "annotation" => ChildKind::Annotation,
            _ => return None,
        };
        let parent = match &data["parentItem"] {
            Value::String(parent) => parent.clone(),
            Value::Number(parent) if parent.is_u64() => parent.to_string(),
            _ => return None,
        };
        Some(Self { parent, kind })
    }

    fn adjust(self, counts: &mut HashMap<String, Children>, delta: i64) {
        let Some(children) = counts.get_mut(&self.parent) else {
            return;
        };
        match self.kind {
            ChildKind::Note => children.notes += delta,
            ChildKind::Attachment => children.attachments += delta,
            ChildKind::Annotation => children.annotations += delta,
        }
    }
}

#[derive(sqlx::FromRow)]
struct WriteSnapshot {
    library_version: i64,
    item_timestamp: Option<String>,
    object_version: Option<i64>,
    data: Option<Value>,
}

async fn write_snapshot(
    conn: &mut PgConnection,
    library_id: LibraryId,
    kind: &str,
    key: Option<&str>,
) -> sqlx::Result<WriteSnapshot> {
    sqlx::query_as(
        r#"select l.version as library_version, o.version as object_version, o.data,
               case when $2 = 'item' then
                   to_char(transaction_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
               end as item_timestamp
           from library l left join object o on o.library_id = l.id and o.kind = $2 and o.key = $3
           where l.id = $1"#,
    )
    .bind(library_id.get())
    .bind(kind)
    .bind(key)
    .fetch_one(conn)
    .await
}

fn validate_item_type(data: &mut Value, complete: bool) -> Result<(), WriteRefusal> {
    match data.get("itemType") {
        None | Some(Value::Null) if complete => {
            return Err(WriteRefusal::Item("'itemType' property not provided"));
        }
        Some(Value::String(name)) if !SCHEMA.has_item_type(name) => {
            return Err(WriteRefusal::InvalidItemField(
                "itemType",
                data["itemType"].take(),
            ));
        }
        None | Some(Value::String(_)) => {}
        Some(_) => return Err(WriteRefusal::Item("'itemType' must be a string")),
    }
    Ok(())
}

fn normalize_link_mode(
    data: &mut Value,
    previous: Option<&Value>,
    replace: bool,
) -> Result<(), WriteRefusal> {
    if data["itemType"] == "attachment"
        && data["linkMode"].is_null()
        && (replace || previous.is_none_or(|item| item["linkMode"].is_null()))
    {
        return Err(WriteRefusal::Item("'linkMode' property not provided"));
    }
    if let Some(mode) = data.get_mut("linkMode") {
        let Some(name) = mode.as_str().and_then(|name| {
            LINK_MODES
                .iter()
                .find(|valid| valid.eq_ignore_ascii_case(name))
        }) else {
            return Err(WriteRefusal::InvalidItemField("linkMode", mode.take()));
        };
        if *mode != *name {
            *mode = Value::from(*name);
        }
        if let Some(item) = previous {
            if item["itemType"] == "attachment" && *mode != item["linkMode"] {
                return Err(WriteRefusal::Item("Cannot change attachment linkMode"));
            }
        }
    }
    Ok(())
}

fn validate_item_collections(
    fields: &Value,
    previous: Option<&Value>,
    replace: bool,
) -> Result<(), WriteRefusal> {
    match fields.get("parentItem") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Null)
            if !replace && previous.is_some_and(|item| item["parentItem"].is_string()) => {}
        _ => {
            return Err(WriteRefusal::Item(
                "Child items cannot be assigned to collections",
            ))
        }
    }
    for item in previous.into_iter().chain([fields]) {
        if item["itemType"] == "annotation" {
            return Err(WriteRefusal::Item("Annotation must have a parent item"));
        }
        if is_embedded_image(item) {
            return Err(WriteRefusal::Item(
                "Cannot change parent item of embedded-image attachment",
            ));
        }
    }
    Ok(())
}

fn item_date(value: &str) -> Option<String> {
    let sql = format_description!("[year]-[month]-[day] [hour]:[minute]:[second]");
    let utc = format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");
    let offset = format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory][optional [:]][offset_minute]"
    );
    let date = match value.as_bytes().get(10)? {
        b' ' => UtcDateTime::parse(value, sql).ok()?,
        b'T' if value.ends_with('Z') => UtcDateTime::parse(value, utc).ok()?,
        b'T' => OffsetDateTime::parse(value, offset)
            .ok()?
            .checked_to_utc()?,
        _ => return None,
    };
    date.format(utc).ok()
}

struct ObjectUpdate {
    data: Value,
    content_changed: bool,
}

fn updated_data(
    kind: &str,
    previous: Option<&Value>,
    fields: Map<String, Value>,
    replace: bool,
    timestamp: Option<&str>,
) -> Result<ObjectUpdate, WriteRefusal> {
    if kind == "collection" {
        if let Some(refusal) = parent_type_refusal(&fields) {
            return Err(refusal);
        }
    }
    let mut data = Value::Object(fields);
    if kind == "item" {
        validate_item_type(&mut data, previous.is_none() || replace)?;
        normalize_link_mode(&mut data, previous, replace)?;
    }
    let assigns_collections = kind == "item"
        && data["collections"]
            .as_array()
            .is_some_and(|keys| !keys.is_empty());
    if assigns_collections {
        validate_item_collections(&data, previous, replace)?;
    }
    let fields = data.as_object_mut().unwrap();
    if kind == "item" {
        for field in ["dateAdded", "dateModified"] {
            if let Some(value) = fields.get_mut(field) {
                let Some(date) = value.as_str().and_then(item_date) else {
                    return Err(WriteRefusal::InvalidDate(field, value.take()));
                };
                *value = date.into();
            }
        }
    }
    let supplied_modified = fields.contains_key("dateModified");
    let previous = previous.and_then(Value::as_object);
    if let Some(previous) = previous {
        for (key, value) in previous {
            if !replace
                || matches!(key.as_str(), "key" | "version")
                || (kind == "item" && matches!(key.as_str(), "dateAdded" | "dateModified"))
            {
                fields.entry(key).or_insert_with(|| value.clone());
            }
        }
    }
    if assigns_collections {
        fields.shift_remove("parentItem");
    }
    normalize_data(kind, &mut data);
    let mut content_changed = false;
    if let Some(timestamp) = timestamp {
        let fields = data.as_object_mut().unwrap();
        if previous.is_none() {
            fields
                .entry("dateAdded")
                .or_insert_with(|| timestamp.into());
        }
        content_changed = previous.is_none_or(|previous| {
            previous.keys().chain(fields.keys()).any(|key| {
                !matches!(key.as_str(), "collections" | "inPublications" | "relations")
                    && previous.get(key) != fields.get(key)
            })
        });
        if content_changed && !supplied_modified {
            fields.insert("dateModified".into(), timestamp.into());
        }
    }
    Ok(ObjectUpdate {
        data,
        content_changed,
    })
}

pub async fn write(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    kind: &str,
    batch: Vec<Result<BatchObject, BatchFailure>>,
    expected: Option<i64>,
) -> sqlx::Result<ObjectMutation<BatchWrite>> {
    let mut tx = pool.begin().await?;
    let Some((access, _)) = proof
        .lock_authority(&mut tx, Permission::LibraryWrite)
        .await?
    else {
        return Ok(ObjectMutation::Denied);
    };
    let library_id = access.library_id;
    let snapshot = write_snapshot(&mut tx, library_id, kind, None).await?;
    let current = snapshot.library_version;
    if expected.is_some_and(|expected| current > expected) {
        return Ok(ObjectMutation::Conflict(current));
    }

    let allow_stored_file_write = access.group_id.is_none() || access.file_write;
    let batch: Vec<_> = batch
        .into_iter()
        .map(|entry| {
            entry.map(|object| {
                let key = object.key.clone().unwrap_or_else(generate_key);
                (key, object)
            })
        })
        .collect();
    let keys: Vec<&str> = batch
        .iter()
        .filter_map(|entry| entry.as_ref().ok().map(|(key, _)| key.as_str()))
        .collect();
    let mut existing = HashMap::new();
    if !keys.is_empty() {
        if kind == "item" {
            super::files::lock_file_references(&mut tx, library_id, &keys).await?;
        }
        existing = sqlx::query_as::<_, (String, i64, Value)>(
            "select key, version, data from object where library_id = $1 and kind = $2 and key = any($3)",
        )
        .bind(library_id.get())
        .bind(kind)
        .bind(&keys)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|(key, version, mut data)| {
            normalize_data(kind, &mut data);
            (key, (version, data))
        })
        .collect();
    }

    let mut version = current;
    let mut results = Vec::with_capacity(batch.len());
    let mut child_changes = Vec::new();
    let mut written_collection_counts = HashMap::new();
    for entry in batch {
        let (key, provided) = match entry {
            Ok(entry) => entry,
            Err(failure) => {
                results.push(BatchOutcome::Failed(failure));
                continue;
            }
        };
        let current = existing.get(&key);
        let failure = |code: u16, message: &str| {
            BatchOutcome::Failed(BatchFailure {
                key: provided.key.clone(),
                code,
                message: message.into(),
                data: None,
            })
        };
        match (provided.version, current) {
            (None, _) if provided.key.is_some() && expected.is_none() => {
                results.push(failure(
                    428,
                    "If-Unmodified-Since-Version or JSON version required",
                ));
                continue;
            }
            (Some(expected), Some((current, _))) if *current > expected => {
                results.push(failure(
                    412,
                    "Object has been modified since specified version",
                ));
                continue;
            }
            (Some(expected), None) if expected > 0 => {
                results.push(failure(404, "Object not found at specified version"));
                continue;
            }
            (None, Some(_)) if provided.key.is_none() => {
                results.push(failure(409, "Assigned key already exists"));
                continue;
            }
            _ => {}
        }
        let mut update = match updated_data(
            kind,
            current.map(|(_, data)| data),
            provided.fields,
            false,
            snapshot.item_timestamp.as_deref(),
        ) {
            Ok(object) => object,
            Err(refusal) => {
                results.push(BatchOutcome::Failed(refusal.failure(provided.key)));
                continue;
            }
        };
        let unchanged = current.is_some_and(|(_, stored)| stored == &update.data);
        let existing_is_stored_file =
            current.is_some_and(|(_, data)| is_stored_file_attachment(data));
        let object_is_stored_file = is_stored_file_attachment(&update.data);
        if kind == "item"
            && !allow_stored_file_write
            && (existing_is_stored_file || object_is_stored_file)
        {
            results.push(failure(403, "group file editing denied"));
            continue;
        }
        let previous = current.map(|(_, data)| data);
        let lifted =
            match validate_parent(&mut tx, library_id, kind, &key, previous, &update.data).await? {
                Ok(lifted) => lifted,
                Err(refusal) => {
                    results.push(BatchOutcome::Failed(refusal.failure(provided.key)));
                    continue;
                }
            };
        if kind == "item" && current.is_none() {
            super::fulltext::remove_fulltext(&mut tx, library_id, &key).await?;
        }

        version += 1;
        if unchanged {
            results.push(BatchOutcome::Unchanged(key));
            continue;
        }
        let lifted = match lifted {
            Some(lifted) => {
                let data = lift_to_top(&mut tx, library_id, &lifted, version).await?;
                Some((lifted, data))
            }
            None => None,
        };
        update.data["key"] = Value::from(key.as_str());
        update.data["version"] = Value::from(version);
        let authors = save_object(
            &mut tx,
            &proof,
            kind,
            &key,
            version,
            &update,
            existing_is_stored_file && object_is_stored_file,
        )
        .await?;
        let object = update.data;
        if kind == "item" {
            child_changes.push((
                results.len(),
                current.and_then(|(_, data)| CountedChild::from_data(data)),
                CountedChild::from_data(&object),
            ));
        } else if kind == "collection" {
            let counts = collection_counts(&mut tx, library_id, std::slice::from_ref(&key)).await?;
            written_collection_counts
                .insert(results.len(), counts.get(&key).copied().unwrap_or_default());
        }
        existing.insert(key.clone(), (version, object.clone()));
        if let Some((lifted, data)) = lifted {
            if let Some(entry) = existing.get_mut(&lifted) {
                *entry = (version, data);
            }
        }
        results.push(BatchOutcome::Changed {
            key,
            version,
            data: read_data(kind, object, version),
            authors,
        });
    }
    if version != current {
        sqlx::query("update library set version = $2 where id = $1")
            .bind(library_id.get())
            .bind(version)
            .execute(&mut *tx)
            .await?;
    }
    let changed: Vec<_> = results
        .iter()
        .filter_map(|outcome| match outcome {
            BatchOutcome::Changed { key, .. } => Some(key.clone()),
            _ => None,
        })
        .collect();
    let metadata = if changed.is_empty() {
        None
    } else {
        let library = library_envelope(&mut tx, library_id).await?;
        Some(match kind {
            "item" => {
                let mut counts = child_metadata(&mut tx, library_id, &changed, false, &[])
                    .await?
                    .counts;
                for key in changed {
                    counts.entry(key).or_default();
                }
                let mut children = HashMap::with_capacity(child_changes.len());
                for (index, before, after) in child_changes.into_iter().rev() {
                    if let BatchOutcome::Changed { key, .. } = &results[index] {
                        children.insert(index, counts[key]);
                    }
                    if let Some(child) = after {
                        child.adjust(&mut counts, -1);
                    }
                    if let Some(child) = before {
                        child.adjust(&mut counts, 1);
                    }
                }
                BatchMetadata::Items {
                    library,
                    children,
                    notes: access.permissions.notes,
                }
            }
            "collection" => BatchMetadata::Collections {
                library,
                counts: written_collection_counts,
            },
            "search" => BatchMetadata::Searches(library),
            _ => unreachable!("unknown object kind {kind}"),
        })
    };
    tx.commit().await?;
    Ok(ObjectMutation::Done(BatchWrite {
        version,
        outcomes: results,
        metadata,
    }))
}

pub async fn delete(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    kind: &str,
    keys: &[String],
    expected: Option<i64>,
) -> sqlx::Result<ObjectMutation<i64>> {
    let library_id = proof.access.library_id;
    let mut tx = pool.begin().await?;
    let Some((access, _)) = proof
        .lock_authority(&mut tx, Permission::LibraryWrite)
        .await?
    else {
        return Ok(ObjectMutation::Denied);
    };
    if keys.is_empty() {
        return Ok(match no_change(&mut tx, library_id, expected).await? {
            Outcome::Done(version) => ObjectMutation::Done(version),
            Outcome::Conflict(current) => ObjectMutation::Conflict(current),
            Outcome::Denied => ObjectMutation::Denied,
        });
    }
    let version = match guarded_version(&mut tx, library_id, expected).await? {
        Outcome::Done(version) => version,
        Outcome::Conflict(current) => return Ok(ObjectMutation::Conflict(current)),
        Outcome::Denied => return Ok(ObjectMutation::Denied),
    };
    let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
    match delete_objects(&mut tx, access, kind, &keys, version).await? {
        Some(DeleteDenied::Notes) => return Ok(ObjectMutation::Denied),
        Some(DeleteDenied::Files) => return Ok(ObjectMutation::FileWriteDenied),
        None => {}
    }
    tx.commit().await?;
    Ok(ObjectMutation::Done(version))
}

pub async fn write_one(
    pool: &PgPool,
    proof: super::MutationProof<'_>,
    kind: ListKind,
    key: &str,
    mutation: SingleObjectWrite,
) -> sqlx::Result<SingleObjectMutation> {
    use SingleObjectMutation::{
        Conflict, Denied, Done, FileWriteDenied, Missing, MissingVersion, Rejected,
    };

    let mut tx = pool.begin().await?;
    let Some((access, _)) = proof
        .lock_authority(&mut tx, Permission::LibraryWrite)
        .await?
    else {
        return Ok(Denied);
    };
    let library_id = access.library_id;
    let is_item = kind == ListKind::Items;
    let kind = object_kind(kind);
    let snapshot = write_snapshot(&mut tx, library_id, kind, Some(key)).await?;
    let current_version = snapshot.object_version;
    if access.group_id.is_some()
        && matches!(
            &proof.context.credential,
            RequestCredential::WebSession { .. }
        )
        && current_version.is_none()
    {
        return Ok(Missing);
    }
    let existing = snapshot
        .data
        .zip(current_version)
        .map(|(data, version)| read_data(kind, data, version));
    if is_item
        && !access.permissions.notes
        && existing
            .as_ref()
            .and_then(|data| data.get("itemType"))
            .and_then(Value::as_str)
            == Some("note")
    {
        return Ok(Missing);
    }
    let expected = match &mutation {
        SingleObjectWrite::Update { version, .. } => *version,
        SingleObjectWrite::Delete { version } => Some(*version),
    };
    match (current_version, expected) {
        (Some(_), None) => return Ok(MissingVersion),
        (Some(current), Some(expected)) if current > expected => {
            return Ok(Conflict(Some(current)));
        }
        (None, Some(expected)) if expected > 0 => return Ok(Conflict(None)),
        (None, None) if matches!(mutation, SingleObjectWrite::Update { replace: false, .. }) => {
            return Ok(Missing);
        }
        _ => {}
    }
    let existing_file = is_item && existing.as_ref().is_some_and(is_stored_file_attachment);
    let allow_file_write = access.group_id.is_none() || access.file_write;
    if existing_file && !allow_file_write {
        return Ok(FileWriteDenied);
    }

    let updated = match mutation {
        SingleObjectWrite::Update {
            fields, replace, ..
        } => {
            let object = match updated_data(
                kind,
                existing.as_ref(),
                fields,
                replace,
                snapshot.item_timestamp.as_deref(),
            ) {
                Ok(object) => object,
                Err(refusal) => return Ok(Rejected(refusal.failure(Some(key.into())))),
            };
            let unchanged = existing.as_ref() == Some(&object.data);
            Some((object, unchanged))
        }
        SingleObjectWrite::Delete { .. } => None,
    };
    let updated_file = is_item
        && updated
            .as_ref()
            .is_some_and(|(object, _)| is_stored_file_attachment(&object.data));
    if updated_file && !allow_file_write {
        return Ok(FileWriteDenied);
    }
    let lifted = match &updated {
        Some((object, false)) => {
            match validate_parent(
                &mut tx,
                library_id,
                kind,
                key,
                existing.as_ref(),
                &object.data,
            )
            .await?
            {
                Ok(lifted) => lifted,
                Err(refusal) => return Ok(Rejected(refusal.failure(Some(key.into())))),
            }
        }
        _ => None,
    };

    let version = super::advance_version(&mut tx, library_id).await?;
    let response_version = match updated {
        Some((_, true)) => version - 1,
        Some((mut object, false)) => {
            if is_item {
                super::files::lock_file_references(&mut tx, library_id, &[key]).await?;
            }
            if is_item && current_version.is_none() {
                super::fulltext::remove_fulltext(&mut tx, library_id, key).await?;
            }
            if let Some(lifted) = &lifted {
                lift_to_top(&mut tx, library_id, lifted, version).await?;
            }
            object.data["key"] = Value::from(key);
            object.data["version"] = Value::from(version);
            save_object(
                &mut tx,
                &proof,
                kind,
                key,
                version,
                &object,
                existing_file && updated_file,
            )
            .await?;
            version
        }
        None => {
            if current_version.is_some() {
                match delete_objects(&mut tx, access, kind, &[key], version).await? {
                    Some(DeleteDenied::Notes) => return Ok(Denied),
                    Some(DeleteDenied::Files) => return Ok(FileWriteDenied),
                    None => {}
                }
            }
            version
        }
    };
    tx.commit().await?;
    Ok(Done(response_version))
}

async fn save_object(
    conn: &mut PgConnection,
    proof: &super::MutationProof<'_>,
    kind: &str,
    key: &str,
    version: i64,
    update: &ObjectUpdate,
    preserve_file_reference: bool,
) -> sqlx::Result<ItemAuthors> {
    let library_id = proof.access.library_id;
    let editor = (proof.access.group_id.is_some() && update.content_changed)
        .then_some(proof.context.principal.user_id.get());
    let creator = sqlx::query_scalar::<_, Option<i64>>(
        "delete from deletion where library_id = $1 and kind = $2 and key = $3 \
         returning created_by_user_id",
    )
    .bind(library_id.get())
    .bind(kind)
    .bind(key)
    .fetch_optional(&mut *conn)
    .await?
    .flatten()
    .or(editor);
    let row = sqlx::query(&format!(
        "insert into object (library_id, kind, key, version, data, created_by_user_id, last_modified_by_user_id)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (library_id, kind, key)
         do update set version = $4, data = $5,
             last_modified_by_user_id = coalesce($7, object.last_modified_by_user_id)
         returning {ITEM_AUTHORS}",
    ))
    .bind(library_id.get())
    .bind(kind)
    .bind(key)
    .bind(version)
    .bind(&update.data)
    .bind(creator)
    .bind(editor)
    .fetch_one(&mut *conn)
    .await?;
    if kind == "item" && !preserve_file_reference {
        super::files::remove_file_reference(conn, library_id, key).await?;
    }
    Ok(item_authors(&row))
}

enum DeleteDenied {
    Notes,
    Files,
}

#[derive(sqlx::FromRow)]
struct DeleteTarget {
    key: String,
    descendant_note: bool,
    stored_file: bool,
    file_attachment: bool,
}

async fn delete_objects(
    conn: &mut PgConnection,
    access: LibraryAccess,
    kind: &str,
    roots: &[&str],
    version: i64,
) -> sqlx::Result<Option<DeleteDenied>> {
    let library_id = access.library_id;
    let targets: Vec<DeleteTarget> = sqlx::query_as(
        "with recursive tree(key, item_type, link_mode, descendant) as (
             select key, item_type, data->>'linkMode', false
             from object where library_id = $1 and kind = $2 and key = any($3)
             union
             select child.key, child.item_type, child.data->>'linkMode', true
             from tree parent
             join object child on child.library_id = $1 and child.kind = $2
             where ($2 = 'collection' and child.data->>'parentCollection' = parent.key)
                or ($2 = 'item' and child.data->>'parentItem' = parent.key and case parent.item_type
                      when 'note' then child.item_type = 'attachment'
                      when 'attachment' then parent.link_mode is distinct from 'linked_url'
                                             and child.item_type = 'annotation'
                      when 'annotation' then false
                      else child.item_type in ('note', 'attachment')
                   end)
         )
         select key,
                coalesce(item_type = 'note' and bool_or(descendant), false) as descendant_note,
                coalesce(item_type = 'attachment'
                         and link_mode in ('imported_file', 'imported_url', 'embedded_image'), false)
                    or ($2 = 'item' and exists (
                        select from file where library_id = $1 and item_key = tree.key
                    )) as stored_file,
                coalesce(item_type = 'attachment' and link_mode is distinct from 'linked_url',
                         false) as file_attachment
         from tree group by key, item_type, link_mode order by key collate \"C\"",
    )
    .bind(library_id.get())
    .bind(kind)
    .bind(roots)
    .fetch_all(&mut *conn)
    .await?;
    if targets.is_empty() {
        return Ok(None);
    }
    let keys: Vec<&str> = targets.iter().map(|target| target.key.as_str()).collect();
    if kind == "item" {
        if !access.permissions.notes && targets.iter().any(|target| target.descendant_note) {
            return Ok(Some(DeleteDenied::Notes));
        }
        if access.group_id.is_some()
            && !access.file_write
            && targets.iter().any(|target| target.stored_file)
        {
            return Ok(Some(DeleteDenied::Files));
        }
        super::files::lock_file_references(conn, library_id, &keys).await?;
    }
    if kind == "collection" {
        sqlx::query(
            "update object set version = $3, data = jsonb_set(
                 jsonb_set(data, '{collections}', (data->'collections') - $2::text[]),
                 '{version}', to_jsonb($3::bigint))
             where library_id = $1 and kind = 'item'
               and collection_keys && $2 and (data->'collections') ?| $2",
        )
        .bind(library_id.get())
        .bind(&keys)
        .bind(version)
        .execute(&mut *conn)
        .await?;
    }
    for target in targets {
        delete_object(conn, library_id, kind, &target.key, version).await?;
        if kind == "item" && target.file_attachment {
            match access.group_id {
                None => {
                    super::settings::remove_personal_last_page(conn, library_id, &target.key)
                        .await?
                }
                Some(group_id) => {
                    super::settings::remove_member_last_pages(conn, group_id, &target.key).await?
                }
            }
        }
    }
    Ok(None)
}

async fn delete_object(
    conn: &mut PgConnection,
    library_id: LibraryId,
    kind: &str,
    key: &str,
    version: i64,
) -> sqlx::Result<()> {
    let creator = sqlx::query_scalar::<_, Option<i64>>(
        "delete from object where library_id = $1 and kind = $2 and key = $3 returning created_by_user_id",
    )
        .bind(library_id.get())
        .bind(kind)
        .bind(key)
        .fetch_one(&mut *conn)
        .await?;
    if kind == "item" {
        super::files::remove_file_reference(conn, library_id, key).await?;
        super::fulltext::remove_fulltext(conn, library_id, key).await?;
    }
    sqlx::query(
        "insert into deletion (library_id, kind, key, version, created_by_user_id) values ($1, $2, $3, $4, $5) \
         on conflict (library_id, kind, key) do update set version = $4",
    )
    .bind(library_id.get())
    .bind(kind)
    .bind(key)
    .bind(version)
    .bind(creator)
    .execute(conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::read_data;
    use serde_json::json;

    #[test]
    fn collection_data_identifies_root_and_nested_collections() {
        for data in [
            json!({"name": "Root"}),
            json!({"name": "Root", "parentCollection": null}),
        ] {
            assert_eq!(read_data("collection", data, 1)["parentCollection"], false);
        }
        let nested = json!({"name": "Child", "parentCollection": "PARENT22"});
        assert_eq!(read_data("collection", nested.clone(), 1), nested);
        let item = json!({"itemType": "book"});
        assert!(read_data("item", item, 1).get("parentCollection").is_none());
    }
}
