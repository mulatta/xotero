import { expect, test } from "vitest";
import { clean } from "../note/tree.ts";
import { partsOf } from "./note.tsx";

test("what an edit removes is named in words, each kind once", () => {
  const { removed } = clean(
    '<p class="a" id="b">c<!--d--><?e?></p><x-y>f</x-y><x-y>g</x-y><constructor>h</constructor><p>if i<j',
  );
  expect(partsOf(removed)).toBe(
    "the attribute class, the attribute id, comments (2), the element x-y (2), the element constructor, the text after a tag that does not end",
  );
  expect(partsOf(new Map(), new Map())).toBeNull();
});
