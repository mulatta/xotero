import {
  type Command,
  type CommandId,
  type Fields,
  fields,
  type Group,
  type GroupId,
  type ItemType,
  type Kind,
  type LibraryId,
  type LibraryKind,
  type RecordId,
  type Role,
  type StoredFile,
  type Timestamp,
  type UserId,
} from "../api/generated.ts";
import type { Base, CellName, Seen } from "./command.ts";
import { type Creation, creation } from "./copy.ts";
import type { Bind, Look, Notice } from "./db.ts";
import { isHere } from "./file.ts";
import {
  bytes,
  type CopyId,
  type EpochRank,
  keptJson,
  type LocalLibrary,
  type LocalRecord,
  type LocalUpload,
  localLibrary,
  uuid,
} from "./ids.ts";
import { type Cause, continued } from "./log.ts";
import { type Rights, rightsOf, type Team } from "./rights.ts";
import { type Losses, losses, type Session } from "./session.ts";
import { type DeviceMs, daysLeft, type ServerMs, type Skew, serverTime } from "./time.ts";
import { keptUpload } from "./upload.ts";
import { type CellRow, fold, shown, type WriteRow } from "./view.ts";

export type Scope =
  | "all"
  | "trash"
  | "unfiled"
  | { readonly collection: RecordId }
  | { readonly records: readonly RecordId[] };

interface Order {
  readonly library: LibraryId;
  readonly scope: Scope;
  readonly tags: readonly string[];
  readonly match: string;
  readonly sort: "title" | "creators" | "year" | "added";
  readonly down: boolean;
}

interface Part extends Order {
  readonly from: number;
  readonly to: number;
}

export interface ListQuestion extends Part {
  readonly ask: "list";
}

export type Question =
  | { readonly ask: "state" }
  | { readonly ask: "libraries" }
  | ListQuestion
  | (Part & { readonly ask: "ids" })
  | (Order & { readonly ask: "place"; readonly record: RecordId })
  | {
      readonly ask: "cell";
      readonly library: LibraryId;
      readonly records: readonly RecordId[];
      readonly cell: CellName;
    }
  | {
      readonly ask: "family";
      readonly library: LibraryId;
      readonly records: readonly RecordId[];
    }
  | { readonly ask: "record"; readonly library: LibraryId; readonly record: RecordId }
  | { readonly ask: "annotations"; readonly library: LibraryId; readonly attachment: RecordId }
  | { readonly ask: "collections"; readonly library: LibraryId }
  | { readonly ask: "tags"; readonly library: LibraryId; readonly scope: Scope }
  | { readonly ask: "kept" }
  | { readonly ask: "account" }
  | { readonly ask: "creation" }
  | { readonly ask: "losses"; readonly library: LibraryId };

export type Cell<V> =
  | {
      readonly text: "here";
      readonly value: V | null;
      readonly base: Base;
      readonly from: "server" | "own";
      readonly kept: readonly CommandId[];
    }
  | { readonly text: "on its way" };

export interface ItemRow {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly type: ItemType | null;
  readonly title: string;
  readonly creators: string;
  readonly year: number | null;
  readonly added: Timestamp | null;
  readonly waiting: boolean;
}

export interface CellOfRecord {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly cell: Cell<unknown>;
}

export interface FamilyRow {
  readonly record: RecordId;
  readonly above: RecordId | null;
  readonly kind: Kind;
  readonly title: string;
  readonly seen: Seen;
}

export interface ChildRow {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly title: string;
  readonly trashed: boolean;
}

export interface OnDevice {
  readonly here: boolean;
  readonly pinned: boolean;
  readonly waiting: StoredFile | null;
}

type RecordOf<K extends Kind> = {
  readonly kind: K;
  readonly record: RecordId;
  readonly cells: { readonly [F in keyof Fields[K]]: Cell<Fields[K][F]> };
  readonly trashed: Cell<boolean>;
  readonly parent: Cell<RecordId>;
  readonly file: Cell<StoredFile>;
  readonly device: OnDevice;
  readonly tags: ReadonlyMap<string, Cell<boolean>>;
  readonly collections: ReadonlyMap<RecordId, Cell<boolean>>;
  readonly links: ReadonlyMap<RecordId, Cell<boolean>>;
  readonly unset: Base;
  readonly children: readonly ChildRow[];
  readonly seen: Seen;
  readonly added: {
    readonly by: UserId | null;
    readonly mine: boolean;
    readonly at: Timestamp | null;
  };
};

export type RecordAnswer = { [K in Kind]: RecordOf<K> }[Kind];

