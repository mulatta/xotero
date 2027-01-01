import type { LibraryId, RecordId } from "../../api/generated.ts";
import type { Look } from "../db.ts";
import { type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";
import { everyUpload, keptUpload } from "../upload.ts";

interface LifeQuestion {
  readonly ask: "life";
  readonly library: LibraryId;
  readonly records: readonly RecordId[];
}

export type RecordLife =
  | "absent"
  | "live"
  | "undecided"
  | "uploading"
  | "trashed"
  | "purging"
  | "purged";

const waits = "(d.state = 'waiting' or (d.state = 'aside' and d.again = 1))";

export function lives(look: Look, at: ShownCopy, records: readonly RecordId[]): RecordLife[] {
  const rows = look.all<{
    at: number;
    trashed: number | null;
    purged: number;
    purging: number;
    undecided: number;
    uploading: number;
  }>(
    `select n.key as at,
       (select e.trashed from entry e where e.copy = ?1 and e.record = r.id) as trashed,
       exists(select 1 from cell c left join edit d on d.id = c.version and ${waits}
           where c.copy = ?1 and c.record = r.id and c.name = 'purged' and c.value = 'true'
             and d.id is null)
         or exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'true'
             and d.state = 'applied' and d.seq > ?4) as purged,
       exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'true'
             and ${waits}) as purging,
       exists(select 1 from write w cross join edit d on d.seq = w.edit
           where w.record = r.id and w.cell = 'purged' and w.value = 'false'
             and d.state in ('waiting', 'aside', 'expired', 'refused'))
         or exists(select 1 from ${everyUpload} where u.attachment = r.id
           and u.state not in ('over', 'text') and ${keptUpload}) as undecided,
       exists(select 1 from upload u where u.attachment = r.id
           and u.state not in ('over', 'text')) as uploading
     from json_each(?3) n
       cross join record r on r.library = ?2 and r.uid = unhex(n.value, '-')`,
    at.copy,
    at.library,
    JSON.stringify(records),
    at.taken,
  );
  const found = new Map(rows.map((row) => [row.at, row]));
  return records.map((_, index): RecordLife => {
    const row = found.get(index);
    return row === undefined ||
      (row.purged === 0 &&
        row.purging === 0 &&
        row.trashed === null &&
        row.undecided === 0 &&
        row.uploading === 0)
      ? "absent"
      : row.purged === 1
        ? "purged"
        : row.purging === 1
          ? "purging"
          : row.trashed === null
            ? row.undecided === 1
              ? "undecided"
              : "uploading"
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
