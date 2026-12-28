/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import type { LibraryId } from "../../src/api/generated.ts";
import { openDb, type Row } from "../../src/core/db.ts";
import { bytes, type LocalLibrary, uuid } from "../../src/core/ids.ts";
import { answer } from "../../src/core/read.ts";
import { migrate, steps } from "../../src/core/schema.ts";
import type { DeviceMs } from "../../src/core/time.ts";
import { project } from "../../src/core/view.ts";
import { Killed, type TestDriver, testDriver } from "../driver.ts";
import { commandId, known, record, states } from "../rows.ts";
import { beforeCut, earlier as beforeSearch } from "./earlier.ts";
import { next } from "./next.ts";

const stored = import.meta.glob<string>("./*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});
const versions = Object.entries(stored).map(([path, sql]) => ({
  version: Number(path.slice(2, -4)),
  sql,
}));

const kept = [
  ["meta", "key"],
  ["epoch", "rank"],
  ["library", "id"],
  ["record", "id"],
  ["edit", "seq"],
  ["write", "record, cell, edit"],
  ["need", "edit, on_edit"],
  ["file", "sha256"],
  ["file_use", "library, attachment"],
  ["upload", "id"],
] as const;

function restored(sql: string): TestDriver {
  const driver = testDriver();
  driver.exec(sql);
  return driver;
}

const all = (driver: TestDriver, sql: string) => driver.prepare(sql).all([]);
const schemaOf = (driver: TestDriver) =>
  all(driver, "select type, name, tbl_name, sql from sqlite_schema order by type, name");
const rowsOf = (driver: TestDriver) =>
  Object.fromEntries(
    kept.map(([name, key]) => [name, all(driver, `select * from ${name} order by ${key}`)]),
  );
const without = (rows: Record<string, Row[]>) => ({
  ...rows,
  library: rows["library"]?.map(({ shown: _, ...row }) => row),
});

const newest = () => {
  const driver = testDriver();
  migrate(driver);
  return driver;
};

test("there is one stored database for each schema", () => {
  expect(versions.map(({ version }) => version).sort((a, b) => a - b)).toEqual(
    steps.map((_, index) => index + 1),
  );
});

describe.each(versions)("the stored database of schema $version", ({ version, sql }) => {
  test("has a row in each table, and an edit and a file in each state", () => {
    const driver = restored(sql);
    expect(all(driver, "pragma user_version")).toEqual([{ user_version: version }]);
    const tables = all(driver, "select name from sqlite_schema where type = 'table'");
    const empty = tables.filter(({ name }) => all(driver, `select 1 from ${name}`).length === 0);
    expect(empty).toEqual([]);
    const found = (table: string) =>
      all(driver, `select distinct state from ${table}`).map(({ state }) => state);
    expect(found("edit")).toEqual(expect.arrayContaining([...states]));
    expect(found("upload")).toHaveLength(6);
  });

  test("becomes the present schema and keeps the edits, their texts, the files and the ids", () => {
    const driver = restored(sql);
    const before = without(rowsOf(driver));
    const { life } = openDb(driver, project);
    expect(schemaOf(driver)).toEqual(schemaOf(newest()));
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(life).toBe("0123456789abcdef0123456789abcdef");
  });
});

describe("the step after the present schema", () => {
  const last = () => restored(known(versions.find(({ version }) => version === steps.length)).sql);
  const later = [...steps, next];

  test("keeps the edits, their texts, the files and the ids, and drops the copies", () => {
    const driver = last();
    const before = without(rowsOf(driver));
    migrate(driver, later);
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(all(driver, "select 1 from cell union all select 1 from copy")).toEqual([]);
  });

  test("shows the user the same kept texts and the same number of waiting edits", () => {
    const seen = (to: readonly string[]) => {
      const db = openDb(last(), project, to);
      const around = { stored: true, persistent: true, online: true, tooOld: false };
      const here = { ...around, diskFull: false, stayed: false, listed: null };
      const now = { ...here, now: 1_797_674_460_072 as DeviceMs };
      return db.look((look) => ({
        kept: answer(look, { ask: "kept" }, new Map(), now).edits.map(
          ({ server: _, entry: __, known: ___, ...edit }) => edit,
        ),
        waiting: answer(look, { ask: "state" }, new Map(), now).waiting,
      }));
    };
    expect(seen(later)).toEqual(seen(steps));
    expect(seen(later).kept.length).toBeGreaterThan(5);
  });
});

describe.each([
  ["before the index of the search", beforeSearch],
  ["before a copy knew that its last page ended before the head", beforeCut],
])("a copy that an earlier build of the first schema made %s", (_, tablesBefore) => {
  const earlier = () => {
    const driver = restored(known(versions.find(({ version }) => version === 1)).sql);
    driver.exec(tablesBefore);
    return driver;
  };
  const around = { stored: true, persistent: true, online: true, tooOld: false };
  const now = {
    ...around,
    diskFull: false,
    stayed: false,
    listed: null,
    now: 1_797_674_460_072 as DeviceMs,
  };

  test("gets the tables of this build, keeps what only the device has, and is loaded again", () => {
    const driver = earlier();
    const before = without(rowsOf(driver));
    openDb(driver, project);
    expect(schemaOf(driver)).toEqual(schemaOf(newest()));
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(all(driver, "select 1 from cell union all select 1 from copy")).toEqual([]);
    expect(all(driver, "select 1 from library where shown is not null")).toEqual([]);
    expect(all(driver, "pragma user_version")).toEqual([{ user_version: 1 }]);
  });

  test("answers a list and a search with no rows, and counts an edit that waits, until it is loaded", () => {
    const db = openDb(earlier(), project);
    const { uid, id } = known(
      db.look((look) => look.one<{ uid: Uint8Array; id: number }>("select uid, id from library")),
    );
    const list = (match: string) =>
      db.look((look) =>
        answer(
          look,
          {
            ask: "list",
            library: uuid<LibraryId>(uid),
            scope: "all",
            tags: [],
            match,
            sort: "title",
            down: false,
            from: 0,
            to: 9,
          },
          new Map(),
          now,
        ),
      );
    expect([list(""), list("river")]).toEqual([
      { total: 0, rows: [] },
      { total: 0, rows: [] },
    ]);
    const waiting = () => db.look((look) => answer(look, { ask: "state" }, new Map(), now).waiting);
    const before = waiting();
    db.change((tx) => {
      const item = record(tx, id as LocalLibrary, 77);
      tx.run(
        "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 1, '{}', ?, 'title', 'waiting')",
        bytes(commandId(77)),
        id,
        item,
      );
      tx.run("insert into write select max(seq), ?, 'title', '\"Saved\"' from edit", item);
      tx.touch(item);
    });
    expect(waiting()).toBe(before + 1);
  });

  test("shows the user the same kept texts and the same number of waiting edits", () => {
    const seen = (driver: TestDriver) =>
      openDb(driver, project).look((look) => ({
        kept: answer(look, { ask: "kept" }, new Map(), now).edits.map(
          ({ server: _, entry: __, ...edit }) => edit,
        ),
        waiting: answer(look, { ask: "state" }, new Map(), now).waiting,
      }));
    const last = restored(known(versions.find(({ version }) => version === 1)).sql);
    last.exec(
      "update library set shown = null; delete from cell; delete from entry; delete from member",
    );
    expect(seen(earlier())).toEqual(seen(last));
    expect(seen(earlier()).kept.length).toBeGreaterThan(5);
  });

  test("is the earlier copy or the new one after a kill at any statement", () => {
    const everything = (driver: TestDriver) =>
      JSON.stringify([schemaOf(driver), rowsOf(driver), all(driver, "select * from copy")]);
    const before = everything(earlier());
    const opened = earlier();
    migrate(opened);
    const after = everything(opened);
    const left: string[] = [];
    for (let isKilled = true; isKilled; ) {
      const driver = earlier();
      driver.killAfter(left.length);
      isKilled = false;
      try {
        migrate(driver);
      } catch (failure) {
        expect(failure).toBeInstanceOf(Killed);
        isKilled = true;
      }
      const found = everything(driver.reopen());
      expect([before, after]).toContain(found);
      left.push(found);
    }
    expect(left.length).toBeGreaterThan(10);
    expect([left[0], left.at(-1)]).toEqual([before, after]);
    expect(before).not.toBe(after);
  });
});