export interface AnnotationRow {
  readonly record: RecordId;
  readonly cells: RecordOf<"annotation">["cells"];
  readonly trashed: Cell<boolean>;
  readonly seen: Seen;
  readonly by: UserId | null;
  readonly mine: boolean;
  readonly waiting: boolean;
}

export interface LibraryRow {
  readonly library: LibraryId;
  readonly kind: LibraryKind;
  readonly group: GroupId | null;
  readonly state: "open" | "hidden" | "lost" | "halted";
  readonly team: Team | null;
  readonly rights: Rights;
  readonly skew: Skew;
  readonly shown: boolean;
  readonly whole: boolean;
  readonly loading: { readonly cursor: number; readonly goal: number | null } | null;
}

export interface CollectionRow {
  readonly record: RecordId;
  readonly parent: RecordId | null;
  readonly name: string;
}

export interface TagRow {
  readonly tag: string;
  readonly items: number;
  readonly color: Cell<string>;
}

export interface KeptEdit {
  readonly id: CommandId;
  readonly library: LibraryId;
  readonly record: RecordId | LibraryId;
  readonly command: Command;
  readonly why: Cause | "expired" | "lost";
  readonly server: Cell<unknown> | null;
  readonly entry: {
    readonly kind: Kind;
    readonly title: string;
    readonly parent: RecordId | null;
  } | null;
  readonly made: ServerMs;
  readonly before: readonly { readonly id: CommandId; readonly text: string }[];
}

export interface KeptFile {
  readonly upload: LocalUpload;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly filename: string;
  readonly why: string;
}

export interface StateAnswer {
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
  readonly session: Session["state"] | "deleted";
  readonly clockWrong: boolean;
  readonly waiting: number;
  readonly undecided: number;
  readonly files: number;
  readonly saved: boolean;
  readonly oldest: {
    readonly edit: CommandId;
    readonly daysLeft: number;
    readonly soon: boolean;
  } | null;
  readonly halted: readonly LibraryId[];
}

interface Answers {
  readonly state: StateAnswer;
  readonly libraries: readonly LibraryRow[];
  readonly list: { readonly total: number; readonly rows: readonly ItemRow[] };
  readonly ids: readonly RecordId[];
  readonly place: number | null;
  readonly cell: readonly CellOfRecord[];
  readonly family: readonly FamilyRow[];
  readonly record: RecordAnswer | null;
  readonly annotations: readonly AnnotationRow[];
  readonly collections: readonly CollectionRow[];
  readonly tags: readonly TagRow[];
  readonly kept: { readonly edits: readonly KeptEdit[]; readonly files: readonly KeptFile[] };
  readonly account: UserId | null;
  readonly creation: Creation | null;
  readonly losses: Losses;
}

export type Answer<Q extends Question> = Answers[Q["ask"]];

export interface Around {
  readonly now: DeviceMs;
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
}

export type Orders = Map<string, Int32Array>;

const warnDays = 14;
const WORDS = 8;

type Id = Uint8Array;

interface ShownCopy {
  readonly library: LocalLibrary;
  readonly uid: Id;
  readonly copy: CopyId;
  readonly rank: EpochRank;
}

function shownCopy(look: Look, library: LibraryId): ShownCopy | undefined {
  return look.one(
    `select l.id as library, l.uid, c.id as copy, c.epoch as rank
     from library l cross join copy c on c.id = l.shown where l.uid = ? and l.state <> 'hidden'`,
    bytes(library),
  );
}

type Filter = readonly [sql: string, ...bind: Bind[]];

const chosen = {
  items: "e.copy = ? and e.listed = 1 and e.kind = 'item' and e.trashed = 0",
  alone:
    "e.copy = ? and e.listed = 1 and e.kind in ('note', 'attachment') and e.trashed = 0 and e.parent is null",
  trash: `e.copy = ? and e.listed = 1 and e.trashed = 1
    and e.kind in ('item', 'note', 'attachment', 'annotation', 'collection')`,
};
type Among = keyof typeof chosen;

