import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeEach, expect, test, vi } from "vitest";
import {
  everyKind,
  headsLast,
  hebrew,
  japanese,
  lockedPaper,
  manyPages,
  Objects,
  review,
  target,
} from "../../test/papers.ts";
import { line, pdf, pdfOf, stream } from "../../test/pdf.ts";
import type { AnnotationRow } from "../core/read/annotations.ts";
import { metOn, spanOf } from "../reader/ends.ts";
import { marksOf } from "../reader/marks.ts";
import { orderOf, type Point } from "../reader/position.ts";
import {
  countIn,
  find,
  firstOf,
  lineAround,
  nearest,
  needleOf,
  partOn,
  picked,
  type Span,
  textOf,
  wordAround,
} from "../reader/words.ts";
import type { Words } from "./glyphs.ts";
import { Heavy, Paper } from "./paper.ts";

const fetched: string[] = [];

beforeEach(async () => {
  fetched.length = 0;
  const { readFile } = await import("node:fs/promises" as string);
  vi.stubGlobal("fetch", async (address: string) => {
    const name = address.split("?")[0]?.split("/node_modules/")[1];
    fetched.push(name ?? address);
    return new Response(await readFile(`node_modules/${name}`));
  });
  return () => vi.unstubAllGlobals();
});

const opened = (bytes: Uint8Array<ArrayBuffer>) => Paper.open({ file: new Blob([bytes]) });

const whole = ({ text }: Words) => text.join("");
const textOfLines = ({ text, lines }: Words) =>
  Array.from(lines, (from, at) => text.slice(from, lines[at + 1]).join(""));
function around({ text, boxes }: Words, word: string): number[] {
  const letters = text.join("");
  const at = letters.indexOf(word);
  expect(at, `${word} in ${letters}`).toBeGreaterThan(-1);
  const corners = Array.from({ length: word.length }, (_, n) => {
    const [x = 0, y = 0, ux = 0, uy = 0, vx = 0, vy = 0] = boxes.subarray((at + n) * 6);
    return [
      [x, y],
      [x + ux + vx, y + uy + vy],
    ];
  }).flat();
  const [xs, ys] = [0, 1].map((axis) => corners.map((corner) => corner[axis] ?? 0));
  return [
    Math.min(...(xs ?? [])),
    Math.min(...(ys ?? [])),
    Math.max(...(xs ?? [])),
    Math.max(...(ys ?? [])),
  ].map(Math.round);
}

test("a file tells its pages, their labels and its headings", async () => {
  const paper = await opened(everyKind());
  expect(await paper.contents()).toEqual({
    pages: 6,
    first: { view: [0, 0, 612, 792], turn: 0, unit: 1 },
    labels: ["i", "ii", "1", "2", "3", "4"],
  });
  expect(await paper.shape(3)).toEqual({ view: [50, 80, 650, 830], turn: 90, unit: 1 });
  expect(await paper.shape(4)).toEqual({ view: [50, 80, 650, 830], turn: 0, unit: 1.5 });
  expect(await paper.outline()).toEqual([
    { title: "Two columns", depth: 0, goal: { page: 0, y: 792 } },
    { title: "The scan", depth: 0, goal: { page: 5, y: 700 } },
  ]);
});

test("a file whose page labels are broken opens with the numbers of its pages", async () => {
  const catalog = "/PageLabels << /Nums [0 << /S /Nonsense >>] >>";
  const paper = await opened(pdf([line("River")], { catalog }));
  expect(await paper.contents()).toMatchObject({ pages: 1, labels: null });
});

test("a link leads to a page of the file or to an address of the web, and nowhere else", async () => {
  const paper = await opened(everyKind());
  expect(await paper.links(0)).toEqual([
    { box: [72, 734, 300, 756], goal: { url: "https://example.org/paper" } },
    { box: [320, 734, 500, 756], goal: { page: 5, y: 700 } },
  ]);
});

test("the letters of a column follow each other", async () => {
  const words = await (await opened(everyKind())).words(0);
  expect(whole(words)).toContain(`so that the ${target} stay here`);
  const [x, y, X, Y] = around(words, target) as [number, number, number, number];
  expect([x > 360, X < 470, y, Y]).toEqual([true, true, 628, 639]);
});

