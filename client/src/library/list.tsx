import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Chosen } from "../core/read/chosen.ts";
import type { ItemRow, ListQuestion } from "../core/read/list.ts";
import type { Scope } from "../core/scope.ts";
import type { Client, Live } from "../host/tab.ts";
import { dayOf } from "../ui/format.ts";
import { untilInput } from "../ui/inputs.ts";
import { useAnswer } from "../ui/live.ts";
import { belowOf, isMenuKey, type Point } from "../ui/menu.tsx";
import { shared } from "../ui/texts.ts";
import { ask, newest, useLast } from "./ask.ts";
import { DRAGGED, markFrom } from "./dragged.ts";
import { plain } from "./plain.ts";
import {
  extended,
  isAmong,
  moved,
  only,
  opening,
  type Row,
  type Selection,
  soleOf,
  spanOf,
  stepOf,
  toggled,
  type Wish,
} from "../ui/selection.ts";
import { texts } from "./texts.ts";

const ROW = 28;
const HEAD = 30;
const BLOCK = 50;

export type Order = Omit<ListQuestion, "ask" | "from" | "to">;
export type Sort = Order["sort"];

const columns: readonly Sort[] = ["title", "creators", "year", "added"];

export const orderOf = (library: LibraryId, scope: Scope, more: Partial<Order> = {}): Order => ({
  library,
  scope,
  tags: [],
  match: "",
  sort: "title",
  down: false,
  ...more,
});

export interface Asked {
  readonly order: Order;
  readonly total: number;
  readonly rows: readonly ItemRow[];
}

export function useOrder(client: Client, wanted: Order): Asked | null {
  const [shown, setShown] = useState<Asked | null>(null);
  const key = JSON.stringify(wanted);
  const want = useMemo(
    () =>
      newest(
        (order: Order) => ask(client, { ask: "list", ...order, from: 0, to: 2 * BLOCK }),
        (order, answer, { scope }) => {
          if (JSON.stringify(order.scope) === JSON.stringify(scope)) {
            setShown({ order, ...answer });
          }
        },
      ),
    [client],
  );
  useEffect(() => void want(JSON.parse(key)), [want, key]);
  return shown;
}

export async function listedOf(
  client: Client,
  order: Order,
  records: ReadonlySet<RecordId>,
): Promise<ReadonlySet<RecordId>> {
  const [first, ...others] = records;
  if (first === undefined) {
    return records;
  }
  const all = { ask: "ids", ...order, from: 0, to: Number.MAX_SAFE_INTEGER } as const;
  const kept =
    others.length === 0
      ? (await ask(client, { ask: "place", ...order, record: first })) === null
        ? []
        : [first]
      : (await ask(client, all)).filter((record) => records.has(record));
  return kept.length === records.size ? records : new Set(kept);
}

async function narrowed(client: Client, order: Order, selection: Selection): Promise<Selection> {
  const records = await listedOf(client, order, selection.records);
  return records === selection.records ? selection : { ...selection, records };
}

export async function chosenOf(
  client: Client,
  order: Order,
  records: ReadonlySet<RecordId>,
): Promise<readonly Chosen[]> {
  if (records.size === 0) {
    return [];
  }
  const all = await ask(client, { ask: "chosen", ...order, records: [...records] });
  return records.size === 1 ? all : all.filter(({ isListed }) => isListed);
}

const isSame = (one: ReadonlySet<RecordId>, other: ReadonlySet<RecordId>) =>
  one.size === other.size && [...one].every((record) => other.has(record));

export interface Entries extends Selection {
  readonly hidden: ReadonlySet<RecordId>;
}

const none: ReadonlySet<RecordId> = new Set();

export function useChosen(
  client: Client,
  order: Order,
  selection: Selection,
  changed: unknown,
): Entries {
  const key = JSON.stringify(order);
  const { records } = selection;
  const isSole = records.size < 2;
  const sole = useMemo(() => ({ ...selection, hidden: none }), [selection]);
  const [known, setKnown] = useState<Entries>(sole);
  const asked = useRef({ records, key });
  asked.current = { records, key };
  useEffect(() => {
    if (isSole) {
      setKnown(sole);
      return;
    }
    void listedOf(client, JSON.parse(key), records).then((listed) => {
      const now = asked.current;
      if (now.key === key && isSame(now.records, records)) {
        const hidden = new Set([...records].filter((record) => !listed.has(record)));
        setKnown((shown) =>
          isSame(shown.records, listed) && isSame(shown.hidden, hidden)
            ? shown
            : { ...selection, records: listed, hidden },
        );
      }
    });
  }, [client, key, selection, changed]);
  return isSole ? sole : known;
}

