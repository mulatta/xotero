import { type RefObject, useEffect, useRef, useState } from "react";
import type { Book, Goal, Heading, Shape, Turn } from "../host/book.ts";
import { sizeOf } from "./layout.ts";
import { texts } from "./texts.ts";

const WIDE = 116;
const ROW = 184;
const REST = 120;

interface SideProps {
  readonly book: Book;
  readonly turn: Turn;
  readonly current: number;
  readonly onGoal: (goal: Goal) => void;
}

export function Side({ book, turn, current, onGoal }: SideProps) {
  const [tab, setTab] = useState<"outline" | "pages">("outline");
  const [outline, setOutline] = useState<readonly Heading[] | "unread" | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    book.ask("outline", {}, { rank: 3, signal: stop.signal }).then(
      (headings) => {
        setOutline(headings);
        setTab(headings.length === 0 ? "pages" : "outline");
      },
      () => !stop.signal.aborted && setOutline("unread"),
    );
    return () => stop.abort();
  }, [book]);
  const { panel } = texts;
  return (
    <aside className="reader-side" aria-label={texts.bar.contents}>
      <div className="reader-tabs">
        {(["outline", "pages"] as const).map((name) => (
          <button
            key={name}
            type="button"
            className="tab"
            aria-pressed={tab === name}
            onClick={() => setTab(name)}
          >
            {panel[name]}
          </button>
        ))}
      </div>
      {tab === "pages" ? (
        <Thumbs book={book} turn={turn} current={current} onGoal={onGoal} />
      ) : (
        <Outline headings={outline} onGoal={onGoal} />
      )}
    </aside>
  );
}

function Outline({
  headings,
  onGoal,
}: {
  headings: readonly Heading[] | "unread" | null;
  onGoal: (goal: Goal) => void;
}) {
  if (headings === null) {
    return null;
  }
  if (headings === "unread" || headings.length === 0) {
    const { unread, noOutline } = texts.panel;
    return <p className="quiet">{headings === "unread" ? unread : noOutline}</p>;
  }
  return (
    <ul className="outline">
      {headings.map(({ title, depth, goal }, at) => {
        const style = { paddingLeft: `${0.625 + Math.min(depth, 8) * 0.875}rem` };
        return (
          <li key={at}>
            {goal !== null && "url" in goal ? (
              <a href={goal.url} target="_blank" rel="noopener noreferrer" style={style}>
                {title}
              </a>
            ) : (
              <button
                type="button"
                style={style}
                disabled={goal === null}
                onClick={() => goal !== null && onGoal(goal)}
              >
                {title}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function useRows(box: RefObject<HTMLDivElement | null>, count: number) {
  const [rows, setRows] = useState<readonly [number, number]>([0, 0]);
  useEffect(() => {
    const element = box.current;
    if (element === null) {
      return;
    }
    const look = () => {
      const { scrollTop, clientHeight } = element;
      const first = Math.max(0, Math.floor(scrollTop / ROW));
      setRows([first, Math.min(count, Math.ceil((scrollTop + clientHeight) / ROW))]);
    };
    look();
    element.addEventListener("scroll", look, { passive: true });
    const sized = new ResizeObserver(look);
    sized.observe(element);
    return () => {
      element.removeEventListener("scroll", look);
      sized.disconnect();
    };
  }, [box, count]);
  return rows;
}

function Thumbs({ book, turn, current, onGoal }: SideProps) {
  const box = useRef<HTMLDivElement>(null);
  const { pages, labels } = book.contents;
  const [first, end] = useRows(box, pages);
  useEffect(() => {
    const element = box.current;
    if (element !== null) {
      const top = current * ROW;
      if (top < element.scrollTop || top + ROW > element.scrollTop + element.clientHeight) {
        element.scrollTop = top - element.clientHeight / 2 + ROW / 2;
      }
    }
  }, [current]);
  return (
    <div ref={box} className="thumbs">
      <ul style={{ height: pages * ROW }}>
        {Array.from({ length: Math.max(0, end - first) }, (_, at) => first + at).map((page) => (
          <li key={page} style={{ top: page * ROW, height: ROW }}>
            <button
              type="button"
              aria-current={page === current ? "page" : undefined}
              onClick={() => onGoal({ page, y: null })}
            >
              <Thumb book={book} page={page} turn={turn} />
              <span>{labels?.[page] ?? page + 1}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Thumb({ book, page, turn }: { book: Book; page: number; turn: Turn }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<readonly [number, number]>([WIDE, WIDE * 1.3]);
  useEffect(() => {
    const stop = new AbortController();
    const order = { rank: 4, signal: stop.signal };
    const draw = async () => {
      const shape: Shape = await book.ask("shape", { page }, order);
      const [wide, high] = sizeOf(shape, turn);
      const share = Math.min(WIDE / wide, (ROW - 34) / high);
      setSize([wide * share, high * share]);
      const dense = devicePixelRatio || 1;
      const [w, h] = [wide, high].map((n) => Math.max(1, Math.round(n * share * dense))) as [
        number,
        number,
      ];
      const drawing = { turn, wide: w, high: h, part: [0, 0, w, h] as const };
      const picture = await book.ask("draw", { page, drawing }, order);
      const context = canvas.current?.getContext("bitmaprenderer");
      if (canvas.current && context) {
        [canvas.current.width, canvas.current.height] = [w, h];
        context.transferFromImageBitmap(picture);
      } else {
        picture.close();
      }
    };
    const timer = setTimeout(() => void draw().catch(() => {}), REST);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [book, page, turn]);
  return <canvas ref={canvas} style={{ width: size[0], height: size[1] }} />;
}
