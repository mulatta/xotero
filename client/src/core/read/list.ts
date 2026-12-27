import type { ItemType, Kind, RecordId, Timestamp } from "../../api/generated.ts";
import type { Settled } from "../db.ts";
import { uuid } from "../ids.ts";
import {
  type Id,
  type Orders,
  type Query,
  type ShownCopy,
  shownCopy,
  whenLibraryChanges,
} from "../question.ts";
import { ordered, type Part } from "../scope.ts";

export interface ListQuestion extends Part {
  readonly ask: "list";
}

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

interface ListAnswer {
  readonly total: number;
  readonly rows: readonly ItemRow[];
}

function list(look: Settled, at: ShownCopy, question: ListQuestion, orders: Orders): ListAnswer {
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

export const query: Query<ListQuestion, ListAnswer> = {
  answer: (look, question, orders) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? { total: 0, rows: [] } : list(look, at, question, orders);
  },
  concerns: whenLibraryChanges,
};
