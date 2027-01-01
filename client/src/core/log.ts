import {
  type ChangeNumber,
  type Command,
  type CommandId,
  type Epoch,
  type LibraryId,
  limits,
  type Outcome,
  type RecordId,
  type Rule,
  routes,
} from "../api/generated.ts";
import {
  type Aside,
  type Build,
  buildOf,
  type Clocks,
  fails,
  leaves,
  type PutAside,
} from "./aside.ts";
import {
  type Base,
  broken,
  type CellName,
  cellOf,
  commandOf,
  type Drafted,
  type Many,
  namesAndCells,
  namesOf,
  recordOf,
  type Write,
  writesOf,
} from "./command.ts";
import type { Look, Tx } from "./db.ts";
import {
  bytes,
  type EpochRank,
  type LocalLibrary,
  type LocalRecord,
  localRecord,
  type Seq,
  uuid,
} from "./ids.ts";
import { type ServerMs, timeOf } from "./time.ts";

export type { Aside };
export type Refusal = "conflict" | "gone" | "denied" | "file_missing" | `invalid:${Rule}`;
export type Cause = Refusal | "device" | Aside | "behind";

export type Fate =
  | { readonly id: CommandId; readonly fate: "saved"; readonly base: Base }
  | { readonly id: CommandId; readonly fate: "refused" };

export class BrokenDraft extends Error {
  override name = "BrokenDraft";
  readonly id: CommandId;
  readonly rule: Rule;

  constructor(id: CommandId, rule: Rule) {
    super(`the edit ${id} breaks the rule ${rule}`);
    this.id = id;
    this.rule = rule;
  }
}

export type Sending = (
  | { readonly mode: "together" }
  | { readonly mode: "alone"; readonly until: Seq }
) & { readonly fails: 0 | 1 | 2; readonly first?: CommandId | undefined };

export interface Outgoing {
  readonly epoch: Epoch;
  readonly commands: Many<Command>;
  readonly last: Seq;
}

export type Ended = { readonly id: CommandId } & (
  | { readonly state: "applied" }
  | { readonly state: "expired" }
  | { readonly state: "refused"; readonly cause: Refusal }
);

interface EditRow {
  readonly seq: Seq;
  readonly record: LocalRecord;
  readonly cell: string | null;
  readonly state:
    | "waiting"
    | "aside"
    | "applied"
    | "expired"
    | "refused"
    | "replaced"
    | "dismissed";
  readonly tries: number;
  readonly epoch: EpochRank | null;
  readonly number: ChangeNumber | null;
}

function find(look: Look, id: CommandId): EditRow | undefined {
  return look.one<EditRow>(
    "select seq, record, cell, state, tries, epoch, number from edit where id = ?",
    bytes(id),
  );
}

export const continued = `(d.state = 'refused' and d.cell is 'text' and exists(
  select 1 from record note cross join write later on later.record = note.id and later.cell = 'text'
    cross join edit upon on upon.seq = later.edit
  where note.id = d.record and note.kind = 'note' and upon.base = d.id and upon.state = 'refused'))`;

export const purging = (record: string) => `exists(
  select 1 from write w cross join edit e on e.seq = w.edit
  where w.record = ${record} and w.cell = 'purged' and w.value = 'true' and e.state = 'waiting')`;

export const overtaken = (edit: string, write: string) => `(exists(
  select 1 from edit later indexed by edit_cell
  where later.record = ${write}.record and later.cell = ${write}.cell and later.state = 'applied'
    and later.seq > ${edit}.seq) or exists(
  select 1 from edit later indexed by edit_second
  where later.record = ${write}.record and later.second = ${write}.cell and later.state = 'applied'
    and later.seq > ${edit}.seq) or exists(
  select 1 from write written cross join edit later on later.seq = written.edit
  where written.record = ${write}.record and written.cell = ${write}.cell
    and written.edit > ${edit}.seq and later.cell is null and later.state = 'applied'))`;

