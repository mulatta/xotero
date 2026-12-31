import type { Driver } from "./db.ts";

// SQLite adds a column on the line of the last one, so a copy that gets these columns later has this text.
const columns = [
  "names text not null default '[]'",
  "again int not null default 0 check(again in (0, 1))",
  "second text check(second is null or cell is not null)",
];
const taken = [
  "taken int not null default 0 check(taken >= 0)",
  "taken_for int not null default 0 check(taken_for >= 0)",
];

const kept = `
create table meta(
  key text primary key,
  value any not null
) strict, without rowid;

create table epoch(
  rank integer primary key,
  uid blob not null unique check(length(uid) = 16)
) strict;

create table library(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16),
  kind text not null check(kind in ('personal', 'group')),
  team blob check(length(team) = 16),
  state text not null default 'open' check(state in ('open', 'hidden', 'lost', 'halted')),
  role text check(role in ('owner', 'admin', 'member')),
  can_write int not null check(can_write in (0, 1)),
  can_read_files int not null check(can_read_files in (0, 1)),
  can_write_files int not null check(can_write_files in (0, 1)),
  head int not null default 0 check(head >= 0),
  skew int not null default 0,
  shown int references copy(id),
  check((kind = 'group') = (team is not null)),
  check(state <> 'lost' or shown is null)
) strict;

create table record(
  id integer primary key,
  library int not null references library(id),
  uid blob not null check(length(uid) = 16),
  kind text,
  unique(library, uid)
) strict;

create table edit(
  seq integer primary key,
  id blob not null unique check(length(id) = 16),
  library int not null references library(id),
  time int not null,
  command text,
  record int not null references record(id),
  cell text,
  base blob check(length(base) = 16),
  state text not null,
  sent int not null default 0 check(sent in (0, 1)),
  due int,
  tries int not null default 0,
  out int,
  cause text,
  aside_by text,
  resent int,
  successor blob references edit(id) deferrable initially deferred,
  epoch int references epoch(rank),
  number int check(number > 0),
  version blob check(length(version) = 16), ${columns.join(", ")},
  check(case state
    when 'replaced' then command is null
    when 'dismissed' then command is null
    when 'applied' then 1
    else command is not null end),
  check(case state
    when 'aside' then cause is not null and cause in ('400', '413', '500', 'behind')
    when 'refused' then cause is not null and
      (cause in ('conflict', 'gone', 'denied', 'file_missing', 'device') or cause glob 'invalid:?*')
    when 'dismissed' then 1
    else cause is null end),
  check(case state
    when 'waiting' then due is null or sent = 1
    when 'aside' then (due is null) = (cause = 'behind')
    else due is null end),
  check((state = 'replaced') = (successor is not null)),
  check((state = 'applied') = (epoch is not null)),
  check((epoch is null) = (version is null)),
  check(number is null or epoch is not null),
  check(state <> 'applied' or number is not null or version = id)
) strict;
create unique index edit_unsent on edit(record, cell, coalesce(base, x''))
  where state = 'waiting' and sent = 0 and cell is not null;
create index edit_state on edit(library, state, seq);

create table write(
  edit int not null references edit(seq),
  record int not null references record(id),
  cell text not null,
  value text not null,
  primary key(record, cell, edit)
) strict, without rowid;
create index write_edit on write(edit);

create table need(
  edit int not null references edit(seq),
  on_edit int not null references edit(seq),
  primary key(edit, on_edit),
  check(on_edit < edit)
) strict, without rowid;
create index need_on on need(on_edit);

create table file(
  sha256 blob primary key check(length(sha256) = 32),
  size int not null check(size > 0)
) strict, without rowid;

create table file_use(
  library int not null references library(id),
  attachment int not null references record(id),
  sha256 blob not null references file(sha256),
  pinned int not null default 0 check(pinned in (0, 1)),
  opened int not null,
  primary key(library, attachment)
) strict, without rowid;
create index file_use_of on file_use(sha256);

create table upload(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16),
  library int not null references library(id),
  attachment int not null references record(id),
  base blob check(length(base) = 16),
  sha256 blob references file(sha256),
  filename text not null,
  content_type text not null,
  kept int,
  state text not null
    check(state in ('waiting', 'posting', 'commanded', 'text', 'stopped', 'over')),
  ticket blob check(length(ticket) = 16),
  edit blob unique references edit(id),
  first int,
  due int,
  tries int not null default 0,
  cause text,
  check((state = 'over') = (sha256 is null)),
  check((state = 'posting') = (ticket is not null)),
  check((state in ('commanded', 'text')) = (edit is not null)),
  check(edit is null or first is not null),
  check(state <> 'stopped' or cause is not null),
  check(cause is null or state in ('waiting', 'posting', 'stopped'))
) strict;
create unique index upload_one on upload(library, attachment) where state in ('waiting', 'posting');
create index upload_open on upload(attachment) where state <> 'over';
create index upload_of on upload(sha256);

create trigger library_shown before update of shown on library
  when new.shown is not null and not exists(
    select 1 from copy
    where id = new.shown and library = new.id and cursor >= goal and bulk = 0)
  begin select raise(abort, 'a copy is shown once it is complete'); end;

create trigger edit_new before insert on edit
  when not (new.sent = 0 and (new.state = 'waiting'
    or (new.state = 'aside' and new.cause = 'behind')
    or (new.state = 'refused' and new.cause = 'device')))
  begin select raise(abort, 'an edit begins on this device'); end;
create trigger edit_home before insert on edit
  when (select library from record where id = new.record) is not new.library
  begin select raise(abort, 'an edit and its record have one library'); end;
create trigger edit_closed before insert on edit
  when exists(select 1 from meta where key = 'erase')
  begin select raise(abort, 'the copy is being deleted'); end;
create trigger edit_sent before update of sent on edit
  when old.sent > new.sent
  begin select raise(abort, 'a sent edit stays sent'); end;
create trigger edit_stays before delete on edit
  begin select raise(abort, 'the id of an edit stays known'); end;
create trigger write_fixed before update on write
  begin select raise(abort, 'an edit does not change'); end;
create trigger write_stays before delete on write
  when (select command from edit where seq = old.edit) is not null
  begin select raise(abort, 'an edit keeps its text'); end;
create trigger upload_closed before insert on upload
  when exists(select 1 from meta where key = 'erase')
  begin select raise(abort, 'the copy is being deleted'); end;
create trigger upload_fixed before update of id, uid, library, attachment, base, kept on upload
  begin select raise(abort, 'the choice of a file does not change'); end;
create trigger upload_bytes before update of sha256 on upload
  when new.sha256 is not null and new.sha256 is not old.sha256
  begin select raise(abort, 'the choice of a file does not change'); end;
create trigger upload_step before update of state on upload
  when old.state <> new.state and not case old.state
    when 'waiting' then new.state in ('posting', 'commanded', 'stopped', 'over')
    when 'posting' then new.state in ('waiting', 'commanded', 'stopped', 'over')
    when 'commanded' then new.state in ('waiting', 'text', 'over')
    when 'text' then new.state = 'over'
    when 'stopped' then new.state = 'over'
    else 0 end
  begin select raise(abort, 'no such step of an upload'); end;
create trigger upload_stays before delete on upload
  begin select raise(abort, 'the id of a choice stays known'); end;

insert into meta(key, value) values('life', lower(hex(randomblob(16))));
`;

