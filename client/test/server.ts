import { sha256 } from "@noble/hashes/sha2.js";
import {
  type Calls,
  type ChangeNumber,
  type Command,
  type CommandId,
  type Decided,
  type Entry,
  type Epoch,
  type GroupId,
  type Kind,
  type LibraryId,
  type LibraryKind,
  limits,
  type Outcome,
  type Page,
  type Problem,
  type PurgeDigest,
  type RecordId,
  type Sha256,
  type SignedForm,
  type StoredFile,
  type Timestamp,
  type UploadId,
  type UserId,
} from "../src/api/generated.ts";
import { bytes, hex } from "../src/core/ids.ts";
import type { ReplyTo } from "../src/core/sync.ts";
import { known } from "./rows.ts";

export const alice = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
export const bob = "9c4e7a02-6d1b-4f58-a3e9-0b7d5c2f8e14" as UserId;

const team = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;
const nobody = "00000000-0000-4000-8000-000000000000" as UserId;

type Place = RecordId | LibraryId;
type Route =
  | "libraries"
  | "groups"
  | "commands"
  | "changes"
  | "noteText"
  | "askUpload"
  | "finishUpload"
  | "fileText"
  | "download";
type Answers = {
  [R in Route]: (account: UserId, request: Calls[R]["request"]) => ReplyTo<R>;
};

export interface Held {
  readonly kind: Kind | "library";
  readonly value: string;
  readonly version: CommandId;
  readonly number: ChangeNumber;
  readonly account: UserId;
  readonly time: number;
}

export interface Decision {
  readonly library: LibraryId;
  readonly epoch: Epoch;
  readonly account: UserId;
  readonly command: Command;
  readonly outcome: Outcome;
  readonly over: ReadonlyMap<string, Held>;
}

interface Remembered {
  readonly account: UserId;
  readonly print: string;
  readonly decided: number;
  readonly outcome: Outcome;
}

interface Library {
  readonly id: LibraryId;
  readonly kind: LibraryKind;
  readonly cells: Map<Place, Map<string, Held>>;
  readonly outcomes: Map<CommandId, Remembered>;
  head: number;
  time: number;
}

interface Uploading {
  readonly account: UserId;
  readonly library: LibraryId;
  readonly sha256: Sha256;
  readonly size: number;
  readonly finished: boolean;
  readonly until: number;
}

export interface ModelServer {
  readonly bucket: Map<Sha256, number>;
  readonly uploads: Map<UploadId, Uploading>;
  readonly texts: Map<RecordId, { readonly sha256: Sha256; readonly text: string }>;
  clock: number;
  pageEntries: number;
  build: number;
  readonly epoch: Epoch;
  readonly decisions: readonly Decision[];
  open(id: LibraryId, kind: LibraryKind): void;
  admit(library: LibraryId, account: UserId, write: boolean | null, files?: boolean): void;
  post(form: SignedForm, sha256: Sha256, size: number): 201 | 400 | 403;
  collect(): void;
  answer<R extends Route>(account: UserId, route: R, request: Calls[R]["request"]): ReplyTo<R>;
  library(id: LibraryId): Readonly<Library>;
  held(library: LibraryId, record: Place, cell: string): Held | undefined;
  save(): () => void;
}

const parents: Record<Kind, readonly Kind[]> = {
  item: [],
  note: ["item"],
  attachment: ["item", "note"],
  annotation: ["attachment"],
  collection: ["collection"],
};
const movesUnder: Record<Kind, readonly Kind[]> = { ...parents, attachment: ["item"] };

let made = 0;

