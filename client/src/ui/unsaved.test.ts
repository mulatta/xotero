import { expect, test, vi } from "vitest";
import type { CommandId } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import { heard, stored } from "./unsaved.ts";

test("a change that failed is named once in the console, and the user hears of it", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("a read failed");
  expect(await heard(Promise.reject(failure))).toEqual({
    why: "This is not saved, because something went wrong. Try again.",
    fates: [],
  });
  expect(said.mock.calls).toEqual([[failure]]);
  const full = Promise.resolve({ saved: false, why: "disk full" } as const);
  expect((await heard(full)).why).toContain("The disk is full");
  expect(await heard(Promise.resolve({ saved: true, fates: [] }))).toEqual({
    why: null,
    fates: [],
  });
  expect(said).toHaveBeenCalledTimes(1);
  said.mockRestore();
});

test("the answer to a save says where the text is now", async () => {
  const [one, two] = ["one", "two"] as [CommandId, CommandId];
  const base = { version: two } as Base;
  const answer = (...fates: Extract<Saved, { saved: true }>["fates"]) =>
    stored(Promise.resolve({ saved: true, fates }));
  const refused = { id: one, fate: "refused" } as const;
  const kept = { id: two, fate: "saved", base } as const;
  expect(await answer(refused, kept)).toEqual({ base });
  expect(await answer(kept, refused)).toEqual({ away: [one] });
  const full = Promise.resolve({ saved: false, why: "disk full" } as const);
  expect(await stored(full, () => "No room")).toEqual({ why: "No room" });
});
