import type { RecordId } from "../api/generated.ts";
import {
  extended,
  found,
  moved,
  nothing,
  only,
  type Row,
  type Selection,
  spanOf,
  stepOf,
  toggled,
} from "../ui/selection.ts";
import { deletionOf, keyOf, type Mark, purgeOf, type Removed } from "./marks.ts";

export type Part = "alive" | "deleted";

export interface Chosen {
  readonly part: Part;
  readonly selection: Selection;
  readonly anchor: RecordId | null;
}

export type Removal = "trash" | "restore" | "purge";

export interface Targets {
  readonly how: Removal;
  readonly drafts: readonly Removed[];
}

export interface Held {
  readonly isWide: boolean;
  readonly isAway: boolean;
}

type Listed = Pick<Mark, "record" | "isDeleted">;

export const none: Chosen = { part: "alive", selection: nothing, anchor: null };

export const partOf = ({ isDeleted }: Listed): Part => (isDeleted ? "deleted" : "alive");

export const rowsOf = (marks: readonly Listed[], part: Part): RecordId[] =>
  marks.flatMap((mark) => (partOf(mark) === part ? [mark.record] : []));

export const oneOf = (record: RecordId, marks: readonly Listed[]): Chosen => ({
  part: "alive",
  selection: only({ record, index: rowsOf(marks, "alive").indexOf(record) }),
  anchor: record,
});

const anchorOf = (anchor: RecordId | null, { records }: Selection, rows: readonly RecordId[]) =>
  anchor !== null && records.size > 0 && rows.includes(anchor) ? anchor : null;

const chosenOf = (
  part: Part,
  selection: Selection,
  anchor: RecordId | null,
  rows: readonly RecordId[],
): Chosen => ({ part, selection, anchor: anchorOf(anchor, selection, rows) });

export function aloneIn({ selection: { records } }: Chosen): RecordId | null {
  const [first = null] = records;
  return records.size === 1 ? first : null;
}

export function settledOf(chosen: Chosen, marks: readonly Listed[]): Chosen {
  const { part, selection } = chosen;
  const { active } = selection;
  if (active !== null && active.index < 0) {
    const mark = marks.find(({ record }) => record === active.record);
    return mark === undefined ? chosen : mark.isDeleted ? none : oneOf(mark.record, marks);
  }
  const rows = rowsOf(marks, part);
  const index = active === null ? -1 : rows.indexOf(active.record);
  const placed =
    active === null
      ? selection
      : index < 0
        ? { ...selection, active: null }
        : found(selection, { record: active.record, index });
  const records = rows.filter((record) => placed.records.has(record));
  const shown =
    records.length === placed.records.size ? placed : { ...placed, records: new Set(records) };
  const anchor = anchorOf(chosen.anchor, shown, rows);
  return shown === selection && anchor === chosen.anchor
    ? chosen
    : { part, selection: shown, anchor };
}

function reached({ part, selection, anchor }: Chosen, rows: readonly RecordId[], row: Row) {
  const start = anchor ?? selection.active?.record ?? rows[0] ?? row.record;
  const from = { ...selection, anchor: rows.indexOf(start) };
  return chosenOf(part, extended(from, row, rows.slice(...spanOf(from, row.index))), start, rows);
}

const startOf = (chosen: Chosen, of: Part): Chosen =>
  chosen.part !== of || (chosen.selection.active?.index ?? 0) < 0 ? { ...none, part: of } : chosen;

export function clicked(
  chosen: Chosen,
  marks: readonly Listed[],
  mark: Listed,
  { isWide, isAway }: Held,
): Chosen {
  const part = partOf(mark);
  const rows = rowsOf(marks, part);
  const from = startOf(chosen, part);
  const row = { record: mark.record, index: rows.indexOf(mark.record) };
  return isWide
    ? reached(from, rows, row)
    : chosenOf(part, isAway ? toggled(from.selection, row) : only(row), row.record, rows);
}

export function keyed(
  chosen: Chosen,
  marks: readonly Listed[],
  part: Part,
  key: string,
  { isWide, isAway }: Held,
  page: number,
): Chosen | null {
  const rows = rowsOf(marks, part);
  const from = startOf(chosen, part);
  const { selection, anchor } = from;
  const { active } = selection;
  if (key === "a" && isAway) {
    return chosenOf(part, { ...selection, records: new Set(rows) }, anchor, rows);
  }
  if (key === " ") {
    return (
      active &&
      chosenOf(part, isAway ? toggled(selection, active) : only(active), active.record, rows)
    );
  }
  const index = stepOf(key, active?.index ?? -1, rows.length, page);
  const record = index === null ? undefined : rows[index];
  if (index === null || record === undefined) {
    return null;
  }
  const row = { record, index };
  return isWide
    ? reached(from, rows, row)
    : isAway
      ? chosenOf(part, moved(selection, row), anchor, rows)
      : chosenOf(part, only(row), record, rows);
}

export const targetsOf = (
  how: Removal,
  { part, selection: { records } }: Chosen,
  marks: readonly Mark[],
  canChange: (mark: Mark) => boolean,
): Targets => ({
  how,
  drafts: marks.flatMap((mark) => {
    if (part !== (how === "trash" ? "alive" : "deleted") || !records.has(mark.record)) {
      return [];
    }
    const draft = how === "purge" ? purgeOf(mark) : deletionOf(mark, how === "trash");
    return draft !== null && canChange(mark) ? [draft] : [];
  }),
});

const saidOf = ({ how, drafts }: Targets) => [how, ...drafts.map(keyOf)].join("\n\n");

export const sameTargets = (one: Targets, other: Targets): boolean => saidOf(one) === saidOf(other);

export function afterRemoval(
  rows: readonly RecordId[],
  { part, selection: { active } }: Chosen,
  stays: (record: RecordId) => boolean,
): Chosen {
  const from = Math.max(0, active?.index ?? 0);
  const next = rows.slice(from).find(stays) ?? rows.slice(0, from).findLast(stays);
  return next === undefined
    ? { ...none, part }
    : {
        part,
        selection: only({ record: next, index: rows.filter(stays).indexOf(next) }),
        anchor: next,
      };
}
