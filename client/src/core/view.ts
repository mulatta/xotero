import {
  type ChangeNumber,
  type CommandId,
  type Creator,
  type Fields,
  fields,
  type Kind,
  type RecordId,
  type StoredFile,
} from "../api/generated.ts";
import { clean, plainOf } from "../note/tree.ts";
import type { Copy } from "./copy.ts";
import type { Project, Tx } from "./db.ts";
import { type CopyId, type EpochRank, type LocalRecord, type Seq, uuid } from "./ids.ts";
import { overtaken } from "./log.ts";

export interface CellRow {
  readonly name: string;
  readonly value: string | null;
  readonly version: CommandId;
  readonly number: ChangeNumber;
}

export type WriteRow = {
  readonly edit: Seq;
  readonly id: CommandId;
  readonly cell: string;
  readonly value: string;
} & (
  | { readonly state: "waiting" }
  | {
      readonly state: "applied";
      readonly rank: EpochRank;
      readonly number: ChangeNumber | null;
      readonly version: CommandId;
    }
);

export interface Over {
  readonly state: string;
  readonly again: number;
  readonly overtaken: number;
}

export const isOver = ({ state, again, overtaken }: Over): boolean =>
  state === "applied" ||
  (overtaken === 0 && (state === "waiting" || (state === "aside" && again === 1)));

export interface ShownCell {
  readonly value: string | null;
  readonly version: CommandId;
  readonly from: "server" | "own";
}

type Place = readonly [rank: number, number: number, edit: number];

function above(a: Place, b: Place): boolean {
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

export function shown(
  cells: readonly CellRow[],
  writes: readonly WriteRow[],
  { rank, taken }: Pick<Copy, "rank" | "taken">,
): ReadonlyMap<string, ShownCell> {
  const found = new Map<string, ShownCell>();
  const places = new Map<string, Place>();
  for (const { name, value, version, number } of cells) {
    found.set(name, { value, version, from: "server" });
    places.set(name, [rank, number, Number.POSITIVE_INFINITY]);
  }
  const purged = found.get("purged");
  if (purged?.value === "true") {
    return new Map([["purged", purged]]);
  }
  for (const write of writes) {
    if (write.edit <= taken) {
      const held = found.get(write.cell);
      if (write.state === "waiting" && held?.version === write.id) {
        found.set(write.cell, { ...held, from: "own" });
      }
      continue;
    }
    const place: Place =
      write.state === "waiting"
        ? [Number.POSITIVE_INFINITY, write.edit, 0]
        : [write.rank, write.number ?? 0, write.edit];
    if (above(place, places.get(write.cell) ?? [rank, -1, 0])) {
      const version = write.state === "waiting" ? write.id : write.version;
      found.set(write.cell, { value: write.value, version, from: "own" });
      places.set(write.cell, place);
    }
  }
  return found;
}

export function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
}

// FTS5 takes U+180E for a blank, as Unicode 6.1 did.
const BLANK = /[\s\0\u180e]+/;
const SURROGATE = /[\ud800-\udfff]/;
const GRAM = 3;

export const SPAN = 4294967296;

export function runs(text: string): string[] {
  return [...new Set(fold(text.replaceAll("\u00ad", "")).split(BLANK))].filter((run) => run !== "");
}

export function indexed(text: string): string {
  const letters = new Set<string>();
  let tokens = "";
  for (const run of runs(text)) {
    const points = SURROGATE.test(run) ? [...run] : run;
    for (let at = 0; at < points.length; at += 1) {
      const gram = points.slice(at, at + GRAM);
      tokens += `${typeof gram === "string" ? gram : gram.join("")} `;
      letters.add(points[at] as string);
    }
  }
  return tokens + [...letters].join(" ");
}

export function phrase(run: string): string {
  const points = [...run];
  const grams = points
    .slice(0, Math.max(1, points.length - GRAM + 1))
    .map((_, at) => points.slice(at, at + GRAM).join(""));
  const quoted = `"${grams.join(" ").replaceAll('"', '""')}"`;
  return points.length > 1 && points.length < GRAM ? `${quoted} *` : quoted;
}