function open(row: EditRow | undefined): row is EditRow {
  return row?.state === "waiting" || row?.state === "aside" || row?.state === "expired";
}

function changed(tx: Tx, { seq, record }: Pick<EditRow, "seq" | "record">): void {
  tx.touch(record);
  for (const written of tx.numbers("select record from write where edit = ?", seq)) {
    tx.touch(written as LocalRecord);
  }
  tx.tell();
}

function dropText(
  tx: Tx,
  seq: Seq,
  state: "applied" | "dismissed" | "replaced",
  successor: CommandId | null = null,
): void {
  for (const written of tx.numbers("select record from write where edit = ?", seq)) {
    tx.touch(written as LocalRecord);
  }
  tx.run(
    `delete from member where (copy, name, record) in (
       select c.id, w.cell, w.record from write w cross join copy c
       where w.edit = ?1 and c.library = (select library from edit where seq = ?1))`,
    seq,
  );
  tx.run(
    "update edit set state = ?, command = null, due = null, successor = ? where seq = ?",
    state,
    successor && bytes(successor),
    seq,
  );
  tx.run("delete from write where edit = ?", seq);
}

function newest(look: Look, library: LocalLibrary) {
  return look.one<{ rank: EpochRank; uid: Uint8Array }>(
    "select e.rank, e.uid from copy c join epoch e on e.rank = c.epoch where c.library = ? order by c.id desc limit 1",
    library,
  );
}

function fateOf(id: CommandId, cause: Cause | null, version: CommandId): Fate {
  return cause === "device"
    ? { id, fate: "refused" }
    : { id, fate: "saved", base: { version } as Base };
}

export function already(look: Look, id: CommandId): Fate | undefined {
  const known = look.one<{ cause: Cause | null; version: Uint8Array | null }>(
    "select cause, version from edit where id = ?",
    bytes(id),
  );
  return known && fateOf(id, known.cause, known.version === null ? id : uuid(known.version));
}

export function add(
  tx: Tx,
  library: LocalLibrary,
  drafts: Many<Drafted>,
  settles: readonly CommandId[],
): Fate[] {
  dismiss(tx, settles);
  return drafts.map((drafted) => {
    const { id } = drafted;
    const known = already(tx, id);
    if (known !== undefined) {
      return known;
    }
    const rule = broken(drafted);
    if (rule !== null) {
      throw new BrokenDraft(id, rule);
    }
    return fateOf(id, store(tx, library, drafted), id);
  });
}

export function fatesOf(look: Look, ids: readonly CommandId[]): Fate[] | null {
  const fates: Fate[] = [];
  for (const id of ids) {
    const known = look.one<{ cause: Cause | null; version: Uint8Array | null }>(
      "select cause, version from edit where id = ?",
      bytes(id),
    );
    if (known === undefined) {
      return null;
    }
    fates.push(fateOf(id, known.cause, known.version === null ? id : uuid(known.version)));
  }
  return fates;
}

function sawBy(drafted: Drafted): readonly CommandId[] {
  if ("seen" in drafted) {
    const below = (drafted.below ?? []).flatMap(([, seen]) => seen);
    return [...drafted.seen, ...below].map(([, version]) => version);
  }
  return basesOf(drafted).flatMap(({ version }) => (version === null ? [] : [version]));
}

function basesOf(drafted: Drafted): readonly Base[] {
  if ("to_base" in drafted) {
    return [drafted.base, drafted.to_base];
  }
  return "base" in drafted ? [drafted.base] : [];
}

interface Last {
  readonly seq: Seq;
  readonly id: Uint8Array;
  readonly base: Uint8Array | null;
  readonly free: number;
}

interface Seat {
  readonly base: CommandId | null;
  readonly last: Last | undefined;
}

