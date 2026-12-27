import type { Words } from "../host/book.ts";
import type { Box, Point } from "./position.ts";
import type { WayPoint } from "./view.ts";
import {
  firstOf,
  inOrder,
  isEmpty,
  nearest,
  type Piece,
  partOn,
  piecesOf,
  type Span,
  shares,
} from "./words.ts";

const ABOVE = 1;
const BESIDE = 2;

const lines = new WeakMap<Words, readonly Piece[]>();

const hasArea = ([, , ux, uy, vx, vy]: Box) => Math.abs(ux * vy - uy * vx) > 0;

function linesOf(words: Words): readonly Piece[] {
  const known =
    lines.get(words) ??
    piecesOf(words, 0, words.text.length, true).filter(({ box }) => hasArea(box));
  lines.set(words, known);
  return known;
}

function roomIn(box: Box, point: Point): readonly number[] {
  const { along, up, p, q } = shares(box, point);
  return [p + BESIDE * up, along + BESIDE * up - p, q + ABOVE * up, up + ABOVE * up - q];
}

function touched(
  words: Words,
  from: Point,
  to: Point,
  [isOffFirst, isOffLast]: readonly [boolean, boolean],
): readonly [Point, Point] | null {
  let [first, last] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const { box } of linesOf(words)) {
    const [starts, stops] = [roomIn(box, from), roomIn(box, to)];
    let [enters, leaves] = [0, 1];
    for (const [side, start] of starts.entries()) {
      const stop = stops[side] ?? 0;
      if (start < 0) {
        enters = stop < 0 ? Number.POSITIVE_INFINITY : Math.max(enters, start / (start - stop));
      } else if (stop < 0) {
        leaves = Math.min(leaves, start / (start - stop));
      }
    }
    if (enters <= leaves && !(isOffFirst && leaves <= 0) && !(isOffLast && enters >= 1)) {
      [first, last] = [Math.min(first, enters), Math.max(last, leaves)];
    }
  }
  const at = (share: number): Point => [
    from[0] + (to[0] - from[0]) * share,
    from[1] + (to[1] - from[1]) * share,
  ];
  return first > last ? null : [at(first), at(last)];
}

type Touch = readonly [words: Words, page: number, place: Point];

type Read = (page: number) => Promise<Words>;

export interface Met {
  readonly of: Read;
  readonly first: Promise<Touch | null>;
  readonly last: Promise<Touch | null>;
}

const letterNear = (words: Words, place: Point) => nearest(words, place, linesOf(words)) ?? 0;

export function metOn(
  of: Read,
  way: readonly WayPoint[],
  before: Met = { of, first: Promise.resolve(null), last: Promise.resolve(null) },
): Met {
  return way.reduce(({ first, last }, { page, point, isOff = false }, n) => {
    const next = way[n + 1];
    const goal = next?.page === page ? next : null;
    const met =
      isOff && goal === null
        ? Promise.resolve(null)
        : of(page).then(
            (words) =>
              touched(words, point, goal?.point ?? point, [isOff, goal?.isOff ?? false])?.map(
                (place): Touch => [words, page, place],
              ) ?? null,
            () => null,
          );
    return {
      of,
      first: first.then((touch) => touch ?? met.then((found) => found?.[0] ?? null)),
      last: met.then((found) => found?.[1] ?? last),
    };
  }, before);
}

async function isWritten(of: Read, span: Span, ends: readonly Touch[]): Promise<boolean> {
  const hasText = (words: Words | null, page: number) => {
    if (words === null) {
      return false;
    }
    const [from, to] = partOn(span, page, words.text.length);
    return firstOf(words, from, to) < to;
  };
  if (ends.some(([words, page]) => hasText(words, page))) {
    return true;
  }
  const { from, to } = inOrder(span);
  for (let page = from.page + 1; page < to.page; page += 1) {
    if (hasText(await of(page).catch(() => null), page)) {
      return true;
    }
  }
  return false;
}

export async function spanOf({ of, first, last }: Met): Promise<Span | null> {
  const [from, to] = await Promise.all([first, last]);
  if (from === null || to === null) {
    return null;
  }
  const spot = ([words, page, place]: Touch) => ({ page, at: letterNear(words, place) });
  const span = { from: spot(from), to: spot(to) };
  return isEmpty(span) || (await isWritten(of, span, [from, to])) ? span : null;
}
