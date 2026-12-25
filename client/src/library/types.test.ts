import { expect, test } from "vitest";
import { itemTypes } from "../api/generated.ts";
import { fieldsOf, hiddenBy, type TextField } from "./types.ts";

test("each type has a title first, and its own fields", () => {
  expect(itemTypes.map((type) => fieldsOf[type][0])).toEqual(itemTypes.map(() => "title"));
  expect(fieldsOf.article).toContain("issue");
  expect(fieldsOf.book).not.toContain("issue");
  expect(fieldsOf.thesis).toContain("institution");
});

test("a change of the type names the filled fields that the new type does not show", () => {
  const values: Partial<Record<TextField, string>> = {
    title: "A",
    issue: "4",
    pages: "",
    PMID: "7",
  };
  const valueOf = (field: TextField) => values[field] ?? null;
  expect(hiddenBy("article", "book", valueOf)).toEqual(["issue", "PMID"]);
  expect(hiddenBy("article", "conference", valueOf)).toEqual(["PMID"]);
  expect(hiddenBy("book", "article", valueOf)).toEqual([]);
});
