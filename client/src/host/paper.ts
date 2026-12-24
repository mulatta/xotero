import {
  getDocument,
  OPS,
  PDFDataRangeTransport,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import { rightToLeft, type View, type Words, wordsOf } from "./glyphs.ts";
import { Shipped } from "./shipped.ts";

export type Turn = 0 | 90 | 180 | 270;
export type Goal = { readonly url: string } | { readonly page: number; readonly y: number | null };

export interface Shape {
  readonly view: View;
  readonly turn: Turn;
  readonly unit: number;
}
export interface Link {
  readonly box: View;
  readonly goal: Goal;
}
export interface Heading {
  readonly title: string;
  readonly depth: number;
  readonly goal: Goal | null;
}
export interface Contents {
  readonly pages: number;
  readonly first: Shape;
  readonly labels: readonly string[] | null;
}
export interface Drawing {
  readonly turn: Turn;
  readonly wide: number;
  readonly high: number;
  readonly part: readonly [x: number, y: number, wide: number, high: number];
}

type Source =
  | { readonly file: Blob }
  | { readonly size: number; readonly read: (begin: number, end: number) => Promise<Uint8Array> };

const PIECE = 1_048_576;
const REMOTE_PIECE = 32_768;
const PIXELS = 100_000_000;
const HELD = 12;
export const PAGES = 100_000;
const OPERATIONS = 500_000;
const HEADINGS = 5_000;
const DEPTH = 12;

class NoFilters {
  addFilter = () => "none";
  addAlphaFilter = () => "none";
  addLuminosityFilter = () => "none";
  addKnockoutFilter = () => "none";
  destroy(): void {}
}

class Pieces extends PDFDataRangeTransport {
  readonly #read: (begin: number, end: number) => Promise<Uint8Array>;
  readonly #fail: (failure: unknown) => void;

  constructor(
    size: number,
    read: (begin: number, end: number) => Promise<Uint8Array>,
    fail: (failure: unknown) => void,
  ) {
    super(size, null);
    this.#read = read;
    this.#fail = fail;
  }

  override requestDataRange(begin: number, end: number): void {
    this.#read(begin, end).then((piece) => this.onDataRange(begin, piece), this.#fail);
  }
}

export class Locked extends Error {
  override name = "Locked";
}

export class Heavy extends Error {
  override name = "Heavy";
}

const turnOf = (degrees: number) => (((degrees % 360) + 360) % 360) as Turn;

function webAddress(text: unknown): string | null {
  const url = typeof text === "string" ? URL.parse(text) : null;
  return url !== null && /^https?:$/.test(url.protocol) ? url.href : null;
}

export class Paper {
  readonly #pdf: PDFDocumentProxy;
  readonly #held = new Map<number, PDFPageProxy>();
  #opened = 0;

  private constructor(pdf: PDFDocumentProxy) {
    this.#pdf = pdf;
  }

  static async open(source: Source, password?: string): Promise<Paper> {
    const lost = Promise.withResolvers<never>();
    const isFile = "file" in source;
    const read = isFile
      ? async (begin: number, end: number) =>
          new Uint8Array(await source.file.slice(begin, end).arrayBuffer())
      : source.read;
    const { fonts } = globalThis as { fonts?: FontFaceSet };
    const page = { fonts, createElement: () => new OffscreenCanvas(1, 1) };
    const task = getDocument({
      range: new Pieces(isFile ? source.file.size : source.size, read, lost.reject),
      rangeChunkSize: isFile ? PIECE : REMOTE_PIECE,
      enableXfa: false,
      useSystemFonts: false,
      fontExtraProperties: true,
      maxImageSize: PIXELS,
      ownerDocument: page as unknown as HTMLDocument,
      BinaryDataFactory: Shipped,
      FilterFactory: NoFilters,
      ...(password === undefined ? {} : { password }),
    });
    task.onPassword = () => {
      lost.reject(new Locked("the file asks for a password"));
    };
    return new Paper(await Promise.race([task.promise, lost.promise]));
  }

  async contents(): Promise<Contents> {
    const pages = this.#pdf.numPages;
    if (pages > PAGES) {
      throw new Heavy("the file claims too many pages");
    }
    return {
      pages,
      first: await this.shape(0),
      labels: await this.#pdf.getPageLabels().catch(() => null),
    };
  }

  async #page(index: number): Promise<PDFPageProxy> {
    const page = this.#held.get(index) ?? (await this.#pdf.getPage(index + 1));
    this.#held.delete(index);
    this.#held.set(index, page);
    for (const [other, held] of this.#held) {
      if (this.#held.size <= HELD) {
        break;
      }
      this.#held.delete(other);
      held.cleanup();
      this.#opened += 1;
    }
    if (this.#opened >= 10 * HELD) {
      this.#opened = 0;
      await this.#pdf.cleanup();
    }
    return page;
  }

  async shape(index: number): Promise<Shape> {
    const { view, rotate, userUnit } = await this.#page(index);
    const [x = 0, y = 0, X = 612, Y = 792] = view;
    return { view: [x, y, X, Y], turn: turnOf(rotate), unit: userUnit };
  }

  async draw(index: number, { turn, wide, high, part }: Drawing): Promise<ImageBitmap> {
    const page = await this.#page(index);
    const rotation = turnOf(page.rotate + turn);
    const viewport = page.getViewport({
      scale: wide / page.getViewport({ scale: 1, rotation }).width,
      rotation,
    });
    const canvas = new OffscreenCanvas(part[2], part[3]);
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      viewport,
      transform: [1, 0, 0, high / viewport.height, -part[0], -part[1]],
      operationsFilter: (at) => {
        if (at > OPERATIONS) {
          throw new Heavy("the page has too many operations");
        }
        return true;
      },
    }).promise;
    return canvas.transferToImageBitmap();
  }

  async words(index: number): Promise<Words> {
    const page = await this.#page(index);
    const operators = await page.getOperatorList();
    const fonts = new Map<string, unknown>();
    for (const [at, operator] of operators.fnArray.entries()) {
      if (operator === OPS.setFont) {
        fonts.set(String(operators.argsArray[at][0]), null);
      }
    }
    await Promise.all(
      [...fonts.keys()].map(
        (name) =>
          new Promise<void>((done) => {
            page.commonObjs.get(name, (font: unknown) => {
              fonts.set(name, font);
              done();
            });
          }),
      ),
    );
    const { view } = await this.shape(index);
    return wordsOf(operators, (name) => fonts.get(name), view);
  }

  async text(index: number): Promise<string> {
    const { items } = await (await this.#page(index)).getTextContent();
    const text = items
      .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
      .join("");
    return rightToLeft.test(text) ? (await this.words(index)).text.join("") : text;
  }

  async links(index: number): Promise<Link[]> {
    const found = await (await this.#page(index)).getAnnotations();
    const links: Link[] = [];
    for (const { subtype, rect, url, dest } of found) {
      const goal = subtype === "Link" ? await this.#goal(url, dest) : null;
      if (goal !== null) {
        links.push({ box: rect, goal });
      }
    }
    return links;
  }

  async outline(): Promise<Heading[]> {
    const headings: Heading[] = [];
    type Rows = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>;
    const visit = async (rows: Rows, depth: number): Promise<void> => {
      for (const { title, url, dest, items } of rows ?? []) {
        if (headings.length >= HEADINGS) {
          return;
        }
        headings.push({ title, depth, goal: await this.#goal(url, dest) });
        if (depth < DEPTH) {
          await visit(items, depth + 1);
        }
      }
    };
    await visit(await this.#pdf.getOutline(), 0);
    return headings;
  }

  async #goal(url: unknown, dest: unknown): Promise<Goal | null> {
    const address = webAddress(url);
    if (address !== null) {
      return { url: address };
    }
    try {
      const place = typeof dest === "string" ? await this.#pdf.getDestination(dest) : dest;
      if (!Array.isArray(place)) {
        return null;
      }
      const [target, how, ...rest] = place;
      const page = typeof target === "number" ? target : await this.#pdf.getPageIndex(target);
      const name = Object(how).name;
      const y = name === "XYZ" ? rest[1] : name === "FitH" || name === "FitBH" ? rest[0] : null;
      return { page, y: typeof y === "number" ? y : null };
    } catch {
      return null;
    }
  }
}