function filters(
  look: Look,
  at: ShownCopy,
  among: Among,
  { scope, tags, match }: Pick<Order, "scope" | "tags" | "match">,
): Filter[] {
  const found: Filter[] = [[chosen[among], at.copy]];
  const members = new Set(tags.map((tag) => `tag:${tag}`));
  if (scope === "unfiled") {
    const names = collections(look, at).map(({ record }) => `collection:${record}`);
    found.push([
      `e.record not in (select m.record from json_each(?) n
         cross join member m on m.copy = ? and m.name = n.value)`,
      JSON.stringify(names),
      at.copy,
    ]);
  } else if (typeof scope === "object" && "collection" in scope) {
    members.add(`collection:${scope.collection}`);
    found.push([
      `exists(select 1 from record r cross join entry c on c.copy = ? and c.record = r.id
         where r.library = ? and r.uid = ?)`,
      at.copy,
      at.library,
      bytes(scope.collection),
    ]);
  } else if (typeof scope === "object") {
    found.push([
      `e.record in (with recursive above(record) as (
         select r.id from json_each(?) n
           cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
         union select c.parent from above
           cross join entry c on c.copy = ? and c.record = above.record where c.parent is not null)
         select record from above)`,
      JSON.stringify(scope.records),
      at.library,
      at.copy,
    ]);
  }
  if (members.size > 0) {
    found.push([
      `e.record in (select m.record from json_each(?) n
         cross join member m on m.copy = ? and m.name = n.value
         group by m.record having count(*) = ?)`,
      JSON.stringify([...members]),
      at.copy,
      members.size,
    ]);
  }
  const words = fold(match).split(/\s+/).filter(Boolean);
  if (words.length > 0 && among === "items") {
    const first = words.slice(0, WORDS);
    found.push([
      `e.record in (select s.record from search s where s.copy = ?
         ${first.map(() => "and instr(s.text, ?) > 0").join(" ")} and not exists(
         select 1 from json_each(?) n where instr(s.text, n.value) = 0))`,
      at.copy,
      ...first,
      JSON.stringify(words.slice(WORDS)),
    ]);
  } else if (words.length > 0) {
    found.push([
      `not exists(select 1 from json_each(?) n where instr(coalesce(
         (select s.text from search s where s.copy = e.copy and s.record = e.record),
         e.title_key), n.value) = 0)`,
      JSON.stringify(words),
    ]);
  }
  return found;
}

const all = (found: readonly Filter[]) => found.map(([sql]) => sql).join(" and ");
const bound = (found: readonly Filter[]) => found.flatMap(([, ...bind]) => bind);

const keys: Record<Order["sort"], string> = {
  title: "e.title_key",
  creators: "e.creators_key",
  year: "e.year",
  added: "e.added",
};

function orderBy({ sort, down }: Order): string {
  const way = down ? "desc" : "asc";
  const nulls = sort === "added" ? (down ? "nulls first" : "nulls last") : "";
  return sort === "title" ? `2 ${way}, 1 ${way}` : `2 ${way} ${nulls}, 3, 1`;
}

function compute(look: Look, at: ShownCopy, question: Order): Int32Array {
  const { scope, sort, tags } = question;
  const isShelf = typeof scope === "object" && "collection" in scope;
  const parts: Among[] =
    scope === "trash" ? ["trash"] : isShelf || tags.length > 0 ? ["items"] : ["items", "alone"];
  const index = { items: `entry_${sort}`, alone: "entry_alone", trash: "entry_title" };
  const found = parts.map((among) => ({ among, where: filters(look, at, among, question) }));
  return look.numbers(
    `${found
      .map(
        ({
          among,
          where,
        }) => `select e.record, ${keys[sort]}${sort === "title" ? "" : ", e.title_key"}
         from entry e indexed by ${index[among]} where ${all(where)}`,
      )
      .join(" union all ")} order by ${orderBy(question)}`,
    ...found.flatMap(({ where }) => bound(where)),
  );
}

interface Ordered {
  readonly records: Int32Array;
  readonly isKnown: boolean;
  forget(): void;
}

function ordered(look: Look, at: ShownCopy, question: Order, orders: Orders): Ordered {
  const { scope, tags, match, sort, down } = question;
  const key = JSON.stringify([at.copy, scope, tags, match, sort, down]);
  const known = orders.get(key);
  const records = known ?? compute(look, at, question);
  orders.delete(key);
  orders.set(key, records);
  return { records, isKnown: known !== undefined, forget: () => orders.delete(key) };
}

function list(look: Look, at: ShownCopy, question: ListQuestion, orders: Orders): Answers["list"] {
  const { records, isKnown, forget } = ordered(look, at, question, orders);
  const window = records.slice(question.from, question.to);
  const rows = look.all<Omit<ItemRow, "record" | "waiting"> & { uid: Id; waiting: number }>(
    `select r.uid, e.kind, e.type, coalesce(e.title, '') as title,
       coalesce(e.creators, '') as creators, e.year, e.added,
       exists(select 1 from write w cross join edit d on d.seq = w.edit
         where w.record = e.record and d.state = 'waiting') as waiting
     from json_each(?) n cross join entry e on e.copy = ? and e.record = n.value
       cross join record r on r.id = e.record order by n.key`,
    JSON.stringify([...window]),
    at.copy,
  );
  if (isKnown && rows.length < window.length) {
    forget();
    return list(look, at, question, orders);
  }
  return {
    total: records.length,
    rows: rows.map(({ uid, waiting, ...row }) => ({
      record: uuid(uid),
      ...row,
      waiting: waiting === 1,
    })),
  };
}

