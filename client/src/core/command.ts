import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import type { Brand } from "../api/brand.ts";
import {
  type Cells,
  type Command,
  type CommandId,
  type Commands,
  type CommandType,
  type Creator,
  creatorRoles,
  type Forms,
  fields,
  itemTypes,
  type Kind,
  type LibraryId,
  limits,
  type PurgeDigest,
  type RecordId,
  type Rule,
  type StoredFile,
} from "../api/generated.ts";
import { bytes, hex } from "./ids.ts";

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

export type Below = readonly (readonly [record: RecordId, seen: Seen])[];

type Purge = Extract<Command, { type: "record.purge" }>;
type Leave<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type OnBase<T> = T extends { to_base: CommandId | null }
  ? Omit<T, "id" | "base" | "to_base"> & { readonly base: Base; readonly to_base: Base }
  : T extends { base: CommandId | null }
    ? Omit<T, "id" | "base"> & { readonly base: Base }
    : Leave<T, "id">;

export type Draft =
  | OnBase<Exclude<Command, Purge>>
  | {
      readonly type: "record.purge";
      readonly record: RecordId;
      readonly seen: Seen;
      readonly below?: Below;
    };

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

type Creation = Extract<CommandType, `${string}.create`>;

function creation<T extends Creation>(
  kind: Kind,
  record: (command: Commands[T]) => RecordId,
): CommandRule<T> {
  const parent = (command: Commands[T]) => ("parent" in command ? [command.parent] : []);
  return {
    record,
    kind,
    cell: null as CommandRule<T>["cell"],
    writes: (command) => {
      const at = record(command);
      return [
        { record: at, cell: "purged", value: false },
        ...parent(command).map((value) => ({ record: at, cell: "parent" as const, value })),
        ...Object.entries(command.values).map(([name, value]) => ({
          record: at,
          cell: name as CellName,
          value: value as Json,
        })),
      ];
    },
    names: (command) => parent(command).filter((named) => named !== null),
  };
}

function change<T extends Exclude<CommandType, Whole>>(rule: {
  readonly record: CommandRule<T>["record"];
  readonly kind: CommandRule<T>["kind"];
  readonly cell: (command: Commands[T]) => CellName;
  readonly value: (command: Commands[T]) => Json;
  readonly names?: CommandRule<T>["names"];
}): CommandRule<T> {
  const { record, kind, cell, value, names = () => [] } = rule;
  return {
    record,
    kind,
    cell: cell as CommandRule<T>["cell"],
    writes: (command, library) => [
      { record: record(command, library), cell: cell(command), value: value(command) },
    ],
    names,
  };
}

const lower = ({ item, other }: Commands["item.link"]) => (item < other ? item : other);
const higher = ({ item, other }: Commands["item.link"]) => (item < other ? other : item);