type Values = {
  readonly [K in keyof Fields["item"] | "name" | "text" | "comment"]?: string | null;
} & {
  readonly creators?: readonly Creator[];
  readonly purged?: boolean;
  readonly trashed?: boolean;
  readonly parent?: RecordId | null;
  readonly file?: Pick<StoredFile, "filename">;
};

type TextField = Exclude<keyof Fields["item"], "type" | "creators">;
const texts = Object.entries(fields.item)
  .filter(([, form]) => form === "text")
  .map(([name]) => name as TextField);

const read: readonly (keyof Values)[] = [
  "purged",
  "trashed",
  "parent",
  "type",
  "creators",
  ...texts,
  "name",
  "text",
  "comment",
  "file",
];

type ShownRecord = readonly [
  record: LocalRecord,
  kind: string,
  cells: Values,
  tags: readonly string[],
  added: string | null,
  account: number | null,
];

const CUT = 1000;

function firstLine(text: string | null | undefined): string {
  const line = (text ?? "")
    .slice(0, CUT)
    .split("\n")
    .find((part) => part.trim() !== "");
  return [...(line ?? "").trim()].slice(0, 120).join("");
}

const titles: { readonly [K in Kind]: (cells: Values) => string } = {
  item: ({ title }) => title ?? "",
  note: ({ text }) => firstLine(text),
  attachment: ({ title, file }) => title || (file?.filename ?? ""),
  annotation: ({ text, comment }) => firstLine(text) || firstLine(comment),
  collection: ({ name }) => name ?? "",
};

// The server leaves out the last zeros of a fraction, and the list orders the times as texts.
function inMillis(time: string): string {
  const [seconds, fraction = ""] = time.replace("Z", "").split(".");
  return `${seconds}.${fraction.slice(0, 3).padEnd(3, "0")}Z`;
}

function named(people: readonly Creator[]): string {
  const authors = people.filter(({ role }) => role === "author");
  const names = (authors.length > 0 ? authors : people).map(({ name, family }) => name ?? family);
  return names.length > 2 ? `${names[0]} et al.` : names.join(", ");
}

type Texts = readonly (string | null | undefined)[];
const inTrash = ({ trashed }: Values, title: string): Texts => (trashed === true ? [title] : []);
const searched: { readonly [K in Kind]: (cells: Values, title: string) => Texts } = {
  item: (cells) => [
    ...texts.map((name) => cells[name]),
    ...(cells.creators ?? []).map(({ name, given, family }) => name ?? `${given ?? ""} ${family}`),
  ],
  note: ({ text }) => [text],
  attachment: ({ title, file }) => [title, file?.filename],
  annotation: inTrash,
  collection: inTrash,
};

type Row = readonly [entry: readonly unknown[], tokens: string];

function rowOf(
  [record, kind, stored, tags, added, account]: ShownRecord,
  waiting: string | undefined,
): Row | null {
  if (stored.purged !== false || !Object.hasOwn(titles, kind)) {
    return null;
  }
  const nodes = kind === "note" ? clean(stored.text ?? "").nodes : null;
  const cells = nodes === null ? stored : { ...stored, text: plainOf(nodes) };
  const people = cells.creators ?? [];
  const title = titles[kind as Kind](cells);
  const creators = named(people);
  const year = /\d{4}/.exec(cells.date ?? "");
  const filed = waiting === undefined ? cells : { ...cells, file: { filename: waiting } };
  const inIndex = nodes === null ? filed : { ...cells, text: plainOf(nodes, " ") };
  const words = [...searched[kind as Kind](inIndex, title), ...tags];
  const entry = [
    record,
    kind,
    cells.parent ?? null,
    cells.trashed === true ? 1 : 0,
    cells.type ?? null,
    title,
    creators,
    year === null ? null : Number(year[0]),
    fold(title),
    fold(creators),
    added && inMillis(added),
    account,
  ];
  return [entry, indexed(words.join("\n"))];
}

