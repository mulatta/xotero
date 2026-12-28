import { useCallback, useRef, useState } from "react";
import type { Book, Words } from "../host/book.ts";
import type { PagePoint } from "./view.ts";
import { inOrder, nearest, partOn, type Span, type Spot, textOf } from "./words.ts";

const HELD = 40;

export interface Letters {
  readonly known: ReadonlyMap<number, Words>;
  want(page: number): void;
  of(page: number): Promise<Words>;
  spotAt(point: PagePoint): Promise<Spot>;
  textOf(span: Span): Promise<string>;
  quoteOf(span: Span): Promise<Quoted | null>;
}

export interface Quoted {
  readonly text: string;
  readonly page: number;
}

export function useLetters(book: Book): Letters {
  const [known, setKnown] = useState<ReadonlyMap<number, Words>>(new Map());
  const asked = useRef(new Map<number, Promise<Words>>());

  const ask = useCallback(
    (page: number, rank: number): Promise<Words> => {
      const before = asked.current.get(page);
      asked.current.delete(page);
      const asking = before ?? book.ask("words", { page }, { rank });
      asked.current.set(page, asking);
      const [oldest] = asked.current.keys();
      if (asked.current.size > HELD && oldest !== undefined) {
        asked.current.delete(oldest);
      }
      if (before === undefined) {
        asking.then(
          (words) =>
            setKnown((known) => {
              const next = new Map([...known].filter(([other]) => asked.current.has(other)));
              return next.set(page, words);
            }),
          () => asked.current.delete(page),
        );
      }
      return asking;
    },
    [book],
  );

  const of = useCallback((page: number) => ask(page, 0), [ask]);
  const want = useCallback(
    (page: number) => {
      ask(page, 2).catch(() => {});
    },
    [ask],
  );
  const spotAt = useCallback(
    async ({ page, point }: PagePoint): Promise<Spot> => ({
      page,
      at: nearest(await of(page), point) ?? 0,
    }),
    [of],
  );
  const quoteOf = useCallback(
    async (span: Span): Promise<Quoted | null> => {
      const { from, to } = inOrder(span);
      const rows: Quoted[] = [];
      for (let page = from.page; page <= to.page; page += 1) {
        const words = await of(page);
        const text = textOf(words, ...partOn(span, page, words.text.length));
        if (text !== "") {
          rows.push({ text, page });
        }
      }
      const [first] = rows;
      return first === undefined
        ? null
        : { text: rows.map(({ text }) => text).join(" "), page: first.page };
    },
    [of],
  );
  const read = useCallback(async (span: Span) => (await quoteOf(span))?.text ?? "", [quoteOf]);
  return { known, want, of, spotAt, textOf: read, quoteOf };
}
