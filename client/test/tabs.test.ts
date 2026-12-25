import { afterEach, expect, test, vi } from "vitest";
import { reset, until } from "./tabs.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("work that takes real time is waited for when the time of the test is over", async () => {
  let isDone = false;
  setTimeout(() => {
    isDone = true;
  }, 300);
  reset();
  await until(() => isDone, 250);
  expect(isDone).toBe(true);
});
