/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import { openDb, type Row } from "../../src/core/db.ts";
import { answer } from "../../src/core/read.ts";
import { migrate, steps } from "../../src/core/schema.ts";
import type { DeviceMs } from "../../src/core/time.ts";
import { project } from "../../src/core/view.ts";
import { type TestDriver, testDriver } from "../driver.ts";
import { known, states } from "../rows.ts";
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
      const here = { ...around, diskFull: false, stayed: false };
      const now = { ...here, now: 1_797_674_460_072 as DeviceMs };
      return db.look((look) => ({
        kept: answer(look, { ask: "kept" }, new Map(), now).edits.map(
          ({ server: _, entry: __, ...edit }) => edit,
        ),
        waiting: answer(look, { ask: "state" }, new Map(), now).waiting,
      }));
    };
    expect(seen(later)).toEqual(seen(steps));
    expect(seen(later).kept.length).toBeGreaterThan(5);
  });
});
