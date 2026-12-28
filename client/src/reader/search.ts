import { useCallback, useEffect, useRef, useState } from "react";
import type { Book } from "../host/book.ts";
import { texts } from "./texts.ts";
import { countIn, needleOf } from "./words.ts";

export interface Hit {
  readonly page: number;
  readonly at: number;
}

export interface Counted {
  readonly counts: ReadonlyMap<number, number>;
  readonly unread: number;
  readonly isDone: boolean;
}

export interface Search extends Omit<Counted, "counts"> {
  readonly needle: string;
  readonly total: number;
  readonly hit: Hit | null;
  readonly number: number;
  ask(words: string): void;
  step(way: 1 | -1): void;
}

const TELL = 150;

type Said = Pick<Search, "needle" | "total" | "number" | "unread" | "isDone">;

export function saidOf({ needle, total, number, unread, isDone }: Said): string {
  const { search } = texts;
  if (needle === "") {
    return "";
  }
  const nothing = isDone ? search.none : search.asking;
  const found = total === 0 ? nothing : search.at(number, total, isDone);
  return isDone && unread > 0 ? `${found}. ${search.unread(unread)}` : found;
}

interface Asked {
  readonly needle: string;
  readonly start: number;
  readonly known: Map<number, string>;
  readonly signal: AbortSignal;
}

export async function countAll(
  book: Book,
  { needle, start, known, signal }: Asked,
  tell: (counted: Counted) => void,
): Promise<void> {
  const { pages } = book.contents;
  const counts = new Map<number, number>();
  let unread = 0;
  let told = performance.now();
  for (let n = 0; n < pages; n += 1) {
    const page = (start + n) % pages;
    let text = known.get(page);
    if (text === undefined) {
      try {
        text = await book.ask("text", { page }, { rank: 5, signal });
        known.set(page, text);
      } catch {
        unread += 1;
      }
    }
    if (signal.aborted) {
      return;
    }
    const count = countIn(text ?? "", needle);
    if (count > 0) {
      counts.set(page, count);
    }
    if ((count > 0 && counts.size === 1) || performance.now() - told > TELL) {
      told = performance.now();
      tell({ counts: new Map(counts), unread, isDone: false });
      await new Promise((resolve) => setTimeout(resolve));
    }
  }
  if (!signal.aborted) {
    tell({ counts, unread, isDone: true });
  }
}

const nothing: Counted = { counts: new Map(), unread: 0, isDone: true };

export function useSearch(book: Book, current: number): Search {
  const [needle, setNeedle] = useState("");
  const [{ counts, unread, isDone }, setCounted] = useState(nothing);
  const [found, setFound] = useState<{ readonly needle: string; readonly hit: Hit } | null>(null);
  const hit = found?.needle === needle ? found.hit : null;
  const known = useRef(new Map<number, string>());
  const start = useRef(current);

  useEffect(() => {
    setCounted({ ...nothing, isDone: needle === "" });
    setFound(null);
    if (needle === "") {
      return;
    }
    const stop = new AbortController();
    const asked = { needle, start: start.current, known: known.current, signal: stop.signal };
    countAll(book, asked, (counted) => {
      const [first] = counted.counts.keys();
      setCounted(counted);
      if (first !== undefined) {
        setFound((now) => now ?? { needle, hit: { page: first, at: 0 } });
      }
    }).catch(console.error);
    return () => stop.abort();
  }, [book, needle]);

  const order = [...counts.keys()].toSorted((one, other) => one - other);
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const number =
    hit === null
      ? 0
      : order
          .filter((page) => page < hit.page)
          .reduce((sum, page) => sum + (counts.get(page) ?? 0), 0) +
        hit.at +
        1;

  const ask = useCallback(
    (words: string) => {
      start.current = current;
      setNeedle(needleOf(words));
    },
    [current],
  );
  const step = (way: 1 | -1) => {
    if (hit === null || order.length === 0) {
      return;
    }
    const next = hit.at + way;
    if (next >= 0 && next < (counts.get(hit.page) ?? 0)) {
      setFound({ needle, hit: { page: hit.page, at: next } });
      return;
    }
    const place = (order.indexOf(hit.page) + way + order.length) % order.length;
    const page = order[place] ?? hit.page;
    setFound({ needle, hit: { page, at: way === 1 ? 0 : (counts.get(page) ?? 1) - 1 } });
  };
  return { needle, total, unread, isDone, hit, number, ask, step };
}