function lastWaiting(tx: Tx, record: LocalRecord, cell: CellName): Last | undefined {
  return tx.one<Last>(
    `select e.seq, e.id, e.base,
        e.sent = 0 and e.cell is not null and (select count(*) from write o where o.edit = e.seq) = 1
          as free
      from write w join edit e on e.seq = w.edit join library l on l.id = e.library
        left join copy s on s.id = l.shown
      where w.record = ? and w.cell = ? and e.state = 'waiting' and not ${overtaken("e", "w")}
        and (e.seq > coalesce(s.taken, 0) or e.id = (
          select version from cell where copy = s.id and record = w.record and name = w.cell))
      order by e.sent = 0 and e.cell is not null desc, w.edit desc limit 1`,
    record,
    cell,
  );
}

function seatsOf(tx: Tx, record: LocalRecord, drafted: Drafted, writes: Many<Write>): Seat[] {
  return basesOf(drafted).map(({ version }, n) => ({
    base: version,
    last: lastWaiting(tx, record, (writes[n] as Write).cell),
  }));
}

function conflicts(tx: Tx, record: LocalRecord, drafted: Drafted, seats: readonly Seat[]): boolean {
  const saw = sawBy(drafted);
  const ends = ["replaced", "aside", ...(drafted.type === "note.set_text" ? ["refused"] : [])];
  return (
    tx.one(`select 1 where ${purging("?")}`, record) !== undefined ||
    seats.some(({ base, last }) => last !== undefined && uuid(last.id) !== base) ||
    saw.some((version) => ends.includes(find(tx, version)?.state ?? ""))
  );
}

interface Need {
  readonly seq: Seq;
  readonly state: "waiting" | "aside";
}

function needsOf(
  tx: Tx,
  library: LocalLibrary,
  saw: readonly CommandId[],
  records: readonly (RecordId | LibraryId)[],
): Need[] {
  return tx.all<Need>(
    `select seq, state from edit where state in ('waiting', 'aside')
      and id in (select unhex(value, '-') from json_each(?))
    union
    select e.seq, e.state from json_each(?) named
      cross join record r on r.library = ? and r.uid = unhex(named.value, '-')
      cross join write w on w.record = r.id and w.cell = 'purged' and w.value = 'false'
      cross join edit e on e.seq = w.edit and e.state in ('waiting', 'aside')`,
    JSON.stringify(saw),
    JSON.stringify(records),
    library,
  );
}

function uidOf(look: Look, library: LocalLibrary): LibraryId {
  const row = look.one<{ uid: Uint8Array }>("select uid from library where id = ?", library);
  if (row === undefined) {
    throw new Error(`the library ${library} is not known`);
  }
  return uuid(row.uid);
}

function store(tx: Tx, library: LocalLibrary, drafted: Drafted): Cause | null {
  const { id } = drafted;
  const home = uidOf(tx, library);
  const asked = commandOf(drafted);
  const cell = cellOf(asked);
  const { record, kind } = recordOf(asked, home);
  const at = localRecord(tx, library, record, kind);
  const seats = cell === null ? [] : seatsOf(tx, at, drafted, writesOf(asked, home));
  const refused = conflicts(tx, at, drafted, seats);
  const [only, ...more] = seats;
  const replaced = !refused && more.length === 0 && only?.last?.free ? only.last : undefined;
  if (replaced !== undefined) {
    dropText(tx, replaced.seq, "replaced", id);
  }
  const inherited = replaced?.base ? [uuid<CommandId>(replaced.base)] : [];
  const saw = replaced === undefined ? sawBy(drafted) : inherited;
  const base = replaced === undefined ? (only?.base ?? null) : (inherited[0] ?? null);
  const command = cell === null ? asked : ({ ...asked, base } as Command);
  const needs = refused ? [] : needsOf(tx, library, saw, [record, ...namesOf(command)]);
  const behind = needs.some(({ state }) => state === "aside");
  const cause = refused ? "device" : behind ? "behind" : null;
  const [, then] = writesOf(command, home);
  tx.run(
    "insert into edit(id, library, time, command, record, cell, second, base, state, cause, names) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    bytes(id),
    library,
    timeOf(id),
    JSON.stringify(command),
    at,
    cell,
    cell === null ? null : (then?.cell ?? null),
    base && bytes(base),
    refused ? "refused" : behind ? "aside" : "waiting",
    cause,
    JSON.stringify(saw),
  );
  const { seq } = find(tx, id) as EditRow;
  const below = "seen" in drafted ? (drafted.below ?? []) : [];
  const tombstones = below.map(([gone]): Write => ({ record: gone, cell: "purged", value: true }));
  for (const write of [...writesOf(command, home), ...tombstones]) {
    tx.run(
      "insert into write(edit, record, cell, value) values(?, ?, ?, ?)",
      seq,
      localRecord(tx, library, write.record),
      write.cell,
      JSON.stringify(write.value),
    );
  }
  for (const need of needs) {
    tx.run("insert into need(edit, on_edit) values(?, ?)", seq, need.seq);
  }
  changed(tx, { seq, record: at });
  return cause;
}

