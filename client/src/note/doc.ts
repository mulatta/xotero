import { type Node as Doc, Fragment, type Mark, Schema, Slice } from "prosemirror-model";
import { type Element, isBlock, type Node } from "./tree.ts";

const LEVELS = [1, 2, 3, 4, 5, 6] as const;

export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block", toDOM: () => ["p", 0] },
    heading: {
      attrs: { level: { default: 1 } },
      content: "inline*",
      group: "block",
      defining: true,
      toDOM: ({ attrs }) => [`h${attrs["level"]}`, 0],
    },
    blockquote: {
      content: "block+",
      group: "block",
      defining: true,
      toDOM: () => ["blockquote", 0],
    },
    code_block: {
      content: "text*",
      marks: "",
      group: "block",
      code: true,
      defining: true,
      toDOM: () => ["pre", 0],
    },
    bullet_list: { content: "list_item+", group: "block", toDOM: () => ["ul", 0] },
    ordered_list: {
      attrs: { start: { default: 1 } },
      content: "list_item+",
      group: "block",
      toDOM: ({ attrs }) => ["ol", attrs["start"] === 1 ? {} : { start: attrs["start"] }, 0],
    },
    list_item: { content: "paragraph block*", defining: true, toDOM: () => ["li", 0] },
    text: { group: "inline" },
    image: {
      inline: true,
      group: "inline",
      draggable: true,
      attrs: {
        attachment: {},
        alt: { default: "" },
        width: { default: null },
        height: { default: null },
      },
      toDOM: ({ attrs }) => ["img", { "data-attachment": attrs["attachment"], alt: attrs["alt"] }],
    },
    hard_break: { inline: true, group: "inline", selectable: false, toDOM: () => ["br"] },
  },
  marks: {
    link: {
      attrs: { href: {} },
      inclusive: false,
      toDOM: ({ attrs }) => ["a", { href: attrs["href"], rel: "noopener noreferrer" }, 0],
    },
    strong: { toDOM: () => ["strong", 0] },
    em: { toDOM: () => ["em", 0] },
    underline: { toDOM: () => ["u", 0] },
    strike: { toDOM: () => ["s", 0] },
    code: { toDOM: () => ["code", 0] },
    sub: { excludes: "sub sup", toDOM: () => ["sub", 0] },
    sup: { excludes: "sub sup", toDOM: () => ["sup", 0] },
  },
});

export type MarkName = "link" | "strong" | "em" | "underline" | "strike" | "code" | "sub" | "sup";

const MARKS: Readonly<Record<string, MarkName>> = {
  a: "link",
  strong: "strong",
  b: "strong",
  em: "em",
  i: "em",
  u: "underline",
  s: "strike",
  del: "strike",
  code: "code",
  sub: "sub",
  sup: "sup",
};
const TAGS: Readonly<Record<MarkName, string>> = {
  link: "a",
  strong: "strong",
  em: "em",
  underline: "u",
  strike: "s",
  code: "code",
  sub: "sub",
  sup: "sup",
};
const THROUGH = new Set("caption dd div dt figcaption tbody td tfoot th thead tr".split(" "));

export interface Read {
  readonly doc: Doc;
  readonly lost: ReadonlyMap<string, number>;
}

type Lose = (what: string) => void;

const asTyped = (nodes: readonly Node[], lose: Lose): string =>
  nodes
    .map((node) => {
      if (typeof node === "string" || node.tag === "br") {
        return typeof node === "string" ? node : "\n";
      }
      if (node.tag !== "code") {
        lose(node.tag);
      }
      return asTyped(node.children, lose);
    })
    .join("");

const { nodes: types } = schema;
const levelOf = (tag: string) => LEVELS.find((level) => tag === `h${level}`);
const number = (text: string | undefined): number | null =>
  text === undefined ? null : Number(text);

