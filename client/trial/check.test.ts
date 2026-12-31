import { describe, expect, test } from "vitest";
import type {
  ChangeNumber,
  Command,
  CommandId,
  Epoch,
  LibraryId,
  Outcome,
  RecordId,
  Sha256,
} from "../src/api/generated.ts";
import type { Base, Draft, Seen } from "../src/core/command.ts";
import { openDb } from "../src/core/db.ts";
import { bytes } from "../src/core/ids.ts";
import { testDriver } from "../test/driver.ts";
import { copy, edit, epochs, homeId, library, record, recordId, send, step } from "../test/rows.ts";
import {
  across,
  check,
  type Dump,
  dumpOf,
  type EditRow,
  type End,
  isExpected,
  type Logged,
} from "./check.ts";

const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as Epoch;
const item = "01a28dbe-7900-7c1a-9e44-000000000001" as RecordId;
const note = "01a28dbe-7900-7c1a-9e44-000000000002" as RecordId;
const other = "01a28dbe-7900-7c1a-9e44-000000000003" as RecordId;
const paper = "01a28dbe-7900-7c1a-9e44-000000000004" as RecordId;
const scan = "01a28dbe-7900-7c1a-9e44-000000000005" as RecordId;
const sha = "a1".repeat(32) as Sha256;
const kept = "b2".repeat(32) as Sha256;
const gone = "d4".repeat(32) as Sha256;
const file = { content_type: "application/pdf", filename: "a.pdf", sha256: sha, size: 3 };
const ann = "account of ann";
const bob = "account of bob";
const id = (name: string) => name as CommandId;
const on = (name: string | null) => ({ version: name }) as Base;

const drafts: Record<string, Draft> = {
  second: { type: "item.set", item, field: "title", value: "Second", base: on("seed") },
  third: { type: "item.set", item, field: "title", value: "Third", base: on("second") },
  fourth: { type: "item.set", item, field: "title", value: "Fourth", base: on("third") },
  stale: { type: "item.set", item, field: "title", value: "Stale", base: on("seed") },
  late: { type: "item.set", item, field: "title", value: "Late", base: on("seed") },
  equal: { type: "item.set", item, field: "title", value: "Fourth", base: on("seed") },
  write: { type: "note.create", note, parent: item, values: { text: "A text" } },
  purge: {
    type: "record.purge",
    record: note,
    seen: ["parent", "purged", "text"].map((cell) => [cell, id("write")]) as unknown as Seen,
  },
  tag: { type: "item.tag", item, tag: "red", present: true, base: on(null) },
  date: { type: "item.set", item, field: "date", value: "2020", base: on(null) },
  given: { type: "item.set", item, field: "title", value: "Given up", base: on("seed") },
  lost: { type: "item.set", item, field: "place", value: "Lost", base: on(null) },
  back: { type: "item.set", item, field: "pages", value: "12", base: on(null) },
  file: { type: "attachment.set_file", attachment: paper, ...file, base: on(null) } as Draft,
  attach: {
    type: "attachment.set_file",
    attachment: scan,
    ...{ ...file, sha256: gone },
    base: on(null),
  } as Draft,
};

function row(name: string, state: string, more: Partial<EditRow> = {}): EditRow {
  const { type } = drafts[name] ?? {};
  const kept = state !== "replaced" && state !== "dismissed";
  return {
    id: id(name),
    library: home,
    record: type === "note.create" || type === "record.purge" ? note : item,
    cell: { write: null, purge: null, tag: "tag:red", date: "date" }[name] ?? null,
    base: null,
    state,
    cause: null,
    successor: null,
    epoch: state === "applied" ? epoch : null,
    number: null,
    version: state === "applied" ? id(name) : null,
    command: kept ? JSON.stringify({ id: name, ...drafts[name] }) : null,
    again: 0,
    ...more,
  };
}

const title = { cell: "title" };

function write(
  command: string,
  number: number,
  at: RecordId,
  field: string,
  value: unknown,
  before: string | null = null,
): Logged {
  return {
    what: "write",
    library: home,
    record: at,
    field,
    value: JSON.stringify(value),
    command: id(command),
    number,
    before: before as CommandId | null,
    version: null,
    result: null,
  };
}

function erase(version: string, field: string): Logged {
  return { ...write(version, 4, note, field, null, version), what: "erase", value: null };
}

function outcome(command: string, result: string, number?: number, version = command): Logged {
  return {
    what: "outcome",
    library: home,
    record: null,
    field: null,
    value: null,
    command: id(command),
    number: number ?? null,
    before: null,
    version: number === undefined ? null : id(version),
    result,
  };
}

const text = (command: string, at: RecordId, sha256: Sha256): Logged => ({
  ...write(command, 0, at, "file", { sha256 }),
  what: "text",
  number: null,
});

