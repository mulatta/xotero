import { beforeEach, describe, expect, test } from "vitest";
import { type TestDriver, testDriver } from "../../test/driver.ts";
import {
  epochs,
  group,
  groupId,
  homeId,
  known,
  library,
  record,
  recordId,
  type State,
  step,
} from "../../test/rows.ts";
import { alice, bob } from "../../test/server.ts";
import type {
  ChangeNumber,
  CommandId,
  GroupId,
  Kind,
  LibraryId,
  RecordId,
  UserId,
} from "../api/generated.ts";
import type { Cell } from "./cells.ts";
import type { Json } from "./command.ts";
import { learnLibraries } from "./copy.ts";
import { type Db, type Notice, openDb, type Tx } from "./db.ts";
import {
  bytes,
  type CopyId,
  type LocalLibrary,
  type LocalRecord,
  rankOf,
  type Seq,
  uuid,
} from "./ids.ts";
import type { Around, Orders } from "./question.ts";
import type { ListQuestion } from "./read/list.ts";
import type { RecordAnswer } from "./read/record.ts";
import { answer, concerns, type Question } from "./read.ts";
import type { Scope } from "./scope.ts";
import type { DeviceMs } from "./time.ts";
import { SPAN, indexed } from "./view.ts";

const day = 86_400_000;
const today = 1_800_000_000_000;

const around: Around = {
  now: today as DeviceMs,
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
};

let driver: TestDriver;
let db: Db;
let orders: Orders;
let home: LocalLibrary;
let copy: CopyId;
let edits: number;

const ask = <Q extends Question>(question: Q, given: Partial<Around> = {}) =>
  db.look((look) => ({ is: answer(look, question, orders, { ...around, ...given }) })).is;

const write = (work: (tx: Tx) => void) => {
  db.change((tx) => {
    work(tx);
  });
};

function commandAt(time: number, n: number): CommandId {
  const digits = time.toString(16).padStart(12, "0");
  return `${digits.slice(0, 8)}-${digits.slice(8)}-7000-8000-${String(n).padStart(12, "0")}` as CommandId;
}

function show(tx: Tx, at: LocalLibrary, epoch = epochs[0]): CopyId {
  tx.run(
    "insert into copy(library, epoch, reads, cursor, goal, bulk) values(?, ?, 1, 9, 9, 0)",
    at,
    rankOf(tx, epoch),
  );
  const made = tx.one<{ id: CopyId }>("select max(id) as id from copy")?.id as CopyId;
  tx.run("update library set shown = ? where id = ?", made, at);
  return made;
}

interface Entry {
  readonly kind?: Kind;
  readonly parent?: number;
  readonly trashed?: boolean;
  readonly title?: string;
  readonly creators?: string;
  readonly year?: number;
  readonly added?: string;
  readonly members?: readonly string[];
  readonly text?: string;
}

