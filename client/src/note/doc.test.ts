import type { Node as Doc } from "prosemirror-model";
import { describe, expect, test } from "vitest";
import { mulberry } from "../../test/hostile.ts";
import { docOf, isEmpty, schema, sliceOf, sliceOfPlain, treeOf } from "./doc.ts";
import { clean, htmlOf, type Node } from "./tree.ts";

const ATTACHMENT = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04";
const read = (html: string) => docOf(clean(html).nodes);
const written = (doc: Doc) => htmlOf(treeOf(doc));
const again = (html: string) => written(read(html).doc);
const lost = (html: string) => Object.fromEntries(read(html).lost);

describe("the editor reads what it wrote", () => {
  const whole =
    "<h1>Title</h1><h4>Small</h4><p>One <strong>bold</strong>, <em>slanted</em>, <u>under</u>, <s>struck</s>, <code>code</code>, x<sub>2</sub> and y<sup>3</sup>.</p>" +
    "<blockquote><p>Quoted</p><p>twice</p></blockquote><ul><li><p>a</p><ul><li><p>inner</p></li></ul></li><li><p>b</p></li></ul>" +
    '<ol start="3"><li><p>c</p></li></ol><p><a href="https://example.org/">a <strong>link</strong></a><br>next</p>' +
    `<pre>  let a = 1;\n  b();</pre><p><img data-attachment="${ATTACHMENT}" alt="A plot" width="320" height="200"></p><p></p>`;

  test("each element of its schema", () => {
    expect(again(whole)).toBe(whole);
    expect(lost(whole)).toEqual({});
    expect([...clean(whole).removed]).toEqual([]);
  });

  test.each(Array.from({ length: 300 }, (_, seed) => seed))(
    "a document from the seed %i",
    (seed) => {
      const doc = randomDoc(mulberry(seed));
      doc.check();
      const html = written(doc);
      const { nodes, removed } = clean(html);
      const back = docOf(nodes);
      expect([...removed]).toEqual([]);
      expect([...back.lost]).toEqual([]);
      expect(back.doc.toJSON()).toEqual(doc.toJSON());
      expect(written(back.doc)).toBe(html);
    },
  );

  test("marks that share a run as one element", () => {
    const { strong, em } = schema.marks;
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("a", [strong.create()]),
        schema.text("b", [strong.create(), em.create()]),
        schema.text("c", [em.create()]),
      ]),
    ]);
    expect(written(doc)).toBe("<p><strong>a<em>b</em></strong><em>c</em></p>");
  });

  test("spaces that a page would drop", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text(" a   b "),
        schema.text(" c ", [schema.marks.em.create()]),
      ]),
    ]);
    const html = written(doc);
    expect(html).toBe("<p>&nbsp;a &nbsp; b <em>&nbsp;c&nbsp;</em></p>");
    expect(read(html).doc.textContent).toBe("\u00a0a \u00a0 b \u00a0c\u00a0");
  });
});

