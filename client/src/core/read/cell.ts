import type { Kind, LibraryId, RecordId } from "../../api/generated.ts";
import { type Cell, cellsOf } from "../cells.ts";
import type { CellName } from "../command.ts";
import type { Look } from "../db.ts";
import { type LocalRecord, uuid } from "../ids.ts";
import { type Id, type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";

interface CellQuestion {
  readonly ask: "cell";
  readonly library: LibraryId;
  readonly records: readonly RecordId[];
  readonly cell: CellName;
}

export interface CellOfRecord {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly cell: Cell<unknown>;
}

function cellOfMany(
  look: Look,
  at: ShownCopy,
  records: readonly RecordId[],
  name: CellName,
): CellOfRecord[] {
  return look
    .all<{ uid: Id; local: LocalRecord; kind: Kind }>(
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

export const query: Query<CellQuestion, readonly CellOfRecord[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? [] : cellOfMany(look, at, question.records, question.cell);
  },
  concerns: whenLibraryChanges,
};
