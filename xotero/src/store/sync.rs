use std::collections::HashMap;

use sqlx::postgres::PgRow;
use sqlx::{AssertSqlSafe, PgConnection, Row};

use super::Db;
use crate::domain::{Digest, Epoch, LibraryId, RecordId, RequestContext, UserId, Uuid};
use crate::limits::{EXPORT_CELLS, EXPORT_VALUES, LARGE_TEXT, MAX_CELLS_READ};
use crate::sync::decide::{
    decide, wanted, Cell, Moment, Own, Ready, Remembered, Seen, Shelf, Wanted, Writes,
};
use crate::sync::feed::{self, Page};
use crate::sync::model::{
    Decision, Field, Final, Home, Kind, Millis, Number, Rule, Sent, Stored, CLEANUP_ROWS, KEPT,
    PURGED,
};

pub enum Answer<T> {
    Found(T),
    EpochChanged,
    TooLarge,
    Missing,
}

pub struct Decided {
    pub epoch: Epoch,
    pub now: Millis,
    pub decisions: Vec<Decision>,
}

struct Library {
    head: i64,
    time: Millis,
    epoch: Epoch,
    may_write: bool,
    may_file: bool,
}

fn unreadable(what: &str) -> sqlx::Error {
    sqlx::Error::Protocol(format!("{what} that this version cannot read"))
}

pub async fn epoch(conn: &mut PgConnection) -> sqlx::Result<Epoch> {
    sqlx::query_scalar("select epoch from instance")
        .fetch_one(conn)
        .await
}

async fn library(
    conn: &mut PgConnection,
    library: LibraryId,
    context: &RequestContext,
    lock: &str,
) -> sqlx::Result<Option<Library>> {
    let row = sqlx::query(AssertSqlSafe(format!(
        "select l.head, l.time_ms, i.epoch from library l cross join instance i \
         where l.id = $1{lock}"
    )))
    .bind(library)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let user = context.principal.user_id;
    let access = super::library_access(&mut *conn, user, context.api_key_id, library).await?;
    let Some(access) = access else {
        return Ok(None);
    };
    Ok(Some(Library {
        head: row.try_get("head")?,
        time: Millis(row.try_get("time_ms")?),
        epoch: row.try_get("epoch")?,
        may_write: access.write,
        may_file: access.file_write,
    }))
}

pub async fn decide_commands(
    db: Db<'_>,
    id: LibraryId,
    context: &RequestContext,
    epoch: Epoch,
    sent: &[Sent],
) -> sqlx::Result<Answer<Decided>> {
    let user = context.principal.user_id;
    let turn = db.store().turn(id, user).await?;
    let mut tx = db.store().begin_turn(turn).await?;
    let Some(state) = library(&mut tx, id, context, " for update of l").await? else {
        return Ok(Answer::Missing);
    };
    if state.epoch != epoch {
        return Ok(Answer::EpochChanged);
    }
    let now = Millis::clock().never_before(state.time);
    let home = RecordId::of_library(id);
    let mut seen = Seen::at(Number(state.head));
    let mut wanted = wanted(sent, home);
    let Some(families) = families(&mut tx, id, &wanted.whole, &wanted.enters).await? else {
        return Ok(Answer::TooLarge);
    };
    wanted.filed.extend(&families);
    wanted.whole = families;
    if !wanted.filed.is_empty() {
        seen.shelve(shelf(&mut tx, id, user, &wanted, sent.len()).await?);
    }
    if !read_all(&mut tx, id, &wanted, &mut seen).await? {
        return Ok(Answer::TooLarge);
    }
    let moment = Moment {
        now,
        account: user,
        may_write: state.may_write,
        may_file: state.may_file,
        library: home,
    };
    let decisions = decide(&mut seen, sent, &moment);
    write(&mut tx, id, user, now, seen.into_writes()).await?;
    tx.commit().await?;
    Ok(Answer::Found(Decided {
        epoch,
        now,
        decisions,
    }))
}

fn hold(seen: &mut Seen, row: &PgRow) -> sqlx::Result<()> {
    let cell = Cell {
        home: Home::of(row.try_get("kind")?).ok_or_else(|| unreadable("a kind"))?,
        version: row.try_get("command_id")?,
        number: Number(row.try_get("number")?),
        value: row.try_get::<Option<&str>, _>("value")?.map(Stored::json),
    };
    let field = Field::listed(row.try_get("field")?);
    seen.hold(row.try_get("record_id")?, field, cell);
    Ok(())
}