test("vertical text runs down, and the side of its line is on the right", async () => {
  const words = await (await opened(everyKind())).words(1);
  const { before, target, after } = japanese;
  expect(textOfLines(words)[1]).toBe(before + target + after);
  const from = 700 - before.length * 16;
  expect(around(words, target)).toEqual([462, from - 32, 478, from]);
  const at = whole(words).indexOf(target);
  expect(Array.from(words.boxes.subarray(at * 6, at * 6 + 6), (n) => Math.round(n) + 0)).toEqual([
    478,
    from,
    0,
    -16,
    -16,
    0,
  ]);
});

test("text from right to left is in the order of reading, with the numbers and Latin words in theirs", async () => {
  const words = await (await opened(everyKind())).words(2);
  const [one, two, three, four] = hebrew.around;
  expect(textOfLines(words)).toEqual([
    `${one} ${two} ${three} ${four}`,
    `${one} ${hebrew.target} PDF 17 ${four}`,
    `${two} ${one} ${three}`,
  ]);
  const [first, second] = [0, 1].map(
    (n) => words.boxes[(whole(words).indexOf(hebrew.target) + n) * 6],
  );
  expect(first).toBeGreaterThan(second ?? Number.NaN);
});

test("letters on a turned page and in a cropped one have the place that the file gives them", async () => {
  const paper = await opened(everyKind());
  const turned = await paper.words(3);
  expect(whole(turned)).toBe(`select the ${target} and nothing else`);
  const [x, , X] = around(turned, target);
  expect([x, X]).toEqual([87, 103]);
  const [, y, , Y] = around(await paper.words(4), target);
  expect([y, Y]).toEqual([697, 713]);
});

const linesOn = async (content: string) =>
  textOfLines(await (await opened(pdf([content]))).words(0));
const row = (x: number, y: number, text: string) => `BT /F1 10 Tf ${x} ${y} Td (${text}) Tj ET`;
const columnsApart = (step: number) => {
  const column = (x: number, name: string) =>
    `BT /F1 10 Tf ${x} 700 Td (${name}1) Tj 0 -14 Td (${name}2) Tj 0 -${step} Td (${name}3) Tj ET`;
  return `${column(72, "a")} ${column(320, "b")}`;
};

test("the letters of a page keep the order of the file, wherever the file has its head and its columns", async () => {
  const paper = await opened(headsLast());
  const [first, second] = [await paper.words(0), await paper.words(1)];
  const lines = textOfLines(first);
  expect([lines[0], lines.at(-2), lines.at(-1)]).toEqual([
    review.caption,
    review.heads[0],
    review.feet[0],
  ]);
  expect(["Figure", "picture", review.last[1]].map((word) => whole(first).indexOf(word))).toEqual([
    0,
    12,
    review.lastAt,
  ]);
  expect([textOfLines(second)[0], textOfLines(second).at(-2)]).toEqual([
    review.first.join(""),
    review.heads[1],
  ]);
  for (const step of [28, 84]) {
    expect(await linesOn(columnsApart(step))).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"]);
  }
  expect(
    await linesOn([row(72, 700, "body"), row(72, 752, "head"), row(72, 40, "foot")].join(" ")),
  ).toEqual(["body", "head", "foot"]);
});

const middle = (words: Words, word: string, share = 0.5): Point => {
  const [x, y, X, Y] = around(words, word) as [number, number, number, number];
  return [x + (X - x) * share, (y + Y) / 2];
};
const dragOn = (words: Words, page: number, ...points: Point[]) =>
  spanOf(
    metOn(
      async () => words,
      points.map((point) => ({ page, point })),
    ),
  );
const taken = (words: Words, span: Span | null, page = 0) =>
  span && textOf(words, ...partOn(span, page, words.text.length));

