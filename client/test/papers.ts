import { boxFont, type Glyph } from "./font.ts";
import { pdf, pdfOf, stream } from "./pdf.ts";

export const target = "TARGET WORDS";
export const hebrew = { target: "מטרה", around: ["זהו", "משפט", "קצר", "בעברית"] };
export const japanese = { target: "目標", before: "縦書きの文章に", after: "があります" };

const text = (bytes: Uint8Array) =>
  Array.from({ length: Math.ceil(bytes.length / 4096) }, (_, at) =>
    String.fromCharCode(...bytes.subarray(at * 4096, (at + 1) * 4096)),
  ).join("");
const hex = (n: number) => n.toString(16).padStart(4, "0");

export class Objects {
  readonly #bodies: string[] = ["", ""];

  add(body: string): number {
    return this.#bodies.push(body);
  }

  set(at: number, body: string): void {
    this.#bodies[at - 1] = body;
  }

  close(pages: readonly number[], catalog = ""): Uint8Array<ArrayBuffer> {
    this.#bodies[0] = `<< /Type /Catalog /Pages 2 0 R ${catalog}>>`;
    const kids = pages.map((page) => `${page} 0 R`).join(" ");
    this.#bodies[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`;
    return pdfOf(this.#bodies);
  }
}

export class BoxFont {
  readonly #letters: readonly string[];
  readonly across: number;
  readonly down: number;

  constructor(objects: Objects, letters: string, wide: number) {
    this.#letters = [...new Set(letters)];
    const glyphs = this.#letters.map((letter, at): Glyph => {
      const width = wide === 1000 ? 1000 : wide + (at % 3) * 60;
      const box =
        wide === 1000 ? ([100, -40, 900, 800] as const) : ([40, 0, width - 40, 560] as const);
      return letter === " " ? { letter, width: 280, box: [0, 0, 0, 0] } : { letter, width, box };
    });
    const file = text(boxFont(glyphs));
    const program = objects.add(stream(file, `/Length1 ${file.length} `));
    const about = objects.add(
      `<< /Type /FontDescriptor /FontName /ABCDEF+Boxes /Flags 4 /FontBBox [0 -120 1000 880]
        /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 /FontFile2 ${program} 0 R >>`,
    );
    const widths = glyphs.map(({ width }) => width).join(" ");
    const font = objects.add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Boxes /CIDToGIDMap /Identity
        /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>
        /FontDescriptor ${about} 0 R /DW 1000 /DW2 [880 -1000] /W [1 [${widths}]] >>`,
    );
    const map = this.#letters
      .map((letter, at) => `<${hex(at + 1)}> <${hex(letter.charCodeAt(0))}>`)
      .join("\n");
    const unicode = objects.add(
      stream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def /CMapType 2 def
1 begincodespacerange <0000> <ffff> endcodespacerange
${this.#letters.length} beginbfchar
${map}
endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end`),
    );
    const type0 = (encoding: string) =>
      objects.add(`<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Boxes /Encoding /${encoding}
        /DescendantFonts [${font} 0 R] /ToUnicode ${unicode} 0 R >>`);
    this.across = type0("Identity-H");
    this.down = type0("Identity-V");
  }

  codes(word: string): string {
    return `<${Array.from(word, (letter) => hex(this.#letters.indexOf(letter) + 1)).join("")}>`;
  }
}

export interface Sheet {
  readonly content: string;
  readonly more?: string;
  readonly fonts?: string;
  readonly images?: string;
}

const standard = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;
const letter = "/MediaBox [0 0 612 792]";

export function addPage(
  objects: Objects,
  { content, more = letter, fonts = "", images = "" }: Sheet,
): number {
  const drawn = objects.add(stream(content));
  return objects.add(
    `<< /Type /Page /Parent 2 0 R ${more} /Contents ${drawn} 0 R /Resources <<
      /Font << /F1 ${standard("Helvetica")} ${fonts} >> /XObject << ${images} >> >> >>`,
  );
}

const reversed = (word: string) => [...word].toReversed().join("");

export type Mark = readonly [x: number, y: number, X: number, Y: number];
export interface Marks {
  readonly image: Mark;
  readonly text: Mark;
  readonly note: Mark;
  readonly ink: readonly (readonly [number, number])[];
}

const paint = ({ image, text, note, ink }: Marks) => {
  const block = ([x, y, X, Y]: Mark) => `${x} ${y} ${X - x} ${Y - y} re f`;
  const way = ink.map(([x, y], at) => `${x} ${y} ${at === 0 ? "m" : "l"}`).join(" ");
  return `0 0 1 rg ${block(image)} 0 1 1 rg ${block(text)} 1 0 1 rg ${block(note)}
0 0.6 0 RG 3 w ${way} S 0 g`;
};

export const marks: Marks = {
  image: [120, 180, 240, 250],
  text: [330, 260, 470, 290],
  note: [420, 340, 432, 352],
  ink: [
    [130, 110],
    [230, 160],
    [330, 100],
    [430, 165],
  ],
};

