import { describe, expect, test } from "vitest";
import { Killed, testDriver } from "../../test/driver.ts";
import { group, library } from "../../test/rows.ts";
import type { Epoch, LibraryId, RecordId } from "../api/generated.ts";
import { type Committed, openDb, type Settled, type Tx } from "./db.ts";
import { type LocalLibrary, type LocalRecord, localLibrary, localRecord } from "./ids.ts";

const title = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;
const other = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c04" as RecordId;

const nothing = () => {};
const records = (db: ReturnType<typeof openDb>) =>
  db.look((look) => look.all<{ id: number }>("select id from record")).length;

describe("a change", () => {
  test("is there once it returns", () => {
    const db = openDb(testDriver(), nothing);
    const { value } = db.change((tx) => localRecord(tx, library(tx), title));
    expect(db.look((look) => look.one("select id, kind from record"))).toEqual({
      id: value,
      kind: null,
    });
  });

  test("leaves nothing when the work throws", () => {
    const db = openDb(testDriver(), nothing);
    const home = db.change(library).value;
    const failure = new Error("a rule");
    expect(() =>
      db.change((tx) => {
        localRecord(tx, home, title);
        throw failure;
      }),
    ).toThrow(failure);
    expect(records(db)).toBe(0);
    db.change((tx) => localRecord(tx, home, title));
    expect(records(db)).toBe(1);
  });

  test("leaves nothing when a constraint refuses a statement", () => {
    const db = openDb(testDriver(), nothing);
    const home = db.change(library).value;
    expect(() =>
      db.change((tx) => {
        localRecord(tx, home, title);
        tx.run("insert into record(library, uid) values(?, ?)", home, new Uint8Array(3));
      }),
    ).toThrow(/CHECK/);
    expect(records(db)).toBe(0);
    db.change((tx) => localRecord(tx, home, title));
    expect(records(db)).toBe(1);
  });

  test("leaves nothing when the projection throws", () => {
    const failure = new Error("the projection");
    const db = openDb(testDriver(), () => {
      throw failure;
    });
    const home = db.change(library).value;
    expect(() => db.change((tx) => tx.touch(localRecord(tx, home, title)))).toThrow(failure);
    expect(records(db)).toBe(0);
  });

  test("leaves nothing when it holds a promise", () => {
    const db = openDb(testDriver(), nothing);
    const home = db.change(library).value;
    const later = (tx: Tx): unknown => Promise.resolve(localRecord(tx, home, title));
    expect(() => db.change(later)).toThrow(TypeError);
    expect(records(db)).toBe(0);
  });

  test("does not begin inside another", () => {
    const db = openDb(testDriver(), nothing);
    const home = db.change(library).value;
    db.change((tx) => {
      localRecord(tx, home, title);
      expect(() => db.change(() => 1)).toThrow();
      localRecord(tx, home, other);
    });
    expect(records(db)).toBe(2);
  });

  test("cannot be used after its end", () => {
    const db = openDb(testDriver(), nothing);
    const kept: Tx[] = [];
    const home = db.change((tx) => {
      kept.push(tx);
      return library(tx);
    }).value;
    expect(() => kept[0]?.run("delete from record")).toThrow("ended");
    expect(() => kept[0]?.touch(1 as LocalRecord)).toThrow("ended");
    expect(() => localLibrary(kept[0] as Tx, "" as LibraryId)).toThrow("ended");
    expect(home).toBe(1);
  });
});

describe("a kill", () => {
  const work = (tx: Tx) => {
    const home = library(tx);
    localRecord(tx, home, title);
    localRecord(tx, home, other);
    return home;
  };

  test("at any statement leaves the whole change or nothing", () => {
    const seen = new Set<number>();
    for (let statement = 0; ; statement += 1) {
      const driver = testDriver();
      const db = openDb(driver, nothing);
      driver.killAfter(statement);
      let committed = true;
      try {
        db.change(work);
      } catch (failure) {
        expect(failure).toBeInstanceOf(Killed);
        committed = false;
      }
      const after = records(openDb(driver.reopen(), nothing));
      expect(after).toBe(committed ? 2 : 0);
      seen.add(after);
      if (committed) {
        break;
      }
    }
    expect(seen).toEqual(new Set([0, 2]));
  });
});

describe("a notice", () => {
  test("names the touched records by library, and counts the commits", () => {
    const db = openDb(testDriver(), nothing);
    const [home, shared] = db.change((tx) => [library(tx), group(tx)] as const).value;
    const { notice } = db.change((tx) => {
      tx.touch(localRecord(tx, home, title));
      tx.touch(localRecord(tx, home, title));
      tx.touch(localRecord(tx, shared, other));
    });
    expect([...notice.changes.values()]).toEqual([[title], [other]]);
    expect(notice.state).toBe(false);
    expect(db.change(() => null).notice.commit).toBe(notice.commit + 1);
    expect(db.commits).toBe(notice.commit + 1);
  });

  test("says all of a library when another copy is shown", () => {
    const db = openDb(testDriver(), nothing);
    const home = db.change(library).value;
    const { notice } = db.change((tx) => {
      tx.touch(localRecord(tx, home, title));
      tx.turn(home);
      tx.tell();
    });
    expect([...notice.changes.values()]).toEqual(["all"]);
    expect(notice.state).toBe(true);
  });

  test("does not count a change that failed", () => {
    const db = openDb(testDriver(), nothing);
    const before = db.commits;
    expect(() =>
      db.change(() => {
        throw new Error("a rule");
      }),
    ).toThrow();
    expect(db.commits).toBe(before);
  });
});

