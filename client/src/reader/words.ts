import type { Words } from "../host/book.ts";
import type { Box, Point } from "./position.ts";

export interface Spot {
  readonly page: number;
  readonly at: number;
}
export interface Span {
  readonly from: Spot;
  readonly to: Spot;
}
export interface Run {
  readonly from: number;
  readonly to: number;
}
export interface Piece extends Run {
  readonly box: Box;
}

const before = (one: Spot, other: Spot) => one.page - other.page || one.at - other.at;

export const inOrder = ({ from, to }: Span): Span =>
  before(from, to) <= 0 ? { from, to } : { from: to, to: from };

export const isEmpty = ({ from, to }: Span) => before(from, to) === 0;

export function partOn(span: Span, page: number, count: number): readonly [number, number] {
  const { from, to } = inOrder(span);
  if (page < from.page || page > to.page) {
    return [0, 0];
  }
  return [page === from.page ? from.at : 0, page === to.page ? Math.min(to.at, count) : count];
}

const boxAt = ({ boxes }: Words, at: number): Box => {
  const [x = 0, y = 0, ux = 0, uy = 0, vx = 0, vy = 0] = boxes.subarray(at * 6, at * 6 + 6);
  return [x, y, ux, uy, vx, vy];
};
const dot = (a: number, b: number, c: number, d: number) => a * c + b * d;

export function shares([x, y, ux, uy, vx, vy]: Box, [a, b]: Point) {
  const [along, up] = [Math.hypot(ux, uy) || 1e-6, Math.hypot(vx, vy) || 1e-6];
  return {
    along,
    up,
    p: dot(a - x, b - y, ux, uy) / along,
    q: dot(a - x, b - y, vx, vy) / up,
  };
}

export function nearest(
  words: Words,
  point: Point,
  among: readonly Run[] = [{ from: 0, to: words.text.length }],
): number | null {
  let best = Number.POSITIVE_INFINITY;
  let found: number | null = null;
  for (const { from, to } of among) {
    for (let at = from; at < to; at += 1) {
      const { along, up, p, q } = shares(boxAt(words, at), point);
      const distance = Math.max(0, -p, p - along) + 3 * Math.max(0, -q, q - up);
      if (distance < best) {
        best = distance;
        found = p > along / 2 ? at + 1 : at;
      }
    }
  }
  return found;
}

export function letterAt(words: Words, point: Point): number | null {
  const at = words.text.findIndex((_, at) => {
    const { along, up, p, q } = shares(boxAt(words, at), point);
    return p >= 0 && p <= along && q >= 0 && q <= up;
  });
  return at === -1 ? null : at;
}

function lineOf({ lines, text }: Words, at: number): readonly [number, number] {
  const next = lines.findIndex((from) => from > at);
  const line = (next === -1 ? lines.length : next) - 1;
  return [lines[line] ?? 0, lines[line + 1] ?? text.length];
}

export const lineAround = (words: Words, at: number): readonly [number, number] =>
  lineOf(words, Math.min(at, words.text.length - 1));

const isPartOfWord = (letter: string | undefined) => /[\p{L}\p{N}\p{M}_]/u.test(letter ?? "");

export function wordAround(words: Words, at: number): readonly [number, number] {
  const [first, end] = lineAround(words, at);
  let [from, to] = [Math.min(at, end - 1), Math.min(at, end - 1)];
  if (!isPartOfWord(words.text[from]) && isPartOfWord(words.text[from - 1])) {
    from -= 1;
    to -= 1;
  }
  while (from > first && isPartOfWord(words.text[from - 1])) {
    from -= 1;
  }
  while (to < end && isPartOfWord(words.text[to])) {
    to += 1;
  }
  return [from, Math.max(to, from + 1)];
}

export function picked(
  words: Words,
  point: Point,
  around: (words: Words, at: number) => readonly [number, number],
): readonly [number, number] | null {
  const letter = letterAt(words, point);
  if (letter === null) {
    return null;
  }
  const [, end] = lineAround(words, letter);
  return around(words, Math.min(nearest(words, point) ?? letter, end - 1));
}

function merged(words: Words, from: number, to: number, facing = from): Box {
  const [x, y] = boxAt(words, from);
  const [, , ux, uy, vx, vy] = boxAt(words, facing);
  const along = Math.hypot(ux, uy) || 1;
  const [ax, ay] = [ux / along, uy / along];
  const side = ax * vy - ay * vx < 0 ? -1 : 1;
  const [nx, ny] = [-ay * side, ax * side];
  let [p, q, P, Q] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let at = from; at < to; at += 1) {
    const [a, b, sx, sy, tx, ty] = boxAt(words, at);
    for (const [c, d] of [
      [a, b],
      [a + sx, b + sy],
      [a + tx, b + ty],
      [a + sx + tx, b + sy + ty],
    ] as const) {
      const [u, v] = [dot(c - x, d - y, ax, ay), dot(c - x, d - y, nx, ny)];
      [p, q, P, Q] = [Math.min(p, u), Math.min(q, v), Math.max(P, u), Math.max(Q, v)];
    }
  }
  const corner: Point = [x + p * ax + q * nx, y + p * ay + q * ny];
  return [...corner, (P - p) * ax, (P - p) * ay, (Q - q) * nx, (Q - q) * ny];
}

const isBlank = (letter: string | undefined) => (letter ?? "").trim() === "";