function entry(tx: Tx, n: number, given: Entry = {}): LocalRecord {
  const { kind = "item", parent, trashed = false, title = "", creators = "", members = [] } = given;
  const local = record(tx, home, n, kind);
  tx.run(
    `insert into entry(copy, record, kind, parent, trashed, type, title, creators, year, title_key,
      creators_key, added, listed) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    copy,
    local,
    kind,
    parent === undefined ? null : record(tx, home, parent),
    trashed ? 1 : 0,
    kind === "item" ? "book" : null,
    title,
    creators,
    given.year ?? null,
    title.toLowerCase(),
    creators.toLowerCase(),
    given.added ?? null,
  );
  for (const name of members) {
    tx.run("insert into member values(?, ?, ?)", copy, name, local);
  }
  tx.run(
    "insert into search(rowid, text) values(?, ?)",
    copy * SPAN + local,
    indexed(given.text ?? title),
  );
  return local;
}

function cells(tx: Tx, at: LocalRecord, values: Record<string, Json | undefined>): void {
  let number = 1;
  for (const [name, value] of Object.entries(values)) {
    tx.run(
      "insert into cell values(?, ?, ?, ?, ?, ?, 1, null)",
      copy,
      at,
      name,
      value === undefined ? null : JSON.stringify(value),
      bytes(served(number)),
      number as ChangeNumber,
    );
    number += 1;
  }
}

const served = (n: number) => commandAt(today - day, n);

function own(
  tx: Tx,
  at: LocalRecord,
  cell: string,
  value: Json,
  {
    library: of = home,
    time = today,
    creation = false,
    base = null,
  }: { library?: LocalLibrary; time?: number; creation?: boolean; base?: CommandId | null } = {},
): { seq: Seq; id: CommandId } {
  edits += 1;
  const id = commandAt(time, 1000 + edits);
  tx.run(
    "insert into edit(id, library, time, command, record, cell, base, state) values(?, ?, ?, ?, ?, ?, ?, 'waiting')",
    bytes(id),
    of,
    time,
    JSON.stringify(cell === "text" ? { id, text: value } : { id, value }),
    at,
    creation ? null : cell,
    base && bytes(base),
  );
  const seq = tx.one<{ seq: Seq }>("select max(seq) as seq from edit")?.seq as Seq;
  tx.run("insert into write values(?, ?, ?, ?)", seq, at, cell, JSON.stringify(value));
  return { seq, id };
}

function list(given: Partial<ListQuestion> = {}): ListQuestion {
  return {
    ask: "list",
    library: homeId,
    scope: "all",
    tags: [],
    match: "",
    sort: "title",
    down: false,
    from: 0,
    to: 60,
    ...given,
  };
}

const numbersOf = (rows: readonly { readonly record: RecordId }[]) =>
  rows.map((row) => Number(row.record.slice(-12)));
const listed = (given: Partial<ListQuestion> = {}) => numbersOf(ask(list(given)).rows);

beforeEach(() => {
  driver = testDriver();
  db = openDb(driver, () => {});
  orders = new Map();
  edits = 0;
  write((tx) => {
    home = library(tx);
    copy = show(tx, home);
  });
});

describe("a list", () => {
  test("has the rows of its window, in order, and the number of all", () => {
    write((tx) => {
      entry(tx, 1, { title: "Beta", creators: "Kim", year: 2001 });
      entry(tx, 2, { title: "alpha" });
      entry(tx, 3, { title: "Gamma" });
      entry(tx, 4, { title: "A child", kind: "note", parent: 1 });
    });
    expect(ask(list({ from: 1, to: 2 }))).toEqual({
      total: 3,
      rows: [
        {
          record: recordId(1),
          kind: "item",
          type: "book",
          title: "Beta",
          creators: "Kim",
          year: 2001,
          added: null,
          waiting: false,
        },
      ],
    });
    expect(listed()).toEqual([2, 1, 3]);
    expect(listed({ from: 2, to: 60 })).toEqual([3]);
    expect(listed({ from: 5, to: 60 })).toEqual([]);
  });

  test("follows each order in both directions", () => {
    write((tx) => {
      entry(tx, 1, { title: "b", creators: "x", year: 1999, added: "2026-01-03T00:00:00Z" });
      entry(tx, 2, { title: "a", creators: "z", year: 2005, added: "2026-01-01T00:00:00Z" });
      entry(tx, 3, { title: "c", creators: "y", year: 1980, added: "2026-01-02T00:00:00Z" });
      entry(tx, 4, { title: "d", creators: "y", year: 1980, added: "2026-01-02T00:00:00Z" });
    });
    const both = (sort: ListQuestion["sort"]) => [listed({ sort }), listed({ sort, down: true })];
    expect(both("title")).toEqual([
      [2, 1, 3, 4],
      [4, 3, 1, 2],
    ]);
    expect(both("creators")).toEqual([
      [1, 3, 4, 2],
      [2, 3, 4, 1],
    ]);
    expect(both("year")).toEqual([
      [3, 4, 1, 2],
      [2, 1, 3, 4],
    ]);
    expect(both("added")).toEqual([
      [2, 3, 4, 1],
      [1, 3, 4, 2],
    ]);
  });

  test("counts an item that the server has not seen as the newest", () => {
    write((tx) => {
      entry(tx, 1, { added: "2026-01-01T00:00:00Z" });
      entry(tx, 2);
      entry(tx, 3, { added: "2026-01-02T00:00:00Z" });
    });
    expect(listed({ sort: "added" })).toEqual([1, 3, 2]);
    expect(listed({ sort: "added", down: true })).toEqual([2, 3, 1]);
  });

  test("has the items of its scope", () => {
    write((tx) => {
      entry(tx, 1, { title: "a", members: [`collection:${recordId(9)}`] });
      entry(tx, 2, { title: "b", trashed: true, members: [`collection:${recordId(9)}`] });
      entry(tx, 3, { title: "c" });
      entry(tx, 9, { kind: "collection", title: "Rivers" });
      entry(tx, 11, { kind: "attachment", parent: 1 });
      entry(tx, 12, { kind: "annotation", parent: 11 });
      entry(tx, 13, { kind: "attachment", parent: 2 });
    });
    expect(listed({ scope: "all" })).toEqual([1, 3]);
    expect(listed({ scope: "trash" })).toEqual([2]);
    expect(listed({ scope: "unfiled" })).toEqual([3]);
    expect(listed({ scope: { collection: recordId(9) } })).toEqual([1]);
    expect(listed({ scope: { records: [recordId(3), recordId(77)] } })).toEqual([3]);
    expect(listed({ scope: { records: [recordId(12), recordId(13)] } })).toEqual([1]);
    expect(listed({ scope: { records: [] } })).toEqual([]);
  });

  test("has the notes and files without a parent among the items", () => {
    write((tx) => {
      entry(tx, 1, { title: "b", creators: "x", year: 2001 });
      entry(tx, 2, { title: "a note on rivers", kind: "note" });
      entry(tx, 3, { title: "c file", kind: "attachment" });
      entry(tx, 4, { title: "a child", kind: "attachment", parent: 1 });
      entry(tx, 5, { title: "a mark", kind: "annotation", parent: 3 });
      entry(tx, 6, { title: "old file", kind: "attachment", trashed: true });
      entry(tx, 9, { kind: "collection", title: "Rivers" });
    });
    expect(listed()).toEqual([2, 1, 3]);
    expect(listed({ down: true })).toEqual([3, 1, 2]);
    expect(listed({ sort: "year" })).toEqual([2, 3, 1]);
    expect(listed({ scope: "unfiled" })).toEqual([2, 1, 3]);
    expect(listed({ match: "RIVERS note" })).toEqual([2]);
    expect(listed({ scope: { records: [recordId(3), recordId(4)] } })).toEqual([1, 3]);
    expect(listed({ scope: { records: [recordId(5)] } })).toEqual([3]);
    expect(listed({ scope: { collection: recordId(9) } })).toEqual([]);
    expect(listed({ tags: ["ice"] })).toEqual([]);
    expect(ask(list()).rows.map(({ kind, type }) => [kind, type])).toEqual([
      ["note", null],
      ["item", "book"],
      ["attachment", null],
    ]);
  });

  test("has everything that was put into the trash, of each kind", () => {
    write((tx) => {
      entry(tx, 1, { title: "an item" });
      entry(tx, 2, { title: "b item", trashed: true, text: "b item of the sea" });
      entry(tx, 3, { title: "a note", kind: "note", parent: 1, trashed: true });
      entry(tx, 4, { title: "d shelf", kind: "collection", trashed: true });
      entry(tx, 5, { title: "below the shelf", kind: "collection", parent: 4 });
      entry(tx, 6, { title: "c file", kind: "attachment", parent: 2 });
      entry(tx, 7, { title: "e mark", kind: "annotation", parent: 6, trashed: true });
    });
    const trash = (given: Partial<ListQuestion> = {}) => listed({ scope: "trash", ...given });
    expect(trash()).toEqual([3, 2, 4, 7]);
    expect(trash({ down: true })).toEqual([7, 4, 2, 3]);
    expect(trash({ match: "sea" })).toEqual([2]);
    expect(trash({ match: "shelf" })).toEqual([4]);
    expect(trash({ sort: "added", to: 2 })).toEqual([3, 2]);
  });

  test("gives the ids of a part, and the place of a record, in the same order", () => {
    write((tx) => {
      entry(tx, 1, { title: "b" });
      entry(tx, 2, { title: "c" });
      entry(tx, 3, { title: "a" });
      entry(tx, 4, { title: "d", trashed: true });
    });
    const { ask: _, from, to, ...order } = list({ down: true });
    const part = (from: number, to: number) => ask({ ask: "ids", ...order, from, to });
    expect(part(0, 60)).toEqual([2, 1, 3].map(recordId));
    expect(part(1, 2)).toEqual([recordId(1)]);
    const at = (n: number) => ask({ ask: "place", ...order, record: recordId(n) });
    expect([1, 2, 3, 4, 77].map(at)).toEqual([1, 0, 2, null, null]);
    expect(orders.size).toBe(1);
    expect(ask({ ask: "place", ...order, library: groupId, record: recordId(1) })).toBeNull();
    expect(ask({ ask: "ids", ...order, library: groupId, from, to })).toEqual([]);
  });

  test("ignores a membership in a purged collection", () => {
    write((tx) => {
      record(tx, home, 9, "collection");
      entry(tx, 1, { members: [`collection:${recordId(9)}`] });
    });
    expect(listed({ scope: { collection: recordId(9) } })).toEqual([]);
    expect(listed({ scope: "unfiled" })).toEqual([1]);
  });

  test("counts an item as unfiled when its collection is in the trash", () => {
    write((tx) => {
      entry(tx, 8, { kind: "collection", trashed: true });
      entry(tx, 9, { kind: "collection", parent: 8 });
      entry(tx, 1, { title: "a", members: [`collection:${recordId(8)}`] });
      entry(tx, 2, { title: "b", members: [`collection:${recordId(9)}`] });
    });
    expect(listed({ scope: "unfiled" })).toEqual([1, 2]);
    expect(listed({ scope: { collection: recordId(8) } })).toEqual([1]);
  });

  test("has the items that hold every tag and every word", () => {
    write((tx) => {
      entry(tx, 1, { members: ["tag:to read", "tag:river"], text: "etude of 100% water" });
      entry(tx, 2, { members: ["tag:to read"], text: "etude of water" });
      entry(tx, 3, { members: ["tag:river"], text: "a study of water" });
    });
    expect(listed({ tags: ["to read"] })).toEqual([1, 2]);
    expect(listed({ tags: ["to read", "river"] })).toEqual([1]);
    expect(listed({ tags: ["river", "river"] })).toEqual([1, 3]);
    expect(listed({ tags: ["To read"] })).toEqual([]);
    expect(listed({ match: "  WATER Étude " })).toEqual([1, 2]);
    expect(listed({ match: "tud" })).toEqual([1, 2, 3]);
    expect(listed({ match: "0%" })).toEqual([1]);
    expect(listed({ match: "wat_r" })).toEqual([]);
    const many = "e t u d o f w a r ";
    expect([many, `${many}y`, `${many}x`].map((match) => listed({ match }))).toEqual([
      [1, 2, 3],
      [3],
      [],
    ]);
    expect(listed({ match: "water", tags: ["river"] })).toEqual([1, 3]);
  });

  test("finds a row by a word that it holds or that a record below it holds", () => {
    write((tx) => {
      entry(tx, 1, { title: "Rivers", text: "rivers kim" });
      entry(tx, 2, { kind: "note", parent: 1, text: "plan for the spring survey of stilling" });
      entry(tx, 3, { kind: "attachment", parent: 1, title: "Delta.pdf" });
      entry(tx, 4, { kind: "annotation", parent: 3, trashed: true, text: "a mark of sand" });
      entry(tx, 5, { title: "Coasts" });
      entry(tx, 6, { kind: "note", title: "Alone", text: "alone with stilling" });
      entry(tx, 7, { kind: "attachment", parent: 6, title: "Gauge.png" });
      entry(tx, 8, { title: "Old", trashed: true });
      entry(tx, 9, { kind: "note", parent: 8, text: "kept below the old one" });
    });
    expect(listed({ match: "stilling" })).toEqual([6, 1]);
    expect(listed({ match: "delta" })).toEqual([1]);
    expect(listed({ match: "gauge" })).toEqual([6]);
    expect(listed({ match: "kim STILLING delta.pdf" })).toEqual([1]);
    expect(listed({ match: "coasts stilling" })).toEqual([]);
    expect(listed({ match: "kept" })).toEqual([]);
    expect(listed({ scope: "trash", match: "kept" })).toEqual([8]);
    expect(listed({ scope: "trash", match: "sand" })).toEqual([4]);
    expect(listed({ scope: { records: [recordId(3)] }, match: "survey" })).toEqual([1]);
  });

  test("does not find a row by a word of a record below it that is in the trash", () => {
    write((tx) => {
      entry(tx, 1, { title: "Rivers" });
      entry(tx, 2, { kind: "note", parent: 1, trashed: true, text: "thrown away" });
      entry(tx, 3, { kind: "attachment", parent: 2, title: "Gauge.png" });
      entry(tx, 4, { kind: "attachment", parent: 1, trashed: true, title: "Gone.pdf" });
    });
    expect(["thrown", "gauge", "gone"].map((match) => listed({ match }))).toEqual([[], [], []]);
    expect(listed({ scope: "trash", match: "thrown" })).toEqual([2]);
    expect(listed({ scope: "trash", match: "gauge" })).toEqual([2]);
    expect(listed({ scope: "trash", match: "gone" })).toEqual([4]);
  });

  test("finds a word by any letters of it, however few, and no word across a blank", () => {
    write((tx) => {
      entry(tx, 1, { title: "a", text: "étude of 10.1000/ab-c 🦆🦆 한국어" });
      entry(tx, 2, { title: "b", text: "tu de" });
      entry(tx, 3, { title: "c", text: 'krills rills-o "any" *' });
    });
    const found = (match: string) => listed({ match });
    expect(["e", "t", "tu", "tud", "ude", "étude", "ETUDE"].map(found)).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
      [1],
      [1],
      [1],
      [1],
    ]);
    expect(["tude", "ud", "de", "tud e", "de tu", "ed"].map(found)).toEqual([
      [1],
      [1],
      [1, 2],
      [1],
      [1, 2],
      [],
    ]);
    expect(["0", "10.", "0/ab-", "ab-c", "abc", "1000/"].map(found)).toEqual([
      [1],
      [1],
      [1],
      [1],
      [],
      [1],
    ]);
    expect(["🦆", "🦆🦆", "🦆🦆🦆", "한", "국어", "한국어", "한어"].map(found)).toEqual([
      [1],
      [1],
      [],
      [1],
      [1],
      [1],
      [],
    ]);
    expect(["krills-o", "rills-", "ills", '"', '"any"', "ANY", "*", "s*", '"a'].map(found)).toEqual(
      [[], [3], [3], [3], [3], [3], [3], [], [3]],
    );
  });

  test("finds no row by a word of another copy of its library", () => {
    write((tx) => {
      const local = entry(tx, 1, { title: "Rivers" });
      tx.run(
        "insert into search(rowid, text) values(?, ?)",
        (copy + 1) * SPAN + local,
        indexed("rivers of sand"),
      );
    });
    expect(listed({ match: "rivers" })).toEqual([1]);
    expect(listed({ match: "sand" })).toEqual([]);
  });

  test("marks an item with an edit that waits", () => {
    write((tx) => {
      const [first, second, third] = [1, 2, 3].map((n) => entry(tx, n)) as [
        LocalRecord,
        LocalRecord,
        LocalRecord,
      ];
      own(tx, first, "title", "A");
      step(tx, own(tx, second, "title", "B").seq, "refused");
      step(tx, own(tx, third, "title", "C").seq, "applied");
    });
    expect(ask(list()).rows.map((row) => row.waiting)).toEqual([true, false, false]);
  });

  test("is empty while the library has no copy to show", () => {
    write((tx) => {
      entry(tx, 1);
      tx.run("update library set shown = null");
    });
    expect(ask(list())).toEqual({ total: 0, rows: [] });
    expect(ask(list({ library: groupId }))).toEqual({ total: 0, rows: [] });
  });

  test("keeps its order until the owner drops it, and reads each row anew", () => {
    write((tx) => {
      entry(tx, 1, { title: "a" });
      entry(tx, 2, { title: "b" });
    });
    expect(listed()).toEqual([1, 2]);
    write((tx) => {
      tx.run("update entry set title = 'z', title_key = 'z' where title = 'a'");
    });
    expect(ask(list()).rows.map((row) => row.title)).toEqual(["z", "b"]);
    expect(listed({ from: 1 })).toEqual([2]);
    orders.clear();
    expect(listed()).toEqual([2, 1]);
  });

  test("reads the rows of a search again after a change of a row, before the owner drops them", () => {
    write((tx) => {
      entry(tx, 1, { title: "a", text: "silt" });
      entry(tx, 2, { title: "b", text: "weir" });
    });
    expect(listed({ match: "silt" })).toEqual([1]);
    write((tx) => {
      const row = copy * SPAN + record(tx, home, 2);
      tx.run("insert or replace into search(rowid, text) values(?, ?)", row, indexed("silt"));
    });
    expect(listed({ match: "silt" })).toEqual([1, 2]);
  });

  test("takes the kept order and parents after a change that changed no row", () => {
    write((tx) => {
      entry(tx, 1, { title: "a", text: "silt weir" });
    });
    listed({ match: "silt" });
    const before = new Set([...orders.values()].map(({ records }) => records));
    const kept = () => [...orders.values()].filter(({ records }) => before.has(records)).length;
    expect(kept()).toBe(3);
    write((tx) => {
      tx.run("delete from entry where copy = ?", copy + 1);
    });
    listed({ match: "weir" });
    expect(kept()).toBe(3);
    write((tx) => {
      entry(tx, 2, { title: "b" });
    });
    listed({ match: "wei" });
    expect(kept()).toBe(1);
  });

  test("is ordered again when a row of it is gone", () => {
    write((tx) => {
      entry(tx, 1, { title: "a" });
      entry(tx, 2, { title: "b" });
    });
    expect(listed()).toEqual([1, 2]);
    write((tx) => {
      tx.run("delete from entry where title = 'a'");
    });
    expect(ask(list())).toMatchObject({ total: 1, rows: [{ record: recordId(2) }] });
  });

  test("is ordered again on another copy", () => {
    write((tx) => {
      entry(tx, 1, { title: "a" });
      entry(tx, 2, { title: "b" });
    });
    expect(listed()).toEqual([1, 2]);
    write((tx) => {
      copy = show(tx, home, epochs[1]);
      entry(tx, 1, { title: "b" });
      entry(tx, 2, { title: "a" });
    });
    expect(listed()).toEqual([2, 1]);
  });

  test("puts the order that was used last at the end, so that the owner can drop the oldest", () => {
    listed({ sort: "title" });
    listed({ sort: "year" });
    const [title, year] = [...orders.keys()];
    listed({ sort: "title", from: 1, to: 2 });
    expect([...orders.keys()]).toEqual([year, title]);
  });
});

const here = (cell: Cell<unknown>) => {
  if (cell.text !== "here") {
    throw new Error("the text is on its way");
  }
  return cell;
};

function opened<K extends Kind>(n: number, kind: K) {
  const found = ask({ ask: "record", library: homeId, record: recordId(n) });
  if (found?.kind !== kind) {
    throw new Error(`the record ${n} is no ${kind}`);
  }
  return found as Extract<RecordAnswer, { kind: K }>;
}

describe("a record", () => {
  test("has a cell for each field, with the version that the screen shows", () => {
    let waiting = "";
    write((tx) => {
      const item = entry(tx, 1);
      cells(tx, item, { purged: false, title: "Old", type: "book", DOI: null, trashed: true });
      waiting = own(tx, item, "date", "2026").id;
    });
    const { cells: shown, trashed, parent, unset } = opened(1, "item");
    expect(shown.title).toEqual({
      text: "here",
      value: "Old",
      base: { version: served(2) },
      from: "server",
      kept: [],
    });
    expect(shown.DOI).toMatchObject({ value: null, base: { version: served(4) } });
    expect(shown.date).toMatchObject({ value: "2026", base: { version: waiting }, from: "own" });
    expect(shown.url).toMatchObject({ value: null, base: { version: null }, from: "server" });
    expect(Object.keys(shown)).toHaveLength(28);
    expect(trashed).toMatchObject({ value: true, base: { version: served(5) } });
    expect(parent).toMatchObject({ value: null, base: { version: null } });
    expect(unset).toEqual({ version: null });
  });

  test("shows an applied value of its own until the copy has its number", () => {
    write((tx) => {
      const item = entry(tx, 1);
      cells(tx, item, { purged: false, title: "Old" });
      step(tx, own(tx, item, "title", "New").seq, "applied");
    });
    expect(opened(1, "item").cells.title).toMatchObject({ value: "New", from: "own" });
    write((tx) => {
      tx.run("update cell set number = 8, value = '\"Newest\"' where name = 'title'");
    });
    expect(opened(1, "item").cells.title).toMatchObject({ value: "Newest", from: "server" });
  });

  test("has no base for a text that is on its way", () => {
    write((tx) => {
      cells(tx, entry(tx, 1, { kind: "note" }), { purged: false, text: undefined });
    });
    expect(opened(1, "note").cells.text).toEqual({ text: "on its way" });
  });

  test("marks a cell for which a text of its user is kept", () => {
    const ids: CommandId[] = [];
    write((tx) => {
      const item = entry(tx, 1);
      cells(tx, item, { purged: false, title: "Theirs" });
      for (const state of ["refused", "aside", "expired", "dismissed"] as const) {
        const { seq, id } = own(tx, item, "title", "Mine");
        tx.run("update edit set sent = 1 where seq = ?", seq);
        if (state === "dismissed") {
          step(tx, seq, "refused");
        }
        step(tx, seq, state);
        ids.push(id);
      }
      step(tx, own(tx, item, "tag:lost", true).seq, "refused");
    });
    const { cells: shown, tags } = opened(1, "item");
    expect(shown.title).toMatchObject({ value: "Theirs", kept: ids.slice(0, 3) });
    expect(shown.date).toMatchObject({ kept: [] });
    expect(tags.get("lost")).toMatchObject({ value: null, base: { version: null } });
    expect(here(tags.get("lost") as Cell<boolean>).kept).toHaveLength(1);
  });

  test("has the memberships that it holds or held, in records that live", () => {
    write((tx) => {
      const item = entry(tx, 5, { members: ["tag:river", `collection:${recordId(9)}`] });
      entry(tx, 6);
      entry(tx, 9, { kind: "collection" });
      record(tx, home, 7);
      record(tx, home, 8, "collection");
      cells(tx, item, {
        purged: false,
        "tag:river": true,
        "tag:sea": false,
        [`collection:${recordId(8)}`]: true,
        [`collection:${recordId(9)}`]: true,
        [`link:${recordId(6)}`]: false,
        [`link:${recordId(7)}`]: true,
      });
    });
    const { tags, collections, links, seen } = opened(5, "item");
    expect([...tags].map(([tag, cell]) => [tag, here(cell).value])).toEqual([
      ["river", true],
      ["sea", false],
    ]);
    expect([...collections.keys()]).toEqual([recordId(9)]);
    expect([...links].map(([other, cell]) => [other, here(cell).value])).toEqual([
      [recordId(6), false],
    ]);
    expect(seen).toHaveLength(7);
  });

  test("shows a link from both of its items", () => {
    write((tx) => {
      const holder = entry(tx, 1, { members: [`link:${recordId(2)}`] });
      cells(tx, holder, { purged: false, [`link:${recordId(2)}`]: true });
      cells(tx, entry(tx, 2), { purged: false });
    });
    const link = { value: true, base: { version: served(2) } };
    expect(opened(1, "item").links.get(recordId(2))).toMatchObject(link);
    const other = opened(2, "item");
    expect(other.links.get(recordId(1))).toMatchObject(link);
    expect(other.seen).toHaveLength(1);
  });

  test("shows a link that was not taken on both of its items until it is dismissed, and never as a link", () => {
    let kept = { seq: 0 as Seq, id: "" as CommandId };
    write((tx) => {
      const holder = entry(tx, 1);
      cells(tx, holder, { purged: false });
      cells(tx, entry(tx, 2), { purged: false });
      kept = own(tx, holder, `link:${recordId(2)}`, true);
      step(tx, kept.seq, "refused");
    });
    const notTaken = { value: null, base: { version: null }, kept: [kept.id] };
    expect(opened(1, "item").links.get(recordId(2))).toMatchObject(notTaken);
    expect(opened(2, "item").links.get(recordId(1))).toMatchObject(notTaken);
    write((tx) => step(tx, kept.seq, "dismissed"));
    expect(opened(2, "item").links.size).toBe(0);
  });

  test("names every version that its user saw", () => {
    let waiting = "";
    write((tx) => {
      const item = entry(tx, 1);
      cells(tx, item, { purged: false, title: "Old", mood: 7, "tag:river": false });
      waiting = own(tx, item, "title", "New").id;
      step(tx, own(tx, item, "date", "1999").seq, "refused");
    });
    expect(new Map(opened(1, "item").seen)).toEqual(
      new Map([
        ["purged", served(1)],
        ["title", waiting],
        ["mood", served(3)],
        ["tag:river", served(4)],
      ]),
    );
  });

  test("has its children by title, and who added it", () => {
    write((tx) => {
      cells(tx, entry(tx, 1, { added: "2026-01-02T00:00:00Z" }), { purged: false });
      entry(tx, 2, { kind: "note", parent: 1, title: "b", trashed: true });
      entry(tx, 3, { kind: "attachment", parent: 1, title: "a" });
      entry(tx, 4, { kind: "annotation", parent: 3 });
      tx.run("insert into account values(1, ?)", bytes(groupId));
      tx.run("update entry set account = 1 where kind = 'item'");
    });
    const { children, added } = opened(1, "item");
    expect(children).toEqual([
      { record: recordId(3), kind: "attachment", title: "a", trashed: false },
      { record: recordId(2), kind: "note", title: "b", trashed: true },
    ]);
    expect(added).toEqual({ by: groupId, mine: true, at: "2026-01-02T00:00:00Z" });
  });

  test("tells the user, who owns the personal library, from the others", () => {
    write((tx) => {
      tx.run("insert into account values(1, ?), (2, ?)", bytes(homeId), bytes(groupId));
      for (const [n, account] of [
        [1, null],
        [2, 1],
      ] as const) {
        entry(tx, n);
        tx.run("update entry set account = ? where record = ?", account, record(tx, home, n));
      }
      home = group(tx);
      copy = show(tx, home);
      for (const [n, account] of [
        [3, 1],
        [4, 2],
        [5, null],
      ] as const) {
        entry(tx, n);
        tx.run("update entry set account = ? where record = ?", account, record(tx, home, n));
      }
    });
    const mine = [3, 4, 5].map(
      (n) => ask({ ask: "record", library: groupId, record: recordId(n) })?.added.mine,
    );
    expect(mine).toEqual([true, false, true]);
  });

  test("tells the user by a change of this device while the personal library is empty", () => {
    write((tx) => {
      home = group(tx);
      copy = show(tx, home);
      tx.run("insert into account values(1, ?), (2, ?)", bytes(served(1)), bytes(served(2)));
      for (const [n, account] of [
        [3, 1],
        [4, 1],
        [5, 2],
      ] as const) {
        entry(tx, n);
        tx.run("update entry set account = ? where record = ?", account, record(tx, home, n));
      }
      cells(tx, record(tx, home, 3), { purged: false, title: "Mine" });
      const { seq, id } = own(tx, record(tx, home, 3), "title", "Mine");
      step(tx, seq, "applied");
      tx.run("update cell set version = ? where name = 'title'", bytes(id));
    });
    const mine = [3, 4, 5].map(
      (n) => ask({ ask: "record", library: groupId, record: recordId(n) })?.added.mine,
    );
    expect(mine).toEqual([true, true, false]);
  });

  test("is there as soon as this device created it, and gone when it was purged", () => {
    const question = { ask: "record", library: homeId, record: recordId(1) } as const;
    expect(ask(question)).toBeNull();
    write((tx) => {
      const item = entry(tx, 1);
      own(tx, item, "purged", false, { creation: true });
    });
    expect(opened(1, "item").added).toEqual({ by: null, mine: true, at: null });
    write((tx) => {
      tx.run("delete from entry");
    });
    expect(ask(question)).toBeNull();
    expect(ask({ ...question, library: groupId })).toBeNull();
  });
});

describe("many records", () => {
  test("have one cell each, with its base", () => {
    write((tx) => {
      cells(tx, entry(tx, 1), { purged: false, "tag:ice": true });
      cells(tx, entry(tx, 2), { purged: false });
      own(tx, record(tx, home, 2), "tag:ice", true);
      record(tx, home, 3);
    });
    const answered = ask({
      ask: "cell",
      library: homeId,
      records: [2, 1, 3, 77].map(recordId),
      cell: "tag:ice",
    });
    expect(answered).toMatchObject([
      { record: recordId(2), kind: "item", cell: { value: true, from: "own" } },
      { record: recordId(1), cell: { value: true, base: { version: served(2) } } },
    ]);
    const trashed = { ask: "cell", library: homeId, records: [recordId(1)], cell: "trashed" };
    expect(ask(trashed as Question & { ask: "cell" })).toMatchObject([
      { cell: { value: null, base: { version: null } } },
    ]);
    expect(ask({ ...trashed, library: groupId } as Question)).toEqual([]);
  });

  test("that hold a tag come with the versions of all their tags, and the colours come along", () => {
    let added = "";
    write((tx) => {
      cells(tx, entry(tx, 1, { members: ["tag:ice"] }), { purged: false, "tag:ice": true });
      cells(tx, entry(tx, 2, { members: ["tag:ice", "tag:snow"], trashed: true }), {
        purged: false,
        "tag:ice": true,
        "tag:snow": true,
      });
      cells(tx, entry(tx, 3, { members: ["tag:snow"] }), {
        purged: false,
        "tag:ice": false,
        "tag:snow": true,
      });
      cells(tx, entry(tx, 4, { members: ["tag:ice"] }), { purged: false, "tag:snow": false });
      added = own(tx, record(tx, home, 4), "tag:ice", true).id;
      tx.run("insert into member values(?, 'tag:ice', ?)", copy, record(tx, home, 5));
      cells(tx, homeRecord(tx), { "color:ice": "#112233" });
    });
    const answered = ask({ ask: "tagged", library: homeId, tag: "ice" });
    expect(answered.colors).toEqual(
      new Map([
        [
          "ice",
          {
            text: "here",
            value: "#112233",
            base: { version: served(1) },
            from: "server",
            kept: [],
          },
        ],
      ]),
    );
    const versions = (...tags: [string, string | null][]) =>
      new Map(tags.map(([tag, version]) => [tag, { version }]));
    expect(answered.items).toEqual([
      { record: recordId(1), tags: versions(["ice", served(2)]), held: new Set(["ice"]) },
      {
        record: recordId(2),
        tags: versions(["ice", served(2)], ["snow", served(3)]),
        held: new Set(["ice", "snow"]),
      },
      {
        record: recordId(4),
        tags: versions(["snow", served(2)], ["ice", added]),
        held: new Set(["ice"]),
      },
    ]);
    expect(answered.holders).toEqual(
      new Map([
        ["ice", 3],
        ["snow", 2],
      ]),
    );
    const alone = ask({ ask: "tagged", library: homeId, tag: "snow" });
    expect(alone.items.map(({ record }) => record)).toEqual([recordId(2), recordId(3)]);
    expect(alone.holders).toEqual(answered.holders);
    expect(ask({ ask: "tagged", library: homeId, tag: "rain" }).items).toEqual([]);
    expect(ask({ ask: "tagged", library: groupId, tag: "ice" }).items).toEqual([]);
    const held = (library: LibraryId, tag: string) => ask({ ask: "holders", library, tag });
    expect([held(homeId, "ice"), held(homeId, "snow"), held(homeId, "rain")]).toEqual([3, 2, 0]);
    expect(held(groupId, "ice")).toBe(0);
  });

  test("that were picked come with their kind, their place in a list and their memberships", () => {
    const shelf = `collection:${recordId(9)}`;
    let added = "";
    write((tx) => {
      cells(tx, entry(tx, 1, { members: ["tag:ice", shelf] }), {
        purged: false,
        "tag:ice": true,
        "tag:snow": false,
        [shelf]: true,
        trashed: false,
      });
      cells(tx, entry(tx, 2, { kind: "note" }), { purged: false });
      cells(tx, entry(tx, 3), { purged: false, "tag:ice": false });
      added = own(tx, record(tx, home, 3), "tag:snow", true).id;
      record(tx, home, 4);
    });
    const versions = (...names: [string, string][]) =>
      new Map(names.map(([name, version]) => [name, { version }]));
    const order = { library: homeId, scope: "all", tags: ["ice"], match: "" } as const;
    const records = [3, 1, 4, 2, 77].map(recordId);
    const chosen = { ask: "chosen", ...order, sort: "title", down: false, records } as const;
    expect(ask(chosen)).toEqual([
      {
        record: recordId(3),
        kind: "item",
        isListed: false,
        members: versions(["tag:ice", served(2)], ["tag:snow", added]),
        held: new Set(["tag:snow"]),
      },
      {
        record: recordId(1),
        kind: "item",
        isListed: true,
        members: versions([shelf, served(4)], ["tag:ice", served(2)], ["tag:snow", served(3)]),
        held: new Set([shelf, "tag:ice"]),
      },
      { record: recordId(2), kind: "note", isListed: false, members: new Map(), held: new Set() },
    ]);
    expect(ask({ ...chosen, tags: [] }).map(({ isListed }) => isListed)).toEqual([
      true,
      true,
      true,
    ]);
    expect(ask({ ...chosen, library: groupId })).toEqual([]);
  });

  test("that were picked are listed by the order of the commit they are read from", () => {
    const shelf = `collection:${recordId(9)}`;
    let gamma = 0 as LocalRecord;
    write((tx) => {
      entry(tx, 1, { title: "a", members: [shelf] });
      gamma = entry(tx, 3, { title: "c", members: [shelf] });
      cells(tx, gamma, { purged: false, [shelf]: true });
      entry(tx, 9, { kind: "collection", title: "Shelf" });
    });
    const scope = { collection: recordId(9) };
    expect(listed({ scope })).toEqual([1, 3]);
    write((tx) => {
      tx.run("delete from member where record = ?", gamma);
      tx.run(
        "update cell set value = 'false', version = ?, number = 9 where record = ? and name = ?",
        bytes(served(9)),
        gamma,
        shelf,
      );
    });
    const picked = [recordId(1), recordId(3)];
    expect(ask({ ...list({ scope }), ask: "chosen", records: picked })).toMatchObject([
      { record: recordId(1), isListed: true },
      { record: recordId(3), isListed: false, members: new Map([[shelf, { version: served(9) }]]) },
    ]);
    expect(listed({ scope })).toEqual([1]);
  });

  test("have a family, with each child before its parent", () => {
    write((tx) => {
      cells(tx, entry(tx, 1, { title: "An item" }), { purged: false, title: "An item" });
      entry(tx, 2, { kind: "attachment", parent: 1, title: "A file", trashed: true });
      entry(tx, 3, { kind: "annotation", parent: 2 });
      entry(tx, 4, { kind: "note", parent: 1 });
      entry(tx, 5, { title: "Another" });
      entry(tx, 6, { kind: "note", parent: 5 });
    });
    const family = (...asked: number[]) =>
      ask({ ask: "family", library: homeId, records: asked.map(recordId) });
    const found = numbersOf(family(2, 1));
    expect(found.toSorted()).toEqual([1, 2, 3, 4]);
    expect(found.indexOf(3)).toBeLessThan(found.indexOf(2));
    expect(found.at(-1)).toBe(1);
    expect(family(1).at(-1)).toMatchObject({ kind: "item", title: "An item" });
    expect(family(1).at(-1)?.seen).toEqual([
      ["purged", served(1)],
      ["title", served(2)],
    ]);
    expect(numbersOf(family(4))).toEqual([4]);
    expect(family()).toEqual([]);
  });

  test("have a family in which each row names the row above it, if the family has it", () => {
    write((tx) => {
      entry(tx, 1, { title: "An item" });
      entry(tx, 2, { kind: "attachment", parent: 1 });
      entry(tx, 3, { kind: "annotation", parent: 2 });
      entry(tx, 4, { kind: "note", parent: 1 });
    });
    const above = (...asked: number[]) =>
      Object.fromEntries(
        ask({ ask: "family", library: homeId, records: asked.map(recordId) }).map(
          ({ record, above }) => [record, above],
        ),
      );
    expect(above(2, 1)).toEqual({
      [recordId(1)]: null,
      [recordId(2)]: recordId(1),
      [recordId(3)]: recordId(2),
      [recordId(4)]: recordId(1),
    });
    expect(above(2, 4)).toEqual({
      [recordId(2)]: null,
      [recordId(3)]: recordId(2),
      [recordId(4)]: null,
    });
  });

  test("have a family that ends, also when two moves of this device made a circle", () => {
    write((tx) => {
      entry(tx, 1, { kind: "collection", parent: 2 });
      entry(tx, 2, { kind: "collection", parent: 1 });
    });
    const records = [recordId(1)];
    expect(ask({ ask: "family", library: homeId, records })).toHaveLength(2);
  });
});

describe("collections and tags", () => {
  test("a collection is listed unless it or one above it is in the trash", () => {
    write((tx) => {
      record(tx, home, 7, "collection");
      entry(tx, 1, { kind: "collection", title: "Rivers" });
      entry(tx, 2, { kind: "collection", title: "Deltas", parent: 1 });
      entry(tx, 3, { kind: "collection", title: "Old", trashed: true });
      entry(tx, 4, { kind: "collection", title: "Older", parent: 3 });
      entry(tx, 5, { kind: "collection", title: "Lakes", parent: 7 });
      entry(tx, 6, { title: "An item" });
      entry(tx, 8, { kind: "collection", title: "Ponds", parent: 1, trashed: true });
    });
    expect(ask({ ask: "collections", library: homeId })).toEqual([
      { record: recordId(2), parent: recordId(1), name: "Deltas" },
      { record: recordId(5), parent: null, name: "Lakes" },
      { record: recordId(1), parent: null, name: "Rivers" },
    ]);
  });

  test("a tag has its colour and the number of its items in the scope", () => {
    let coloured = "";
    write((tx) => {
      const here = [`collection:${recordId(9)}`];
      entry(tx, 1, { members: ["tag:river", "tag:sea", ...here] });
      entry(tx, 2, { members: ["tag:river"] });
      entry(tx, 3, { members: ["tag:river", "tag:old"], trashed: true });
      entry(tx, 9, { kind: "collection" });
      cells(tx, homeRecord(tx), { "color:sea": "#112233" });
      coloured = own(tx, homeRecord(tx), "color:river", "#445566").id;
    });
    const tags = (scope: Scope) =>
      ask({ ask: "tags", library: homeId, scope }).map(({ tag, items }) => [tag, items]);
    expect(tags("all")).toEqual([
      ["river", 2],
      ["sea", 1],
    ]);
    expect(tags({ collection: recordId(9) })).toEqual([
      ["river", 1],
      ["sea", 1],
    ]);
    expect(tags("trash")).toEqual([
      ["old", 1],
      ["river", 1],
    ]);
    const [river, sea] = ask({ ask: "tags", library: homeId, scope: "all" });
    expect(river?.color).toMatchObject({ value: "#445566", base: { version: coloured } });
    expect(sea?.color).toMatchObject({ value: "#112233", base: { version: served(1) } });
    const [old] = ask({ ask: "tags", library: homeId, scope: "trash" });
    expect(old?.color).toMatchObject({ value: null, base: { version: null } });
  });
});

function homeRecord(tx: Tx): LocalRecord {
  tx.run(
    "insert into record(library, uid, kind) values(?, ?, 'library') on conflict do nothing",
    home,
    bytes(homeId),
  );
  return tx.one<{ id: LocalRecord }>("select id from record where uid = ?", bytes(homeId))
    ?.id as LocalRecord;
}

describe("what is kept for the user", () => {
  const kept = () => ask({ ask: "kept" });

  test("has each edit that waits for a decision, beside the value of the server", () => {
    let title = "";
    write((tx) => {
      const item = entry(tx, 1, { title: "Theirs" });
      cells(tx, item, { purged: false, title: "Theirs" });
      const states = ["refused", "aside", "expired", "waiting", "applied"] as const;
      for (const state of states) {
        const made = own(tx, item, state === "refused" ? "title" : `tag:${state}`, true);
        title ||= made.id;
        step(tx, made.seq, state);
      }
      step(tx, own(tx, record(tx, home, 2), "purged", false, { creation: true }).seq, "aside");
      step(tx, own(tx, record(tx, home, 3), "title", "Gone").seq, "refused");
      step(tx, own(tx, homeRecord(tx), "color:sea", "#112233").seq, "refused");
    });
    const { edits: found, files } = kept();
    expect(files).toEqual([]);
    expect(found[0]).toEqual({
      id: title,
      library: homeId,
      record: recordId(1),
      command: { id: title, value: true },
      why: "conflict",
      server: {
        text: "here",
        value: "Theirs",
        base: { version: served(2) },
        from: "server",
        kept: [title],
      },
      entry: { kind: "item", title: "Theirs", parent: null },
      made: today,
      before: [],
      second: null,
      known: [found[0]?.server, null],
      wentAgain: false,
      nowUnknown: false,
      purging: false,
    });
    expect(found.map(({ why }) => why)).toEqual([
      "conflict",
      "500",
      "expired",
      "500",
      "conflict",
      "conflict",
    ]);
    expect(found.slice(3).map(({ record: of, server }) => [of, server])).toEqual([
      [recordId(2), null],
      [recordId(3), null],
      [homeId, expect.objectContaining({ value: null, base: { version: null } })],
    ]);
    expect(found.slice(3).map(({ entry: named }) => named)).toEqual([null, null, null]);
  });

  test("knows the value of the server apart from a change of this device that waits", () => {
    write((tx) => {
      const item = entry(tx, 1, { title: "Theirs" });
      cells(tx, item, { purged: false, title: "Theirs" });
      step(tx, own(tx, item, "title", "Refused").seq, "refused");
      own(tx, item, "title", "Waits");
    });
    const [edit] = kept().edits;
    const valueOf = (cell: Cell<unknown> | null | undefined) =>
      cell?.text === "here" ? [cell.value, cell.from] : cell;
    expect([edit?.server, ...(edit?.known ?? [])].map(valueOf)).toEqual([
      ["Waits", "own"],
      ["Theirs", "server"],
      null,
    ]);
  });

  test("has one change for the texts of a note that were written on one another", () => {
    const text = (tx: Tx, note: LocalRecord, words: string, on: CommandId | null = null) => {
      const made = own(tx, note, "text", words, { base: on });
      step(tx, made.seq, "refused");
      return made.id;
    };
    const made: CommandId[] = [];
    write((tx) => {
      const [note, other] = [entry(tx, 1, { kind: "note" }), entry(tx, 2, { kind: "note" })];
      const item = entry(tx, 3);
      const first = text(tx, note, "one");
      const second = text(tx, note, "two", first);
      const latest = text(tx, note, "three", second);
      const editor = text(tx, note, "another editor", served(1));
      const apart = text(tx, other, "another note", served(2));
      const title = own(tx, item, "title", "A");
      step(tx, title.seq, "refused");
      const again = own(tx, item, "title", "Ab", { base: title.id });
      step(tx, again.seq, "refused");
      made.push(first, second, latest, editor, apart, title.id, again.id);
    });
    const [first, second, latest, editor, apart, title, again] = made;
    expect(kept().edits.map(({ id, before }) => [id, before])).toEqual([
      [
        latest,
        [
          { id: second, text: "two" },
          { id: first, text: "one" },
        ],
      ],
      [editor, []],
      [apart, []],
      [title, []],
      [again, []],
    ]);
    expect(ask({ ask: "state" }).undecided).toBe(5);
    const answer = ask({ ask: "record", library: homeId, record: recordId(1) });
    expect(answer?.kind === "note" && answer.cells.text).toMatchObject({ kept: [latest, editor] });
  });

  test("has the refused creation of a note beside the text that was written after it", () => {
    write((tx) => {
      const note = record(tx, home, 1, "note");
      const born = own(tx, note, "purged", false, { creation: true });
      step(tx, born.seq, "refused");
      step(tx, own(tx, note, "text", "one", { base: born.id }).seq, "refused");
    });
    expect(kept().edits.map(({ before }) => before)).toEqual([[], []]);
    expect(ask({ ask: "state" }).undecided).toBe(2);
  });

  test("says of such a change why the first text was refused, and not the later ones", () => {
    write((tx) => {
      const note = entry(tx, 1, { kind: "note" });
      const first = own(tx, note, "text", "one");
      step(tx, first.seq, "refused");
      const later = own(tx, note, "text", "two", { base: first.id });
      tx.run("update edit set state = 'refused', cause = 'device' where seq = ?", later.seq);
      const alone = own(tx, note, "text", "three", { base: served(1) });
      tx.run("update edit set state = 'refused', cause = 'device' where seq = ?", alone.seq);
    });
    expect(kept().edits.map(({ why }) => why)).toEqual(["conflict", "device"]);
  });

  test("names the entry of an edit and the entry above it", () => {
    write((tx) => {
      entry(tx, 4, { kind: "attachment", title: "Rivers.pdf" });
      const mark = entry(tx, 5, { kind: "annotation", parent: 4, title: "A quote" });
      step(tx, own(tx, mark, "comment", "Mine").seq, "refused");
    });
    expect(kept().edits.map(({ entry: named }) => named)).toEqual([
      { kind: "annotation", title: "A quote", parent: recordId(4) },
    ]);
  });

  test("has every edit and file of a lost library that the server has not taken", () => {
    write((tx) => {
      const team = group(tx);
      const item = record(tx, team);
      own(tx, item, "title", "Waiting", { library: team });
      step(tx, own(tx, item, "date", "Aside", { library: team }).seq, "aside");
      step(tx, own(tx, item, "url", "Refused", { library: team }).seq, "refused");
      step(tx, own(tx, item, "DOI", "Applied", { library: team }).seq, "applied");
      upload(tx, team, 1, "waiting");
      tx.run("update library set state = 'lost' where id = ?", team);
      own(tx, record(tx, home), "title", "Still on its way");
      upload(tx, home, 1, "waiting");
      upload(tx, home, 2, "stopped");
    });
    const { edits: found, files } = kept();
    expect(
      found.map(({ library: of, why, server, entry: named }) => [of, why, server, named]),
    ).toEqual([
      [groupId, "lost", null, null],
      [groupId, "lost", null, null],
      [groupId, "conflict", null, null],
    ]);
    expect(files).toEqual([
      expect.objectContaining({ library: groupId, attachment: recordId(1), why: "lost" }),
      { upload: 3, library: homeId, attachment: recordId(2), filename: "a.pdf", why: "denied" },
    ]);
  });
});

type UploadState = "waiting" | "posting" | "commanded" | "text" | "stopped";

function upload(
  tx: Tx,
  at: LocalLibrary,
  n: number,
  state: UploadState,
  became: State = state === "text" ? "applied" : "waiting",
): void {
  const sha256 = new Uint8Array(32);
  tx.run("insert into file values(?, 1) on conflict do nothing", sha256);
  const attached = state === "commanded" || state === "text";
  const file = record(tx, at, n, "attachment");
  const by = attached ? own(tx, file, "file", {}, { library: at }) : null;
  if (by !== null && became !== "waiting") {
    step(tx, by.seq, became);
  }
  tx.run(
    `insert into upload(uid, library, attachment, sha256, filename, content_type, state, ticket, edit,
      first, cause) values(randomblob(16), ?, ?, ?, 'a.pdf', 'application/pdf', ?, ?, ?, ?, ?)`,
    at,
    file,
    sha256,
    state,
    state === "posting" ? new Uint8Array(16) : null,
    by === null ? null : bytes(by.id),
    by === null ? null : today,
    state === "stopped" ? "denied" : null,
  );
}

describe("the state", () => {
  const state = (given: Partial<Around> = {}) => ask({ ask: "state" }, given);

  test("passes on what the owner knows, and the session", () => {
    expect(state({ online: false, tooOld: true })).toEqual({
      stored: true,
      persistent: true,
      online: false,
      tooOld: true,
      diskFull: false,
      stayed: false,
      listed: null,
      session: "none",
      clockWrong: false,
      waiting: 0,
      undecided: 0,
      files: 0,
      saved: true,
      keeping: { added: true, changes: 0 },
      oldest: null,
      halted: [],
    });
    write((tx) => {
      tx.run("insert into meta values('session', '{\"state\":\"ended\"}')");
      tx.run("update library set state = 'halted'");
    });
    expect(state()).toMatchObject({ session: "ended", halted: [homeId] });
  });

  test.each<[string, (tx: Tx) => void, object]>([
    ["a waiting edit", (tx) => own(tx, entry(tx, 1), "title", "A"), { waiting: 1 }],
    [
      "a refused edit",
      (tx) => step(tx, own(tx, entry(tx, 1), "title", "A").seq, "refused"),
      { undecided: 1 },
    ],
    [
      "an edit put aside",
      (tx) => step(tx, own(tx, entry(tx, 1), "title", "A").seq, "aside"),
      { undecided: 1 },
    ],
    [
      "an expired edit",
      (tx) => step(tx, own(tx, entry(tx, 1), "title", "A").seq, "expired"),
      { undecided: 1 },
    ],
    [
      "a waiting edit in a lost library",
      (tx) => {
        own(tx, entry(tx, 1), "title", "A");
        tx.run("update library set shown = null, state = 'lost'");
      },
      { undecided: 1 },
    ],
    ["a file that waits", (tx) => upload(tx, home, 1, "waiting"), { files: 1 }],
    ["a file that is sent", (tx) => upload(tx, home, 1, "posting"), { files: 1 }],
    ["a file that is not attached yet", (tx) => upload(tx, home, 1, "commanded"), { files: 1 }],
    ["a file that stopped", (tx) => upload(tx, home, 1, "stopped"), { undecided: 1 }],
  ])("without a stored copy, %s is not saved", (_, work, counts) => {
    write(work);
    const none = { waiting: 0, undecided: 0, files: 0 };
    expect(state({ stored: false })).toMatchObject({ ...none, ...counts, saved: false });
    expect(state()).toMatchObject({ ...none, ...counts, saved: true });
  });

  test("without a stored copy, all is saved once the server has it", () => {
    write((tx) => {
      const item = entry(tx, 1);
      step(tx, own(tx, item, "title", "A").seq, "applied");
      const refused = own(tx, item, "date", "A");
      step(tx, refused.seq, "refused");
      step(tx, refused.seq, "dismissed");
      upload(tx, home, 1, "text");
    });
    expect(state({ stored: false })).toMatchObject({ saved: true, undecided: 0, files: 0 });
  });

  test("warns 14 days before the oldest edit without an outcome ends", () => {
    let first = "";
    write((tx) => {
      const item = entry(tx, 1);
      own(tx, item, "date", "A", { time: today - 2 * day });
      const aside = own(tx, item, "title", "A", { time: today - 60 * day });
      first = aside.id;
      step(tx, aside.seq, "aside");
      step(tx, own(tx, item, "url", "A", { time: today - 80 * day }).seq, "refused");
    });
    expect(state().oldest).toEqual({ edit: first, daysLeft: 30, soon: false });
    const on = (days: number) => state({ now: (today + days * day) as DeviceMs }).oldest;
    expect(on(15)).toMatchObject({ daysLeft: 15, soon: false });
    expect(on(16)).toMatchObject({ daysLeft: 14, soon: true });
  });

  test("measures the age on the clock of each server's library", () => {
    let old = "";
    write((tx) => {
      const team = group(tx);
      tx.run("update library set skew = ? where id = ?", 10 * day, team);
      own(tx, entry(tx, 1), "title", "A", { time: today - 5 * day });
      old = own(tx, record(tx, team), "title", "A", { library: team, time: today - day }).id;
    });
    expect(state().oldest).toEqual({ edit: old, daysLeft: 79, soon: false });
    write((tx) => {
      tx.run("update library set state = 'lost' where kind = 'group'");
    });
    expect(state().oldest).toMatchObject({ daysLeft: 85 });
  });

  test("says that the clock is wrong while the server calls an edit early", () => {
    write((tx) => {
      const { seq } = own(tx, entry(tx, 1), "title", "A", { time: today + 3 * day });
      tx.run("update edit set sent = 1, due = ? where seq = ?", today + 2 * day, seq);
    });
    expect(state()).toMatchObject({ clockWrong: true, waiting: 1, oldest: { soon: false } });
    write((tx) => {
      step(tx, 1 as Seq, "applied");
    });
    expect(state().clockWrong).toBe(false);
  });
});

test("the libraries have their rights and the progress of a load", () => {
  write((tx) => {
    const team = group(tx);
    tx.run("update library set can_write_files = 0, skew = 7 where id = ?", team);
    tx.run(
      "insert into copy(library, epoch, reads, cursor, goal, bulk) values(?, 1, 1, 40, 90, 1)",
      team,
    );
  });
  const rows = () => ask({ ask: "libraries" });
  const read = { read: true, readFiles: true, records: true, files: true };
  const own = { ...read, settings: false, members: false, remove: false };
  expect(rows()).toEqual([
    {
      library: homeId,
      kind: "personal",
      group: null,
      state: "open",
      team: null,
      rights: { ...own, role: null },
      skew: 0,
      shown: true,
      whole: true,
      current: false,
      loading: null,
    },
    {
      library: groupId,
      kind: "group",
      group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24",
      state: "open",
      team: null,
      rights: { ...own, files: false, role: null },
      skew: 7,
      shown: false,
      whole: false,
      current: false,
      loading: { cursor: 40, goal: 90 },
    },
  ]);
  write((tx) => {
    tx.run(
      "insert into copy(library, epoch, reads, bulk) values(?, ?, 1, 0)",
      home,
      rankOf(tx, epochs[1]),
    );
    tx.run("update library set state = 'lost' where kind = 'group'");
  });
  expect(rows()).toMatchObject([
    { shown: true, whole: true, loading: { cursor: 0, goal: null } },
    { state: "lost", shown: false, loading: null, rights: { read: false, records: false } },
  ]);
});

test("a library is current once its copy holds every change up to the head that the server named", () => {
  const isCurrent = () => ask({ ask: "libraries" }, { listed: today as DeviceMs })[0]?.current;
  expect(ask({ ask: "libraries" })[0]?.current).toBe(false);
  expect(isCurrent()).toBe(true);
  write((tx) => {
    tx.run(
      "update library set head = (select cursor + 2 from copy where copy.library = library.id)",
    );
  });
  expect(isCurrent()).toBe(false);
  write((tx) => {
    tx.run("update copy set cursor = cursor + 2");
  });
  expect(isCurrent()).toBe(true);
});

test("a library is whole once the text of every note is on the device", () => {
  const isWhole = () => ask({ ask: "libraries" })[0]?.whole;
  write((tx) => {
    cells(tx, entry(tx, 1, { kind: "note" }), { text: "A text" });
  });
  expect(isWhole()).toBe(true);
  write((tx) => {
    tx.run("update cell set value = null where name = 'text'");
  });
  expect(isWhole()).toBe(false);
});

describe("a group", () => {
  const teamId = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24";
  const sent = (more: object = {}) => ({
    groupID: teamId,
    libraryID: groupId,
    ownerUserID: alice,
    version: 4,
    name: "Rivers",
    description: "What flows",
    url: "",
    libraryEditing: "admins",
    fileEditing: "none",
    ...more,
  });
  const stored = (role: string, groups: object[]) =>
    write((tx) => {
      group(tx);
      tx.run("update library set role = ? where kind = 'group'", role);
      tx.run("insert into meta values('groups', ?)", JSON.stringify(groups));
    });
  const shared = () => known(ask({ ask: "libraries" }).find(({ kind }) => kind === "group"));

  test("has the record that the server sent, and the rights of the role that the list named", () => {
    stored("owner", [sent()]);
    expect(shared()).toMatchObject({
      team: {
        group: teamId,
        library: groupId,
        version: 4,
        name: "Rivers",
        description: "What flows",
        libraryEditing: "admins",
        fileEditing: "none",
      },
      rights: { role: "owner", settings: true, members: true, remove: true, records: true },
    });
    write((tx) => tx.run("update library set role = 'admin' where kind = 'group'"));
    expect(shared().rights).toMatchObject({ role: "admin", settings: true, members: false });
    write((tx) => tx.run("update library set role = 'member' where kind = 'group'"));
    expect(shared().rights).toMatchObject({ role: "member", settings: false, members: false });
  });

  test("has its role before its record has arrived", () => {
    stored("admin", [sent({ libraryID: homeId })]);
    expect(shared()).toMatchObject({ team: null, rights: { role: "admin", settings: true } });
  });

  test("the account is the one that the list named", () => {
    expect(ask({ ask: "account" })).toBeNull();
    write((tx) => tx.run("insert into meta values('account', ?)", bytes(alice)));
    expect(ask({ ask: "account" })).toBe(alice);
  });
});

describe("what a user who leaves a library has not sent", () => {
  test("is counted for that library alone", () => {
    const ids: CommandId[] = [];
    write((tx) => {
      const team = group(tx);
      const [mine, theirs] = [record(tx, home), record(tx, team)];
      own(tx, mine, "title", "At home");
      const waiting = own(tx, theirs, "title", "Waiting", { library: team });
      const refused = own(tx, theirs, "url", "Refused", { library: team });
      step(tx, refused.seq, "refused");
      step(tx, own(tx, theirs, "DOI", "Applied", { library: team }).seq, "applied");
      upload(tx, home, 1, "waiting");
      upload(tx, team, 2, "waiting");
      ids.push(waiting.id, refused.id);
    });
    const found = ask({ ask: "losses", library: groupId });
    expect(found.edits).toEqual(ids);
    expect(found.files).toHaveLength(1);
    expect(ask({ ask: "losses", library: homeId })).toMatchObject({ edits: [expect.anything()] });
  });
});

describe("the annotations of a file", () => {
  const [me, other] = [alice, bob];
  const accountOf = (tx: Tx, uid: string) => {
    tx.run("insert or ignore into account(uid) values(?)", bytes(uid));
    return known(tx.one<{ id: number }>("select id from account where uid = ?", bytes(uid))).id;
  };
  const mark = (tx: Tx, n: number, by: string | null, values: Record<string, Json> = {}) => {
    const local = entry(tx, n, { kind: "annotation", parent: 1 });
    if (by !== null) {
      cells(tx, local, { purged: false, type: "highlight", ...values });
      const account = accountOf(tx, by);
      tx.run("update entry set account = ? where record = ?", account, local);
      tx.run("update cell set account = ? where record = ?", account, local);
    }
    return local;
  };
  const annotations = () => ask({ ask: "annotations", library: homeId, attachment: recordId(1) });
  const listNames = (tx: Tx, account: UserId) =>
    learnLibraries(tx, {
      build: "0123456789abcdef",
      epoch: epochs[0],
      account,
      libraries: tx
        .all<{ uid: Uint8Array; kind: "personal" | "group"; team: Uint8Array | null }>(
          "select uid, kind, team from library",
        )
        .map(({ uid, kind, team }) => ({
          id: uuid<LibraryId>(uid),
          kind,
          group: team && uuid<GroupId>(team),
          role: "owner",
          head: 9 as ChangeNumber,
          write: true,
          files: true,
          write_files: true,
        })),
    });
  const shelfOf = (tx: Tx, by: string) => {
    tx.run(
      "insert into library(uid, kind, can_write, can_read_files, can_write_files) values(zeroblob(16), 'personal', 1, 1, 1)",
    );
    const personal = known(
      tx.one<{ id: LocalLibrary }>("select id from library where kind = 'personal'"),
    ).id;
    tx.run(
      `insert into entry(copy, record, kind, trashed, listed, account) values(?, 99, 'item', 0, 1, ?)`,
      show(tx, personal),
      accountOf(tx, by),
    );
  };

  test("come together, also the ones in the trash, and none of another file", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      mark(tx, 2, me, { comment: "A thought", color: "#112233" });
      mark(tx, 3, me, { trashed: true });
      entry(tx, 4, { kind: "attachment" });
      tx.run("update entry set parent = 4 where record = ?", mark(tx, 5, me));
    });
    const [first, second, ...more] = annotations();
    expect(more).toEqual([]);
    expect(first).toMatchObject({
      record: recordId(2),
      cells: {
        type: { value: "highlight", base: { version: served(2) } },
        comment: { value: "A thought", kept: [] },
        position: { value: null, base: { version: null } },
      },
      trashed: { value: null },
      by: me,
      waiting: false,
    });
    expect(first?.seen.map(([name]) => name).toSorted()).toEqual([
      "color",
      "comment",
      "purged",
      "type",
    ]);
    expect(second).toMatchObject({ record: recordId(3), trashed: { value: true } });
  });

  test("show the waiting change above the value of the server, and name a refused one", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      const local = mark(tx, 2, me, { comment: "Before", color: "#112233" });
      own(tx, local, "comment", "After");
      step(tx, own(tx, local, "color", "#445566").seq, "refused");
    });
    expect(annotations()).toMatchObject([
      {
        cells: {
          comment: { value: "After", from: "own", kept: [] },
          color: { value: "#112233", from: "server", kept: [expect.any(String)] },
        },
        waiting: true,
      },
    ]);
  });

  test("tell which are the user's own, by the account that the list of the libraries names", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      mark(tx, 2, other);
      mark(tx, 3, me);
      mark(tx, 4, null);
      tx.run("update library set kind = 'group', team = zeroblob(16)");
    });
    const mine = () => annotations().map((row) => row.mine);
    expect(mine()).toEqual([false, false, true]);
    write((tx) => listNames(tx, me));
    expect(mine()).toEqual([false, true, true]);
  });

  test("take the account that the list names and not the guess", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      mark(tx, 2, other);
      mark(tx, 3, me);
      tx.run("update library set kind = 'group', team = zeroblob(16)");
      shelfOf(tx, other);
    });
    const mine = () => annotations().map((row) => row.mine);
    expect(mine()).toEqual([true, false]);
    write((tx) => listNames(tx, "6e0d2b7a-4c95-4f13-8a67-3d1f9b5c7e20" as UserId));
    expect(mine()).toEqual([false, false]);
    write((tx) => listNames(tx, me));
    expect(mine()).toEqual([false, true]);
  });

  test("tell which are the user's own, by a record of the personal library", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      mark(tx, 2, other);
      mark(tx, 3, me);
      mark(tx, 4, null);
    });
    const mine = () => annotations().map((row) => row.mine);
    write((tx) => tx.run("update library set kind = 'group', team = zeroblob(16)"));
    expect(mine()).toEqual([false, false, true]);
    write((tx) => shelfOf(tx, me));
    expect(mine()).toEqual([false, true, true]);
  });

  test("tell it in a group by an edit of this device that the server has", () => {
    write((tx) => {
      entry(tx, 1, { kind: "attachment" });
      mark(tx, 2, other);
      const local = mark(tx, 3, me);
      const { seq } = own(tx, local, "comment", "Mine");
      step(tx, seq, "applied");
      tx.run(
        "update cell set version = (select id from edit where seq = ?) where record = ?",
        seq,
        local,
      );
      tx.run("update library set kind = 'group', team = zeroblob(16)");
    });
    expect(annotations().map((row) => row.mine)).toEqual([false, true]);
  });
});

describe("a question is asked again", () => {
  const questions: Partial<Record<Question["ask"], Question>> = {
    state: { ask: "state" },
    libraries: { ask: "libraries" },
    list: list(),
    ids: { ...list(), ask: "ids" },
    place: { ...list(), ask: "place", record: recordId(1) },
    cell: { ask: "cell", library: homeId, records: [], cell: "trashed" },
    family: { ask: "family", library: homeId, records: [] },
    record: { ask: "record", library: homeId, record: recordId(1) },
    annotations: { ask: "annotations", library: homeId, attachment: recordId(1) },
    collections: { ask: "collections", library: homeId },
    tags: { ask: "tags", library: homeId, scope: "all" },
    tagged: { ask: "tagged", library: homeId, tag: "ice" },
    chosen: { ...list(), ask: "chosen", records: [] },
    kept: { ask: "kept" },
    account: { ask: "account" },
    creation: { ask: "creation" },
    losses: { ask: "losses", library: homeId },
  };
  const asked = (changes: [LibraryId, "all" | RecordId[]][], state = false) => {
    const notice: Notice = { commit: 1, changes: new Map(changes), state };
    return Object.values(questions)
      .filter((question) => concerns(question, notice))
      .map((question) => question.ask);
  };

  test("when something that it reads has changed", () => {
    expect(asked([])).toEqual([]);
    expect(asked([], true)).toEqual([
      "state",
      "libraries",
      "kept",
      "account",
      "creation",
      "losses",
    ]);
    expect(asked([[homeId, [recordId(1)]]])).toEqual([
      "list",
      "ids",
      "place",
      "cell",
      "family",
      "record",
      "annotations",
      "collections",
      "tags",
      "tagged",
      "chosen",
      "kept",
      "losses",
    ]);
    expect(asked([[homeId, "all"]])).toEqual([
      "libraries",
      "list",
      "ids",
      "place",
      "cell",
      "family",
      "record",
      "annotations",
      "collections",
      "tags",
      "tagged",
      "chosen",
      "kept",
      "losses",
    ]);
    expect(asked([[groupId, "all"]])).toEqual(["libraries", "kept"]);
  });

  test("a record also when a child of it changed", () => {
    expect(asked([[homeId, [recordId(2)]]])).toContain("record");
  });
});

function chanceOf(seed: number) {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const pick = <T>(from: readonly T[]) => from[next(from.length)] as T;
  const some = <T>(from: readonly T[], most: number) => [
    ...new Set(Array.from({ length: next(most + 1) }, () => pick(from))),
  ];
  return { next, pick, some };
}

const words = ["river", "delta", "protein", "signal", "early", "ice", "model"];
const tagNames = ["to read", "ice", "old", "field"];

function seeded(tx: Tx, seed: number, items: number) {
  const { next, pick, some } = chanceOf(seed);
  const shelves = Array.from({ length: 8 }, (_, at) => {
    const title = pick(words);
    const parent = at > 2 ? 1000 + next(at) : undefined;
    const rest = { creators: "", year: null, added: null, tags: [] as string[], text: title };
    return { n: 1000 + at, parent, trashed: next(5) === 0, title, ...rest, file: "" };
  });
  for (const { n, parent, trashed, title } of shelves) {
    const text = trashed ? title : "";
    entry(tx, n, { kind: "collection", title, trashed, text, ...(parent && { parent }) });
  }
  const shown = (n: number | undefined): boolean => {
    const shelf = shelves.find((one) => one.n === n);
    return n === undefined || (shelf !== undefined && !shelf.trashed && shown(shelf.parent));
  };
  const rows = Array.from({ length: items }, (_, at) => {
    const tags = some(tagNames, 3);
    const inside = some(shelves, 2).map(({ n }) => n);
    const title = `${pick(words)} ${pick(words)}`;
    const text = [title, pick(words), ...tags].join("\n");
    const file = pick(words);
    const row = {
      n: at + 1,
      title,
      file,
      creators: pick(words),
      year: 1990 + next(20),
      added: `2026-01-${String(1 + next(28)).padStart(2, "0")}T00:00:00Z`,
      trashed: next(6) === 0,
      tags,
      inside,
      text,
    };
    const members = [
      ...tags.map((tag) => `tag:${tag}`),
      ...inside.map((n) => `collection:${recordId(n)}`),
    ];
    entry(tx, row.n, { ...row, members });
    entry(tx, 2000 + row.n, { kind: "attachment", parent: row.n, title: file });
    return row;
  });
  return { rows, shelves, shown };
}

test("a list and the tags equal a scan of every item", { timeout: 60_000 }, () => {
  let library = null as unknown as ReturnType<typeof seeded>;
  write((tx) => {
    library = seeded(tx, 1, 150);
  });
  const { rows, shelves, shown } = library;
  const { next, pick, some } = chanceOf(2);
  let found = 0;
  for (let round = 0; round < 300; round += 1) {
    const shelf = pick(shelves).n;
    const chosen = some(rows, 40).map(({ n }) => n);
    const [scope, inside] = pick<[Scope, (row: (typeof rows)[number]) => boolean]>([
      ["all", () => true],
      ["trash", () => true],
      ["unfiled", (row) => !row.inside.some(shown)],
      [{ collection: recordId(shelf) }, (row) => row.inside.includes(shelf)],
      [{ records: chosen.map((n) => recordId(2000 + n)) }, (row) => chosen.includes(row.n)],
    ]);
    const scoped = rows.filter((row) => row.trashed === (scope === "trash") && inside(row));
    const others = scope === "trash" ? shelves.filter(({ trashed }) => trashed) : [];
    const tags = some(tagNames, 2);
    const match = some(words, 2);
    const sort = pick(["title", "creators", "year", "added"] as const);
    const down = next(2) === 1;
    const expected = [...scoped, ...others]
      .filter((row) => tags.every((tag) => row.tags.includes(tag)))
      .filter((row) => match.every((word) => row.text.includes(word) || row.file === word))
      .sort((a, b) => {
        const way = down ? -1 : 1;
        const order = (x: string | number, y: string | number) => (x < y ? -1 : x > y ? 1 : 0);
        const key = (row: typeof a) => row[sort] ?? (sort === "year" ? -1 : "2099-01-01T00:00:00Z");
        const tie = order(a.title, b.title) || a.n - b.n;
        return way * order(key(a), key(b)) || (sort === "title" ? way * tie : tie);
      })
      .map(({ n }) => n);
    const question = list({ scope, tags, match: match.join(" "), sort, down, to: 1000 });
    expect(numbersOf(ask(question).rows), JSON.stringify(question)).toEqual(expected);
    found += expected.length;

    const counts = tagNames
      .map((tag) => [tag, scoped.filter((row) => row.tags.includes(tag)).length])
      .filter(([, items]) => items !== 0)
      .sort();
    const answered = ask({ ask: "tags", library: homeId, scope });
    expect(answered.map(({ tag, items }) => [tag, items])).toEqual(counts);
  }
  expect(found).toBeGreaterThan(3000);
});

describe("the plan of each statement", () => {
  const wide = (question: Question) => {
    driver = testDriver();
    db = openDb(driver, () => {});
    write((tx) => {
      home = library(tx);
      copy = show(tx, home);
      cells(tx, entry(tx, 1), { purged: false });
      own(tx, homeRecord(tx), "color:sea", "#112233");
      step(tx, 1 as Seq, "refused");
    });
    const before = new Set(driver.prepared);
    ask(question);
    const asked = [...driver.prepared].filter((sql) => !before.has(sql));
    expect(asked.length).toBeGreaterThan(0);
    return asked.flatMap((sql) => {
      const numbered = [...sql.matchAll(/\?(\d)/g)].map(([, number]) => Number(number));
      const parameters = Math.max(...numbered, numbered.length > 0 ? 0 : sql.split("?").length - 1);
      const nulls = Array.from({ length: parameters }, () => null);
      const steps = driver
        .prepare(`explain query plan ${sql}`)
        .all(nulls)
        .map(({ detail }) => String(detail));
      const whole = steps.filter(
        (step) =>
          /^SCAN |\(copy=\?( AND parent>\?)?\)|entry_(title|creators|year|added|alone)/.test(
            step,
          ) && !/^SCAN (\w+ VIRTUAL TABLE INDEX 1:|live|above|below)$/.test(step),
      );
      return whole.length > 0 && steps.includes(sorted) ? [...whole, sorted] : whole;
    });
  };
  const sorted = "USE TEMP B-TREE FOR ORDER BY";
  const byTitle = "SEARCH e USING COVERING INDEX entry_title (copy=? AND kind=? AND trashed=?)";
  const alone = "SEARCH e USING COVERING INDEX entry_alone (copy=? AND trashed=?)";
  const some = "SEARCH e USING INDEX entry_alone (copy=? AND trashed=?)";
  const everyOne = "SEARCH h USING PRIMARY KEY (copy=?)";
  const collections = "SEARCH e USING INDEX entry_title (copy=? AND kind=? AND trashed=?)";
  const byCreators = "SEARCH e USING COVERING INDEX entry_creators (copy=? AND trashed=?)";
  const byAdded = "SEARCH e USING COVERING INDEX entry_added (copy=? AND trashed=?)";
  const byYear = "SEARCH e USING COVERING INDEX entry_year (copy=? AND trashed=?)";
  const below = "SEARCH e USING COVERING INDEX entry_parent (copy=? AND parent>?)";
  const words = "SCAN search VIRTUAL TABLE INDEX 0:M1><";
  const openUploads = "SCAN u USING INDEX upload_open";
  const shelf = { collection: recordId(9) };
  const file = { records: [recordId(1)] };

  test.each<[string, Question, readonly string[]]>([
    ["the list by title", list(), [byTitle, alone]],
    ["the list by title, turned round", list({ down: true }), [byTitle, alone]],
    ["a part of its ids", { ...list(), ask: "ids" }, [byTitle, alone]],
    ["the trash", list({ scope: "trash" }), [byTitle, sorted]],
    ["the list by year", list({ sort: "year" }), [byYear, some, sorted]],
    ["a search", list({ match: "river delta" }), [byTitle, alone, below, below, words]],
    [
      "a search in the trash",
      list({ scope: "trash", match: "r" }),
      [byTitle, sorted, below, below, words],
    ],
    ["a collection", list({ scope: shelf }), [byTitle]],
    ["a collection by year", list({ scope: shelf, sort: "year" }), [byYear]],
    ["a tag by creators", list({ tags: ["ice"], sort: "creators" }), [byCreators]],
    ["found files by date", list({ scope: file, sort: "added" }), [byAdded, some, sorted]],
    ["the unfiled items", list({ scope: "unfiled" }), [collections, sorted, byTitle, alone]],
    [
      "one cell of many",
      { ask: "cell", library: homeId, records: [recordId(1)], cell: "trashed" },
      [],
    ],
    ["a family", { ask: "family", library: homeId, records: [recordId(1)] }, []],
    [
      "a record",
      { ask: "record", library: homeId, record: recordId(1) },
      ["SCAN l", everyOne, "SCAN l"],
    ],
    [
      "the annotations",
      { ask: "annotations", library: homeId, attachment: recordId(1) },
      ["SCAN l", "SEARCH h USING PRIMARY KEY (copy=?)", "SCAN l"],
    ],
    ["the collections", { ask: "collections", library: homeId }, [collections, sorted]],
    ["the tags", { ask: "tags", library: homeId, scope: "all" }, [byTitle]],
    ["the records of a tag", { ask: "tagged", library: homeId, tag: "ice" }, []],
    ["the picked records", { ...list(), ask: "chosen", records: [recordId(1)] }, [byTitle, alone]],
    ["what is kept", { ask: "kept" }, ["SCAN l", sorted, "SCAN u"]],
    ["the state", { ask: "state" }, ["SCAN l", openUploads, "SCAN l", sorted, "SCAN library"]],
    [
      "the libraries",
      { ask: "libraries" },
      ["SCAN l", "SEARCH t USING COVERING INDEX cell_missing (copy=?)"],
    ],
  ])("%s reads no more than it needs", (_, question, expected) => {
    expect(wide(question)).toEqual(expected);
  });
});
