import type { LibraryId, RecordId } from "../../api/generated.ts";
import { imagesIn } from "../../note/tree.ts";
import type { Cell } from "../cells.ts";
import type { Look } from "../db.ts";
import { uuid } from "../ids.ts";
import { type Id, type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";
import { everyUpload, keptUpload } from "../upload.ts";
import { lives, type RecordLife } from "./life.ts";
import { type RecordAnswer, record } from "./record.ts";

interface BranchesQuestion {
  readonly ask: "branches";
  readonly library: LibraryId;
  readonly records: readonly RecordId[];
}

export interface Branch {
  readonly source: RecordAnswer;
  readonly below: readonly Branch[];
}

export interface Picked extends Branch {
  readonly aboveInTrash: boolean;
}

export interface Branches {
  readonly picked: readonly Picked[];
  readonly pictures: ReadonlyMap<RecordId, RecordAnswer | RecordLife>;
  readonly stopped: ReadonlySet<RecordId>;
}

const held = <V>(cell: Cell<V>): V | null => (cell.text === "here" ? cell.value : null);

function branches(look: Look, at: ShownCopy, records: readonly RecordId[]): Branches {
  const branchOf = (source: RecordAnswer): Branch => ({
    source,
    below: source.children.flatMap(({ record: child, trashed }) => {
      const lower = trashed ? null : record(look, at, child);
      return lower === null ? [] : [branchOf(lower)];
    }),
  });
  const picked = records.flatMap((id): Picked[] => {
    const source = record(look, at, id);
    if (source === null) {
      return [];
    }
    const parent = held(source.parent);
    const above = parent === null ? null : record(look, at, parent);
    return [{ ...branchOf(source), aboveInTrash: above !== null && held(above.trashed) === true }];
  });
  const every = (branch: Branch): Branch[] => [branch, ...branch.below.flatMap(every)];
  const named = new Set(
    picked
      .flatMap(every)
      .flatMap(({ source }) =>
        source.kind === "note"
          ? ([...imagesIn(String(held(source.cells.text) ?? ""))] as RecordId[])
          : [],
      ),
  );
  const pictures = new Map(
    [...named].map(
      (image) =>
        [image, record(look, at, image) ?? lives(look, at, [image])[0] ?? "absent"] as const,
    ),
  );
  const stopped = look.all<{ uid: Id }>(
    `select distinct r.uid from ${everyUpload} cross join record r on r.id = u.attachment
     where u.library = ? and u.state <> 'over' and ${keptUpload}`,
    at.library,
  );
  return {
    picked,
    pictures,
    stopped: new Set(stopped.map(({ uid }) => uuid<RecordId>(uid))),
  };
}

export const query: Query<BranchesQuestion, Branches | "part"> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    if (at === undefined) {
      return { picked: [], pictures: new Map(), stopped: new Set() };
    }
    const isCut = look.one("select 1 from copy where id = ? and cut = 1", at.copy) !== undefined;
    return isCut ? "part" : branches(look, at, question.records);
  },
  concerns: whenLibraryChanges,
};
