import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface Words {
  readonly text: readonly string[];
  readonly boxes: Float64Array<ArrayBuffer>;
  readonly lines: Uint32Array<ArrayBuffer>;
}

export type View = readonly [x: number, y: number, X: number, Y: number];

type Matrix = readonly [number, number, number, number, number, number];
type Point = readonly [x: number, y: number];

interface Font {
  readonly vertical: boolean;
  readonly fontMatrix?: readonly number[];
  readonly ascent?: number;
  readonly descent?: number;
}

interface Drawn {
  readonly unicode: string;
  readonly width: number;
  readonly isSpace: boolean;
  readonly vmetric: readonly [number, number, number] | null;
}

interface Operators {
  readonly fnArray: readonly number[];
  readonly argsArray: readonly unknown[];
}

interface Letter {
  readonly text: string;
  readonly from: Point;
  readonly along: Point;
  readonly up: Point;
  readonly wide: number;
  readonly low: number;
  readonly high: number;
  readonly size: number;
}

const unit: Matrix = [1, 0, 0, 1, 0, 0];
const times = (a: Matrix, b: ArrayLike<number>): Matrix => {
  const [p = 1, q = 0, r = 0, s = 1, t = 0, u = 0] = Array.from(b);
  return [
    a[0] * p + a[2] * q,
    a[1] * p + a[3] * q,
    a[0] * r + a[2] * s,
    a[1] * r + a[3] * s,
    a[0] * t + a[2] * u + a[4],
    a[1] * t + a[3] * u + a[5],
  ];
};
const through = (m: Matrix, x: number, y: number): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const from = (a: Point, b: Point): Point => [b[0] - a[0], b[1] - a[1]];
const shifted = ([x, y]: Point, [a, b]: Point, by: number): Point => [x + a * by, y + b * by];

const isShape = (value: number | undefined): value is number =>
  value !== undefined && value !== 0 && Math.abs(value) < 2;
const presented = /[ﬀ-﷿ﹰ-ﻼ]/;

interface State {
  readonly matrix: Matrix;
  readonly line: Matrix;
  readonly at: Point;
  readonly start: Point;
  readonly font: Font | null;
  readonly size: number;
  readonly turned: number;
  readonly spacing: number;
  readonly wordSpacing: number;
  readonly stretch: number;
  readonly rise: number;
  readonly leading: number;
}

const begun = { line: unit, at: [0, 0], start: [0, 0] } as const;
const fresh: State = {
  ...begun,
  matrix: unit,
  font: null,
  size: 0,
  turned: 1,
  spacing: 0,
  wordSpacing: 0,
  stretch: 1,
  rise: 0,
  leading: 0,
};