fn sized(row: &PgRow) -> sqlx::Result<(Digest, u64)> {
    let digest: String = row.try_get("sha256")?;
    let size: i64 = row.try_get("size")?;
    match (Digest::parse(&digest), u64::try_from(size)) {
        (Some(digest), Ok(size)) => Ok((digest, size)),
        _ => Err(unreadable("a file")),
    }
}

async fn shelf(
    conn: &mut PgConnection,
    library: LibraryId,
    account: UserId,
    wanted: &Wanted,
    commands: usize,
) -> sqlx::Result<Shelf> {
    let mut shelf = Shelf::default();
    let records: Vec<Uuid> = wanted.filed.iter().map(|id| id.uuid()).collect();
    let rows = sqlx::query(
        "select attachment_id, sha256, size, missing from files \
         where library_id = $1 and attachment_id = any($2)",
    )
    .bind(library)
    .bind(&records)
    .fetch_all(&mut *conn)
    .await?;
    for row in &rows {
        let (digest, size) = sized(row)?;
        let missing = row.try_get("missing")?;
        shelf.own.insert(
            row.try_get("attachment_id")?,
            Own {
                digest,
                size,
                missing,
            },
        );
    }
    let named: Vec<&str> = wanted.digests.iter().map(Digest::key).collect();
    let mut keys = named.clone();
    keys.extend(shelf.own.values().map(|own| own.digest.key()));
    super::files::lock_blob_keys(conn, &keys).await?;
    if named.is_empty() {
        return Ok(shelf);
    }
    let rows = sqlx::query(
        "select distinct sha256, size from files \
         where sha256 = any($1) and not missing \
           and not (library_id = $2 and attachment_id = any($3))",
    )
    .bind(&named)
    .bind(library)
    .bind(&records)
    .fetch_all(&mut *conn)
    .await?;
    for row in &rows {
        let (digest, size) = sized(row)?;
        shelf.elsewhere.insert(digest, size);
    }
    let rows = sqlx::query(
        "select u.id, u.sha256, u.size \
         from (select distinct unnest($3::text[]) as sha256) as named \
         cross join lateral ( \
             select id, sha256, size, expires_at from uploads \
             where account_id = $1 and library_id = $2 and sha256 = named.sha256 \
               and finished and clock_timestamp() < expires_at \
             order by expires_at, id limit $4 \
         ) u order by u.expires_at, u.id",
    )
    .bind(account)
    .bind(library)
    .bind(&named)
    .bind(commands as i64)
    .fetch_all(&mut *conn)
    .await?;
    for row in &rows {
        let (digest, size) = sized(row)?;
        shelf.ready.entry(digest).or_default().push(Ready {
            upload: row.try_get("id")?,
            size,
        });
    }
    Ok(shelf)
}

async fn families(
    conn: &mut PgConnection,
    library: LibraryId,
    heads: &[RecordId],
    enters: &[(RecordId, RecordId)],
) -> sqlx::Result<Option<Vec<RecordId>>> {
    if heads.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let heads: Vec<Uuid> = heads.iter().map(|id| id.uuid()).collect();
    let entering: Vec<Uuid> = enters.iter().map(|(record, _)| record.uuid()).collect();
    let parents: Vec<Uuid> = enters.iter().map(|(_, parent)| parent.uuid()).collect();
    let found: Vec<RecordId> = sqlx::query_scalar(
        "with recursive family(record_id) as ( \
             select unnest($2::uuid[]) \
             union \
             select below.record_id from family f \
             cross join lateral ( \
                 select c.record_id from cells c \
                 where c.library_id = $1 and c.field = 'parent' \
                   and c.value = '\"' || f.record_id::text || '\"' \
                 union all \
                 select e.record_id from unnest($4::uuid[], $5::uuid[]) as e(record_id, parent) \
                 where e.parent = f.record_id \
             ) below \
         ) select record_id from family limit $3",
    )
    .bind(library)
    .bind(&heads)
    .bind(MAX_CELLS_READ as i64 + 1)
    .bind(&entering)
    .bind(&parents)
    .fetch_all(&mut *conn)
    .await?;
    Ok((found.len() <= MAX_CELLS_READ).then_some(found))
}

