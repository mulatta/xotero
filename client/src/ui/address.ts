import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Spot } from "../core/scope.ts";
import type { AccountDir } from "../host/disk.ts";
import type { Live } from "../host/tab.ts";

export interface InLibrary {
  readonly at: "library";
  readonly library: LibraryId | null;
  readonly spot: Spot;
  readonly files: string | null;
  readonly entry: RecordId | null;
  readonly reading: RecordId | null;
}

export type Address = InLibrary | { readonly at: "decide" };

export type Lost = "library" | "collection" | "entry" | "restored" | "outside" | "file";

export interface Shown {
  readonly address: Address;
  readonly arrival: number;
  readonly since: number;
}

export type MayLeave = (next: Address) => boolean | Promise<boolean>;

export interface Kept {
  readonly account?: AccountDir;
  readonly isChoosing?: true;
}

export interface Here {
  get(): Shown;
  subscribe(changed: () => void): () => void;
  readonly lost: Live<Lost | null>;
  go(next: Address): void;
  fix(next: Address, lost?: Lost | null): void;
  back(next: Address): void;
  hold(mayLeave: MayLeave): () => void;
  enter(account: AccountDir, isStored: boolean): void;
  leave(isChoosing?: boolean): void;
  choose(): void;
  kept(): Kept;
}

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const idOf = <Id extends string>(given: unknown): Id | null =>
  typeof given === "string" && ID.test(given) ? (given as Id) : null;

export const home = (library: LibraryId | null): InLibrary => ({
  at: "library",
  library,
  spot: "all",
  files: null,
  entry: null,
  reading: null,
});

export function parse(search: string): Address {
  const given = new URLSearchParams(search);
  if (given.has("decide")) {
    return { at: "decide" };
  }
  const collection = idOf<RecordId>(given.get("collection"));
  const kept = given.get("in");
  const spot: Spot =
    collection !== null ? { collection } : kept === "unfiled" || kept === "trash" ? kept : "all";
  return {
    at: "library",
    library: idOf(given.get("library")),
    spot,
    files: given.get("files") || null,
    entry: idOf(given.get("entry")),
    reading: idOf(given.get("read")),
  };
}

export function format(address: Address): string {
  if (address.at === "decide") {
    return "?decide";
  }
  const { library, spot, files, entry, reading } = address;
  const given = new URLSearchParams();
  const put = (key: string, value: string | null) => value !== null && given.set(key, value);
  put("library", library);
  put("collection", typeof spot === "object" ? spot.collection : null);
  put("in", spot === "unfiled" || spot === "trash" ? spot : null);
  put("files", files);
  put("entry", entry);
  put("read", reading);
  const written = given.toString();
  return written === "" ? "" : `?${written}`;
}

const TAB = "tab";
type Owner = AccountDir | typeof TAB;

// The state of the history belongs to one tab and outlives a reload, so an update opens the same account.
interface Step {
  readonly n?: number;
  readonly account?: Owner;
  readonly isChoosing?: true;
}

// Firefox ignores the history for a while after 200 changes in 10 seconds, as a held arrow key makes.
const QUIET = 250;

const covers = new Set<() => boolean>();

export function cover(shut: () => boolean): () => void {
  covers.add(shut);
  return () => covers.delete(shut);
}

