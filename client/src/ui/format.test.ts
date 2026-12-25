import { expect, test } from "vitest";
import { dayOf, sizeOf, whenOf } from "./format.ts";

test("a day and a size are short", () => {
  expect(dayOf("2026-03-04T12:00:00.000Z")).toBe("2026-03-04");
  expect(dayOf("not a day")).toBe("");
  expect([0, 7, 1_500, 482_113, 4_294_967_295].map(sizeOf)).toEqual([
    "0 B",
    "7 B",
    "1.5 kB",
    "482 kB",
    "4.3 GB",
  ]);
});

test("the time of a change is a day and a minute", () => {
  expect(whenOf(new Date(2026, 11, 24, 9, 5).getTime())).toBe("2026-12-24 09:05");
  expect(whenOf(Number.NaN)).toBe("");
});