async fn file(conn: &mut PgConnection, library: LibraryId, writes: &Writes) -> sqlx::Result<()> {
    if !writes.unfiled.is_empty() {
        let records: Vec<Uuid> = writes.unfiled.iter().map(|id| id.uuid()).collect();
        sqlx::query("delete from files where library_id = $1 and attachment_id = any($2)")
            .bind(library)
            .bind(&records)
            .execute(&mut *conn)
            .await?;
    }
    if !writes.files.is_empty() {
        let records: Vec<Uuid> = writes.files.iter().map(|(id, _)| id.uuid()).collect();
        let digests: Vec<&str> = writes.files.iter().map(|(_, f)| f.digest.key()).collect();
        let sizes: Vec<i64> = writes.files.iter().map(|(_, f)| f.size as i64).collect();
        let types: Vec<&str> = writes
            .files
            .iter()
            .map(|(_, f)| f.content_type.as_str())
            .collect();
        sqlx::query(
            "insert into files (size, library_id, attachment_id, sha256, content_type) \
             select q.size, $1, q.attachment_id, q.sha256, q.content_type \
             from unnest($2::uuid[], $3::text[], $4::bigint[], $5::text[]) \
                  as q(attachment_id, sha256, size, content_type) \
             on conflict (library_id, attachment_id) do update \
             set size = excluded.size, sha256 = excluded.sha256, \
                 content_type = excluded.content_type, missing = false",
        )
        .bind(library)
        .bind(&records)
        .bind(&digests)
        .bind(&sizes)
        .bind(&types)
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "delete from file_text t using files f \
             where t.library_id = $1 and t.attachment_id = any($2) \
               and f.library_id = t.library_id and f.attachment_id = t.attachment_id \
               and f.sha256 <> t.sha256",
        )
        .bind(library)
        .bind(&records)
        .execute(&mut *conn)
        .await?;
    }
    if !writes.used.is_empty() {
        let uploads: Vec<Uuid> = writes.used.iter().map(|id| id.uuid()).collect();
        sqlx::query("delete from uploads where id = any($1)")
            .bind(&uploads)
            .execute(&mut *conn)
            .await?;
    }
    let mut retired: Vec<&str> = writes.retired.iter().map(Digest::key).collect();
    retired.sort_unstable();
    retired.dedup();
    for key in retired {
        super::retirements::retire(conn, key).await?;
    }
    Ok(())
}

