import { expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import { epochs, group, groupId, library, recordId } from "../../test/rows.ts";
import { openDb } from "./db.ts";
import { bytes, localLibrary, localRecord, rankOf, uuid } from "./ids.ts";

const opened = () => openDb(testDriver(), () => {});

test("an id has 16 bytes in the database and comes back as it was", () => {
  const id = "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35";
  expect([...bytes(id)].slice(0, 7)).toEqual([0x01, 0xa2, 0x8d, 0xbf, 0x63, 0xa8, 0x74]);
  expect(bytes(id)).toHaveLength(16);
  expect(uuid(bytes(id))).toBe(id);
});

test("a record has one local id in each library", () => {
  const db = opened();
  const [first, again, other, elsewhere] = db.change((tx) => {
    const home = library(tx);
    return [
      localRecord(tx, home, recordId(1)),
      localRecord(tx, home, recordId(1)),
      localRecord(tx, home, recordId(2)),
      localRecord(tx, group(tx), recordId(1)),
    ];
  }).value;
  expect(again).toBe(first);
  expect(new Set([first, other, elsewhere]).size).toBe(3);
});

test("the kind of a record is learnt once", () => {
  const db = opened();
  db.change((tx) => {
    const home = library(tx);
    localRecord(tx, home, recordId(1));
    localRecord(tx, home, recordId(1), "note");
    localRecord(tx, home, recordId(1));
    localRecord(tx, home, recordId(1), "item");
  });
  expect(db.look((look) => look.all("select kind from record"))).toEqual([{ kind: "note" }]);
});

test("a library that is not known has no local id", () => {
  expect(opened().look((look) => localLibrary(look, groupId))).toBeUndefined();
});

test("a new epoch ranks above the known ones, and an old one keeps its rank", () => {
  const db = opened();
  const [first, second, late] = db.change((tx) => [
    rankOf(tx, epochs[0]),
    rankOf(tx, epochs[1]),
    rankOf(tx, epochs[0]),
  ]).value;
  expect(second).toBeGreaterThan(Number(first));
  expect(late).toBe(first);
});
