import type { RecordId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { type Query, shownCopy, whenLibraryChanges } from "../question.ts";
import { ordered, type Part } from "../scope.ts";

interface IdsQuestion extends Part {
  readonly ask: "ids";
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

export const query: Query<IdsQuestion, readonly RecordId[]> = {
  answer: (look, question, orders) => {
    const at = shownCopy(look, question.library);
    return at === undefined
      ? []
      : ids(look, ordered(look, at, question, orders).records.slice(question.from, question.to));
  },
  concerns: whenLibraryChanges,
};
