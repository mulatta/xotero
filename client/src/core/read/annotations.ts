import { fields, type LibraryId, type RecordId, type UserId } from "../../api/generated.ts";
import {
  type Cell,
  cellsFrom,
  type FieldCells,
  type RawCell,
  type RawWrite,
  writeColumns,
} from "../cells.ts";
import type { Seen } from "../command.ts";
import type { Look } from "../db.ts";
import { bytes, type LocalRecord, uuid } from "../ids.ts";
import {
  type Id,
  ownAccount,
  type Query,
  type ShownCopy,
  shownCopy,
  whenLibraryChanges,
} from "../question.ts";

interface AnnotationsQuestion {
  readonly ask: "annotations";
  readonly library: LibraryId;
  readonly attachment: RecordId;
}

export interface AnnotationRow {
  readonly record: RecordId;
  readonly cells: FieldCells<"annotation">;
  readonly trashed: Cell<boolean>;
  readonly seen: Seen;
  readonly by: UserId | null;
  readonly mine: boolean;
  readonly waiting: boolean;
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

export const query: Query<AnnotationsQuestion, readonly AnnotationRow[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? [] : annotations(look, at, question.attachment);
  },
  concerns: whenLibraryChanges,
};