const command = (name: string) => ({ ...drafts[name], id: name }) as Command;

function answered(device: string, ...outcomes: Logged[]) {
  return {
    device,
    epoch,
    commands: outcomes.map((row) => command(row.command)),
    outcomes: outcomes.map(
      ({ command, result, number, version }) =>
        ({
          id: command,
          result,
          ...(number === null ? {} : { number: number as ChangeNumber, version }),
        }) as Outcome,
    ),
  };
}

const cells: [RecordId, string, unknown, string, number, string][] = [
  [item, "purged", false, "seed", 1, ann],
  [item, "type", "book", "seed", 1, ann],
  [item, "title", "Fourth", "fourth", 3, ann],
  [item, "tag:red", true, "tag", 6, bob],
  [note, "purged", true, "purge", 5, ann],
  [paper, "purged", false, "seed", 1, ann],
  [paper, "parent", item, "seed", 1, ann],
  [paper, "file", file, "file", 7, ann],
];

function dump(edits: EditRow[]): Dump {
  return {
    uploads: [],
    files: [],
    bytes: [],
    integrity: "ok",
    term: 1,
    copies: [{ library: home, epoch, cursor: 7, skew: 0 }],
    edits,
    cells: cells.map(([record, name, value, version, number, account]) => ({
      library: home,
      record,
      name,
      value: JSON.stringify(value),
      version: id(version),
      number,
      account,
    })),
    entries: [
      {
        library: home,
        record: item,
        kind: "item",
        parent: null,
        trashed: 0,
        type: "book",
        title: "Fourth",
        listed: 1,
      },
      {
        library: home,
        record: paper,
        kind: "attachment",
        parent: item,
        trashed: 0,
        type: null,
        title: null,
        listed: 1,
      },
    ],
    members: [{ library: home, name: "tag:red", record: item }],
  };
}

function sound(): End {
  const decided = {
    second: outcome("second", "applied", 2),
    fourth: outcome("fourth", "applied", 3),
    write: outcome("write", "applied", 4),
    purge: outcome("purge", "applied", 5),
    tag: outcome("tag", "applied", 6),
    late: outcome("late", "conflict"),
    equal: outcome("equal", "applied", 3, "fourth"),
    given: outcome("given", "conflict"),
    date: outcome("date", "gone"),
    file: outcome("file", "applied", 7),
  };
  const of: Record<string, string[]> = {
    ann: ["second", "third", "fourth", "stale", "write", "purge"],
    bob: ["late", "equal", "tag", "date", "given"],
  };
  return {
    epoch,
    heads: [{ library: home, head: 7 }],
    kinds: [
      { record: item, kind: "item" },
      { record: note, kind: "note" },
      { record: paper, kind: "attachment" },
    ],
    cells: cells.map(([record, field, value, command, number, account]) => ({
      library: home,
      record,
      field,
      value: JSON.stringify(value),
      command: id(command),
      number,
      account,
    })),
    log: [
      write("seed", 1, item, "purged", false),
      write("seed", 1, item, "type", "book"),
      write("seed", 1, item, "title", "First"),
      write("seed", 1, paper, "purged", false),
      write("seed", 1, paper, "parent", item),
      outcome("seed", "applied", 1),
      write("second", 2, item, "title", "Second", "seed"),
      decided.second,
      write("fourth", 3, item, "title", "Fourth", "second"),
      decided.fourth,
      write("write", 4, note, "purged", false),
      write("write", 4, note, "parent", item),
      write("write", 4, note, "text", "A text"),
      decided.write,
      erase("write", "parent"),
      erase("write", "text"),
      write("purge", 5, note, "purged", true, "write"),
      decided.purge,
      write("tag", 6, item, "tag:red", true),
      decided.tag,
      decided.late,
      decided.equal,
      decided.given,
      decided.date,
      write("file", 7, paper, "file", file),
      decided.file,
    ],
    seeded: [id("seed")],
    wire: [
      answered("ann", decided.second),
      answered("ann", decided.second, decided.fourth, decided.write, decided.purge),
      answered("ann", decided.file),
      answered("bob", decided.tag, decided.late, decided.equal, decided.given),
      { ...answered("bob"), commands: [command("date")], outcomes: null },
    ],
    told: Object.entries(of).flatMap(([device, names]) =>
      names.map((name) => ({
        device,
        library: home,
        id: id(name),
        fate: name === "stale" ? ("refused" as const) : ("saved" as const),
        draft: drafts[name] as Draft,
      })),
    ),
    chosen: [
      { device: "ann", attachment: paper, sha256: sha, word: "heron" },
      { device: "bob", attachment: paper, sha256: "c3".repeat(32) as Sha256, word: "egret" },
      { device: "bob", attachment: paper, sha256: kept, word: "stork" },
    ],
    held: [{ attachment: paper, sha256: sha, words: "heron" }],
    settled: [id("given")],
    devices: [
      {
        device: "ann",
        libraries: [home],
        dump: dump([
          row("second", "applied", { ...title, base: id("seed"), number: 2 }),
          row("third", "replaced", { ...title, base: id("second"), successor: id("fourth") }),
          row("fourth", "applied", { ...title, base: id("second"), number: 3 }),
          row("stale", "refused", { ...title, base: id("seed"), cause: "device" }),
          row("write", "applied"),
          row("purge", "applied", { number: 5 }),
          row("file", "applied", { record: paper, cell: "file", number: 7 }),
        ]),
      },
      {
        device: "bob",
        libraries: [home],
        dump: {
          ...dump([
            row("late", "refused", { ...title, base: id("seed"), cause: "conflict" }),
            row("equal", "applied", {
              ...title,
              base: id("seed"),
              number: 3,
              version: id("fourth"),
            }),
            row("tag", "applied", { number: 6 }),
            row("date", "refused", { cause: "gone" }),
            row("given", "dismissed", { ...title, base: id("seed"), cause: "conflict" }),
          ]),
          uploads: [
            {
              library: home,
              attachment: paper,
              sha256: kept,
              state: "stopped",
              cause: "conflict",
              tries: 0,
              became: null,
            },
          ],
          files: [kept],
          bytes: [kept],
        },
      },
    ],
  };
}

