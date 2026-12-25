/// <reference types="vite/client" />
import { expect, test } from "vitest";
import { play } from "./schedule.ts";

const first = Number(import.meta.env["VITE_SEED"] ?? 1);
const count = Number(import.meta.env["VITE_SEEDS"] ?? 24);
const met = new Set<string>();
const timeout = 300_000;

test.each(Array.from({ length: count }, (_, n) => first + n))(
  "no edit is lost in schedule %i",
  { timeout },
  (seed) => {
    for (const fate of play(seed, 150)) {
      met.add(fate);
    }
  },
);

test("the schedules reach every fate of an edit, and a migration", { timeout }, () => {
  const fates = [
    "waiting",
    "waiting: early",
    "aside: 400",
    "aside: 413",
    "aside: 500",
    "aside: behind",
    "applied",
    "applied: equal",
    "applied: proved by a later edit",
    "expired",
    "refused: conflict",
    "refused: gone",
    "refused: device",
    "refused: a text under a later one",
    "replaced",
    "dismissed",
    "dismissed: conflict",
    "a migration",
    "a migration that was killed",
    "file attached",
    "file cancelled",
    "file dismissed",
    "file uploaded again",
    "file kept: conflict",
    "file kept: device",
    "file kept: gone",
  ];
  const missing = () => fates.filter((fate) => !met.has(fate));
  for (let seed = first + count; missing().length > 0 && seed < first + count + 200; seed += 1) {
    for (const fate of play(seed, 150)) {
      met.add(fate);
    }
  }
  expect(missing()).toEqual([]);
});
