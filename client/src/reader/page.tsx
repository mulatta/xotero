import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  type Book,
  type Drawing,
  type Link,
  NoAnswer,
  PATIENCE,
  type Shape,
  type Turn,
  type Why,
  type Words,
} from "../host/book.ts";
import { Button } from "../ui/button.tsx";
import { boundsOnScreen, type Matrix, matrixOf, sizeOf } from "./layout.ts";
import { texts } from "./texts.ts";

const PIXELS = 16_777_216;
const REST = 120;

type Part = Drawing["part"];

const isGone = (failure: unknown) => failure instanceof NoAnswer && failure.why === "closed";

function useDrawing(
  book: Book,
  page: number,
  { turn, wide, high, part }: Drawing,
  { rank, patience, isWanted }: { rank: number; patience: number; isWanted: boolean },
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState<{ readonly turn: Turn; readonly part: Part } | null>(null);
  const [failure, setFailure] = useState<Why | null>(null);
  const isFirst = useRef(true);
  const [x, y, w, h] = part;
  useEffect(() => {
    if (!isWanted) {
      return;
    }
    const stop = new AbortController();
    const draw = async () => {
      const part = [x, y, w, h] as const;
      const drawing = { turn, wide, high, part };
      try {
        const picture = await book.ask(
          "draw",
          { page, drawing },
          { rank, patience, signal: stop.signal },
        );
        const context = canvas.current?.getContext("bitmaprenderer");
        if (canvas.current === null || !context) {
          picture.close();
          return;
        }
        canvas.current.width = picture.width;
        canvas.current.height = picture.height;
        context.transferFromImageBitmap(picture);
        isFirst.current = false;
        setFailure(null);
        setShown({ turn, part });
      } catch (reason) {
        if (!(reason instanceof NoAnswer)) {
          console.error(reason);
        }
        if (!isGone(reason) && !stop.signal.aborted) {
          setFailure(reason instanceof NoAnswer ? reason.why : "broken");
        }
      }
    };
    const timer = setTimeout(draw, isFirst.current ? 0 : REST);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [book, page, turn, wide, high, x, y, w, h, rank, patience, isWanted]);
  return { canvas, shown, failure };
}

function Detail({ book, page, drawing }: { book: Book; page: number; drawing: Drawing }) {
  const { canvas, shown } = useDrawing(book, page, drawing, {
    rank: 1,
    patience: PATIENCE,
    isWanted: true,
  });
  const [x, y, w, h] = shown?.part ?? drawing.part;
  const share = (n: number, of: number) => `${(100 * n) / of}%`;
  return (
    <canvas
      ref={canvas}
      className="page-picture"
      hidden={shown === null || shown.turn !== drawing.turn}
      style={{
        left: share(x, drawing.wide),
        top: share(y, drawing.high),
        width: share(w, drawing.wide),
        height: share(h, drawing.high),
      }}
    />
  );
}

interface PageProps {
  readonly book: Book;
  readonly page: number;
  readonly label: string;
  readonly shape: Shape;
  readonly turn: Turn;
  readonly scale: number;
  readonly left: number;
  readonly top: number;
  readonly isNear: boolean;
  readonly isKnown: boolean;
  readonly seen: readonly [x: number, y: number, X: number, Y: number];
  readonly words: Words | null;
  readonly wantWords: (page: number) => void;
  readonly onLink: (link: Link) => void;
  readonly children: (matrix: Matrix) => ReactNode;
}

export const Page = memo(function Page({
  book,
  page,
  label,
  shape,
  turn,
  scale,
  left,
  top,
  isNear,
  isKnown,
  seen,
  words,
  wantWords,
  onLink,
  children,
}: PageProps) {
  const [wide, high] = sizeOf(shape, turn);
  const [w, h] = [wide * scale, high * scale];
  const dense = devicePixelRatio || 1;
  const full = [Math.max(1, Math.round(w * dense)), Math.max(1, Math.round(h * dense))] as const;
  const share = Math.min(1, Math.sqrt(PIXELS / (full[0] * full[1])));
  const base = [
    Math.max(1, Math.floor(full[0] * share)),
    Math.max(1, Math.floor(full[1] * share)),
  ] as const;
  const [patience, setPatience] = useState(PATIENCE);
  const { canvas, shown, failure } = useDrawing(
    book,
    page,
    { turn, wide: base[0], high: base[1], part: [0, 0, ...base] },
    { rank: isNear ? 1 : 0, patience, isWanted: isKnown },
  );
  const isDrawn = shown !== null;
  useEffect(() => {
    if (isDrawn) {
      wantWords(page);
    }
  }, [isDrawn, page, wantWords]);

  const [links, setLinks] = useState<readonly Link[]>([]);
  useEffect(() => {
    if (!isDrawn) {
      return;
    }
    const stop = new AbortController();
    book.ask("links", { page }, { rank: 3, signal: stop.signal }).then(setLinks, () => {});
    return () => stop.abort();
  }, [book, page, isDrawn]);

  const matrix = matrixOf(shape, turn);
  const [x, y, X, Y] = seen.map((n) => Math.round(n * dense)) as unknown as Part;
  const isSeen = X > x && Y > y;
  const text = useMemo(() => (words === null ? null : linesOf(words)), [words]);
  return (
    <section
      className="page"
      data-page={page}
      data-drawn={shown === null ? undefined : `${scale.toFixed(4)}/${shown.turn}`}
      aria-label={texts.page(label)}
      style={{ left, top, width: w, height: h }}
    >
      <canvas
        ref={canvas}
        className="page-picture page-whole"
        hidden={shown === null || shown.turn !== turn}
      />
      {share < 1 && isSeen && isDrawn && (
        <Detail
          book={book}
          page={page}
          drawing={{ turn, wide: full[0], high: full[1], part: [x, y, X - x, Y - y] }}
        />
      )}
      {text !== null && <p className="only-read">{text}</p>}
      <svg className="page-marks" viewBox={`0 0 ${wide} ${high}`} aria-hidden="true">
        {children(matrix)}
      </svg>
      {links.map((link, at) => {
        const [a, b, A, B] = boundsOnScreen(matrix, link.box);
        const style = {
          left: a * scale,
          top: b * scale,
          width: (A - a) * scale,
          height: (B - b) * scale,
        };
        return "url" in link.goal ? (
          <a
            key={at}
            className="page-link"
            style={style}
            href={link.goal.url}
            target="_blank"
            rel="noopener noreferrer"
            title={link.goal.url}
          >
            <span className="only-read">{link.goal.url}</span>
          </a>
        ) : (
          <button
            key={at}
            type="button"
            className="page-link"
            style={style}
            onClick={() => onLink(link)}
          >
            <span className="only-read">{texts.page(String(link.goal.page + 1))}</span>
          </button>
        );
      })}
      {failure !== null && !isDrawn && (
        <div className="page-failure" role="status">
          <p>{texts.notDrawn[failure === "slow" || failure === "heavy" ? failure : "broken"]}</p>
          {failure === "slow" && (
            <Button variant="outline" onClick={() => setPatience(patience * 3)}>
              {texts.notDrawn.again}
            </Button>
          )}
        </div>
      )}
    </section>
  );
});

const linesOf = ({ text, lines }: Words) =>
  Array.from(lines, (from, at) => text.slice(from, lines[at + 1]).join("")).join("\n");