describe("a look", () => {
  test("knows the number of the last commit that changed a row", () => {
    const db = openDb(testDriver(), nothing);
    const seen = () => db.look((look) => look.commit);
    const home = db.change(library).value;
    expect(seen()).toBe(db.commits);
    const before = seen();
    expect(() =>
      db.change((tx) => {
        localRecord(tx, home, title);
        throw new Error("a rule");
      }),
    ).toThrow();
    expect(seen()).toBe(before);
    db.change(() => null);
    expect(seen()).toBe(before);
    db.change((tx) => localRecord(tx, home, title));
    expect(seen()).toBe(db.commits);
    db.change((tx) => tx.run("insert into search(rowid, text) values(1, 'silt')"));
    expect(seen()).toBe(db.commits);
    db.change((tx) => tx.run("delete from search where rowid = 1"));
    expect(seen()).toBe(db.commits);
  });

  test("keeps its number over a change that changed no row", () => {
    const db = openDb(testDriver(), nothing);
    const seen = () => db.look((look) => look.commit);
    const home = db.change(library).value;
    const before = seen();
    db.change(() => null);
    db.change((tx) => tx.run("delete from record where library = ? and uid = ?", home, null));
    db.change((tx) => tx.run("delete from search where rowid = 1"));
    db.change((tx) => tx.all("select id from record"));
    expect(db.commits).toBe(before + 4);
    expect(seen()).toBe(before);
  });

  test("does not run inside a change, whose rows are of no commit", () => {
    const db = openDb(testDriver(), nothing);
    expect(() => db.change(() => db.look(() => 1))).toThrow();
    db.change((tx) => {
      // @ts-expect-error the look of a change
      const settled: Settled = tx;
      expect(settled).toBe(tx);
    });
  });
});

test("the touched records are projected once, inside the change", () => {
  const calls: LocalRecord[][] = [];
  const db = openDb(testDriver(), (tx, touched) => {
    calls.push([...touched]);
    tx.run("update record set kind = 'item' where id = ?", [...touched][0] ?? null);
  });
  const home = db.change(library).value;
  const { value } = db.change((tx) => {
    const record = localRecord(tx, home, title);
    tx.touch(record);
    tx.touch(record);
    return record;
  });
  expect(calls).toEqual([[value]]);
  expect(db.look((look) => look.one("select kind from record"))).toEqual({ kind: "item" });
});

test("two databases have two lives, and one keeps its life", () => {
  const driver = testDriver();
  const { life } = openDb(driver, nothing);
  expect(life).toMatch(/^[0-9a-f]{32}$/);
  expect(openDb(driver.reopen(), nothing).life).toBe(life);
  expect(openDb(testDriver(), nothing).life).not.toBe(life);
});

test("the settings hold on each connection", () => {
  const driver = testDriver();
  openDb(driver, nothing);
  for (const [name, value] of [
    ["foreign_keys", 1],
    ["secure_delete", 1],
    ["synchronous", 2],
  ] as const) {
    expect(driver.prepare(`pragma ${name}`).all([])[0]?.[name]).toBe(value);
  }
});

test("a statement takes as many values as it has parameters", () => {
  const db = openDb(testDriver(), nothing);
  expect(() => db.look((look) => look.all("select ?1, ?2", 1))).toThrow(TypeError);
});

test("the first column of a list comes as numbers", () => {
  const db = openDb(testDriver(), nothing);
  const ids = db.look((look) =>
    look.numbers("select column1 from (values (3), (1), (2)) where column1 > ?", 1),
  );
  expect(ids).toEqual(Int32Array.of(3, 2));
});

test("what was not committed does not pass for it", () => {
  const db = openDb(testDriver(), nothing);
  const real: Committed<number> = db.change(() => 7);
  expect(real.value).toBe(7);
  // @ts-expect-error a plain value
  const plain: Committed<number> = 7;
  // @ts-expect-error an object of the same shape
  const shaped: Committed<number> = { value: 7, notice: real.notice };
  // @ts-expect-error a committed one with another value
  const changed: Committed<number> = { ...real, value: 8 };
  // @ts-expect-error a value from a read
  const read: Committed<number> = db.look(() => 7);
  expect([plain, shaped, changed, read]).toHaveLength(4);
});

test("the work of a change is no promise", () => {
  const db = openDb(testDriver(), nothing);
  // @ts-expect-error an asynchronous function
  expect(() => db.change(async () => 7)).toThrow(TypeError);
  // @ts-expect-error a read cannot write
  expect(() => db.look((look) => look.run("delete from record"))).toThrow(TypeError);
});

test("ids of different things do not mix", () => {
  const db = openDb(testDriver(), nothing);
  const home: LocalLibrary = db.change(library).value;
  // @ts-expect-error a library is no record
  const record: LocalRecord = home;
  // @ts-expect-error an epoch is no library
  expect(db.look((look) => localLibrary(look, "" as Epoch))).toBeUndefined();
  expect(record).toBe(home);
});
