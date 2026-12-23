import { expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import type { AccessToken, RefreshToken } from "../api/generated.ts";
import { openDb } from "./db.ts";
import { after401, keepSession, type Session, session } from "./session.ts";
import type { DeviceMs } from "./time.ts";

const live: Session = {
  state: "live",
  access: `xoa${"0".repeat(64)}` as AccessToken,
  refresh: `xor${"0".repeat(64)}` as RefreshToken,
  until: 1000 as DeviceMs,
};

test("the last session is kept across a new owner", () => {
  const driver = testDriver();
  const db = openDb(driver, () => {});
  expect(db.look(session)).toEqual({ state: "none" });
  expect(db.change((tx) => keepSession(tx, live)).notice.state).toBe(true);
  expect(openDb(driver.reopen(), () => {}).look(session)).toEqual(live);
});

test("a new session takes the place of the old one", () => {
  const db = openDb(testDriver(), () => {});
  db.change((tx) => keepSession(tx, live));
  db.change((tx) => keepSession(tx, { state: "ended" }));
  expect(db.look(session)).toEqual({ state: "ended" });
});

test.each([
  ["an order to delete", { code: "delete_copy" }, live, "erase"],
  ["an order to delete after the end", { code: "delete_copy" }, { state: "ended" }, "erase"],
  ["a live session", null, live, "refresh"],
  ["an ended session", null, { state: "ended" }, "login"],
  ["no session", null, { state: "none" }, "login"],
] as const)("a 401 with %s", (_, problem, kept, signal) => {
  expect(after401(problem, kept)).toBe(signal);
});
