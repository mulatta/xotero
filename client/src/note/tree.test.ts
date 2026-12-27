import { describe, expect, test } from "vitest";
import { cpuMillis } from "../../test/cpu.ts";
import { attacks, mulberry } from "../../test/hostile.ts";
import { clean, type Element, htmlOf, LIMITS, type Node, plainOf } from "./tree.ts";

const made = (html: string) => htmlOf(clean(html).nodes);
const removed = (html: string) => Object.fromEntries(clean(html).removed);
const ATTACHMENT = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04";

function elements(nodes: readonly Node[]): Element[] {
  return nodes.flatMap((node) =>
    typeof node === "string" ? [] : [node, ...elements(node.children)],
  );
}

function depthOf(nodes: readonly Node[]): number {
  let depth = 0;
  let level = nodes;
  while (level.length > 0) {
    depth += 1;
    level = level.flatMap((node) => (typeof node === "string" ? [] : node.children));
  }
  return depth;
}

describe("the text of a note becomes a tree", () => {
  test("of the elements that an editor writes", () => {
    const html =
      "<h1>Title</h1><p>One <strong>bold</strong>, <em>slanted</em>, <u>under</u>, <s>struck</s>, <code>code</code>, x<sub>2</sub> and y<sup>3</sup>.</p>" +
      "<blockquote><p>Quoted</p></blockquote><ul><li><p>a</p></li><li><p>b</p></li></ul>" +
      '<ol start="3"><li><p>c</p></li></ol><p><a href="https://example.org/a?b=1&amp;c=2">link</a><br>next</p>' +
      `<p><img data-attachment="${ATTACHMENT}" alt="A &quot;plot&quot;" width="320" height="200"></p>`;
    expect(made(html)).toBe(html);
    expect(removed(html)).toEqual({});
  });

  test("of elements that the editor does not write", () => {
    const html =
      '<table><caption>Sizes</caption><thead><tr><th>a</th></tr></thead><tbody><tr><td colspan="2">b</td></tr></tbody></table>' +
      "<hr><pre>a\n  b</pre><dl><dt>t</dt><dd>d</dd></dl><p><mark>m</mark><small>s</small><kbd>k</kbd><del>d</del><ins>i</ins></p>";
    expect(made(html)).toBe(html);
    expect(removed(html)).toEqual({});
  });

  test("with its character references read once", () => {
    expect(
      clean("a &amp;lt; b &lt;i&gt; &#60;&#x3c; &eacute;&nbsp;&hellip; &unknown; &amp").nodes,
    ).toEqual(["a &lt; b <i> << é\u00a0… &unknown; &amp"]);
    expect(clean("&#0;&#xD800;&#x110000;&#9;").nodes).toEqual(["\ufffd\ufffd\ufffd\t"]);
    expect(made("1 < 2 & 3 > 2\u00a0")).toBe("1 &lt; 2 &amp; 3 &gt; 2&nbsp;");
  });

  test("with the case of its names folded", () => {
    expect(made('<P><A HREF="https://example.org/">x</A></P>')).toBe(
      '<p><a href="https://example.org/">x</a></p>',
    );
  });

  test("and the plain text of it has a line for each block", () => {
    const { nodes } = clean(
      "<h1>T</h1><p>a<br>b <strong>c</strong></p><ul><li>d</li><li>e</li></ul>",
    );
    expect(plainOf(nodes)).toBe("T\na\nb c\nd\ne");
    expect(plainOf(clean("<div>x<p>a</p>b</div>c").nodes)).toBe("x\na\nb\nc");
  });

  test("and a picture alone in a block adds no line to the plain text", () => {
    const picture = '<img data-attachment="00000000-0000-7000-8000-000000000001">';
    expect(plainOf(clean(`<p>red</p><p>${picture}</p><p>wood</p>`).nodes)).toBe("red\nwood");
  });
});

