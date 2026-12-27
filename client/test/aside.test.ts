/// <reference types="vite/client" />
import { expect, test } from "vitest";
import { play } from "./aside.ts";

const first = Number(import.meta.env["VITE_SEED"] ?? 1);
const count = Number(import.meta.env["VITE_SEEDS"] ?? 200);
const reached = new Set<string>();
const timeout = 300_000;

test(`an edit put aside keeps its rules in ${count} random orders of events`, { timeout }, () => {
  for (let seed = first; seed < first + count; seed += 1) {
    for (const one of play(seed, 400)) {
      reached.add(one);
    }
  }
});

test("the orders reach every case of the rules", () => {
  const cases = [
    "left: its interval ran out",
    "left at its interval after an extra request failed",
    ...["400", "413", "500"].map((cause) => `an extra request failed with ${cause}`),
    "an extra request failed after the interval had run out",
    "failed on another server than the one that the list named",
    "left: the server changed",
    "left: it got no answer yet",
    ...["a 503", "no answer", "a restart"].flatMap((silence) => [
      `left again after ${silence}, while the list names the build that failed it before`,
      `left again after ${silence}, with its interval ahead again`,
    ]),
    "held after the server changed: its hour is not over",
    "held after the server changed: it expired",
    "held after the server changed: it is too early",
    "held after the server changed: it waits for one that it builds on",
    "held after the server changed: another one goes first",
    "waits while an edit is due: the server changed",
    "waits while an edit is due: it got no answer yet",
    "a list names no build",
    "put aside by a request from before the update",
    "put aside before the first list",
    "failed while the last list was the same",
    "failed after the list named another build",
    "failed on the build that the list left and named again",
    "a new token after the list named another build",
  ];
  expect(cases.filter((one) => !reached.has(one))).toEqual([]);
});
