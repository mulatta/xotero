import { describe, expect, test } from "vitest";
import { cpuMillis } from "../../test/cpu.ts";
import { limits, type Sha256 } from "../api/generated.ts";
import {
  boundsOn,
  boxOf,
  drawn,
  movedBy,
  orderOf,
  type Place,
  type Point,
  pagesOf,
  positionOf,
  writtenPosition,
} from "./position.ts";

const file = "9f".repeat(32) as Sha256;
const box = [10, 20, 30, 0, 0, 12] as const;
const places: Place[] = [
  {
    type: "highlight",
    parts: [
      { page: 0, boxes: [box, box] },
      { page: 1, boxes: [box] },
    ],
  },
  { type: "underline", parts: [{ page: 3, boxes: [[10, 20, 0, -30, -12, 0]] }] },
  { type: "note", page: 2, point: [5, 6] },
  { type: "text", page: 2, box, size: 12 },
  { type: "image", page: 2, box },
  {
    type: "ink",
    page: 2,
    width: 2,
    paths: [
      [1, 2, 3, 4],
      [5, 6],
    ],
  },
];
const written = (place: Place) => writtenPosition(place, file) ?? "";
const broken = (change: (given: Record<string, unknown>) => void, place = places[5] as Place) => {
  const given = JSON.parse(written(place));
  change(given);
  return positionOf(place.type, JSON.stringify(given));
};

describe("a position", () => {
  test.each(places)("of a $type comes back as it was written", (place) => {
    expect(positionOf(place.type, written(place))).toEqual({ place, file });
  });

  test("is rounded to what nobody sees", () => {
    const place: Place = { type: "note", page: 0, point: [1.23456, 7.00001] };
    expect(JSON.parse(written(place))).toEqual({ v: 1, file, page: 0, point: [1.235, 7] });
  });

  test("of another type, another version or no form is none", () => {
    const [mark = ""] = places.map(written);
    expect(positionOf("note", mark)).toBeNull();
    expect(positionOf("sticker", mark)).toBeNull();
    expect(positionOf(null, mark)).toBeNull();
    expect(positionOf("highlight", mark.replace('"v":1', '"v":2'))).toBeNull();
    for (const text of [null, "", "{", "null", "[]", "3", '"text"', "{}"]) {
      expect(positionOf("highlight", text)).toBeNull();
    }
  });

  test.each<[string, (given: Record<string, unknown>) => void]>([
    ["a number that is too large", (given) => (given["paths"] = [[1e9, 2]])],
    ["half a point", (given) => (given["paths"] = [[1, 2, 3]])],
    ["a text for a number", (given) => (given["paths"] = [["1", 2]])],
    ["no line", (given) => (given["paths"] = [])],
    ["a line that is no list", (given) => (given["paths"] = { length: 1e9 })],
    ["a width without end", (given) => (given["width"] = 1e6)],
    ["a page that is no number", (given) => (given["page"] = "2")],
    ["a page before the first", (given) => (given["page"] = -1)],
    ["half a page", (given) => (given["page"] = 1.5)],
  ])("with %s is none", (_, change) => {
    expect(broken(change)).toBeNull();
  });

  test("names each page once and in order, so a mark is drawn once", () => {
    const [mark] = places as [Place];
    const parts = (...pages: number[]) =>
      broken((given) => (given["parts"] = pages.map((page) => ({ page, boxes: [box] }))), mark);
    expect(parts(1, 2)).not.toBeNull();
    expect(parts(1, 1)).toBeNull();
    expect(parts(2, 1)).toBeNull();
  });

  test("with a million points is refused before it is read", () => {
    const paths = [Array.from({ length: 2_000_000 }, (_, at) => at % 600)];
    const text = JSON.stringify({ v: 1, file, page: 0, width: 2, paths });
    const millis = cpuMillis(() => expect(positionOf("ink", text)).toBeNull());
    expect(millis).toBeLessThan(5);
  });

  test("without the file it was made on is still a position", () => {
    expect(broken((given) => (given["file"] = "../../etc"))?.file).toBeNull();
  });

  test("that the server would not take is not written", () => {
    const boxes = Array.from({ length: 4000 }, () => box);
    expect(writtenPosition({ type: "highlight", parts: [{ page: 0, boxes }] }, file)).toBeNull();
  });
});

