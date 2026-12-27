import type { Node as Doc, ResolvedPos } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";
import { docOf, schema, treeOf } from "./doc.ts";
import { clean, htmlOf } from "./tree.ts";

const { marks } = schema;

interface Linked {
  readonly from: number;
  readonly to: number;
  readonly href: string;
}

function linkAround($pos: ResolvedPos): Linked | null {
  const { parent } = $pos;
  const index = $pos.index();
  const at = ($pos.textOffset > 0 ? [index] : [index, index - 1]).find(
    (each) => each >= 0 && each < parent.childCount && marks.link.isInSet(parent.child(each).marks),
  );
  if (at === undefined) {
    return null;
  }
  const mark = marks.link.isInSet(parent.child(at).marks);
  const has = (each: number) =>
    each >= 0 &&
    each < parent.childCount &&
    mark !== undefined &&
    mark.isInSet(parent.child(each).marks);
  let first = at;
  let last = at;
  while (has(first - 1)) {
    first -= 1;
  }
  while (has(last + 1)) {
    last += 1;
  }
  let from = $pos.start();
  for (let each = 0; each < first; each += 1) {
    from += parent.child(each).nodeSize;
  }
  let to = from;
  for (let each = first; each <= last; each += 1) {
    to += parent.child(each).nodeSize;
  }
  return { from, to, href: String(mark?.attrs["href"] ?? "") };
}

export function linkedOf(state: EditorState): Linked | null {
  const { from, to, empty, $from } = state.selection;
  if (empty) {
    return linkAround($from);
  }
  let href: string | null = null;
  state.doc.nodesBetween(from, to, (node) => {
    href ??= (marks.link.isInSet(node.marks)?.attrs["href"] as string | undefined) ?? null;
  });
  return href === null ? null : { from, to, href };
}

function hasLink(doc: Doc, href: string): boolean {
  const read = docOf(clean(htmlOf(treeOf(doc))).nodes).doc;
  return read.rangeHasMark(0, read.content.size, marks.link.create({ href }));
}

export function relink(
  state: EditorState,
  href: string | null,
  first: string,
): Transaction | "place" | "none" {
  const { from, to, empty, $from } = state.selection;
  const at = empty ? linkAround($from) : { from, to, href: first };
  const around = at?.href === first ? at : null;
  if (href === null) {
    return around === null
      ? first === ""
        ? state.tr
        : "place"
      : state.tr.removeMark(around.from, around.to, marks.link);
  }
  const linkedTo = (address: string) => {
    const link = marks.link.create({ href: address });
    return around === null
      ? state.tr.replaceSelectionWith(schema.text(address, [link]), false)
      : state.tr
          .removeMark(around.from, around.to, marks.link)
          .addMark(around.from, around.to, link);
  };
  const probe = `https://${crypto.randomUUID()}.invalid/`;
  return hasLink(linkedTo(probe).doc, probe) ? linkedTo(href) : "none";
}