function found<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("the end state lacks a row");
  }
  return value;
}

const editOf = (end: End, name: string) =>
  found(end.devices.flatMap(({ dump }) => dump?.edits ?? []).find((edit) => edit.id === name));
const annOf = (end: End) => found(end.devices[0]?.dump);
const bobOf = (end: End) => found(end.devices[1]?.dump);
const writeOf = (end: End, name: string) =>
  found(end.log.find(({ what, command }) => what === "write" && command === name));
const lostWriteOf = (end: End, name: string) =>
  found(end.past?.lost.find(({ what, command }) => what === "write" && command === name));
const drop = <T>(rows: T[], gone: (row: T) => boolean) => {
  rows.splice(rows.findIndex(gone), 1);
};

test("a sound end has no fault", () => {
  expect(check(sound())).toEqual([]);
});

const broken: [string, string, (end: End) => void][] = [
  [
    "an edit that the user saw as saved is gone",
    "no edit is lost",
    (end) => drop(found(end.devices[1]?.dump).edits, ({ id }) => id === "late"),
  ],
  [
    "a refused edit has another text",
    "no edit is lost",
    (end) => {
      editOf(end, "late").command = JSON.stringify({ ...drafts["late"], value: "Lat" });
    },
  ],
  [
    "a refused edit has no text",
    "no edit is lost",
    (end) => {
      editOf(end, "late").command = null;
    },
  ],
  [
    "an edit is still put aside",
    "every edit is decided at the end",
    (end) => {
      Object.assign(editOf(end, "date"), { state: "aside", cause: "500" });
    },
  ],
  [
    "the server holds another text than the user typed",
    "no edit is lost",
    (end) => {
      const tell = found(end.told.find(({ id }) => id === "tag"));
      tell.draft = { ...tell.draft, present: false } as Draft;
    },
  ],
  [
    "a creation lost one of its values",
    "no edit is lost",
    (end) => {
      const tell = found(end.told.find(({ id }) => id === "write"));
      tell.draft = { type: "note.create", note, parent: item, values: {} };
    },
  ],
  [
    "an equal value was not equal",
    "no edit is lost",
    (end) => {
      const tell = found(end.told.find(({ id }) => id === "equal"));
      tell.draft = { ...tell.draft, value: "Fifth" } as Draft;
    },
  ],
  [
    "two replaced edits stand for each other",
    "no edit is lost",
    (end) => {
      editOf(end, "third").successor = id("third");
    },
  ],
  [
    "an edit was replaced by one of another cell",
    "no edit is lost",
    (end) => {
      editOf(end, "third").successor = id("write");
    },
  ],
  [
    "an edit was replaced by one whose user had not seen it",
    "no edit is lost",
    (end) => {
      const tell = found(end.told.find(({ id }) => id === "fourth"));
      tell.draft = { ...tell.draft, base: on("second") } as Draft;
    },
  ],
  [
    "an edit was replaced by one of another field",
    "no edit is lost",
    (end) => {
      editOf(end, "third").cell = "date";
    },
  ],
  [
    "a replaced edit was built on itself",
    "no write replaces an unseen value",
    (end) => {
      const tell = found(end.told.find(({ id }) => id === "third"));
      tell.draft = { ...tell.draft, base: on("third") } as Draft;
    },
  ],
  [
    "an edit was saved in the database of another device",
    "no edit is lost",
    (end) => {
      found(end.told.find(({ id }) => id === "late")).device = "ann";
    },
  ],
  [
    "a conflict on the device was reported as saved",
    "the user was told the fate",
    (end) => {
      found(end.told.find(({ id }) => id === "stale")).fate = "saved";
    },
  ],
  [
    "a saved edit was reported as a conflict",
    "the user was told the fate",
    (end) => {
      found(end.told.find(({ id }) => id === "tag")).fate = "refused";
    },
  ],
  [
    "an edit still waits",
    "every edit is decided at the end",
    (end) => {
      Object.assign(editOf(end, "date"), { state: "waiting", cause: null });
    },
  ],
  [
    "an edit expired",
    "every edit is decided at the end",
    (end) => {
      Object.assign(editOf(end, "date"), { state: "expired", cause: null });
    },
  ],
  [
    "an edit was dismissed without the user",
    "only the user dismisses an edit",
    (end) => {
      end.settled = [];
    },
  ],
  [
    "a replaced edit was sent",
    "an edit ended on the device is not sent",
    (end) => {
      end.wire.push({
        ...answered("ann"),
        commands: [command("third")],
        outcomes: null,
      });
    },
  ],
  [
    "a refused edit was applied",
    "device and server agree on the outcome",
    (end) => {
      Object.assign(editOf(end, "tag"), {
        state: "refused",
        cause: "conflict",
        epoch: null,
        number: null,
        version: null,
      });
    },
  ],
  [
    "an applied edit has an invented number",
    "device and server agree on the outcome",
    (end) => {
      editOf(end, "write").number = 3;
    },
  ],
  [
    "an equal value took the id of its command as version",
    "device and server agree on the outcome",
    (end) => {
      editOf(end, "equal").version = id("equal");
    },
  ],
  [
    "an outcome came from another epoch",
    "device and server agree on the outcome",
    (end) => {
      editOf(end, "tag").epoch = "b7a2d9e4-1c63-4f85-8d0a-6e3b5c7f9a21" as Epoch;
    },
  ],
  [
    "the server decided a refused command twice, and only the answers show it",
    "a command is decided once",
    (end) => {
      end.wire.push(answered("bob", outcome("late", "applied", 3, "fourth")));
    },
  ],
  [
    "the server stored two outcomes of a command",
    "a command is decided once",
    (end) => {
      end.log.push(outcome("late", "conflict"));
    },
  ],
  [
    "the server wrote a command under two numbers",
    "a command is decided once",
    (end) => {
      end.log.push(write("tag", 8, item, "tag:red", true));
      found(end.heads[0]).head = 8;
      for (const { dump } of end.devices) {
        found(dump?.copies[0]).cursor = 8;
      }
    },
  ],
  [
    "a request named another epoch",
    "a request names the epoch",
    (end) => {
      found(end.wire[0]).epoch = "b7a2d9e4-1c63-4f85-8d0a-6e3b5c7f9a21" as Epoch;
    },
  ],
  [
    "a write replaced a value that its user had not seen",
    "no write replaces an unseen value",
    (end) => {
      writeOf(end, "second").before = id("tag");
    },
  ],
  [
    "an unreported edit replaced a value that its user had not seen",
    "no write replaces an unseen value",
    (end) => {
      drop(end.told, ({ id }) => id === "tag");
      writeOf(end, "tag").before = id("second");
    },
  ],
  [
    "a creation wrote over a record",
    "no write replaces an unseen value",
    (end) => {
      writeOf(end, "write").before = id("second");
    },
  ],
  [
    "a purge took a value that its user had not seen",
    "no write replaces an unseen value",
    (end) => {
      found(end.log.find(({ what }) => what === "erase")).before = id("second");
    },
  ],
  [
    "the server holds a command that no device has",
    "a device knows each command it sent",
    (end) => {
      end.seeded = [];
    },
  ],
  [
    "a number was skipped",
    "a number belongs to one command",
    (end) => {
      found(end.heads[0]).head = 8;
      for (const { dump } of end.devices) {
        found(dump?.copies[0]).cursor = 8;
      }
    },
  ],
  [
    "a write has no outcome",
    "a write has its outcome",
    (end) => drop(end.log, ({ what, command }) => what === "outcome" && command === "seed"),
  ],
  [
    "a cell changed behind the log",
    "the log holds every change",
    (end) => {
      drop(end.log, ({ command, field }) => command === "seed" && field === "type");
    },
  ],
  [
    "a cell disappeared behind the log",
    "the log holds every change",
    (end) => {
      end.log.unshift(write("seed", 1, item, "date", "2019"));
    },
  ],
  [
    "a database is broken",
    "the database is sound",
    (end) => {
      annOf(end).integrity = "row 3 missing from index entry_title";
    },
  ],
  [
    "a database could not be read",
    "a device has its database",
    (end) => {
      end.devices.push({ device: "cid", libraries: [home], dump: null });
    },
  ],
  [
    "a copy stopped before the head",
    "a copy ends at the head",
    (end) => {
      found(annOf(end).copies[0]).cursor = 5;
    },
  ],
  [
    "a library has no copy",
    "a copy ends at the head",
    (end) => {
      annOf(end).copies = [];
    },
  ],
  [
    "a copy lacks a cell",
    "a copy equals the server",
    (end) => drop(annOf(end).cells, ({ name }) => name === "type"),
  ],
  [
    "a copy lacks the text of a note",
    "a copy equals the server",
    (end) => {
      found(annOf(end).cells.find(({ name }) => name === "title")).value = null;
    },
  ],
  [
    "a copy keeps a value of a purged record",
    "a copy equals the server",
    (end) => {
      const cell = found(annOf(end).cells.find(({ record }) => record === note));
      annOf(end).cells.push({ ...cell, name: "text", value: '"A text"' });
    },
  ],
  [
    "a list shows an old title",
    "entry equals the server",
    (end) => {
      found(annOf(end).entries[0]).title = "Second";
    },
  ],
  [
    "a list shows a purged record",
    "entry equals the server",
    (end) => {
      annOf(end).entries.push({ ...found(annOf(end).entries[0]), record: note, kind: "note" });
    },
  ],
  [
    "a tag lacks its item",
    "member equals the server",
    (end) => {
      annOf(end).members = [];
    },
  ],
  [
    "a chosen file has no row and is not on the server",
    "no file is lost",
    (end) => {
      bobOf(end).uploads = [];
    },
  ],
  [
    "a chosen file was replaced only by the choice of another device",
    "no file is lost",
    (end) => {
      found(end.chosen[1]).device = "ann";
    },
  ],
  [
    "a file is still on its way",
    "every file is decided at the end",
    (end) => {
      Object.assign(found(bobOf(end).uploads[0]), { state: "waiting", cause: null });
    },
  ],
  [
    "a kept file lost its bytes on the disk",
    "a file that is not attached keeps its bytes",
    (end) => {
      bobOf(end).bytes = [];
    },
  ],
  [
    "the disk holds bytes that no row names",
    "no bytes stay without a row",
    (end) => {
      annOf(end).bytes = [sha];
    },
  ],
  [
    "the bucket gives other bytes",
    "the server has the bytes of each file",
    (end) => {
      found(end.held[0]).sha256 = kept;
    },
  ],
  [
    "the search does not find the word of a file",
    "the text of each file is found",
    (end) => {
      found(end.held[0]).words = "";
    },
  ],
];

