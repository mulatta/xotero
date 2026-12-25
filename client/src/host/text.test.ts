import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Told } from "./pdf.ts";
import { NotRead, textOf } from "./text.ts";

const greeting = { sourceName: "worker", targetName: "main", action: "ready" };
let reader: Reader;
let starts = true;

class Reader {
  onmessage: ((event: { data: Told | typeof greeting }) => void) | null = null;
  onerror: ((failure: { message: string; preventDefault(): void }) => void) | null = null;
  given: unknown;
  ended = 0;
  constructor() {
    reader = this;
  }
  postMessage(file: Blob) {
    this.given = file;
    if (starts) {
      this.onmessage?.({ data: greeting });
      this.onmessage?.({ data: "started" });
    }
  }
  terminate() {
    this.ended += 1;
  }
  tell(...told: Told[]) {
    for (const data of told) {
      this.onmessage?.({ data });
    }
  }
}

beforeEach(() => {
  starts = true;
  vi.useFakeTimers();
  vi.stubGlobal("Worker", Reader);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const file = new Blob(["%PDF"]);
const never = new AbortController().signal;
const size = (text: string | null) => new TextEncoder().encode(text ?? "").length;

test("the pages of a PDF are one text", async () => {
  const text = textOf(file, never);
  expect(reader.given).toBe(file);
  reader.tell({ text: "River\0 delta\n" }, { text: "Coast" }, "end");
  expect(await text).toBe("River delta\nCoast");
  expect(reader.ended).toBe(1);
});

test.each<[string, Told[]]>([
  ["no pages", ["end"]],
  ["pages without text", [{ text: "" }, { text: " \n" }, "end"]],
])("%s give no text", async (_, told) => {
  const text = textOf(file, never);
  reader.tell(...told);
  expect(await text).toBeNull();
});

test("a long text ends at what the server takes, between two letters", async () => {
  const all = textOf(file, never);
  const text = `a${"하".repeat(200_000)}`;
  for (let left = 10; left > 0 && reader.ended === 0; left -= 1) {
    reader.tell({ text });
  }
  expect(reader.ended).toBe(1);
  expect(size(await all)).toBeGreaterThan(1_048_570);
  expect(size(await all)).toBeLessThanOrEqual(1_048_576);
  expect((await all)?.isWellFormed()).toBe(true);
});

test("a PDF that takes too long gives the pages before", async () => {
  const text = textOf(file, never);
  reader.tell({ text: "River" });
  await vi.advanceTimersByTimeAsync(119_000);
  expect(reader.ended).toBe(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await text).toBe("River");
  expect(reader.ended).toBe(1);
});

test("a reader that breaks gives the pages before", async () => {
  const text = textOf(file, never);
  reader.tell({ text: "River" });
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  reader.onerror?.({ message: "x is not a function", preventDefault: () => {} });
  expect(await text).toBe("River");
  expect(said.mock.calls).toEqual([["The reader of PDF files broke: x is not a function"]]);
  said.mockRestore();
});

test("a file that cannot be read has no text yet", async () => {
  const text = textOf(file, never);
  reader.tell({ text: "River" }, "unread");
  await expect(text).rejects.toThrow(NotRead);
  expect(reader.ended).toBe(1);
});

test("a reader ends with its owner", async () => {
  const stop = new AbortController();
  void textOf(file, stop.signal);
  stop.abort();
  expect(reader.ended).toBe(1);
});

test.each<[string, () => void]>([
  [
    "whose code does not come",
    () => reader.onerror?.({ message: "404", preventDefault: () => {} }),
  ],
  ["that says nothing for two minutes", () => vi.advanceTimersByTime(120_000)],
])("a reader %s has read nothing", async (_, fail) => {
  starts = false;
  const text = textOf(file, never);
  fail();
  await expect(text).rejects.toThrow("the reader of PDF files did not start");
  expect(reader.ended).toBe(1);
});
