import { expect, test } from "vitest";
import { Early } from "../note/early.tsx";
import { clean } from "../note/tree.ts";
import { textsOf, unsavedTexts } from "../ui/typing.ts";
import { partsOf } from "./note-text.tsx";

test("what an edit removes is named in words, each kind once", () => {
  const { removed } = clean(
    '<p class="a" id="b">c<!--d--><?e?></p><x-y>f</x-y><x-y>g</x-y><constructor>h</constructor><p>if i<j',
  );
  expect(partsOf(removed)).toBe(
    "the attribute class, the attribute id, comments (2), the element x-y (2), the element constructor, the text after a tag that does not end",
  );
  expect(partsOf(new Map(), new Map())).toBeNull();
});

test("a text that is typed before the editor is here counts as a text that is not saved", async () => {
  const client = {};
  const early = textsOf(client, "home").of("note early", () => new Early());
  expect(await unsavedTexts(client)).toBe(0);
  early.put({ text: "typed early" });
  expect(await unsavedTexts(client)).toBe(1);
  expect(early.take().text).toBe("typed early");
  expect(await unsavedTexts(client)).toBe(0);
});
