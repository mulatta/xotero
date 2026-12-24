import { describe, expect, test } from "vitest";
import { everyKind } from "../../test/papers.ts";
import type { Shape, Turn } from "../host/book.ts";
import { Paper } from "../host/paper.ts";
import {
  anchorAt,
  boundsOnScreen,
  GAP,
  layoutOf,
  matrixOf,
  pageAt,
  placeOfAnchor,
  PX,
  type Sheets,
  sizeOf,
  toPage,
  toScreen,
} from "./layout.ts";

const letter: Shape = { view: [0, 0, 612, 792], turn: 0, unit: 1 };
const wide: Shape = { view: [50, 80, 650, 380], turn: 90, unit: 2 };
const turns: Turn[] = [0, 90, 180, 270];
const sheets: Sheets = { pages: 4, first: letter, known: new Map([[2, wide]]) };
const window = { zoom: 1, turn: 0, wide: 1000, high: 700 } as const;

describe("a place on a page", () => {
  test.each(turns)("comes back from the screen, turned by %i", (by) => {
    const matrix = matrixOf(wide, by);
    const [x, y] = toPage(matrix, toScreen(matrix, [123.4, 98.7]));
    expect([x, y].map((n) => Math.round(n * 1000) / 1000)).toEqual([123.4, 98.7]);
    expect(boundsOnScreen(matrix, wide.view).map(Math.round)).toEqual(
      [0, 0, ...sizeOf(wide, by)].map(Math.round),
    );
  });

  test("is where PDF.js draws it", async () => {
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf = await getDocument({ data: everyKind(), verbosity: 0 }).promise;
    const paper = await Paper.open({ file: new Blob([everyKind()]) });
    for (const index of [0, 3, 4]) {
      const page = await pdf.getPage(index + 1);
      const shape = await paper.shape(index);
      for (const by of turns) {
        const rotation = (page.rotate + by) % 360;
        const theirs = page.getViewport({ scale: PX, rotation }).transform as number[];
        const ours = matrixOf(shape, by);
        expect(ours.map((n, at) => Math.abs(n - (theirs[at] ?? 0)) < 1e-6)).toEqual(
          Array(6).fill(true),
        );
      }
    }
  });
});

describe("the pages below each other", () => {
  test("have their own sizes, and the first one's until they are known", () => {
    const { tops, high } = layoutOf(sheets, window);
    expect(Array.from(tops)).toEqual([
      GAP,
      GAP * 2 + 1056,
      GAP * 3 + 2112,
      GAP * 4 + 2112 + 1600,
      GAP * 5 + 3168 + 1600,
    ]);
    expect(high).toBe(GAP * 5 + 3168 + 1600);
  });

  test("fit the window by width or as a whole", () => {
    const one = { pages: 1, first: letter, known: new Map() };
    expect(layoutOf(one, { ...window, zoom: "width" }).scale).toBeCloseTo((1000 - 2 * GAP) / 816);
    expect(layoutOf(one, { ...window, zoom: "page" }).scale).toBeCloseTo((700 - 2 * GAP) / 1056);
  });

  test("never get higher than a browser can show", () => {
    const many = { pages: 20_000, first: letter, known: new Map() };
    expect(layoutOf(many, { ...window, zoom: 5 }).high).toBeLessThan(16_000_000);
    expect(layoutOf({ ...many, pages: 1000 }, { ...window, zoom: 5 }).scale).toBe(5);
  });

  test("never get smaller than a tenth", () => {
    expect(layoutOf(sheets, { ...window, zoom: "page", high: 30 }).scale).toBe(0.1);
  });

  test("are found by a height", () => {
    const layout = layoutOf(sheets, window);
    expect([-5, 0, 1067, 1080, 99_999].map((y) => pageAt(layout, y))).toEqual([0, 0, 0, 1, 3]);
  });

  test("keep what is on the screen when they are drawn at another size", () => {
    const before = layoutOf(sheets, window);
    const anchor = anchorAt(before, (before.tops[2] ?? 0) + 800);
    const after = layoutOf({ ...sheets, known: new Map() }, { ...window, zoom: 2 });
    expect(anchor.page).toBe(2);
    expect(anchorAt(after, placeOfAnchor(after, anchor)).page).toBe(2);
    expect(placeOfAnchor(before, anchor)).toBeCloseTo((before.tops[2] ?? 0) + 800);
  });
});
