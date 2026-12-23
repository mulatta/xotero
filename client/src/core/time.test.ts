import { expect, test } from "vitest";
import type { CommandId, RecordId } from "../api/generated.ts";
import {
  type DeviceMs,
  daysLeft,
  mint,
  type ServerMs,
  type Skew,
  serverTime,
  skewFrom,
  timeOf,
} from "./time.ts";

const DAY = 86_400_000;
const noon = Date.UTC(2026, 1, 28, 12, 0, 0);
const device = (ms: number) => ms as DeviceMs;
const server = (ms: number) => ms as ServerMs;
const random = Uint8Array.from([0xff, 0x01, 0xff, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]);

test("an id is a UUIDv7 of the time and the given chance", () => {
  const id = mint<RecordId>(server(0x01a28dbf63a8), random);
  expect(id).toBe("01a28dbf-63a8-7f01-bf03-040506070809");
  expect(mint(server(5), new Uint8Array(10))).toBe("00000000-0005-7000-8000-000000000000");
});

test("an id is not made from too little chance", () => {
  expect(() => mint(server(noon), new Uint8Array(9))).toThrow(RangeError);
});

test("the time of an id is the time that made it", () => {
  expect(timeOf(mint<CommandId>(server(noon + 7), random))).toBe(noon + 7);
});

test("a clock that is three days off makes ids of the time of the server", () => {
  const ahead = noon + 3 * DAY;
  const skew = skewFrom("Sat, 28 Feb 2026 12:00:00 GMT", device(ahead), device(ahead + 200));
  const id = mint<CommandId>(serverTime(device(ahead + 60_000), skew as Skew), random);
  expect(Math.abs(timeOf(id) - (noon + 60_000))).toBeLessThanOrEqual(1000);
});

test("the difference of the clocks is taken at the middle of the call and of the second", () => {
  expect(skewFrom("Sat, 28 Feb 2026 12:00:00 GMT", device(noon + 100), device(noon + 301))).toBe(
    Math.round(500 - 200.5),
  );
});

test.each([
  0, 951_782_400_000, 1_709_164_799_000, 1_709_251_199_000, 1_709_251_200_000, 1_798_761_599_000,
  4_107_542_400_000,
])("the date of %i is read", (ms) => {
  const skew = skewFrom(new Date(ms).toUTCString(), device(ms + 500), device(ms + 500));
  expect(skew).toBe(0);
});

test.each([
  "",
  "yesterday",
  "2026-02-28T12:00:00Z",
  "Sat, 28 Foo 2026 12:00:00 GMT",
  "Sat, 28 Feb 2026 12:00:00 +0900",
])("no difference comes from the date '%s'", (date) => {
  expect(skewFrom(date, device(noon), device(noon))).toBeNull();
});

test("no difference comes from a call during which the clock went back", () => {
  expect(skewFrom("Sat, 28 Feb 2026 12:00:00 GMT", device(noon), device(noon - 1))).toBeNull();
});

test("an edit has 90 days, and none is left after them", () => {
  const id = mint<CommandId>(server(noon), random);
  const after = (ms: number) => daysLeft(id, server(noon + ms));
  expect(after(0)).toBe(90);
  expect(after(1)).toBe(89);
  expect(after(76 * DAY)).toBe(14);
  expect(after(90 * DAY - 1)).toBe(0);
  expect(after(200 * DAY)).toBe(0);
});