test.each(broken)("%s", (_, rule, breaks) => {
  const end = sound();
  breaks(end);
  expect([...new Set(check(end).map((fault) => fault.rule))]).toEqual([rule]);
});

test("a chosen file gave way to a later choice that the trial had no answer to", () => {
  const end = sound();
  const { uploads } = bobOf(end);
  const lost = () => check(end).map(({ rule }) => rule);
  found(end.chosen[2]).sha256 = null;
  expect(lost()).toEqual(["no file is lost"]);
  uploads.unshift({ ...found(uploads[0]), sha256: null, state: "over", cause: null });
  expect(lost()).toEqual([]);
  end.chosen.reverse();
  expect(lost()).toEqual(["no file is lost"]);
});

test("an edit that reached another record is lost", () => {
  const end = sound();
  writeOf(end, "tag").record = note;
  expect(check(end).map(({ rule }) => rule)).toContain("no edit is lost");
});

test("the edit behind a replaced one may write over the value that was seen first", () => {
  const end = sound();
  writeOf(end, "fourth").before = id("third");
  expect(check(end)).toEqual([]);
  writeOf(end, "fourth").before = id("seed");
  expect(check(end).map(({ rule }) => rule)).toEqual(["no write replaces an unseen value"]);
});

function coveredInOneRequest(): End {
  const end = sound();
  const written = (name: string, field: string) => (row: Logged) =>
    row.what !== "outcome" && row.command === name && row.field === field;
  drop(end.log, written("second", "title"));
  writeOf(end, "fourth").before = id("seed");
  for (const field of ["purged", "parent", "text"]) {
    drop(end.log, written("write", field));
  }
  drop(end.log, written("write", "parent"));
  drop(end.log, written("write", "text"));
  writeOf(end, "purge").before = null;
  return end;
}

