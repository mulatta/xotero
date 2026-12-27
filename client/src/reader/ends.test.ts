import { describe, expect, test } from "vitest";
import type { Shape, Words } from "../host/book.ts";
import { type Met, metOn, spanOf } from "./ends.ts";
import { GAP, layoutOf } from "./layout.ts";
import type { Point } from "./position.ts";
import { cut, type PagePoint } from "./view.ts";
import { partOn, type Span, selectedOn, textOf } from "./words.ts";

type Row = readonly [
  text: string,
  x: number,
  y: number,
  way?: "right" | "left" | "down",
  high?: number,
];

function page(...rows: Row[]): Words {
  const lines: number[] = [];
  const text: string[] = [];
  const boxes: number[] = [];
  for (const [row, x, y, way, high = 12] of rows) {
    lines.push(text.length);
    [...row].forEach((letter, at) => {
      text.push(letter);
      boxes.push(
        ...(way === "down"
          ? [x, y - at * 10, 0, -10, -high, 0]
          : way === "left"
            ? [x - at * 10, y, -10, 0, 0, high]
            : [x + at * 10, y, 10, 0, 0, high]),
      );
    });
  }
  return { text, boxes: Float64Array.from(boxes), lines: Uint32Array.from(lines) };
}

const on = (page: number, ...points: Point[]): PagePoint[] =>
  points.map((point) => ({ page, point }));
const over =
  (...pages: Words[]) =>
  (way: readonly PagePoint[], before?: Met) =>
    metOn(async (at) => pages[at] ?? Promise.reject(new Error("unread")), way, before);
const drag = (words: Words, ...points: Point[]) => spanOf(over(words)(on(0, ...points)));
const ends = (span: Span | null) => span && [span.from.at, span.to.at];
const swiped = (pages: number, [wide, high]: Point, zoom: number) => {
  const first: Shape = { view: [0, 0, wide, high], turn: 0, unit: 1 };
  const layout = layoutOf(
    { pages, first, known: new Map() },
    { zoom, turn: 0, wide: 1000, high: 800 },
  );
  return (from: PagePoint, to: PagePoint) => [from, ...cut(layout, 0, () => GAP, from, to)];
};
const taken = (span: Span | null, ...pages: Words[]) =>
  span && pages.map((words, at) => textOf(words, ...partOn(span, at, words.text.length)));

const one = page(["The first line", 100, 200]);
const two = page(["The first line", 100, 200], ["and the second", 100, 180]);
const apart = page(["above the picture", 100, 400], ["under the picture", 100, 200]);
const numbered = page(
  ["left one here", 100, 400],
  ["left two here", 100, 350],
  ["right two", 280, 350],
  ["7", 255, 50],
);
const sheet = () =>
  page(
    ["body one", 100, 400],
    ["body two", 100, 386],
    ["the head", 100, 600],
    ["the foot", 100, 50],
  );

describe("a place is on text", () => {
  test("up to one height of a line above and below it, and two heights before and after it", async () => {
    const inside: Point[] = [
      [150, 205],
      [76.5, 205],
      [263.5, 205],
      [150, 188.5],
      [150, 223.5],
      [76.5, 223.5],
    ];
    const outside: Point[] = [
      [75.5, 205],
      [264.5, 205],
      [150, 187.5],
      [150, 224.5],
    ];
    for (const point of inside) {
      expect([point, await drag(one, point)]).not.toEqual([point, null]);
    }
    for (const point of outside) {
      expect([point, await drag(one, point)]).toEqual([point, null]);
    }
  });

  test("by the height of that line, whatever the height of the other lines is", async () => {
    const sizes = page(["Title", 100, 600, "right", 30], ["small", 100, 200, "right", 6]);
    const inside: Point[] = [
      [45, 575],
      [205, 655],
      [120, 211],
      [89, 195],
    ];
    const outside: Point[] = [
      [120, 569],
      [35, 615],
      [120, 213],
      [87, 203],
    ];
    for (const point of inside) {
      expect([point, await drag(sizes, point)]).not.toEqual([point, null]);
    }
    for (const point of outside) {
      expect([point, await drag(sizes, point)]).toEqual([point, null]);
    }
  });

  test("along the line, also where the line runs down or from right to left", async () => {
    const down = page(["abc", 300, 200, "down"]);
    const left = page(["abc", 300, 200, "left"]);
    for (const point of [
      [294, 223],
      [294, 147],
      [277, 185],
      [311, 185],
    ] as const) {
      expect([point, await drag(down, point)]).not.toEqual([point, null]);
    }
    for (const point of [
      [294, 225],
      [294, 145],
      [275, 185],
      [313, 185],
    ] as const) {
      expect([point, await drag(down, point)]).toEqual([point, null]);
    }
    expect(ends(await drag(left, [247, 205]))).toEqual([3, 3]);
    expect(ends(await drag(left, [323, 205]))).toEqual([0, 0]);
    expect(await drag(left, [245, 205])).toBeNull();
    expect(await drag(left, [325, 205])).toBeNull();
  });
});

