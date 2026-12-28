import type { LibraryId, RecordId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";

interface LifeQuestion {
  readonly ask: "life";
  readonly library: LibraryId;
  readonly records: readonly RecordId[];
}

export type RecordLife = "absent" | "live" | "undecided" | "trashed" | "purging" | "purged";

export function lives(look: Look, at: ShownCopy, records: readonly RecordId[]): RecordLife[] {
  const rows = look.all<{
    at: number;
    trashed: number | null;
    purged: number;
    purging: number;
    undecided: number;
  }>(
    `select n.key as at,
       (select e.trashed from entry e where e.copy = ?1 and e.record = r.id) as trashed,
       exists(select 1 from cell c where c.copy = ?1 and c.record = r.id
           and c.name = 'purged' and c.value = 'true')
         or exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'true'
             and d.state = 'applied') as purged,
       exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'true'
             and d.state = 'waiting') as purging,
       exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'false'
             and d.state in ('waiting', 'aside', 'expired', 'refused'))
         or exists(select 1 from upload u where u.attachment = r.id
           and u.state not in ('over', 'text')) as undecided
     from json_each(?3) n
       cross join record r on r.library = ?2 and r.uid = unhex(n.value, '-')`,
    at.copy,
    at.library,
    JSON.stringify(records),
  );
  const found = new Map(rows.map((row) => [row.at, row]));
  return records.map((_, index): RecordLife => {
    const row = found.get(index);
    return row === undefined ||
      (row.purged === 0 && row.purging === 0 && row.trashed === null && row.undecided === 0)
      ? "absent"
      : row.purged === 1
        ? "purged"
        : row.purging === 1
          ? "purging"
          : row.trashed === null
            ? "undecided"
            : row.trashed === 1
              ? "trashed"
              : "live";
  });
}

export const query: Query<LifeQuestion, readonly RecordLife[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined
      ? question.records.map(() => "absent")
      : lives(look, at, question.records);
  },
  concerns: whenLibraryChanges,
};
