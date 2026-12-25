import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import {
  commandId,
  copy,
  epochs,
  group,
  known,
  library,
  record,
  recordId,
  step,
} from "../../test/rows.ts";
import type { ChangeNumber } from "../api/generated.ts";
import type { Json } from "./command.ts";
import { type Db, openDb, type Tx } from "./db.ts";
import {
  bytes,
  type CopyId,
  type EpochRank,
  type LocalLibrary,
  type LocalRecord,
  type Seq,
} from "./ids.ts";
import { type CellRow, finish, fold, project, shown, type WriteRow } from "./view.ts";

const rank = (n: number) => n as EpochRank;
const cell = (name: string, value: string | null, n: number): CellRow => ({
  name,
  value,
  version: commandId(n),
  number: n as ChangeNumber,
});
const waiting = (name: string, value: string, seq: number): WriteRow => ({
  edit: seq as Seq,
  id: commandId(100 + seq),
  cell: name,
  value,
  state: "waiting",
});
const applied = (
  name: string,
  value: string,
  seq: number,
  number: number | null,
  { at = 1, version = commandId(100 + seq) } = {},
): WriteRow => ({
  edit: seq as Seq,
  id: commandId(100 + seq),
  cell: name,
  value,
  state: "applied",
  rank: rank(at),
  number: number as ChangeNumber | null,
  version,
});

describe("a cell shows", () => {
  const title = (cells: CellRow[], writes: WriteRow[], at = 1) =>
    shown(cells, writes, rank(at)).get("title");

  test("the value of the copy, with its version as the base", () => {
    expect(title([cell("title", '"theirs"', 5)], [])).toEqual({
      value: '"theirs"',
      version: commandId(5),
      from: "server",
    });
  });

  test("no value while the text is on its way", () => {
    expect(title([cell("title", null, 5)], [])).toEqual({
      value: null,
      version: commandId(5),
      from: "server",
    });
  });

  test("the last waiting edit, with its id as the base", () => {
    const writes = [
      waiting("title", '"second"', 2),
      waiting("title", '"first"', 1),
      applied("title", '"before"', 3, 90),
    ];
    for (const cells of [[], [cell("title", '"theirs"', 50)]]) {
      expect(title(cells, writes)).toEqual({
        value: '"second"',
        version: commandId(102),
        from: "own",
      });
    }
  });

  test("an applied value until the copy holds its number", () => {
    const mine = [applied("title", '"mine"', 1, 7)];
    const values = [5, 6, 7, 8].map((n) => title([cell("title", '"theirs"', n)], mine)?.value);
    expect(values).toEqual(['"mine"', '"mine"', '"theirs"', '"theirs"']);
    expect(title([cell("date", '"2026"', 90)], mine)?.value).toBe('"mine"');
  });

  test("the applied value with the highest number", () => {
    const writes = [applied("title", '"new"', 1, 9), applied("title", '"old"', 2, 7)];
    expect(title([], writes)?.value).toBe('"new"');
    expect(title([], writes.toReversed())?.value).toBe('"new"');
  });

  test("the version of the outcome after an equal value", () => {
    const equal = applied("title", '"same"', 1, 7, { version: commandId(4) });
    expect(title([], [equal])).toEqual({
      value: '"same"',
      version: commandId(4),
      from: "own",
    });
  });

  test("nothing of an older epoch on a copy of a newer one", () => {
    const old = [applied("title", '"lost"', 1, 90, { at: 1 })];
    expect(title([cell("title", '"restored"', 3)], old, 2)?.value).toBe('"restored"');
    expect(title([], old, 2)).toBeUndefined();
  });

  test("an answer of the newer epoch on the older copy", () => {
    const writes = [
      applied("title", '"new"', 1, 3, { at: 2 }),
      applied("title", '"old"', 2, 90, { at: 1 }),
    ];
    expect(title([cell("title", '"theirs"', 95)], writes)?.value).toBe('"new"');
  });

  test("a value applied without a number until the copy has any", () => {
    const creation = [applied("title", '"mine"', 1, null)];
    expect(title([], creation)?.value).toBe('"mine"');
    expect(title([cell("title", '"theirs"', 1)], creation)?.value).toBe('"theirs"');
    expect(title([], [...creation, applied("title", '"later"', 2, 5)])?.value).toBe('"later"');
    expect(title([], creation, 2)).toBeUndefined();
  });

  test("nothing beside the purge of its record", () => {
    const cells = [cell("purged", "true", 9), cell("title", '"theirs"', 5)];
    const writes = [waiting("title", '"mine"', 1), applied("date", '"2026"', 2, 99)];
    expect([...shown(cells, writes, rank(1))]).toEqual([
      ["purged", { value: "true", version: commandId(9), from: "server" }],
    ]);
  });
});

