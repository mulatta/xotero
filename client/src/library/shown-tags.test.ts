import { expect, test } from "vitest";
import { listed, shownTags } from "./side.tsx";

const row = (tag: string, value: string | null = null) =>
  ({
    tag,
    items: 1,
    color: { text: "here", value, base: null, from: "server", kept: [] },
  }) as never;

test("a tag keeps its place when the user chooses it", () => {
  const rows = [row("data"), row("method"), row("to read", "#2563eb"), row("water")];
  const before = shownTags(rows, [], "").map(({ tag }) => tag);
  expect(before).toEqual(["to read", "data", "method", "water"]);
  expect(shownTags(rows, ["water"], "").map(({ tag }) => tag)).toEqual(before);
  expect(shownTags(rows, ["method", "water"], "").map(({ tag }) => tag)).toEqual(before);
});

test("a chosen tag that no item has any more is still listed, in its place", () => {
  const tags = shownTags([row("data"), row("water")], ["zinc"], "wat").map(({ tag }) => tag);
  expect(tags).toEqual(["water", "zinc"]);
});

test("a chosen tag past the end of the list keeps its button", () => {
  const rows = [...Array.from({ length: 200 }, (_, n) => row(`topic${n + 1}`)), row("water")];
  const all = shownTags(rows, ["water"], "");
  const tags = listed(all, ["water"]).map(({ tag }) => tag);
  expect(tags).toHaveLength(201);
  expect(tags.at(-1)).toBe("water");
  expect(listed(shownTags(rows, [], ""), [])).toHaveLength(200);
});