function dashed(digits: string, from: number): RecordId {
  const cuts = [0, 8, 12, 16, 20, 32].map((cut) => from + cut);
  return cuts
    .slice(1)
    .map((cut, at) => digits.slice(cuts[at], cut))
    .join("-") as RecordId;
}

function ids(look: Look, records: Int32Array): RecordId[] {
  const { digits } = look.one<{ digits: string | null }>(
    `select group_concat(lower(hex(r.uid)), '') as digits
     from json_each(?) n cross join record r on r.id = n.value`,
    JSON.stringify([...records]),
  ) ?? { digits: null };
  return Array.from({ length: records.length }, (_, at) => dashed(digits ?? "", at * 32));
}

function place(look: Look, at: ShownCopy, id: RecordId, records: Int32Array): number | null {
  const row = look.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    at.library,
    bytes(id),
  );
  const index = row === undefined ? -1 : records.indexOf(row.id);
  return index === -1 ? null : index;
}

interface Named {
  readonly uid: Id;
  readonly local: LocalRecord;
}

function cellOfMany(
  look: Look,
  at: ShownCopy,
  records: readonly RecordId[],
  name: CellName,
): CellOfRecord[] {
  return look
    .all<Named & { kind: Kind }>(
      `select r.uid, r.id as local, e.kind from json_each(?) n
         cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
         cross join entry e on e.copy = ? and e.record = r.id order by n.key`,
      JSON.stringify(records),
      at.library,
      at.copy,
    )
    .map(({ uid, local, kind }) => ({
      record: uuid(uid),
      kind,
      cell: cellsOf(look, at, local).cell(name),
    }));
}

function family(look: Look, at: ShownCopy, records: readonly RecordId[]): FamilyRow[] {
  const rows = look.all<Named & { parent: LocalRecord | null; kind: Kind; title: string }>(
    `with recursive below(record) as (
       select r.id from json_each(?) n
         cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
       union select e.record from below
         cross join entry e indexed by entry_parent on e.copy = ? and e.parent = below.record)
     select r.uid, r.id as local, e.parent, e.kind, coalesce(e.title, '') as title
     from below cross join entry e on e.copy = ? and e.record = below.record
       cross join record r on r.id = e.record`,
    JSON.stringify(records),
    at.library,
    at.copy,
    at.copy,
  );
  const children = Map.groupBy(rows, ({ parent }) => parent);
  const left = new Set(rows);
  const deepestFirst: typeof rows = [];
  const visit = (row: (typeof rows)[number]) => {
    if (left.delete(row)) {
      children.get(row.local)?.forEach(visit);
      deepestFirst.push(row);
    }
  };
  rows.forEach(visit);
  const ids = new Map(rows.map(({ local, uid }) => [local, uuid<RecordId>(uid)]));
  return deepestFirst.map(({ uid, local, parent, kind, title }) => ({
    record: uuid(uid),
    above: parent === null ? null : (ids.get(parent) ?? null),
    kind,
    title,
    seen: cellsOf(look, at, local).seen,
  }));
}

interface CellsOf {
  readonly names: readonly string[];
  readonly seen: Seen;
  cell<V>(name: string): Cell<V>;
}

type RawCell = Omit<CellRow, "version"> & { readonly version: Id };
interface RawWrite {
  readonly id: Id;
  readonly cell: string;
  readonly state: string;
  readonly version: Id | null;
  readonly continued: number;
}

const writeColumns = `w.edit, d.id, w.cell, w.value, d.state, d.epoch as rank, d.number, d.version,
  ${continued} as continued`;

function cellsFrom(rank: EpochRank, raw: readonly RawCell[], own: readonly RawWrite[]): CellsOf {
  const cells = raw.map((row): CellRow => ({ ...row, version: uuid(row.version) }));
  const writes = own.map((row) => ({
    ...row,
    id: uuid<CommandId>(row.id),
    version: row.version && uuid<CommandId>(row.version),
  }));
  const covers = ({ state }: { state: string }) => state === "waiting" || state === "applied";
  const known = shown(cells, writes.filter(covers) as unknown as WriteRow[], rank);
  const kept = writes.filter((row) => !covers(row));
  return {
    names: [...new Set([...known.keys(), ...kept.map((row) => row.cell)])],
    seen: [...known].map(([name, { version }]) => [name, version] as const) as unknown as Seen,
    cell: <V>(name: string): Cell<V> => {
      const { value, version, from } = known.get(name) ?? {
        value: "null",
        version: null,
        from: "server",
      };
      if (value === null) {
        return { text: "on its way" };
      }
      return {
        text: "here",
        value: JSON.parse(value),
        base: { version } as Base,
        from,
        kept: kept.filter((row) => row.cell === name && !row.continued).map((row) => row.id),
      };
    },
  };
}

