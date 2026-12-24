export interface Glyph {
  readonly letter: string;
  readonly width: number;
  readonly box: readonly [left: number, bottom: number, right: number, top: number];
}

const EM = 1000;

const u16 = (...numbers: number[]) => numbers.flatMap((n) => [(n >> 8) & 255, n & 255]);
const u32 = (n: number) => u16(n >>> 16, n & 65535);

function outline({ box: [left, bottom, right, top] }: Glyph): number[] {
  const [wide, high] = [right - left, top - bottom];
  const corners = [...[1, 1, 1, 1], ...u16(left, 0, wide, 0), ...u16(bottom, high, 0, -high)];
  return [...u16(1, left, bottom, right, top), ...u16(3, 0), ...corners];
}

export function boxFont(glyphs: readonly Glyph[]): Uint8Array<ArrayBuffer> {
  const empty: Glyph = { letter: "", width: EM, box: [0, 0, 0, 0] };
  const all = [empty, ...glyphs];
  const outlines = all.map((glyph, at) => (at === 0 ? [] : outline(glyph)));
  let end = 0;
  const places = [0, ...outlines.map(({ length }) => (end += length))];
  const tables: [string, number[]][] = [
    ["glyf", outlines.flat()],
    [
      "head",
      [
        ...u32(0x10000),
        ...u32(0x10000),
        ...u32(0),
        ...u32(0x5f0f3cf5),
        ...u16(0, EM),
        ...Array(16).fill(0),
        ...u16(0, -200, EM, 900),
        ...u16(0, 8, 2, 1, 0),
      ],
    ],
    [
      "hhea",
      [...u32(0x10000), ...u16(880, -120, 0, EM, 0, 0, EM, 1, 0, 0, 0, 0, 0, 0, 0, all.length)],
    ],
    ["hmtx", all.flatMap(({ width, box: [left] }) => u16(width, left))],
    ["loca", places.flatMap(u32)],
    ["maxp", [...u32(0x10000), ...u16(all.length, 4, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)]],
  ];
  const padded = tables.map(([, bytes]) => [...bytes, ...Array(-bytes.length & 3).fill(0)]);
  let place = 12 + 16 * tables.length;
  const rows = tables.flatMap(([name, bytes], at) => {
    const row = [
      ...Array.from(name, (letter) => letter.charCodeAt(0)),
      ...u32(0),
      ...u32(place),
      ...u32(bytes.length),
    ];
    place += padded[at]?.length ?? 0;
    return row;
  });
  return Uint8Array.from([
    ...u32(0x10000),
    ...u16(tables.length, 64, 2, 32),
    ...rows,
    ...padded.flat(),
  ]);
}
