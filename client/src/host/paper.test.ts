import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeEach, expect, test, vi } from "vitest";
import {
  everyKind,
  hebrew,
  japanese,
  lockedPaper,
  manyPages,
  Objects,
  target,
} from "../../test/papers.ts";
import { line, pdf, pdfOf, stream } from "../../test/pdf.ts";
import { countIn, find, needleOf } from "../reader/words.ts";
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
