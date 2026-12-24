/// <reference types="vite/client" />
import {
  getDocument,
  PDFDataRangeTransport,
  type PDFPageProxy,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import "pdfjs-dist/legacy/build/pdf.worker.mjs";

export type Told = { readonly text: string } | "started" | "end";

const PIECE = 1_048_576;
const ROOM = 134_217_728;

const DICTIONARY = 256;

let room = ROOM;
const take = (bytes: number) => {
  room -= bytes;
  if (room < 0) {
    throw new RangeError("a part of the PDF is too large");
  }
};

// PDF.js unpacks into a Uint8Array once it finds no DecompressionStream, and has a Map in each dictionary.
Reflect.deleteProperty(globalThis, "DecompressionStream");
globalThis.Uint8Array = new Proxy(Uint8Array, {
  construct: (made, given, asked) => {
    const array = Reflect.construct(made, given, asked);
    take(given[0] instanceof ArrayBuffer ? 0 : array.byteLength);
    return array;
  },
});
globalThis.Map = new Proxy(Map, {
  construct: (made, given, asked) => {
    take(DICTIONARY);
    return Reflect.construct(made, given, asked);
  },
});

const characterMaps = import.meta.glob<string>(
  "../../node_modules/pdfjs-dist/cmaps/*.bcmap",
  // The security policy of the page refuses to fetch a map that Vite put into the code as a data URL.
  { query: "?url&no-inline", import: "default", eager: true },
);

class CharacterMaps {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const address = characterMaps[`../../node_modules/pdfjs-dist/cmaps/${filename}`];
    if (address === undefined) {
      throw new Error(`the client has no ${filename}`);
    }
    return new Uint8Array(await (await fetch(address)).arrayBuffer());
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
  onmessage = async ({ data }: MessageEvent<Blob>) => {
    try {
      for await (const text of textsOf(data)) {
        tell({ text });
      }
    } catch (failure) {
      console.warn(`the PDF cannot be read: ${failure}`);
    }
    tell("end");
  };
  tell("started");
}