test("a folded text has no accents and no capitals", () => {
  expect(["Éléphant", "İstanbul", "ÅNGSTRÖM", "한국어 연구", "ガラス", "straße"].map(fold)).toEqual(
    ["elephant", "istanbul", "angstrom", "한국어 연구", "ガラス", "straße"],
  );
});

interface Home {
  readonly db: Db;
  readonly home: LocalLibrary;
  readonly on: CopyId;
}

function opened(bulk = 0): Home {
  const db = openDb(testDriver(), project);
  return db.change((tx) => {
    const home = library(tx);
    const on = copy(tx, home, epochs[0], bulk);
    tx.run("insert into account(id, uid) values(7, ?)", bytes(recordId(700)));
    return { db, home, on };
  }).value;
}

function show(tx: Tx, on: CopyId): void {
  tx.run("update copy set goal = 0 where id = ?", on);
  tx.run("update library set shown = ?1 where id = (select library from copy where id = ?1)", on);
}

function put(
  tx: Tx,
  on: CopyId,
  at: LocalRecord,
  cells: { readonly [name: string]: Json },
  number = 5,
): void {
  for (const [name, value] of Object.entries(cells)) {
    tx.run(
      "insert or replace into cell values(?, ?, ?, ?, ?, ?, 7, ?)",
      on,
      at,
      name,
      value === null ? null : JSON.stringify(value),
      bytes(commandId(number)),
      number,
      name === "purged" ? "2026-12-19T10:00:01.482Z" : null,
    );
  }
  tx.touch(at);
}

function own(
  tx: Tx,
  home: LocalLibrary,
  n: number,
  at: LocalRecord,
  cells: { readonly [name: string]: Json },
): Seq {
  const names = Object.keys(cells);
  tx.run(
    "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 1000, '{}', ?, ?, 'waiting')",
    bytes(commandId(n)),
    home,
    at,
    names.length === 1 ? (names[0] ?? null) : null,
  );
  const { seq } = known(tx.one<{ seq: Seq }>("select max(seq) as seq from edit"));
  for (const name of names) {
    tx.run("insert into write values(?, ?, ?, ?)", seq, at, name, JSON.stringify(cells[name]));
  }
  tx.touch(at);
  return seq;
}

const entries = (db: Db, on: CopyId) =>
  db.look((look) =>
    look.all<{ [name: string]: unknown }>("select * from entry where copy = ? order by record", on),
  );
const titles = (db: Db, on: CopyId) => entries(db, on).map((row) => row["title"]);
const members = (db: Db, on: CopyId) =>
  db.look((look) =>
    look
      .all<{ name: string }>("select name from member where copy = ? order by name, record", on)
      .map(({ name }) => name),
  );
const found = (db: Db, on: CopyId) =>
  db.look((look) =>
    look
      .all<{ text: string }>("select text from search where copy = ? order by record", on)
      .map(({ text }) => text),
  );

const article = {
  purged: false,
  type: "article",
  title: "Über Flüsse",
  creators: [
    { role: "author", family: "Müller", given: "Ada" },
    { role: "author", name: "River Group" },
    { role: "editor", family: "Han" },
  ],
  date: "May 2024",
  publication: "Water",
  DOI: "10.1000/ABC",
  abstract: "Not searched",
  extra: "Not searched",
  "tag:to read": true,
  "tag:old": false,
  [`collection:${recordId(9)}`]: true,
  [`link:${recordId(8)}`]: true,
};

