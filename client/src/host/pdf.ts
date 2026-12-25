import {
  getDocument,
  PDFDataRangeTransport,
  type PDFPageProxy,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { desk, type FromDesk, PAGES, type ToDesk } from "./desk.ts";
import { Shipped } from "./shipped.ts";

export type Told = { readonly text: string } | "started" | "end";

const PIECE = 1_048_576;
const ROOM = 134_217_728;

const DICTIONARY = 256;

let isCounting = false;
let room = ROOM;
const take = (bytes: number) => {
  room -= bytes;
  if (room < 0) {
    throw new RangeError("a part of the PDF is too large");
  }
};

// PDF.js unpacks as it reads, and into a Uint8Array, only when it finds no DecompressionStream.
Reflect.deleteProperty(globalThis, "DecompressionStream");

function countBytes(): void {
  isCounting = true;
  globalThis.Uint8Array = new Proxy(Uint8Array, {
    construct: (made, given, asked) => {
      const array = Reflect.construct(made, given, asked);
      take(given[0] instanceof ArrayBuffer ? 0 : array.byteLength);
      return array;
    },
  });
  // PDF.js has a Map in each dictionary.
  globalThis.Map = new Proxy(Map, {
    construct: (made, given, asked) => {
      take(DICTIONARY);
      return Reflect.construct(made, given, asked);
    },
  });
}

class CharacterMaps extends Shipped {
  override fetch(asked: { kind: string; filename: string }): Promise<Uint8Array> {
    if (asked.kind !== "cMapUrl") {
      return Promise.reject(new Error("the text of a file needs no font"));
    }
    return super.fetch(asked);
  }
}

class Stored extends PDFDataRangeTransport {
  readonly #file: Blob;

  constructor(file: Blob) {
    super(file.size, null);
    this.#file = file;
  }

  override async requestDataRange(begin: number, end: number): Promise<void> {
    const piece = await this.#file.slice(begin, end).arrayBuffer();
    this.onDataRange(begin, new Uint8Array(piece));
  }
}

type TextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;

const textOf = ({ items }: TextContent) =>
  items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");

export async function* textsOf(file: Blob): AsyncGenerator<string> {
  if (!isCounting) {
    countBytes();
  }
  room = ROOM + file.size;
  const { promise } = getDocument({
    range: new Stored(file),
    rangeChunkSize: PIECE,
    disableAutoFetch: true,
    disableStream: true,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    BinaryDataFactory: CharacterMaps,
    verbosity: VerbosityLevel.ERRORS,
  });
  const pdf = await promise;
  if (pdf.numPages > PAGES) {
    throw new Error("the file claims too many pages");
  }
  let broken = 0;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    room = ROOM;
    try {
      const page = await pdf.getPage(number);
      const reader = page.streamTextContent().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        yield textOf(value);
      }
      page.cleanup();
    } catch {
      broken += 1;
    }
    yield "\n";
  }
  if (broken > 0) {
    console.warn(`cannot read ${broken} of ${pdf.numPages} pages`);
  }
}

if ("importScripts" in globalThis) {
  const tell = (told: Told) => postMessage(told);
  const readText = async (file: Blob) => {
    try {
      for await (const text of textsOf(file)) {
        tell({ text });
      }
    } catch (failure) {
      console.warn(`the PDF cannot be read: ${failure}`);
    }
    tell("end");
  };
  const serve = desk((message: FromDesk, transfer: Transferable[] = []) =>
    postMessage(message, { transfer }),
  );
  onmessage = ({ data }: MessageEvent<Blob | ToDesk>) =>
    data instanceof Blob ? readText(data) : "do" in data ? serve(data) : undefined;
  tell("started");
}
