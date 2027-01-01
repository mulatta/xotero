import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import { attacks, mulberry } from "../../test/hostile.ts";
import {
  commandId,
  copy,
  epochs,
  group,
  homeId,
  known,
  library,
  record,
  recordId,
  step,
  tokens,
} from "../../test/rows.ts";
import { type ChangeNumber, fields } from "../api/generated.ts";
import { clean, plainOf } from "../note/tree.ts";
import { fileOf } from "../reader/file.ts";
import type { Base, Json } from "./command.ts";
import { type Db, openDb, type Tx } from "./db.ts";
import type { StoredBytes } from "./file.ts";
import {
  bytes,
  type CopyId,
  type EpochRank,
  type LocalLibrary,
  type LocalRecord,
  type Seq,
} from "./ids.ts";
import type { Around, Orders } from "./question.ts";
import { answer } from "./read.ts";
import type { Scope } from "./scope.ts";
import type { DeviceMs, ServerMs } from "./time.ts";
import { choose, learnUpload, nextUpload, type UploadExchange } from "./upload.ts";
import {
  type CellRow,
  finish,
  fold,
  indexed,
  phrase,
  project,
  runs,
  shown,
  type WriteRow,
} from "./view.ts";

const rank = (n: number) => n as EpochRank;
const over = (epoch: number, taken = 0) => ({ rank: rank(epoch), taken: taken as Seq });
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
    shown(cells, writes, over(at)).get("title");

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
    expect([...shown(cells, writes, over(1))]).toEqual([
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
const found = (db: Db, on: CopyId) => db.look((look) => tokens(look, on).map(({ text }) => text));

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
  abstract: "Rain gauges",
  extra: "Printed twice",
  "tag:to read": true,
  "tag:old": false,
  [`collection:${recordId(9)}`]: true,
  [`link:${recordId(8)}`]: true,
};

describe("the words of a text", () => {
  test("are its distinct runs of letters between blanks, folded", () => {
    expect(runs("  Étude of\tthe\u00a0ÉTUDE\n\u3000한국어  of\u0000it\u180eall ")).toEqual([
      "etude",
      "of",
      "the",
      "한국어",
      "it",
      "all",
    ]);
    expect(runs(" \n ")).toEqual([]);
  });

  test("are stored as the three letters from each place of a run, and each letter once", () => {
    expect(indexed("Delta at a delta")).toBe("del elt lta ta a at t a d e l t a");
    expect(indexed("a🦆b🦆")).toBe("a🦆b 🦆b🦆 b🦆 🦆 a 🦆 b");
    expect(indexed("  ")).toBe("");
  });

  test("are asked for as one letter, the beginning of two, or the threes in a row", () => {
    expect(["d", "de", "del", "delta", 'a"b', "🦆b🦆x"].map(phrase)).toEqual([
      '"d"',
      '"de" *',
      '"del"',
      '"del elt lta"',
      '"a""b"',
      '"🦆b🦆 b🦆x"',
    ]);
  });
});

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
      indexed(
        "10.1000/abc rain gauges may 2024 printed twice water uber flusse ada muller river group han to read",
      ),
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
    expect(found(db, on)).toEqual(
      ["methods & data we measured", "full text a.pdf", "a.pdf"].map(indexed),
    );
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
      [indexed("mine b")],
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
      [indexed("theirs a")],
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

const around: Around = {
  now: 1_800_000_000_000 as DeviceMs,
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
};

const listed = (db: Db, match: string, scope: Scope = "all", orders: Orders = new Map()) =>
  db.look((look) => {
    const order = { library: homeId, scope, tags: [], match, sort: "title", down: false } as const;
    return answer(look, { ask: "list", ...order, from: 0, to: 60 }, orders, around).rows;
  });
const asked = (db: Db, match: string, scope: Scope = "all", orders: Orders = new Map()) =>
  listed(db, match, scope, orders).map(({ record }) => Number(record.slice(-12)));

describe("the search reads", () => {
  const texts = Object.entries(fields.item)
    .filter(([, form]) => form === "text")
    .map(([name]) => name);

  test("every text field of an item, its creators and its tags, and not its type", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      show(tx, on);
      const words = Object.fromEntries(texts.map((name) => [name, `Word${name} of it`]));
      put(tx, on, record(tx, home, 1), { ...article, ...words });
      put(tx, on, record(tx, home, 2), { purged: false, type: "book", title: "Another" });
    });
    expect(texts.length).toBeGreaterThan(20);
    expect(texts.filter((name) => asked(db, `word${name}`).join() !== "1")).toEqual([]);
    const names = ["müller ada", "river group", "han", "to read"];
    expect(names.map((word) => asked(db, word))).toEqual([[1], [1], [1], [1]]);
    const others = ["article", "book", "old", "author", "editor", "true", recordId(9).slice(0, 8)];
    expect(others.filter((word) => asked(db, word).length > 0)).toEqual([]);
  });

  test("the whole text of a note without its markup, below an item and alone", () => {
    const { db, home, on } = opened();
    const text = [
      "<h1>Plan for the spring survey</h1>",
      `<p>${"filler ".repeat(300)}</p>`,
      "<ul><li>the stilling <b>bas</b>in</li></ul>",
      '<p>a &amp; b&nbsp;c <img src="data:image/png;base64,QUJD" alt="shape"></p>',
    ].join("");
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      put(tx, on, record(tx, home, 2, "note"), { purged: false, parent: recordId(1), text });
      put(tx, on, record(tx, home, 3, "note"), {
        purged: false,
        text: "<p>Alone</p><p>a gauge</p>",
      });
    });
    const held = ["survey", "stilling", "basin", "&", "c"];
    expect(held.map((word) => asked(db, word))).toEqual([[1], [1], [1], [1], [1]]);
    expect(asked(db, "gauge")).toEqual([3]);
    const markup = ["&amp;", "nbsp", "<b>", "ul>", "base64", "png", "shape", "h1"];
    expect(markup.filter((word) => asked(db, word).length > 0)).toEqual([]);
  });

  test("the text of a note as its reader shows it, and nothing that the reader hides", () => {
    const { db, home, on } = opened();
    const text = [
      "<p>caf&eacute; still&#105;ng</p><style>phantom</style>",
      "<table><tr><td>red</td><td>wood</td></tr></table>",
      "<blockquote>pine</blockquote>cone<script>ghost()</script><!-- shade -->",
      "<p>sea<span>shore</span> &Omega;mega &copy;right</p>",
    ].join("");
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      put(tx, on, record(tx, home, 2, "note"), { purged: false, parent: recordId(1), text });
    });
    const shown = ["cafe", "café", "stilling", "red", "wood", "pine", "cone", "seashore"];
    expect(shown.filter((word) => asked(db, word).join() !== "1")).toEqual([]);
    expect(["ωmega", "©right"].filter((word) => asked(db, word).join() !== "1")).toEqual([]);
    const hidden = ["eacute", "#105", "phantom", "redwood", "pinecone", "ghost", "shade", "omega"];
    expect(hidden.filter((word) => asked(db, word).length > 0)).toEqual([]);
    expect(titles(db, on)).toEqual(["Rivers", "café stilling"]);
  });

  test("a picture in a note as a break between two words", () => {
    const { db, home, on } = opened();
    const picture = '<img data-attachment="00000000-0000-7000-8000-000000000001">';
    const text = `<p>Survey</p><p>red${picture}wood</p><p>sea<span>shore</span></p>`;
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      put(tx, on, record(tx, home, 2, "note"), { purged: false, parent: recordId(1), text });
    });
    expect(found(db, on)).toEqual([indexed("rivers"), indexed("survey red wood seashore")]);
    expect(["red wood", "red", "wood", "seashore"].map((word) => asked(db, word))).toEqual([
      [1],
      [1],
      [1],
      [1],
    ]);
    expect(["redwood", "dwo"].map((word) => asked(db, word))).toEqual([[], []]);
  });

  test("a picture on the first line of a note parts the words of the index, not of the title", () => {
    const { db, home, on } = opened();
    const picture = '<img data-attachment="00000000-0000-7000-8000-000000000001">';
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "reda" });
      put(tx, on, record(tx, home, 2, "note"), { purged: false, text: `<p>red${picture}wood</p>` });
    });
    expect(titles(db, on)).toEqual(["reda", "redwood"]);
    expect(asked(db, "")).toEqual([1, 2]);
    expect(["red wood", "redwood"].map((word) => asked(db, word))).toEqual([[2], []]);
  });

  test("a word with a soft hyphen, typed with it and without it", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      const text = "<p>the still&shy;ing basin</p>";
      put(tx, on, record(tx, home, 2, "note"), { purged: false, parent: recordId(1), text });
      put(tx, on, record(tx, home, 3), { purged: false, title: "Gauge\u00adwell" });
    });
    const words = ["stilling", "still\u00ading", "lli", "gaugewell", "gauge\u00adwell", "ewe"];
    expect(words.map((word) => asked(db, word))).toEqual([[1], [1], [1], [3], [3], [3]]);
  });

  test("a soft hyphen between the letters of a Hangul syllable, in the text and in the search", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "한글" });
      put(tx, on, record(tx, home, 2), { purged: false, title: "\u1112\u1161\u00ad\u11ab글" });
    });
    const words = ["한글", "\u1112\u1161\u11ab글", "\u1112\u1161\u00ad\u11ab글"];
    expect(words.map((word) => asked(db, word).toSorted())).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
  });

  test("a letter that the tokenizer folds and the client does not", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "\u017feed" });
      put(tx, on, record(tx, home, 2), { purged: false, title: "seed" });
      put(tx, on, record(tx, home, 3), { purged: false, title: "Rivers" });
    });
    const words = ["seed", "\u017feed", "\u017f", "s"];
    expect(words.map((word) => asked(db, word).toSorted())).toEqual([
      [1, 2],
      [1, 2],
      [1, 2, 3],
      [1, 2, 3],
    ]);
  });

  test("of each hostile note what its reader shows", () => {
    const { db, home, on } = opened();
    db.change((tx) => {
      attacks.forEach(({ html }, n) => {
        put(tx, on, record(tx, home, n + 1, "note"), { purged: false, text: html });
      });
    });
    const read = attacks.map(({ html }) => plainOf(clean(html).nodes));
    expect(found(db, on)).toEqual(read.map(indexed).filter((tokens) => tokens !== ""));
    const firstLines = read.map((text) => text.split("\n").find((line) => line.trim() !== ""));
    expect(titles(db, on)).toEqual(
      firstLines.map((line) => [...(line ?? "").trim()].slice(0, 120).join("")),
    );
  });

  test("the title and the name of a file, and neither its address nor its digest", () => {
    const { db, home, on } = opened();
    const file = { sha256: "ab".repeat(32), size: 9, filename: "scan-7.pdf", content_type: "x/y" };
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      put(tx, on, record(tx, home, 5), { purged: false, title: "Coasts" });
      const below = (n: number) => ({ purged: false, parent: recordId(n) });
      put(tx, on, record(tx, home, 2, "attachment"), { ...below(1), title: "Delta", file });
      const plan = { ...file, filename: "plan-9.pdf" };
      put(tx, on, record(tx, home, 3, "attachment"), { ...below(5), file: plan });
      const link = { title: "A page", url: "https://example.org/far" };
      put(tx, on, record(tx, home, 4, "attachment"), { purged: false, ...link });
    });
    const words = ["delta", "scan-7", "delta scan-7.pdf", "plan-9", "page"];
    expect(words.map((word) => asked(db, word))).toEqual([[1], [1], [1], [5], [4]]);
    expect(["abab", "x/y", "example.org"].filter((word) => asked(db, word).length > 0)).toEqual([]);
  });

  test("the name of a file that waits, in place of the name of the file before it", () => {
    const { db, home, on } = opened();
    const before = {
      sha256: "ab".repeat(32),
      size: 9,
      filename: "plan-9.pdf",
      content_type: "x/y",
    };
    const attachment = { purged: false, parent: recordId(1), title: "Delta sheet", file: before };
    db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Slow tides" });
      put(tx, on, record(tx, home, 2, "attachment"), attachment);
      choose(tx, {
        id: commandId(50),
        library: home,
        attachment: recordId(2),
        base: { version: commandId(5) } as Base,
        file: { sha256: "cd".repeat(32), size: 9 } as StoredBytes,
        filename: "scan-7.pdf",
        contentType: "x/y",
        kept: null,
      });
    });
    const words = ["scan-7", "delta scan-7", "plan-9"];
    const pane = () =>
      db.look((look) => {
        const question = { ask: "record", library: homeId, record: recordId(2) } as const;
        return fileOf(answer(look, question, new Map(), around))?.filename;
      });
    expect([pane(), ...words.map((word) => asked(db, word))]).toEqual(["scan-7.pdf", [1], [1], []]);
    db.change((tx) => {
      const now = 1_800_000_000_000 as ServerMs;
      const call = nextUpload(tx, null, now);
      expect(call).toMatchObject({ route: "askUpload" });
      const answer = {
        upload: "f0000000-0000-4000-8000-000000000001",
        form: { url: "https://bucket.example/files", fields: {} },
        expires: "2027-01-07T09:35:00Z",
      };
      const reply = { kind: "answer", answer, date: null };
      learnUpload(tx, { to: "askUpload", call, reply } as UploadExchange, now, new Uint8Array(16));
      put(tx, on, record(tx, home, 2, "attachment"), { title: "Estuary sheet" });
    });
    const posting = ["scan-7", "estuary scan-7", "plan-9", "delta"];
    expect([
      db.look((look) => look.one<{ state: string }>("select state from upload")?.state),
      pane(),
      ...posting.map((word) => asked(db, word)),
    ]).toEqual(["posting", "scan-7.pdf", [1], [1], [], []]);
    db.change((tx) => {
      tx.run("update upload set state = 'stopped', ticket = null, cause = 'file_missing'");
      tx.touch(record(tx, home, 2, "attachment"));
    });
    expect([pane(), ...words.map((word) => asked(db, word))]).toEqual(["plan-9.pdf", [], [], [1]]);
  });

  test("an annotation and a collection by their title, and only in the trash", () => {
    const { db, home, on } = opened();
    const set = (n: number, kind: string, cells: { [name: string]: Json }) =>
      db.change((tx) => put(tx, on, record(tx, home, n, kind), { purged: false, ...cells }));
    db.change((tx) => show(tx, on));
    set(1, "item", { title: "Rivers" });
    set(2, "attachment", { parent: recordId(1), title: "Delta.pdf" });
    const mark = { parent: recordId(2), text: "marked words\nmore", comment: "why so" };
    set(3, "annotation", mark);
    set(4, "collection", { name: "Shelf of maps" });
    const everywhere = (word: string) => [asked(db, word), asked(db, word, "trash")];
    expect(["marked", "why", "maps"].map(everywhere)).toEqual([
      [[], []],
      [[], []],
      [[], []],
    ]);
    set(2, "attachment", { parent: recordId(1), title: "Delta.pdf", trashed: true });
    expect(["delta", "marked", "why"].map(everywhere)).toEqual([
      [[], [2]],
      [[], []],
      [[], []],
    ]);
    set(3, "annotation", { ...mark, trashed: true });
    set(4, "collection", { name: "Shelf of maps", trashed: true });
    expect(["marked", "more", "why", "maps"].map(everywhere)).toEqual([
      [[], [3]],
      [[], []],
      [[], []],
      [[], [4]],
    ]);
  });

  test("the words of one change as one piece of the index, in whatever order the records come", () => {
    const { db, home, on } = opened();
    const pieces = () =>
      db.look((look) => look.one("select count(distinct segid) as pieces from search_idx"));
    db.change((tx) => {
      for (const n of [1, 2, 3, 4, 5]) {
        put(tx, on, record(tx, home, n), { purged: false, title: `Item ${n}` });
      }
    });
    expect(pieces()).toEqual({ pieces: 1 });
    db.change((tx) => {
      put(tx, on, record(tx, home, 4), { title: "Other" }, 6);
      put(tx, on, record(tx, home, 1), { title: "" }, 6);
      put(tx, on, record(tx, home, 5), { title: "Last" }, 6);
      put(tx, on, record(tx, home, 2), { purged: true }, 6);
      put(tx, on, record(tx, home, 3), { title: "Third" }, 6);
    });
    expect(pieces()).toEqual({ pieces: 2 });
    expect(found(db, on)).toEqual(["third", "other", "last"].map(indexed));
  });

  test("an own edit at once, a page when it arrives, and nothing of a purged record", () => {
    const { db, home, on } = opened();
    const { note, seq } = db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers", abstract: "Of gauges" });
      const note = record(tx, home, 2, "note");
      put(tx, on, note, { purged: false, parent: recordId(1), text: "<p>about silt</p>" });
      return { note, seq: own(tx, home, 1, record(tx, home, 1), { abstract: "Of weirs" }) };
    }).value;
    const words = ["gauges", "weirs", "silt", "sand"];
    const found = () => words.map((word) => asked(db, word));
    expect(found()).toEqual([[], [1], [1], []]);
    db.change((tx) => {
      step(tx, seq, "refused");
      put(tx, on, note, { text: "<p>about sand</p>" }, 6);
      tx.touch(record(tx, home, 1));
    });
    expect(found()).toEqual([[1], [], [], [1]]);
    db.change((tx) => put(tx, on, note, { purged: true }, 7));
    expect(found()).toEqual([[1], [], [], []]);
    db.change((tx) => put(tx, on, record(tx, home, 1), { purged: true }, 8));
    expect(found()).toEqual([[], [], [], []]);
  });
});