describe("a drag whose ends are on text", () => {
  test("selects from the letter nearest to its first place to the one nearest to its last", async () => {
    expect(await drag(two, [103, 205], [163, 185])).toEqual({
      from: { page: 0, at: 0 },
      to: { page: 0, at: 20 },
    });
    expect(ends(await drag(two, [163, 185], [103, 205]))).toEqual([20, 0]);
    expect(ends(await drag(two, [107, 205], [239, 181]))).toEqual([1, 28]);
    expect(ends(await drag(two, [150, 197], [239, 181]))).toEqual([5, 28]);
    expect(ends(await drag(two, [107, 205], [900, 900], [10, 10], [239, 181]))).toEqual([1, 28]);
  });

  test("takes what the file has between them, also where a column beside it has its lines at other heights", async () => {
    const columns = page(
      ["a1", 100, 400],
      ["a2", 100, 386],
      ["a3", 100, 300],
      ["b1", 300, 372],
      ["b2", 300, 358],
      ["b3", 300, 272],
    );
    const span = await drag(columns, [101, 405], [119, 305]);
    expect([span, taken(span, columns)]).toEqual([
      { from: { page: 0, at: 0 }, to: { page: 0, at: 6 } },
      ["a1 a2 a3"],
    ]);
  });

  test("over pages takes each page in the order of its file, with a head that the file has last", async () => {
    const sheets = [sheet(), sheet(), sheet()];
    const span = await spanOf(over(...sheets)([...on(0, [153, 391]), ...on(2, [140, 405])]));
    expect([span, taken(span, ...sheets)]).toEqual([
      { from: { page: 0, at: 13 }, to: { page: 2, at: 4 } },
      ["two the head the foot", "body one body two the head the foot", "body"],
    ]);
    const back = await spanOf(over(...sheets)([...on(2, [140, 405]), ...on(0, [153, 391])]));
    expect([back?.from, back?.to]).toEqual([span?.to, span?.from]);
  });

  test("counts a line whose first letter has no width by its first letter that has one", async () => {
    const bulleted = page(["body text here", 100, 200], ["·item", 300, 600]);
    bulleted.boxes.set([310, 600, 0, 0, 0, 4], 14 * 6);
    const span = await drag(bulleted, [311, 608], [349, 608]);
    expect([ends(span), taken(span, bulleted)]).toEqual([[15, 19], ["item"]]);
  });

  test("marks a line whose first letter has no width with a box that has an area, also from beside it", async () => {
    const bulleted = page(["body text here", 100, 200], ["·item", 300, 600]);
    bulleted.boxes.set([310, 600, 0, 0, 0, 4], 14 * 6);
    const span = await drag(bulleted, [311, 660], [270, 608], [349, 608]);
    const areas =
      span && selectedOn(bulleted, span, 0).map(([, , ux, uy, vx, vy]) => ux * vy - uy * vx);
    expect([taken(span, bulleted), areas]).toEqual([["·item"], [40 * 12]]);
  });

  test("ends on a letter of a line that has an area, and never on one of a line without", async () => {
    const vertical = page(
      ["·", 50, 598],
      ["elsewhere", 100, 400],
      ["abcdefghijklmnopqrst", 300, 700, "down"],
    );
    vertical.boxes.set([50, 598, 0, 0, 0, 12], 0);
    const span = await drag(vertical, [326, 699], [298, 501]);
    expect([ends(span), taken(span, vertical)]).toEqual([[20, 30], ["klmnopqrst"]]);
  });

  test("selects nothing between the first column and the last of vertical lines that the file has the other way round", async () => {
    const fileFirst = page(["あります", 470, 700, "down"], ["目標が", 500, 700, "down"]);
    expect(ends(await drag(fileFirst, [494, 699], [464, 661]))).toEqual([4, 4]);
    const pageFirst = page(["目標が", 500, 700, "down"], ["あります", 470, 700, "down"]);
    expect(taken(await drag(pageFirst, [494, 699], [464, 661]), pageFirst)).toEqual([
      "目標があります",
    ]);
  });
});