test("a drag from one letter to another ends where the nearest letters are, on each kind of page", async () => {
  const paper = await opened(everyKind());
  for (const page of [0, 1, 2, 3, 4]) {
    const words = await paper.words(page);
    const count = words.text.length;
    const within = (at: number, share: number): Point => {
      const [x = 0, y = 0, ux = 0, uy = 0, vx = 0, vy = 0] = words.boxes.subarray(
        at * 6,
        at * 6 + 6,
      );
      return [x + ux * share + vx / 2, y + uy * share + vy / 2];
    };
    const places = Array.from({ length: 24 }, (_, n) =>
      within((n * 37) % count, n % 2 === 0 ? 0.25 : 0.75),
    );
    for (const [n, from] of places.entries()) {
      const to = places[(n * 7 + 3) % places.length] as Point;
      expect([page, from, to, await dragOn(words, page, from, to)]).toEqual([
        page,
        from,
        to,
        { from: { page, at: nearest(words, from) }, to: { page, at: nearest(words, to) } },
      ]);
    }
  }
});

test("a drag inside a picture takes nothing, whatever lies beside and under the picture", async () => {
  const words = await (await opened(headsLast())).words(0);
  const inside: Point[] = [
    [85, 575],
    [270, 575],
    [270, 615],
    [85, 615],
    [102, 579],
    [257, 681],
    [150, 695],
  ];
  for (const from of inside) {
    for (const to of inside) {
      expect([from, to, await dragOn(words, 0, from, to)]).toEqual([from, to, null]);
    }
  }
  expect(await dragOn(words, 0, ...inside)).toBeNull();
  const [left, right] = [middle(words, "picture", 0), middle(words, "picture", 1)];
  expect(taken(words, await dragOn(words, 0, [left[0], 640], left, right))).toBe("picture");
  expect(taken(words, await dragOn(words, 0, right, left, [left[0], 640]))).toBe("picture");
});

test("a drag down one column takes nothing of the column beside it", async () => {
  for (const step of [84, 28]) {
    const words = await (await opened(pdf([columnsApart(step)]))).words(0);
    const span = await dragOn(words, 0, middle(words, "a1", 0), middle(words, "a3", 1));
    expect([step, taken(words, span)]).toEqual([step, "a1 a2 a3"]);
  }
});

const stored = (record: string, order: string) =>
  ({
    record,
    cells: new Proxy(
      {},
      { get: (_, field) => ({ text: "here", value: { order }[field as "order"] ?? null }) },
    ),
    trashed: { text: "here", value: false },
  }) as unknown as AnnotationRow;

test("a mark of the older client and a new one on the same line stand in the list as their letters do", async () => {
  const words = await (await opened(headsLast())).words(0);
  const older = stored("older", orderOf(0, 12, 242));
  const made = async (word: string) => {
    const span = await dragOn(words, 0, middle(words, word, 0), middle(words, word, 1));
    const part = partOn(span as Span, 0, words.text.length);
    return [textOf(words, ...part), orderOf(0, firstOf(words, ...part), 242)] as const;
  };
  expect(await made("picture")).toEqual(["picture", "000000|000012|000242"]);
  const [text, order] = await made("Figure");
  expect([text, order]).toEqual(["Figure", "000000|000000|000242"]);
  expect(marksOf([older, stored("newer", order)]).map(({ record }) => record)).toEqual([
    "newer",
    "older",
  ]);
  expect([nearest(words, [72, 545]), nearest(words, [73, 545])]).toEqual([0, 0]);
});

test("the search counts a phrase that the reader can show, also over the end of the columns", async () => {
  const paper = await opened(headsLast());
  const [words, text] = [await paper.words(0), await paper.text(0)];
  for (const [phrase, count] of [
    ["this sheet The review", 1],
    ["this sheet Printed", 0],
    [review.caption, 1],
  ] as const) {
    const needle = needleOf(phrase);
    expect([phrase, find(words, needle).length, countIn(text, needle)]).toEqual([
      phrase,
      count,
      count,
    ]);
  }
});

test("a scan has no letters", async () => {
  expect((await (await opened(everyKind())).words(5)).text).toEqual([]);
});

