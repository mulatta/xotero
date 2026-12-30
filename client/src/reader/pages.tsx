import {
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type SetStateAction,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RecordId } from "../api/generated.ts";
import { type Book, type Link, NoAnswer, type Turn, type Words } from "../host/book.ts";
import { Button } from "../ui/button.tsx";
import { type Met, metOn, spanOf } from "./ends.ts";
import {
  type Anchor,
  boundsOnScreen,
  type Matrix,
  matrixOf,
  sizeOf,
  toPage,
  toScreen,
  type Zoom,
} from "./layout.ts";
import type { Letters } from "./letters.ts";
import type { Mark } from "./marks.ts";
import { Page } from "./page.tsx";
import {
  type Bounds,
  boundsOf,
  boundsOn,
  boxOf,
  cornersOf,
  type MarkType,
  movedBy,
  orderOf,
  type Part,
  type Place,
  type Point,
  pagesOf,
} from "./position.ts";
import type { Hit } from "./search.ts";
import { boxOnScreen, MarkShape, PlaceShape, pointsOf } from "./shapes.tsx";
import { texts } from "./texts.ts";
import { type Noting, ToNote } from "./to-note.tsx";
import { type PagePoint, useView, type Where } from "./view.ts";
import {
  boxesOf,
  cursorAt,
  find,
  firstOf,
  inOrder,
  isEmpty,
  lineAround,
  nearest,
  partOn,
  picked,
  selectedOn,
  type Span,
  type Spot,
  type Step,
  stepFrom,
  wordAround,
} from "./words.ts";

export interface Made {
  readonly place: Place;
  readonly text: string | null;
  readonly order: string;
}

export interface PagesHandle {
  show(page: number, bounds?: Bounds | null): void;
  jump(page: number, bounds?: Bounds | null): void;
  go(where: Where): void;
  focus(): void;
  take(hit: Hit): void;
  scale(): number;
}

interface PagesProps {
  readonly ref: Ref<PagesHandle>;
  readonly book: Book;
  readonly letters: Letters;
  readonly zoom: Zoom;
  readonly turn: Turn;
  readonly tool: MarkType | null;
  readonly colour: string;
  readonly isCursor: boolean;
  readonly canMark: boolean;
  readonly marks: readonly Mark[];
  readonly chosen: RecordId | null;
  readonly selected: ReadonlySet<RecordId>;
  readonly search: { readonly needle: string; readonly hit: Hit | null };
  readonly isOther: (mark: Mark) => boolean;
  readonly canChange: (mark: Mark) => boolean;
  readonly onView: (view: { readonly current: number; readonly scale: number }) => void;
  readonly start: Anchor;
  readonly onPlace: (place: Anchor) => void;
  readonly onJump: (from: Where) => void;
  readonly toNote: Noting | null;
  readonly isBehind: (mark: Mark) => boolean;
  readonly onMake: (made: Made) => Promise<RecordId | null>;
  readonly onMove: (mark: Mark, made: Made) => Promise<boolean>;
  readonly onChoose: (record: RecordId | null) => void;
  readonly onKey: (key: string) => boolean;
  readonly drawInk: (strokes: readonly (readonly Point[])[], page: number, width: number) => Place;
  readonly onTrouble: Dispatch<SetStateAction<string | null>>;
}

type Drag =
  | {
      readonly is: "text";
      readonly from: PagePoint;
      readonly at: PagePoint;
      readonly met: Met;
      readonly isTool: boolean;
    }
  | {
      readonly is: "box";
      readonly from: PagePoint;
      readonly to: PagePoint;
      readonly type: "text" | "image";
    }
  | { readonly is: "ink"; readonly page: number; readonly points: readonly Point[] }
  | { readonly is: "note"; readonly from: PagePoint }
  | {
      readonly is: "move" | "size";
      readonly mark: Mark;
      readonly from: PagePoint;
      readonly to: PagePoint;
    };

type TextDrag = Extract<Drag, { is: "text" }>;

interface Kept {
  readonly span: Span | null;
  readonly hit: Hit | null;
}

const NEAR = 4;
const HOLD = 500;
const EDGE = 28;
const SMALLEST = 6;
const LETTER = 12;
const INK = 2;

const isApart = (one: PagePoint, other: PagePoint, least: number) =>
  one.page !== other.page ||
  Math.hypot(one.point[0] - other.point[0], one.point[1] - other.point[1]) > least;

