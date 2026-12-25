import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { type Dropped, droppedFields, type FoundItem } from "../api/generated.ts";
import { texts } from "../frame/texts.ts";
import { incomingOf } from "./adding.ts";
import { LeftOut } from "./incoming.tsx";

const book = incomingOf({ values: { type: "book" }, tags: [], notes: [] });
const shown = (items: Parameters<typeof LeftOut>[0]["items"], ...dropped: Dropped[]) =>
  renderToStaticMarkup(<LeftOut items={items} dropped={dropped} />);

test("the preview names the fields and types that this client does not know", () => {
  const values = { type: "hologram", title: "Rivers", scale: "1:100" };
  const newer = incomingOf({ values, tags: [], notes: [] } as unknown as FoundItem);
  expect(shown([book, newer])).toContain("does not know: hologram, scale.");
});

test("the preview names each field that was left out once, and counts the files", () => {
  const html = shown(
    [book],
    { fields: ["libraryCatalog", "numPages"], files: 2 },
    { fields: ["libraryCatalog"], files: 1 },
  );
  expect(html).toContain("no field for these: Library catalog, Number of pages.");
  expect(html).toContain("The service named 3 files, and xotero does not fetch them.");
  expect(shown([book], { fields: ["scale"], files: 0 })).not.toContain("files");
});

test("the preview says nothing when nothing was left out", () => {
  expect(shown([book], { fields: [], files: 0 })).toBe("");
});

test("a field that this client has no words for is short text, and many are a number", () => {
  const html = shown([book], {
    fields: [
      "constructor",
      "<b>bold</b>\u202e",
      "x".repeat(5_000),
      ...Array.from({ length: 1_000 }, (_, n) => `field ${n}`),
    ],
    files: 0,
  });
  expect(html).toContain("constructor, &lt;b&gt;bold&lt;/b&gt;, x");
  expect(html).not.toContain("\u202e");
  expect(html).toMatch(/ and 9\d\d more\./);
  expect(html.length).toBeLessThan(2_000);
});

test("each field that the server can leave out has words of its own", () => {
  const words = droppedFields.map((field) => texts.dropped[field]);
  expect(new Set(words).size).toBe(droppedFields.length);
});