describe("the lists hold", () => {
  test("an item with its keys, its search text and its memberships", () => {
    const { db, home, on } = opened();
    const at = db.change((tx) => {
      const item = record(tx, home);
      put(tx, on, item, article);
      return item;
    }).value;
    expect(entries(db, on)).toEqual([
      {
        copy: on,
        record: at,
        kind: "item",
        parent: null,
        trashed: 0,
        type: "article",
        title: "Über Flüsse",
        creators: "Müller, River Group",
        year: 2024,
        title_key: "uber flusse",
        creators_key: "muller, river group",
        added: "2026-12-19T10:00:01.482Z",
        account: 7,
        listed: 1,
      },
    ]);
    expect(found(db, on)).toEqual([
      "uber flusse\nada muller\nriver group\nhan\nwater\nmay 2024\n10.1000/abc\nto read",
    ]);
    expect(members(db, on)).toEqual([
      `collection:${recordId(9)}`,
      `link:${recordId(8)}`,
      "tag:to read",
    ]);
  });

  test("the time of the creation with three digits, however many the server writes", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      ["2026-01-01T08:00:00Z", "2026-01-01T08:00:00.12Z", "2026-01-01T08:00:00.123Z"].forEach(
        (time, n) => {
          put(tx, on, record(tx, home, n + 1), { purged: false });
          tx.run("update cell set time = ? where record = ?", time, record(tx, home, n + 1));
          tx.touch(record(tx, home, n + 1));
        },
      );
    });
    expect(entries(db, on).map(({ added }) => added)).toEqual([
      "2026-01-01T08:00:00.000Z",
      "2026-01-01T08:00:00.120Z",
      "2026-01-01T08:00:00.123Z",
    ]);
  });

  test("three authors by the name of the first, and a book by its editor", () => {
    const { db, home, on } = opened();
    const people = (role: string, ...names: string[]) => names.map((family) => ({ role, family }));
    db.change((tx) => {
      const lists = [people("author", "Kim", "Lee", "Park"), people("editor", "Han"), []];
      lists.forEach((creators, n) => {
        put(tx, on, record(tx, home, n + 1), { purged: false, creators });
      });
    });
    expect(entries(db, on).map((row) => row["creators"])).toEqual(["Kim et al.", "Han", ""]);
  });

  test("a title for each kind of record", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      const rows: [string, { [name: string]: Json }][] = [
        ["item", {}],
        ["note", { text: "<h1>Methods &amp; <b>data</b></h1><p>We measured</p>" }],
        ["note", { text: null }],
        ["attachment", { title: "Full text", file: { filename: "a.pdf" } }],
        ["attachment", { file: { filename: "a.pdf" } }],
        ["annotation", { text: "marked\nwords", comment: "why" }],
        ["annotation", { text: "", comment: "why" }],
        ["collection", { name: "Rivers" }],
      ];
      rows.forEach(([kind, cells], n) => {
        put(tx, on, record(tx, home, n + 1, kind), { purged: false, ...cells });
      });
    });
    expect(titles(db, on)).toEqual([
      "",
      "Methods & data",
      "",
      "Full text",
      "a.pdf",
      "marked",
      "why",
      "Rivers",
    ]);
    expect(found(db, on)).toEqual([""]);
  });

  test("the parent of a record and whether it is in the trash", () => {
    const { db, home, on } = opened();
    const item = db.change((tx) => {
      const parent = record(tx, home);
      put(tx, on, parent, { purged: false });
      put(tx, on, record(tx, home, 2, "note"), { purged: false, parent: recordId(1) });
      put(tx, on, record(tx, home, 3, "note"), { purged: false, parent: null, trashed: true });
      return parent;
    }).value;
    expect(entries(db, on).map((row) => [row["parent"], row["trashed"]])).toEqual([
      [null, 0],
      [item, 0],
      [null, 1],
    ]);
  });

  test("no purged record, no colour of a tag and no kind that this build does not know", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      put(tx, on, record(tx, home, 1), { purged: true });
      put(tx, on, record(tx, home, 2, "library"), { "color:to read": "#ff0000" });
      put(tx, on, record(tx, home, 3, "poster"), { purged: false, title: "A poster" });
    });
    expect(entries(db, on)).toEqual([]);
    expect(found(db, on)).toEqual([]);
  });

  test("a waiting edit at once, and the value of the server after its refusal", () => {
    const { db, home, on } = opened();
    const { item, seqs } = db.change((tx) => {
      const item = record(tx, home);
      put(tx, on, item, { purged: false, title: "Theirs", "tag:a": true });
      const cells: [string, Json][] = [
        ["title", "Mine"],
        ["tag:a", false],
        ["tag:b", true],
      ];
      return {
        item,
        seqs: cells.map(([name, value], n) => own(tx, home, n + 1, item, { [name]: value })),
      };
    }).value;
    expect([titles(db, on), found(db, on), members(db, on)]).toEqual([
      ["Mine"],
      ["mine\nb"],
      ["tag:b"],
    ]);
    db.change((tx) => {
      for (const seq of seqs) {
        step(tx, seq, "refused");
      }
      tx.touch(item);
    });
    expect([titles(db, on), found(db, on), members(db, on)]).toEqual([
      ["Theirs"],
      ["theirs\na"],
      ["tag:a"],
    ]);
  });

  test("a record that waits to be created, until it waits to be purged", () => {
    const { db, home, on } = opened();
    const item = db.change((tx) => {
      const item = record(tx, home);
      own(tx, home, 1, item, { purged: false, title: "New" });
      own(tx, home, 2, item, { "tag:a": true });
      return item;
    }).value;
    expect(entries(db, on)).toMatchObject([{ title: "New", added: null, account: null }]);
    expect(members(db, on)).toEqual(["tag:a"]);
    db.change((tx) => own(tx, home, 3, item, { purged: true }));
    expect([entries(db, on), found(db, on), members(db, on)]).toEqual([[], [], []]);
  });

  test("no edit of a record that the copy lacks", () => {
    const { db, home, on } = opened();
    db.change((tx) => own(tx, home, 1, record(tx, home), { "tag:a": true }));
    expect([entries(db, on), members(db, on)]).toEqual([[], []]);
  });
});