describe("a drawing", () => {
  const wave = (count: number): Point[] =>
    Array.from({ length: count }, (_, at) => [at / 10, 50 + 30 * Math.sin(at / 40)]);

  test("keeps its shape with fewer points", () => {
    const place = drawn([wave(2000)], 0, 2, file) as Extract<Place, { type: "ink" }>;
    const [path = []] = place.paths;
    expect(path.length).toBeLessThan(400);
    for (const [x, y] of wave(2000)) {
      let least = Number.POSITIVE_INFINITY;
      for (let at = 0; at + 3 < path.length; at += 2) {
        const [a = 0, b = 0, c = 0, d = 0] = path.slice(at, at + 4);
        const share = Math.min(
          1,
          Math.max(0, ((x - a) * (c - a) + (y - b) * (d - b)) / ((c - a) ** 2 + (d - b) ** 2)),
        );
        least = Math.min(least, Math.hypot(x - a - share * (c - a), y - b - share * (d - b)));
      }
      expect(least).toBeLessThan(0.11);
    }
  });

  test("of any length fits into one value", () => {
    const noise = Array.from(
      { length: 20_000 },
      (_, at): Point => [(at * 7919) % 600, (at * 104_729) % 780],
    );
    const text = writtenPosition(drawn([noise], 0, 2, file), file);
    expect(text?.length).toBeLessThanOrEqual(limits.textBytes);
  });

  test("of one point stays a point", () => {
    expect(drawn([[[3, 4]]], 0, 2, file)).toMatchObject({ paths: [[3, 4]] });
  });
});

test("a place knows its pages and its bounds on each", () => {
  expect(places.map(pagesOf)).toEqual([[0, 1], [3], [2], [2], [2], [2]]);
  expect(boundsOn(places[0] as Place, 1)).toEqual([10, 20, 40, 32]);
  expect(boundsOn(places[0] as Place, 2)).toBeNull();
  expect(boundsOn(places[1] as Place, 3)).toEqual([-2, -10, 10, 20]);
  expect(boundsOn(places[5] as Place, 2)).toEqual([1, 2, 5, 6]);
});

test("a mark that is not on text can move", () => {
  const moved = places.map((place) => movedBy(place, [10, -5]));
  expect(moved.slice(0, 2)).toEqual(places.slice(0, 2));
  expect(moved.slice(2).map((place) => boundsOn(place, 2)?.slice(0, 2))).toEqual([
    [15, 1],
    [20, 15],
    [20, 15],
    [11, -3],
  ]);
  expect(boxOf([9, 8], [1, 2])).toEqual([1, 2, 8, 0, 0, 6]);
});

test("the order goes by page, then by the text, then from the top", () => {
  const keys = [
    orderOf(0, 12, 700),
    orderOf(1, 3, 20),
    orderOf(1, 3, 100),
    orderOf(12, 0, 0),
    orderOf(2, 9, -4),
  ];
  expect(keys.toSorted()).toEqual([keys[0], keys[1], keys[2], keys[4], keys[3]]);
});

test("what is written on a page with a large unit can be read again", () => {
  const text: Place = { type: "text", page: 0, box: [1, 2, 3, 0, 0, 4], size: 12 / 75 };
  const ink: Place = { type: "ink", page: 0, width: 2 / 75, paths: [[1, 2, 3, 4]] };
  for (const place of [text, ink]) {
    expect(positionOf(place.type, writtenPosition(place, file))?.place).toMatchObject({
      type: place.type,
    });
  }
});