const membership = (name: string) =>
  `(${name} >= 'tag:' and ${name} < 'tag;' or ${name} >= 'collection:' and ${name} < 'collection;'
    or ${name} >= 'link:' and ${name} < 'link;')`;

const isHeld = (name: string, value: string | null | undefined) =>
  value === "true" || (value === "false" && name.startsWith("link:"));
const holds = (cell = "") =>
  `(${cell}value = 'true' or ${cell}name >= 'link:' and ${cell}name < 'link;')`;

const WITHOUT_EDITS = `
select '[' || group_concat((
  select json_array(r.id, r.kind,
    json_group_object(c.name, json(c.value))
      filter (where c.name in (${read.map((name) => `'${name}'`).join(", ")})),
    json_group_array(substr(c.name, 5)) filter (where c.name >= 'tag:' and c.name < 'tag;' and c.value = 'true'),
    max(c.time),
    max(c.account) filter (where c.name = 'purged'))
  from cell c where c.copy = ?1 and c.record = r.id)) || ']' as rows
from json_each(?2) i cross join record r on r.id = i.value
where r.library = (select library from copy where id = ?1)
  and not exists(select 1 from write w where w.record = r.id)`;

const WITH_EDITS = `
select r.id as record, r.kind
from json_each(?2) i cross join record r on r.id = i.value
where r.library = (select library from copy where id = ?1)
  and exists(select 1 from write w where w.record = r.id)`;

const CELLS = `
select c.record, c.name, c.value, c.version, c.number, c.time, c.account
from json_each(?2) i cross join cell c on c.copy = ?1 and c.record = i.value`;

const WRITES = `
select w.record, w.edit, w.cell, w.value, e.id, e.state, e.epoch as rank, e.number, e.version, e.again,
  ${overtaken("e", "w")} as overtaken
from json_each(?) i cross join write w on w.record = i.value cross join edit e on e.seq = w.edit`;

const ENTRIES = `
insert or replace into entry
select ?1, value ->> 0, value ->> 1,
  (select p.id from record p
    where p.library = (select library from copy where id = ?1) and p.uid = unhex(r.value ->> 2, '-')),
  value ->> 3, value ->> 4, value ->> 5, value ->> 6, value ->> 7, value ->> 8, value ->> 9,
  value ->> 10, value ->> 11, ?3
from jsonb_each(?2) r`;

const WAITING = `
select u.attachment as record, u.filename
from json_each(?) i cross join upload u on u.attachment = i.value left join edit d on d.id = u.edit
where u.state <> 'over'
  and (u.state in ('waiting', 'posting') or (u.state = 'commanded' and d.state = 'waiting'))
order by u.id`;

const TOKENS = `insert or replace into search(rowid, text) values(?1 * ${SPAN} + ?2, ?3)`;
const NO_TOKENS = `delete from search where rowid = ?1 * ${SPAN} + ?2`;

const held = (names: string) => `
insert or ignore into member(copy, name, record) select ?1, ${names}`;

const left = (names: string) => `
delete from member where copy = ?1 and (name, record) in (select ${names})`;

const inCells = `c.name, c.record from json_each(?2) i cross join cell c on c.copy = ?1 and c.record = i.value
where ${membership("c.name")}`;

const inWrites = `w.cell, w.record from json_each(?2) i cross join write w on w.record = i.value
where ${membership("w.cell")}`;

const inList = "value ->> 1, value ->> 0 from json_each(?2)";

interface RawCell extends Omit<CellRow, "version"> {
  readonly record: LocalRecord;
  readonly version: Uint8Array;
  readonly time: string | null;
  readonly account: number;
}

interface RawWrite extends Pick<WriteRow, "edit" | "cell" | "value"> {
  readonly record: LocalRecord;
  readonly id: Uint8Array;
  readonly state: string;
  readonly rank: EpochRank | null;
  readonly number: ChangeNumber | null;
  readonly version: Uint8Array | null;
  readonly again: number;
  readonly overtaken: number;
}

type Membership = readonly [record: LocalRecord, name: string, held: boolean];