const held = `
create table held(
  edit integer primary key references edit(seq),
  rank int not null references epoch(rank),
  time int not null,
  command text not null,
  writes text not null,
  names text not null,
  version blob not null check(length(version) = 16)
) strict;
create index held_rank on held(rank);
create index held_time on held(time);

create index edit_cell on edit(record, cell, seq) where state = 'applied';
create index edit_second on edit(record, second, seq) where state = 'applied' and second is not null;
create trigger edit_fixed before update of seq, id, library, time, record, cell, second, base, names on edit
  begin select raise(abort, 'an edit does not change'); end;
create trigger edit_text before update of command on edit
  when new.command is not null and new.command is not old.command
    and not exists(select 1 from held where edit = new.seq and command = new.command)
  begin select raise(abort, 'an edit does not change'); end;
create trigger edit_result before update of epoch, number, version on edit
  when old.state = 'applied' and new.state = 'applied' and (new.epoch is not old.epoch or new.version is not old.version
    or (old.number is not null and new.number is not old.number))
  begin select raise(abort, 'a result does not change'); end;
create trigger edit_step before update of state on edit
  when old.state <> new.state and not case old.state
    when 'waiting' then new.state in ('aside', 'applied', 'expired', 'refused')
      or (new.state = 'replaced' and old.sent = 0)
      or (new.state = 'dismissed'
        and (select state from library where id = old.library) = 'lost')
    when 'aside' then new.state in ('applied', 'expired', 'refused', 'dismissed')
    when 'expired' then new.state in ('applied', 'refused', 'dismissed')
    when 'refused' then new.state = 'dismissed'
    when 'applied' then new.state in ('waiting', 'aside')
      and exists(select 1 from held where edit = old.seq)
    else 0 end
  begin select raise(abort, 'no such step of an edit'); end;
`;

