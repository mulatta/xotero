import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const classesOf = (folder: string) => {
  const css = readFileSync(join(import.meta.dirname, "../src", folder, `${folder}.css`), "utf8");
  return new Set(css.replace(/\{[^{}]*\}/g, "").match(/\.[a-z][\w-]*/gi) ?? []);
};

test("the library and the reader give no class two meanings", () => {
  const [shared, ofLibrary] = [classesOf("frame"), classesOf("library")];
  expect([...shared]).toContain(".button");
  const twice = [...classesOf("reader")].filter((name) => ofLibrary.has(name) && !shared.has(name));
  expect(twice).toEqual([]);
});
