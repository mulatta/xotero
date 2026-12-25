import {
  getDocument,
  PDFDataRangeTransport,
  type PDFPageProxy,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { desk, type FromDesk, PAGES, type ToDesk } from "./desk.ts";
import { Shipped } from "./shipped.ts";

export type Told = { readonly text: string } | "started" | "unread" | "end";

export class Unread extends Error {
  override name = "Unread";
}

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
  readonly #fail: (failure: unknown) => void;

  constructor(file: Blob, fail: (failure: unknown) => void) {
    super(file.size, null);
    this.#file = file;
    this.#fail = fail;
  }

  override requestDataRange(begin: number, end: number): void {
    this.#file
      .slice(begin, end)
      .arrayBuffer()
      .then((piece) => this.onDataRange(begin, new Uint8Array(piece)), this.#fail);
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
  const lost = Promise.withResolvers<never>();
  const unlessLost = <T>(work: Promise<T>) => Promise.race([work, lost.promise]);
  let unread: Unread | null = null;
  let stopReading = () => {};
  const fail = (cause: unknown) => {
    unread ??= new Unread("the bytes cannot be read", { cause });
    lost.reject(unread);
    stopReading();
  };
  const { promise } = getDocument({
    range: new Stored(file, fail),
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
  const pdf = await unlessLost(promise);
  if (pdf.numPages > PAGES) {
    throw new Error("the file claims too many pages");
  }
  let broken = 0;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    room = ROOM;
    try {
      const page = await unlessLost(pdf.getPage(number));
      const reader = page.streamTextContent().getReader();
      stopReading = () => void reader.cancel(unread).catch(() => {});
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
    if (unread !== null) {
      throw unread;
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
      if (failure instanceof Unread) {
        tell("unread");
        return;
      }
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