export interface Menu {
  readonly at: Point;
  readonly chosen: Selection;
}

interface Dragged {
  readonly records: readonly RecordId[];
  readonly order: Order;
}

export const draggedFrom = (data: string): LibraryId => (JSON.parse(data) as Dragged).order.library;

export function droppedOf(client: Client, data: string): Promise<readonly Chosen[]> {
  const { records, order } = JSON.parse(data) as Dragged;
  return chosenOf(client, order, new Set(records));
}

const idOf = (index: number) => `row-${index}`;

const Line = memo(function Line({
  row,
  index,
  isSelected,
  isActive,
  isDraggable,
}: {
  row: ItemRow;
  index: number;
  isSelected: boolean;
  isActive: boolean;
  isDraggable: boolean;
}) {
  const { list } = texts;
  const { types } = shared;
  const { kind, type, added, waiting } = row;
  const what = kind === "item" && type !== null ? types[type] : list.kinds[kind];
  const title = plain(row.title);
  return (
    <tr
      id={idOf(index)}
      aria-rowindex={index + 2}
      aria-selected={isSelected}
      className={isActive ? "line line-active" : "line"}
      data-record={row.record}
      data-index={index}
      draggable={isDraggable}
    >
      <td className="line-title">
        <span className={`kind kind-${kind}`} role="img" aria-label={what} title={what} />
        <bdi className={title === "" ? "untitled" : undefined}>{title || list.untitled}</bdi>
        {waiting && (
          <span className="waits-dot" role="img" aria-label={list.waits} title={list.waits} />
        )}
      </td>
      <td className="line-creators">
        <bdi>{plain(row.creators)}</bdi>
      </td>
      <td className="line-year">{row.year}</td>
      <td className="line-added">{added && dayOf(added)}</td>
    </tr>
  );
});

function Block({
  client,
  order,
  n,
  begin,
  total,
  selection,
  isDraggable,
  onRows,
  onShown,
}: {
  client: Client;
  order: Order;
  n: number;
  begin: readonly ItemRow[];
  total: number;
  selection: Selection;
  isDraggable: boolean;
  onRows: (from: number, rows: readonly ItemRow[]) => void;
  onShown: () => void;
}) {
  const from = n * BLOCK;
  const answer = useAnswer(client, { ask: "list", ...order, from, to: from + BLOCK });
  const [first] = useState(() => begin.slice(from, from + BLOCK));
  const known = useLast(answer)?.rows ?? first;
  const rows = known.slice(0, Math.max(0, total - from));
  useEffect(() => {
    if (answer !== undefined) {
      onRows(from, answer.rows);
    }
  }, [answer, from, onRows]);
  useEffect(() => () => onRows(from, []), [from, onRows]);
  const isShown = rows.length > 0;
  useEffect(() => {
    if (isShown) {
      onShown();
    }
  }, [isShown, onShown]);
  return (
    <tbody className="block" style={{ top: HEAD + from * ROW }}>
      {rows.map((row, at) => (
        <Line
          key={row.record}
          row={row}
          index={from + at}
          isSelected={selection.records.has(row.record)}
          isActive={selection.active?.index === from + at}
          isDraggable={isDraggable}
        />
      ))}
    </tbody>
  );
}