function lettersOf(operators: Operators, fontOf: (name: string) => unknown): Letter[] {
  const letters: Letter[] = [];
  const kept: State[] = [];
  let now = fresh;
  let isOfThePage = true;

  const set = (more: Partial<State>) => {
    now = { ...now, ...more };
  };
  const move = (right: number, up: number) => {
    const start = shifted(now.start, [right, up], 1);
    set({ start, at: start });
  };
  const back = () => {
    now = kept.pop() ?? now;
  };
  const show = (drawn: readonly (Drawn | number | null)[]) => {
    const { font, size, turned, spacing, wordSpacing } = now;
    const [x, y] = now.at;
    if (font === null || !isOfThePage) {
      return;
    }
    const matrix = times(now.matrix, now.line);
    const scale = size * (font.fontMatrix?.[0] ?? 0.001);
    const stretch = now.stretch * turned;
    const across = Math.hypot(matrix[0], matrix[1]) || 1;
    const upward = Math.hypot(matrix[2], matrix[3]) || 1;
    const right: Point = [matrix[0] / across, matrix[1] / across];
    const up: Point = [matrix[2] / upward, matrix[3] / upward];
    const [low, high] = [
      isShape(font.descent) ? font.descent : -0.2,
      isShape(font.ascent) ? font.ascent : 0.85,
    ];
    let done = 0;
    for (const one of drawn) {
      if (typeof one === "number") {
        done += ((font.vertical ? 1 : -1) * one * size) / 1000;
        continue;
      }
      if (one === null) {
        continue;
      }
      const gap = ((one.isSpace ? wordSpacing : 0) + spacing) * turned;
      const text = presented.test(one.unicode) ? one.unicode.normalize("NFKC") : one.unicode;
      if (font.vertical) {
        const [down, middle] = one.vmetric ?? [-1000, 500, 880];
        const advance = -down * scale;
        const wide = one.width * scale;
        letters.push({
          text,
          from: through(matrix, x + wide - middle * scale, y + now.rise - done),
          along: [-up[0], -up[1]],
          up: [-right[0], -right[1]],
          wide: advance * upward,
          low: 0,
          high: wide * across,
          size: size * upward,
        });
        done += advance - gap;
      } else {
        const advance = one.width * scale;
        letters.push({
          text,
          from: through(matrix, x + done * stretch, y + now.rise),
          along: stretch < 0 ? [-right[0], -right[1]] : right,
          up: turned < 0 ? [-up[0], -up[1]] : up,
          wide: Math.abs(advance * stretch) * across,
          low: low * size * upward,
          high: high * size * upward,
          size: size * upward,
        });
        done += advance + gap;
      }
    }
    set({ at: font.vertical ? [x, y - done] : [x + done * stretch, y] });
  };

  operators.fnArray.forEach((operator, at) => {
    const given = operators.argsArray[at] as ArrayLike<unknown> | null;
    const number = (n: number) => Number(given?.[n]);
    switch (operator) {
      case OPS.beginAnnotation:
        isOfThePage = false;
        break;
      case OPS.save:
        kept.push(now);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        back();
        break;
      case OPS.paintFormXObjectBegin:
        kept.push(now);
        set({ matrix: times(now.matrix, (given?.[0] ?? unit) as ArrayLike<number>) });
        break;
      case OPS.transform:
        set({ matrix: times(now.matrix, given as ArrayLike<number>) });
        break;
      case OPS.beginText:
        set(begun);
        break;
      case OPS.setCharSpacing:
        set({ spacing: number(0) });
        break;
      case OPS.setWordSpacing:
        set({ wordSpacing: number(0) });
        break;
      case OPS.setHScale:
        set({ stretch: number(0) / 100 });
        break;
      case OPS.setTextRise:
        set({ rise: number(0) });
        break;
      case OPS.setLeading:
        set({ leading: -number(0) });
        break;
      case OPS.setFont:
        set({
          font: fontOf(String(given?.[0])) as Font,
          size: Math.abs(number(1)),
          turned: number(1) < 0 ? -1 : 1,
        });
        break;
      case OPS.setTextMatrix:
        set({ ...begun, line: times(unit, given?.[0] as ArrayLike<number>) });
        break;
      case OPS.moveText:
        move(number(0), number(1));
        break;
      case OPS.setLeadingMoveText:
        set({ leading: number(1) });
        move(number(0), number(1));
        break;
      case OPS.nextLine:
        move(0, now.leading);
        break;
      case OPS.showText:
        show(given?.[0] as readonly (Drawn | number | null)[]);
        break;
    }
  });
  return letters;
}

const isNumber = (text: string) => /\p{Nd}/u.test(text);
export const rightToLeft = /[֐-ࣿיִ-﷿ﹰ-ﻼ]/;
const isRightToLeft = (text: string) => rightToLeft.test(text) && !isNumber(text);

const GAP = 2;

function follows(last: Letter, next: Letter): boolean {
  const way = from(last.from, next.from);
  const along = dot(way, last.along);
  const isBack = isRightToLeft(last.text) || isRightToLeft(next.text);
  const least = isBack ? -(next.wide + GAP * last.size) : -0.5 * last.size;
  return (
    Math.abs(dot(way, last.up)) < 0.6 * last.size &&
    along > least &&
    along < last.wide + GAP * last.size &&
    dot(last.along, next.along) > 0.9
  );
}

