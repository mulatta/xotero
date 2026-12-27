import { expect, test } from "vitest";
import { mulberry } from "../../test/hostile.ts";
import type { RecordId } from "../api/generated.ts";
import {
  type Chosen,
  clicked,
  type Held,
  keyed,
  none,
  type Part,
  rowsOf,
  settledOf,
} from "./chosen.ts";

interface Listed {
  readonly record: RecordId;
  readonly isDeleted: boolean;
}

const page = 2;
const helds: readonly Held[] = [
  { isWide: false, isAway: false },
  { isWide: true, isAway: false },
  { isWide: false, isAway: true },
];
const motions: Readonly<Record<string, (at: number, last: number) => number>> = {
  ArrowUp: (at) => at - 1,
  ArrowDown: (at) => at + 1,
  PageUp: (at) => at - page,
  PageDown: (at) => at + page,
  Home: () => 0,
  End: (_, last) => last,
};
const keys = [...Object.keys(motions), " ", "a"];
const parts: readonly Part[] = ["alive", "deleted"];

const pick = <T>(random: () => number, among: readonly T[]): T =>
  among[Math.floor(random() * among.length)] as T;

const heldName = ({ isWide, isAway }: Held) => (isWide ? "Shift+" : isAway ? "Ctrl+" : "");

const between = (rows: readonly RecordId[], one: RecordId, other: RecordId) => {
  const [from, to] = [rows.indexOf(one), rows.indexOf(other)].sort((a, b) => a - b);
  return rows.slice(from, (to ?? 0) + 1);
};

function broken(before: Chosen, after: Chosen, marks: readonly Listed[], act: Act): string | null {
  const { anchor, selection } = after;
  const rows = rowsOf(marks, after.part);
  if (anchor !== null && (!rows.includes(anchor) || selection.records.size === 0)) {
    return `the anchor ${anchor} has no row or no selection`;
  }
  if (act.kind === "flip") {
    return anchor === null || anchor === before.anchor ? null : `the anchor became ${anchor}`;
  }
  if (after.part !== act.part || (selection.active?.record ?? null) !== act.focus) {
    return `the focus is on ${selection.active?.record} in ${after.part}, not on ${act.focus} in ${act.part}`;
  }
  const from = before.part === act.part ? before : { ...none, part: act.part };
  if (act.kind === "range") {
    const start = from.anchor ?? from.selection.active?.record ?? rows[0];
    const range = start === undefined ? [] : between(rows, start, act.reached);
    return anchor === start &&
      selection.active?.record === act.reached &&
      [...selection.records].join() === range.join()
      ? null
      : `the range ${[...selection.records].join()} to ${selection.active?.record} from ${anchor}, not ${range.join()} from ${start}`;
  }
  const made = act.kind === "kept" ? from.anchor : selection.records.size === 0 ? null : act.made;
  return anchor === made ? null : `the anchor is ${anchor}, not ${made}`;
}

interface Moved {
  readonly part: Part;
  readonly focus: RecordId | null;
}

type Act =
  | { readonly kind: "flip" }
  | ({ readonly kind: "range"; readonly reached: RecordId } & Moved)
  | ({ readonly kind: "kept" } & Moved)
  | ({ readonly kind: "made"; readonly made: RecordId } & Moved);

function actOf(
  chosen: Chosen,
  marks: readonly Listed[],
  part: Part,
  key: string,
  held: Held,
): Act | null {
  const rows = rowsOf(marks, part);
  const active = chosen.part === part ? (chosen.selection.active?.record ?? null) : null;
  const motion = motions[key];
  if (motion === undefined) {
    if (key === "a" && held.isAway) {
      return { kind: "kept", part, focus: active };
    }
    return key === " " && active !== null
      ? { kind: "made", part, made: active, focus: active }
      : null;
  }
  if (rows.length === 0) {
    return null;
  }
  const last = rows.length - 1;
  const at = active === null ? -1 : rows.indexOf(active);
  const reached = rows[Math.min(last, Math.max(0, motion(at, last)))] as RecordId;
  return held.isAway
    ? { kind: "kept", part, focus: reached }
    : held.isWide
      ? { kind: "range", part, reached, focus: reached }
      : { kind: "made", part, made: reached, focus: reached };
}

function play(seed: number): string[] {
  const random = mulberry(seed);
  let marks: Listed[] = Array.from({ length: 7 }, (_, n) => ({
    record: `r${n}` as RecordId,
    isDeleted: random() < 0.3,
  }));
  let chosen = none;
  const said: string[] = [];
  for (let step = 0; step < 60; step += 1) {
    const roll = random();
    const mark = pick(random, marks);
    const held = pick(random, helds);
    let next: Chosen | null;
    let act: Act | null;
    if (roll < 0.15) {
      marks = marks.map((one) =>
        one.record === mark.record ? { ...one, isDeleted: !one.isDeleted } : one,
      );
      said.push(`${mark.record} ${mark.isDeleted ? "comes back" : "leaves"}`);
      next = chosen;
      act = { kind: "flip" };
    } else if (roll < 0.45) {
      const part: Part = mark.isDeleted ? "deleted" : "alive";
      said.push(`${heldName(held)}click ${mark.record}`);
      next = clicked(chosen, marks, mark, held);
      const focus = mark.record;
      act = held.isWide
        ? { kind: "range", part, reached: mark.record, focus }
        : { kind: "made", part, made: mark.record, focus };
    } else {
      const part = pick(random, parts);
      const key = pick(random, keys);
      said.push(`${heldName(held)}${key === " " ? "Space" : key} in ${part}`);
      next = keyed(chosen, marks, part, key, held, page);
      act = actOf(chosen, marks, part, key, held);
    }
    if (next === null && act === null) {
      continue;
    }
    if (next === null || act === null) {
      return [...said, next === null ? "the key did nothing" : "a key without a step did one"];
    }
    const after = settledOf(next, marks);
    const fault = broken(chosen, after, marks, act);
    if (fault !== null) {
      return [...said, fault];
    }
    chosen = after;
  }
  return [];
}

test.each(Array.from({ length: 400 }, (_, seed) => seed))(
  "the anchor of a range is one that the user made, after every step of the seed %i",
  (seed) => {
    expect(play(seed)).toEqual([]);
  },
);
