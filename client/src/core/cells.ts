import type { CommandId, Fields, Kind } from "../api/generated.ts";
import type { Base, Seen } from "./command.ts";
import type { Look } from "./db.ts";
import { type EpochRank, type LocalRecord, uuid } from "./ids.ts";
import { continued } from "./log.ts";
import type { Id, ShownCopy } from "./question.ts";
import { type CellRow, shown, type WriteRow } from "./view.ts";

export type Cell<V> =
  | {
      readonly text: "here";
      readonly value: V | null;
      readonly base: Base;
      readonly from: "server" | "own";
      readonly kept: readonly CommandId[];
    }
  | { readonly text: "on its way" };

export type FieldCells<K extends Kind> = { readonly [F in keyof Fields[K]]: Cell<Fields[K][F]> };

interface CellsOf {
  readonly names: readonly string[];
  readonly seen: Seen;
  cell<V>(name: string): Cell<V>;
}

export type RawCell = Omit<CellRow, "version"> & { readonly version: Id };
export interface RawWrite {
  readonly id: Id;
  readonly cell: string;
  readonly state: string;
  readonly version: Id | null;
  readonly continued: number;
}

export const writeColumns = `w.edit, d.id, w.cell, w.value, d.state, d.epoch as rank, d.number, d.version,
  ${continued} as continued`;

export function cellsFrom(
  rank: EpochRank,
  raw: readonly RawCell[],
  own: readonly RawWrite[],
): CellsOf {
  const cells = raw.map((row): CellRow => ({ ...row, version: uuid(row.version) }));
  const writes = own.map((row) => ({
    ...row,
    id: uuid<CommandId>(row.id),
    version: row.version && uuid<CommandId>(row.version),
  }));
  const covers = ({ state }: { state: string }) => state === "waiting" || state === "applied";
  const known = shown(cells, writes.filter(covers) as unknown as WriteRow[], rank);
  const kept = writes.filter((row) => !covers(row));
  return {
    names: [...new Set([...known.keys(), ...kept.map((row) => row.cell)])],
    seen: [...known].map(([name, { version }]) => [name, version] as const) as unknown as Seen,
    cell: <V>(name: string): Cell<V> => {
      const { value, version, from } = known.get(name) ?? {
        value: "null",
        version: null,
        from: "server",
      };
      if (value === null) {
        return { text: "on its way" };
      }
      return {
        text: "here",
        value: JSON.parse(value),
        base: { version } as Base,
        from,
        kept: kept.filter((row) => row.cell === name && !row.continued).map((row) => row.id),
      };
    },
  };
}

export function cellsOf(
  look: Look,
  at: ShownCopy,
  record: LocalRecord,
  isWaitingShown = true,
): CellsOf {
  const left = isWaitingShown
    ? "('replaced', 'dismissed')"
    : "('replaced', 'dismissed', 'waiting')";
  return cellsFrom(
    at.rank,
    look.all<RawCell>(
      "select name, value, version, number from cell where copy = ? and record = ?",
      at.copy,
      record,
    ),
    look.all<RawWrite>(
      `select ${writeColumns} from write w cross join edit d on d.seq = w.edit
       where w.record = ? and d.state not in ${left} order by w.edit`,
      record,
    ),
  );
}

export const isTag = (name: string) => `${name} >= 'tag:' and ${name} < 'tag;'`;
const isMember = (name: string) =>
  `(${isTag(name)} or ${name} >= 'collection:' and ${name} < 'collection;')`;

export function membersOf(
  look: Look,
  at: ShownCopy,
  records: readonly LocalRecord[],
  named = isMember,
) {
  const chosen = JSON.stringify(records);
  const cells = Map.groupBy(
    look.all<RawCell & { record: LocalRecord }>(
      `select c.record, c.name, c.value, c.version, c.number from json_each(?) i
         cross join cell c on c.copy = ? and c.record = i.value and ${named("c.name")}`,
      chosen,
      at.copy,
    ),
    ({ record }) => record,
  );
  const writes = Map.groupBy(
    look.all<RawWrite & { record: LocalRecord }>(
      `select w.record, ${writeColumns} from json_each(?) i
         cross join write w on w.record = i.value and ${named("w.cell")}
         cross join edit d on d.seq = w.edit
       where d.state in ('waiting', 'applied') order by w.edit`,
      chosen,
    ),
    ({ record }) => record,
  );
  return (local: LocalRecord) => {
    const { seen, cell } = cellsFrom(at.rank, cells.get(local) ?? [], writes.get(local) ?? []);
    const held = seen.filter(([name]) => {
      const shown = cell<boolean>(name);
      return shown.text === "here" && shown.value === true;
    });
    return {
      members: new Map(seen.map(([name, version]) => [name, { version } as Base])),
      held: new Set(held.map(([name]) => name)),
    };
  };
}
