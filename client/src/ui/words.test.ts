/// <reference types="vite/client" />
import { expect, test } from "vitest";

const sources = import.meta.glob<string>(["../**/*.{ts,tsx}", "!../**/*.test.*"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const found = (pattern: RegExp, among: (path: string) => boolean) =>
  Object.entries(sources).flatMap(([path, source]) =>
    among(path) && pattern.test(source) ? [path] : [],
  );

test.each([
  [/deleted? permanently|permanent deletion/i, "for good"],
  [/\b[Ll]og(ged)? ?(in|out)\b/, "sign in, sign out"],
  [/\bAll items\b|\bItems in\b/, "entries, because the list has notes and files too"],
  [/\bAdd a web address\b/, "a link, which has a web address"],
  [/\bLoad the page again\b/, "Reload the page"],
  [/\bPersonal library\b/, "My library"],
])("no table of texts says %s", (pattern, word) => {
  expect(
    found(pattern, (path) => path.endsWith("/texts.ts") || path === "./texts.ts"),
    word,
  ).toEqual([]);
});

test("only ui/format.ts writes a size, a day or a time", () => {
  const written =
    /getFullYear|getHours|toLocale(Date|Time)String|DateTimeFormat|toISOString|\b[kKMG]i?B\b/;
  expect(found(written, (path) => path !== "./format.ts")).toEqual([]);
  expect(found(written, (path) => path === "./format.ts")).toHaveLength(1);
});