describe("the editor reads another text", () => {
  test("with the spaces as a page shows them", () => {
    expect(again("<p>\n  a\n  <b>b </b> c\t\n</p>\n\n<p> d<br> e </p>")).toBe(
      "<p>a <strong>b </strong>c</p><p>d<br>e</p>",
    );
    expect(again("<p>a&nbsp; b</p>")).toBe("<p>a&nbsp; b</p>");
  });

  test("with text outside a paragraph in one", () => {
    expect(again("a <i>b</i><p>c</p>d<div>e<div>f</div></div>")).toBe(
      "<p>a <em>b</em></p><p>c</p><p>d</p><p>e</p><p>f</p>",
    );
    expect(lost("a<div>e</div>")).toEqual({});
  });

  test("with the older names of its marks", () => {
    expect(again("<p><b>a</b><i>b</i><del>c</del></p>")).toBe(
      "<p><strong>a</strong><em>b</em><s>c</s></p>",
    );
    expect(lost("<p><b>a</b><i>b</i><del>c</del></p>")).toEqual({});
  });

  test("and names what it cannot hold", () => {
    const html =
      "<table><tr><th>h</th><td>a</td></tr></table><hr><p><mark>m</mark> <kbd>k</kbd><small>s</small></p><dl><dt>t</dt><dd>d</dd></dl><figure><figcaption>f</figcaption></figure>";
    expect(lost(html)).toEqual({ table: 1, hr: 1, mark: 1, kbd: 1, small: 1, dl: 1, figure: 1 });
    expect(again(html)).toBe("<p>h</p><p>a</p><p>m ks</p><p>t</p><p>d</p><p>f</p>");
  });

  test("and names what code cannot hold", () => {
    const html = `<pre>see <a href="https://example.org/">the page</a>, <strong>x</strong> and <img data-attachment="${ATTACHMENT}"></pre>`;
    expect(lost(html)).toEqual({ a: 1, strong: 1, img: 1 });
    expect(again(html)).toBe("<pre>see the page, x and </pre>");
    expect(lost("<pre><code>a<br>b</code></pre>")).toEqual({});
  });

  test("and names the form that another one inside it takes the place of", () => {
    expect(lost("<p>x<sup>a<sub>b</sub></sup></p>")).toEqual({ sup: 1 });
    expect(lost("<p><sub>a</sub><sup>b</sup><b><strong>c</strong></b></p>")).toEqual({});
  });

  test.each([1, 2, 3])(
    "and keeps each letter, image and form of a text that it takes whole, seed %i",
    (seed) => {
      const random = mulberry(seed);
      const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)] as T;
      const inline = ["b", "strong", "i", "em", "u", "s", "del", "code", "sub", "sup", "a"];
      const block = ["p", "h1", "h2", "h4", "blockquote", "ul", "ol", "li", "pre", "div"];
      const piece = (depth: number): string => {
        const roll = random();
        if (depth > 4 || roll < 0.3) {
          return pick(["one ", " two", "three", " ", "x&nbsp;y", "a  b"]);
        }
        if (roll < 0.36) {
          return "<br>";
        }
        if (roll < 0.42) {
          return `<img data-attachment="${ATTACHMENT}" alt="p">`;
        }
        const tag = pick(roll < 0.7 ? inline : block);
        const inner = Array.from({ length: 1 + Math.floor(random() * 3) }, () => piece(depth + 1));
        const open = tag === "a" ? `<a href="https://example.org/${depth}">` : `<${tag}>`;
        return `${open}${inner.join("")}</${tag}>`;
      };
      const differing: string[] = [];
      let whole = 0;
      for (let run = 0; run < 5_000; run += 1) {
        const html = Array.from({ length: 1 + Math.floor(random() * 3) }, () => piece(0)).join("");
        const { nodes, removed } = clean(html);
        const { doc, lost: named } = docOf(nodes);
        if (removed.size + named.size > 0) {
          continue;
        }
        whole += 1;
        const shown = atoms(nodes, []).join("|");
        if (atoms(clean(written(doc)).nodes, []).join("|") !== shown) {
          differing.push(html);
        }
      }
      expect(differing.slice(0, 5)).toEqual([]);
      expect(whole).toBeGreaterThan(500);
    },
  );

  test("a list with loose text", () => {
    expect(
      again("<ul> <li>a</li> <li><p>b</p>c</li><li><ul><li>d</li></ul></li><li></li></ul>"),
    ).toBe(
      "<ul><li><p>a</p></li><li><p>b</p><p>c</p></li><li><p></p><ul><li><p>d</p></li></ul></li><li><p></p></li></ul>",
    );
    expect(again("<ul> </ul><ol><p>x</p></ol>")).toBe("<ol><li><p>x</p></li></ol>");
  });

  test("code with its lines", () => {
    expect(again("<pre><code>  a\n\tb<br>c </code></pre>")).toBe("<pre>  a\n\tb\nc </pre>");
  });

  test("nothing as one empty paragraph", () => {
    expect(again("")).toBe("<p></p>");
    expect(again(" \n ")).toBe("<p></p>");
    expect(isEmpty(read("").doc)).toBe(true);
    expect(isEmpty(read("<p>a</p>").doc)).toBe(false);
  });

  test("a link on an image, and no other mark", () => {
    expect(
      again(
        `<p><a href="https://example.org/"><b><img data-attachment="${ATTACHMENT}"></b></a></p>`,
      ),
    ).toBe(`<p><a href="https://example.org/"><img data-attachment="${ATTACHMENT}"></a></p>`);
  });
});

describe("pasted text", () => {
  test("of one line joins the line of the cursor", () => {
    const slice = sliceOf(clean("some <b>text</b>").nodes);
    expect(slice.openStart).toBe(1);
    expect(slice.openEnd).toBe(1);
    expect(slice.content.childCount).toBe(1);
  });

  test("with half of a pair of code units is written as text that the server takes", () => {
    const { doc } = read("");
    expect(written(doc.replace(1, 1, sliceOfPlain("half \ud83d pair")))).toBe(
      "<p>half \ufffd pair</p>",
    );
  });

  test("that is plain has a paragraph for each line", () => {
    const slice = sliceOfPlain("a <b>\r\n\r\nc\n");
    expect(slice.content.childCount).toBe(4);
    expect(slice.content.firstChild?.textContent).toBe("a <b>");
  });
});