interface Edited {
  readonly record: LocalRecord;
  readonly kind: string;
  readonly theirs: readonly RawCell[];
  readonly mine: readonly RawWrite[];
  readonly seen: ReadonlyMap<string, ShownCell>;
}

function editedOn(tx: Tx, copy: Projected, ids: string): Edited[] {
  const records = tx.all<{ record: LocalRecord; kind: string }>(WITH_EDITS, copy.id, ids);
  const chosen = JSON.stringify(records.map(({ record }) => record));
  const cells = Map.groupBy(tx.all<RawCell>(CELLS, copy.id, chosen), ({ record }) => record);
  const writes = Map.groupBy(tx.all<RawWrite>(WRITES, chosen), ({ record }) => record);
  return records.map(({ record, kind }) => {
    const theirs = cells.get(record) ?? [];
    const mine = writes.get(record) ?? [];
    const open = mine.filter(isOver);
    const seen = shown(
      theirs.map((cell) => ({ ...cell, version: uuid(cell.version) })),
      open.map((write) => {
        const version = write.version && uuid<CommandId>(write.version);
        const state = write.state === "aside" ? "waiting" : write.state;
        return { ...write, state, id: uuid<CommandId>(write.id), version } as WriteRow;
      }),
      copy,
    );
    return { record, kind, theirs, mine, seen };
  });
}

function withEdits(tx: Tx, copy: Projected, ids: string): [ShownRecord, Membership[]][] {
  return editedOn(tx, copy, ids).map(({ record, kind, theirs, mine, seen }) => {
    const lives = seen.get("purged")?.value === "false";
    const names = new Set([...theirs.map(({ name }) => name), ...mine.map(({ cell }) => cell)]);
    const members = [...names]
      .filter((name) => /^(?:tag|collection|link):/.test(name))
      .map((name) => [record, name, lives && isHeld(name, seen.get(name)?.value)] as const);
    const tags = members.filter(([, name, held]) => held && name.startsWith("tag:"));
    const birth = theirs.find(({ name }) => name === "purged");
    return [
      [
        record,
        kind,
        Object.fromEntries(read.map((name) => [name, JSON.parse(seen.get(name)?.value ?? "null")])),
        tags.map(([, name]) => name.slice(4)),
        birth?.time ?? null,
        birth?.account ?? null,
      ],
      members,
    ];
  });
}

type Projected = Pick<Copy, "id" | "rank" | "bulk" | "taken">;

export function projectOn(tx: Tx, copy: Projected, records: Iterable<LocalRecord>): void {
  const ids = JSON.stringify([...records]);
  const without = tx.one<{ rows: string | null }>(WITHOUT_EDITS, copy.id, ids)?.rows;
  const edited = withEdits(tx, copy, ids);
  const seen: ShownRecord[] = [...JSON.parse(without ?? "[]"), ...edited.map(([seen]) => seen)];
  const waiting = tx.all<{ record: LocalRecord; filename: string }>(WAITING, ids);
  const names = new Map(waiting.map(({ record, filename }) => [record, filename]));
  const rows = [];
  const gone = [];
  // FTS5 writes a segment of its index at each row that does not come after the one before it.
  for (const one of seen.sort(([a], [b]) => a - b)) {
    const [entry, tokens] = rowOf(one, names.get(one[0])) ?? [null, ""];
    if (entry === null) {
      gone.push(one[0]);
    } else {
      rows.push(entry);
    }
    if (tokens === "") {
      tx.run(NO_TOKENS, copy.id, one[0]);
    } else {
      tx.run(TOKENS, copy.id, one[0], tokens);
    }
  }
  tx.run(
    "delete from entry where copy = ? and record in (select value from json_each(?))",
    copy.id,
    JSON.stringify(gone),
  );
  tx.run(ENTRIES, copy.id, JSON.stringify(rows), copy.bulk ? 0 : 1);
  if (!copy.bulk) {
    tx.run(left(`${inCells} and not ${holds("c.")}`), copy.id, ids);
    tx.run(held(`${inCells} and ${holds("c.")}`), copy.id, ids);
    const members = JSON.stringify(edited.flatMap(([, members]) => members));
    tx.run(left(`${inList} where not value ->> 2`), copy.id, members);
    tx.run(held(`${inList} where value ->> 2`), copy.id, members);
  }
}