const words =
  `The library keeps a copy of each paper and of what its readers wrote beside it. A mark belongs
to the place where somebody made it, and it stays there when the page is turned or drawn at another size.
Two devices may write at once, and neither of them has to wait for the other one.`.split(/\s+/);

function lines(wide: number, count: number, from = 0): string[] {
  const found: string[] = [];
  let at = from;
  while (found.length < count) {
    let one = "";
    while (one.length < wide) {
      one += `${one === "" ? "" : " "}${words[at % words.length]}`;
      at += 1;
    }
    found.push(one);
  }
  return found;
}

export const show = (one: string) => `(${one.replace(/[()\\]/g, "\\$&")}) Tj`;

function columns(): string {
  const column = (x: number, from: number) => {
    const rows = lines(40, 22, from).map((one, at) => {
      const isTarget = x > 300 && at === 5;
      const body = isTarget
        ? `${show("so that the ")} 1 0 0 rg ${show(target)} 0 g ${show(" stay here")}`
        : show(one);
      return `${body} 0 -14 Td`;
    });
    return `BT /F1 10 Tf ${x} 700 Td ${rows.join("\n")} ET`;
  };
  return `BT /F1 18 Tf 72 738 Td ${show("A paper in two columns")} ET\n${column(72, 0)}\n${column(320, 30)}\n${paint(marks)}`;
}

function vertical(font: BoxFont): string {
  const { before, target, after } = japanese;
  const column = (x: number, body: string) => `BT /F3 16 Tf ${x} 700 Td ${body} ET`;
  const plain = `${font.codes(before + after)} Tj`;
  return [
    column(500, plain),
    column(
      470,
      `${font.codes(before)} Tj 1 0 0 rg ${font.codes(target)} Tj 0 g ${font.codes(after)} Tj`,
    ),
    column(440, plain),
    paint(marks),
  ].join("\n");
}

// As browsers and Word write it: the letters of a line from left to right, as the eye sees them.
function rightToLeft(font: BoxFont): string {
  const { around, target } = hebrew;
  const seen = (word: string) => `${font.codes(reversed(word))} Tj`;
  const [one = "", two = "", three = "", four = ""] = around;
  const gap = `${font.codes(" ")} Tj`;
  const right = (y: number, body: string) => `BT /F3 16 Tf 300 ${y} Td ${body} ET`;
  return [
    right(700, [four, three, two, one].map(seen).join(` ${gap} `)),
    right(
      676,
      `${seen(four)} ${gap} /F1 16 Tf ${show("PDF 17")} /F3 16 Tf ${gap}
       1 0 0 rg ${seen(target)} 0 g ${gap} ${seen(one)}`,
    ),
    right(652, [three, one, two].map(seen).join(` ${gap} `)),
    paint(marks),
  ].join("\n");
}

const sentence = (size: number) =>
  `/F1 ${size} Tf ${show("select the ")} 1 0 0 rg ${show(target)} 0 g ${show(" and nothing else")}`;

function scanned(objects: Objects): number {
  const [wide, high] = [612, 792];
  const dots = new Uint8Array(wide * high * 3).fill(250);
  const block = ([x, y, X, Y]: Mark, colour: readonly number[]) => {
    for (let row = high - Y; row < high - y; row += 1) {
      for (let column = x; column < X; column += 1) {
        dots.set(colour, (row * wide + column) * 3);
      }
    }
  };
  for (let line = 0; line < 24; line += 1) {
    block([72, 420 + line * 14, 540 - ((line * 37) % 90), 427 + line * 14], [60, 60, 60]);
  }
  block(marks.image, [0, 0, 255]);
  block(marks.text, [0, 255, 255]);
  block(marks.note, [255, 0, 255]);
  marks.ink.slice(1).forEach(([X, Y], at) => {
    const [x, y] = marks.ink[at] ?? [0, 0];
    for (let step = 0; step <= 400; step += 1) {
      const [a, b] = [x + ((X - x) * step) / 400, y + ((Y - y) * step) / 400];
      block(
        [Math.round(a) - 1, Math.round(b) - 1, Math.round(a) + 2, Math.round(b) + 2],
        [0, 153, 0],
      );
    }
  });
  return objects.add(
    stream(
      text(dots),
      `/Type /XObject /Subtype /Image /Width ${wide} /Height ${high} /ColorSpace /DeviceRGB /BitsPerComponent 8 `,
    ),
  );
}

export const kinds = [
  "columns",
  "vertical",
  "right to left",
  "rotated",
  "cropped",
  "scan",
] as const;
export type PaperKind = (typeof kinds)[number];