const loaded = `
create table copy(
  id integer primary key autoincrement,
  library int not null references library(id),
  epoch int not null references epoch(rank),
  reads int not null,
  unread int not null default 0 check(unread in (0, 1)),
  cursor int not null default 0 check(cursor >= 0),
  goal int check(goal >= 0),
  bulk int not null check(bulk in (0, 1)),
  cut int not null default 0 check(cut in (0, 1)), ${taken.join(", ")},
  check(cursor = 0 or goal is not null)
) strict;
create index copy_library on copy(library, id);
create trigger copy_new before insert on copy
  when new.epoch < (select max(epoch) from copy where library = new.library)
  begin select raise(abort, 'an old epoch does not return'); end;
create trigger copy_fixed before update of id, library, epoch, reads on copy
  begin select raise(abort, 'a copy keeps its epoch'); end;
create trigger copy_cursor before update of cursor on copy
  when new.cursor < old.cursor
  begin select raise(abort, 'a cursor does not go back'); end;

create table account(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16)
) strict;

create table cell(
  copy int not null,
  record int not null,
  name text not null,
  value text,
  version blob not null,
  number int not null,
  account int not null,
  time text,
  primary key(copy, record, name)
) strict, without rowid;
create index cell_missing on cell(copy, record) where value is null;

create table entry(
  copy int not null,
  record int not null,
  kind text not null,
  parent int,
  trashed int not null,
  type text,
  title text,
  creators text,
  year int,
  title_key text,
  creators_key text,
  added text,
  account int,
  listed int not null check(listed in (0, 1)),
  primary key(copy, record)
) strict, without rowid;
create index entry_title on entry(copy, kind, trashed, title_key, record) where listed = 1;
create index entry_parent on entry(copy, parent, record, trashed) where parent is not null;
create index entry_alone on entry(copy, trashed, title_key, record)
  where listed = 1 and parent is null and kind in ('note', 'attachment');
create index entry_creators on entry(copy, trashed, creators_key, title_key, record)
  where listed = 1 and kind = 'item';
create index entry_year on entry(copy, trashed, year, title_key, record)
  where listed = 1 and kind = 'item';
create index entry_added on entry(copy, trashed, added, title_key, record)
  where listed = 1 and kind = 'item';

create table member(
  copy int not null,
  name text not null,
  record int not null,
  primary key(copy, name, record)
) strict, without rowid;

create virtual table search using fts5(
  text,
  content = '',
  contentless_delete = 1,
  tokenize = "unicode61 remove_diacritics 0 categories 'L* M* N* P* S* C*'"
);
`;

export const steps: readonly string[] = [kept + held + loaded];

export const VERSION = steps.length;

export class NewerSchema extends Error {
  override name = "NewerSchema";
}

const tables = [...loaded.matchAll(/^create (?:virtual )?table (\w+)/gm)].map(([, name]) => name);
const loadedAgain = `
update library set shown = null;
${tables.map((name) => `drop table ${name};`).join("\n")}
${loaded}`;