function cellsOf(look: Look, at: ShownCopy, record: LocalRecord): CellsOf {
  return cellsFrom(
    at.rank,
    look.all<RawCell>(
      "select name, value, version, number from cell where copy = ? and record = ?",
      at.copy,
      record,
    ),
    look.all<RawWrite>(
      `select ${writeColumns} from write w cross join edit d on d.seq = w.edit
       where w.record = ? and d.state not in ('replaced', 'dismissed') order by w.edit`,
      record,
    ),
  );
}

const everyUpload = `upload u cross join library l on l.id = u.library left join edit d on d.id = u.edit`;

function onDevice(
  look: Look,
  { library }: ShownCopy,
  attachment: LocalRecord,
  file: Cell<StoredFile>,
): OnDevice {
  const waiting = look.one<StoredFile>(
    `select u.content_type, u.filename, lower(hex(u.sha256)) as sha256, f.size
     from ${everyUpload} cross join file f on f.sha256 = u.sha256
     where u.attachment = ? and u.state <> 'over'
       and (u.state in ('waiting', 'posting') or (u.state = 'commanded' and d.state = 'waiting'))
     order by u.id desc limit 1`,
    attachment,
  );
  const used = look.one<{ pinned: number }>(
    "select pinned from file_use where library = ? and attachment = ?",
    library,
    attachment,
  );
  const value = waiting ?? (file.text === "here" ? file.value : null);
  return {
    here: value !== null && isHere(look, value.sha256),
    pinned: used?.pinned === 1,
    waiting: waiting ?? null,
  };
}

const guessedAccount = `coalesce(
  (select h.account from library l cross join entry h on h.copy = l.shown
    where l.kind = 'personal' and h.account is not null limit 1),
  (select c.account from library l
    cross join edit d indexed by edit_state on d.library = l.id and d.state = 'applied'
    cross join cell c on c.copy = l.shown and c.record = d.record and c.version = d.id limit 1))`;
const ownAccount = `iif(exists(select 1 from meta where key = 'account'),
  (select a.id from meta m cross join account a on a.uid = m.value where m.key = 'account'),
  ${guessedAccount})`;

function record(look: Look, at: ShownCopy, id: RecordId): RecordAnswer | null {
  const row = look.one<{
    local: LocalRecord;
    kind: string;
    account: Id | null;
    mine: number;
    added: Timestamp | null;
  }>(
    `select r.id as local, e.kind, a.uid as account, e.added,
       e.account is null or e.account is ${ownAccount} as mine
     from record r cross join entry e on e.copy = ? and e.record = r.id
       left join account a on a.id = e.account
     where r.library = ? and r.uid = ?`,
    at.copy,
    at.library,
    bytes(id),
  );
  if (row === undefined || !Object.hasOwn(fields, row.kind)) {
    return null;
  }
  const kind = row.kind as Kind;
  const { names, seen, cell } = cellsOf(look, at, row.local);

  const named = (prefix: string) =>
    names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
  const others = [...named("collection:"), ...named("link:")];
  const live = new Set(
    look
      .all<{ uid: Id }>(
        `select r.uid from json_each(?) n
           cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
           cross join entry e on e.copy = ? and e.record = r.id`,
        JSON.stringify(others),
        at.library,
        at.copy,
      )
      .map(({ uid }) => uuid<RecordId>(uid)),
  );
  const members = (prefix: string) =>
    (named(prefix) as RecordId[])
      .filter((other) => live.has(other))
      .map((other) => [other, cell<boolean>(prefix + other)] as const);
  const linked = look
    .all<{ uid: Id; local: LocalRecord }>(
      `select r.uid, r.id as local from member m cross join record r on r.id = m.record
       where m.copy = ? and m.name = ?`,
      at.copy,
      `link:${id}`,
    )
    .map(
      ({ uid, local }) =>
        [uuid<RecordId>(uid), cellsOf(look, at, local).cell<boolean>(`link:${id}`)] as const,
    );

  return {
    kind,
    record: id,
    cells: Object.fromEntries(
      Object.keys(fields[kind]).map((field) => [field, cell(field)]),
    ) as unknown,
    trashed: cell("trashed"),
    parent: cell("parent"),
    file: cell("file"),
    device: onDevice(look, at, row.local, cell("file")),
    tags: new Map(named("tag:").map((tag) => [tag, cell(`tag:${tag}`)])),
    collections: new Map(members("collection:")),
    links: new Map([...members("link:"), ...linked]),
    unset: { version: null } as Base,
    children: look
      .all<{ uid: Id; kind: Kind; title: string; trashed: number }>(
        `select r.uid, e.kind, coalesce(e.title, '') as title, e.trashed
         from entry e indexed by entry_parent cross join record r on r.id = e.record
         where e.copy = ? and e.parent = ? order by e.title_key, e.record`,
        at.copy,
        row.local,
      )
      .map(({ uid, trashed, ...child }) => ({
        record: uuid<RecordId>(uid),
        ...child,
        trashed: trashed === 1,
      })),
    seen,
    added: {
      by: row.account && uuid<UserId>(row.account),
      mine: row.mine === 1,
      at: row.added,
    },
  } as RecordAnswer;
}