const stepOfKey = ({ key, ctrlKey, metaKey }: KeyboardEvent): readonly [Step, 1 | -1] | null => {
  const isWord = ctrlKey || metaKey;
  const steps: Readonly<Record<string, readonly [Step, 1 | -1]>> = {
    ArrowRight: [isWord ? "word" : "letter", 1],
    ArrowLeft: [isWord ? "word" : "letter", -1],
    ArrowDown: ["row", 1],
    ArrowUp: ["row", -1],
    End: ["line", 1],
    Home: ["line", -1],
  };
  return steps[key] ?? null;
};

export function Pages(props: PagesProps) {
  const { book, letters, zoom, turn, tool, colour, isCursor, canMark, marks, chosen, search } =
    props;
  const { onMake, onMove, onChoose, onView, onTrouble } = props;
  const { unread } = texts.selection;
  const heardOf = (reading: Promise<unknown>) =>
    reading.then(
      () => onTrouble((now) => (now === unread ? null : now)),
      (failure) => {
        if (!(failure instanceof NoAnswer)) {
          console.error(failure);
        }
        onTrouble(unread);
      },
    );
  const orSay = (reading: Promise<unknown>) => void heardOf(reading);
  const box = useRef<HTMLDivElement>(null);
  const view = useView(box, book, { zoom, turn }, props.start, props.onPlace);
  const { onJump, toNote } = props;
  const [span, setSpan] = useState<Span | null>(null);
  const seen = useRef<Kept>({ span: null, hit: null });
  useEffect(() => {
    seen.current = { span, hit: search.hit };
  }, [span, search.hit]);
  const kept = useRef(new WeakMap<Where, Kept>());
  const leave = useCallback(
    (from: Where, hit: Hit | null) => {
      kept.current.set(from, { span: seen.current.span, hit });
      onJump(from);
    },
    [onJump],
  );
  const jump = useCallback(
    (page: number, bounds: Bounds | null = null) => {
      leave(view.place(), seen.current.hit);
      view.show(page, bounds);
    },
    [leave, view.place, view.show],
  );
  const { layout, current } = view;
  const [isPicked, setIsPicked] = useState(false);
  const [notice, setNotice] = useState<{ readonly of: Span; readonly text: string } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragging = useRef<Drag | null>(null);
  const [moved, setMoved] = useState<ReadonlyMap<RecordId, Place>>(new Map());
  const [made, setMade] = useState<readonly { record: RecordId; place: Place }[]>([]);
  const start = useRef<{
    readonly x: number;
    readonly y: number;
    readonly mark: RecordId | null;
  } | null>(null);
  const holding = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const token = useRef(0);
  const { pages, labels } = book.contents;
  const label = (page: number) => labels?.[page] ?? String(page + 1);

  useEffect(() => onView({ current, scale: layout.scale }), [current, layout.scale, onView]);

  const hold = (next: Drag | null) => {
    dragging.current = next;
    setDrag(next);
  };
  const select = useCallback((next: Span | null, picked = false) => {
    setSpan(next);
    setIsPicked(picked && next !== null && !isEmpty(next));
  }, []);

  const left = useRef<Hit | null>(null);
  useImperativeHandle(
    props.ref,
    () => ({
      show: view.show,
      jump,
      go: (where) => {
        const before = kept.current.get(where);
        token.current += 1;
        clearTimeout(holding.current);
        start.current = null;
        hold(null);
        if (before?.hit !== search.hit) {
          left.current = search.hit;
        }
        if (span !== null && span !== before?.span) {
          select(null);
        }
        view.go(where);
      },
      focus: () => box.current?.focus({ preventScroll: true }),
      take: (hit) => {
        const { page, at } = hit;
        const words = hit === left.current ? undefined : letters.known.get(page);
        const found = words === undefined ? [] : find(words, search.needle);
        const part = found[Math.min(at, found.length - 1)];
        if (part !== undefined) {
          select({ from: { page, at: part[0] }, to: { page, at: part[1] } }, true);
        }
      },
      scale: () => layout.scale,
    }),
    [
      view.show,
      jump,
      view.go,
      span,
      letters.known,
      search.hit,
      search.needle,
      select,
      layout.scale,
    ],
  );

  const topOf = (page: number, point: Point) =>
    toScreen(matrixOf(layout.shapeOf(page), 0), point)[1];
  const orderAt = async (page: number, point: Point) => {
    const words = await letters.of(page).catch(() => null);
    return orderOf(page, words === null ? 0 : (nearest(words, point) ?? 0), topOf(page, point));
  };

  const partsOf = async (chosen: Span): Promise<Part[]> => {
    const { from, to } = inOrder(chosen);
    const parts: Part[] = [];
    for (let page = from.page; page <= to.page; page += 1) {
      const words = await letters.of(page);
      const boxes = selectedOn(words, chosen, page);
      if (boxes.length > 0) {
        parts.push({ page, boxes });
      }
    }
    return parts;
  };
  const create = async (made: Made): Promise<boolean> => {
    const record = await onMake(made);
    if (record !== null) {
      setMade((now) => [...now, { record, place: made.place }]);
    }
    return record !== null;
  };
  useEffect(() => {
    const known = new Set(marks.map(({ record }) => record));
    setMade((now) =>
      now.some(({ record }) => known.has(record))
        ? now.filter(({ record }) => !known.has(record))
        : now,
    );
  }, [marks, made]);
  const markText = async (type: "highlight" | "underline", chosen: Span) => {
    const [first, ...more] = await partsOf(chosen);
    if (first === undefined) {
      select(null);
      return;
    }
    const [box] = first.boxes;
    const top = box === undefined ? 0 : topOf(first.page, cornersOf(box)[3]);
    const words = await letters.of(first.page);
    const at = firstOf(words, ...partOn(chosen, first.page, words.text.length));
    const isMade = await create({
      place: { type, parts: [first, ...more] },
      text: await letters.textOf(chosen),
      order: orderOf(first.page, at, top),
    });
    if (isMade) {
      select(null);
    }
  };
  const quote = async (chosen: Span, note: RecordId | null, title: string, to: Noting) => {
    const quotation = async () => {
      const quoted = await letters.quoteOf(chosen);
      return (
        quoted && { ...quoted, comment: "", page: label(quoted.page) || String(quoted.page + 1) }
      );
    };
    const said = await to.put({ of: JSON.stringify(inOrder(chosen)), quotation }, note, title);
    setNotice(said === null ? null : { of: chosen, text: said });
  };
  const copy = async (chosen: Span) => {
    const text = await letters.textOf(chosen);
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ of: chosen, text: texts.selection.copied });
    } catch {
      setNotice({ of: chosen, text: texts.selection.notCopied });
    }
  };

  const begun = (from: PagePoint, isTool: boolean): TextDrag => ({
    is: "text",
    from,
    at: from,
    met: metOn(letters.of, [from]),
    isTool,
  });
  const wentTo = (drag: TextDrag, to: PagePoint): TextDrag => ({
    ...drag,
    at: to,
    met: metOn(letters.of, [drag.at, ...view.across(drag.at, to)], drag.met),
  });
  const extend = async ({ at, met }: TextDrag, picked: boolean, type: MarkType | null) => {
    token.current += 1;
    const own = token.current;
    const [next] = await Promise.all([spanOf(met), letters.of(at.page)]);
    if (own !== token.current) {
      return;
    }
    if (next !== null && picked && (type === "highlight" || type === "underline")) {
      setSpan(next);
      await markText(type, next);
    } else {
      select(next !== null && isEmpty(next) && picked ? null : next, picked);
    }
  };

  const make = async (place: Place, page: number, point: Point) => {
    await create({ place, text: null, order: await orderAt(page, point) });
  };
  const finishBox = (type: "text" | "image", { page, point }: PagePoint, to: Point) => {
    const matrix = matrixOf(layout.shapeOf(page), turn);
    const [a, b] = [toScreen(matrix, point), toScreen(matrix, to)];
    const isSmall = Math.abs(a[0] - b[0]) < SMALLEST || Math.abs(a[1] - b[1]) < SMALLEST;
    if (isSmall && type === "image") {
      return;
    }
    const far: Point = isSmall ? [a[0] + 200, a[1] + 40] : b;
    const area = type === "image" ? boxOf(point, to) : boxOnScreen(matrix, a, far);
    const place: Place =
      type === "image"
        ? { type, page, box: area }
        : { type, page, box: area, size: LETTER / layout.shapeOf(page).unit };
    void make(place, page, cornersOf(area)[3]);
  };

  const finish = (drag: Drag, to: PagePoint, isClick: boolean) => {
    if (drag.is === "text") {
      if (!isClick) {
        orSay(extend(wentTo(drag, to), true, drag.isTool ? tool : null));
      }
      return;
    }
    if (drag.is === "note") {
      const { page, point } = drag.from;
      void make({ type: "note", page, point }, page, point);
    } else if (drag.is === "box") {
      finishBox(drag.type, drag.from, to.page === drag.from.page ? to.point : drag.to.point);
    } else if (drag.is === "ink") {
      const [first] = drag.points;
      if (first !== undefined) {
        const width = INK / layout.shapeOf(drag.page).unit;
        void make(props.drawInk([drag.points], drag.page, width), drag.page, first);
      }
    } else if (!isClick) {
      const place = changed(drag);
      const page = place === null ? undefined : pagesOf(place)[0];
      const bounds = place === null || page === undefined ? null : boundsOn(place, page);
      if (place !== null && page !== undefined && bounds !== null) {
        void settle(drag.mark, place, page, [bounds[0], bounds[3]]);
      }
    }
  };
  const settle = async (mark: Mark, place: Place, page: number, corner: Point) => {
    const { record } = mark;
    const saving = onMove(mark, { place, text: null, order: await orderAt(page, corner) });
    setMoved((now) => new Map(now).set(record, place));
    if (!(await saving)) {
      setMoved((now) => new Map([...now].filter(([other]) => other !== record)));
    }
  };
  const placeNow = (mark: Mark) =>
    (props.isBehind(mark) ? moved.get(mark.record) : undefined) ?? mark.place;

  const changed = (drag: Extract<Drag, { is: "move" | "size" }>): Place | null => {
    const place = placeNow(drag.mark);
    if (place === null || drag.from.page !== drag.to.page) {
      return place;
    }
    const by: Point = [
      drag.to.point[0] - drag.from.point[0],
      drag.to.point[1] - drag.from.point[1],
    ];
    return drag.is === "move" ? movedBy(place, by) : sized(place, by);
  };
  const sized = (place: Place, [right, up]: Point): Place => {
    if (place.type !== "text" && place.type !== "image") {
      return place;
    }
    const [x, y, ux, uy, vx, vy] = place.box;
    const [wide, high] = [Math.hypot(ux, uy) || 1, Math.hypot(vx, vy) || 1];
    const along = Math.max(SMALLEST, wide + (right * ux + up * uy) / wide) / wide;
    const down = Math.max(SMALLEST, high - (right * vx + up * vy) / high) / high;
    const [top, side] = [x + vx, y + vy];
    return {
      ...place,
      box: [top - vx * down, side - vy * down, ux * along, uy * along, vx * down, vy * down],
    };
  };

  const down = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      target.closest("a, button, [role=toolbar]") !== null
    ) {
      return;
    }
    const from = view.at(event.clientX, event.clientY);
    const mark = target.closest<SVGElement>("[data-mark]")?.dataset["mark"] as RecordId | undefined;
    start.current = { x: event.clientX, y: event.clientY, mark: mark ?? null };
    const isTouch = event.pointerType === "touch";
    const catches = () => {
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      box.current?.focus({ preventScroll: true });
    };
    if (tool !== null && canMark) {
      catches();
      select(null);
      if (tool === "highlight" || tool === "underline") {
        hold(begun(from, true));
      } else if (tool === "note") {
        hold({ is: "note", from });
      } else if (tool === "ink") {
        hold({ is: "ink", page: from.page, points: [from.point] });
      } else {
        hold({ is: "box", from, to: from, type: tool });
      }
      return;
    }
    const held = marks.find(({ record }) => record === chosen);
    const isHandle = target.closest("[data-handle]") !== null;
    if (held !== undefined && props.canChange(held) && (isHandle || mark === chosen)) {
      const canMove = held.type !== "highlight" && held.type !== "underline";
      if (canMove) {
        catches();
        hold({ is: isHandle ? "size" : "move", mark: held, from, to: from });
        return;
      }
    }
    if (isTouch) {
      const { currentTarget, pointerId } = event;
      holding.current = setTimeout(() => {
        currentTarget.setPointerCapture(pointerId);
        hold(begun(from, false));
        orSay(pick(from, wordAround));
      }, HOLD);
      return;
    }
    catches();
    if (!event.shiftKey || span === null) {
      select(null);
    }
    hold(begun(from, false));
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const from = start.current;
    if (from !== null && Math.hypot(event.clientX - from.x, event.clientY - from.y) > NEAR) {
      clearTimeout(holding.current);
    }
    const now = dragging.current;
    if (now === null || !event.isPrimary) {
      return;
    }
    const to = view.at(event.clientX, event.clientY);
    if (now.is === "text") {
      const next = wentTo(now, to);
      dragging.current = next;
      if (from !== null && Math.hypot(event.clientX - from.x, event.clientY - from.y) > NEAR) {
        orSay(extend(next, false, null));
      }
      scrollAtEdge(event.clientY);
    } else if (now.is === "ink") {
      const steps = event.nativeEvent.getCoalescedEvents?.() ?? [];
      const points = (steps.length > 0 ? steps : [event.nativeEvent])
        .map(({ clientX, clientY }) => view.at(clientX, clientY))
        .filter(({ page }) => page === now.page)
        .map(({ point }) => point);
      hold({ ...now, points: [...now.points, ...points] });
    } else if (now.is !== "note" && to.page === now.from.page) {
      hold({ ...now, to });
    }
  };

  const scrollAtEdge = (y: number) => {
    const element = box.current;
    const edge = element?.getBoundingClientRect();
    if (element && edge) {
      const by = y > edge.bottom - EDGE ? 1 : y < edge.top + EDGE ? -1 : 0;
      element.scrollTop += by * EDGE;
    }
  };

  const up = (event: PointerEvent<HTMLDivElement>) => {
    clearTimeout(holding.current);
    const [from, now] = [start.current, dragging.current];
    start.current = null;
    hold(null);
    if (from === null || !event.isPrimary || event.type === "pointercancel") {
      return;
    }
    const isClick = Math.hypot(event.clientX - from.x, event.clientY - from.y) <= NEAR;
    if (isClick && tool === null) {
      if (from.mark !== null) {
        onChoose(from.mark);
        return;
      }
      if (now?.is !== "text" || event.pointerType !== "touch") {
        onChoose(null);
      }
      if (isCursor && now?.is === "text") {
        const own = token.current;
        orSay(
          letters.spotAt(now.from).then((spot) => {
            if (own === token.current) {
              select({ from: spot, to: spot });
            }
          }),
        );
      }
    }
    if (now !== null) {
      finish(now, view.at(event.clientX, event.clientY), isClick);
    }
  };

  const pick = async (
    { page, point }: PagePoint,
    around: (words: Words, at: number) => readonly [number, number],
  ) => {
    const own = token.current;
    const words = await letters.of(page);
    const found = own === token.current ? picked(words, point, around) : null;
    if (found !== null) {
      select({ from: { page, at: found[0] }, to: { page, at: found[1] } }, true);
    }
  };
  const click = (event: MouseEvent) => {
    if (tool === null && event.detail === 2) {
      orSay(pick(view.at(event.clientX, event.clientY), wordAround));
    } else if (tool === null && event.detail === 3) {
      orSay(pick(view.at(event.clientX, event.clientY), lineAround));
    }
  };

  const walk = async (spot: Spot, [step, way]: readonly [Step, 1 | -1]): Promise<Spot> => {
    const words = await letters.of(spot.page);
    const at = stepFrom(words, spot.at, step, way);
    if (at !== null) {
      return { page: spot.page, at };
    }
    for (let page = spot.page + way; page >= 0 && page < pages; page += way) {
      const { text } = await letters.of(page);
      if (text.length > 0) {
        return { page, at: way === 1 ? 0 : text.length };
      }
    }
    return spot;
  };
  const showSpot = async ({ page, at }: Spot) => {
    const line = cursorAt(await letters.of(page), at);
    if (line === null || box.current === null) {
      return;
    }
    const bounds = boundsOnScreen(matrixOf(layout.shapeOf(page), turn), boundsOf(line));
    const top = (layout.tops[page] ?? 0) + bounds[1] * layout.scale;
    const { scrollTop, clientHeight } = box.current;
    if (top < scrollTop || top > scrollTop + clientHeight - 40) {
      view.show(page, boundsOf(line));
    }
  };
  const moveCursor = async (steps: readonly [Step, 1 | -1], keeps: boolean) => {
    token.current += 1;
    const own = token.current;
    const from = span?.from ?? { page: current, at: 0 };
    const to = await walk(span?.to ?? from, steps);
    if (own === token.current) {
      select(keeps ? { from, to } : { from: to, to }, keeps);
      await showSpot(to);
    }
  };

  const placeInMiddle = () => {
    const edge = box.current?.getBoundingClientRect();
    if (edge === undefined) {
      return;
    }
    const from = view.at(edge.left + edge.width / 2, edge.top + edge.height / 2);
    const matrix = matrixOf(layout.shapeOf(from.page), turn);
    const [x, y] = toScreen(matrix, from.point);
    if (tool === "note") {
      finish({ is: "note", from }, from, false);
    } else if (tool === "text" || tool === "image") {
      finishBox(tool, from, toPage(matrix, [x + 200, y + 80]));
    } else if (span !== null && (tool === "highlight" || tool === "underline")) {
      orSay(markText(tool, span));
    }
  };
  const nudge = (event: KeyboardEvent, mark: Mark): boolean => {
    const ways: Readonly<Record<string, Point>> = {
      ArrowRight: [1, 0],
      ArrowLeft: [-1, 0],
      ArrowDown: [0, 1],
      ArrowUp: [0, -1],
    };
    const way = ways[event.key];
    const page = mark.place === null ? undefined : pagesOf(mark.place)[0];
    const isFixed = mark.type === "highlight" || mark.type === "underline";
    if (way === undefined || page === undefined || isFixed || !props.canChange(mark)) {
      return false;
    }
    const matrix = matrixOf(layout.shapeOf(page), turn);
    const zero = toPage(matrix, [0, 0]);
    const far = event.altKey ? 1 : 10;
    const by = toPage(matrix, [way[0] * far, way[1] * far]);
    const is = event.shiftKey ? "size" : "move";
    const now = dragging.current;
    const isSame = now?.is === is && now.mark.record === mark.record;
    const [x, y] = isSame ? now.to.point : zero;
    const from = { page, point: zero };
    hold({ is, mark, from, to: { page, point: [x + by[0] - zero[0], y + by[1] - zero[1]] } });
    return true;
  };
  const endNudge = () => {
    const now = dragging.current;
    if (start.current === null && (now?.is === "move" || now?.is === "size")) {
      hold(null);
      finish(now, now.to, false);
    }
  };

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const isCommand = event.ctrlKey || event.metaKey;
    const steps = stepOfKey(event);
    const held = marks.find(({ record }) => record === chosen);
    const isSelected = span !== null && !isEmpty(span);
    const isBack = event.altKey && !event.shiftKey && event.key === "ArrowLeft";
    if (isCommand && event.key === "c" && isSelected) {
      orSay(copy(span));
    } else if (isBack) {
      props.onKey("Alt+ArrowLeft");
    } else if (steps !== null && (isCursor || (event.shiftKey && isSelected))) {
      orSay(moveCursor(steps, event.shiftKey));
    } else if (held !== undefined && nudge(event, held)) {
      onChoose(held.record);
    } else if (event.key === "Enter" && tool !== null) {
      placeInMiddle();
    } else if (event.key === "Escape" && (span !== null || props.selected.size > 0)) {
      select(null);
      onChoose(null);
    } else if (!isCommand && isSelected && canMark && (event.key === "h" || event.key === "u")) {
      orSay(markText(event.key === "h" ? "highlight" : "underline", span));
    } else if (!props.onKey(isCommand ? `Ctrl+${event.key}` : event.key)) {
      return;
    }
    event.preventDefault();
  };

  useEffect(() => {
    const element = box.current;
    const stop = (event: TouchEvent) => {
      if (dragging.current !== null) {
        event.preventDefault();
      }
    };
    element?.addEventListener("touchmove", stop, { passive: false });
    return () => element?.removeEventListener("touchmove", stop);
  }, []);

  const follow = ({ goal }: Link) => {
    if ("page" in goal) {
      const [x, , X] = layout.shapeOf(goal.page).view;
      jump(goal.page, goal.y === null ? null : [x, goal.y, X, goal.y]);
      box.current?.focus({ preventScroll: true });
    }
  };

  const hit = search.hit;
  const hitWords = hit === null ? undefined : letters.known.get(hit.page);
  const { show, place } = view;
  const needle = search.needle;
  const isSearching = useRef(false);
  const shownHit = useRef<{ readonly hit: Hit; readonly hasWords: boolean } | null>(null);
  useEffect(() => {
    if (hit !== null && !isSearching.current) {
      leave(place(), null);
    }
    isSearching.current = needle !== "" && (hit !== null || isSearching.current);
    if (hit !== null) {
      letters.want(hit.page);
    }
  }, [hit, needle, letters.want, leave, place]);
  useEffect(() => {
    const hasWords = hitWords !== undefined;
    if (
      hit === null ||
      hit === left.current ||
      (shownHit.current?.hit === hit && (shownHit.current.hasWords || !hasWords))
    ) {
      return;
    }
    shownHit.current = { hit, hasWords };
    const found = hitWords === undefined ? undefined : find(hitWords, search.needle);
    const part = found?.[Math.min(hit.at, found.length - 1)];
    const boxes = part === undefined || hitWords === undefined ? [] : boxesOf(hitWords, ...part);
    show(hit.page, boxes.length === 0 ? null : boundsOf(boxes.flatMap(cornersOf)));
  }, [hit, hitWords, search.needle, show]);

  const shown = Array.from(
    { length: Math.min(pages - 1, view.last + 1) - Math.max(0, view.first - 1) + 1 },
    (_, at) => Math.max(0, view.first - 1) + at,
  );
  const byPage = useMemo(() => {
    const found = new Map<number, Mark[]>();
    for (const mark of marks) {
      for (const page of mark.place === null || mark.isDeleted ? [] : pagesOf(mark.place)) {
        found.set(page, [...(found.get(page) ?? []), mark]);
      }
    }
    return found;
  }, [marks]);
  const shownAt = (mark: Mark) =>
    (drag?.is === "move" || drag?.is === "size") && drag.mark.record === mark.record
      ? changed(drag)
      : placeNow(mark);
  const [scrolledX, scrolledY] = view.corner;
  const end = span === null ? null : inOrder(span).to;

  return (
    <div
      ref={box}
      className={`pages${tool === null ? "" : " pages-tool"}${tool === "highlight" || tool === "underline" || tool === null ? " pages-text" : ""}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a browser scrolls with the keys only what has the focus.
      tabIndex={0}
      data-turn={turn}
      role="document"
      aria-label={texts.panel.pages}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onClick={click}
      onKeyDown={key}
      onKeyUp={endNudge}
      onBlur={endNudge}
      onContextMenu={(event) => {
        if (holding.current !== undefined && dragging.current !== null) {
          event.preventDefault();
        }
      }}
    >
      <div className="pages-inside" style={{ width: layout.wide, height: layout.high }}>
        {shown.map((page) => {
          const shape = layout.shapeOf(page);
          const [left, top] = [view.leftOf(page), layout.tops[page] ?? 0];
          const [wide, high] = sizeOf(shape, turn).map((n) => n * layout.scale) as [number, number];
          const within = (n: number, most: number) => Math.min(most, Math.max(0, n));
          return (
            <Page
              key={page}
              book={book}
              page={page}
              label={label(page)}
              shape={shape}
              turn={turn}
              scale={layout.scale}
              left={left}
              top={top}
              isNear={page < view.first || page > view.last}
              isKnown={layout.isKnown(page)}
              seen={[
                within(scrolledX - left, wide),
                within(scrolledY - top, high),
                within(scrolledX + view.window[0] - left, wide),
                within(scrolledY + view.window[1] - top, high),
              ]}
              words={letters.known.get(page) ?? null}
              wantWords={letters.want}
              onLink={follow}
            >
              {(matrix) => (
                <>
                  <OnText
                    words={letters.known.get(page)}
                    page={page}
                    matrix={matrix}
                    span={span}
                    isCursor={isCursor}
                    needle={search.needle}
                    hit={hit?.page === page ? hit.at : null}
                  />
                  {byPage.get(page)?.map((mark) => {
                    const place = shownAt(mark);
                    return place === null ? null : (
                      <MarkShape
                        key={mark.record}
                        mark={mark}
                        place={place}
                        page={page}
                        matrix={matrix}
                        isChosen={props.selected.has(mark.record)}
                        isOther={props.isOther(mark)}
                      />
                    );
                  })}
                  {made.map(
                    ({ record, place }) =>
                      pagesOf(place).includes(page) && (
                        <g
                          key={record}
                          className={props.selected.has(record) ? "mark mark-chosen" : "mark"}
                        >
                          <PlaceShape
                            place={place}
                            page={page}
                            colour={colour}
                            text=""
                            matrix={matrix}
                          />
                        </g>
                      ),
                  )}
                  <Drawing drag={drag} page={page} matrix={matrix} colour={colour} />
                  <Handle
                    mark={marks.find(({ record }) => record === chosen)}
                    shownAt={shownAt}
                    page={page}
                    matrix={matrix}
                    canChange={props.canChange}
                  />
                </>
              )}
            </Page>
          );
        })}
        {end !== null && isPicked && tool === null && (
          <SelectionBar
            place={placeOf(end, letters, matrixOf(layout.shapeOf(end.page), turn))}
            left={view.leftOf(end.page)}
            top={layout.tops[end.page] ?? 0}
            scale={layout.scale}
            notice={notice?.of === span ? notice.text : null}
            canMark={canMark}
            onMark={(type) => {
              box.current?.focus({ preventScroll: true });
              if (span !== null) {
                orSay(markText(type, span));
              }
            }}
            onCopy={() => span !== null && orSay(copy(span))}
          >
            {toNote !== null && (
              <ToNote
                noting={toNote}
                onChoose={(note, title) =>
                  heardOf(span === null ? Promise.resolve() : quote(span, note, title, toNote))
                }
              />
            )}
          </SelectionBar>
        )}
      </div>
    </div>
  );
}

function placeOf({ page, at }: Spot, { known }: Letters, matrix: Matrix): Bounds | null {
  const words = known.get(page);
  const line = words === undefined ? null : cursorAt(words, Math.max(0, at - 1));
  return line === null ? null : boundsOnScreen(matrix, boundsOf(line));
}

function SelectionBar({
  place,
  left,
  top,
  scale,
  notice,
  canMark,
  onMark,
  onCopy,
  children,
}: {
  place: Bounds | null;
  left: number;
  top: number;
  scale: number;
  notice: string | null;
  canMark: boolean;
  onMark: (type: "highlight" | "underline") => void;
  onCopy: () => void;
  children: ReactNode;
}) {
  if (place === null) {
    return null;
  }
  return (
    <div
      className="selection-bar"
      role="toolbar"
      aria-label={texts.selection.label}
      style={{ left: left + place[0] * scale, top: top + place[3] * scale + 8 }}
    >
      {canMark && (
        <>
          <Button variant="ghost" onClick={() => onMark("highlight")}>
            {texts.tool.highlight}
          </Button>
          <Button variant="ghost" onClick={() => onMark("underline")}>
            {texts.tool.underline}
          </Button>
        </>
      )}
      <Button variant="ghost" onClick={onCopy}>
        {texts.selection.copy}
      </Button>
      {children}
      {notice !== null && <p role="status">{notice}</p>}
    </div>
  );
}

function OnText({
  words,
  page,
  matrix,
  span,
  isCursor,
  needle,
  hit,
}: {
  words: Words | undefined;
  page: number;
  matrix: Matrix;
  span: Span | null;
  isCursor: boolean;
  needle: string;
  hit: number | null;
}) {
  if (words === undefined) {
    return null;
  }
  const found = needle === "" ? [] : find(words, needle);
  const active = hit === null ? -1 : Math.min(hit, found.length - 1);
  const cursor =
    isCursor && span !== null && span.to.page === page ? cursorAt(words, span.to.at) : null;
  return (
    <g transform={`matrix(${matrix.join(" ")})`}>
      {found.map(([from, to], at) => (
        <g key={from} className={at === active ? "hit hit-active" : "hit"}>
          {boxesOf(words, from, to).map((box, n) => (
            <polygon key={n} points={pointsOf(box)} />
          ))}
        </g>
      ))}
      <g className="selected">
        {(span === null ? [] : selectedOn(words, span, page)).map((box, n) => (
          <polygon key={n} points={pointsOf(box)} />
        ))}
      </g>
      {cursor !== null && (
        <line
          className="cursor"
          x1={cursor[0][0]}
          y1={cursor[0][1]}
          x2={cursor[1][0]}
          y2={cursor[1][1]}
        />
      )}
    </g>
  );
}

function Drawing({
  drag,
  page,
  matrix,
  colour,
}: {
  drag: Drag | null;
  page: number;
  matrix: Matrix;
  colour: string;
}) {
  if (drag?.is === "ink" && drag.page === page) {
    const place: Place = { type: "ink", page, width: 2, paths: [drag.points.flat()] };
    return <PlaceShape place={place} page={page} colour={colour} text="" matrix={matrix} />;
  }
  if (drag?.is === "box" && drag.from.page === page && isApart(drag.from, drag.to, 1)) {
    const box = boxOf(drag.from.point, drag.to.point);
    return (
      <PlaceShape
        place={{ type: "image", page, box }}
        page={page}
        colour={colour}
        text=""
        matrix={matrix}
      />
    );
  }
  return null;
}

function Handle({
  mark,
  shownAt,
  page,
  matrix,
  canChange,
}: {
  mark: Mark | undefined;
  shownAt: (mark: Mark) => Place | null;
  page: number;
  matrix: Matrix;
  canChange: (mark: Mark) => boolean;
}) {
  const place = mark === undefined ? null : shownAt(mark);
  if (
    mark === undefined ||
    mark.isDeleted ||
    place === null ||
    (place.type !== "text" && place.type !== "image") ||
    place.page !== page ||
    !canChange(mark)
  ) {
    return null;
  }
  const [x, y] = toScreen(matrix, cornersOf(place.box)[1]);
  return <rect data-handle="" className="mark-handle" x={x - 5} y={y - 5} width={10} height={10} />;
}