function inlineOf(nodes: readonly Node[], marks: readonly Mark[], lose: Lose): Doc[] {
  return nodes.flatMap((node): Doc[] => {
    if (typeof node === "string") {
      return node === "" ? [] : [schema.text(node, marks)];
    }
    const { tag, attrs, children } = node;
    if (tag === "br") {
      return [types.hard_break.create()];
    }
    if (tag === "img") {
      const image = types.image.create(
        {
          attachment: attrs["data-attachment"],
          alt: attrs["alt"] ?? "",
          width: number(attrs["width"]),
          height: number(attrs["height"]),
        },
        null,
        marks.filter(({ type }) => type === schema.marks.link),
      );
      return [image];
    }
    const mark = MARKS[tag];
    if (mark === undefined) {
      lose(tag);
      const inner = inlineOf(children, marks, lose);
      return isBlock(tag) && inner.length > 0 ? [types.hard_break.create(), ...inner] : inner;
    }
    const added = schema.marks[mark].create(mark === "link" ? { href: attrs["href"] } : null);
    const both = added.addToSet(marks);
    for (const { type } of marks) {
      if (type !== added.type && !type.isInSet(both)) {
        lose(TAGS[type.name as MarkName]);
      }
    }
    return inlineOf(children, both, lose);
  });
}

function collapsed(inline: readonly Doc[]): Doc[] {
  const made: Doc[] = [];
  let isAfterSpace = true;
  const trimEnd = () => {
    const last = made.at(-1);
    if (last?.isText && last.text?.endsWith(" ")) {
      made.pop();
      if (last.text.length > 1) {
        made.push(schema.text(last.text.slice(0, -1), last.marks));
      }
    }
  };
  for (const node of inline) {
    if (!node.isText) {
      if (node.type === types.hard_break) {
        trimEnd();
        isAfterSpace = true;
      } else {
        isAfterSpace = false;
      }
      made.push(node);
      continue;
    }
    const runs = (node.text ?? "").replace(/[ \t\n\f\r]+/g, " ");
    const text: string = isAfterSpace && runs.startsWith(" ") ? runs.slice(1) : runs;
    if (text !== "") {
      made.push(schema.text(text, node.marks));
      isAfterSpace = text.endsWith(" ");
    }
  }
  trimEnd();
  return made;
}

function itemOf(blocks: readonly Doc[]): Doc {
  const [first] = blocks;
  const body = first?.type === types.paragraph ? blocks : [types.paragraph.create(), ...blocks];
  return types.list_item.create(null, body);
}

function blocksOf(nodes: readonly Node[], lose: Lose): Doc[] {
  const made: Doc[] = [];
  let run: Node[] = [];
  const flush = () => {
    const inline = collapsed(inlineOf(run, [], lose));
    if (inline.length > 0) {
      made.push(types.paragraph.create(null, inline));
    }
    run = [];
  };
  for (const node of nodes) {
    if (typeof node === "string" || !isBlock(node.tag)) {
      run.push(node);
      continue;
    }
    flush();
    made.push(...blockOf(node, lose));
  }
  flush();
  return made;
}

function blockOf(element: Element, lose: Lose): Doc[] {
  const { tag, attrs, children } = element;
  const level = levelOf(tag);
  if (tag === "p" || level !== undefined) {
    const inline = collapsed(inlineOf(children, [], lose));
    return [
      level === undefined
        ? types.paragraph.create(null, inline)
        : types.heading.create({ level }, inline),
    ];
  }
  if (tag === "blockquote") {
    const inner = blocksOf(children, lose);
    return [types.blockquote.create(null, inner.length > 0 ? inner : [types.paragraph.create()])];
  }
  if (tag === "pre") {
    const text = asTyped(children, lose);
    return [types.code_block.create(null, text === "" ? [] : [schema.text(text)])];
  }
  if (tag === "ul" || tag === "ol") {
    const items = children.flatMap((child): Doc[] => {
      if (typeof child === "string") {
        return child.trim() === "" ? [] : [itemOf(blocksOf([child], lose))];
      }
      return [itemOf(blocksOf(child.tag === "li" ? child.children : [child], lose))];
    });
    if (items.length === 0) {
      return [];
    }
    return [
      tag === "ul"
        ? types.bullet_list.create(null, items)
        : types.ordered_list.create({ start: number(attrs["start"]) ?? 1 }, items),
    ];
  }
  if (tag === "hr") {
    lose(tag);
    return [];
  }
  if (!THROUGH.has(tag)) {
    lose(tag);
  }
  return blocksOf(children, lose);
}

