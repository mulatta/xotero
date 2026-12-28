import {
  fields,
  type Kind,
  type LibraryId,
  type RecordId,
  type StoredFile,
  type Timestamp,
  type UserId,
} from "../../api/generated.ts";
import { type Cell, cellsOf, type FieldCells } from "../cells.ts";
import type { Base, Seen } from "../command.ts";
import type { Look } from "../db.ts";
import { isHere } from "../file.ts";
import { bytes, type LocalRecord, uuid } from "../ids.ts";
import {
  type Id,
  ownAccount,
  type Query,
  type ShownCopy,
  shownCopy,
  whenLibraryChanges,
} from "../question.ts";
import { everyUpload } from "../upload.ts";

interface RecordQuestion {
  readonly ask: "record";
  readonly library: LibraryId;
  readonly record: RecordId;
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
  readonly cells: FieldCells<K>;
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

export function record(look: Look, at: ShownCopy, id: RecordId): RecordAnswer | null {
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
  const toHere = `link:${id}`;
  const linked = look
    .all<{ uid: Id; local: LocalRecord }>(
      `select r.uid, r.id as local from member m cross join record r on r.id = m.record
       where m.copy = ? and m.name = ?
       union
       select r.uid, r.id from edit d indexed by edit_state cross join record r on r.id = d.record
       where d.library = ? and d.state in ('aside', 'expired', 'refused') and d.cell = ?`,
      at.copy,
      toHere,
      at.library,
      toHere,
    )
    .map(
      ({ uid, local }) =>
        [uuid<RecordId>(uid), cellsOf(look, at, local).cell<boolean>(toHere)] as const,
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

export const query: Query<RecordQuestion, RecordAnswer | null> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? null : record(look, at, question.record);
  },
  concerns: whenLibraryChanges,
};