const COPIES = `
select c.id, c.epoch as rank, c.bulk, c.taken
from library l cross join copy c indexed by copy_library on c.library = l.id
where l.state <> 'lost'
  and l.id in (select r.library from json_each(?) i cross join record r on r.id = i.value)
  and (c.id = l.shown or c.id = (select max(id) from copy where library = l.id))`;

export const project: Project = (tx, records) => {
  const ids = JSON.stringify([...records]);
  for (const { bulk, ...copy } of tx.all<Projected>(COPIES, ids)) {
    projectOn(tx, { ...copy, bulk: Boolean(bulk) }, records);
  }
};

const EDITED = `
select distinct w.record from edit e indexed by edit_state cross join write w on w.edit = e.seq
where e.library = (select library from copy where id = ?)
  and (e.state in ('waiting', 'applied') or (e.state = 'aside' and e.again = 1))`;

const editedIn = (tx: Tx, copy: CopyId): LocalRecord[] =>
  tx.all<{ record: LocalRecord }>(EDITED, copy).map(({ record }) => record);

export function projectEdited(tx: Tx, copy: Projected): void {
  projectOn(tx, copy, editedIn(tx, copy.id));
}

const OLDER = `
select s.id, s.epoch as rank, s.bulk, s.taken
from library cross join copy s on s.id = library.shown
where s.epoch < ?1 and s.taken_for < ?1`;

const TAKE = `
insert or replace into cell
select ?1, t.value ->> 0, t.value ->> 1, t.value ->> 2, unhex(t.value ->> 3, '-'), 0,
  coalesce(c.account, (select a.id from meta m cross join account a on a.uid = m.value where m.key = 'account')),
  c.time
from json_each(?2) t
  left join cell c on c.copy = ?1 and c.record = t.value ->> 0 and c.name = t.value ->> 1`;

export function takeEdits(tx: Tx, rank: EpochRank): void {
  for (const copy of tx.all<Projected>(OLDER, rank)) {
    const edited = editedIn(tx, copy.id);
    const purged: LocalRecord[] = [];
    const cells = editedOn(tx, copy, JSON.stringify(edited)).flatMap(({ record, seen }) => {
      const own = [...seen].filter(([, { from }]) => from === "own");
      const purge = own.find(([name, { value }]) => name === "purged" && value === "true");
      if (purge !== undefined) {
        purged.push(record);
      }
      return (purge === undefined ? own : [purge]).map(([name, { value, version }]) => [
        record,
        name,
        value,
        version,
      ]);
    });
    leaveLists(tx, copy.id, purged);
    tx.run(
      "delete from cell where copy = ? and name <> 'purged' and record in (select value from json_each(?))",
      copy.id,
      JSON.stringify(purged),
    );
    tx.run(TAKE, copy.id, JSON.stringify(cells));
    tx.run(
      "update copy set taken = (select coalesce(max(seq), 0) from edit), taken_for = ? where id = ?",
      rank,
      copy.id,
    );
    for (const record of edited) {
      tx.touch(record);
    }
  }
}

const MEMBERS = `
insert into member select copy, name, record from cell
where copy = ? and ${holds()} and ${membership("name")} order by name, record`;

export function finish(tx: Tx, copy: Projected): void {
  tx.run(MEMBERS, copy.id);
  tx.run("update entry set listed = 1 where copy = ?", copy.id);
  tx.run("update copy set bulk = 0 where id = ?", copy.id);
  projectEdited(tx, { ...copy, bulk: false });
}

export function leaveLists(tx: Tx, copy: CopyId, records: Iterable<LocalRecord>): void {
  const ids = JSON.stringify([...records]);
  tx.run(left(inCells), copy, ids);
  tx.run(left(inWrites), copy, ids);
}