interface Picked {
  readonly seq: Seq;
  readonly command: Command;
}

function textOf(look: Look, seq: Seq): Command {
  const row = look.one<{ command: string }>("select command from edit where seq = ?", seq);
  return JSON.parse(row?.command ?? "");
}

function send(tx: Tx, epoch: Epoch, [first, ...rest]: readonly Picked[]): Outgoing | null {
  if (first === undefined) {
    return null;
  }
  const picked: Many<Picked> = [first, ...rest];
  for (const { seq } of picked) {
    tx.run("update edit set sent = 1 where seq = ?", seq);
  }
  return {
    epoch,
    commands: [first.command, ...rest.map(({ command }) => command)],
    last: (rest.at(-1) ?? first).seq,
  };
}

export function batch(
  tx: Tx,
  library: LocalLibrary,
  sending: Sending,
  now: ServerMs,
): Outgoing | null {
  const copy = newest(tx, library);
  if (copy === undefined) {
    return null;
  }
  const epoch = uuid<Epoch>(copy.uid);
  const due = tx.all<{ seq: Seq; bytes: number }>(
    `with recursive held(seq) as (
      select seq from edit where library = ?1 and state = 'waiting' and due > ?2
      union
      select need.edit from held join need on need.on_edit = held.seq)
    select seq, octet_length(command) as bytes from edit
    where library = ?1 and state = 'waiting' and seq not in held
    order by seq limit ?3`,
    library,
    now,
    sending.mode === "alone" ? 1 : limits.commands,
  );
  let bytesLeft = routes.commands.bytes - JSON.stringify({ epoch, commands: [] }).length + 1;
  let namesLeft: number = limits.namesAndCells;
  const picked: Picked[] = [];
  for (const { seq, bytes } of due) {
    bytesLeft -= bytes + 1;
    if (picked.length > 0 && bytesLeft < 0) {
      break;
    }
    const command = textOf(tx, seq);
    namesLeft -= namesAndCells(command);
    if (picked.length > 0 && namesLeft < 0) {
      break;
    }
    picked.push({ seq, command });
  }
  return send(tx, epoch, picked);
}

export function hear(
  tx: Tx,
  library: LocalLibrary,
  rank: EpochRank,
  outcomes: readonly Outcome[],
): Ended[] {
  if (newest(tx, library)?.rank !== rank) {
    return [];
  }
  const ended = outcomes.flatMap((outcome) =>
    outcome.result === "applied"
      ? apply(tx, rank, outcome.id, outcome.number, outcome.version)
      : withhold(tx, outcome),
  );
  return [...new Map(ended.map((end) => [end.id, end])).values()];
}

