import type { Brand } from "../api/brand.ts";
import type {
  Cells,
  Command,
  CommandId,
  Commands,
  CommandType,
  Kind,
  LibraryId,
  PurgeDigest,
  RecordId,
  Rule,
} from "../api/generated.ts";
import { later } from "./later.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

export type Many<T> = [T, ...T[]];

export type CellName = { [K in keyof Cells]: Extract<keyof Cells[K], string> }[keyof Cells];

export type Base = Brand<{ readonly version: CommandId | null }, "Base">;

export type Seen = Brand<readonly (readonly [cell: string, version: CommandId])[], "Seen">;

type Purge = Extract<Command, { type: "record.purge" }>;
type Leave<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type OnBase<T> = T extends { base: CommandId | null }
  ? Omit<T, "id" | "base"> & { readonly base: Base }
  : Leave<T, "id">;

export type Draft =
  | OnBase<Exclude<Command, Purge>>
  | { readonly type: "record.purge"; readonly record: RecordId; readonly seen: Seen };

export type Drafted = Draft & { readonly id: CommandId };

export interface Write {
  readonly record: RecordId | LibraryId;
  readonly cell: CellName;
  readonly value: Json;
}

type Whole = Extract<CommandType, `${string}.create`> | "record.purge";

export interface CommandRule<T extends CommandType> {
  readonly record: (command: Commands[T], library: LibraryId) => RecordId | LibraryId;
  readonly kind: Kind | "library" | null;
  readonly cell: T extends Whole ? null : (command: Commands[T]) => CellName;
  readonly writes: (command: Commands[T], library: LibraryId) => Many<Write>;
  readonly names: (command: Commands[T]) => readonly RecordId[];
}

export type CommandRules = { readonly [T in CommandType]: CommandRule<T> };

export const commandOf: (drafted: Drafted) => Command = later("command.commandOf");

export const cellOf: (command: Command) => CellName | null = later("command.cellOf");

export const writesOf: (command: Command, library: LibraryId) => Many<Write> =
  later("command.writesOf");

export const namesOf: (command: Command) => readonly RecordId[] = later("command.namesOf");

export const broken: (draft: Draft) => Rule | null = later("command.broken");

export const digest: (seen: Seen) => PurgeDigest = later("command.digest");