test("a write that the same request covers is not in the log and no fault", () => {
  expect(check(coveredInOneRequest())).toEqual([]);
});

test("a covered write does not hide a value that was not seen", () => {
  const end = coveredInOneRequest();
  writeOf(end, "fourth").before = id("tag");
  expect(check(end).map(({ rule }) => rule)).toEqual(["no write replaces an unseen value"]);
});

test("a covered write is compared with the text that was sent", () => {
  const end = coveredInOneRequest();
  const tell = found(end.told.find(({ id }) => id === "second"));
  tell.draft = { ...tell.draft, value: "Secund" } as Draft;
  expect(check(end).map(({ rule }) => rule)).toEqual(["no edit is lost"]);
});

test("the database of a device is read with its ids as text", () => {
  const driver = testDriver();
  openDb(driver, () => {}).change((tx) => {
    const at = library(tx);
    const book = record(tx, at);
    const inside = record(tx, at, 2, "note");
    const shown = copy(tx, at);
    tx.run("insert into account(uid) values(?)", bytes(other));
    tx.run(
      "insert into cell values(?, ?, 'title', '\"First\"', ?, 3, 1, null)",
      shown,
      book,
      bytes(item),
    );
    tx.run(
      "insert into entry(copy, record, kind, parent, trashed, listed) values(?, ?, 'note', ?, 0, 1)",
      shown,
      inside,
      book,
    );
    tx.run("insert into member values(?, 'tag:red', ?)", shown, book);
    tx.run("update copy set cursor = 3, goal = 3");
    tx.run("update library set shown = ?, skew = 250", shown);
    tx.run("insert into meta(key, value) values('term', 4)");
    const seq = edit(tx, at, 5);
    send(tx, seq);
    step(tx, seq, "applied");
    edit(tx, at, 6, { cell: null });
  });
  const commandId = (n: number) => `01a28dbf-63a8-74d9-8f1b-${String(n).padStart(12, "0")}`;
  const edited = {
    library: homeId,
    record: recordId(1),
    base: null,
    cause: null,
    successor: null,
    command: "{}",
    again: 0,
  };
  expect(dumpOf(driver)).toEqual({
    uploads: [],
    files: [],
    bytes: [],
    integrity: "ok",
    schema: 1,
    term: 4,
    copies: [{ library: homeId, epoch: epochs[0], cursor: 3, skew: 250 }],
    edits: [
      {
        ...edited,
        id: commandId(5),
        cell: "title",
        state: "applied",
        epoch: epochs[0],
        number: 7,
        version: commandId(5),
      },
      {
        ...edited,
        id: commandId(6),
        cell: null,
        state: "waiting",
        epoch: null,
        number: null,
        version: null,
      },
    ],
    cells: [
      {
        library: homeId,
        record: recordId(1),
        name: "title",
        value: '"First"',
        version: item,
        number: 3,
        account: other,
      },
    ],
    entries: [
      {
        library: homeId,
        record: recordId(2),
        kind: "note",
        parent: recordId(1),
        trashed: 0,
        type: null,
        title: null,
        listed: 1,
      },
    ],
    members: [{ library: homeId, name: "tag:red", record: recordId(1) }],
  });
});