describe("the form that a style gives", () => {
  test("becomes the element of that form", () => {
    expect(
      made(
        '<p><span style="font-weight:700">a</span> b <span style="font-style: italic; text-decoration: underline line-through">c</span> d' +
          '<span style="vertical-align:super">e</span><span style="VERTICAL-ALIGN: sub">f</span><font style="font-weight:bold">g</font></p>',
      ),
    ).toBe(
      "<p><strong>a</strong> b <em><u><s>c</s></u></em> d<sup>e</sup><sub>f</sub><strong>g</strong></p>",
    );
  });

  test("ends where its element ends", () => {
    expect(
      made(
        '<p><span style="font-weight:bold"><span>a</span>b</span>c<span style="font-style:italic">d</p>e',
      ),
    ).toBe("<p><strong>ab</strong>c<em>d</em></p>e");
  });

  test("and nothing else of the style stays", () => {
    const html =
      '<span style="font-weight:bold;position:fixed;top:0;background:url(https://evil.example/x)">a</span>';
    expect(made(html)).toBe("<strong>a</strong>");
    expect(removed(html)).toEqual({ "style=": 1 });
    expect(removed('<span style="font-weight:bold">a</span>')).toEqual({});
    expect(made('<span style="color:red">a</span>')).toBe("a");
  });

  test("is not bold when the style says so, as a word processor writes it", () => {
    expect(
      made('<b style="font-weight:normal"><p>a <span style="font-weight:700">b</span></p></b>'),
    ).toBe("<p>a <strong>b</strong></p>");
  });

  test("of the older name for struck text", () => {
    expect(made("<strike>a</strike>b")).toBe("<s>a</s>b");
  });
});

describe("an image of pasted text", () => {
  test("names the attachment that the caller makes of its address", () => {
    const seen: string[] = [];
    const { nodes } = clean(
      '<img src="data:image/png;base64,AAAA" alt="a"><img src="https://evil.example/x.png">',
      (address) => {
        seen.push(address);
        return address.startsWith("data:") ? ATTACHMENT : null;
      },
    );
    expect(htmlOf(nodes)).toBe(`<img alt="a" data-attachment="${ATTACHMENT}">`);
    expect(seen).toEqual(["data:image/png;base64,AAAA", "https://evil.example/x.png"]);
  });

  test("keeps the attachment that it names already", () => {
    const other = ATTACHMENT.replace("01a2", "02b3");
    const { nodes } = clean(`<img data-attachment="${ATTACHMENT}" src="x">`, () => other);
    expect(htmlOf(nodes)).toBe(`<img data-attachment="${ATTACHMENT}">`);
  });

  test("is dropped when the caller makes something that is no attachment", () => {
    expect(htmlOf(clean('<img src="x">', () => "javascript:alert(1)").nodes)).toBe("");
  });
});