function withhold(tx: Tx, outcome: Exclude<Outcome, { result: "applied" }>): Ended[] {
  const { id, result } = outcome;
  const row = find(tx, id);
  if (!open(row) || (result === "early" && row.state !== "waiting") || result === row.state) {
    return [];
  }
  changed(tx, row);
  if (result === "early") {
    tx.run("update edit set due = time - ? where seq = ?", limits.aheadMillis, row.seq);
    return [];
  }
  tx.run("delete from held where edit = ?", row.seq);
  if (result === "expired") {
    tx.run("update edit set state = 'expired', cause = null, due = null where seq = ?", row.seq);
    return [{ id, state: "expired" }];
  }
  const cause: Refusal = result === "invalid" ? `invalid:${outcome.rule}` : result;
  tx.run("update edit set state = 'refused', cause = ?, due = null where seq = ?", cause, row.seq);
  return [{ id, state: "refused", cause }];
}

function apply(
  tx: Tx,
  rank: EpochRank,
  id: CommandId,
  number: ChangeNumber | null,
  version: CommandId,
  isProof = false,
): Ended[] {
  const row = find(tx, id);
  if (row?.state === "applied" && row.epoch === rank && row.number === null && version === id) {
    tx.run("update edit set number = ? where seq = ?", number, row.seq);
    tx.touch(row.record);
  }
  if (!open(row)) {
    return [];
  }
  const [cells = 0] = tx.numbers("select count(*) from write where edit = ?", row.seq);
  const sent = tx.one<{ base: CommandId | null }>(
    "select iif(cell is null, null, command ->> '$.base') as base from edit where seq = ?",
    row.seq,
  )?.base;
  tx.run(
    "update edit set state = 'applied', cause = null, due = null, epoch = ?, number = ?, version = ? where seq = ?",
    rank,
    number,
    bytes(version),
    row.seq,
  );
  versionOnScreen(tx, row.seq, rank, version);
  changed(tx, row);
  hold(tx, row.seq, rank);
  if (isProof && row.cell !== null && cells === 2 && isNewestShown(tx, row.seq)) {
    dropText(tx, row.seq, "applied");
  }
  const base = version === id && sent && cells === 1 ? sent : null;
  const ended: Ended[] = [
    { id, state: "applied" },
    ...(base === null ? [] : prove(tx, rank, base, null)),
  ];
  if (base !== null) {
    takePlace(tx, row, base);
  }
  return ended;
}

function versionOnScreen(tx: Tx, seq: Seq, rank: EpochRank, now: CommandId): void {
  tx.run(
    `update cell set version = ?3
     where version = coalesce(
         (select version from held where edit = ?1), (select id from edit where seq = ?1))
       and (copy, record, name) in (
         select s.id, w.record, w.cell from edit e cross join library l on l.id = e.library
           cross join copy s on s.id = l.shown and s.epoch < ?2
           cross join write w on w.edit = e.seq where e.seq = ?1)`,
    seq,
    rank,
    bytes(now),
  );
}

function isNewestShown(look: Look, seq: Seq): boolean {
  const shown = look.one(
    `select 1 from edit e cross join library l on l.id = e.library
     where e.seq = ? and l.shown = (select max(id) from copy where library = l.id)`,
    seq,
  );
  return shown !== undefined;
}

function hold(tx: Tx, seq: Seq, rank: EpochRank): void {
  tx.run(
    `insert into held(edit, rank, time, command, writes, names, version)
     select e.seq, ?2, e.time, e.command,
       (select json_group_array(json_array(w.record, w.cell, w.value)) from write w where w.edit = e.seq),
       e.names, e.version
     from edit e where e.seq = ?1
     on conflict do update set rank = excluded.rank, version = excluded.version`,
    seq,
    rank,
  );
}

function takePlace(tx: Tx, { seq, record, cell }: EditRow, base: CommandId): void {
  const first = tx.one<{ edit: Seq; base: string | null; names: string }>(
    `select h.edit, h.command ->> '$.base' as base, h.names from edit e cross join held h on h.edit = e.seq
     where e.id = ? and e.record = ? and e.cell = ? and json_array_length(h.writes) = 1`,
    bytes(base),
    record,
    cell,
  );
  if (first !== undefined) {
    tx.run(
      "update held set command = json_set(command, '$.base', ?), names = ? where edit = ?",
      first.base,
      first.names,
      seq,
    );
    tx.run("delete from held where edit = ?", first.edit);
  }
}