export function firstOf(words: Words, from: number, to: number): number {
  let at = from;
  while (at < to && isBlank(words.text[at])) {
    at += 1;
  }
  return at;
}

const isWide = (words: Words, at: number) => {
  const [, , ux, uy] = boxAt(words, at);
  return ux !== 0 || uy !== 0;
};

export function piecesOf(words: Words, from: number, to: number, isFacingWide = false): Piece[] {
  const starts = new Set(words.lines);
  const pieces: Piece[] = [];
  const close = (first: number, end: number) => {
    let [a, z] = [first, end];
    while (a < z && isBlank(words.text[a])) {
      a += 1;
    }
    while (z > a && isBlank(words.text[z - 1])) {
      z -= 1;
    }
    let facing = a;
    while (isFacingWide && facing < z - 1 && !isWide(words, facing)) {
      facing += 1;
    }
    if (z > a) {
      pieces.push({ from: first, to: end, box: merged(words, a, z, facing) });
    }
  };
  let first = from;
  for (let at = from + 1; at < to; at += 1) {
    const [, , ux, uy] = boxAt(words, at - 1);
    const [, , sx, sy] = boxAt(words, at);
    if (starts.has(at) || dot(ux, uy, sx, sy) < 0) {
      close(first, at);
      first = at;
    }
  }
  if (to > from) {
    close(first, to);
  }
  return pieces;
}

export const boxesOf = (words: Words, from: number, to: number): Box[] =>
  piecesOf(words, from, to).map(({ box }) => box);

export const selectedOn = (words: Words, span: Span, page: number): Box[] =>
  piecesOf(words, ...partOn(span, page, words.text.length), true).map(({ box }) => box);

const isDense = (letter: string) => /[぀-ヿ㐀-鿿豈-﫿]/.test(letter);

export function textOf(words: Words, from: number, to: number): string {
  const starts = words.lines.filter((at) => at > from && at < to);
  const rows = [from, ...starts].map((first, at) =>
    words.text.slice(first, starts[at] ?? to).join(""),
  );
  return rows
    .map((row) => row.replace(/\s+/g, " ").trim())
    .filter((row) => row !== "")
    .reduce((text, row) => {
      const [last = "", next = ""] = [text.at(-1), row[0]];
      if (/\p{Ll}-$/u.test(text) && /\p{Ll}/u.test(next)) {
        return text.slice(0, -1) + row;
      }
      return text === "" || (isDense(last) && isDense(next)) ? text + row : `${text} ${row}`;
    }, "");
}

const folded = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\p{M}\s­-]/gu, "")
    .toLowerCase();

export const needleOf = folded;

export function countIn(text: string, needle: string): number {
  return needle === "" ? 0 : folded(text).split(needle).length - 1;
}

export function find({ text }: Words, needle: string): (readonly [number, number])[] {
  let whole = "";
  const owner: number[] = [];
  text.forEach((letter, at) => {
    const part = folded(letter);
    whole += part;
    for (let n = 0; n < part.length; n += 1) {
      owner.push(at);
    }
  });
  const found: (readonly [number, number])[] = [];
  if (needle === "") {
    return found;
  }
  for (let at = whole.indexOf(needle); at !== -1; at = whole.indexOf(needle, at + needle.length)) {
    found.push([owner[at] ?? 0, (owner[at + needle.length - 1] ?? 0) + 1]);
  }
  return found;
}

export type Step = "letter" | "word" | "line" | "row";

export function stepFrom(words: Words, at: number, step: Step, way: 1 | -1): number | null {
  const count = words.text.length;
  if (step === "letter") {
    const next = at + way;
    return next < 0 || next > count ? null : next;
  }
  if (step === "word") {
    let next = at + (way === 1 ? 0 : -1);
    const isWord = () => isPartOfWord(words.text[next]);
    while (next >= 0 && next < count && !isWord()) {
      next += way;
    }
    while (next >= 0 && next < count && isWord()) {
      next += way;
    }
    const found = way === 1 ? next : next + 1;
    return found === at ? null : found;
  }
  const [first, end] = lineAround(words, at);
  if (step === "line") {
    return way === 1 ? end : first;
  }
  const [from, to] =
    way === 1 ? [end, lineOf(words, end)[1]] : [lineOf(words, first - 1)[0], first];
  if (way === 1 ? end >= count : first === 0) {
    return null;
  }
  const [x, y, ux, uy] = boxAt(words, Math.min(at, end - 1));
  const here: Point = at >= end ? [x + ux, y + uy] : [x, y];
  let best = Number.POSITIVE_INFINITY;
  let found = from;
  for (let other = from; other < to; other += 1) {
    const [a, b, sx, sy] = boxAt(words, other);
    const length = Math.hypot(sx, sy) || 1;
    const distance = Math.abs(dot(here[0] - a, here[1] - b, sx / length, sy / length));
    if (distance < best) {
      [best, found] = [distance, other];
    }
  }
  return found;
}

export function cursorAt(words: Words, at: number): readonly [Point, Point] | null {
  const isEnd = at >= words.text.length;
  const letter = isEnd ? words.text.length - 1 : at;
  if (letter < 0) {
    return null;
  }
  const [x, y, ux, uy, vx, vy] = boxAt(words, letter);
  const [a, b] = isEnd ? [x + ux, y + uy] : [x, y];
  return [
    [a, b],
    [a + vx, b + vy],
  ];
}