const rules: CommandRules = {
  "item.create": creation("item", ({ item }) => item),
  "item.set": change({
    record: ({ item }) => item,
    kind: "item",
    cell: ({ field }) => field,
    value: ({ value }) => value,
  }),
  "item.tag": change({
    record: ({ item }) => item,
    kind: "item",
    cell: ({ tag }) => `tag:${tag}`,
    value: ({ present }) => present,
  }),
  "item.retag": {
    record: ({ item }) => item,
    kind: "item",
    cell: ({ tag }) => `tag:${tag}`,
    writes: ({ item, tag, to }) => [
      { record: item, cell: `tag:${tag}`, value: false },
      { record: item, cell: `tag:${to}`, value: true },
    ],
    names: () => [],
  },
  "item.collect": change({
    record: ({ item }) => item,
    kind: "item",
    cell: ({ collection }) => `collection:${collection}`,
    value: ({ present }) => present,
    names: ({ collection, present }) => (present ? [collection] : []),
  }),
  "item.link": change({
    record: lower,
    kind: "item",
    cell: (command) => `link:${higher(command)}`,
    value: ({ present }) => present,
    names: (command) => (command.present ? [higher(command)] : []),
  }),
  "note.create": creation("note", ({ note }) => note),
  "note.set_text": change({
    record: ({ note }) => note,
    kind: "note",
    cell: () => "text",
    value: ({ text }) => text,
  }),
  "attachment.create": creation("attachment", ({ attachment }) => attachment),
  "attachment.set": change({
    record: ({ attachment }) => attachment,
    kind: "attachment",
    cell: ({ field }) => field,
    value: ({ value }) => value,
  }),
  "attachment.set_file": change({
    record: ({ attachment }) => attachment,
    kind: "attachment",
    cell: () => "file",
    value: ({ content_type, filename, sha256, size }) => ({ content_type, filename, sha256, size }),
  }),
  "annotation.create": creation("annotation", ({ annotation }) => annotation),
  "annotation.set": change({
    record: ({ annotation }) => annotation,
    kind: "annotation",
    cell: ({ field }) => field,
    value: ({ value }) => value,
  }),
  "collection.create": creation("collection", ({ collection }) => collection),
  "collection.set": change({
    record: ({ collection }) => collection,
    kind: "collection",
    cell: ({ field }) => field,
    value: ({ value }) => value,
  }),
  "record.trash": change({
    record: ({ record }) => record,
    kind: null,
    cell: () => "trashed",
    value: ({ trashed }) => trashed,
  }),
  "record.move": change({
    record: ({ record }) => record,
    kind: null,
    cell: () => "parent",
    value: ({ parent }) => parent,
    names: ({ parent }) => (parent === null ? [] : [parent]),
  }),
  "record.purge": {
    record: ({ record }) => record,
    kind: null,
    cell: null,
    writes: ({ record }) => [{ record, cell: "purged", value: true }],
    names: () => [],
  },
  "tag.color": change({
    record: (_, library) => library,
    kind: "library",
    cell: ({ tag }) => `color:${tag}`,
    value: ({ color }) => color,
  }),
  "tag.recolor": {
    record: (_, library) => library,
    kind: "library",
    cell: ({ tag }) => `color:${tag}`,
    writes: ({ tag, to, color }, library) => [
      { record: library, cell: `color:${tag}`, value: null },
      { record: library, cell: `color:${to}`, value: color },
    ],
    names: () => [],
  },
};

function ruleOf(command: Command): CommandRule<CommandType> {
  return rules[command.type] as CommandRule<CommandType>;
}

export function commandOf(drafted: Drafted): Command {
  if ("seen" in drafted) {
    const { id, type, record, seen, below } = drafted;
    return { id, type, record, base: digest(seen, below) };
  }
  if ("to_base" in drafted) {
    return { ...drafted, base: drafted.base.version, to_base: drafted.to_base.version };
  }
  return ("base" in drafted ? { ...drafted, base: drafted.base.version } : drafted) as Command;
}

export function recordOf(command: Command, library: LibraryId) {
  const { record, kind } = ruleOf(command);
  return { record: record(command, library), kind };
}

export function cellOf(command: Command): CellName | null {
  const cell = ruleOf(command).cell as ((command: Command) => CellName) | null;
  return cell && cell(command);
}

export function writesOf(command: Command, library: LibraryId): Many<Write> {
  return ruleOf(command).writes(command, library);
}

export function namesOf(command: Command): readonly RecordId[] {
  return ruleOf(command).names(command);
}

export function namesAndCells(command: Command): number {
  const values: unknown[] = "values" in command ? Object.values(command.values) : [];
  const creators = "value" in command ? [command.value] : values;
  const second = Number("to_base" in command);
  return (
    1 +
    second +
    values.length +
    creators.flatMap((value) => (Array.isArray(value) ? value : [])).length
  );
}

type Size = number | Rule;

function sizeOf(text: string, limit: number): Size {
  if (!text.isWellFormed()) {
    return "value";
  }
  const used = utf8ToBytes(text).length;
  return used > limit ? "limit" : used;
}