export function outlive(tx: Tx, library: LocalLibrary, now: ServerMs): void {
  const ended = tx.all<{ seq: Seq; record: LocalRecord }>(
    "select seq, record from edit indexed by edit_state where library = ? and state = 'aside' and time <= ?",
    library,
    now - limits.validMillis,
  );
  for (const row of ended) {
    tx.run("update edit set state = 'expired', cause = null, due = null where seq = ?", row.seq);
    changed(tx, row);
  }
  tx.run(
    `delete from held where edit in (
       select h.edit from held h indexed by held_time cross join edit e on e.seq = h.edit
       where h.time <= ?2 and e.library = ?1 and e.state in ('applied', 'expired'))`,
    library,
    now - limits.validMillis,
  );
}

export function goAgain(tx: Tx, rank: EpochRank): void {
  const again = tx.all<{ seq: Seq; record: LocalRecord; command: string; writes: string }>(
    `select e.seq, e.record, h.command, h.writes from held h indexed by held_rank
       cross join edit e on e.seq = h.edit
     where h.rank < ? and e.state = 'applied' and h.command ->> '$.type' <> 'attachment.set_file'
     order by e.seq`,
    rank,
  );
  for (const row of again) {
    tx.run(
      `update edit set state = 'waiting', sent = 1, again = 1, epoch = null, number = null,
         version = null, command = ? where seq = ?`,
      row.command,
      row.seq,
    );
    for (const [record, cell, value] of JSON.parse(row.writes) as [LocalRecord, string, string][]) {
      tx.run(
        "insert or ignore into write(edit, record, cell, value) values(?, ?, ?, ?)",
        row.seq,
        record,
        cell,
        value,
      );
    }
    changed(tx, row);
  }
  if (again.length === 0) {
    return;
  }
  const waiting = tx.all<{
    seq: Seq;
    library: LocalLibrary;
    record: LocalRecord;
    state: "waiting" | "aside";
    command: string;
    names: string;
  }>(
    `select e.seq, e.library, e.record, e.state, e.command, coalesce(h.names, e.names) as names
     from library l cross join edit e indexed by edit_state
       on e.library = l.id and e.state in ('waiting', 'aside')
       left join held h on h.edit = e.seq
     order by e.seq`,
  );
  for (const edit of waiting) {
    const command: Command = JSON.parse(edit.command);
    const { record } = recordOf(command, uidOf(tx, edit.library));
    const names = JSON.parse(edit.names) as CommandId[];
    const needs = needsOf(tx, edit.library, names, [record, ...namesOf(command)]).filter(
      (need) => need.seq < edit.seq,
    );
    for (const need of needs) {
      tx.run("insert or ignore into need(edit, on_edit) values(?, ?)", edit.seq, need.seq);
    }
    if (edit.state === "waiting" && needs.some(({ state }) => state === "aside")) {
      tx.run(
        "update edit set state = 'aside', cause = 'behind', due = null where seq = ?",
        edit.seq,
      );
      changed(tx, edit);
    }
  }
}

export function prove(
  tx: Tx,
  rank: EpochRank,
  id: CommandId,
  number: ChangeNumber | null,
): Ended[] {
  return apply(tx, rank, id, number, id, true);
}

const asideOf = "cause, coalesce(due, 0) as due, tries, out, aside_by as by, resent";

