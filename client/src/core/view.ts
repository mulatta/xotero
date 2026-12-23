import type { ChangeNumber, CommandId } from "../api/generated.ts";
import type { Json } from "./command.ts";
import type { Copy } from "./copy.ts";
import type { Project, Tx } from "./db.ts";
import type { CopyId, EpochRank, LocalRecord, Seq } from "./ids.ts";
import { later } from "./later.ts";

export interface CellRow {
  readonly name: string;
  readonly value: string | null;
  readonly version: CommandId;
  readonly number: ChangeNumber;
}

export type WriteRow = {
  readonly edit: Seq;
  readonly id: CommandId;
  readonly cell: string;
  readonly value: string;
} & (
  | { readonly state: "waiting" }
  | {
      readonly state: "applied";
      readonly rank: EpochRank;
      readonly number: ChangeNumber | null;
      readonly version: CommandId;
    }
);

export interface ShownCell {
  readonly value: string | null;
  readonly version: CommandId;
  readonly from: "server" | "own";
}

export interface Created {
  readonly record: LocalRecord;
  readonly kind: string;
  readonly cells: { readonly [name: string]: Json };
  readonly added: string | null;
  readonly account: number;
}

export const shown: (
  cells: readonly CellRow[],
  writes: readonly WriteRow[],
  rank: EpochRank,
) => ReadonlyMap<string, ShownCell> = later("view.shown");

export const project: Project = later("view.project");

export const projectNew: (tx: Tx, copy: Copy, created: readonly Created[]) => void =
  later("view.projectNew");

export const finish: (tx: Tx, copy: CopyId) => void = later("view.finish");