test("letters that a file moves, stretches and lifts are where they are drawn", async () => {
  const content = `q 2 0 0 2 10 20 cm BT /F1 10 Tf 50 Tz 3 Ts 1 Tc 5 Tw 14 TL 1 0 0 1 5 6 Tm (ab c) Tj T* (d) Tj ET Q
BT /F1 10 Tf 300 300 Td [(ab) -1000 (c)] TJ 0 -20 TD (e) Tj T* (f) Tj ET`;
  const { text, boxes, lines } = await (await opened(pdf([content]))).words(0);
  expect(text.join("")).toBe("ab cdab cef");
  expect(Array.from(lines)).toEqual([0, 4, 5, 9, 10]);
  const place = (n: number) =>
    [boxes[n * 6], boxes[n * 6 + 2]].map((at) => Math.round((at ?? 0) * 100) / 100);
  const drop = (n: number) => Math.round((boxes[n * 6 + 1] ?? 0) * 10) / 10;
  expect([0, 4, 5, 9, 10].map(drop)).toEqual([33.8, 5.8, 297.9, 277.9, 257.9]);
  expect(place(0)).toEqual([20, 5.56]);
  expect(place(1)).toEqual([26.56, 5.56]);
  expect(place(3)).toEqual([20 + 2 * (5.56 + 1 + 5.56 + 1 + 2.78 + 1 + 5) * 0.5, 5]);
  expect(place(5)).toEqual([300, 5.56]);
  expect(place(8)).toEqual([300 + 11.12 + 10, 5]);
});

test("a long file gives its pages and fonts back, and goes on", async () => {
  const other = await getDocument({ data: pdf([line("Other")]) }).promise;
  const given = vi.spyOn(Object.getPrototypeOf(await other.getPage(1)), "cleanup");
  const paper = await opened(pdf(Array.from({ length: 150 }, (_, at) => line(`Page ${at}`))));
  fetched.length = 0;
  for (let page = 0; page < 150; page += 1) {
    expect(whole(await paper.words(page))).toBe(`Page ${page}`);
    if (page === 100) {
      expect(given).toHaveBeenCalledTimes(89);
      expect(fetched).toHaveLength(1);
    }
  }
  expect(fetched).toHaveLength(2);
  expect(whole(await paper.words(0))).toBe("Page 0");
});

test("letters outside of the page are none of its letters", async () => {
  const content = `${line("Page")} BT /F1 12 Tf 72 900 Td (Above) Tj ET`;
  expect(whole(await (await opened(pdf([content]))).words(0))).toBe("Page");
});