describe("a drag that touches no text", () => {
  test("selects nothing, wherever its places are", async () => {
    const inside: Point[] = [
      [120, 380],
      [250, 300],
      [110, 230],
    ];
    for (const from of inside) {
      for (const to of inside) {
        expect([from, to, await drag(apart, from, to)]).toEqual([from, to, null]);
      }
    }
    expect(await drag(apart, ...inside, ...inside.toReversed())).toBeNull();
    expect(await drag(apart, [20, 405], [20, 190])).toBeNull();
    expect(await drag(page(), [10, 10], [300, 300])).toBeNull();
    expect(await spanOf(over()([]))).toBeNull();
  });

  test("selects nothing beside a column that is more than two heights away", async () => {
    const titled = page(
      ["A title over both of the columns", 100, 450],
      ["right one", 300, 420],
      ["right two", 300, 400],
      ["left one here", 100, 250],
    );
    expect(await drag(titled, [220, 411], [220, 399])).toBeNull();
  });

  test("selects nothing on a page that has a line without a height or without a letter that has a width", async () => {
    const flat = page(["body text here", 100, 200], ["flat", 300, 600, "right", 0]);
    expect(await drag(flat, [310, 400], [330, 380])).toBeNull();
    const dots = page(["body text here", 100, 200], ["···", 300, 600]);
    for (const at of [14, 15, 16]) {
      dots.boxes.fill(0, at * 6 + 2, at * 6 + 4);
    }
    expect(await drag(dots, [120, 400], [200, 420])).toBeNull();
    expect(ends(await drag(dots, [103, 205], [143, 205]))).toEqual([0, 4]);
  });

  test("selects nothing where it touches only blanks", async () => {
    const spaced = page(["A B", 100, 200]);
    expect(await drag(spaced, [102, 260], [129, 152])).toBeNull();
    expect(taken(await drag(spaced, [102, 260], [102, 205], [129, 205]), spaced)).toEqual(["A B"]);
    const pages = [page(["AB ", 100, 20]), page(["CD", 100, 400]), page([" EF", 100, 700])];
    const way = [...on(0, [131, 25]), ...on(2, [101, 705])];
    const span = await spanOf(over(...pages)(way));
    expect(taken(span, ...pages)).toEqual(["", "CD", ""]);
    const scan = await spanOf(over(pages[0] as Words, page(), pages[2] as Words)(way));
    expect(scan).toBeNull();
  });

  test("selects nothing over a page break between two pages", async () => {
    const way = [...on(0, [150, 20]), ...on(1, [150, 700])];
    expect(await spanOf(over(sheet(), sheet())(way))).toBeNull();
  });
});

describe("a drag that comes on text on its way", () => {
  test("begins where it first is on text and ends where it last is", async () => {
    const into = await drag(apart, [163, 300], [163, 405], [203, 405], [203, 300]);
    expect([ends(into), taken(into, apart)]).toEqual([[6, 10], ["the"]]);
    const out = await drag(apart, [103, 405], [143, 405], [143, 300], [400, 300]);
    expect([ends(out), taken(out, apart)]).toEqual([[0, 4], ["abov"]]);
    const along = await drag(apart, [103, 405], [400, 405]);
    expect([ends(along), taken(along, apart)]).toEqual([[0, 17], ["above the picture"]]);
    const again = await drag(apart, [103, 405], [143, 300], [400, 300], [163, 205]);
    expect([ends(again), taken(again, apart)]).toEqual([[0, 23], ["above the picture under"]]);
  });

  test("counts the straight line between two places that follow each other, so one quick move is enough", async () => {
    expect(ends(await drag(two, [60, 205], [240, 205]))).toEqual([0, 14]);
    const here = await drag(numbered, [350, 426], [191, 401]);
    expect([ends(here), taken(here, numbered)]).toEqual([[13, 9], ["here"]]);
    const through = await drag(apart, [250, 700], [250, 20]);
    expect([ends(through), taken(through, apart)]).toEqual([[15, 32], ["re under the pictu"]]);
  });

  test("counts that line on a page that runs from right to left", async () => {
    const mirrored = page(
      ["היום כתב שלום", 300, 400, "left"],
      ["left two here", 300, 350, "left"],
      ["right two", 120, 350, "left"],
      ["7", 145, 50, "left"],
    );
    const span = await drag(mirrored, [50, 426], [209, 401]);
    expect([ends(span), taken(span, mirrored)]).toEqual([[13, 9], ["שלום"]]);
  });

  test("counts a line whose corner it cuts for much less than half the height of the line", async () => {
    for (const before of [3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5]) {
      const cuts = await drag(one, [76 - before, 223 - before], [91 - before, 238 - before]);
      expect([before, ends(cuts)]).toEqual([before, [0, 0]]);
      const misses = await drag(one, [76 - before, 225 - before], [91 - before, 240 - before]);
      expect([before, misses]).toEqual([before, null]);
    }
  });

  test("begins on one page and ends on another", async () => {
    const sheets = [sheet(), sheet()];
    const span = await spanOf(
      over(...sheets)([
        ...on(0, [153, 500], [153, 391], [150, 20]),
        ...on(1, [143, 700], [143, 500]),
      ]),
    );
    expect([span, taken(span, ...sheets)]).toEqual([
      { from: { page: 0, at: 5 }, to: { page: 1, at: 20 } },
      ["one body two the head the foot", "body one body two the"],
    ]);
  });
});

