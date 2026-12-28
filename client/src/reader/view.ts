import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Book, Shape, Turn } from "../host/book.ts";
import {
  type Anchor,
  anchorAt,
  boundsOnScreen,
  type Layout,
  layoutOf,
  matrixOf,
  pageAt,
  placeOfAnchor,
  sizeOf,
  toPage,
  toScreen,
  type Zoom,
} from "./layout.ts";
import type { Bounds, Point } from "./position.ts";

export interface PagePoint {
  readonly page: number;
  readonly point: Point;
}

export interface WayPoint extends PagePoint {
  readonly isOff?: boolean;
}

export interface Where {
  readonly anchor: Anchor;
  readonly left: number;
}

export interface View {
  readonly layout: Layout;
  readonly first: number;
  readonly last: number;
  readonly current: number;
  readonly window: readonly [wide: number, high: number];
  readonly corner: readonly [x: number, y: number];
  leftOf(page: number): number;
  at(x: number, y: number): PagePoint;
  across(from: PagePoint, to: PagePoint): WayPoint[];
  show(page: number, bounds?: Bounds | null): void;
  place(): Where;
  go(where: Where): void;
}

const SETTLED = 150;
const UNMEASURED: readonly [number, number] = [800, 600];

export function cut(
  layout: Layout,
  turn: Turn,
  leftOf: (page: number) => number,
  from: PagePoint,
  to: PagePoint,
): WayPoint[] {
  const { scale, tops } = layout;
  const matrix = (page: number) => matrixOf(layout.shapeOf(page), turn);
  const onSheet = ({ page, point }: PagePoint): Point => {
    const [a, b] = toScreen(matrix(page), point);
    return [leftOf(page) + a * scale, (tops[page] ?? 0) + b * scale];
  };
  const onPage = (page: number, [a, b]: Point): PagePoint => ({
    page,
    point: toPage(matrix(page), [(a - leftOf(page)) / scale, (b - (tops[page] ?? 0)) / scale]),
  });
  const [[a, b], [c, d]] = [onSheet(from), onSheet(to)];
  const step = Math.sign(to.page - from.page);
  const way: WayPoint[] = [];
  for (let page = from.page; page !== to.page; page += step) {
    const edge = tops[step > 0 ? page + 1 : page] ?? 0;
    const share = Math.min(1, Math.max(0, (edge - b) / (d - b || 1)));
    const there: Point = [a + (c - a) * share, edge];
    way.push(
      { ...onPage(page, there), isOff: step > 0 },
      { ...onPage(page + step, there), isOff: step < 0 },
    );
  }
  return [...way, to];
}

function edgeOf(layout: Layout, turn: Turn, window: number, page: number) {
  const wide = sizeOf(layout.shapeOf(page), turn)[0] * layout.scale;
  return [Math.max(0, (Math.max(layout.wide, window) - wide) / 2), wide] as const;
}