function linesOf(letters: readonly Letter[]): Letter[][] {
  const lines: Letter[][] = [];
  let last: Letter | null = null;
  for (const letter of letters) {
    const line = lines.at(-1);
    if (line !== undefined && last !== null && follows(last, letter)) {
      line.push(letter);
    } else {
      lines.push([letter]);
    }
    last = letter;
  }
  return lines;
}

const turnedRound = (letter: Letter): Letter => ({
  ...letter,
  from: shifted(letter.from, letter.along, letter.wide),
  along: [-letter.along[0], -letter.along[1]],
});

const start = (letter: Letter, line: Letter) => dot(from(line.from, letter.from), line.along);

function spaced(line: readonly Letter[]): Letter[] {
  const [first] = line;
  return line.flatMap((letter, at) => {
    const last = line[at - 1];
    if (first === undefined || last === undefined) {
      return [letter];
    }
    const end = start(last, first) + last.wide;
    const gap = start(letter, first) - end;
    const isOpen = gap > 0.2 * letter.size && last.text.trim() !== "" && letter.text.trim() !== "";
    const space = {
      ...last,
      text: " ",
      from: shifted(last.from, last.along, last.wide),
      wide: gap,
    };
    return isOpen ? [space, letter] : [letter];
  });
}

// A file keeps the letters of a line as the eye sees them, or in any other order. A selection needs the order of reading.
function inReadingOrder(line: readonly Letter[]): Letter[] {
  if (!line.some(({ text }) => isRightToLeft(text))) {
    return spaced(line);
  }
  const [first] = line;
  const seen =
    first === undefined
      ? []
      : spaced(line.toSorted((one, other) => start(one, first) - start(other, first)));
  const backward = seen.filter(({ text }) => isRightToLeft(text)).length;
  const forward = seen.filter(({ text }) => /\p{L}/u.test(text)).length - backward;
  const isBackward = backward >= forward;
  const ways = seen.map(({ text }) =>
    isRightToLeft(text) ? true : /[\p{L}\p{Nd}]/u.test(text) ? false : null,
  );
  const settled = ways.map((way, at) => {
    if (way !== null) {
      return way;
    }
    const before = ways.slice(0, at).findLast((one) => one !== null);
    const after = ways.slice(at + 1).find((one) => one !== null);
    return before === after && before !== undefined ? before : isBackward;
  });
  const runs: { isBack: boolean; letters: Letter[] }[] = [];
  seen.forEach((letter, at) => {
    const isBack = settled[at] === true;
    const run = runs.at(-1);
    if (run?.isBack === isBack) {
      run.letters.push(letter);
    } else {
      runs.push({ isBack, letters: [letter] });
    }
  });
  const read = runs.map(({ isBack, letters }) =>
    isBack ? letters.toReversed().map(turnedRound) : letters,
  );
  return (isBackward ? read.toReversed() : read).flat();
}

export function wordsOf(
  operators: Operators,
  fontOf: (name: string) => unknown,
  [x, y, X, Y]: View,
): Words {
  const letters = lettersOf(operators, fontOf).filter((letter) => {
    const [a, b] = shifted(letter.from, letter.along, letter.wide / 2);
    return Number.isFinite(a + b) && a >= x && a <= X && b >= y && b <= Y;
  });
  const lines = linesOf(letters).map(inReadingOrder);
  let count = 0;
  const starts = lines.map(({ length }) => (count += length) - length);
  return {
    text: lines.flatMap((line) => line.map(({ text }) => text)),
    boxes: Float64Array.from(
      lines.flatMap((line) =>
        line.flatMap(({ from, along, up, wide, low, high }) => [
          from[0] + up[0] * low,
          from[1] + up[1] * low,
          along[0] * wide,
          along[1] * wide,
          up[0] * (high - low),
          up[1] * (high - low),
        ]),
      ),
    ),
    lines: Uint32Array.from(starts),
  };
}