async fn read_all(
    conn: &mut PgConnection,
    library: LibraryId,
    wanted: &Wanted,
    seen: &mut Seen,
) -> sqlx::Result<bool> {
    if !wanted.commands.is_empty() {
        let ids: Vec<Uuid> = wanted.commands.iter().map(|id| id.uuid()).collect();
        let rows = sqlx::query(
            "select command_id, account_id, decided_ms, number, version, result, rule, \
                    fingerprint \
             from outcomes where library_id = $1 and command_id = any($2)",
        )
        .bind(library)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?;
        for row in rows {
            let rule = match row.try_get::<Option<i16>, _>("rule")? {
                Some(code) => Some(Rule::of(code).ok_or_else(|| unreadable("a rule"))?),
                None => None,
            };
            let result = Final::of(
                row.try_get("result")?,
                row.try_get::<Option<i64>, _>("number")?.map(Number),
                row.try_get("version")?,
                rule,
            )
            .ok_or_else(|| unreadable("an outcome"))?;
            let fingerprint: Vec<u8> = row.try_get("fingerprint")?;
            seen.remember(
                row.try_get("command_id")?,
                Remembered {
                    account: row.try_get("account_id")?,
                    fingerprint: fingerprint
                        .try_into()
                        .map_err(|_| unreadable("a fingerprint"))?,
                    decided: Millis(row.try_get("decided_ms")?),
                    result,
                },
            );
        }
    }
    if !wanted.cells.is_empty() {
        let records: Vec<Uuid> = wanted.cells.iter().map(|c| c.record.uuid()).collect();
        let fields: Vec<&str> = wanted.cells.iter().map(|c| c.field.as_str()).collect();
        let bases: Vec<Option<Uuid>> = wanted
            .cells
            .iter()
            .map(|c| c.base.map(|base| base.uuid()))
            .collect();
        let always: Vec<bool> = wanted.cells.iter().map(|c| c.always).collect();
        let bytes: Vec<i32> = wanted.cells.iter().map(|c| c.bytes as i32).collect();
        sqlx::query(
            "select c.record_id, c.field, c.kind, c.command_id, c.number, \
                    case when q.always or (c.command_id is distinct from q.base \
                                           and octet_length(c.value) = q.bytes) \
                         then c.value end as value \
             from unnest($2::uuid[], $3::text[], $4::uuid[], $5::bool[], $6::int[]) \
                  as q(record_id, field, base, always, bytes) \
             join cells c on c.library_id = $1 and c.record_id = q.record_id \
                         and c.field = q.field",
        )
        .bind(library)
        .bind(&records)
        .bind(&fields)
        .bind(&bases)
        .bind(&always)
        .bind(&bytes)
        .try_map(|row| hold(seen, &row))
        .fetch_all(&mut *conn)
        .await?;
    }
    if !wanted.under.is_empty() {
        let records: Vec<Uuid> = wanted.under.iter().map(|id| id.uuid()).collect();
        sqlx::query(
            "select p.record_id, p.field, p.kind, p.command_id, p.number, p.value \
             from cells c \
             join cells p on p.library_id = $1 and p.field = 'purged' \
                  and p.record_id = nullif(trim(both '\"' from c.value), 'null')::uuid \
             where c.library_id = $1 and c.field = 'parent' and c.record_id = any($2)",
        )
        .bind(library)
        .bind(&records)
        .try_map(|row| hold(seen, &row))
        .fetch_all(&mut *conn)
        .await?;
    }

    if !wanted.counted.is_empty() {
        let records: Vec<Uuid> = wanted.counted.iter().map(|id| id.uuid()).collect();
        let rows = sqlx::query(
            "select q.record_id, \
                    (select count(*) from ( \
                         select from cells c \
                         where c.library_id = $1 and c.record_id = q.record_id \
                         limit $3) held) as cells \
             from (select distinct unnest($2::uuid[]) as record_id) q",
        )
        .bind(library)
        .bind(&records)
        .bind(MAX_CELLS_READ as i64 + 1)
        .fetch_all(&mut *conn)
        .await?;
        for row in &rows {
            seen.count(
                row.try_get("record_id")?,
                row.try_get::<i64, _>("cells")? as usize,
            );
        }
    }
    if !wanted.above.is_empty() {
        let parents: Vec<Uuid> = wanted.above.iter().map(|id| id.uuid()).collect();
        let read = sqlx::query(
            "with recursive up as ( \
                 select c.record_id, c.field, c.kind, c.command_id, c.number, c.value \
                 from cells c \
                 where c.library_id = $1 and c.field = 'parent' and c.record_id = any($2) \
                 union \
                 select c.record_id, c.field, c.kind, c.command_id, c.number, c.value \
                 from up join cells c on c.library_id = $1 and c.field = 'parent' \
                      and c.record_id = nullif(trim(both '\"' from up.value), 'null')::uuid \
             ) select record_id, field, kind, command_id, number, value from up limit $3",
        )
        .bind(library)
        .bind(&parents)
        .bind(MAX_CELLS_READ as i64 + 1)
        .try_map(|row| hold(seen, &row))
        .fetch_all(&mut *conn)
        .await?;
        if read.len() > MAX_CELLS_READ {
            return Ok(false);
        }
    }
    if !wanted.whole.is_empty() {
        let records: Vec<Uuid> = wanted.whole.iter().map(|id| id.uuid()).collect();
        let read = sqlx::query(
            "select record_id, field, kind, command_id, number, \
                    case when field in ('purged', 'parent') then value end as value \
             from cells where library_id = $1 and record_id = any($2) limit $3",
        )
        .bind(library)
        .bind(&records)
        .bind(MAX_CELLS_READ as i64 + 1)
        .try_map(|row| hold(seen, &row))
        .fetch_all(&mut *conn)
        .await?;
        if read.len() > MAX_CELLS_READ {
            return Ok(false);
        }
        for record in &wanted.whole {
            seen.read_in_full(*record);
        }
    }
    Ok(true)
}