const tookPlace = (statement: string) => `
with recursive link(edit, first) as (
  select l.seq, f.seq from edit l cross join held lh on lh.edit = l.seq
    cross join edit f on f.id = unhex(l.command ->> '$.base', '-') and f.record = l.record and f.cell = l.cell
    cross join held fh on fh.edit = f.seq
  where l.cell is not null and l.version = l.id
    and json_array_length(lh.writes) = 1 and json_array_length(fh.writes) = 1),
down(edit, root) as (
  select edit, first from link
  union all
  select d.edit, k.first from down d cross join link k on k.edit = d.root),
took(edit, root) as (select edit, root from down where root not in (select edit from link))
${statement};`;

const heldAgain = `
${columns.map((column) => `alter table edit add column ${column};`).join("\n")}
${taken.map((column) => `alter table copy add column ${column};`).join("\n")}
insert or replace into meta(key, value) values('lists due', 1);
update edit set names = (
  select json_group_array(value) from json_each(json_array(command ->> '$.base', command ->> '$.to_base'))
  where value is not null)
where command is not null and command ->> '$.type' <> 'record.purge';
update edit set names = (
  select json_group_array(distinct e.command ->> '$.id')
  from write p cross join write w on w.record = p.record cross join edit e on e.seq = w.edit
  where p.edit = edit.seq and w.edit < edit.seq and e.command is not null)
where command is not null and command ->> '$.type' = 'record.purge';
update edit set second = (
  select w.cell from write w where w.edit = edit.seq and w.record = edit.record and w.cell <> edit.cell)
where cell is not null;
drop trigger edit_fixed;
drop trigger edit_text;
drop trigger edit_result;
drop trigger edit_step;
${held}
insert into held(edit, rank, time, command, writes, names, version)
select e.seq, e.epoch, e.time, e.command,
  (select json_group_array(json_array(w.record, w.cell, w.value)) from write w where w.edit = e.seq),
  e.names, e.version
from edit e where e.state = 'applied' and e.command is not null;
${tookPlace("update held set command = json_set(held.command, '$.base', r.command ->> '$.base'), names = r.names from took t cross join held r on r.edit = t.root where held.edit = t.edit")}
${tookPlace("delete from held where edit in (select first from link)")}
`;

const isOf = (driver: Driver, sql: string) => driver.prepare(sql).all([]).length > 0;

// Until a schema is released the first step changes in place, so a copy with its number can hold the tables of an earlier build.
function earlierBuild(driver: Driver): string[] {
  const hasHeld = isOf(driver, "select 1 from sqlite_schema where name = 'held'");
  const isLoaded = isOf(
    driver,
    `select 1 from sqlite_schema where name = 'search' and sql like 'create virtual table%'
       and exists(select 1 from pragma_table_info('copy') where name = 'cut')`,
  );
  return [...(hasHeld ? [] : [heldAgain]), ...(isLoaded ? [] : [loadedAgain])];
}

export function migrate(driver: Driver, to = steps): void {
  const at = Number(driver.prepare("pragma user_version").all([])[0]?.["user_version"]);
  if (at > to.length) {
    throw new NewerSchema(`the database has schema ${at}, and this client knows ${to.length}`);
  }
  const missing = at === to.length ? earlierBuild(driver) : to.slice(at);
  if (missing.length === 0) {
    return;
  }
  // SQLite ignores this setting inside a transaction, and a step has to drop a table that others refer to.
  driver.exec("pragma foreign_keys = off");
  try {
    driver.exec("begin immediate");
    for (const step of missing) {
      driver.exec(step);
    }
    const [broken] = driver.prepare("pragma foreign_key_check").all([]);
    if (broken !== undefined) {
      throw new Error(`a row of ${broken["table"]} refers to nothing in ${broken["parent"]}`);
    }
    driver.exec(`pragma user_version = ${to.length}`);
    driver.exec("commit");
  } finally {
    if (driver.transacting()) {
      driver.exec("rollback");
    }
    driver.exec("pragma foreign_keys = on");
  }
}