function annotations(look: Look, at: ShownCopy, attachment: RecordId): AnnotationRow[] {
  const rows = look.all<{
    local: LocalRecord;
    uid: Id;
    account: Id | null;
    mine: number;
  }>(
    `select r.id as local, r.uid, a.uid as account,
       e.account is null or e.account is ${ownAccount} as mine
     from record p cross join entry e indexed by entry_parent on e.copy = ? and e.parent = p.id
       cross join record r on r.id = e.record left join account a on a.id = e.account
     where p.library = ? and p.uid = ? order by e.record`,
    at.copy,
    at.library,
    bytes(attachment),
  );
  const chosen = JSON.stringify(rows.map(({ local }) => local));
  const cells = Map.groupBy(
    look.all<RawCell & { record: LocalRecord }>(
      `select c.record, c.name, c.value, c.version, c.number
       from json_each(?) i cross join cell c on c.copy = ? and c.record = i.value`,
      chosen,
      at.copy,
    ),
    ({ record }) => record,
  );
  const writes = Map.groupBy(
    look.all<RawWrite & { record: LocalRecord }>(
      `select w.record, ${writeColumns}
       from json_each(?) i cross join write w on w.record = i.value cross join edit d on d.seq = w.edit
       where d.state not in ('replaced', 'dismissed') order by w.edit`,
      chosen,
    ),
    ({ record }) => record,
  );
  return rows.map(({ local, uid, account, mine }) => {
    const own = writes.get(local) ?? [];
    const { cell, seen } = cellsFrom(at.rank, cells.get(local) ?? [], own);
    return {
      record: uuid<RecordId>(uid),
      cells: Object.fromEntries(
        Object.keys(fields.annotation).map((field) => [field, cell(field)]),
      ) as unknown as AnnotationRow["cells"],
      trashed: cell<boolean>("trashed"),
      seen,
      by: account && uuid<UserId>(account),
      mine: mine === 1,
      waiting: own.some(({ state }) => state === "waiting"),
    };
  });
}

function collections(look: Look, at: ShownCopy): CollectionRow[] {
  return look
    .all<{ uid: Id; parent: Id | null; name: string }>(
      `with recursive live(record, parent) as (
         select e.record, null from entry e indexed by entry_title
           where e.copy = ?1 and e.listed = 1 and e.kind = 'collection' and e.trashed = 0
             and not exists(select 1 from entry p where p.copy = ?1 and p.record = e.parent)
         union select e.record, live.record from live
           cross join entry e indexed by entry_parent on e.copy = ?1 and e.parent = live.record
           where e.kind = 'collection' and e.trashed = 0)
       select r.uid, p.uid as parent, coalesce(e.title, '') as name
       from live cross join entry e on e.copy = ?1 and e.record = live.record
         cross join record r on r.id = live.record left join record p on p.id = live.parent
       order by e.title_key, e.record`,
      at.copy,
    )
    .map(({ uid, parent, name }) => ({ record: uuid(uid), parent: parent && uuid(parent), name }));
}

function tags(look: Look, at: ShownCopy, scope: Scope): TagRow[] {
  const isAll = scope === "all";
  const among = isAll || scope === "trash" ? "trash" : "items";
  const found = filters(look, at, among, { scope, tags: [], match: "" });
  const rows = look.all<{ tag: string; items: number }>(
    `select substr(m.name, 5) as tag, count(*) as items from member m
     where m.copy = ? and m.name >= 'tag:' and m.name < 'tag;'
       and m.record ${isAll ? "not" : ""} in (
         select e.record from entry e indexed by entry_title where ${all(found)})
     group by m.name`,
    at.copy,
    ...bound(found),
  );
  const colours = look.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    at.library,
    at.uid,
  )?.id;
  const { cell } = cellsOf(look, at, colours ?? (0 as LocalRecord));
  return rows.map((row) => ({ ...row, color: cell(`color:${row.tag}`) }));
}

const undecided = "(d.state <> 'waiting' or l.state = 'lost')";
const open = `library l cross join edit d indexed by edit_state
  on d.library = l.id and d.state in ('waiting', 'aside', 'expired', 'refused')`;
