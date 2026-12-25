import { routes } from "../api/generated.ts";
import type { Told } from "./pdf.ts";

const PATIENCE = 120_000;
const MOST = routes.fileText.bytes;

function cut(text: string): string {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(MOST));
  return text.slice(0, read);
}

export class NotRead extends Error {
  override name = "NotRead";
}

export function textOf(file: Blob, signal: AbortSignal): Promise<string | null> {
  const reader = new Worker(new URL("./pdf.ts", import.meta.url), { type: "module" });
  const pieces: string[] = [];
  let length = 0;
  let isStarted = false;
  return new Promise((resolve, reject) => {
    const end = (why = "") => {
      reader.terminate();
      clearTimeout(late);
      signal.removeEventListener("abort", stop);
      if (!isStarted) {
        reject(new Error(`the reader of PDF files did not start: ${why}`));
        return;
      }
      const text = pieces.join("").replaceAll("\0", "");
      resolve(text.trim() === "" ? null : cut(text));
    };
    const stop = () => end("it was stopped");
    const late = setTimeout(end, PATIENCE, "it took too long");
    signal.addEventListener("abort", stop);
    reader.onerror = (failure) => {
      failure.preventDefault();
      if (isStarted) {
        console.error(`The reader of PDF files broke: ${failure.message}`);
      }
      end(failure.message);
    };
    reader.onmessage = ({ data: told }: MessageEvent<Told | { text?: never }>) => {
      if (told === "started") {
        isStarted = true;
        return;
      }
      if (told === "unread") {
        reject(new NotRead("the bytes of a file cannot be read"));
      }
      if (told === "end" || told === "unread") {
        end();
        return;
      }
      // PDF.js greets whoever started its worker with a message of its own.
      if (told.text === undefined) {
        return;
      }
      pieces.push(told.text);
      length += told.text.length;
      if (length >= MOST) {
        end();
      }
    };
    reader.postMessage(file);
  });
}
