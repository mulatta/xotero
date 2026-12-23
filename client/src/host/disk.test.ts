import { expect, test } from "vitest";
import { openDb } from "../core/db.ts";
import { isFull, take } from "./disk.ts";

const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("without a stored copy the database and the files are in memory", async () => {
  const place = await take(null);
  const db = openDb(place.driver, () => {});
  expect(db.life).toMatch(/^[0-9a-f]{32}$/);
  const { bytes } = place;
  const stored = await bytes.put(new Blob(["a", "bc"]));
  expect(stored).toEqual({ sha256: digest, size: 3 });
  expect(await (await bytes.get(stored.sha256))?.text()).toBe("abc");
  await bytes.drop(stored.sha256);
  expect(await bytes.get(stored.sha256)).toBe(null);
  place.release();
});

test("two databases in memory know nothing of each other", async () => {
  const [one, two] = [await take(null), await take(null)];
  expect(openDb(one.driver, () => {}).life).not.toBe(openDb(two.driver, () => {}).life);
});

test.each([
  ["a quota that is used up", new DOMException("", "QuotaExceededError"), true],
  ["a file that Firefox cannot open", new DOMException("", "UnknownError"), true],
  ["a file that another worker holds", new DOMException("", "NoModificationAllowedError"), false],
  ["a failed write of the database", { resultCode: 778 }, true],
  ["a full database", { resultCode: 13 }, true],
  ["a constraint", { resultCode: 19 }, false],
  ["another failure", new Error("no"), false],
  ["nothing", undefined, false],
])("%s tells whether the disk is full", (_, failure, full) => {
  expect(isFull(failure)).toBe(full);
});