const ofFile = "exists(select 1 from upload u where u.edit = d.id)";

function kept(look: Look): Answers["kept"] {
  const edits = look.all<{
    id: Id;
    library: Id;
    record: Id;
    local: LocalRecord;
    cell: string | null;
    command: string;
    why: KeptEdit["why"];
    made: ServerMs;
    base: Id | null;
    here: number;
    continued: number;
  }>(
    `select d.id, d.base, ${continued} as continued, l.uid as library, r.uid as record, r.id as local, d.cell, d.command, d.time as made,
       case when l.state = 'lost' and d.state in ('waiting', 'aside') then 'lost'
         else coalesce(d.cause, d.state) end as why,
       r.uid = l.uid or exists(select 1 from entry e where e.copy = l.shown and e.record = r.id) as here
     from ${open} cross join record r on r.id = d.record
     where ${undecided} and not ${ofFile} order by d.seq`,
  );
  const files = look.all<
    Omit<KeptFile, "library" | "attachment"> & { library: Id; attachment: Id }
  >(
    `select u.id as upload, l.uid as library, r.uid as attachment, u.filename,
       case when l.state = 'lost' and coalesce(d.state, 'waiting') in ('waiting', 'aside')
           and u.state <> 'stopped' then 'lost'
         else coalesce(u.cause, d.cause, d.state) end as why
     from ${everyUpload} cross join record r on r.id = u.attachment
     where u.state <> 'over' and ${keptUpload} order by u.id`,
  );
  const earlier = new Map(
    edits
      .filter(({ continued }) => continued === 1)
      .map((edit) => [uuid<CommandId>(edit.id), edit] as const),
  );
  const under = (base: Id | null): typeof edits => {
    const edit = base === null ? undefined : earlier.get(uuid(base));
    return edit === undefined ? [] : [edit, ...under(edit.base)];
  };
  const latest = edits.filter(({ continued }) => continued === 0);
  return {
    edits: latest.map(({ local, cell, here, ...edit }) => {
      const before = under(edit.base);
      const library = uuid<LibraryId>(edit.library);
      const copy = here === 1 ? shownCopy(look, library) : undefined;
      const at = cell === null ? undefined : copy;
      const entry = look.one<{ kind: Kind; title: string; parent: Id | null }>(
        `select e.kind, coalesce(e.title, '') as title, p.uid as parent
         from entry e left join record p on p.id = e.parent where e.copy = ? and e.record = ?`,
        copy?.copy ?? null,
        local,
      );
      return {
        id: uuid(edit.id),
        library,
        record: uuid(edit.record),
        command: JSON.parse(edit.command),
        why: before.at(-1)?.why ?? edit.why,
        server: at === undefined || cell === null ? null : cellsOf(look, at, local).cell(cell),
        entry:
          entry === undefined ? null : { ...entry, parent: entry.parent && uuid(entry.parent) },
        made: edit.made,
        before: before.map(({ id, command }) => ({
          id: uuid(id),
          text: JSON.parse(command).text,
        })),
      };
    }),
    files: files.map((file) => ({
      ...file,
      library: uuid(file.library),
      attachment: uuid(file.attachment),
    })),
  };
}

function state(look: Look, { now, ...around }: Around): StateAnswer {
  const counted = look.one<{ waiting: number; undecided: number; early: number }>(
    `select count(*) filter (where not ${undecided} and not ${ofFile}) as waiting,
       count(*) filter (where ${undecided} and not ${ofFile} and not ${continued}) as undecided,
       count(*) filter (where not ${undecided} and d.due is not null) as early
     from ${open}`,
  ) ?? { waiting: 0, undecided: 0, early: 0 };
  const uploads = look.one<{ files: number; stopped: number }>(
    `select count(*) filter (where not ${keptUpload} and u.state <> 'text') as files,
       count(*) filter (where ${keptUpload}) as stopped
     from ${everyUpload} where u.state <> 'over'`,
  ) ?? { files: 0, stopped: 0 };
  const oldest = look
    .all<{ id: Id; skew: Skew }>(
      `select d.id, l.skew from ${open}
       where d.state in ('waiting', 'aside') and l.state <> 'lost' order by d.time - l.skew limit 1`,
    )
    .map(({ id, skew }) => {
      const edit = uuid<CommandId>(id);
      const left = daysLeft(edit, serverTime(now, skew));
      return { edit, daysLeft: left, soon: left <= warnDays };
    })[0];
  const session = look.one<{ state: Session["state"] }>(
    "select value ->> 'state' as state from meta where key = 'session'",
  );
  const { waiting, early } = counted;
  const lacking = counted.undecided + uploads.stopped;
  return {
    ...around,
    session: session?.state ?? "none",
    clockWrong: early > 0,
    waiting,
    undecided: lacking,
    files: uploads.files,
    saved: around.stored || waiting + lacking + uploads.files === 0,
    oldest: oldest ?? null,
    halted: look
      .all<{ uid: Id }>("select uid from library where state = 'halted'")
      .map(({ uid }) => uuid(uid)),
  };
}

