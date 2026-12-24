import { beforeEach, expect, test, vi } from "vitest";
import { firstMet } from "./builds.ts";

let kept: Map<string, string>;
beforeEach(() => {
  kept = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  });
});

test("a build keeps the time at which the device first met it", () => {
  expect(firstMet("one", 100)).toBe(100);
  expect(firstMet("one", 900)).toBe(100);
});

test("a build that opens later is older when the device met it earlier", () => {
  firstMet("one", 100);
  const two = firstMet("two", 200);
  expect(firstMet("one", 300)).toBeLessThan(two);
});

test("a new build is newer after the clock went back", () => {
  const one = firstMet("one", 5_000);
  expect(firstMet("two", 10)).toBeGreaterThan(one);
});

test("the list does not grow without end", () => {
  for (let n = 0; n < 500; n += 1) {
    firstMet(`/assets/index-${n}.js`, 1_000 + n);
  }
  expect([...kept.values()].join("").length).toBeLessThan(2_000);
  expect(firstMet("/assets/index-499.js", 9_000)).toBe(1_499);
});
