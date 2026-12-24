import type { Shape, Turn } from "../host/book.ts";
import type { Bounds, Point } from "./position.ts";

export const PX = 96 / 72;
export const GAP = 12;
const TALLEST = 15_000_000;
export const LEAST = 0.1;
export const MOST = 5;

export type Zoom = number | "width" | "page";
export type Matrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

export const turned = (turn: Turn, by: number) => ((((turn + by) % 360) + 360) % 360) as Turn;

export function matrixOf({ view: [x, y, X, Y], turn, unit }: Shape, by: Turn): Matrix {
  const k = unit * PX;
  switch (turned(turn, by)) {
    case 0:
      return [k, 0, 0, -k, -x * k, Y * k];
    case 90:
      return [0, k, k, 0, -y * k, -x * k];
    case 180:
      return [-k, 0, 0, k, X * k, -y * k];
    case 270:
      return [0, -k, -k, 0, Y * k, X * k];
  }
}

export function sizeOf(
  { view: [x, y, X, Y], turn, unit }: Shape,
  by: Turn,
): readonly [number, number] {
  const [wide, high] = [(X - x) * unit * PX, (Y - y) * unit * PX];
  return turned(turn, by) % 180 === 0 ? [wide, high] : [high, wide];
}

export const toScreen = ([a, b, c, d, e, f]: Matrix, [x, y]: Point): Point => [
  a * x + c * y + e,
  b * x + d * y + f,
];
export function toPage([a, b, c, d, e, f]: Matrix, [x, y]: Point): Point {
  const area = a * d - b * c;
  return [(d * (x - e) - c * (y - f)) / area, (a * (y - f) - b * (x - e)) / area];
}

export function boundsOnScreen(matrix: Matrix, [x, y, X, Y]: Bounds): Bounds {
  const [a, b] = toScreen(matrix, [x, y]);
  const [A, B] = toScreen(matrix, [X, Y]);
  return [Math.min(a, A), Math.min(b, B), Math.max(a, A), Math.max(b, B)];
}

export interface Layout {
  readonly scale: number;
  readonly wide: number;
  readonly high: number;
  readonly tops: Float64Array;
  readonly shapeOf: (page: number) => Shape;
  readonly isKnown: (page: number) => boolean;
}

export interface Sheets {
  readonly pages: number;
  readonly first: Shape;
  readonly known: ReadonlyMap<number, Shape>;
}

export function layoutOf(
  { pages, first, known }: Sheets,
  { zoom, turn, wide, high }: { zoom: Zoom; turn: Turn; wide: number; high: number },
): Layout {
  const shapeOf = (page: number) => known.get(page) ?? first;
  let [widest, highest, total] = [1, 1, 0];
  const heights = new Float64Array(pages);
  for (let page = 0; page < pages; page += 1) {
    const [w, h] = sizeOf(shapeOf(page), turn);
    heights[page] = h;
    total += h;
    [widest, highest] = [Math.max(widest, w), Math.max(highest, h)];
  }
  const asked =
    typeof zoom === "number"
      ? zoom
      : zoom === "width"
        ? (wide - 2 * GAP) / widest
        : Math.min((wide - 2 * GAP) / widest, (high - 2 * GAP) / highest);
  // A browser cuts an element that is higher than about 17 million pixels.
  const most = Math.max(LEAST, Math.min(MOST, TALLEST / total));
  const scale = Math.min(most, Math.max(LEAST, asked));
  const tops = new Float64Array(pages + 1);
  tops[0] = GAP;
  for (let page = 0; page < pages; page += 1) {
    tops[page + 1] = (tops[page] ?? 0) + (heights[page] ?? 0) * scale + GAP;
  }
  return {
    scale,
    wide: widest * scale + 2 * GAP,
    high: tops[pages] ?? 0,
    tops,
    shapeOf,
    isKnown: (page) => known.has(page),
  };
}

export function pageAt({ tops }: Layout, y: number): number {
  let [low, high] = [0, tops.length - 2];
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((tops[middle] ?? 0) <= y) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return Math.max(0, low);
}

export interface Anchor {
  readonly page: number;
  readonly share: number;
}

export function anchorAt(layout: Layout, y: number): Anchor {
  const page = pageAt(layout, y);
  const [top = 0, end = 1] = [layout.tops[page], layout.tops[page + 1]];
  return { page, share: (y - top) / Math.max(1, end - top) };
}

export function placeOfAnchor({ tops }: Layout, { page, share }: Anchor): number {
  const [top = 0, end = top] = [tops[page], tops[page + 1]];
  return top + share * (end - top);
}
