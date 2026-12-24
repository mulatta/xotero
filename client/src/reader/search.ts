import { useCallback, useEffect, useRef, useState } from "react";
import type { Book } from "../host/book.ts";
import { countIn, needleOf } from "./words.ts";

export interface Hit {
  readonly page: number;
  readonly at: number;
}

export interface Search {
  readonly needle: string;
  readonly total: number;
  readonly isDone: boolean;
  readonly hit: Hit | null;
  readonly number: number;
  ask(words: string): void;
  step(way: 1 | -1): void;
}

const TELL = 150;

export function useSearch(book: Book, current: number): Search {
  const { pages } = book.contents;
  const [needle, setNeedle] = useState("");
  const [counts, setCounts] = useState<ReadonlyMap<number, number>>(new Map());
  const [isDone, setIsDone] = useState(true);
  const [hit, setHit] = useState<Hit | null>(null);
  const known = useRef(new Map<number, string>());
  const start = useRef(current);

  useEffect(() => {
    setCounts(new Map());
    setHit(null);
    setIsDone(needle === "");
    if (needle === "") {
      return;
    }
    const stop = new AbortController();
    const search = async () => {
      const found = new Map<number, number>();
      let told = performance.now();
      let isFirst = true;
      for (let n = 0; n < pages; n += 1) {
        const page = (start.current + n) % pages;
        const text =
          known.current.get(page) ??
          (await book.ask("text", { page }, { rank: 5, signal: stop.signal }).catch(() => null));
        if (stop.signal.aborted) {
          return;
        }
        if (text !== null) {
          known.current.set(page, text);
        }
        const count = countIn(text ?? "", needle);
        if (count > 0) {
          found.set(page, count);
          if (isFirst) {
            isFirst = false;
            setHit({ page, at: 0 });
          }
        }
        if (performance.now() - told > TELL) {
          told = performance.now();
          setCounts(new Map(found));
          await new Promise((resolve) => setTimeout(resolve));
        }
      }
      setCounts(found);
      setIsDone(true);
    };
    search().catch(console.error);
    return () => stop.abort();
  }, [book, needle, pages]);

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
      setHit({ page: hit.page, at: next });
      return;
    }
    const place = (order.indexOf(hit.page) + way + order.length) % order.length;
    const page = order[place] ?? hit.page;
    setHit({ page, at: way === 1 ? 0 : (counts.get(page) ?? 1) - 1 });
  };
  return { needle, total, isDone, hit, number, ask, step };
}
