import { beforeEach, describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import { copy, group, library, record } from "../../test/rows.ts";
import type { Sha256 } from "../api/generated.ts";
import { type Db, openDb } from "./db.ts";
import {
  findUnneeded,
  forget,
  isHere,
  keepAdded,
  keeping,
  oldestOpened,
  type StoredBytes,
  store,
  unpin,
  use,
} from "./file.ts";

import { bytes, type LocalLibrary } from "./ids.ts";
import type { DeviceMs } from "./time.ts";

const digest = (n: number) => n.toString(16).padStart(64, "0") as Sha256;

let db: Db;
let home: LocalLibrary;

beforeEach(() => {
  db = openDb(testDriver(), () => {});
  home = db.change(library).value;
});

const open = (n: number, { file = n, size = 10, pinned = false, at = n, of = home } = {}) =>
  db.change((tx) =>
    use(tx, {
      library: of,
      attachment: record(tx, of, n, "attachment"),
      file: { sha256: digest(file), size } as StoredBytes,
      pinned,
      at: at as DeviceMs,
    }),
  );
const choose = (n: number, state = "waiting") =>
  db.change((tx) => {
    store(tx, { sha256: digest(n), size: 10 } as StoredBytes);
    tx.run(
      `insert into upload(uid, library, attachment, sha256, filename, content_type, state, cause)
       values(randomblob(16), ?, ?, ?, 'a', 'b', ?, ?)`,
      home,
      record(tx, home, n, "attachment"),
      bytes(digest(n)),
      state,
      state === "stopped" ? "denied" : null,
    );
  });
const unneeded = () => db.change((tx) => findUnneeded(tx)).value;
const has = (n: number) => db.look((look) => ({ is: isHere(look, digest(n)) })).is;
const oldest = (size: number) => db.look((look) => ({ is: oldestOpened(look, size) })).is;

describe("bytes that nothing needs", () => {
  test("are named until they are forgotten, and the needed ones never", () => {
    db.change((tx) => store(tx, { sha256: digest(1), size: 10 } as StoredBytes));
    open(2);
    open(3, { pinned: true });
    choose(4);
    choose(5, "stopped");
    expect(unneeded()).toEqual([digest(1)]);
    expect([1, 2, 3, 4, 5].map(has)).toEqual([true, true, true, true, true]);
    db.change((tx) => forget(tx, findUnneeded(tx)));
    expect(unneeded()).toEqual([]);
    expect([1, 2, 3, 4, 5].map(has)).toEqual([false, true, true, true, true]);
  });

  test("are those of an attachment that got another file, unless another one has them", () => {
    open(1, { file: 7 });
    open(2, { file: 7 });
    open(1, { file: 8 });
    expect(unneeded()).toEqual([]);
    open(2, { file: 8 });
    expect(unneeded()).toEqual([digest(7)]);
  });

  test("are those of an attachment that was purged, also when it is pinned", () => {
    open(1, { pinned: true });
    open(2, { pinned: true });
    db.change((tx) => {
      const shown = copy(tx, home);
      tx.run("update copy set goal = 0");
      tx.run("update library set shown = ?", shown);
      tx.run("insert into account values(1, zeroblob(16))");
      for (const [n, purged] of [
        [1, "true"],
        [2, "false"],
      ] as const) {
        const at = record(tx, home, n);
        tx.run(
          "insert into cell values(?, ?, 'purged', ?, zeroblob(16), 1, 1, null)",
          shown,
          at,
          purged,
        );
      }
    });
    expect(unneeded()).toEqual([digest(1)]);
    expect(has(2)).toBe(true);
  });
});

describe("a disk that is full", () => {
  test("gives up the opened files, the oldest first, and no more than it has to", () => {
    open(1, { at: 30 });
    open(2, { at: 10 });
    open(3, { at: 20 });
    expect(oldest(1)).toEqual([digest(2)]);
    expect(oldest(10)).toEqual([digest(2)]);
    expect(oldest(11)).toEqual([digest(2), digest(3)]);
    expect(oldest(1000)).toEqual([digest(2), digest(3), digest(1)]);
    open(2, { at: 40 });
    expect(oldest(1)).toEqual([digest(3)]);
  });

  test("keeps the pinned files and those on their way", () => {
    open(1, { pinned: true });
    open(1);
    open(2);
    choose(2);
    open(3, { file: 9 });
    const team = db.change(group).value;
    open(3, { file: 9, pinned: true, of: team });
    expect(oldest(1000)).toEqual([]);
    db.change((tx) => unpin(tx, home, record(tx, home, 1)));
    expect(oldest(1000)).toEqual([digest(1)]);
  });

  test("forgets what it gave up, and says so", () => {
    open(1);
    open(2);
    const { notice } = db.change((tx) => forget(tx, [digest(1)]));
    expect([...notice.changes.values()]).toEqual([[expect.stringMatching(/1$/)]]);
    expect([has(1), has(2)]).toEqual([false, true]);
    expect(unneeded()).toEqual([]);
  });
});

test("the setting of the device follows the last choice, and not one that knew an older state", () => {
  const now = () => db.look(keeping);
  const choose = (added: boolean, changes: number) =>
    db.change((tx) => keepAdded(tx, { added, changes })).value;
  expect(now()).toEqual({ added: true, changes: 0 });
  expect(choose(false, 0)).toEqual({ added: false, changes: 1 });
  expect(choose(true, 1)).toEqual({ added: true, changes: 2 });
  expect(choose(false, 0)).toEqual({ added: true, changes: 2 });
  expect(now()).toEqual({ added: true, changes: 2 });
});