describe("a search with the orders that the owner keeps", () => {
  test("takes the order and the parents of the commit that it reads", () => {
    const { db, home, on } = opened();
    const orders: Orders = new Map();
    const kept = (match: string, scope: Scope = "all") => asked(db, match, scope, orders);
    const note = db.change((tx) => {
      show(tx, on);
      put(tx, on, record(tx, home, 1), { purged: false, title: "Rivers" });
      put(tx, on, record(tx, home, 2), { purged: false, title: "Coasts" });
      const note = record(tx, home, 3, "note");
      put(tx, on, note, { purged: false, parent: recordId(1), text: "<p>about silt</p>" });
      return note;
    }).value;
    expect(kept("silt")).toEqual([1]);
    db.change((tx) => put(tx, on, note, { parent: recordId(2), text: "<p>about weir</p>" }, 6));
    expect(kept("weir")).toEqual([2]);
    db.change((tx) => put(tx, on, record(tx, home, 4), { purged: false, title: "Weir gate" }, 7));
    expect(kept("gate")).toEqual([4]);
    db.change((tx) => put(tx, on, note, { trashed: true }, 8));
    expect(kept("about")).toEqual([]);
    expect(kept("about", "trash")).toEqual([3]);
    db.change((tx) => put(tx, on, note, { trashed: false, parent: null }, 9));
    expect(kept("abou")).toEqual([3]);
  });
});

