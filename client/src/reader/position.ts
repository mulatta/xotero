import { limits, type Sha256 } from "../api/generated.ts";

export type Box = readonly [x: number, y: number, ux: number, uy: number, vx: number, vy: number];
export type Point = readonly [x: number, y: number];
export type Path = readonly number[];

export interface Part {
  readonly page: number;
  readonly boxes: readonly Box[];
}

export type Place =
  | { readonly type: "highlight" | "underline"; readonly parts: readonly [Part, ...Part[]] }
  | { readonly type: "note"; readonly page: number; readonly point: Point }
  | { readonly type: "text"; readonly page: number; readonly box: Box; readonly size: number }
  | { readonly type: "image"; readonly page: number; readonly box: Box }
  | {
      readonly type: "ink";
      readonly page: number;
      readonly width: number;
      readonly paths: readonly Path[];
    };
export type MarkType = Place["type"];

interface Position {
  readonly place: Place;
  readonly file: Sha256 | null;
}

const VERSION = 1;
const FARTHEST = 1_000_000;
const PAGES = 1_000_000;

const round = (n: number, digits = 1000) => Math.round(n * digits) / digits;

const isNumber = (value: unknown, least = -FARTHEST, most = FARTHEST): value is number =>
  typeof value === "number" && value >= least && value <= most;
const isRow = (value: unknown, length: number): value is number[] =>
  Array.isArray(value) && value.length === length && value.every((n) => isNumber(n));
const isBox = (value: unknown): value is Box => isRow(value, 6);
const isPage = (value: unknown): value is number =>
  Number.isInteger(value) && isNumber(value, 0, PAGES);
const isPath = (value: unknown): value is Path =>
  Array.isArray(value) &&
  value.length >= 2 &&
  value.length % 2 === 0 &&
  value.every((n) => isNumber(n));
const isPart = (value: unknown): value is Part => {
  const { page, boxes } = Object(value);
  return isPage(page) && Array.isArray(boxes) && boxes.length > 0 && boxes.every(isBox);
};

function placeFrom(type: string | null, given: Record<string, unknown>): Place | null {
  const { page, parts, point, box, size, width, paths } = given;
  if (type === "highlight" || type === "underline") {
    const [first, ...more] = Array.isArray(parts) && parts.every(isPart) ? parts : [];
    const isInOrder = [first, ...more].every(
      (part, at, all) => at === 0 || (all[at - 1]?.page ?? 0) < (part?.page ?? 0),
    );
    return first === undefined || !isInOrder ? null : { type, parts: [first, ...more] };
  }
  if (!isPage(page)) {
    return null;
  }
  switch (type) {
    case "note":
      return isRow(point, 2) ? { type, page, point: point as unknown as Point } : null;
    case "text":
      return isBox(box) && isNumber(size, 1, 1000) ? { type, page, box, size } : null;
    case "image":
      return isBox(box) ? { type, page, box } : null;
    case "ink":
      return isNumber(width, 0.1, 100) &&
        Array.isArray(paths) &&
        paths.length > 0 &&
        paths.every(isPath)
        ? { type, page, width, paths }
        : null;
    default:
      return null;
  }
}

export function positionOf(type: string | null, text: string | null): Position | null {
  if (text === null || text.length > limits.textBytes) {
    return null;
  }
  let given: Record<string, unknown>;
  try {
    given = Object(JSON.parse(text));
  } catch {
    return null;
  }
  const place = given["v"] === VERSION ? placeFrom(type, given) : null;
  const file = given["file"];
  const isDigest = typeof file === "string" && /^[0-9a-f]{64}$/.test(file);
  return place && { place, file: isDigest ? (file as Sha256) : null };
}

function rounded(place: Place): object {
  const box = (one: Box) => one.map((n) => round(n));
  switch (place.type) {
    case "highlight":
    case "underline":
      return { parts: place.parts.map(({ page, boxes }) => ({ page, boxes: boxes.map(box) })) };
    case "note":
      return { page: place.page, point: place.point.map((n) => round(n)) };
    case "text":
      return { page: place.page, box: box(place.box), size: Math.max(1, round(place.size)) };
    case "image":
      return { page: place.page, box: box(place.box) };
    case "ink":
      return {
        page: place.page,
        width: Math.max(0.1, round(place.width)),
        paths: place.paths.map((path) => path.map((n) => round(n, 100))),
      };
  }
}

export function writtenPosition(place: Place, file: Sha256): string | null {
  const text = JSON.stringify({ v: VERSION, file, ...rounded(place) });
  return text.length > limits.textBytes ? null : text;
}