const FORMS: Readonly<Record<string, string>> = {
  a: "a",
  b: "strong",
  strong: "strong",
  i: "em",
  em: "em",
  u: "u",
  s: "s",
  del: "s",
  code: "code",
  pre: "code",
  sub: "sub",
  sup: "sup",
};

function atoms(nodes: readonly Node[], forms: readonly string[]): string[] {
  return nodes.flatMap((node): string[] => {
    if (typeof node === "string") {
      const kept = [...new Set(forms)].sort().join(",");
      return [...node.replace(/[\s\u00a0]/g, "")].map((letter) => `${letter} ${kept}`);
    }
    if (node.tag === "img") {
      return [`img ${forms.filter((form) => form.startsWith("a ")).join(",")}`];
    }
    const form = FORMS[node.tag];
    const named = form === "a" ? `a ${node.attrs["href"]}` : form;
    return atoms(node.children, named === undefined ? forms : [...forms, named]);
  });
}

function randomDoc(random: () => number): Doc {
  const { nodes, marks } = schema;
  const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)] as T;
  const words = [
    "alpha",
    "beta",
    "γάμμα",
    "델타",
    "x < y",
    "a & b",
    "“quoted”",
    "tab",
    "0",
    "end.",
  ];
  const text = () =>
    Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(words)).join(" ");
  const someMarks = () => {
    const chosen = [
      marks.strong,
      marks.em,
      marks.underline,
      marks.strike,
      marks.code,
      pick([marks.sub, marks.sup]),
    ]
      .filter(() => random() < 0.25)
      .map((type) => type.create());
    const linked =
      random() < 0.15
        ? [marks.link.create({ href: `https://example.org/${Math.floor(random() * 9)}` })]
        : [];
    return [...linked, ...chosen].reduce(
      (set, mark) => mark.addToSet(set),
      [] as readonly import("prosemirror-model").Mark[],
    );
  };
  const inline = (): Doc[] => {
    const made: Doc[] = [];
    const count = Math.floor(random() * 5);
    for (let at = 0; at < count; at += 1) {
      const roll = random();
      const last = made.at(-1);
      if (roll < 0.1 && at > 0 && at < count - 1 && last?.isText) {
        made.push(nodes.hard_break.create());
      } else if (roll < 0.2) {
        const size =
          random() < 0.5
            ? { width: 1 + Math.floor(random() * 900), height: 1 + Math.floor(random() * 900) }
            : {};
        made.push(
          nodes.image.create({
            attachment: ATTACHMENT,
            alt: random() < 0.5 ? text() : "",
            ...size,
          }),
        );
      } else {
        const marked = someMarks();
        const isJoined =
          last?.isText === true &&
          last.marks.length === marked.length &&
          last.marks.every((mark, index) => mark.eq(marked[index] as never));
        const separator = last?.isText === true ? (isJoined ? " " : "") : "";
        made.push(schema.text(`${separator}${text()}`, marked));
      }
    }
    const tidy: Doc[] = [];
    for (const node of made) {
      const before = tidy.at(-1);
      if (node.isText && before?.isText && before.sameMarkup(node)) {
        tidy[tidy.length - 1] = schema.text(
          `${before.text} ${node.text?.trimStart()}`,
          before.marks,
        );
      } else if (
        node.isText &&
        before?.isText &&
        before.text?.endsWith(" ") &&
        node.text?.startsWith(" ")
      ) {
        tidy.push(schema.text(node.text.trimStart(), node.marks));
      } else {
        tidy.push(node);
      }
    }
    return tidy;
  };
  const block = (depth: number): Doc => {
    const roll = random();
    if (depth > 3 || roll < 0.45) {
      return nodes.paragraph.create(null, inline());
    }
    if (roll < 0.6) {
      return nodes.heading.create({ level: 1 + Math.floor(random() * 6) }, inline());
    }
    if (roll < 0.7) {
      return nodes.blockquote.create(null, blocks(depth + 1));
    }
    if (roll < 0.78) {
      const code = random() < 0.2 ? "" : `  ${text()}\n\t${text()}`;
      return nodes.code_block.create(null, code === "" ? [] : [schema.text(code)]);
    }
    const items = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
      nodes.list_item.create(null, [
        nodes.paragraph.create(null, inline()),
        ...(random() < 0.3 ? blocks(depth + 1) : []),
      ]),
    );
    return roll < 0.9
      ? nodes.bullet_list.create(null, items)
      : nodes.ordered_list.create({ start: pick([1, 1, 2, 10]) }, items);
  };
  const blocks = (depth: number): Doc[] =>
    Array.from({ length: 1 + Math.floor(random() * 3) }, () => block(depth));
  return nodes.doc.create(null, blocks(0));
}
