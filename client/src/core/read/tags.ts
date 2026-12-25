import type { LibraryId } from "../../api/generated.ts";
import { type Cell, cellsOf } from "../cells.ts";
import type { Look } from "../db.ts";
import type { LocalRecord } from "../ids.ts";
import { type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";
import { all, bound, filters, type Scope } from "../scope.ts";

interface TagsQuestion {
  readonly ask: "tags";
  readonly library: LibraryId;
  readonly scope: Scope;
}

export interface TagRow {
  readonly tag: string;
  readonly items: number;
  readonly color: Cell<string>;
}

function tags(look: Look, at: ShownCopy, scope: Scope): TagRow[] {
  const isAll = scope === "all";
  const among = isAll || scope === "trash" ? "trash" : "items";
  const found = filters(look, at, among, { scope, tags: [], match: "" });
  const rows = look.all<{ tag: string; items: number }>(
    `select substr(m.name, 5) as tag, count(*) as items from member m
     where m.copy = ? and m.name >= 'tag:' and m.name < 'tag;'
       and m.record ${isAll ? "not" : ""} in (
         select e.record from entry e indexed by entry_title where ${all(found)})
     group by m.name`,
    at.copy,
    ...bound(found),
  );
  const colours = look.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    at.library,
    at.uid,
  )?.id;
  const { cell } = cellsOf(look, at, colours ?? (0 as LocalRecord));
  return rows.map((row) => ({ ...row, color: cell(`color:${row.tag}`) }));
}

export const query: Query<TagsQuestion, readonly TagRow[]> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? [] : tags(look, at, question.scope);
  },
  concerns: whenLibraryChanges,
};
