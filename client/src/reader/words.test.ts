import { describe, expect, test } from "vitest";
import type { Words } from "../host/book.ts";
import {
  boxesOf,
  countIn,
  cursorAt,
  find,
  inOrder,
  isOnText,
  lineAround,
  nearest,
  needleOf,
  partOn,
  stepFrom,
  textOf,
  wordAround,
} from "./words.ts";

function page(
  ...rows: [text: string, x: number, y: number, way?: "right" | "left" | "down"][]
): Words {
  const lines: number[] = [];
  const text: string[] = [];
  const boxes: number[] = [];
  for (const [row, x, y, way = "right"] of rows) {
    lines.push(text.length);
    [...row].forEach((letter, at) => {
      text.push(letter);
      if (way === "down") {
        boxes.push(x, y - at * 10, 0, -10, -12, 0);
      } else {
        const side = way === "left" ? -1 : 1;
        boxes.push(x + side * at * 10, y, side * 10, 0, 0, 12);
      }
    });
  }
  return { text, boxes: Float64Array.from(boxes), lines: Uint32Array.from(lines) };
}

const two = page(["The first line", 100, 200], ["and the second", 100, 180]);

describe("a point finds", () => {
  test("the gap between two letters", () => {
    expect(nearest(two, [103, 205])).toBe(0);
    expect(nearest(two, [107, 205])).toBe(1);
    expect(nearest(two, [900, 186])).toBe(28);
    expect(nearest(two, [900, 206])).toBe(14);
    expect(nearest(page(), [0, 0])).toBeNull();
  });

  test("the gap in a line that runs left or down", () => {
    const left = page(["abc", 300, 200, "left"]);
    expect([
      nearest(left, [298, 205]),
      nearest(left, [292, 205]),
      nearest(left, [200, 205]),
    ]).toEqual([0, 1, 3]);
    const down = page(["abc", 300, 200, "down"]);
    expect([nearest(down, [294, 198]), nearest(down, [294, 184])]).toEqual([0, 2]);
  });

  test("whether there is text", () => {
    expect(isOnText(two, [105, 205])).toBe(true);
    expect(isOnText(two, [105, 197])).toBe(false);
  });
});

const boxesIn = (words: Words, from: number, to: number) =>
  boxesOf(words, from, to).map((box) => box.map((n) => n + 0));

describe("a selection", () => {
  test("has one box for each line, without the blanks at its ends", () => {
    expect(boxesIn(two, 9, 21)).toEqual([
      [200, 200, 40, 0, 0, 12],
      [100, 180, 70, 0, 0, 12],
    ]);
    expect(boxesIn(two, 3, 4)).toEqual([]);
    expect(boxesIn(two, 5, 5)).toEqual([]);
  });

  test("has a box of its own for a word that runs the other way", () => {
    const { text, boxes } = page(["abc", 100, 200], ["DEF", 160, 200, "left"]);
    const mixed = { text, boxes, lines: Uint32Array.from([0]) };
    expect(boxesIn(mixed, 1, 5)).toEqual([
      [110, 200, 20, 0, 0, 12],
      [160, 200, -20, 0, 0, 12],
    ]);
  });

  test("of vertical text keeps the side of its line", () => {
    expect(boxesIn(page(["abcd", 300, 200, "down"]), 1, 3)).toEqual([[300, 190, 0, -20, -12, 0]]);
  });

  test("reads as somebody would write it", () => {
    const broken = page(["a hyphen-", 0, 60], ["ated  word", 0, 40], ["B", 0, 20]);
    expect(textOf(broken, 0, 20)).toBe("a hyphenated word B");
    expect(textOf(broken, 2, 9)).toBe("hyphen-");
    expect(textOf(page(["目標が", 0, 60], ["あります", 0, 40]), 0, 7)).toBe("目標があります");
  });

  test("goes over several pages in either direction", () => {
    const span = { from: { page: 4, at: 7 }, to: { page: 2, at: 5 } };
    expect(inOrder(span)).toEqual({ from: span.to, to: span.from });
    expect([1, 2, 3, 4, 5].map((n) => partOn(span, n, 20))).toEqual([
      [0, 0],
      [5, 20],
      [0, 20],
      [0, 7],
      [0, 0],
    ]);
  });

  test("grows to a word or a line", () => {
    expect(wordAround(two, 5)).toEqual([4, 9]);
    expect(wordAround(two, 9)).toEqual([4, 9]);
    expect(lineAround(two, 20)).toEqual([14, 28]);
  });
});

describe("a search", () => {
  test("ignores case, accents, blanks and the ends of lines", () => {
    const words = page(["Une Étude hy-", 0, 60], ["phenated", 0, 40]);
    expect(find(words, needleOf("etude"))).toEqual([[4, 9]]);
    expect(find(words, needleOf("Hyphenated"))).toEqual([[10, 21]]);
    expect(find(words, needleOf("  "))).toEqual([]);
  });

  test("counts the same in the text of a page", () => {
    expect(countIn("One étude\nand an e-tude", needleOf("Etude"))).toBe(2);
    expect(countIn("One", "")).toBe(0);
  });
});

describe("the cursor", () => {
  test("goes by letter, word, line and row, and stops at the ends of the page", () => {
    expect([stepFrom(two, 0, "letter", 1), stepFrom(two, 0, "letter", -1)]).toEqual([1, null]);
    expect([stepFrom(two, 0, "word", 1), stepFrom(two, 9, "word", -1)]).toEqual([3, 4]);
    expect([stepFrom(two, 5, "line", 1), stepFrom(two, 20, "line", -1)]).toEqual([14, 14]);
    expect([stepFrom(two, 5, "row", 1), stepFrom(two, 19, "row", -1)]).toEqual([19, 5]);
    expect([stepFrom(two, 5, "row", -1), stepFrom(two, 19, "row", 1)]).toEqual([null, null]);
    expect(stepFrom(two, 28, "letter", 1)).toBeNull();
  });

  test("stands before a letter or after the last one", () => {
    expect(cursorAt(two, 1)).toEqual([
      [110, 200],
      [110, 212],
    ]);
    expect(cursorAt(two, 28)).toEqual([
      [240, 180],
      [240, 192],
    ]);
    expect(cursorAt(page(), 0)).toBeNull();
  });
});
