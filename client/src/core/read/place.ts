import type { RecordId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { bytes, type LocalRecord } from "../ids.ts";
import { type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";
import { type Order, ordered } from "../scope.ts";

interface PlaceQuestion extends Order {
  readonly ask: "place";
  readonly record: RecordId;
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

export const query: Query<PlaceQuestion, number | null> = {
  answer: (look, question, orders) => {
    const at = shownCopy(look, question.library);
    return at === undefined
      ? null
      : place(look, at, question.record, ordered(look, at, question, orders).records);
  },
  concerns: whenLibraryChanges,
};