const withForm = (content: string, more = "") =>
  pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ${more}
      /Resources << /Font << /F1 5 0 R >> /XObject << /X 6 0 R >> >> >>`,
    stream(content),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(
      line("Form"),
      `/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Matrix [1 0 0 1 100 -200]
       /Resources << /Font << /F1 5 0 R >> >> `,
    ),
  ]);

test("letters in a form have the place that the form gives them, and the ones after it have theirs", async () => {
  const paper = await opened(withForm(`/X Do ${line("Page")}`));
  const { text, boxes } = await paper.words(0);
  expect(text.join("")).toBe("FormPage");
  expect([boxes[0], boxes[24]]).toEqual([172, 72]);
  expect((boxes[25] ?? 0) - (boxes[1] ?? 0)).toBeCloseTo(200);
});

test("a click on the last letter of a word takes that word and that line, wherever the file has them", async () => {
  const words = await (await opened(withForm(`/X Do ${line("Page")}`))).words(0);
  const read = (part: readonly [number, number] | null) =>
    part === null ? null : textOf(words, ...part);
  for (const word of ["Page", "Form"]) {
    const end = middle(words, word, 0.97);
    expect([read(picked(words, end, wordAround)), read(picked(words, end, lineAround))]).toEqual([
      word,
      word,
    ]);
  }
});

test("the letters of an annotation in the file are none of the page", async () => {
  const note =
    "/Annots [<< /Type /Annot /Subtype /FreeText /Rect [0 0 612 792] /AP << /N 6 0 R >> >>]";
  const paper = await opened(withForm(line("Page"), note));
  expect(whole(await paper.words(0))).toBe("Page");
});

test("letters of a font that a file draws itself have their own width", async () => {
  const font = `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.01 0 0 0.01 0 0]
    /FirstChar 97 /LastChar 97 /Widths [60] /CharProcs << /a 4 0 R >> /Resources << >>
    /Encoding << /Type /Encoding /Differences [97 /a] >> >>`;
  const { boxes } = await (await opened(pdf([line("aa")], { font }))).words(0);
  expect([boxes[2], boxes[6]]).toEqual([expect.closeTo(7.2), expect.closeTo(79.2)]);
});

test("a font that is not in the file comes from the client, and not from the device", async () => {
  await (await opened(pdf([line("Page")]))).words(0);
  expect(fetched).toEqual(["pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"]);
});

test("a file with a password asks for it, and opens with the right one", async () => {
  const file = new Blob([lockedPaper()]);
  await expect(Paper.open({ file })).rejects.toThrow(/password/);
  await expect(Paper.open({ file }, "lake")).rejects.toThrow(/password/);
  const paper = await Paper.open({ file }, "river");
  expect(await paper.contents()).toMatchObject({ pages: 1 });
});

test("a form of XFA is not read, so the pages of the file show", async () => {
  const xfa = `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">
    <template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="a" layout="tb">
      <pageSet><pageArea><contentArea w="400pt" h="500pt"/><medium short="400pt" long="500pt"/></pageArea></pageSet>
      <subform name="b" w="100pt" h="100pt"><draw w="50pt" h="20pt"><value><text>Form</text></value></draw></subform>
    </subform></template></xdp:xdp>`;
  const catalog = "/NeedsRendering true /AcroForm << /Fields [] /XFA 8 0 R >> ";
  const paper = await opened(pdf([line("Page"), xfa], { catalog }));
  expect(await paper.contents()).toMatchObject({ pages: 2, first: { view: [0, 0, 612, 792] } });
});

test("the search counts what the page shows, also in a line of two directions", async () => {
  const paper = await opened(everyKind());
  const [words, text] = [await paper.words(2), await paper.text(2)];
  const [one, , , four] = hebrew.around;
  for (const phrase of [`${hebrew.target} PDF 17`, `17 ${four}`, `${one} ${hebrew.target}`]) {
    const needle = needleOf(phrase);
    expect([phrase, find(words, needle).length, countIn(text, needle)]).toEqual([phrase, 1, 1]);
  }
});

test("a file that claims more than 100,000 pages does not open", async () => {
  expect(await (await opened(manyPages(100_000))).contents()).toMatchObject({ pages: 100_000 });
  await expect((await opened(manyPages(100_001))).contents()).rejects.toThrow(Heavy);
});

const outlined = (count: number, isDeep: boolean) => {
  const objects = new Objects();
  const root = objects.add("");
  const all = Array.from({ length: count }, () => objects.add(""));
  all.forEach((at, n) => {
    const next = all[n + 1];
    const more = next === undefined ? "" : `/${isDeep ? "First" : "Next"} ${next} 0 R`;
    objects.set(
      at,
      `<< /Title (${n}) /Parent ${isDeep ? (all[n - 1] ?? root) : root} 0 R ${more} >>`,
    );
  });
  objects.set(root, `<< /Type /Outlines /First ${all[0]} 0 R >>`);
  const page = objects.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>");
  return objects.close([page], `/Outlines ${root} 0 R `);
};

test("a table of contents ends at 5,000 headings and at the thirteenth level", async () => {
  expect(await (await opened(outlined(5_001, false))).outline()).toHaveLength(5_000);
  const deep = await (await opened(outlined(20, true))).outline();
  expect(deep.map(({ depth }) => depth)).toEqual(Array.from({ length: 13 }, (_, n) => n));
});

test("a scan gets the decoder for its pictures from the client", async () => {
  const size = `\xffQ${"\0".repeat(7)}\x08\0\0\0\x08${"\0".repeat(25)}\x01`;
  const picture = (filter: string) =>
    stream(
      size,
      `/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /${filter} `,
    );
  const paper = await opened(
    pdfOf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R
        /Resources << /XObject << /A 5 0 R /B 6 0 R >> >> >>`,
      stream("/A Do /B Do"),
      picture("JPXDecode"),
      picture("JBIG2Decode"),
    ]),
  );
  await paper.words(0);
  expect(fetched.toSorted()).toEqual([
    "pdfjs-dist/wasm/jbig2.wasm",
    "pdfjs-dist/wasm/openjpeg.wasm",
  ]);
});