describe.each([1, 2, 3, 4, 5, 6, 7, 8])("a search after random changes of seed %i", (seed) => {
  test("gives the rows of one commit, whichever orders the owner still keeps", () => {
    const chance = mulberry(seed);
    const below = (most: number) => Math.floor(chance() * most);
    const pick = <T>(from: readonly T[]) => from[below(from.length)] as T;
    const kinds = ["item", "item", "item", "note", "note", "note", "attachment", "attachment"];
    const words = ["silt", "weir", "gauge", "delta"];
    const scopes: Scope[] = ["all", "trash"];
    const questions = [...words, "silt weir", "gauge delta", "weir gauge"].flatMap((match) =>
      scopes.map((scope) => [match, scope] as const),
    );
    const { db, home, on } = opened();
    const held = (kind: string) => {
      const text = `${pick(words)} ${pick(words)}`;
      return kind === "note" ? { text: `<p>${text}</p>` } : { title: text };
    };
    const above = (kind: string) =>
      pick([null, ...[1, 2, 3, 4, 5, 6].slice(0, { item: 0, note: 3 }[kind] ?? 6).map(recordId)]);
    const change = (kind: string): { [name: string]: Json } =>
      pick([
        held(kind),
        { parent: above(kind) },
        { trashed: chance() < 0.5 },
        { purged: chance() < 0.3 },
      ]);
    db.change((tx) => {
      show(tx, on);
      kinds.forEach((kind, n) => {
        const cells = { purged: false, ...held(kind), parent: above(kind) };
        put(tx, on, record(tx, home, n + 1, kind), cells);
      });
    });
    const orders: Orders = new Map();
    const fresh = () => questions.map(([match, scope]) => JSON.stringify(listed(db, match, scope)));
    let since = [fresh()];
    for (let step = 0; step < 400; step += 1) {
      const roll = chance();
      if (roll < 0.45) {
        const n = below(kinds.length);
        const kind = kinds[n] as string;
        db.change((tx) => put(tx, on, record(tx, home, n + 1, kind), change(kind), 6 + step));
        since.push(fresh());
      } else if (roll < 0.5) {
        orders.clear();
        since = since.slice(-1);
      } else {
        const at = below(questions.length);
        const [match, scope] = questions[at] as (typeof questions)[number];
        const given = JSON.stringify(listed(db, match, scope, orders));
        expect(since.map((answers) => answers[at])).toContain(given);
        for (const oldest of [...orders.keys()].slice(0, -4)) {
          orders.delete(oldest);
        }
      }
    }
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
        db.change((tx) => finish(tx, { id: on, ...over(1), bulk: true }));
      }
      expect(db.look((look) => look.one("select bulk from copy"))).toEqual({ bulk: 0 });
      return [entries(db, on), found(db, on), members(db, on)];
    });
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[0]?.[2]).toEqual(expect.arrayContaining(["tag:b", `link:${recordId(7)}`]));
  });
});