export function useView(
  box: RefObject<HTMLDivElement | null>,
  book: Book,
  { zoom, turn }: { zoom: Zoom; turn: Turn },
  start: Anchor,
  onPlace: (place: Anchor) => void,
): View {
  const { pages, first: firstShape } = book.contents;
  const [known, setKnown] = useState<ReadonlyMap<number, Shape>>(() => new Map([[0, firstShape]]));
  const [window, setWindow] = useState(UNMEASURED);
  const [corner, setCorner] = useState<readonly [number, number]>([0, 0]);
  const [range, setRange] = useState({ first: 0, last: 0, current: 0 });
  const asked = useRef(new Map<number, Promise<Shape>>());
  const anchor = useRef<Anchor>(start);
  const held = useRef<Anchor | null>(start);
  const placed = useRef(0);
  const kept = useRef(onPlace);
  kept.current = onPlace;
  const goal = useRef<{ readonly page: number; readonly bounds: Bounds | null } | null>(null);

  const layout = useMemo(
    () =>
      layoutOf(
        { pages, first: firstShape, known },
        { zoom, turn, wide: window[0], high: window[1] },
      ),
    [pages, firstShape, known, zoom, turn, window],
  );
  const latest = useRef(layout);

  const shapeOf = useCallback(
    (page: number): Promise<Shape> => {
      const before = asked.current.get(page);
      if (before !== undefined) {
        return before;
      }
      const asking = book.ask("shape", { page }, { rank: 0 });
      asked.current.set(page, asking);
      asking.then(
        (shape) => setKnown((known) => new Map(known).set(page, shape)),
        () => {
          asked.current.delete(page);
          setKnown((known) => new Map(known).set(page, firstShape));
        },
      );
      return asking;
    },
    [book, firstShape],
  );

  const look = useCallback(() => {
    const element = box.current;
    if (element === null) {
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = element;
    const now = latest.current;
    if (Math.abs(scrollTop - Math.min(placed.current, scrollHeight - clientHeight)) >= 1) {
      held.current = null;
    }
    anchor.current = held.current ?? anchorAt(now, scrollTop);
    kept.current(anchor.current);
    const [first, last] = [pageAt(now, scrollTop), pageAt(now, scrollTop + clientHeight)];
    const current = pageAt(now, scrollTop + clientHeight / 2);
    setRange((before) =>
      before.first === first && before.last === last && before.current === current
        ? before
        : { first, last, current },
    );
  }, [box]);

  const reach = useCallback(() => {
    const [element, now, wanted] = [box.current, latest.current, goal.current];
    if (element === null || wanted === null || !now.isKnown(wanted.page)) {
      return;
    }
    goal.current = null;
    held.current = null;
    const { page, bounds } = wanted;
    const top = now.tops[page] ?? 0;
    if (bounds === null) {
      element.scrollTop = top;
    } else {
      const shape = now.shapeOf(page);
      const [wide, high] = sizeOf(shape, turn).map((n) => n * now.scale) as [number, number];
      const [x, y, X, Y] = boundsOnScreen(matrixOf(shape, turn), bounds).map(
        (n) => n * now.scale,
      ) as unknown as Bounds;
      const middle = Math.min(high, Math.max(0, (y + Y) / 2));
      element.scrollTop = top + middle - Math.min(element.clientHeight / 2, 260);
      const left = Math.max(0, (Math.max(now.wide, element.clientWidth) - wide) / 2);
      const isInside =
        left + x >= element.scrollLeft && left + X <= element.scrollLeft + element.clientWidth;
      if (!isInside) {
        element.scrollLeft = left + (x + X) / 2 - element.clientWidth / 2;
      }
    }
    look();
  }, [box, look, turn]);

  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null) {
      setWindow([element.clientWidth, element.clientHeight]);
    }
  }, [box]);

  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && window !== UNMEASURED) {
      latest.current = layout;
      element.scrollTop = placeOfAnchor(layout, anchor.current);
      const { scrollTop, clientHeight } = element;
      placed.current = scrollTop;
      const [first, last] = [pageAt(layout, scrollTop), pageAt(layout, scrollTop + clientHeight)];
      if (Array.from({ length: last - first + 1 }, (_, at) => first + at).every(layout.isKnown)) {
        held.current = null;
      }
      look();
      reach();
    }
  }, [box, layout, window, look, reach]);

  useEffect(() => {
    for (let page = range.first; page <= range.last; page += 1) {
      shapeOf(page).catch(() => {});
    }
  }, [range, shapeOf]);

  useEffect(() => {
    const element = box.current;
    if (element === null) {
      return;
    }
    let settling: ReturnType<typeof setTimeout>;
    let frame = 0;
    const scrolled = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(look);
      clearTimeout(settling);
      settling = setTimeout(() => setCorner([element.scrollLeft, element.scrollTop]), SETTLED);
    };
    const sized = new ResizeObserver(() => setWindow([element.clientWidth, element.clientHeight]));
    sized.observe(element);
    element.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      sized.disconnect();
      element.removeEventListener("scroll", scrolled);
      cancelAnimationFrame(frame);
      clearTimeout(settling);
    };
  }, [box, look]);

  const leftOf = useCallback(
    (page: number) => edgeOf(layout, turn, window[0], page)[0],
    [layout, turn, window],
  );

  const at = useCallback(
    (x: number, y: number): PagePoint => {
      const element = box.current;
      const edge = element?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const [a, b] = [
        x - edge.left + (element?.scrollLeft ?? 0),
        y - edge.top + (element?.scrollTop ?? 0),
      ];
      const page = pageAt(layout, b);
      const matrix = matrixOf(layout.shapeOf(page), turn);
      const top = layout.tops[page] ?? 0;
      const point: Point = [(a - leftOf(page)) / layout.scale, (b - top) / layout.scale];
      return { page, point: toPage(matrix, point) };
    },
    [box, layout, leftOf, turn],
  );

  const across = useCallback(
    (from: PagePoint, to: PagePoint) => cut(layout, turn, leftOf, from, to),
    [layout, leftOf, turn],
  );

  const show = useCallback(
    (page: number, bounds: Bounds | null = null) => {
      goal.current = { page: Math.min(pages - 1, Math.max(0, page)), bounds };
      shapeOf(goal.current.page).catch(() => {});
      reach();
    },
    [pages, reach, shapeOf],
  );

  const place = useCallback((): Where => {
    const element = box.current;
    const { page } = anchor.current;
    const [edge, wide] = edgeOf(latest.current, turn, element?.clientWidth ?? 0, page);
    const left = element === null ? 0 : (element.scrollLeft - edge) / Math.max(1, wide);
    return { anchor: anchor.current, left };
  }, [box, turn]);
  const go = useCallback(
    ({ anchor: there, left }: Where) => {
      const element = box.current;
      if (element !== null) {
        goal.current = null;
        held.current = null;
        anchor.current = there;
        element.scrollTop = placeOfAnchor(latest.current, there);
        const [edge, wide] = edgeOf(latest.current, turn, element.clientWidth, there.page);
        element.scrollLeft = edge + left * wide;
        look();
      }
    },
    [box, look, turn],
  );

  return { layout, ...range, window, corner, leftOf, at, across, show, place, go };
}
