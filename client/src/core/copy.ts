import type {
  Cells,
  ChangeNumber,
  CommandId,
  Epoch,
  Group,
  GroupId,
  Libraries,
  NoteText,
  Outcome,
  Page,
  RecordId,
} from "../api/generated.ts";
import type { Many } from "./command.ts";
import type { Look, Tx } from "./db.ts";
import {
  bytes,
  type CopyId,
  type EpochRank,
  keptJson,
  type LocalLibrary,
  type LocalRecord,
  localLibrary,
  rankOf,
  type Seq,
  uuid,
} from "./ids.ts";
import { goAgain, prove, prune } from "./log.ts";
import { SPAN, finish, leaveLists, projectEdited, projectOn, takeEdits } from "./view.ts";

export interface Copy {
  readonly id: CopyId;
  readonly rank: EpochRank;
  readonly epoch: Epoch;
  readonly cursor: ChangeNumber;
  readonly goal: ChangeNumber | null;
  readonly bulk: boolean;
  readonly shown: boolean;
  readonly taken: Seq;
}

export const READS = 1;

const reads: { readonly [K in keyof Cells]: { readonly [name in keyof Cells[K]]-?: true } } = {
  item: {
    purged: true,
    trashed: true,
    "tag:": true,
    "collection:": true,
    "link:": true,
    type: true,
    creators: true,
    DOI: true,
    ISBN: true,
    ISSN: true,
    PMID: true,
    abstract: true,
    accessed: true,
    archive: true,
    callNumber: true,
    citationKey: true,
    date: true,
    edition: true,
    extra: true,
    institution: true,
    issue: true,
    language: true,
    number: true,
    pages: true,
    place: true,
    publication: true,
    publisher: true,
    rights: true,
    series: true,
    shortTitle: true,
    title: true,
    url: true,
    volume: true,
  },
  note: { purged: true, trashed: true, parent: true, text: true },
  attachment: {
    purged: true,
    trashed: true,
    parent: true,
    file: true,
    accessed: true,
    title: true,
    url: true,
  },
  annotation: {
    purged: true,
    trashed: true,
    parent: true,
    color: true,
    comment: true,
    order: true,
    page: true,
    position: true,
    text: true,
    type: true,
  },
  collection: { purged: true, trashed: true, parent: true, name: true },
  library: { "color:": true },
};
const known = JSON.stringify(
  Object.entries(reads).flatMap(([kind, names]) =>
    Object.keys(names).map((name) => `${kind}.${name}`),
  ),
);

export function syncing(look: Look, library: LocalLibrary): Copy | null {
  const newest = look.one<Omit<Copy, "epoch"> & { epoch: Uint8Array }>(
    `select c.id, c.epoch as rank, e.uid as epoch, c.cursor, c.goal, c.bulk, c.taken, c.id is l.shown as shown
     from library l cross join copy c indexed by copy_library on c.library = l.id
     cross join epoch e on e.rank = c.epoch
     where l.id = ? and l.state <> 'lost' order by c.id desc limit 1`,
    library,
  );
  return newest === undefined
    ? null
    : {
        ...newest,
        epoch: uuid(newest.epoch),
        bulk: Boolean(newest.bulk),
        shown: Boolean(newest.shown),
      };
}

export function begin(tx: Tx, library: LocalLibrary, rank: EpochRank): void {
  tx.run(
    `insert into copy(library, epoch, reads, bulk)
     select ?, ?, ?, not exists(select 1 from library where shown is not null)`,
    library,
    rank,
    READS,
  );
  tx.run("update library set state = 'open' where id = ?", library);
  const copy = syncing(tx, library);
  if (copy !== null) {
    projectEdited(tx, copy);
  }
}

function keep(tx: Tx, key: string, value: Uint8Array | string | number): void {
  tx.run(
    "insert into meta(key, value) values(?, ?) on conflict do update set value = excluded.value",
    key,
    value,
  );
}

export interface Creation {
  readonly group: GroupId;
  readonly name: string;
}

export function creation(look: Look): Creation | null {
  return keptJson<Creation>(look, "creation") ?? null;
}

export function holdCreation(tx: Tx, asked: Creation): void {
  keep(tx, "creation", JSON.stringify(asked));
  tx.tell();
}

