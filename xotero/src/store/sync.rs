use std::collections::HashMap;

use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};

use super::Db;
use crate::domain::{Epoch, LibraryId, RecordId, RequestContext, UserId, Uuid};
use crate::sync::decide::{decide, wanted, Cell, Moment, Remembered, Seen, Wanted, Writes};
use crate::sync::feed::{self, Page};
use crate::sync::model::{
    Decision, Field, Final, Home, Kind, Millis, Number, Rule, Sent, Stored, CLEANUP_ROWS, KEPT,
    LARGE_TEXT, PURGED,
};

pub enum Answer<T> {
    Found(T),
    EpochChanged,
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
    let row = sqlx::query(&format!(
        "select l.head, l.time_ms, i.epoch from library l cross join instance i \
         where l.id = $1{lock}"
    ))
    .bind(library)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let user = context.principal.user_id;
    let access = super::library_access(&mut *conn, user, context.api_key_id, Some(library))
        .await?
        .into_iter()
        .next();
    let Some(access) = access else {
        return Ok(None);
    };
    Ok(Some(Library {
        head: row.try_get("head")?,
        time: Millis(row.try_get("time_ms")?),
        epoch: row.try_get("epoch")?,
        may_write: access.write,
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
    read(&mut tx, id, &wanted(sent, home), sent.len(), &mut seen).await?;
    let moment = Moment {
        now,
        account: user,
        may_write: state.may_write,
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

fn held(row: &PgRow) -> sqlx::Result<(RecordId, Field, Cell)> {
    let field: String = row.try_get("field")?;
    let cell = Cell {
        home: Home::of(row.try_get("kind")?).ok_or_else(|| unreadable("a kind"))?,
        version: row.try_get("command_id")?,
        number: Number(row.try_get("number")?),
        value: row.try_get::<Option<String>, _>("value")?.map(Stored::json),
    };
    Ok((row.try_get("record_id")?, Field::listed(&field), cell))
}

async fn read(
    conn: &mut PgConnection,
    library: LibraryId,
    wanted: &Wanted,
    commands: usize,
    seen: &mut Seen,
) -> sqlx::Result<()> {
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
        let rows = sqlx::query(
            "select c.record_id, c.field, c.kind, c.command_id, c.number, \
                    case when q.always or c.command_id is distinct from q.base \
                         then c.value end as value \
             from unnest($2::uuid[], $3::text[], $4::uuid[], $5::bool[]) \
                  as q(record_id, field, base, always) \
             join cells c on c.library_id = $1 and c.record_id = q.record_id \
                         and c.field = q.field",
        )
        .bind(library)
        .bind(&records)
        .bind(&fields)
        .bind(&bases)
        .bind(&always)
        .fetch_all(&mut *conn)
        .await?;
        for row in &rows {
            let (record, field, cell) = held(row)?;
            seen.hold(record, field, cell);
        }
    }
    if !wanted.above.is_empty() {
        let parents: Vec<Uuid> = wanted.above.iter().map(|id| id.uuid()).collect();
        let rows = sqlx::query(
            "with recursive up as ( \
                 select c.record_id, c.field, c.kind, c.command_id, c.number, c.value \
                 from cells c \
                 where c.library_id = $1 and c.field = 'parent' and c.record_id = any($2) \
                 union \
                 select c.record_id, c.field, c.kind, c.command_id, c.number, c.value \
                 from up join cells c on c.library_id = $1 and c.field = 'parent' \
                      and c.record_id = nullif(trim(both '\"' from up.value), 'null')::uuid \
             ) select record_id, field, kind, command_id, number, value from up",
        )
        .bind(library)
        .bind(&parents)
        .fetch_all(&mut *conn)
        .await?;
        for row in &rows {
            let (record, field, cell) = held(row)?;
            seen.hold(record, field, cell);
        }
    }
    if !wanted.whole.is_empty() {
        let records: Vec<Uuid> = wanted.whole.iter().map(|id| id.uuid()).collect();
        let inside: Vec<String> = wanted
            .whole
            .iter()
            .map(|id| Stored::parent(Some(*id)).into_string())
            .collect();
        let rows = sqlx::query(
            "select record_id, field, kind, command_id, number, \
                    case when field in ('purged', 'parent') then value end as value \
             from cells where library_id = $1 and record_id = any($2)",
        )
        .bind(library)
        .bind(&records)
        .fetch_all(&mut *conn)
        .await?;
        let children = sqlx::query(
            "select c.record_id, c.field, c.kind, c.command_id, c.number, c.value \
             from unnest($2::text[]) as t(parent) \
             cross join lateral ( \
                 select record_id, field, kind, command_id, number, value from cells \
                 where library_id = $1 and field = 'parent' and value = t.parent \
                 limit $3 \
             ) c",
        )
        .bind(library)
        .bind(&inside)
        .bind(commands as i64 + 1)
        .fetch_all(&mut *conn)
        .await?;
        for row in rows.iter().chain(&children) {
            let (record, field, cell) = held(row)?;
            seen.hold(record, field, cell);
        }
    }
    Ok(())
}

async fn write(
    conn: &mut PgConnection,
    library: LibraryId,
    account: UserId,
    now: Millis,
    writes: Writes,
) -> sqlx::Result<()> {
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
    let mut page = Page::after(after, state.head);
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
    'page: loop {
        let rows = sqlx::query("fetch 512 from feed")
            .fetch_all(&mut *tx)
            .await?;
        if rows.is_empty() {
            break;
        }
        for row in &rows {
            let row = feed::Row {
                number: row.try_get("number")?,
                record: row.try_get("record_id")?,
                home: Home::of(row.try_get("kind")?).ok_or_else(|| unreadable("a kind"))?,
                command: row.try_get("command_id")?,
                account: row.try_get("account_id")?,
                changed: Millis(row.try_get("changed_ms")?),
                field: row.try_get("field")?,
                value: row.try_get("value")?,
            };
            if !page.take(row) {
                break 'page;
            }
        }
    }
    tx.commit().await?;
    let now = Millis::clock().never_before(state.time);
    Ok(Answer::Found((now, page.body(state.epoch))))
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
    let text: String = row.try_get("value")?;
    let now = Millis::clock().never_before(state.time);
    Ok(Answer::Found((
        now,
        format!(
            r#"{{"epoch":"{}","version":"{version}","number":{number},"text":{text}}}"#,
            state.epoch
        ),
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
    most: i64,
) -> sqlx::Result<Items> {
    let mut tx = snapshot(db).await?;
    if library(&mut tx, id, context, "").await?.is_none() {
        return Ok(Items::Missing);
    }
    let ids: Vec<Uuid> = records.iter().map(|record| record.uuid()).collect();
    let items = Home::Record(Kind::Item).code();
    let bytes: i64 = sqlx::query_scalar(
        "select coalesce(sum(octet_length(value)), 0)::bigint from cells \
         where library_id = $1 and record_id = any($2) and kind = $3",
    )
    .bind(id)
    .bind(&ids)
    .bind(items)
    .fetch_one(&mut *tx)
    .await?;
    if bytes > most {
        return Ok(Items::TooLarge);
    }
    let rows = sqlx::query(
        "select record_id, field, value from cells \
         where library_id = $1 and record_id = any($2) and kind = $3",
    )
    .bind(id)
    .bind(&ids)
    .bind(items)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut cells: HashMap<RecordId, Vec<(String, String)>> = HashMap::new();
    for row in &rows {
        cells
            .entry(row.try_get("record_id")?)
            .or_default()
            .push((row.try_get("field")?, row.try_get("value")?));
    }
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
