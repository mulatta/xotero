import { expect, test } from "vitest";
import { partOf } from "./stage.ts";

test("the parts of a trial play each scenario once", () => {
  const parts = ["1/3", "2/3", "3/3"].map((part) => partOf({ part }));
  const counts = Array.from({ length: 10 }, (_, n) => parts.filter((inPart) => inPart(n)).length);
  expect(counts).toEqual(Array.from({ length: 10 }, () => 1));
  expect(Array.from({ length: 4 }, (_, n) => partOf({ part: "1/1" })(n))).toEqual([
    true,
    true,
    true,
    true,
  ]);
});

test("a part that is not one of several stops the trial", () => {
  for (const part of ["0/2", "3/2", "2", "a/b", "1.5/2"]) {
    expect(() => partOf({ part })).toThrow(/--part/);
  }
});
