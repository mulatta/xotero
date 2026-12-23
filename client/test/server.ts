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
  type UserId,
} from "../src/api/generated.ts";
import { bytes, hex } from "../src/core/ids.ts";
import type { ReplyTo } from "../src/core/sync.ts";
import { known } from "./rows.ts";

export const alice = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
export const bob = "9c4e7a02-6d1b-4f58-a3e9-0b7d5c2f8e14" as UserId;

const team = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;

type Place = RecordId | LibraryId;
type Route = "libraries" | "commands" | "changes" | "noteText";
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

export interface ModelServer {
  clock: number;
  pageEntries: number;
  readonly epoch: Epoch;
  readonly decisions: readonly Decision[];
  open(id: LibraryId, kind: LibraryKind): void;
  admit(library: LibraryId, account: UserId, write: boolean | null): void;
  answer<R extends Route>(account: UserId, route: R, request: Calls[R]["request"]): ReplyTo<R>;
  library(id: LibraryId): Readonly<Library>;
  held(library: LibraryId, record: Place, cell: string): Held | undefined;
  save(): () => void;
}

const parents: Partial<Record<Kind, Kind>> = {
  note: "item",
  attachment: "item",
  annotation: "attachment",
  collection: "collection",
};

let made = 0;

export function idAt<Id extends CommandId | RecordId>(time: number, n = ++made): Id {
  const stamp = time.toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}` as Id;
}

function epochAt(n: number): Epoch {
  return `e0000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}` as Epoch;
}

const utf8 = (text: string) => new TextEncoder().encode(text);

export function digestOf(cells: Iterable<readonly [name: string, version: CommandId]>) {
  const hash = sha256.create();
  const sorted = Array.from(cells, ([name, version]) => ({ name: utf8(name), version }));
  sorted.sort((a, b) => (hex(a.name) < hex(b.name) ? -1 : 1));
  for (const { name, version } of sorted) {
    hash.update(name).update(Uint8Array.of(0)).update(bytes(version));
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
export type Work = Creation | Setting | Purge;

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
  }
}

export function namesOf(work: Work): RecordId[] {
  switch (work.does) {
    case "create":
      return work.parent ? [work.parent] : [];
    case "set":
      return work.needs ? [work.needs.record] : [];
    case "purge":
      return [];
  }
}

const invalid = (rule: Extract<Decided, { rule: unknown }>["rule"]): Decided => ({
  result: "invalid",
  rule,
});
const rfc3339 = (time: number) => new Date(time).toISOString().replace(/\.?0*Z$/, "Z");
const refused = (status: number, problem: Problem | null = null) =>
  ({ kind: "refused", status, problem, retryAfter: null }) as const;

function printOf({ id: _, ...command }: Command): string {
  return JSON.stringify(command.type === "record.purge" ? command : { ...command, base: null });
}

export function modelServer(clock: number): ModelServer {
  const libraries = new Map<LibraryId, Library>();
  const members = new Map<LibraryId, Map<UserId, boolean>>();
  const decisions: Decision[] = [];
  let epochs = 1;

  const server: ModelServer = {
    clock,
    pageEntries: limits.pageEntries,
    get epoch() {
      return epochAt(epochs);
    },
    decisions,
    open: (id, kind) => {
      libraries.set(id, { id, kind, cells: new Map(), outcomes: new Map(), head: 0, time: 0 });
      members.set(id, new Map());
    },
    admit: (library, account, write) => {
      const listed = known(members.get(library));
      if (write === null) {
        listed.delete(account);
      } else {
        listed.set(account, write);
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
  ): Decided => {
    library.head += 1;
    const number = library.head as ChangeNumber;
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
    if (!known(members.get(library.id)).get(account)) {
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
        if (above !== parents[work.kind]) {
          return invalid("parent");
        }
      }
      return put(library, by, work.record, work.kind, { purged: false, ...place, ...work.values });
    }
    if (work.does === "purge") {
      if (life === "absent" || life === "purged") {
        return { result: "gone" };
      }
      const cells = known(library.cells.get(work.record));
      const seen = Array.from(cells, ([name, { version }]) => [name, version] as const);
      const inner = JSON.stringify(work.record);
      const child = [...library.cells.values()].some((of) => of.get("parent")?.value === inner);
      if (child || digestOf(seen) !== work.base) {
        return { result: "conflict" };
      }
      cells.clear();
      return put(library, by, work.record, life, { purged: true });
    }
    const kind = work.record === library.id ? "library" : life;
    if (kind === "absent" || kind === "purged") {
      return { result: "gone" };
    }
    if (!work.kinds.includes(kind)) {
      return invalid("kind");
    }
    if (work.needs) {
      const { record, as } = work.needs;
      const other = lifeOf(library, record);
      if (other === "absent" || other === "purged") {
        return { result: "gone" };
      }
      if (other !== (as === "parent" ? parents[kind as Kind] : as)) {
        return invalid(as === "parent" ? "parent" : "kind");
      }
      if (as === "parent" && inside(library, record, work.record)) {
        return invalid("cycle");
      }
    }
    const cell = library.cells.get(work.record)?.get(work.cell);
    if ((cell?.version ?? null) !== work.base) {
      return cell?.value === JSON.stringify(work.value)
        ? { result: "applied", number: cell.number, version: cell.version }
        : { result: "conflict" };
    }
    if (work.cell === "file") {
      return { result: "file_missing" };
    }
    return put(library, by, work.record, kind, { [work.cell]: work.value });
  };

  const decideAll = (library: Library, account: UserId, commands: readonly Command[]) => {
    const now = timeOf(library);
    library.time = now;
    const early = new Set<CommandId>();
    const unborn = new Set<Place>();
    const touched = new Set<Place>();
    const leans = (work: Work) =>
      work.does === "purge"
        ? touched.has(work.record)
        : namesOf(work).some((name) => unborn.has(name)) ||
          (work.does === "set" &&
            (unborn.has(work.record) || (work.base !== null && early.has(work.base))));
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
        touched.add(work.record);
        if (work.does === "create") {
          unborn.add(work.record);
        }
        return { id, result: "early" };
      }
      if (time + limits.validMillis <= now) {
        return { id, result: "expired" };
      }
      const over = new Map(library.cells.get(work.record));
      const outcome = { id, ...decide(library, account, id, work) };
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
    const entries = Map.groupBy(cells, ({ cell }) => cell.number);
    const changes: Entry[] = [];
    let size = 0;
    for (const number of [...entries.keys()].sort((a, b) => a - b)) {
      const written = known(entries.get(number));
      const { record, cell } = known(written[0]);
      const large = written.filter(
        ({ name, cell: { kind, value } }) =>
          kind === "note" &&
          name === "text" &&
          utf8(JSON.parse(value)).length > limits.largeTextBytes,
      );
      const small = written.filter((one) => !large.includes(one));
      const entry = {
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
      size += utf8(JSON.stringify(entry)).length;
      if (
        changes.length === server.pageEntries ||
        (changes.length > 0 && size > limits.pageBytes)
      ) {
        break;
      }
      changes.push(entry);
    }
    const head = library.head as ChangeNumber;
    return {
      epoch: server.epoch,
      after: after as ChangeNumber,
      through: changes.length < entries.size ? known(changes.at(-1)).number : head,
      head,
      changes,
    };
  };

  const reached = (account: UserId, id: LibraryId) =>
    members.get(id)?.has(account) ? libraries.get(id) : undefined;
  const changed = refused(409, { code: "epoch_changed" });

  const answers: Answers = {
    libraries: (account) =>
      answered(
        {
          epoch: server.epoch,
          libraries: [...libraries.values()].flatMap(({ id, kind, head }) => {
            const write = members.get(id)?.get(account);
            return write === undefined
              ? []
              : [
                  {
                    id,
                    kind,
                    group: kind === "group" ? team : null,
                    head: head as ChangeNumber,
                    write,
                    files: true,
                    write_files: write,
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
        "values" in command ? [command, ...Object.values(command.values).flat()] : [command],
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
  };
  return server;
}
