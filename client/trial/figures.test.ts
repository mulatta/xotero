import { expect, test } from "vitest";
import { figure } from "./figures.ts";

test("a figure gives the median with the lowest and the highest run", () => {
  expect(figure("open and list, ms", [300, 120, 200], 1000)).toBe(
    "open and list, ms: 200 (120 to 300), limit 1000",
  );
  expect(figure("stored, MB", [7])).toBe("stored, MB: 7 (7 to 7)");
});

test("a run just over the limit is over, though it prints as the limit", () => {
  expect(figure("first load, s", [90, 180.04], 180)).toBe(
    "first load, s: 180.0 (90.0 to 180.0), OVER 180",
  );
  expect(figure("open and list, ms", [1000.4], 1000)).toContain("OVER 1000");
  expect(figure("open and list, ms", [1000], 1000)).toContain("limit 1000");
});

test("a run that gave no number is over", () => {
  expect(figure("first load, s", [Number.NaN, 20], 180)).toContain("OVER 180");
});
