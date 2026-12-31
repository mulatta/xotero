import { expect, test } from "vitest";
import type { LibraryId } from "../src/api/generated.ts";
import { STILL, standsStill } from "./limits.ts";

const library = "3f2a9c1e-7b4d-4e8a-9c21-5d6e7f8a9b0c" as LibraryId;
const home = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" as LibraryId;
const idle = { halted: [], waiting: 0, files: 0, aside: 0 };
const halted = { halted: [library], waiting: 4, files: 2, aside: 1 };
const long = { for: STILL + 1, open: 0 };

test("devices that stopped the library or have nothing to send stand still after a quiet period", () => {
  expect(standsStill(library, long, [halted, idle, halted])).toBe(true);
  expect(standsStill(library, long, [halted])).toBe(true);
});

test("a quiet period that is not longer than every wait of the client decides nothing", () => {
  expect(standsStill(library, { for: STILL, open: 0 }, [halted, idle])).toBe(false);
  expect(standsStill(library, { for: STILL + 1, open: 1 }, [halted, idle])).toBe(false);
});

test("a device that still has an edit or a file to send for an open library is not still", () => {
  for (const sending of [
    { ...idle, waiting: 1 },
    { ...idle, files: 1 },
    { ...idle, aside: 1 },
    { ...halted, halted: [home] },
  ]) {
    expect(standsStill(library, long, [halted, sending])).toBe(false);
  }
});