function account(look: Look): UserId | null {
  const row = look.one<{ value: Id }>("select value from meta where key = 'account'");
  return row === undefined ? null : uuid(row.value);
}

function teams(look: Look): Team[] {
  const groups = keptJson<readonly Group[]>(look, "groups") ?? [];
  return groups.map((group) => ({
    group: group.groupID,
    library: group.libraryID,
    version: group.version,
    name: group.name,
    description: group.description,
    libraryEditing: group.libraryEditing,
    fileEditing: group.fileEditing,
  }));
}

function libraries(look: Look): LibraryRow[] {
  const known = teams(look);
  return look
    .all<
      Pick<LibraryRow, "kind" | "state" | "skew"> & {
        uid: Id;
        team: Id | null;
        role: Role | null;
        write: number;
        files: number;
        writeFiles: number;
        shown: CopyId | null;
        lacking: number;
        newest: CopyId | null;
        cursor: number;
        goal: number | null;
      }
    >(
      `select l.uid, l.kind, l.team, l.state, l.skew, l.shown, l.role, l.can_write as write,
         l.can_read_files as files, l.can_write_files as writeFiles, c.id as newest, c.cursor, c.goal,
         exists(select 1 from cell t indexed by cell_missing
           where t.copy = l.shown and t.value is null and t.name = 'text') as lacking
       from library l left join copy c on c.id = (select max(id) from copy where library = l.id)
       order by l.id`,
    )
    .map((row) => {
      const library = uuid<LibraryId>(row.uid);
      const team = known.find((each) => each.library === library) ?? null;
      const listed = {
        kind: row.kind,
        state: row.state,
        role: row.role,
        write: row.write === 1,
        files: row.files === 1,
        writeFiles: row.writeFiles === 1,
      };
      return {
        library,
        kind: row.kind,
        group: row.team && uuid<GroupId>(row.team),
        state: row.state,
        team,
        rights: rightsOf(listed),
        skew: row.skew,
        shown: row.shown !== null,
        whole: row.shown !== null && row.lacking === 0,
        loading:
          row.newest === row.shown || row.state === "lost"
            ? null
            : { cursor: row.cursor, goal: row.goal },
      };
    });
}

function answered(look: Look, question: Question, orders: Orders, around: Around): unknown {
  if (question.ask === "state") {
    return state(look, around);
  }
  if (question.ask === "libraries") {
    return libraries(look);
  }
  if (question.ask === "kept") {
    return kept(look);
  }
  if (question.ask === "account") {
    return account(look);
  }
  if (question.ask === "creation") {
    return creation(look);
  }
  if (question.ask === "losses") {
    const library = localLibrary(look, question.library);
    return library === undefined ? { edits: [], files: [] } : losses(look, [], library);
  }
  const at = shownCopy(look, question.library);
  switch (question.ask) {
    case "list":
      return at === undefined ? { total: 0, rows: [] } : list(look, at, question, orders);
    case "ids":
      return at === undefined
        ? []
        : ids(look, ordered(look, at, question, orders).records.slice(question.from, question.to));
    case "place":
      return at === undefined
        ? null
        : place(look, at, question.record, ordered(look, at, question, orders).records);
    case "cell":
      return at === undefined ? [] : cellOfMany(look, at, question.records, question.cell);
    case "family":
      return at === undefined ? [] : family(look, at, question.records);
    case "record":
      return at === undefined ? null : record(look, at, question.record);
    case "annotations":
      return at === undefined ? [] : annotations(look, at, question.attachment);
    case "collections":
      return at === undefined ? [] : collections(look, at);
    case "tags":
      return at === undefined ? [] : tags(look, at, question.scope);
  }
}

export function answer<Q extends Question>(
  look: Look,
  question: Q,
  orders: Orders,
  around: Around,
): Answer<Q> {
  return answered(look, question, orders, around) as Answer<Q>;
}

export function concerns(question: Question, { changes, state }: Notice): boolean {
  switch (question.ask) {
    case "state":
    case "account":
    case "creation":
      return state;
    case "libraries":
      return state || [...changes.values()].includes("all");
    case "kept":
      return state || changes.size > 0;
    case "losses":
      return state || changes.has(question.library);
    default:
      return changes.has(question.library);
  }
}