const locked =
  "NoModificationAllowedError: Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle'";
test.each([
  ["the pool waits for a file", `${homeId}: ${locked}`, true],
  ["the client gave up waiting", locked, false],
  ["the pool lacks a file", `${homeId}: NotFoundError: a file could not be found`, false],
  ["a lane threw", "TypeError: outcomes is null", false],
])("the console when %s", (_, said, expected) => {
  expect(isExpected(said)).toBe(expected);
});

describe("after a restore", () => {
  const before = epochs[1];

  function restored(): End {
    const end = sound();
    end.past = {
      epoch: before,
      lost: [
        erase("second", "title"),
        write("lost", 7, item, "place", "Lost"),
        outcome("lost", "applied", 7),
        outcome("tag", "conflict"),
        write("attach", 8, scan, "file", { ...file, sha256: gone }),
        outcome("attach", "applied", 8),
        text("file", paper, sha),
      ],
    };
    const attached = { record: scan, cell: "file", epoch: before, number: 8 };
    annOf(end).edits.push(row("attach", "applied", attached));
    end.chosen.push({ device: "ann", attachment: scan, sha256: gone, word: "crane" });
    editOf(end, "file").epoch = before;
    found(end.held[0]).words = "";
    annOf(end).edits.push(row("lost", "refused", { cell: "place", cause: "conflict" }));
    end.log.push(outcome("lost", "conflict"));
    end.wire.push(answered("ann", outcome("lost", "conflict")));
    editOf(end, "second").epoch = before;
    for (const name of ["lost", "attach"]) {
      const draft = drafts[name] as Draft;
      end.told.push({ device: "ann", library: home, id: id(name), fate: "saved", draft });
    }
    end.wire.unshift(
      { ...answered("ann", outcome("lost", "applied", 7)), epoch: before },
      { ...answered("ann", outcome("attach", "applied", 8)), epoch: before },
      { ...answered("bob", outcome("tag", "conflict")), epoch: before },
    );
    back(end);
    return end;
  }

  function back(end: End) {
    found(end.past).lost.push(write("back", 9, item, "pages", "12"), outcome("back", "applied", 9));
    end.wire.unshift({ ...answered("ann", outcome("back", "applied", 9)), epoch: before });
    end.log.push(write("back", 8, item, "pages", "12"), outcome("back", "applied", 8));
    end.wire.push(answered("ann", outcome("back", "applied", 8)));
    found(end.heads[0]).head = 8;
    const cell = { library: home, record: item, value: '"12"', number: 8, account: ann };
    end.cells.push({ ...cell, field: "pages", command: id("back") });
    for (const { dump } of end.devices) {
      found(dump).cells.push({ ...cell, name: "pages", version: id("back") });
      found(found(dump).copies[0]).cursor = 8;
    }
    annOf(end).edits.push(row("back", "applied", { cell: "pages", number: 8, again: 1 }));
    end.witness = id("back");
  }

  const stayed = (end: End) => {
    drop(end.log, ({ command }) => command === "lost");
    drop(end.wire, ({ epoch: of, commands }) => of === epoch && commands[0]?.id === "lost");
    Object.assign(editOf(end, "lost"), { state: "applied", cause: null, epoch: before, number: 7 });
    Object.assign(editOf(end, "lost"), { version: id("lost") });
  };

  test("an edit whose place a later one took stays applied in the old epoch", () => {
    const end = restored();
    stayed(end);
    const later = { ...drafts["lost"], value: "Later", base: on("lost") } as Draft;
    drafts["later"] = later;
    const decided = outcome("later", "applied", 9);
    found(end.past).lost.push(write("later", 9, item, "place", "Later"), decided);
    annOf(end).edits.push(row("later", "refused", { cell: "place", cause: "conflict" }));
    Object.assign(editOf(end, "later"), { base: id("lost") });
    end.log.push(outcome("later", "conflict"));
    end.told.push({ device: "ann", library: home, id: id("later"), fate: "saved", draft: later });
    end.wire.unshift({ ...answered("ann", decided), epoch: before });
    end.wire.push(answered("ann", outcome("later", "conflict")));
    delete drafts["later"];
    expect(check(end).map(({ rule }) => rule)).not.toContain(
      "an applied edit that the backup lost goes again",
    );
  });

  test("an edit that went again for a lost earlier one writes over the base of that one", () => {
    const end = restored();
    stayed(end);
    const later = { ...drafts["lost"], value: "Later", base: on("lost") } as Draft;
    drafts["later"] = later;
    const first = outcome("later", "applied", 10);
    const again = outcome("later", "applied", 9);
    found(end.past).lost.push(write("later", 10, item, "place", "Later"), first);
    end.log.push(write("later", 9, item, "place", "Later"), again);
    found(end.heads[0]).head = 9;
    const cell = { library: home, record: item, value: '"Later"', number: 9, account: ann };
    end.cells.push({ ...cell, field: "place", command: id("later") });
    for (const { dump } of end.devices) {
      found(dump).cells.push({ ...cell, name: "place", version: id("later") });
      found(found(dump).copies[0]).cursor = 9;
    }
    annOf(end).edits.push(row("later", "applied", { cell: "place", base: id("lost"), number: 9 }));
    end.told.push({ device: "ann", library: home, id: id("later"), fate: "saved", draft: later });
    end.wire.unshift({ ...answered("ann", first), epoch: before });
    end.wire.push(answered("ann", again));
    const rules = check(end).map(({ rule }) => rule);
    delete drafts["later"];
    expect(rules).toEqual([]);
  });

  test("an edit was kept by the backup, lost with it or decided again", () => {
    expect(check(restored())).toEqual([]);
    expect(across(restored())).toEqual({
      applied: 6,
      "lost with the backup": 1,
      "ended otherwise": 6,
      "sent again": 2,
      "decided again": 2,
      "applied again": 1,
      "files lost with the backup": 1,
      "texts of files lost with the backup": 1,
    });
  });

  const isBack = (row: { command: CommandId }) => row.command === id("back");
  const wrong: [string, string, (end: End) => void][] = [
    [
      "the change that the backup lacks was in it after all",
      "the restore puts back a value that the backup lost",
      (end) => {
        const { lost } = found(end.past);
        drop(lost, isBack);
        drop(lost, isBack);
      },
    ],
    [
      "the device never heard that the old server applied the change",
      "the restore puts back a value that the backup lost",
      (end) =>
        drop(end.wire, ({ epoch: of, commands }) => of === before && commands[0]?.id === "back"),
    ],
    [
      "the device did not send the change again",
      "the restore puts back a value that the backup lost",
      (end) => {
        editOf(end, "back").again = 0;
      },
    ],
    [
      "the restored server refused the change",
      "the restore puts back a value that the backup lost",
      (end) => {
        drop(end.log, isBack);
        drop(end.log, isBack);
        end.log.push(outcome("back", "conflict"));
        drop(end.cells, isBack);
      },
    ],
    [
      "the restored server holds another value under the id of the change",
      "the restore puts back a value that the backup lost",
      (end) => {
        const other = '"13"';
        for (const row of end.log.filter(isBack)) {
          row.value = row.what === "write" ? other : row.value;
        }
        for (const cell of end.cells.filter(isBack)) {
          cell.value = other;
        }
        for (const { dump } of end.devices) {
          for (const cell of found(dump).cells.filter(({ version }) => version === id("back"))) {
            cell.value = other;
          }
        }
      },
    ],
    [
      "the run names no change to put back",
      "the restore puts back a value that the backup lost",
      (end) => {
        delete end.witness;
      },
    ],
    [
      "an applied edit that the backup lost stays applied in the old epoch",
      "an applied edit that the backup lost goes again",
      stayed,
    ],
    [
      "an edit is gone that nobody acknowledged",
      "device and server agree on the outcome",
      (end) =>
        drop(
          found(end.past).lost,
          ({ what, command }) => what === "outcome" && command === "attach",
        ),
    ],
    [
      "a late answer of the old epoch counts in the new one",
      "device and server agree on the outcome",
      (end) => {
        editOf(end, "attach").epoch = epoch;
      },
    ],
    [
      "an edit has an epoch that nobody knows",
      "device and server agree on the outcome",
      (end) => {
        editOf(end, "attach").epoch = "another epoch" as Epoch;
      },
    ],
    [
      "a lost edit is not on its device any more",
      "no edit is lost",
      (end) => drop(annOf(end).edits, ({ id }) => id === "lost"),
    ],
    [
      "the server had stored another value of a lost edit",
      "no edit is lost",
      (end) => {
        lostWriteOf(end, "attach").value = JSON.stringify({ ...file, sha256: kept });
      },
    ],
    [
      "an edit that the backup has got two answers",
      "a command is decided once",
      (end) => end.wire.push({ ...answered("ann", outcome("second", "conflict")), epoch: before }),
    ],
    [
      "a device keeps the copy of the old epoch",
      "a copy ends at the head",
      (end) => {
        found(annOf(end).copies[0]).epoch = before;
      },
    ],
    [
      "a request names an epoch that never was",
      "a request names the epoch",
      (end) => end.wire.push({ ...answered("ann"), epoch: "another epoch" as Epoch }),
    ],
    [
      "a file is gone that the server never attached",
      "no file is lost",
      (end) => {
        const { lost } = found(end.past);
        drop(lost, ({ what, field }) => what === "write" && field === "file");
        lost.push(text("attach", scan, gone));
      },
    ],
    [
      "a file is gone and the server had attached another one",
      "no file is lost",
      (end) => {
        lostWriteOf(end, "attach").value = JSON.stringify({ ...file, sha256: kept });
      },
    ],
    [
      "a file is gone and the server had attached it to another record",
      "no file is lost",
      (end) => {
        lostWriteOf(end, "attach").record = note;
      },
    ],
    [
      "a file is gone and its device had no answer from the old server",
      "no file is lost",
      (end) => {
        Object.assign(editOf(end, "attach"), { state: "dismissed", cause: "file_missing" });
      },
    ],
    [
      "a file is gone that another device had attached",
      "no file is lost",
      (end) => {
        found(end.chosen.at(-1)).device = "bob";
      },
    ],
    [
      "the text of a file is missing that nobody sent",
      "the text of each file is found",
      (end) => drop(found(end.past).lost, ({ what }) => what === "text"),
    ],
    [
      "the text of another file was sent",
      "the text of each file is found",
      (end) => {
        found(found(end.past).lost.find(({ what }) => what === "text")).value = JSON.stringify({
          sha256: kept,
        });
      },
    ],
    [
      "the text was sent for an earlier value of the attachment",
      "the text of each file is found",
      (end) => {
        found(found(end.past).lost.find(({ what }) => what === "text")).command = id("lost");
      },
    ],
    [
      "the search does not find a text that the backup has",
      "the text of each file is found",
      (end) => end.log.push(text("file", paper, sha)),
    ],
    [
      "a file that the new server attached has no text",
      "the text of each file is found",
      (end) => {
        editOf(end, "file").epoch = epoch;
      },
    ],
    [
      "a device still has the text to send",
      "the text of each file is found",
      (end) => {
        const [row] = bobOf(end).uploads;
        annOf(end).uploads.push({ ...found(row), sha256: sha, state: "text", cause: null });
        annOf(end).files.push(sha);
        annOf(end).bytes.push(sha);
      },
    ],
  ];

  test.each(wrong)("%s", (_, rule, breaks) => {
    const end = restored();
    breaks(end);
    expect(check(end).map((fault) => fault.rule)).toContain(rule);
  });
});
