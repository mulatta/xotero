import { expect, test } from "vitest";
import { type Book, NoAnswer } from "../host/book.ts";
import { type Counted, countAll, saidOf } from "./search.ts";

const book = (texts: readonly (string | null)[]) => {
  const asked: number[] = [];
  const ask = async (_: string, { page }: { page: number }) => {
    asked.push(page);
    const text = texts[page] ?? null;
    if (text === null) {
      throw new NoAnswer("slow");
    }
    return text;
  };
  return { asked, book: { contents: { pages: texts.length }, ask } as unknown as Book };
};
const { signal } = new AbortController();
const found = (counted: Counted) =>
  saidOf({ ...counted, needle: "river", total: [...counted.counts.values()].length, number: 1 });

test("a search names the pages that could not be read, and asks for them again", async () => {
  const { book: paper, asked } = book(["river", null, "coast", null]);
  const known = new Map<number, string>();
  const told: Counted[] = [];
  const search = () =>
    countAll(paper, { needle: "river", start: 0, known, signal }, (now) => told.push(now));
  await search();
  expect(told.at(-1)).toEqual({ counts: new Map([[0, 1]]), unread: 2, isDone: true });
  expect(found(told.at(-1) as Counted)).toBe("1 of 1. 2 pages could not be read.");
  await search();
  expect(asked).toEqual([0, 1, 2, 3, 1, 3]);
});

test("a search that the user ended tells nothing more", async () => {
  const { book: paper } = book(["river"]);
  const stop = new AbortController();
  const told: Counted[] = [];
  const asked = { needle: "river", start: 0, known: new Map(), signal: stop.signal };
  await countAll(paper, asked, (now) => {
    told.push(now);
    stop.abort();
  });
  expect(told).toEqual([{ counts: new Map([[0, 1]]), unread: 0, isDone: false }]);
});

test("nothing found is said of the pages that were read", () => {
  const nothing = { counts: new Map(), needle: "river", total: 0, number: 0 };
  expect(saidOf({ ...nothing, unread: 0, isDone: true })).toBe("Nothing found");
  expect(saidOf({ ...nothing, unread: 1, isDone: true })).toBe(
    "Nothing found. 1 page could not be read.",
  );
  expect(saidOf({ ...nothing, unread: 0, isDone: false })).toBe("Searching");
  expect(saidOf({ ...nothing, needle: "", unread: 0, isDone: true })).toBe("");
});