export function docOf(nodes: readonly Node[]): Read {
  const lost = new Map<string, number>();
  const blocks = blocksOf(nodes, (what) => lost.set(what, (lost.get(what) ?? 0) + 1));
  return {
    doc: types.doc.create(null, blocks.length > 0 ? blocks : [types.paragraph.create()]),
    lost,
  };
}

export function sliceOf(nodes: readonly Node[]): Slice {
  const blocks = blocksOf(nodes, () => {});
  return Slice.maxOpen(Fragment.from(blocks));
}

export function sliceOfPlain(text: string): Slice {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks = lines.map((line) =>
    types.paragraph.create(null, line === "" ? [] : [schema.text(line)]),
  );
  return Slice.maxOpen(Fragment.from(blocks));
}

function spaced(text: string, isAfterSpace: boolean, isLast: boolean): string {
  let made = "";
  let wasSpace = isAfterSpace;
  for (const char of text) {
    const isSpace = char === " ";
    made += isSpace && wasSpace ? "\u00a0" : char;
    wasSpace = isSpace && !wasSpace;
  }
  return isLast && made.endsWith(" ") ? `${made.slice(0, -1)}\u00a0` : made;
}

function inlineTree(block: Doc): Node[] {
  const root: Node[] = [];
  const open: { readonly mark: Mark; readonly children: Node[] }[] = [];
  let isAfterSpace = true;
  block.forEach((node, _, index) => {
    const marks = node.marks;
    let same = 0;
    while (same < open.length && same < marks.length && open[same]?.mark.eq(marks[same] as Mark)) {
      same += 1;
    }
    open.length = same;
    for (const mark of marks.slice(same)) {
      const children: Node[] = [];
      const attrs = mark.type === schema.marks.link ? { href: String(mark.attrs["href"]) } : {};
      const into = open.at(-1)?.children ?? root;
      into.push({ tag: TAGS[mark.type.name as MarkName], attrs, children });
      open.push({ mark, children });
    }
    const into = open.at(-1)?.children ?? root;
    if (node.isText) {
      const text = spaced(node.text ?? "", isAfterSpace, index === block.childCount - 1);
      into.push(text);
      isAfterSpace = text.endsWith(" ");
    } else if (node.type === types.hard_break) {
      into.push({ tag: "br", attrs: {}, children: [] });
      isAfterSpace = true;
    } else {
      const { attachment, alt, width, height } = node.attrs;
      const attrs: Record<string, string> = { "data-attachment": String(attachment) };
      if (alt !== "") {
        attrs["alt"] = String(alt);
      }
      if (width !== null) {
        attrs["width"] = String(width);
      }
      if (height !== null) {
        attrs["height"] = String(height);
      }
      into.push({ tag: "img", attrs, children: [] });
      isAfterSpace = false;
    }
  });
  return root;
}

function blockTree(node: Doc): Element {
  const below = () => {
    const children: Node[] = [];
    node.forEach((child) => {
      children.push(blockTree(child));
    });
    return children;
  };
  switch (node.type) {
    case types.paragraph:
      return { tag: "p", attrs: {}, children: inlineTree(node) };
    case types.heading:
      return { tag: `h${node.attrs["level"]}`, attrs: {}, children: inlineTree(node) };
    case types.code_block:
      return { tag: "pre", attrs: {}, children: node.textContent === "" ? [] : [node.textContent] };
    case types.blockquote:
      return { tag: "blockquote", attrs: {}, children: below() };
    case types.bullet_list:
      return { tag: "ul", attrs: {}, children: below() };
    case types.ordered_list: {
      const start = Number(node.attrs["start"]);
      return { tag: "ol", attrs: start === 1 ? {} : { start: String(start) }, children: below() };
    }
    default:
      return { tag: "li", attrs: {}, children: below() };
  }
}

export function treeOf(doc: Doc): Node[] {
  const blocks: Node[] = [];
  doc.forEach((block) => {
    blocks.push(blockTree(block));
  });
  return blocks;
}

export function isEmpty(doc: Doc): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild?.type === types.paragraph &&
    doc.firstChild.childCount === 0
  );
}
