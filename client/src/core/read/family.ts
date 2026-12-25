import type { Kind, LibraryId, RecordId } from "../../api/generated.ts";
import { cellsOf } from "../cells.ts";
import type { Seen } from "../command.ts";
import type { Look } from "../db.ts";
import { type LocalRecord, uuid } from "../ids.ts";
import { type Id, type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";

interface FamilyQuestion {
  readonly ask: "family";
  readonly library: LibraryId;
  readonly records: readonly RecordId[];
}

export interface FamilyRow {
  readonly record: RecordId;
  readonly above: RecordId | null;
  readonly kind: Kind;
  readonly title: string;
  readonly seen: Seen;
}

function family(look: Look, at: ShownCopy, records: readonly RecordId[]): FamilyRow[] {
  const rows = look.all<{
    uid: Id;
    local: LocalRecord;
    parent: LocalRecord | null;
    kind: Kind;
    title: string;
  }>(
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

export const query: Query<FamilyQuestion, readonly FamilyRow[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? [] : family(look, at, question.records);
  },
  concerns: whenLibraryChanges,
};