export function endCreation(tx: Tx, group: GroupId): void {
  tx.run("delete from meta where key = 'creation' and value ->> 'group' = ?", group);
  tx.tell();
}

export function groupsDue(look: Look): boolean {
  return look.one("select 1 from meta where key = 'groups due'") !== undefined;
}

export function learnGroups(tx: Tx, groups: readonly Group[], isNewest: boolean): boolean {
  const before = keptJson<readonly Group[]>(tx, "groups") ?? [];
  const missing = before.filter((old) => !groups.some(({ groupID }) => groupID === old.groupID));
  keep(tx, "groups", JSON.stringify([...groups, ...missing]));
  if (isNewest) {
    tx.run("delete from meta where key = 'groups due'");
  }
  tx.tell();
  return groups.some(({ groupID, version }) =>
    before.some((old) => old.groupID === groupID && old.version !== version),
  );
}

export function learnLibraries(tx: Tx, { epoch, account, libraries }: Libraries): void {
  const rank = rankOf(tx, epoch);
  if (tx.one("select 1 from epoch where rank > ?", rank) !== undefined) {
    return;
  }
  keep(tx, "account", bytes(account));
  tx.run("insert or ignore into account(uid) values(?)", bytes(account));
  takeEdits(tx, rank);
  goAgain(tx, rank);
  for (const { id, kind, group, role, head, write, files, write_files } of libraries) {
    const before = tx.one<{ state: string }>("select state from library where uid = ?", bytes(id));
    tx.run(
      `insert into library(uid, kind, team, role, head, can_write, can_read_files, can_write_files)
       values(?, ?, ?, ?, ?, ?, ?, ?)
       on conflict do update set state = iif(state = 'halted', state, 'open'), role = excluded.role,
         head = excluded.head, can_write = excluded.can_write, can_read_files = excluded.can_read_files,
         can_write_files = excluded.can_write_files`,
      bytes(id),
      kind,
      group === null ? null : bytes(group),
      role,
      head,
      Number(write),
      Number(files),
      Number(write_files),
    );
    const library = localLibrary(tx, id) as LocalLibrary;
    const loaded = tx.one(
      `select 1 from copy where id = (select max(id) from copy where library = ?)
         and epoch = ? and (unread = 0 or reads >= ?)`,
      library,
      rank,
      READS,
    );
    if (before?.state === "lost" || loaded === undefined) {
      begin(tx, library, rank);
    }
    if (before?.state === "hidden") {
      tx.turn(library);
    }
  }
  const asked = creation(tx);
  if (asked !== null && libraries.some(({ group }) => group === asked.group)) {
    endCreation(tx, asked.group);
  }
  if (libraries.some(({ kind }) => kind === "group")) {
    const groups = keptJson<readonly Group[]>(tx, "groups") ?? [];
    const listed = groups.filter(({ libraryID }) => libraries.some(({ id }) => id === libraryID));
    keep(tx, "groups due", 1);
    tx.run("update meta set value = ? where key = 'groups'", JSON.stringify(listed));
  } else {
    tx.run("delete from meta where key in ('groups', 'groups due')");
  }
  const gone = tx.all<{ id: LocalLibrary }>(
    `select id from library where state <> 'lost'
       and uid not in (select unhex(value, '-') from json_each(?))`,
    JSON.stringify(libraries.map(({ id }) => id)),
  );
  for (const { id } of gone) {
    tx.run("update library set state = 'lost', shown = null where id = ?", id);
    tx.run("delete from file_use where library = ?", id);
    prune(tx, id);
    tx.turn(id);
  }
  tx.tell();
}

const STAGE = `
create temp table if not exists page(
  number int, record int, account int, version blob, kind text, time text, large text, cells blob)`;

const STAGED = `
insert into page
select value ->> 'number',
  (select id from record where library = ?1 and uid = unhex(value ->> 'record', '-')),
  (select id from account where uid = unhex(value ->> 'account', '-')),
  unhex(value ->> 'command', '-'), value ->> 'kind', value ->> 'time', value -> 'large',
  jsonb_extract(value, '$.cells')
from jsonb_each(?2)`;

const CELLS = `
insert or replace into cell
select ?, p.record, f.key,
  case f.type when 'text' then json_quote(f.atom) when 'array' then f.value when 'object' then f.value
    when 'null' then 'null' when 'true' then 'true' when 'false' then 'false' else f.atom end,
  p.version, p.number, p.account, iif(f.key = 'purged', p.time, null)
from page p cross join json_each(p.cells) f`;