export const pagesOf = (place: Place): readonly number[] =>
  "parts" in place ? place.parts.map(({ page }) => page) : [place.page];

export function boxOf([x, y]: Point, [X, Y]: Point): Box {
  return [Math.min(x, X), Math.min(y, Y), Math.abs(X - x), 0, 0, Math.abs(Y - y)];
}

export function cornersOf([x, y, ux, uy, vx, vy]: Box): readonly [Point, Point, Point, Point] {
  return [
    [x, y],
    [x + ux, y + uy],
    [x + ux + vx, y + uy + vy],
    [x + vx, y + vy],
  ];
}

export type Bounds = readonly [x: number, y: number, X: number, Y: number];

export function boundsOf(points: readonly Point[]): Bounds {
  let [x, y, X, Y] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [a, b] of points) {
    [x, y, X, Y] = [Math.min(x, a), Math.min(y, b), Math.max(X, a), Math.max(Y, b)];
  }
  return [x, y, X, Y];
}

const pointsOf = (path: Path): Point[] =>
  Array.from({ length: path.length / 2 }, (_, at) => [path[2 * at] ?? 0, path[2 * at + 1] ?? 0]);

export function boundsOn(place: Place, page: number): Bounds | null {
  switch (place.type) {
    case "highlight":
    case "underline": {
      const boxes = place.parts.filter((part) => part.page === page).flatMap(({ boxes }) => boxes);
      return boxes.length === 0 ? null : boundsOf(boxes.flatMap(cornersOf));
    }
    case "note":
      return place.page === page ? boundsOf([place.point]) : null;
    case "text":
    case "image":
      return place.page === page ? boundsOf(cornersOf(place.box)) : null;
    case "ink":
      return place.page === page ? boundsOf(place.paths.flatMap(pointsOf)) : null;
  }
}

export function movedBy(place: Place, [right, up]: Point): Place {
  const moved = ([x, y, ...edges]: Box): Box => [x + right, y + up, ...edges];
  switch (place.type) {
    case "highlight":
    case "underline":
      return place;
    case "note":
      return { ...place, point: [place.point[0] + right, place.point[1] + up] };
    case "text":
    case "image":
      return { ...place, box: moved(place.box) };
    case "ink":
      return {
        ...place,
        paths: place.paths.map((path) => path.map((n, at) => n + (at % 2 === 0 ? right : up))),
      };
  }
}

function farthest(points: readonly Point[], from: number, to: number): [at: number, far: number] {
  const [[x, y] = [0, 0], [X, Y] = [0, 0]] = [points[from], points[to]];
  const [dx, dy] = [X - x, Y - y];
  const square = dx * dx + dy * dy;
  let [best, far] = [from, 0];
  for (let at = from + 1; at < to; at += 1) {
    const [a, b] = points[at] ?? [0, 0];
    const share =
      square === 0 ? 0 : Math.min(1, Math.max(0, ((a - x) * dx + (b - y) * dy) / square));
    const distance = Math.hypot(a - x - share * dx, b - y - share * dy);
    if (distance > far) {
      [best, far] = [at, distance];
    }
  }
  return [best, far];
}

function simpler(points: readonly Point[], tolerance: number): Point[] {
  const kept = new Set([0, points.length - 1]);
  const open: [number, number][] = [[0, points.length - 1]];
  for (let part = open.pop(); part !== undefined; part = open.pop()) {
    const [from, to] = part;
    const [at, far] = farthest(points, from, to);
    if (far > tolerance) {
      kept.add(at);
      open.push([from, at], [at, to]);
    }
  }
  return points.filter((_, at) => kept.has(at));
}

export function drawn(
  strokes: readonly (readonly Point[])[],
  page: number,
  width: number,
  file: Sha256,
): Place {
  let kept = strokes;
  for (let tolerance = 0.1; ; tolerance *= 2) {
    kept = kept.map((stroke) => simpler(stroke, tolerance));
    const place: Place = { type: "ink", page, width, paths: kept.map((stroke) => stroke.flat()) };
    if (writtenPosition(place, file) !== null || tolerance > FARTHEST) {
      return place;
    }
  }
}

const digits = (n: number, length: number) =>
  String(Math.min(10 ** length - 1, Math.max(0, Math.round(n)))).padStart(length, "0");

export const orderOf = (page: number, letter: number, top: number) =>
  `${digits(page, 6)}|${digits(letter, 6)}|${digits(top, 6)}`;