describe("one quick move over pages", () => {
  test("counts each page that it crosses, also one between two scans", async () => {
    const pages = [page(), page(["AB", 109, 80], ["CD", 91, 20]), page()];
    const way = swiped(3, [300, 120], 0.5);
    const [from, to] = [
      { page: 0, point: [110, 6] as Point },
      { page: 2, point: [110, 114] as Point },
    ];
    const span = await spanOf(over(...pages)(way(from, to)));
    expect([span, taken(span, ...pages)]).toEqual([
      { from: { page: 1, at: 0 }, to: { page: 1, at: 4 } },
      ["", "AB CD", ""],
    ]);
    const back = await spanOf(over(...pages)(way(to, from)));
    expect([back?.from, back?.to]).toEqual([span?.to, span?.from]);
  });

  test("counts each part on the page that it lies on, and not on the page it left", async () => {
    const pages = [page(["AB", 160, 1, "right", 24], ["Z", 20, 30]), page()];
    const way = swiped(2, [612, 792], 1);
    const [from, to] = [
      { page: 0, point: [36, 2] as Point },
      { page: 1, point: [180, 779] as Point },
    ];
    expect(await spanOf(over(...pages)(way(from, to)))).toBeNull();
    expect(await spanOf(over(...pages)(way(to, from)))).toBeNull();
    const inside = await spanOf(over(...pages)(way(from, { page: 0, point: [180, -5] })));
    expect(taken(inside, ...pages)).toEqual(["AB", ""]);
  });

  test("counts the place where it passes from one page to the next only on the page that has it", async () => {
    const pages = [page(["AB", 159, 1, "right", 24], ["Z", 75, 21]), page(["CD", 114, 771])];
    const way = swiped(2, [612, 792], 1);
    const [from, to] = [
      { page: 0, point: [90, 6] as Point },
      { page: 1, point: [132, 777] as Point },
    ];
    const span = await spanOf(over(...pages)(way(from, to)));
    expect([span, taken(span, ...pages)]).toEqual([
      { from: { page: 1, at: 0 }, to: { page: 1, at: 2 } },
      ["", "CD"],
    ]);
    const back = await spanOf(over(...pages)(way(to, from)));
    expect([back?.from, back?.to]).toEqual([span?.to, span?.from]);
  });
});

describe("a way that is read in parts", () => {
  test("gives what the whole way gives, wherever the parts meet", async () => {
    const sheets = [sheet(), sheet()];
    const ways = [
      [...on(0, [153, 500], [153, 391], [150, 20]), ...on(1, [143, 700], [143, 500])],
      [...on(0, [150, 20]), ...on(1, [143, 700])],
      on(0, [250, 700], [250, 500], [250, 300], [250, 20]),
      on(0, [103, 405], [143, 405], [143, 300], [400, 300]),
    ];
    const read = over(...sheets);
    for (const way of ways) {
      const whole = await spanOf(read(way));
      for (const [at] of way.entries()) {
        const parts = await spanOf(read(way.slice(at), read(way.slice(0, at + 1))));
        expect([way, at, parts]).toEqual([way, at, whole]);
      }
    }
  });
});

describe("a page whose letters do not come", () => {
  const [from, to] = [on(0, [103, 205]), on(0, [163, 185])];
  const between = on(1, [163, 185], [103, 205]);

  test("has no text to touch when it cannot be read, and spoils no drag on another page", async () => {
    const unread = (way: readonly PagePoint[]) =>
      spanOf(metOn(async (at) => (at === 1 ? Promise.reject(new Error("unread")) : two), way));
    expect(ends(await unread([...from, ...between]))).toEqual([0, 0]);
    expect(ends(await unread([...from, ...between, ...to]))).toEqual([0, 20]);
    expect(ends(await unread([...from, ...between, ...on(0, [500, 500])]))).toEqual([0, 0]);
    expect(ends(await unread([...between, ...from, ...to]))).toEqual([0, 20]);
    expect(await unread([...between, ...on(0, [500, 500])])).toBeNull();
  });

  test("keeps no drag waiting whose first and last places are on text of other pages", async () => {
    const never = new Promise<Words>(() => {});
    const waiting = (way: readonly PagePoint[]) =>
      spanOf(metOn(async (at) => (at === 1 ? never : two), way));
    expect(ends(await waiting([...from, ...between, ...to]))).toEqual([0, 20]);
  });
});