describe("what a tree never holds", () => {
  test("an element that is not on the list, whose text stays", () => {
    expect(
      made("<font color=red>a</font><center>b</center><x-thing>c</x-thing><marquee>d</marquee>"),
    ).toBe("abcd");
    expect(removed("<font>a</font><x-thing>c</x-thing>")).toEqual({ font: 1, "x-thing": 1 });
  });

  test("an element with the name of a property that every object has", () => {
    const html = "<p>one</p></constructor><constructor>two</constructor>";
    expect(made(html)).toBe("<p>one</p>two");
    expect([...clean(html).removed]).toEqual([["constructor", 1]]);
  });

  test.each([
    ["script", "<script>alert(1)</script>"],
    ["script", "<script>if (a</b>) x()</script>"],
    ["script", "<SCRIPT SRC=//evil.example/x.js></SCRIPT>"],
    ["style", "<style>p { position: fixed }</style>"],
    ["template", "<template><p>held</p></template>"],
    ["iframe", '<iframe src="https://evil.example/">inner</iframe>'],
    ["svg", '<svg onload="x()"><p>in</p><svg><a>deeper</a></svg>still</svg>'],
    ["math", "<math><mi>x</mi><annotation-xml><p>y</p></annotation-xml></math>"],
    ["object", "<object data=x><p>fallback</p></object>"],
    ["noscript", "<noscript><p>none</p></noscript>"],
    ["textarea", "<textarea><p>typed</p></textarea>"],
    ["select", "<select><option>one</option></select>"],
    ["title", "<title>T</title>"],
    ["head", "<head><b>h</b></head>"],
    ["audio", "<audio src=x>no sound</audio>"],
    ["video", "<video><source src=x>no film</video>"],
    ["canvas", "<canvas>no canvas</canvas>"],
    ["button", "<button>press</button>"],
  ])("the element %s or what is inside it", (name, html) => {
    expect(made(`a${html}b`)).toBe("ab");
    expect(removed(html)).toEqual({ [name]: 1 });
  });

  test("the rest of the text after an element that takes it all", () => {
    expect(made("a<plaintext>b</plaintext><p>c</p>")).toBe("a");
    expect(made("a<script>b")).toBe("a");
    expect(made("a<svg>b<p>c")).toBe("a");
  });

  test("an element without an end tag that is not on the list", () => {
    const html =
      '<base href="https://evil.example/"><meta http-equiv="refresh" content="0"><link rel=stylesheet href=x><input name=a><embed src=x>';
    expect(made(`a${html}b`)).toBe("ab");
    expect(removed(html)).toEqual({ base: 1, meta: 1, link: 1, input: 1, embed: 1 });
  });

  test("a form, whose text stays", () => {
    expect(
      made('<form action="https://evil.example/"><label>Name <input name=n></label></form>'),
    ).toBe("Name ");
  });

  test("a comment, a doctype or a processing instruction", () => {
    expect(made("a<!-- <b>x</b> -->b<!doctype html>c<?php x ?>d<![CDATA[e]]>f<!>g</>h")).toBe(
      "abcdfgh",
    );
    expect(made("a<!--b")).toBe("a");
    expect(made("a<!--x--!>b-->c")).toBe("ab--&gt;c");
    expect(removed("a<!--x-->")).toEqual({ "<!--": 1 });
    expect(removed("a<!doctype html>b<?php x ?>c<![CDATA[d]]>e<!>f</>g</3 h>i")).toEqual({
      "<!--": 6,
    });
    expect(removed("<svg><!-- a --><?b?></svg>")).toEqual({ svg: 1 });
  });

  test("the text after a tag that does not end", () => {
    expect(made("<p>kept</p><p>if a<b then the rest")).toBe("<p>kept</p><p>if a</p>");
    expect(removed("<p>kept</p><p>if a<b then the rest")).toEqual({ "<": 1 });
    expect(removed('<p>see <a href="https://example.org/>the rest</a></p>')).toEqual({ "<": 1 });
    expect(removed("<p>a</p then the rest")).toEqual({ "<": 1 });
    expect(removed("<svg><p then the rest")).toEqual({ svg: 1 });
    expect(removed("1 < 2 and a <")).toEqual({});
  });

  test("an attribute that is not on the list of its element", () => {
    const html =
      '<p style="position:fixed;inset:0" class="c" id="root" name="n" onclick="x()" title="t" data-x="1" dir="rtl">a</p>' +
      '<a href="https://example.org/" target="_self" rel="opener" download ping="https://evil.example/">b</a>';
    expect(made(html)).toBe('<p>a</p><a href="https://example.org/">b</a>');
    expect(removed(html)).toMatchObject({
      "style=": 1,
      "onclick=": 1,
      "id=": 1,
      "name=": 1,
      "ping=": 1,
    });
  });

  test("the second of two attributes with one name", () => {
    expect(made('<a href="https://example.org/" href="javascript:alert(1)">a</a>')).toBe(
      '<a href="https://example.org/">a</a>',
    );
    expect(made('<a href="javascript:alert(1)" href="https://example.org/">a</a>')).toBe("a");
  });

  test("more of a description than a thousand characters", () => {
    const [image] = elements(
      clean(`<img data-attachment="${ATTACHMENT}" alt="${"a".repeat(5_000)}">`).nodes,
    );
    expect(image?.attrs["alt"]).toHaveLength(1_000);
  });

  test("half of a pair of code units in the text that it becomes again", () => {
    const cut = `<img data-attachment="${ATTACHMENT}" alt="${"a".repeat(999)}\u{1f600}">`;
    expect(made(cut).isWellFormed()).toBe(true);
    expect(htmlOf(["half \ud83d pair"])).toBe("half \ufffd pair");
  });

  test("an attribute of one element on another", () => {
    expect(
      made(
        `<p href="https://example.org/" data-attachment="${ATTACHMENT}" start="2" colspan="2">a</p>`,
      ),
    ).toBe("<p>a</p>");
  });

  test.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " \u0001javascript:alert(1)",
    "java\tscr\nipt:alert(1)",
    "&#106;avascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "blob:https://example.org/1",
    "file:///etc/passwd",
    "ftp://example.org/",
    "//evil.example/x",
    "/assets/index.js",
    "#top",
    "x",
    "",
    "https://",
    "https://not an address",
    "https://exa%20mple.org/",
  ])("a link to %j, whose text stays", (address) => {
    const html = `<a href="${address.replaceAll("<", "&lt;")}">t</a>`;
    expect(made(html)).toBe("t");
    expect(removed(html)).toEqual({ address: 1 });
  });

  test("a link without an address", () => {
    expect(made("<a name=top>t</a>")).toBe("t");
    expect(made('<a href="mailto:">t</a>')).toBe("t");
  });

  test("but a link to a page or a mailbox", () => {
    expect(made('<a href=" HTTPS://Example.org/a b">t</a>')).toBe(
      '<a href="https://example.org/a%20b">t</a>',
    );
    expect(made('<a href="http://example.org">t</a>')).toBe('<a href="http://example.org/">t</a>');
    expect(made('<a href="https://[2001:db8::1]:8443/x">t</a>')).toBe(
      '<a href="https://[2001:db8::1]:8443/x">t</a>',
    );
    expect(made('<a href="https://xn--bcher-kva.example/">t</a>')).toBe(
      '<a href="https://xn--bcher-kva.example/">t</a>',
    );
    expect(made('<a href="mailto:a@example.org">t</a>')).toBe(
      '<a href="mailto:a@example.org">t</a>',
    );
  });

  test("an image that names no attachment", () => {
    for (const html of [
      '<img src="https://evil.example/pixel.gif">',
      '<img src="data:image/png;base64,AAAA" alt="a">',
      '<img data-attachment="../../x" src="x">',
      `<img data-attachment="${ATTACHMENT.toUpperCase()}">`,
      "<img>",
      '<picture><source srcset="https://evil.example/a 1x"><img srcset="https://evil.example/a 1x"></picture>',
    ]) {
      expect(made(`a${html}b`)).toBe("ab");
      expect(removed(html)).toMatchObject({ image: 1 });
    }
  });

  test("an address or a size on an image that names one", () => {
    expect(
      made(
        `<img src="https://evil.example/a.png" srcset="https://evil.example/b 2x" data-attachment="${ATTACHMENT}" width="100%" height="99999" alt="a">`,
      ),
    ).toBe(`<img data-attachment="${ATTACHMENT}" alt="a">`);
    expect(made(`<img data-attachment="${ATTACHMENT}" width="0" height="-3">`)).toBe(
      `<img data-attachment="${ATTACHMENT}">`,
    );
  });

  test("a number in another form than digits", () => {
    for (const start of ["1e2", "2.5", " 7", "0x10", "+3", "٣"]) {
      expect(made(`<ol start="${start}"><li>a</li></ol>`)).toBe("<ol><li>a</li></ol>");
    }
  });

  test("a number that is none", () => {
    expect(made('<ol start="1e9"><li>a</li></ol><ol start="-2"><li>b</li></ol>')).toBe(
      '<ol><li>a</li></ol><ol start="-2"><li>b</li></ol>',
    );
    expect(made('<table><tr><td colspan="5000" rowspan="x">a</td></tr></table>')).toBe(
      "<table><tr><td>a</td></tr></table>",
    );
  });

  test("an item, a row or a cell outside its list or table", () => {
    expect(
      made("<li>a</li><td>b</td><tr>c</tr><tbody>d</tbody><dd>e</dd><figcaption>f</figcaption>"),
    ).toBe("abcdef");
    expect(made("<table><td>a</td></table>")).toBe("<table>a</table>");
  });

  test("more levels than the limit, and the text below stays", () => {
    const deep = "<div>".repeat(LIMITS.depth + 50) + "x" + "</div>".repeat(LIMITS.depth + 50);
    const { nodes, removed: taken } = clean(deep);
    expect(depthOf(nodes)).toBe(LIMITS.depth + 1);
    expect(plainOf(nodes)).toBe("x");
    expect(taken.get("too deep")).toBe(50);
  });

  test("more elements than the limit, and the text stays", () => {
    const many = "<b>x</b>".repeat(LIMITS.elements + 10);
    const { nodes, removed: taken } = clean(many);
    expect(elements(nodes)).toHaveLength(LIMITS.elements);
    expect(plainOf(nodes)).toBe("x".repeat(LIMITS.elements + 10));
    expect(taken.get("too many")).toBe(10);
  });
});