export function everyKind(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const { around, target: goal } = hebrew;
  const letters = new BoxFont(objects, `${around.join("")}${goal} `, 420);
  const ideographs = new BoxFont(objects, Object.values(japanese).join(""), 1000);
  const image = scanned(objects);
  const crop = "/MediaBox [0 0 700 900] /CropBox [50 80 650 830]";
  const link = objects.add(
    `<< /Type /Annot /Subtype /Link /Rect [72 734 300 756] /Border [0 0 0]
      /A << /S /URI /URI (https://example.org/paper) >> >>`,
  );
  const inside = objects.add(
    `<< /Type /Annot /Subtype /Link /Rect [320 734 500 756] /Border [0 0 0] /Dest (scan) >>`,
  );
  const pages = [
    addPage(objects, {
      content: columns(),
      more: `${letter} /Annots [${link} 0 R ${inside} 0 R]`,
    }),
    addPage(objects, { content: vertical(ideographs), fonts: `/F3 ${ideographs.down} 0 R` }),
    addPage(objects, { content: rightToLeft(letters), fonts: `/F3 ${letters.across} 0 R` }),
    addPage(objects, {
      content: `BT 0 1 -1 0 100 150 Tm ${sentence(14)} ET ${paint({ ...marks, ink: marks.ink.map(([x, y]) => [x + 60, y + 60]) })}`,
      more: `${crop} /Rotate 90`,
    }),
    addPage(objects, {
      content: `BT 120 700 Td ${sentence(14)} ET ${paint(marks)}`,
      more: `${crop} /UserUnit 1.5`,
    }),
    addPage(objects, { content: "q 612 0 0 792 0 0 cm /Im0 Do Q", images: `/Im0 ${image} 0 R` }),
  ];
  const last = pages.at(-1);
  const names = objects.add(`<< /Names [(scan) [${last} 0 R /XYZ 0 700 null]] >>`);
  const root = objects.add("");
  const first = objects.add("");
  const second = objects.add("");
  objects.set(root, `<< /Type /Outlines /First ${first} 0 R /Last ${second} 0 R /Count 2 >>`);
  objects.set(
    first,
    `<< /Title (Two columns) /Parent ${root} 0 R /Next ${second} 0 R /Dest [${pages[0]} 0 R /XYZ 0 792 null] >>`,
  );
  objects.set(
    second,
    `<< /Title (The scan) /Parent ${root} 0 R /Prev ${first} 0 R /Dest (scan) >>`,
  );
  return objects.close(
    pages,
    `/Names << /Dests ${names} 0 R >> /Outlines ${root} 0 R
     /PageLabels << /Nums [0 << /S /r >> 2 << /S /D >>] >> `,
  );
}

// The password of the user is "river". The key and /U follow from it as the PDF standard says for revision 2.
export function lockedPaper(): Uint8Array<ArrayBuffer> {
  const id = `<${"ef".repeat(16)}>`;
  const user = "fc1115ac434ba78b2df38ad42ad02b844b6fae76f8a0c7b70714e73a2ec0663e";
  return pdf([""], {
    trailer: `/ID [${id} ${id}] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4
      /O <${"ab".repeat(32)}> /U <${user}> >> `,
  });
}

export function manyPages(claimed: number): Uint8Array<ArrayBuffer> {
  const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>";
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${claimed} /Kids [3 0 R 4 0 R] >>`,
    `<< /Type /Pages /Parent 2 0 R /Count ${claimed - 1} /Kids [4 0 R] >>`,
    page,
  ]);
}

export const review = {
  heads: ["The review of gauges, sheet one", "The review of gauges, sheet two"],
  feet: ["Printed for the trial, 1", "Printed for the trial, 2"],
  caption: "Figure 1. A picture without a letter in it.",
  last: ["and so end the ", "LAST WORDS", " of this sheet"],
  lastAt: 3114,
  first: ["Here begin the ", "FIRST WORDS", " of the second sheet"],
  picture: [72, 560, 272, 700],
} as const;

const red = ([before, word, after]: readonly [string, string, string]) =>
  `${show(before)} 1 0 0 rg ${show(word)} 0 g ${show(after)}`;

export function headsLast(): Uint8Array<ArrayBuffer> {
  const objects = new Objects();
  const column = (x: number, y: number, rows: readonly string[]) =>
    `BT /F1 10 Tf ${x} ${y} Td ${rows.map((row) => `${row} 0 -14 Td`).join("\n")} ET`;
  const [x, y, X, Y] = review.picture;
  const sheets = [
    [
      `0 0 1 rg ${x} ${y} ${X - x} ${Y - y} re f 0 g`,
      column(72, 540, [review.caption, ...lines(40, 30)].map(show)),
      column(320, 700, [...lines(40, 42, 60).map(show), red(review.last)]),
    ],
    [
      column(72, 700, [red(review.first), ...lines(40, 42, 20).map(show)]),
      column(320, 700, lines(40, 43, 90).map(show)),
    ],
  ];
  const pages = sheets.map((body, at) =>
    addPage(objects, {
      content: [
        ...body,
        `BT /F1 9 Tf 72 752 Td ${show(review.heads[at] ?? "")} ET`,
        `BT /F1 9 Tf 250 48 Td ${show(review.feet[at] ?? "")} ET`,
      ].join("\n"),
    }),
  );
  return objects.close(pages);
}