async fn write(
    conn: &mut PgConnection,
    library: LibraryId,
    account: UserId,
    now: Millis,
    writes: Writes,
) -> sqlx::Result<()> {
    file(conn, library, &writes).await?;
    if !writes.erased.is_empty() {
        let records: Vec<Uuid> = writes.erased.iter().map(|id| id.uuid()).collect();
        sqlx::query(
            "delete from cells where library_id = $1 and record_id = any($2) \
             and field <> 'purged'",
        )
        .bind(library)
        .bind(&records)
        .execute(&mut *conn)
        .await?;
    }
    if !writes.puts.is_empty() {
        let numbers: Vec<i64> = writes.puts.iter().map(|put| put.number.0).collect();
        let records: Vec<Uuid> = writes.puts.iter().map(|put| put.record.uuid()).collect();
        let commands: Vec<Uuid> = writes.puts.iter().map(|put| put.version.uuid()).collect();
        let kinds: Vec<i16> = writes.puts.iter().map(|put| put.home.code()).collect();
        let fields: Vec<&str> = writes.puts.iter().map(|put| put.field.as_str()).collect();
        let values: Vec<&str> = writes.puts.iter().map(|put| put.value.as_str()).collect();
        sqlx::query(
            "insert into cells (number, changed_ms, library_id, record_id, command_id, \
                                account_id, kind, field, value) \
             select q.number, $2, $1, q.record_id, q.command_id, $3, q.kind, q.field, q.value \
             from unnest($4::bigint[], $5::uuid[], $6::uuid[], $7::smallint[], $8::text[], \
                         $9::text[]) \
                  as q(number, record_id, command_id, kind, field, value) \
             on conflict (library_id, record_id, field) do update \
             set number = excluded.number, changed_ms = excluded.changed_ms, \
                 command_id = excluded.command_id, account_id = excluded.account_id, \
                 value = excluded.value",
        )
        .bind(library)
        .bind(now.0)
        .bind(account)
        .bind(&numbers)
        .bind(&records)
        .bind(&commands)
        .bind(&kinds)
        .bind(&fields)
        .bind(&values)
        .execute(&mut *conn)
        .await?;
    }
    if !writes.outcomes.is_empty() {
        let mut ids = Vec::with_capacity(writes.outcomes.len());
        let mut numbers = Vec::with_capacity(ids.capacity());
        let mut versions = Vec::with_capacity(ids.capacity());
        let mut results = Vec::with_capacity(ids.capacity());
        let mut rules = Vec::with_capacity(ids.capacity());
        let mut prints = Vec::with_capacity(ids.capacity());
        for (id, known) in &writes.outcomes {
            ids.push(id.uuid());
            let (number, version) = match known.result {
                Final::Applied { number, version } => (Some(number.0), Some(version.uuid())),
                _ => (None, None),
            };
            numbers.push(number);
            versions.push(version);
            results.push(known.result.code());
            rules.push(match known.result {
                Final::Invalid(rule) => Some(rule.code()),
                _ => None,
            });
            prints.push(known.fingerprint.to_vec());
        }
        sqlx::query(
            "insert into outcomes (decided_ms, number, library_id, command_id, account_id, \
                                   version, result, rule, fingerprint) \
             select $2, q.number, $1, q.command_id, $3, q.version, q.result, q.rule, \
                    q.fingerprint \
             from unnest($4::uuid[], $5::bigint[], $6::uuid[], $7::smallint[], \
                         $8::smallint[], $9::bytea[]) \
                  as q(command_id, number, version, result, rule, fingerprint) \
             on conflict (library_id, command_id) do update \
             set decided_ms = excluded.decided_ms, number = excluded.number, \
                 account_id = excluded.account_id, version = excluded.version, \
                 result = excluded.result, rule = excluded.rule, \
                 fingerprint = excluded.fingerprint",
        )
        .bind(library)
        .bind(now.0)
        .bind(account)
        .bind(&ids)
        .bind(&numbers)
        .bind(&versions)
        .bind(&results)
        .bind(&rules)
        .bind(&prints)
        .execute(&mut *conn)
        .await?;
    }
    sqlx::query("update library set head = $2, time_ms = $3 where id = $1")
        .bind(library)
        .bind(writes.head.0)
        .bind(now.0)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "delete from outcomes where library_id = $1 and command_id in ( \
             select command_id from outcomes where library_id = $1 and decided_ms <= $2 \
             order by decided_ms limit $3)",
    )
    .bind(library)
    .bind(now.0 - KEPT)
    .bind(CLEANUP_ROWS)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn snapshot(db: Db<'_>) -> sqlx::Result<super::Tx> {
    let mut tx = db.begin().await?;
    sqlx::query("set transaction isolation level repeatable read, read only")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

pub async fn read_page(
    db: Db<'_>,
    id: LibraryId,
    context: &RequestContext,
    epoch: Epoch,
    after: i64,
) -> sqlx::Result<Answer<(Millis, String)>> {
    let mut tx = snapshot(db).await?;
    let Some(state) = library(&mut tx, id, context, "").await? else {
        return Ok(Answer::Missing);
    };
    if state.epoch != epoch {
        return Ok(Answer::EpochChanged);
    }
    sqlx::query(
        "declare feed no scroll cursor for \
         select number, record_id, kind, command_id, account_id, changed_ms, field, \
                case when kind = 1 and field = 'text' and octet_length(value) > $3 \
                     then case when octet_length(value::jsonb #>> '{}') > $4 \
                               then null else value end \
                     else value end as value \
         from cells where library_id = $1 and number > $2 order by number",
    )
    .bind(id)
    .bind(after)
    .bind(LARGE_TEXT as i32 + 2)
    .bind(LARGE_TEXT as i32)
    .execute(&mut *tx)
    .await?;
    let mut page = Page::after(state.epoch, after, state.head);
    loop {
        let taken = sqlx::query("fetch 512 from feed")
            .try_map(|row| take(&mut page, &row))
            .fetch_all(&mut *tx)
            .await?;
        if taken.last() != Some(&true) {
            break;
        }
    }
    tx.commit().await?;
    let now = Millis::clock().never_before(state.time);
    Ok(Answer::Found((now, page.body())))
}

fn take(page: &mut Page, row: &PgRow) -> sqlx::Result<bool> {
    Ok(page.take(&feed::Row {
        number: row.try_get("number")?,
        record: row.try_get("record_id")?,
        home: Home::of(row.try_get("kind")?).ok_or_else(|| unreadable("a kind"))?,
        command: row.try_get("command_id")?,
        account: row.try_get("account_id")?,
        changed: Millis(row.try_get("changed_ms")?),
        field: row.try_get("field")?,
        value: row.try_get("value")?,
    }))
}

pub async fn read_note_text(
    db: Db<'_>,
    id: LibraryId,
    context: &RequestContext,
    note: RecordId,
) -> sqlx::Result<Answer<(Millis, String)>> {
    let mut tx = snapshot(db).await?;
    let Some(state) = library(&mut tx, id, context, "").await? else {
        return Ok(Answer::Missing);
    };
    let row = sqlx::query(
        "select command_id, number, value from cells \
         where library_id = $1 and record_id = $2 and field = 'text' and kind = 1",
    )
    .bind(id)
    .bind(note)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(row) = row else {
        return Ok(Answer::Missing);
    };
    let version: crate::domain::CommandId = row.try_get("command_id")?;
    let number: i64 = row.try_get("number")?;
    let text: &str = row.try_get("value")?;
    let now = Millis::clock().never_before(state.time);
    Ok(Answer::Found((
        now,
        feed::note_text(state.epoch, version, number, text),
    )))
}

pub enum Items {
    Found(Vec<Vec<(String, String)>>),
    TooLarge,
    Missing,
}

pub async fn read_items(
    db: Db<'_>,
    id: LibraryId,
    context: &RequestContext,
    records: &[RecordId],
) -> sqlx::Result<Items> {
    let mut tx = snapshot(db).await?;
    if library(&mut tx, id, context, "").await?.is_none() {
        return Ok(Items::Missing);
    }
    let ids: Vec<Uuid> = records.iter().map(|record| record.uuid()).collect();
    let items = Home::Record(Kind::Item).code();
    let (bytes, count): (i64, i64) = sqlx::query_as(
        "select coalesce(sum(octet_length(field) + octet_length(value)), 0)::bigint, count(*) \
         from cells where library_id = $1 and record_id = any($2) and kind = $3",
    )
    .bind(id)
    .bind(&ids)
    .bind(items)
    .fetch_one(&mut *tx)
    .await?;
    if bytes > EXPORT_VALUES as i64 || count > EXPORT_CELLS as i64 {
        return Ok(Items::TooLarge);
    }
    let mut cells: HashMap<RecordId, Vec<(String, String)>> = HashMap::new();
    sqlx::query(
        "select record_id, field, value from cells \
         where library_id = $1 and record_id = any($2) and kind = $3",
    )
    .bind(id)
    .bind(&ids)
    .bind(items)
    .try_map(|row: PgRow| {
        cells
            .entry(row.try_get("record_id")?)
            .or_default()
            .push((row.try_get("field")?, row.try_get("value")?));
        Ok(())
    })
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let live = Stored::flag(false);
    Ok(Items::Found(
        records
            .iter()
            .filter_map(|record| cells.remove(record))
            .filter(|cells| {
                cells
                    .iter()
                    .any(|(field, value)| field == PURGED && value == live.as_str())
            })
            .collect(),
    ))
}
