import type { Node as Doc } from "prosemirror-model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  type Selection,
  TextSelection,
} from "prosemirror-state";
import { describe, expect, test } from "vitest";
import { docOf, schema, treeOf } from "./doc.ts";
import { relink } from "./relink.ts";
import { clean, htmlOf } from "./tree.ts";

const [old, other, next] = ["old", "other", "new"].map((name) => `https://example.org/${name}`) as [
  string,
  string,
  string,
];
const linked = (label: string, href = old) =>
  schema.text(label, [schema.marks.link.create({ href })]);
const linkedBreak = schema.nodes.hard_break.create(null, null, [
  schema.marks.link.create({ href: old }),
]);
const image = schema.nodes.image.create({ attachment: "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04" });
const p = (...content: Doc[]) => schema.node("paragraph", null, content);
const pre = schema.node("code_block", null, [schema.text("123")]);
const br = schema.nodes.hard_break.create();
const docs: Record<string, Doc[]> = {
  "code and an empty paragraph": [pre, p()],
  "code and a line break": [pre, p(br)],
  "two empty paragraphs": [p(), p()],
  "a space before a line break": [p(schema.text("A "), br, schema.text("B"))],
  "a line break that is linked": [p(linked("A")), p(linkedBreak), p(linked("B"))],
  "links side by side": [p(linked("One"), linked("Two", other), schema.text(" and more"))],
  "code below a link to an address without a server": [
    p(linked("Reference", "https://probe.invalid/")),
    pre,
  ],
  "an image": [p(image, br, schema.text("x"))],
  "a list and a quotation": [
    schema.node("bullet_list", null, [schema.node("list_item", null, [p(linked("In"))])]),
    schema.node("blockquote", null, [p(schema.text(" a "))]),
  ],
};

function selections(doc: Doc): Selection[] {
  const places = Array.from({ length: doc.content.size + 1 }, (_, at) => at).filter(
    (at) => doc.resolve(at).parent.inlineContent,
  );
  const ranges = places.flatMap((from) =>
    places.filter((to) => to >= from).map((to) => TextSelection.create(doc, from, to)),
  );
  const whole: Selection[] = [new AllSelection(doc)];
  doc.descendants((node, at) => {
    if (NodeSelection.isSelectable(node)) {
      whole.push(NodeSelection.create(doc, at));
    }
  });
  return [...whole, ...ranges];
}

function labelsOf(doc: Doc): Record<string, string> {
  const labels: Record<string, string> = {};
  docOf(clean(htmlOf(treeOf(doc))).nodes).doc.descendants((node) => {
    const href = schema.marks.link.isInSet(node.marks)?.attrs["href"];
    if (href !== undefined) {
      labels[href] = `${labels[href] ?? ""}${node.text ?? "*"}`;
    }
  });
  return labels;
}

describe("an address for a link", () => {
  test.each(Object.entries(docs))("is kept or stays with its field in %s", (_, content) => {
    const doc = schema.node("doc", null, content);
    const before = labelsOf(doc);
    for (const selection of selections(doc)) {
      const state = EditorState.create({ doc, selection });
      for (const first of ["", old, other]) {
        const done = relink(state, next, first);
        const about = `${selection.from} to ${selection.to} from "${first}"`;
        if (typeof done === "string") {
          expect(done).toBe("none");
          const text = doc.textBetween(selection.from, selection.to, "", ({ type }) =>
            type === schema.nodes.image ? "image" : "",
          );
          expect([about, /[A-Za-z]/.test(text)]).toEqual([about, false]);
          continue;
        }
        const after = labelsOf(done.doc);
        expect([about, after[next] ?? ""]).toEqual([about, expect.stringMatching(/./)]);
        for (const [href, label] of Object.entries(before)) {
          if (selection.empty && href !== first) {
            expect([about, after[href]]).toEqual([about, label]);
          }
        }
      }
    }
  });

  test("that is taken away leaves the link of another address", () => {
    const doc = schema.node("doc", null, [p(linked("One"), linked("Two", other))]);
    const at = (place: number, first: string) =>
      relink(EditorState.create({ doc, selection: TextSelection.create(doc, place) }), null, first);
    expect(at(6, old)).toBe("place");
    const done = at(2, old);
    expect(typeof done === "string" ? done : labelsOf(done.doc)).toEqual({ [other]: "Two" });
  });
});