describe("broken nesting", () => {
  test.each([
    ["<p>a<p>b", "<p>a</p><p>b</p>"],
    ["<p>a<div>b</div>c", "<p>a</p><div>b</div>c"],
    ["<p><b>a<p>b", "<p><b>a</b></p><p>b</p>"],
    ["<ul><li>a<li>b</ul>", "<ul><li>a</li><li>b</li></ul>"],
    ["<ul><li>a<ul><li>b</ul><li>c</ul>", "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>"],
    [
      "<table><tr><td>a<td>b<tr><td>c</table>",
      "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>",
    ],
    [
      "<table><thead><tr><th>a<tbody><tr><td>b</table>",
      "<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>",
    ],
    ["<dl><dt>a<dd>b<dt>c</dl>", "<dl><dt>a</dt><dd>b</dd><dt>c</dt></dl>"],
    ["<h1>a<h2>b", "<h1>a</h1><h2>b</h2>"],
    ["<b><i>a</b>b</i>c", "<b><i>a</i></b>bc"],
    ["a</p></div></b>b", "ab"],
    [
      '<a href="https://example.org/1">a<a href="https://example.org/2">b',
      '<a href="https://example.org/1">a</a><a href="https://example.org/2">b</a>',
    ],
    ["<table><tr><td><p>a</td></tr></table></p>b", "<table><tr><td><p>a</p></td></tr></table>b"],
    ["<p>a</p", "<p>a</p>"],
    ["<p>a<b", "<p>a</p>"],
    ["<p title=\"a>b\">c<b title='>'>d", "<p>c<b>d</b></p>"],
    ['<p a="1>b</p>', ""],
    ["a < b <3 c <= d", "a &lt; b &lt;3 c &lt;= d"],
    ["<p/>a<br/>b", "<p>a<br>b</p>"],
    [
      "<ul><li><table><tr><td>a</li>b</td></tr></table>c</li></ul>",
      "<ul><li><table><tr><td>ab</td></tr></table>c</li></ul>",
    ],
    ['<title><p title="</title>after">', 'after"&gt;'],
    ['<textarea><b title="</textarea>after">', 'after"&gt;'],
  ])("%j is closed as %j", (html, expected) => {
    expect(made(html)).toBe(expected);
  });
});