const LARGE = `
insert or replace into cell
select ?1, p.record, f.value, coalesce(
    (select w.value from write w cross join edit e on e.seq = w.edit
      where w.record = p.record and w.cell = f.value and p.version in (e.id, e.version)),
    (select c.value from cell c
      where c.copy = (select shown from library where id = ?2) and c.record = p.record
        and c.name = f.value and c.version = p.version)),
  p.version, p.number, p.account, null
from page p cross join json_each(p.large) f`;

const UNREAD = `
update copy set unread = 1 where id = ?1 and unread = 0 and exists(
  select 1 from (
    select p.kind, f.key as name from page p cross join json_each(p.cells) f
    union all select p.kind, f.value from page p cross join json_each(p.large) f)
  where kind || '.' || name not in (select value from json_each(?2))
    and kind || '.' || substr(name, 1, instr(name, ':')) not in (select value from json_each(?2)))`;

const PROVED = `
select e.id, p.number from page p cross join edit e on e.id = p.version
where e.state in ('waiting', 'aside', 'expired')
  or (e.state = 'applied' and e.number is null and e.epoch = ?)`;

const EQUAL = `
update cell set value = (select value from write where edit = ?3 and record = cell.record and cell = 'text')
where copy in (select id from copy where library = ?1) and record = (select record from edit where seq = ?3)
  and name = 'text' and version = ?2 and value is null`;

export function keepTexts(tx: Tx, library: LocalLibrary, outcomes: readonly Outcome[]): void {
  for (const outcome of outcomes) {
    if (outcome.result === "applied" && outcome.version !== outcome.id) {
      const own = tx.one<{ seq: Seq }>("select seq from edit where id = ?", bytes(outcome.id));
      tx.run(EQUAL, library, bytes(outcome.version), own?.seq ?? null);
    }
  }
}

function store(tx: Tx, library: LocalLibrary, copy: Copy, page: Page): Int32Array {
  const { changes } = page;
  tx.run(
    "insert or ignore into account(uid) select unhex(value, '-') from json_each(?)",
    JSON.stringify([...new Set(changes.map(({ account }) => account))]),
  );
  tx.run(
    `insert into record(library, uid, kind)
     select ?, unhex(value ->> 0, '-'), value ->> 1 from json_each(?) where true
     on conflict do update set kind = excluded.kind where kind is null`,
    library,
    JSON.stringify(changes.map(({ record, kind }) => [record, kind])),
  );
  tx.run(STAGE);
  tx.run("delete from page");
  tx.run(STAGED, library, JSON.stringify(changes));
  const purged = tx.all<{ record: LocalRecord }>(
    "select record from page where cells ->> 'purged'",
  );
  if (purged.length > 0) {
    leaveLists(
      tx,
      copy.id,
      purged.map(({ record }) => record),
    );
    tx.run(
      "delete from cell where copy = ? and record in (select record from page where cells ->> 'purged')",
      copy.id,
    );
  }
  tx.run(CELLS, copy.id);
  tx.run(LARGE, copy.id, library);
  tx.run(UNREAD, copy.id, known);
  for (const { id, number } of tx.all<{ id: Uint8Array; number: ChangeNumber }>(
    PROVED,
    copy.rank,
  )) {
    prove(tx, copy.rank, uuid(id), number);
  }
  return tx.numbers("select distinct record from page");
}