describe("a touched record is projected", () => {
  test("on the shown copy and on the newest one, and on no other", () => {
    const { db, home, on } = opened();
    const later = db.change((tx) => {
      show(tx, on);
      const copies = [copy(tx, home, epochs[1]), copy(tx, home, epochs[1])];
      own(tx, home, 1, record(tx, home), { purged: false, title: "New" });
      return copies;
    }).value;
    expect([on, ...later].map((copy) => titles(db, copy))).toEqual([["New"], [], ["New"]]);
  });

  test("in its own library, and nowhere when the library is lost", () => {
    const { db, home, on } = opened();
    const { team, there } = db.change((tx) => {
      const team = group(tx);
      return { team, there: copy(tx, team) };
    }).value;
    db.change((tx) => {
      own(tx, home, 1, record(tx, home, 1), { purged: false, title: "Mine" });
      own(tx, team, 2, record(tx, team, 2), { purged: false, title: "Ours" });
    });
    expect([titles(db, on), titles(db, there)]).toEqual([["Mine"], ["Ours"]]);
    db.change((tx) => {
      tx.run("update library set state = 'lost' where id = ?", team);
      own(tx, team, 3, record(tx, team, 3), { purged: false, title: "Late" });
    });
    expect(titles(db, there)).toEqual(["Ours"]);
  });
});

describe("the end of a first load", () => {
  test("lists what the load left out, own edits included", () => {
    const lists = [0, 1].map((bulk) => {
      const { db, home, on } = opened(bulk);
      db.change((tx) => {
        put(tx, on, record(tx, home, 1), { ...article, [`link:${recordId(7)}`]: false });
        put(tx, on, record(tx, home, 2), { purged: false, title: "Two", "tag:a": true });
        own(tx, home, 1, record(tx, home, 2), { "tag:a": false });
        own(tx, home, 2, record(tx, home, 2), { "tag:b": true });
        own(tx, home, 3, record(tx, home, 3), { purged: false, title: "Three" });
      });
      if (bulk === 1) {
        expect(entries(db, on).map((row) => row["listed"])).toEqual([0, 0, 0]);
        expect(members(db, on)).toEqual([]);
        db.change((tx) => finish(tx, { id: on, rank: rank(1), bulk: true }));
      }
      expect(db.look((look) => look.one("select bulk from copy"))).toEqual({ bulk: 0 });
      return [entries(db, on), found(db, on), members(db, on)];
    });
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[0]?.[2]).toEqual(expect.arrayContaining(["tag:b", `link:${recordId(7)}`]));
  });
});