describe("a tree that was made", () => {
  const corpus = [...attacks.map(({ html }) => html), ...randomTexts(400)];

  test.each(corpus.map((html, at) => [at, html] as const))(
    "passes unchanged a second time: %i",
    (_, html) => {
      const first = clean(html);
      const second = clean(htmlOf(first.nodes));
      expect(second.nodes).toEqual(first.nodes);
      expect([...second.removed]).toEqual([]);
    },
  );

  test("holds only the allowed elements, attributes and addresses", () => {
    const allowed: Record<string, readonly string[]> = {
      a: ["href"],
      img: ["data-attachment", "alt", "width", "height"],
      ol: ["start"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    };
    const tags =
      "a b blockquote br caption cite code dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small strong sub sup table tbody td tfoot th thead tr u ul var";
    for (const html of corpus) {
      for (const { tag, attrs } of elements(clean(html).nodes)) {
        expect(tags.split(" ")).toContain(tag);
        for (const [name, value] of Object.entries(attrs)) {
          expect(allowed[tag] ?? []).toContain(name);
          if (name === "href") {
            expect(value).toMatch(/^(https?:\/\/|mailto:)/);
          }
        }
      }
    }
  });

  test("is made in a time that grows with the depth", { timeout: 60_000 }, () => {
    const nested = "<div><b><span>".repeat(200_000) + "x";
    const millis = cpuMillis(() => expect(plainOf(clean(nested).nodes)).toBe("x"));
    expect(millis).toBeLessThan(5_000);
  });

  test.each([
    ["<script>", ""],
    ["<svg>", ""],
    ["<!--", ""],
    ["<!--a-->", ""],
    ["<!--a--!>", ""],
    ["<!--a--!>", "-->"],
    ["<p a='", ""],
    ['<a href="', ""],
    ["</", ""],
    ["<", ""],
    ["</a>", ""],
    ["<li>", ""],
    ["<td>", ""],
    ["<span style='font-weight:bold'>", ""],
    ["&amp;", ""],
    ["<![CDATA[x]]>", ""],
    ["<script></script>", ""],
    ["<svg></svg>", ""],
  ])(
    "is made in a time that grows with the length, of %s 300,000 times before %s",
    { timeout: 60_000 },
    (piece, end) => {
      const text = piece.repeat(300_000) + end;
      expect(cpuMillis(() => clean(text))).toBeLessThan(5_000);
    },
  );
});

function randomTexts(count: number): string[] {
  const random = mulberry(1304);
  const pieces = [
    "<p>",
    "</p>",
    "<b>",
    "</b>",
    "<i>",
    "<li>",
    "</li>",
    "<ul>",
    "</ul>",
    "<ol start=2>",
    "</ol>",
    "<table>",
    "<tr>",
    "<td>",
    "</td>",
    "</table>",
    "<a href='https://example.org/'>",
    "</a>",
    "<a href=javascript:x>",
    "<script>",
    "</script>",
    "<svg>",
    "</svg>",
    "<div>",
    "</div>",
    "<br>",
    "<h1>",
    "</h1>",
    "<blockquote>",
    "</blockquote>",
    "<pre>",
    "</pre>",
    "text ",
    "&amp;",
    "&lt;b&gt;",
    "<",
    ">",
    '"',
    "'",
    "<!--",
    "-->",
    "<img data-attachment='01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04'>",
    "<img src=x onerror=y>",
    "<span style='x'>",
    "</span>",
    "<dl>",
    "<dt>",
    "<dd>",
    "<thead>",
    "<tbody>",
    "<th>",
    "<caption>",
    "<figure>",
    "<figcaption>",
    "<hr>",
    "\u00a0",
    "<x-y>",
    "</x-y>",
    "<p onclick=x>",
    "<h2>",
    "<h3>",
    "</h3>",
    "<template>",
    "</template>",
    "<style>",
    "</style>",
  ];
  return Array.from({ length: count }, () =>
    Array.from(
      { length: 1 + Math.floor(random() * 30) },
      () => pieces[Math.floor(random() * pieces.length)],
    ).join(""),
  );
}