export function takePages(
  tx: Tx,
  library: LocalLibrary,
  pages: Many<Page>,
): "taken" | "ignored" | "halted" {
  const copy = syncing(tx, library);
  if (copy === null) {
    return "ignored";
  }
  const older = tx.one<{ covers: ChangeNumber }>(
    `select iif(c.epoch = ?1, c.cursor, coalesce((
        select max(number) from edit indexed by edit_state
        where library = l.id and state = 'applied' and epoch = ?1), 0)) as covers
     from library l join copy c on c.id = l.shown
     where l.id = ?2 and l.shown <> ?3`,
    copy.rank,
    library,
    copy.id,
  );
  let { cursor, goal } = copy;
  let result: "taken" | "ignored" | "halted" = "ignored";
  const records = new Set<LocalRecord>();
  for (const page of pages) {
    if (page.epoch !== copy.epoch) {
      break;
    }
    if (page.head < page.after) {
      tx.run("update library set state = 'halted' where id = ?", library);
      tx.tell();
      result = "halted";
      break;
    }
    if (page.after !== cursor) {
      break;
    }
    result = "taken";
    cursor = page.through;
    goal =
      older === undefined
        ? (goal ?? page.head)
        : (Math.max(goal ?? 0, page.head, older.covers) as ChangeNumber);
    tx.run(
      "update copy set cursor = ?, goal = ?, cut = ? where id = ?",
      cursor,
      goal,
      Number(page.through < page.head),
      copy.id,
    );
    tx.run("update library set head = ? where id = ?", page.head, library);
    for (const record of store(tx, library, copy, page)) {
      records.add(record as LocalRecord);
    }
  }
  if (cursor === copy.cursor && goal === copy.goal) {
    return result;
  }
  if (copy.shown) {
    for (const record of records) {
      tx.touch(record);
    }
  } else {
    projectOn(tx, copy, records);
    if (goal !== null && cursor >= goal) {
      if (copy.bulk) {
        finish(tx, copy);
      }
      tx.run("update library set shown = ? where id = ?", copy.id, library);
      tx.turn(library);
    }
    tx.tell();
  }
  prune(tx, library);
  return result;
}

export function missingText(
  look: Look,
  library: LocalLibrary,
): { readonly note: RecordId; readonly version: CommandId } | null {
  const missing = look.one<{ uid: Uint8Array; version: Uint8Array }>(
    `select r.uid, c.version from cell c indexed by cell_missing cross join record r on r.id = c.record
     where c.copy = ? and c.value is null and c.name = 'text' limit 1`,
    syncing(look, library)?.id ?? null,
  );
  return missing === undefined ? null : { note: uuid(missing.uid), version: uuid(missing.version) };
}

export function takeText(
  tx: Tx,
  library: LocalLibrary,
  note: RecordId,
  { epoch, version, text }: NoteText,
): boolean {
  const copy = syncing(tx, library);
  const record = tx.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    library,
    bytes(note),
  );
  if (copy === null || copy.epoch !== epoch || record === undefined) {
    return false;
  }
  const wasWhole = missingText(tx, library) === null;
  const stored = tx.run(
    "update cell set value = ? where copy = ? and record = ? and name = 'text' and version = ?",
    JSON.stringify(text),
    copy.id,
    record.id,
    bytes(version),
  );
  if (stored > 0) {
    tx.touch(record.id);
    prune(tx, library);
    if (!wasWhole && missingText(tx, library) === null) {
      tx.tell();
    }
  }
  return stored > 0;
}

const DEAD = `
select copy.id from copy cross join library l on l.id = copy.library
where l.state = 'lost'
  or (copy.id is not l.shown and copy.id < (select max(id) from copy where library = l.id))
order by copy.id limit 1`;

const SLICE = `
select record from cell where copy = ?1 union select record from entry where copy = ?1
order by record limit 1 offset ?2`;

export function sweep(tx: Tx, records: number): boolean {
  const dead = tx.one<{ id: CopyId }>(DEAD);
  if (dead === undefined) {
    return false;
  }
  const end =
    tx.one<{ record: number }>(SLICE, dead.id, records)?.record ?? Number.MAX_SAFE_INTEGER;
  const deleted = [
    ...["cell", "entry"].map((table) =>
      tx.run(`delete from ${table} where copy = ? and record < ?`, dead.id, end),
    ),
    tx.run(
      `delete from search where rowid >= ?1 * ${SPAN} and rowid < ?1 * ${SPAN} + min(?2, ${SPAN})`,
      dead.id,
      end,
    ),
  ];
  if (deleted.some((rows) => rows > 0)) {
    return true;
  }
  const next = tx.one<{ name: string; record: LocalRecord }>(
    "select name, record from member where copy = ? order by name, record limit 1 offset ?",
    dead.id,
    10 * records,
  );
  if (next !== undefined) {
    tx.run(
      "delete from member where copy = ? and (name, record) < (?, ?)",
      dead.id,
      next.name,
      next.record,
    );
    return true;
  }
  tx.run("delete from member where copy = ?", dead.id);
  tx.run("delete from copy where id = ?", dead.id);
  return tx.one(DEAD) !== undefined;
}