export function here(): Here {
  let shown: Shown = { address: parse(location.search), arrival: 1, since: performance.timeOrigin };
  let lost: Lost | null = null;
  let owner: Owner | null = null;
  const step = (): Step => Object(history.state);
  let index = step().n ?? 0;
  let returning: { readonly to: number; readonly address?: Address } | null = null;
  const holders = new Set<MayLeave>();
  const changed = new Set<() => void>();
  const toldLost = new Set<() => void>();
  const tell = (address: Address, isArrival: boolean, nowLost: Lost | null) => {
    shown = isArrival
      ? { address, arrival: shown.arrival + 1, since: Date.now() }
      : { ...shown, address };
    if (nowLost !== lost) {
      lost = nowLost;
      for (const each of toldLost) {
        each();
      }
    }
    for (const each of changed) {
      each();
    }
  };
  const arrive = (address: Address) => tell(address, true, null);
  const own = (): Step => (owner === null ? { n: index } : { n: index, account: owner });
  const urlOf = (address: Address) => location.pathname + format(address);
  let written = 0;
  let due: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (due !== null) {
      clearTimeout(due);
      due = null;
    }
  };
  const stamp = () => history.replaceState(own(), "", urlOf(shown.address));
  const write = () => {
    stop();
    written = Date.now();
    stamp();
  };
  const flush = () => due !== null && write();
  addEventListener("popstate", () => {
    const to = step().n ?? 0;
    const back = returning;
    returning = null;
    if (back !== null && back.to === to) {
      if (back.address !== undefined) {
        index = to;
        arrive(back.address);
      }
      write();
      return;
    }
    const theirs = step().account;
    const isTheirs = owner !== null && theirs !== undefined && theirs !== owner;
    const next = isTheirs ? home(null) : parse(location.search);
    // history.go(0) reloads the page, so a step at the same place of the history cannot be undone.
    const isShut = to !== index && [...covers].findLast((shut) => shut()) !== undefined;
    const asked = to === index || isShut ? [] : [...holders].map((mayLeave) => mayLeave(next));
    if (isShut || asked.some((answer) => answer !== true)) {
      stop();
      returning = { to: index };
      history.go(index - to);
      void Promise.all(asked).then(
        (answers) => !isShut && answers.every(Boolean) && history.go(to - index),
      );
      return;
    }
    index = to;
    arrive(next);
    if (isTheirs) {
      write();
    }
  });
  const fix = (next: Address, isLost?: Lost | null) => {
    tell(next, isLost !== undefined, isLost === undefined ? lost : isLost);
    const wait = written + QUIET - Date.now();
    if (wait <= 0) {
      write();
    } else {
      due ??= setTimeout(write, wait);
    }
  };
  return {
    get: () => shown,
    subscribe: (each) => {
      changed.add(each);
      return () => changed.delete(each);
    },
    lost: {
      get: () => lost,
      subscribe: (each) => {
        toldLost.add(each);
        return () => toldLost.delete(each);
      },
    },
    go: (next) => {
      if (format(next) !== format(shown.address)) {
        flush();
        index += 1;
        history.pushState(own(), "", urlOf(next));
        tell(next, false, null);
      }
    },
    fix,
    back: (next) => {
      if (index > 0) {
        flush();
        returning = { to: index - 1, address: next };
        history.back();
      } else {
        fix(next);
      }
    },
    hold: (mayLeave) => {
      holders.add(mayLeave);
      return () => holders.delete(mayLeave);
    },
    enter: (account, isStored) => {
      keeper = { account, isStored };
      const mark = isStored ? account : TAB;
      if (owner === mark) {
        return;
      }
      const was = owner ?? step().account;
      owner = mark;
      if (was !== undefined && was !== mark) {
        stop();
        arrive(home(null));
      }
      stamp();
    },
    leave: (isChoosing = false) => {
      stop();
      owner = null;
      forget();
      history.replaceState(
        isChoosing ? { n: index, isChoosing } : { n: index },
        "",
        location.pathname,
      );
      arrive(home(null));
    },
    choose: () => {
      flush();
      history.replaceState({ ...step(), isChoosing: true }, "");
    },
    kept: () => {
      const { account, isChoosing } = step();
      return {
        ...(account !== undefined && account !== TAB && { account }),
        ...(isChoosing && { isChoosing }),
      };
    },
  };
}

const PLACE = "xotero:place:";
const OPEN = "xotero:open:";
const known = new Map<string, string>();
interface Keeper {
  readonly account: AccountDir;
  readonly isStored: boolean;
}
let keeper: Keeper | null = null;
const keyOf = (kind: string, library: LibraryId, { account }: Keeper) =>
  `${kind}${account}:${library}`;

function recall(kind: string, library: LibraryId): string | null {
  if (keeper === null) {
    return null;
  }
  const key = keyOf(kind, library, keeper);
  try {
    return known.get(key) ?? (keeper.isStored ? sessionStorage.getItem(key) : null);
  } catch {
    return null;
  }
}

function store(kind: string, library: LibraryId, value: string): void {
  if (keeper === null) {
    return;
  }
  const key = keyOf(kind, library, keeper);
  known.set(key, value);
  try {
    if (keeper.isStored) {
      sessionStorage.setItem(key, value);
    }
  } catch {}
}

function forget(): void {
  keeper = null;
  known.clear();
  try {
    const keys = Array.from({ length: sessionStorage.length }, (_, n) => sessionStorage.key(n));
    for (const key of keys) {
      if (key?.startsWith(PLACE) || key?.startsWith(OPEN)) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {}
}

export function placeOf(library: LibraryId): InLibrary {
  const kept = parse(recall(PLACE, library) ?? "");
  return kept.at === "library" ? kept : home(null);
}

export const remember = (library: LibraryId, address: InLibrary): void =>
  store(PLACE, library, format({ ...address, library: null, reading: null }));

export function openOf(library: LibraryId): ReadonlySet<RecordId> {
  let given: unknown;
  try {
    given = JSON.parse(recall(OPEN, library) ?? "[]");
  } catch {
    given = [];
  }
  const ids = Array.isArray(given) ? given.map((each) => idOf<RecordId>(each)) : [];
  return new Set(ids.filter((id) => id !== null));
}

export const keepOpen = (library: LibraryId, open: ReadonlySet<RecordId>): void =>
  store(OPEN, library, JSON.stringify([...open]));
