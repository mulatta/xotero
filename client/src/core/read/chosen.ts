import type { Kind, RecordId } from "../../api/generated.ts";
import { membersOf } from "../cells.ts";
import type { Base } from "../command.ts";
import { type LocalRecord, uuid } from "../ids.ts";
import { type Id, type Query, shownCopy, whenLibraryChanges } from "../question.ts";
import { type Order, ordered } from "../scope.ts";

interface ChosenQuestion extends Order {
  readonly ask: "chosen";
  readonly records: readonly RecordId[];
}

export interface Chosen {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly isListed: boolean;
  readonly members: ReadonlyMap<string, Base>;
  readonly held: ReadonlySet<string>;
}

export const query: Query<ChosenQuestion, readonly Chosen[]> = {
  answer: (look, question, orders) => {
    const at = shownCopy(look, question.library);
    if (at === undefined) {
      return [];
    }
    const rows = look.all<{ uid: Id; local: LocalRecord; kind: Kind }>(
      `select r.uid, r.id as local, e.kind from json_each(?) n
         cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
         cross join entry e on e.copy = ? and e.record = r.id order by n.key`,
      JSON.stringify(question.records),
      at.library,
      at.copy,
    );
    const listed = new Set(
      rows.length === 0 ? [] : ordered(look, at, question, orders, true).records,
    );
    const of = membersOf(
      look,
      at,
      rows.map(({ local }) => local),
    );
    return rows.map(({ uid, local, kind }) => ({
      record: uuid<RecordId>(uid),
      kind,
      isListed: listed.has(local),
      ...of(local),
    }));
  },
  concerns: whenLibraryChanges,
};
