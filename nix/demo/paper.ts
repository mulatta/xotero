import { crc32, deflateSync } from "node:zlib";
import type { Sha256 } from "../../client/src/api/generated.ts";
import {
  type Box,
  orderOf,
  type Place,
  type Point,
  writtenPosition,
} from "../../client/src/reader/position.ts";
import { pdfOf, stream } from "../../client/test/pdf.ts";

const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 84;
const BODY = 11;

// The metrics of Helvetica for the characters 32 to 126, in thousandths of the size.
const widths =
  `278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556
  556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778
  667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556
  556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584`
    .split(/\s+/)
    .map(Number);

const wide = (text: string, size: number) =>
  Array.from(text, (letter) => widths[letter.charCodeAt(0) - 32] ?? 0).reduce((a, b) => a + b, 0) *
  (size / 1000);

function wrapped(text: string, size: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const longer = line === "" ? word : `${line} ${word}`;
    if (line !== "" && wide(longer, size) > WIDTH - 2 * MARGIN) {
      lines.push(line);
      line = word;
    } else {
      line = longer;
    }
  }
  return [...lines, line];
}

interface Line {
  readonly page: number;
  readonly y: number;
  readonly text: string;
  readonly size: number;
}

export interface Marking {
  readonly type: Place["type"];
  readonly color: string;
  readonly page: string;
  readonly order: string;
  readonly position: string;
  readonly text?: string;
  readonly comment?: string;
}

export class Paper {
  readonly #drawn: string[] = [];
  readonly #lines: Line[] = [];
  #y = 0;

  page(): this {
    this.#drawn.push("");
    this.#y = HEIGHT - MARGIN;
    return this;
  }

  #draw(content: string): void {
    this.#drawn[this.#drawn.length - 1] += `${content}\n`;
  }

  #write(text: string, size: number, font: "F1" | "F2"): void {
    for (const line of wrapped(text, size)) {
      this.#y -= size * 1.45;
      this.#lines.push({ page: this.#drawn.length - 1, y: this.#y, text: line, size });
      const escaped = line.replace(/[()\\]/g, "\\$&");
      this.#draw(`BT /${font} ${size} Tf ${MARGIN} ${this.#y.toFixed(2)} Td (${escaped}) Tj ET`);
    }
  }

  title(text: string): this {
    this.#write(text, 19, "F2");
    this.#y -= 6;
    return this;
  }

  heading(text: string): this {
    this.#y -= 12;
    this.#write(text, 13, "F2");
    this.#y -= 2;
    return this;
  }

  text(text: string): this {
    this.#write(text, BODY, "F1");
    this.#y -= 7;
    return this;
  }

  curves(curves: readonly ((share: number) => number)[], caption: string): Box {
    const [width, height] = [WIDTH - 2 * MARGIN, 150];
    const bottom = this.#y - height - 6;
    const inks = ["0.04 0.52 0.85", "0.9 0.28 0.3", "0.19 0.64 0.42"];
    this.#draw(`0.6 G 0.8 w ${MARGIN} ${bottom} ${width} ${height} re S`);
    for (const [at, curve] of curves.entries()) {
      const points = Array.from({ length: 121 }, (_, step) => {
        const y = bottom + height * (0.5 + 0.45 * curve(step / 120));
        return `${(MARGIN + (width * step) / 120).toFixed(2)} ${y.toFixed(2)}`;
      });
      const [first, ...more] = points;
      const line = `${first} m ${more.map((point) => `${point} l`).join(" ")}`;
      this.#draw(`${inks[at % inks.length]} RG 1.4 w ${line} S`);
    }
    this.#y = bottom - 4;
    this.#write(caption, 9, "F1");
    this.#y -= 10;
    return [MARGIN, bottom, width, 0, 0, height];
  }

  bytes(): Uint8Array<ArrayBuffer> {
    const font = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;
    const kids = this.#drawn.map((_, at) => `${5 + 2 * at} 0 R`).join(" ");
    return pdfOf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Kids [${kids}] /Count ${this.#drawn.length} >>`,
      font("Helvetica"),
      font("Helvetica-Bold"),
      ...this.#drawn.flatMap((content, at) => [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Contents ${6 + 2 * at} 0 R
          /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`,
        stream(content),
      ]),
    ]);
  }

  words(): string {
    return this.#lines.map(({ text }) => text).join("\n");
  }

  mark(
    type: "highlight" | "underline",
    phrase: string,
    file: Sha256,
    color: string,
    comment?: string,
  ): Marking {
    for (const page of this.#drawn.keys()) {
      const lines = this.#lines.filter((line) => line.page === page);
      const from = lines
        .map(({ text }) => text)
        .join(" ")
        .indexOf(phrase);
      if (from === -1) {
        continue;
      }
      let start = 0;
      const boxes = lines.flatMap(({ y, text, size }): Box[] => {
        const [first, last] = [from - start, from + phrase.length - start].map((at) =>
          Math.min(Math.max(at, 0), text.length),
        ) as [number, number];
        start += text.length + 1;
        const x = MARGIN + wide(text.slice(0, first), size);
        const width = wide(text.slice(first, last), size);
        return first < last ? [[x, y - 0.22 * size, width, 0, 0, 1.15 * size]] : [];
      });
      const place = { type, parts: [{ page, boxes }] } as const;
      const more = comment === undefined ? {} : { comment };
      const top = HEIGHT - (boxes[0]?.[1] ?? 0);
      return { ...marking(place, page, file, color, from, top), text: phrase, ...more };
    }
    throw new Error(`the paper does not say: ${phrase}`);
  }
}

function marking(
  place: Place,
  page: number,
  file: Sha256,
  color: string,
  letter: number,
  top: number,
): Marking {
  const position = writtenPosition(place, file);
  if (position === null) {
    throw new Error("the mark is too large");
  }
  const order = orderOf(page, letter, top);
  return { type: place.type, color, page: String(page + 1), order, position };
}

export function drawing(
  place: Extract<Place, { page: number }>,
  [, y]: Point,
  file: Sha256,
  color: string,
  comment: string,
): Marking {
  return { ...marking(place, place.page, file, color, 0, HEIGHT - y), comment };
}

type Colour = readonly [red: number, green: number, blue: number];

export function picture(
  width: number,
  height: number,
  colourAt: (x: number, y: number) => Colour,
): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      rows.set(colourAt(x, y), y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
