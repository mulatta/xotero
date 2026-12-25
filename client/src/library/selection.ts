import type { RecordId } from "../api/generated.ts";

export interface Row {
  readonly record: RecordId;
  readonly index: number;
}

export interface Selection {
  readonly records: ReadonlySet<RecordId>;
  readonly active: Row | null;
  readonly anchor: number;
}

export const nothing: Selection = { records: new Set(), active: null, anchor: 0 };

export const only = (row: Row): Selection => ({
  records: new Set([row.record]),
  active: row,
  anchor: row.index,
});

export const moved = (selection: Selection, row: Row): Selection => ({ ...selection, active: row });

export function toggled({ records }: Selection, row: Row): Selection {
  const next = new Set(records);
  if (!next.delete(row.record)) {
    next.add(row.record);
  }
  return { records: next, active: row, anchor: row.index };
}

export const spanOf = (
  { anchor }: Selection,
  index: number,
): readonly [from: number, to: number] =>
  index < anchor ? [index, anchor + 1] : [anchor, index + 1];

export const extended = (
  { anchor }: Selection,
  row: Row,
  between: readonly RecordId[],
): Selection => ({ records: new Set(between), active: row, anchor });

export function found(selection: Selection, row: Row): Selection {
  const { active, records, anchor } = selection;
  const isOnly = records.size === 1 && records.has(row.record);
  return active?.record !== row.record || active.index === row.index
    ? selection
    : { records, active: row, anchor: isOnly ? row.index : anchor };
}

export function stepOf(key: string, index: number, total: number, page: number): number | null {
  const wanted: Record<string, number> = {
    ArrowUp: index - 1,
    ArrowDown: index + 1,
    PageUp: index - page,
    PageDown: index + page,
    Home: 0,
    End: total - 1,
  };
  const next = wanted[key];
  return next === undefined || total === 0 ? null : Math.min(total - 1, Math.max(0, next));
}