export function idAt<Id extends CommandId | RecordId>(time: number, n = ++made): Id {
  const stamp = time.toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}` as Id;
}

function epochAt(n: number): Epoch {
  return `e0000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}` as Epoch;
}

const utf8 = (text: string) => new TextEncoder().encode(text);

type Sight = Iterable<readonly [name: string, version: CommandId]>;

export function digestOf(cells: Sight, below: Iterable<readonly [RecordId, Sight]> = []) {
  const hash = sha256.create();
  const feed = (of: Sight) => {
    const sorted = Array.from(of, ([name, version]) => ({ name: utf8(name), version }));
    sorted.sort((a, b) => (hex(a.name) < hex(b.name) ? -1 : 1));
    for (const { name, version } of sorted) {
      hash.update(name).update(Uint8Array.of(0)).update(bytes(version));
    }
  };
  feed(cells);
  for (const [record, of] of [...below].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(Uint8Array.of(0)).update(bytes(record));
    feed(of);
  }
  return hex(hash.digest()) as PurgeDigest;
}

interface Creation {
  readonly does: "create";
  readonly record: RecordId;
  readonly kind: Kind;
  readonly parent: RecordId | null | undefined;
  readonly values: object;
}
interface Setting {
  readonly does: "set";
  readonly record: Place;
  readonly kinds: readonly (Kind | "library")[];
  readonly cell: string;
  readonly value: unknown;
  readonly base: CommandId | null;
  readonly needs?: { readonly record: RecordId; readonly as: "parent" | Kind };
}
interface Purge {
  readonly does: "purge";
  readonly record: RecordId;
  readonly base: PurgeDigest;
}
interface Seat {
  readonly cell: string;
  readonly value: unknown;
  readonly base: CommandId | null;
}
interface Renaming {
  readonly does: "rename";
  readonly record: Place;
  readonly kinds: readonly (Kind | "library")[];
  readonly seats: readonly [Seat, Seat];
}
export type Work = Creation | Setting | Purge | Renaming;

export function workOf(command: Command, library: LibraryId): Work {
  const create = (
    kind: Kind,
    record: RecordId,
    given: { parent?: RecordId | null; values: object },
  ) => ({ does: "create", record, kind, parent: given.parent, values: given.values }) as const;
  const set = (
    kinds: Setting["kinds"],
    record: Place,
    cell: string,
    value: unknown,
    { base }: { base: CommandId | null },
    needs?: Setting["needs"],
  ): Setting => ({ does: "set", record, kinds, cell, value, base, ...(needs && { needs }) });
  switch (command.type) {
    case "item.create":
      return create("item", command.item, command);
    case "note.create":
      return create("note", command.note, command);
    case "attachment.create":
      return create("attachment", command.attachment, command);
    case "annotation.create":
      return create("annotation", command.annotation, command);
    case "collection.create":
      return create("collection", command.collection, command);
    case "item.set":
      return set(["item"], command.item, command.field, command.value, command);
    case "attachment.set":
      return set(["attachment"], command.attachment, command.field, command.value, command);
    case "annotation.set":
      return set(["annotation"], command.annotation, command.field, command.value, command);
    case "collection.set":
      return set(["collection"], command.collection, command.field, command.value, command);
    case "note.set_text":
      return set(["note"], command.note, "text", command.text, command);
    case "attachment.set_file": {
      const { content_type, filename, sha256, size } = command;
      const file = { content_type, filename, sha256, size };
      return set(["attachment"], command.attachment, "file", file, command);
    }
    case "item.tag":
      return set(["item"], command.item, `tag:${command.tag}`, command.present, command);
    case "item.collect": {
      const { item, collection, present } = command;
      const needs = { record: collection, as: "collection" } as const;
      const cell = `collection:${collection}`;
      return set(["item"], item, cell, present, command, present ? needs : undefined);
    }
    case "item.link": {
      const { item, other, present } = command;
      const [low, high] = item < other ? [item, other] : [other, item];
      const needs = { record: high, as: "item" } as const;
      return set(["item"], low, `link:${high}`, present, command, present ? needs : undefined);
    }
    case "record.trash": {
      const kinds = ["item", "note", "attachment", "annotation", "collection"] as const;
      return set(kinds, command.record, "trashed", command.trashed, command);
    }
    case "record.move": {
      const { record, parent } = command;
      const needs = parent === null ? undefined : ({ record: parent, as: "parent" } as const);
      return set(["note", "attachment", "collection"], record, "parent", parent, command, needs);
    }
    case "record.purge":
      return { does: "purge", record: command.record, base: command.base };
    case "tag.color":
      return set(["library"], library, `color:${command.tag}`, command.color, command);
    case "item.retag": {
      const { item, tag, to, base, to_base } = command;
      const seats = [
        { cell: `tag:${tag}`, value: false, base },
        { cell: `tag:${to}`, value: true, base: to_base },
      ] as const;
      return { does: "rename", record: item, kinds: ["item"], seats };
    }
    case "tag.recolor": {
      const { tag, to, color, base, to_base } = command;
      const seats = [
        { cell: `color:${tag}`, value: null, base },
        { cell: `color:${to}`, value: color, base: to_base },
      ] as const;
      return { does: "rename", record: library, kinds: ["library"], seats };
    }
  }
}

type Entering = readonly [record: RecordId, parent: RecordId];

function enters(work: Work): Entering[] {
  if (work.does === "create") {
    return work.parent ? [[work.record, work.parent]] : [];
  }
  return work.does === "set" && work.needs?.as === "parent"
    ? [[work.record as RecordId, work.needs.record]]
    : [];
}

export function namesOf(work: Work): RecordId[] {
  switch (work.does) {
    case "create":
      return work.parent ? [work.parent] : [];
    case "set":
      return work.needs ? [work.needs.record] : [];
    case "purge":
    case "rename":
      return [];
  }
}

const invalid = (rule: Extract<Decided, { rule: unknown }>["rule"]): Decided => ({
  result: "invalid",
  rule,
});
const BODY = 3_300_000;
const FORM = 300_000;
const WEEK = 7 * 86_400_000;
const rfc3339 = (time: number) => new Date(time).toISOString().replace(/\.?0*Z$/, "Z");
const refused = (status: number, problem: Problem | null = null) =>
  ({ kind: "refused", status, problem, retryAfter: null }) as const;

function printOf({ id: _, ...command }: Command): string {
  if (command.type === "record.purge") {
    return JSON.stringify(command);
  }
  return JSON.stringify({ ...command, base: null, ...("to_base" in command && { to_base: null }) });
}

export function modelServer(clock: number): ModelServer {
  const libraries = new Map<LibraryId, Library>();
  const members = new Map<LibraryId, Map<UserId, { write: boolean; files: boolean }>>();
  const decisions: Decision[] = [];
  const bucket = new Map<Sha256, number>();
  const writers = new Map<Sha256, UploadId>();
  const uploads = new Map<UploadId, Uploading>();
  const texts: ModelServer["texts"] = new Map();
  const missing = new Set<Held>();
  let epochs = 1;

  const filesOf = ({ cells }: Library) =>
    Array.from(cells, ([record, held]) => {
      const cell = held.get("file");
      return cell === undefined
        ? []
        : [{ record, cell, file: JSON.parse(cell.value) as StoredFile }];
    }).flat();
  const files = () => [...libraries.values()].flatMap(filesOf);
  const stored = (library: Library, sha256: Sha256) =>
    filesOf(library).find(({ cell, file }) => file.sha256 === sha256 && !missing.has(cell))?.file;

  const server: ModelServer = {
    bucket,
    uploads,
    texts,
    clock,
    pageEntries: limits.pageEntries,
    build: 1,
    get epoch() {
      return epochAt(epochs);
    },
    decisions,
    open: (id, kind) => {
      libraries.set(id, { id, kind, cells: new Map(), outcomes: new Map(), head: 0, time: 0 });
      members.set(id, new Map());
    },
    admit: (library, account, write, files = write === true) => {
      const listed = known(members.get(library));
      if (write === null) {
        listed.delete(account);
      } else {
        listed.set(account, { write, files: write && files });
      }
    },
    post: ({ fields }, sha256, size) => {
      const { key, length, until, upload } = fields;
      if (Number(until) < server.clock) {
        return 403;
      }
      if (key !== sha256 || Number(length) !== size) {
        return 400;
      }
      bucket.set(sha256, size);
      writers.set(sha256, upload as UploadId);
      return 201;
    },
    collect: () => {
      for (const [id, { until }] of uploads) {
        if (until < server.clock) {
          uploads.delete(id);
        }
      }
      const named = [...uploads.values(), ...files().map(({ file }) => file)];
      for (const sha256 of bucket.keys()) {
        if (!named.some((each) => each.sha256 === sha256)) {
          bucket.delete(sha256);
        }
      }
    },
    answer: (account, route, request) => answers[route](account, request),
    library: (id) => known(libraries.get(id)),
    held: (library, record, cell) => known(libraries.get(library)).cells.get(record)?.get(cell),
    save: () => {
      const saved = structuredClone(libraries);
      return () => {
        for (const [id, library] of structuredClone(saved)) {
          libraries.set(id, library);
        }
        uploads.clear();
        missing.clear();
        for (const { record, cell, file } of files()) {
          if (bucket.get(file.sha256) !== file.size) {
            missing.add(cell);
          }
          if (texts.get(record as RecordId)?.sha256 !== file.sha256) {
            texts.delete(record as RecordId);
          }
        }
        epochs += 1;
      };
    },
  };

  const timeOf = (library: Library) => Math.max(server.clock, library.time);
  const answered = <A>(answer: A, time: number) =>
    ({ kind: "answer", answer, date: new Date(time).toUTCString() }) as const;

  const lifeOf = (library: Library, record: Place): Kind | "absent" | "purged" => {
    const life = library.cells.get(record)?.get("purged");
    if (life === undefined || life.kind === "library") {
      return "absent";
    }
    return life.value === "true" ? "purged" : life.kind;
  };

  const parentOf = (held: ReadonlyMap<string, Held>): RecordId | null =>
    JSON.parse(held.get("parent")?.value ?? "null");

  const isOfNote = (library: Library, attachment: Place): boolean => {
    const parent = parentOf(library.cells.get(attachment) ?? new Map());
    return parent !== null && lifeOf(library, parent) === "note";
  };

  const familyOf = (
    library: Library,
    heads: readonly RecordId[],
    entering: readonly Entering[] = [],
  ): Set<RecordId> => {
    const stored = Array.from(library.cells, ([record, held]) => [record, parentOf(held)] as const);
    const below = Map.groupBy([...stored, ...entering], ([, parent]) => parent);
    const family = new Set(heads);
    for (const record of family) {
      for (const [child] of below.get(record) ?? []) {
        family.add(child as RecordId);
      }
    }
    return family;
  };

  const inside = (library: Library, at: RecordId | null, record: Place): boolean =>
    at !== null &&
    (at === record ||
      inside(library, JSON.parse(library.cells.get(at)?.get("parent")?.value ?? "null"), record));

  const put = (
    library: Library,
    by: { id: CommandId; account: UserId },
    record: Place,
    kind: Held["kind"],
    values: Record<string, unknown>,
    number = (library.head + 1) as ChangeNumber,
  ): Decided => {
    library.head = number;
    const cells = library.cells.get(record) ?? new Map<string, Held>();
    library.cells.set(record, cells);
    for (const [cell, value] of Object.entries(values)) {
      cells.set(cell, {
        kind,
        value: JSON.stringify(value),
        version: by.id,
        number,
        account: by.account,
        time: library.time,
      });
    }
    return { result: "applied", number, version: by.id };
  };

  const decide = (library: Library, account: UserId, id: CommandId, work: Work): Decided => {
    const by = { id, account };
    const right = members.get(library.id)?.get(account);
    if (!right?.write || (work.does === "set" && work.cell === "file" && !right.files)) {
      return { result: "denied" };
    }
    const life = lifeOf(library, work.record);
    if (work.does === "create") {
      if (life !== "absent") {
        return { result: life === "purged" ? "gone" : "conflict" };
      }
      const place = work.kind === "item" ? {} : { parent: work.parent };
      if (work.parent) {
        const above = lifeOf(library, work.parent);
        if (above === "absent" || above === "purged") {
          return { result: "gone" };
        }
        const isOfImage = above === "attachment" && isOfNote(library, work.parent);
        const isLink = above === "note" && "url" in work.values && work.values.url !== "";
        if (!parents[work.kind].includes(above) || isOfImage || isLink) {
          return invalid("parent");
        }
      }
      return put(library, by, work.record, work.kind, { purged: false, ...place, ...work.values });
    }
    if (work.does === "purge") {
      if (life === "absent" || life === "purged") {
        return { result: "gone" };
      }
      const cellsOf = (record: RecordId) => known(library.cells.get(record));
      const seen = (record: RecordId) =>
        Array.from(cellsOf(record), ([name, { version }]) => [name, version] as const);
      const [, ...below] = familyOf(library, [work.record]);
      const held = digestOf(
        seen(work.record),
        below.map((record) => [record, seen(record)]),
      );
      if (held !== work.base) {
        return { result: "conflict" };
      }
      const number = (library.head + 1) as ChangeNumber;
      for (const record of [work.record, ...below]) {
        const kind = known(cellsOf(record).get("purged")).kind;
        cellsOf(record).clear();
        texts.delete(record);
        put(library, by, record, kind, { purged: true }, number);
      }
      return { result: "applied", number, version: id };
    }
    const kind = work.kinds.includes("library") ? "library" : life;
    if (kind === "absent" || kind === "purged") {
      return { result: "gone" };
    }
    if (!work.kinds.includes(kind)) {
      return invalid("kind");
    }
    if (work.does === "rename") {
      const held = library.cells.get(work.record);
      const fits = ({ cell, value, base }: Seat) => {
        const now = held?.get(cell);
        return (now?.version ?? null) === base || now?.value === JSON.stringify(value);
      };
      if (!work.seats.every(fits)) {
        return { result: "conflict" };
      }
      const added = work.seats.filter(({ cell }) => !held?.has(cell)).length;
      const forTrash = held?.has("trashed") ? 0 : 1;
      if (
        kind !== "library" &&
        added > 0 &&
        (held?.size ?? 0) + added + forTrash > limits.purgedCells
      ) {
        return invalid("cells");
      }
      const values = Object.fromEntries(work.seats.map(({ cell, value }) => [cell, value]));
      return put(library, by, work.record, kind, values);
    }
    const cell = library.cells.get(work.record)?.get(work.cell);
    const moves = work.cell === "parent" && cell?.value !== JSON.stringify(work.value);
    if (kind === "attachment" && isOfNote(library, work.record)) {
      const isOtherFile =
        work.cell === "file" && !(work.value as StoredFile).content_type.startsWith("image/");
      if (moves || isOtherFile || (work.cell === "url" && work.value !== "")) {
        return invalid("parent");
      }
    }
    if (work.needs) {
      const { record, as } = work.needs;
      const other = lifeOf(library, record);
      if (other === "absent" || other === "purged") {
        return { result: "gone" };
      }
      const wanted = as === "parent" ? (moves ? movesUnder : parents)[kind as Kind] : [as];
      if (!wanted.includes(other)) {
        return invalid(as === "parent" ? "parent" : "kind");
      }
      if (as === "parent" && inside(library, record, work.record)) {
        return invalid("cycle");
      }
    }
    if ((cell?.version ?? null) !== work.base) {
      return cell?.value === JSON.stringify(work.value) && !missing.has(cell)
        ? { result: "applied", number: cell.number, version: cell.version }
        : { result: "conflict" };
    }
    const held = library.cells.get(work.record);
    const forTrash = work.cell !== "trashed" && !held?.has("trashed") ? 1 : 0;
    if (!cell && kind !== "library" && (held?.size ?? 0) + 1 + forTrash > limits.purgedCells) {
      return invalid("cells");
    }
    if (work.cell === "file") {
      const { sha256, size } = work.value as StoredFile;
      const ready = [...uploads].find(
        ([, up]) =>
          up.finished &&
          up.until > server.clock &&
          up.account === account &&
          up.library === library.id &&
          up.sha256 === sha256,
      );
      const file = stored(library, sha256) ?? ready?.[1];
      if (file === undefined) {
        return { result: "file_missing" };
      }
      if (file.size !== size) {
        return invalid("value");
      }
      if (stored(library, sha256) === undefined && ready !== undefined) {
        uploads.delete(ready[0]);
      }
      const before = cell && (JSON.parse(cell.value) as StoredFile);
      if (before?.sha256 !== sha256) {
        texts.delete(work.record as RecordId);
      }
    }
    return put(library, by, work.record, kind, { [work.cell]: work.value });
  };

  const decideAll = (library: Library, account: UserId, commands: readonly Command[]) => {
    const now = timeOf(library);
    library.time = now;
    const early = new Set<CommandId>();
    const unborn = new Set<Place>();
    const touched = new Set<Place>();
    const entering: Entering[] = [];
    const leans = (work: Work) =>
      work.does === "purge"
        ? touched.size > 0 &&
          [...familyOf(library, [work.record], entering)].some((record) => touched.has(record))
        : namesOf(work).some((name) => unborn.has(name)) ||
          (work.does === "set" &&
            (unborn.has(work.record) || (work.base !== null && early.has(work.base)))) ||
          (work.does === "rename" &&
            (unborn.has(work.record) ||
              work.seats.some(({ base }) => base !== null && early.has(base))));
    return commands.map((command): Outcome => {
      const { id } = command;
      const print = printOf(command);
      const before = library.outcomes.get(id);
      if (before !== undefined && before.decided + limits.keptMillis > now) {
        const same = before.account === account && before.print === print;
        return same ? before.outcome : { id, ...invalid("reused") };
      }
      if (id[14] !== "7") {
        return { id, ...invalid("id") };
      }
      const time = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
      const work = workOf(command, library.id);
      if (time > now + limits.aheadMillis || leans(work)) {
        early.add(id);
        entering.push(...enters(work));
        if (work.does === "create") {
          unborn.add(work.record);
        }
        const reached = work.does === "purge" ? familyOf(library, [work.record]) : [work.record];
        for (const record of reached) {
          touched.add(record);
        }
        return { id, result: "early" };
      }
      if (time + limits.validMillis <= now) {
        return { id, result: "expired" };
      }
      const over = new Map(library.cells.get(work.record));
      const isOneCell = work.does === "rename" && work.seats[0].cell === work.seats[1].cell;
      const outcome = {
        id,
        ...(isOneCell ? invalid("field") : decide(library, account, id, work)),
      };
      library.outcomes.set(id, { account, print, decided: now, outcome });
      decisions.push({
        library: library.id,
        epoch: server.epoch,
        account,
        command,
        outcome,
        over,
      });
      return outcome;
    });
  };

  const pageOf = (library: Library, after: number): Page => {
    const cells = [...library.cells]
      .flatMap(([record, held]) => Array.from(held, ([name, cell]) => ({ record, name, cell })))
      .filter(({ cell }) => cell.number > after);
    const numbers = Map.groupBy(cells, ({ cell }) => cell.number);
    const changes: Entry[] = [];
    let size = 0;
    let through = library.head as ChangeNumber;
    for (const number of [...numbers.keys()].sort((a, b) => a - b)) {
      const records = Map.groupBy(known(numbers.get(number)), ({ record }) => record);
      const entries = [...records.keys()].sort().map((record) => {
        const written = known(records.get(record));
        const { cell } = known(written[0]);
        const large = written.filter(
          ({ name, cell: { kind, value } }) =>
            kind === "note" &&
            name === "text" &&
            utf8(JSON.parse(value)).length > limits.largeTextBytes,
        );
        const small = written.filter((one) => !large.includes(one));
        return {
          number,
          command: cell.version,
          record,
          kind: cell.kind,
          account: cell.account,
          ...(written.some(({ name }) => name === "purged") && {
            time: rfc3339(cell.time),
          }),
          cells: Object.fromEntries(
            small.map(({ name, cell: { value } }) => [name, JSON.parse(value)]),
          ),
          ...(large.length > 0 && { large: large.map(({ name }) => name) }),
        } as Entry;
      });
      size += entries.reduce((sum, entry) => sum + utf8(JSON.stringify(entry)).length, 0);
      const isOver =
        changes.length + entries.length > server.pageEntries || size > limits.pageBytes;
      if (changes.length > 0 && isOver) {
        through = known(changes.at(-1)).number;
        break;
      }
      changes.push(...entries);
    }
    return {
      epoch: server.epoch,
      after: after as ChangeNumber,
      through,
      head: library.head as ChangeNumber,
      changes,
    };
  };

  const reached = (account: UserId, id: LibraryId) =>
    members.get(id)?.has(account) ? libraries.get(id) : undefined;
  const mayUpload = (account: UserId, id: LibraryId) =>
    members.get(id)?.get(account)?.files === true;
  const changed = refused(409, { code: "epoch_changed" });

  const answers: Answers = {
    groups: (account) =>
      answered(
        [...libraries.values()]
          .filter(({ id, kind }) => kind === "group" && members.get(id)?.has(account))
          .map(({ id }) => ({
            groupID: team,
            libraryID: id,
            ownerUserID: nobody,
            version: 1,
            name: "A group",
            description: "",
            url: "",
            libraryEditing: "members" as const,
            fileEditing: "members" as const,
          })),
        server.clock,
      ),
    libraries: (account) =>
      answered(
        {
          build: String(server.build),
          epoch: server.epoch,
          account,
          libraries: [...libraries.values()].flatMap(({ id, kind, head }) => {
            const right = members.get(id)?.get(account);
            return right === undefined
              ? []
              : [
                  {
                    id,
                    kind,
                    group: kind === "group" ? team : null,
                    role: kind === "group" ? "member" : "owner",
                    head: head as ChangeNumber,
                    write: right.write,
                    files: true,
                    write_files: right.files,
                  },
                ];
          }),
        },
        server.clock,
      ),
    commands: (account, { params, body }) => {
      const library = reached(account, params.library);
      if (library === undefined) {
        return refused(404);
      }
      const names = body.commands.flatMap((command): unknown[] =>
        "values" in command
          ? [command, ...Object.values(command.values).flat()]
          : "to_base" in command
            ? [command, command]
            : [command],
      );
      if (
        body.commands.length > limits.commands ||
        names.length > limits.namesAndCells ||
        utf8(JSON.stringify(body)).length > 16_777_216
      ) {
        return refused(413);
      }
      if (body.epoch !== server.epoch) {
        return changed;
      }
      const works = body.commands.map((command) => workOf(command, library.id));
      const heads = works.flatMap((work) => (work.does === "purge" ? [work.record] : []));
      const read = heads.length === 0 ? [] : [...familyOf(library, heads, works.flatMap(enters))];
      const cells = read.reduce((sum, record) => sum + (library.cells.get(record)?.size ?? 0), 0);
      if (Math.max(read.length, cells) > limits.purgedCells) {
        return refused(413);
      }
      const outcomes = decideAll(library, account, body.commands);
      return answered({ epoch: server.epoch, outcomes }, library.time);
    },
    changes: (account, { params, query }) => {
      const library = reached(account, params.library);
      if (library === undefined) {
        return refused(404);
      }
      return query.epoch === server.epoch
        ? answered(pageOf(library, query.after), timeOf(library))
        : changed;
    },
    noteText: (account, { params }) => {
      const library = reached(account, params.library);
      const text = library?.cells.get(params.note)?.get("text");
      if (library === undefined || text?.kind !== "note") {
        return refused(404);
      }
      const { version, number, value } = text;
      return answered(
        { epoch: server.epoch, version, number, text: JSON.parse(value) },
        timeOf(library),
      );
    },
    askUpload: (account, { params, body }) => {
      const library = reached(account, params.library);
      if (library === undefined) {
        return refused(404);
      }
      if (!mayUpload(account, params.library)) {
        return refused(403, { code: "denied" });
      }
      const { sha256, size } = body;
      if (stored(library, sha256) !== undefined) {
        return answered({ present: true }, server.clock);
      }
      const id = `f0000000-0000-4000-8000-${(++made).toString(16).padStart(12, "0")}` as UploadId;
      const until = server.clock + FORM;
      uploads.set(id, {
        ...{ account, library: params.library, sha256, size },
        finished: false,
        until: until + BODY,
      });
      const fields = { key: sha256, length: String(size), until: String(until), upload: id };
      const form = { url: "https://bucket.example/files", fields };
      return answered({ upload: id, form, expires: rfc3339(until) as Timestamp }, server.clock);
    },
    finishUpload: (account, { params }) => {
      if (reached(account, params.library) === undefined) {
        return refused(404);
      }
      if (!mayUpload(account, params.library)) {
        return refused(403, { code: "denied" });
      }
      const up = uploads.get(params.upload);
      if (up?.account !== account || up.library !== params.library || up.until <= server.clock) {
        return refused(404);
      }
      const wrote = bucket.get(up.sha256) === up.size && writers.get(up.sha256) === params.upload;
      if (!up.finished && !wrote) {
        return refused(409, { code: "not_uploaded" });
      }
      const until = up.finished ? up.until : server.clock + WEEK;
      uploads.set(params.upload, { ...up, finished: true, until });
      return answered({ finished: true, expires: rfc3339(until) as Timestamp }, server.clock);
    },
    fileText: (account, { params, query, body }) => {
      const library = reached(account, params.library);
      const cell = library?.cells.get(params.attachment)?.get("file");
      if (library !== undefined && !mayUpload(account, params.library)) {
        return refused(403, { code: "denied" });
      }
      if (cell === undefined) {
        return refused(404);
      }
      if ((JSON.parse(cell.value) as StoredFile).sha256 !== query.sha256) {
        return refused(409, { code: "file_changed" });
      }
      texts.set(params.attachment, { sha256: query.sha256, text: body });
      return answered(null, server.clock);
    },
    download: (account, { params }) => {
      const library = reached(account, params.library);
      const cell = library?.cells.get(params.attachment)?.get("file");
      if (cell === undefined) {
        return refused(404);
      }
      if (missing.has(cell)) {
        return refused(404, { code: "file_missing" });
      }
      const { sha256 } = JSON.parse(cell.value) as StoredFile;
      const expires = rfc3339(server.clock + FORM) as Timestamp;
      return answered({ url: `https://bucket.example/files/${sha256}`, expires }, server.clock);
    },
  };
  return server;
}