function sum(sizes: readonly Size[], limit: number): Size {
  let used = 0;
  for (const size of sizes) {
    if (typeof size === "string") {
      return size;
    }
    used += size;
  }
  return used > limit ? "limit" : used;
}

function sizeOfCreator({ role, name, family, given }: Creator): Size {
  const whole = family === undefined ? name && given === undefined : family && name === undefined;
  if (!whole || !creatorRoles.includes(role)) {
    return "value";
  }
  const parts = [role, name ?? "", family ?? "", given ?? ""];
  return sum(
    parts.map((part) => sizeOf(part, limits.creatorsBytes)),
    limits.creatorsBytes,
  );
}

const sizes: { readonly [F in keyof Forms]: (value: Forms[F]) => Size } = {
  text: (text) => sizeOf(text, limits.textBytes),
  noteText: (text) => sizeOf(text, limits.noteTextBytes),
  itemType: (type) => (itemTypes.includes(type) ? type.length : "value"),
  creators: (creators) =>
    creators.length > limits.creators
      ? "limit"
      : sum(creators.map(sizeOfCreator), limits.creatorsBytes),
};

function sizeOfValue({ type }: Draft, field: string, value: unknown): Size {
  const kind = rules[type].kind as Kind;
  const form = (fields[kind] as Record<string, keyof Forms>)[field];
  return form === undefined ? "field" : (sizes[form] as (value: unknown) => Size)(value);
}

function sizeOfName(name: string): Size {
  return name === "" || /\p{Cc}/u.test(name) ? "field" : sizeOf(name, limits.nameBytes);
}

function sizeOfFile({ filename, content_type, size }: Omit<StoredFile, "sha256">): Size {
  if (sizeOfName(filename) === "field" || !/^[!-~]+$/.test(content_type)) {
    return "value";
  }
  return size < 1 || size > limits.fileBytes || content_type.length > limits.contentTypeBytes
    ? "limit"
    : sizeOfName(filename);
}

function size(draft: Draft): Size {
  switch (draft.type) {
    case "item.create":
    case "note.create":
    case "attachment.create":
    case "annotation.create":
    case "collection.create":
      return sum(
        Object.entries(draft.values).map(([field, value]) => sizeOfValue(draft, field, value)),
        limits.valuesBytes,
      );
    case "item.set":
    case "attachment.set":
    case "annotation.set":
    case "collection.set":
      return sizeOfValue(draft, draft.field, draft.value);
    case "note.set_text":
      return sizeOfValue(draft, "text", draft.text);
    case "attachment.set_file":
      return sizeOfFile(draft);
    case "item.link":
      return draft.item === draft.other ? "record" : 0;
    case "item.tag":
      return sizeOfName(draft.tag);
    case "tag.color":
      return draft.color === null || /^#[0-9a-f]{6}$/.test(draft.color)
        ? sizeOfName(draft.tag)
        : "value";
    case "item.retag":
    case "tag.recolor": {
      const names = [sizeOfName(draft.tag), sizeOfName(draft.to)];
      const rule = names.find((size) => typeof size === "string") ?? null;
      if (rule !== null || draft.tag === draft.to) {
        return rule ?? "field";
      }
      return draft.type === "tag.recolor" && !/^#[0-9a-f]{6}$/.test(draft.color) ? "value" : 0;
    }
    default:
      return 0;
  }
}

export function broken(draft: Draft): Rule | null {
  const found = size(draft);
  return typeof found === "string" ? found : null;
}

export function digest(seen: Seen, below: Below = []): PurgeDigest {
  const hash = sha256.create();
  const feed = (of: Seen) => {
    const cells = of.map(([name, version]) => [hex(utf8ToBytes(name)), version] as const);
    for (const [name, version] of cells.sort(([a], [b]) => (a < b ? -1 : 1))) {
      hash.update(bytes(name)).update(new Uint8Array(1)).update(bytes(version));
    }
  };
  feed(seen);
  for (const [record, of] of below.toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(new Uint8Array(1)).update(bytes(record));
    feed(of);
  }
  return hex(hash.digest()) as PurgeDigest;
}