export function putAside(
  tx: Tx,
  id: CommandId,
  cause: Aside,
  now: ServerMs,
  build: Build | null,
): void {
  const row = tx.one<PutAside & Pick<EditRow, "seq" | "record" | "state">>(
    `select seq, record, state, ${asideOf} from edit where id = ?`,
    bytes(id),
  );
  if (row?.state !== "waiting" && row?.state !== "aside") {
    return;
  }
  const failed = fails(row, cause, build, now);
  tx.run(
    `update edit set state = 'aside', cause = ?, due = ?, tries = ?, out = ?, aside_by = ?
    where seq = ?`,
    failed.cause,
    failed.due,
    failed.tries,
    failed.out,
    failed.by,
    row.seq,
  );
  changed(tx, row);
  const behind = tx.all<{ seq: Seq; record: LocalRecord }>(
    `with recursive behind(seq) as (
      select ?
      union
      select e.seq from behind join need on need.on_edit = behind.seq
        join edit e on e.seq = need.edit and e.state = 'waiting')
    select seq, record from edit where seq in behind and state = 'waiting'`,
    row.seq,
  );
  for (const edit of behind) {
    tx.run("update edit set state = 'aside', cause = 'behind', due = null where seq = ?", edit.seq);
    changed(tx, edit);
  }
}

export function readyAside(tx: Tx, library: LocalLibrary, now: Clocks): Outgoing | null {
  const copy = newest(tx, library);
  if (copy === undefined) {
    return null;
  }
  const known = serverBuild(tx);
  const able = tx.all<PutAside & { seq: Seq }>(
    `select seq, ${asideOf} from edit
    where library = ?1 and state = 'aside'
      and time > ?2 - ?3 and time <= ?2 + ?4
      and not exists(
        select 1 from need join edit on_edit on on_edit.seq = need.on_edit
        where need.edit = edit.seq and on_edit.state in ('waiting', 'aside')
          and on_edit.time > ?2 - ?3)
    order by seq`,
    library,
    now.server,
    limits.validMillis,
    limits.aheadMillis,
  );
  const isExtra = ({ due }: PutAside) => Number(due > now.server);
  for (const { seq, ...aside } of able.toSorted((a, b) => isExtra(a) - isExtra(b))) {
    const left = leaves(aside, known, now);
    if (left !== null) {
      tx.run("update edit set out = ?, resent = ? where seq = ?", left.out, left.resent, seq);
      return send(tx, uuid(copy.uid), [{ seq, command: textOf(tx, seq) }]);
    }
  }
  return null;
}

export function retryAside(tx: Tx): void {
  tx.run("update edit set due = 0 where state = 'aside' and cause <> 'behind'");
}

export function serverBuild(look: Look): Build | null {
  const row = look.one<{ value: Build }>("select value from meta where key = 'server'");
  return row?.value ?? null;
}

export function meetServer(tx: Tx, named: string | undefined): void {
  const build = buildOf(named);
  if (build !== serverBuild(tx)) {
    tx.run(
      "insert into meta(key, value) values('server', ?) on conflict do update set value = excluded.value",
      build,
    );
  }
}

export function dismiss(tx: Tx, ids: readonly CommandId[]): void {
  for (const id of ids) {
    const row = tx.one<{ seq: Seq; record: LocalRecord }>(
      `select e.seq, e.record from edit e join library l on l.id = e.library
      where e.id = ? and (e.state in ('aside', 'expired', 'refused')
        or (e.state = 'waiting' and l.state = 'lost'))`,
      bytes(id),
    );
    if (row !== undefined) {
      changed(tx, row);
      tx.run("delete from held where edit = ?", row.seq);
      dropText(tx, row.seq, "dismissed");
    }
  }
}

export function prune(tx: Tx, library: LocalLibrary): void {
  const covered = tx.all<{ seq: Seq }>(
    `select e.seq from edit e
      join library l on l.id = e.library
      left join copy c on c.id = l.shown and c.id = (select max(id) from copy where library = l.id)
    where e.library = ? and e.state = 'applied' and e.command is not null
      and (l.state = 'lost' or e.epoch < c.epoch or (c.id is not null and not exists(
        select 1 from write w where w.edit = e.seq and not exists(
          select 1 from cell where copy = c.id and record = w.record
            and ((name = w.cell and number >= coalesce(e.number, 0) and value is not null)
              or (name = 'purged' and value = 'true'))))))`,
    library,
  );
  for (const { seq } of covered) {
    dropText(tx, seq, "applied");
  }
}