export function List({
  client,
  order,
  begin,
  total,
  isBusy,
  name,
  selection,
  entries,
  grid,
  isDraggable,
  onSelect,
  onShown,
  onFound,
  onSort,
  onOpen,
  onDelete,
  onMenu,
}: {
  client: Client;
  order: Order;
  begin: readonly ItemRow[];
  total: number;
  isBusy: boolean;
  name: string;
  selection: Selection;
  entries: Entries;
  grid: RefObject<HTMLTableElement | null>;
  isDraggable: boolean;
  onSelect: (selection: Selection) => void;
  onShown: () => void;
  onFound: (row: Row) => void;
  onSort: (sort: Sort) => void;
  onOpen: (wish: Wish) => void;
  onDelete: (selection: Selection, chosen: readonly Chosen[]) => unknown;
  onMenu: (menu: Promise<Menu | null>) => void;
}) {
  const known = useRef(new Map<number, RecordId>());
  const latest = useRef(selection);
  useLayoutEffect(() => {
    latest.current = selection;
  }, [selection]);
  const started = useRef(selection);
  const heard = useRef("");
  const shownNow = useRef({ order, total, isBusy, entries, onOpen, onDelete, onMenu });
  shownNow.current = { order, total, isBusy, entries, onOpen, onDelete, onMenu };
  const turns = useRef<Promise<unknown>>(Promise.resolve());
  const keys = useRef(0);
  const held = useRef<(() => void)[]>([]);
  const following = useRef<Promise<unknown>>(Promise.resolve());
  const placing = useRef<{
    readonly record: RecordId;
    readonly place: Live<number | null>;
    readonly heard: () => void;
    readonly stop: () => void;
  } | null>(null);
  const [blocks, setBlocks] = useState<readonly [number, number]>([0, 0]);
  const key = JSON.stringify(order);

  const look = () => {
    const { scrollTop = 0, clientHeight = 0 } = grid.current ?? {};
    const first = Math.floor(scrollTop / ROW / BLOCK);
    const last = Math.floor((scrollTop + clientHeight) / ROW / BLOCK);
    const isNearEnd = ((scrollTop + clientHeight) / ROW) % BLOCK > BLOCK / 2;
    const isNearStart = (scrollTop / ROW) % BLOCK < BLOCK / 2;
    const next = [Math.max(0, first - Number(isNearStart)), last + Number(isNearEnd)] as const;
    setBlocks((now) => (now[0] === next[0] && now[1] === next[1] ? now : next));
  };
  const reveal = (index: number) => {
    const shown = grid.current;
    if (shown !== null) {
      const top = index * ROW;
      if (top < shown.scrollTop) {
        shown.scrollTop = top;
      } else if (HEAD + top + ROW > shown.scrollTop + shown.clientHeight) {
        shown.scrollTop = HEAD + top + ROW - shown.clientHeight;
      }
    }
  };
  const select = (next: Selection) => {
    latest.current = next;
    onSelect(next);
  };
  const placeOf = (record: RecordId) =>
    ask(client, { ask: "place", ...shownNow.current.order, record });
  const watchPlace = (record: RecordId, heard: () => void) => {
    placing.current?.stop();
    const place = client.watch({ ask: "place", ...shownNow.current.order, record }, true);
    placing.current = { record, place, heard, stop: place.subscribe(heard) };
  };
  const placeNow = () => placing.current?.place.get();
  const prune = async (): Promise<void> => {
    const { records, active } = latest.current;
    if (active !== null && active.index < 0) {
      return;
    }
    const now = await narrowed(client, shownNow.current.order, latest.current);
    const place = now.records === records || active === null ? null : await placeOf(active.record);
    if (latest.current.records !== records) {
      return prune();
    }
    if (now.records !== records && JSON.stringify(shownNow.current.order) === key) {
      select({ ...now, active: place === null ? null : now.active });
    }
  };
  const follow = async () => {
    const { active } = latest.current;
    await findActive(true);
    if (active === null || active.index >= 0) {
      await prune();
    }
  };
  const findActive = async (isRevealed: boolean) => {
    const { active } = latest.current;
    if (active === null) {
      return;
    }
    const index = await placeOf(active.record);
    if (index !== null) {
      onFound({ record: active.record, index });
      if (isRevealed && latest.current.active?.record === active.record) {
        reveal(index);
      }
    }
  };
  useLayoutEffect(() => {
    known.current.clear();
    if (grid.current !== null) {
      grid.current.scrollTop = 0;
    }
    look();
    following.current = follow();
    if (placing.current !== null) {
      watchPlace(placing.current.record, placing.current.heard);
    }
  }, [key]);
  useEffect(() => () => placing.current?.stop(), []);
  useEffect(() => {
    if (!isBusy) {
      for (const go of held.current.splice(0)) {
        go();
      }
    }
  }, [isBusy]);
  useEffect(() => {
    const watching = new ResizeObserver(look);
    if (grid.current !== null) {
      watching.observe(grid.current);
    }
    return () => watching.disconnect();
  }, []);
  const { active } = selection;
  useEffect(() => {
    if (active !== null && active.index < 0) {
      void findActive(true);
    }
  }, [active]);

  const hear = (from: number, rows: readonly ItemRow[]) => {
    for (let at = 0; at < BLOCK; at += 1) {
      const row = rows[at];
      if (row === undefined) {
        known.current.delete(from + at);
      } else {
        known.current.set(from + at, row.record);
      }
    }
    if (rows.length > 0) {
      heard.current = key;
    }
    const { active } = latest.current;
    if (active === null || rows.length === 0) {
      return;
    }
    const isHere = active.index >= from && active.index < from + BLOCK;
    if (active.index < 0) {
      void findActive(true);
    } else if (isHere && rows[active.index - from]?.record !== active.record) {
      void findActive(false);
    }
  };
  const hearing = useRef(hear);
  hearing.current = hear;
  const onRows = useRef((from: number, rows: readonly ItemRow[]) => {
    hearing.current(from, rows);
  }).current;

  const inTurn = (work: () => unknown, isKey = true) => {
    keys.current += Number(isKey);
    turns.current = turns.current
      .then(async () => {
        if (shownNow.current.isBusy) {
          await new Promise<void>((go) => held.current.push(go));
        }
        await following.current;
        await work();
      })
      .catch(console.error)
      .finally(() => {
        keys.current -= Number(isKey);
      });
  };
  const idsOf = (from: number, to: number) =>
    ask(client, { ask: "ids", ...shownNow.current.order, from, to });
  const reach = async (row: Row) => {
    const { records } = latest.current;
    const between = await idsOf(...spanOf(latest.current, row.index));
    if (latest.current.records === records) {
      select(extended(latest.current, row, between));
    }
  };
  const go = async (key: string, { isWide, isAway }: { isWide: boolean; isAway: boolean }) => {
    const { records, active } = latest.current;
    const isLost = active !== null && active.index < 0;
    const from = isLost ? await placeOf(active.record) : active?.index;
    const page = Math.max(1, Math.floor(((grid.current?.clientHeight ?? 0) - HEAD) / ROW));
    const index = stepOf(key, from ?? -1, shownNow.current.total, page);
    if (index === null) {
      return;
    }
    const record = known.current.get(index) ?? (await idsOf(index, index + 1))[0];
    if (record === undefined || latest.current.records !== records) {
      return;
    }
    const row = { record, index };
    reveal(index);
    if (isWide) {
      await reach(row);
    } else {
      select(isAway ? moved(latest.current, row) : only(row));
    }
  };
  const opens = (record: RecordId, isLatest: () => boolean) => {
    if (isLatest()) {
      const { wish, hear } = opening(record, isLatest, placeNow);
      watchPlace(record, hear);
      shownNow.current.onOpen(wish);
    }
  };
  const act = (work: (now: typeof shownNow.current) => unknown) =>
    inTurn(async () => {
      await new Promise((drawn) => setTimeout(drawn));
      await work(shownNow.current);
    });
  const press = (event: KeyboardEvent) => {
    if (event.target !== grid.current) {
      return;
    }
    const { key, shiftKey } = event;
    const isCommand = event.ctrlKey || event.metaKey;
    if (stepOf(key, 0, 1, 1) !== null) {
      inTurn(() => go(key, { isWide: shiftKey, isAway: isCommand }));
    } else if (key === "a" && isCommand) {
      inTurn(async () => {
        const all = await idsOf(0, shownNow.current.total);
        select({ ...latest.current, records: new Set(all) });
      });
    } else if (key === " ") {
      inTurn(() => {
        const { active } = latest.current;
        if (active !== null) {
          select(
            isCommand
              ? toggled(latest.current, active, shownNow.current.entries.hidden)
              : only(active),
          );
        }
      });
    } else if (key === "Enter" && !shiftKey && !isCommand) {
      const isLatest = untilInput();
      const opensSole = (picked: Selection) => {
        const record = soleOf(picked);
        if (record !== null) {
          opens(record, isLatest);
        }
      };
      if (keys.current > 0) {
        turns.current = turns.current.then(() => opensSole(latest.current)).catch(console.error);
      } else {
        opensSole(latest.current.records.size > 1 ? shownNow.current.entries : latest.current);
      }
    } else if (key === "Delete") {
      act(async ({ order, onDelete }) => {
        const picked = latest.current;
        const chosen = await chosenOf(client, order, picked.records);
        const listed = chosen.filter(({ isListed }) => isListed);
        if (listed.length > 0) {
          await onDelete(picked, listed);
        }
      });
    } else if (isMenuKey(event)) {
      const menu = Promise.withResolvers<Menu | null>();
      shownNow.current.onMenu(menu.promise);
      act(async ({ order }) => {
        const picked = latest.current;
        const listed = await listedOf(client, order, picked.records);
        const place = document.getElementById(idOf(picked.active?.index ?? -1)) ?? grid.current;
        menu.resolve(
          place !== null && listed.size > 0 ? { at: belowOf(place), chosen: picked } : null,
        );
      });
    } else {
      return;
    }
    event.preventDefault();
  };
  const rowOf = (event: MouseEvent | DragEvent): Row | null => {
    const line = (event.target as Element).closest<HTMLElement>("[data-record]");
    const { record, index } = line?.dataset ?? {};
    return record === undefined ? null : { record: record as RecordId, index: Number(index) };
  };
  const click = (event: MouseEvent) => {
    if (event.detail < 2) {
      started.current = shownNow.current.entries;
    }
    const row = rowOf(event);
    if (row === null) {
      return;
    }
    grid.current?.focus({ preventScroll: true });
    if (event.shiftKey) {
      inTurn(() => reach(row), false);
    } else {
      const { hidden } = shownNow.current.entries;
      select(event.ctrlKey || event.metaKey ? toggled(latest.current, row, hidden) : only(row));
    }
  };
  const open = (event: MouseEvent) => {
    const row = rowOf(event);
    const isPlain = !(event.shiftKey || event.ctrlKey || event.metaKey);
    if (row !== null && isPlain && !isAmong(started.current, row.record)) {
      opens(row.record, untilInput());
    }
  };
  const showMenu = (event: MouseEvent) => {
    const row = rowOf(event);
    if (row === null) {
      return;
    }
    event.preventDefault();
    grid.current?.focus({ preventScroll: true });
    const chosen = selection.records.has(row.record) ? selection : only(row);
    select(chosen);
    onMenu(Promise.resolve({ at: { x: event.clientX, y: event.clientY }, chosen }));
  };
  const drag = (event: DragEvent) => {
    const row = rowOf(event);
    if (row === null) {
      return;
    }
    const isInside = selection.records.has(row.record);
    if (!isInside) {
      select(only(row));
    }
    const records = isInside ? [...selection.records] : [row.record];
    const dragged: Dragged = { records, order: shownNow.current.order };
    event.dataTransfer.effectAllowed = "copyLink";
    event.dataTransfer.setData(DRAGGED, JSON.stringify(dragged));
    markFrom(event.dataTransfer, dragged.order.library);
  };

  const [first, last] = blocks;
  const shown: number[] = [];
  for (let n = first; n <= last && n * BLOCK < total; n += 1) {
    shown.push(n);
  }
  const { sort, down } = order;
  return (
    <table
      ref={grid}
      // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: The ARIA guide builds a grid from a table.
      role="grid"
      className="grid"
      aria-label={texts.list.label(name)}
      aria-rowcount={total + 1}
      aria-multiselectable
      aria-busy={isBusy}
      aria-activedescendant={active === null || active.index < 0 ? undefined : idOf(active.index)}
      tabIndex={0}
      onScroll={look}
      onKeyDown={press}
      onClick={click}
      onDoubleClick={open}
      onContextMenu={showMenu}
      onDragStart={drag}
    >
      <thead>
        <tr aria-rowindex={1} className="line">
          {columns.map((column) => (
            <th
              key={column}
              scope="col"
              className={`line-${column}`}
              aria-sort={sort !== column ? "none" : down ? "descending" : "ascending"}
            >
              <button
                type="button"
                onClick={({ detail }) => {
                  onSort(column);
                  if (detail > 0) {
                    grid.current?.focus({ preventScroll: true });
                  }
                }}
              >
                {texts.list[column]}
                {sort === column && <span aria-hidden="true">{down ? "▾" : "▴"}</span>}
              </button>
            </th>
          ))}
        </tr>
      </thead>
      {shown.map((n) => (
        <Block
          key={`${n} ${key}`}
          client={client}
          order={order}
          n={n}
          begin={heard.current === key ? [] : begin}
          total={total}
          selection={selection}
          isDraggable={isDraggable}
          onRows={onRows}
          onShown={onShown}
        />
      ))}
      <tfoot aria-hidden="true" style={{ height: total * ROW }} />
    </table>
  );
}
