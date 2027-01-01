import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { AccountDir } from "../host/disk.ts";
import { cover, format, type Here, home, type InLibrary, here as made, parse } from "./address.ts";

const library = "0190a8e0-0000-7000-8000-000000000001" as LibraryId;
const [shelf, entry, file] = [2, 3, 4].map(
  (n) => `0190a8e0-0000-7000-8000-00000000000${n}` as RecordId,
) as [RecordId, RecordId, RecordId];
const [one, two] = [
  "0190a8e0-0000-7000-8000-00000000000a",
  "0190a8e0-0000-7000-8000-00000000000b",
] as [AccountDir, AccountDir];

const inside = (more: Partial<InLibrary>): InLibrary => ({
  ...home(null),
  ...more,
});

describe("an address", () => {
  test("names the library, the place in it, the entry and the file in the reader", () => {
    const full = inside({ library, spot: { collection: shelf }, entry, reading: file });
    const written = format(full);
    expect(written).toBe(`?library=${library}&collection=${shelf}&entry=${entry}&read=${file}`);
    expect(parse(written)).toEqual(full);
    expect(parse(format(inside({ spot: "trash" })))).toEqual(inside({ spot: "trash" }));
    expect(format(inside({ spot: "unfiled" }))).toBe("?in=unfiled");
  });

  test("of the first place is empty, so the page keeps its plain address", () => {
    expect(format(home(null))).toBe("");
    expect(parse("")).toEqual(home(null));
  });

  test("names the words of a search in files, beside the place where it began", () => {
    const found = inside({ spot: "trash", files: "salt marsh", entry, reading: file });
    const written = format(found);
    expect(written).toBe(`?in=trash&files=salt+marsh&entry=${entry}&read=${file}`);
    expect(parse(written)).toEqual(found);
    expect(parse("?files=")).toEqual(home(null));
  });

  test("names the changes to decide", () => {
    expect(format({ at: "decide" })).toBe("?decide");
    expect(parse("?decide")).toEqual({ at: "decide" });
  });

  test("leaves out what is not an id or a place, as typed by hand", () => {
    expect(parse("?library=mine&collection=1&entry=0190A8E0&read=&in=everything")).toEqual(
      home(null),
    );
    expect(parse(`?in=trash&entry=${entry}x`)).toEqual(inside({ spot: "trash" }));
  });
});

let url: string;
let state: unknown;
let heard: (() => void) | null;
let steps: number;
let writes: number;
let depth: number;
let goes: number[];

const stubPage = (at: string, given: unknown = null) => {
  url = at;
  state = given;
  heard = null;
  steps = 0;
  writes = 0;
  goes = [];
  vi.stubGlobal("location", {
    get search() {
      return new URL(url, "https://xotero.example").search;
    },
    get pathname() {
      return new URL(url, "https://xotero.example").pathname;
    },
  });
  const stack: [string, unknown][] = [[url, state]];
  let shown = 0;
  const show = () => {
    depth = shown;
    [url, state] = stack[shown] as [string, unknown];
  };
  vi.stubGlobal("history", {
    get state() {
      return state;
    },
    pushState: (given: unknown, _: string, next: string) => {
      stack.splice(shown + 1, stack.length, [next, given]);
      shown += 1;
      steps += 1;
      show();
    },
    replaceState: (given: unknown, _: string, next?: string) => {
      writes += 1;
      stack[shown] = [next ?? url, given];
      show();
    },
    back: () => {
      shown = Math.max(0, shown - 1);
      show();
      setTimeout(() => heard?.());
    },
    forward: () => {
      shown = Math.min(stack.length - 1, shown + 1);
      show();
      heard?.();
    },
    go: (delta: number) => {
      goes.push(delta);
      shown = Math.min(stack.length - 1, Math.max(0, shown + delta));
      show();
      setTimeout(() => heard?.());
    },
  });
  vi.stubGlobal("addEventListener", (name: string, listener: () => void) => {
    if (name === "popstate") {
      heard = listener;
    }
  });
};

const popped = () => {
  heard?.();
};

describe("the place of the tab", () => {
  let tab: Here;
  beforeEach(() => {
    stubPage("/");
    tab = made();
  });
  afterEach(() => {
    tab.leave();
    vi.unstubAllGlobals();
  });

  test("starts at the address of the page", () => {
    stubPage(`/?collection=${shelf}`);
    expect(made().get().address).toEqual(inside({ spot: { collection: shelf } }));
  });

  test("adds a step to the history for each new place, and none for the same place", () => {
    tab.enter(one, true);
    tab.go(inside({ spot: "trash" }));
    tab.go(inside({ spot: "trash" }));
    expect(url).toBe("/?in=trash");
    expect(steps).toBe(1);
    expect(state).toMatchObject({ account: one });
  });

  test("corrects the place without a step", () => {
    tab.fix(inside({ entry }));
    expect(url).toBe(`/?entry=${entry}`);
    expect(steps).toBe(0);
  });

  test("writes a quick run of corrections a few times a second, as a browser allows", () => {
    vi.useFakeTimers();
    try {
      for (let n = 0; n < 100; n += 1) {
        tab.fix(inside({ entry: n % 2 === 0 ? entry : file }));
        vi.advanceTimersByTime(30);
      }
      expect(writes).toBeLessThanOrEqual(13);
      expect(tab.get().address).toEqual(inside({ entry: file }));
      vi.advanceTimersByTime(1_000);
      expect(url).toBe(`/?entry=${file}`);
      tab.fix(inside({ entry }));
      tab.fix(inside({ entry: shelf }));
      tab.go(inside({ spot: "trash" }));
      (history as History).back();
      expect(url).toBe(`/?entry=${shelf}`);
    } finally {
      vi.useRealTimers();
    }
  });

  test("writes no correction of a place that Back has left, so Forward shows the last one written", async () => {
    vi.useFakeTimers();
    try {
      tab.go(inside({ spot: "trash" }));
      tab.fix(inside({ spot: "trash", entry }));
      tab.fix(inside({ spot: "trash", entry: file }));
      history.back();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(url).toBe("/");
      expect(tab.get().address).toEqual(home(null));
      history.forward();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(url).toBe(`/?in=trash&entry=${entry}`);
      expect(tab.get().address).toEqual(inside({ spot: "trash", entry }));
    } finally {
      vi.useRealTimers();
    }
  });

  test("follows Back and Forward, and counts each as an arrival", async () => {
    const { arrival } = tab.get();
    tab.go(inside({ spot: "unfiled" }));
    expect(tab.get().arrival).toBe(arrival);
    history.back();
    await vi.waitFor(() =>
      expect(tab.get()).toMatchObject({ address: home(null), arrival: arrival + 1 }),
    );
    history.forward();
    expect(tab.get()).toMatchObject({ address: inside({ spot: "unfiled" }), arrival: arrival + 2 });
  });

  test("closes the reader by a step back to the place below it", async () => {
    tab.go(inside({ entry }));
    tab.go(inside({ entry, reading: file }));
    tab.back(inside({ entry }));
    await vi.waitFor(() => expect(tab.get().address).toEqual(inside({ entry })));
    expect(url).toBe(`/?entry=${entry}`);
    expect(depth).toBe(1);
  });

  test("closes the reader to the entry it was opened from, whatever the step below holds now", async () => {
    tab.go(inside({ entry }));
    tab.go(inside({ entry, reading: file }));
    history.back();
    await vi.waitFor(() => expect(tab.get().address).toEqual(inside({ entry })));
    tab.fix(inside({ entry: shelf }));
    history.forward();
    expect(tab.get().address).toEqual(inside({ entry, reading: file }));
    tab.back(inside({ entry }));
    await vi.waitFor(() => expect(url).toBe(`/?entry=${entry}`));
    expect(tab.get().address).toEqual(inside({ entry }));
    expect(depth).toBe(1);
  });

  test("closes a reader that the page opened at its start in place", () => {
    stubPage(`/?entry=${entry}&read=${file}`);
    const started = made();
    started.back(inside({ entry }));
    expect(url).toBe(`/?entry=${entry}`);
    expect(steps).toBe(0);
  });

  test("says once that a place is gone", () => {
    const told: (string | null | undefined)[] = [];
    tab.lost.subscribe(() => told.push(tab.lost.get()));
    tab.fix(home(null), "collection");
    expect(tab.lost.get()).toBe("collection");
    expect(tab.get().arrival).toBe(2);
    tab.go(inside({ spot: "trash" }));
    expect(tab.lost.get()).toBeNull();
    expect(told).toEqual(["collection", null]);
  });

  test("arrives back at a place that holds again without the notice", () => {
    tab.fix(home(null), "collection");
    tab.fix(inside({ spot: "trash", entry }));
    expect(tab.lost.get()).toBe("collection");
    expect(tab.get().arrival).toBe(2);
    tab.fix(inside({ spot: "trash" }), null);
    expect(tab.lost.get()).toBeNull();
    expect(tab.get().arrival).toBe(3);
    expect(tab.get().address).toEqual(inside({ spot: "trash" }));
  });

  test("tells its watchers of each change", () => {
    const changes = vi.fn();
    tab.subscribe(changes);
    tab.go(inside({ spot: "trash" }));
    tab.fix(inside({ spot: "trash", entry }));
    popped();
    expect(changes).toHaveBeenCalledTimes(3);
  });
});

describe("the place of an account", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("is not followed by Back into the steps of the account before", async () => {
    stubPage("/");
    const tab = made();
    tab.enter(one, false);
    tab.go(inside({ spot: "unfiled" }));
    tab.go(inside({ spot: "trash" }));
    tab.leave();
    expect(url).toBe("/");
    tab.enter(two, true);
    const { arrival } = tab.get();
    history.back();
    await vi.waitFor(() => expect(tab.get().arrival).toBe(arrival + 1));
    expect(depth).toBe(1);
    expect(tab.get().address).toEqual(home(null));
    expect(url).toBe("/");
    expect(state).toMatchObject({ account: two });
  });

  test("of another account is not opened by a reload", () => {
    stubPage("/?in=trash", { n: 0, account: "tab" });
    const tab = made();
    tab.enter(two, true);
    expect(tab.get().address).toEqual(home(null));
    expect(url).toBe("/");
  });

  test("of the same account is opened again by a reload", () => {
    stubPage("/?in=trash", { n: 0, account: one });
    const tab = made();
    tab.enter(one, true);
    expect(tab.get().address).toEqual(inside({ spot: "trash" }));
    expect(url).toBe("/?in=trash");
  });

  test("of a link is taken by the account that opens it", () => {
    stubPage(`/?library=${library}&entry=${entry}`);
    const tab = made();
    tab.enter(two, true);
    expect(tab.get().address).toEqual(inside({ library, entry }));
    expect(state).toMatchObject({ account: two });
    expect(tab.kept()).toEqual({ account: two });
  });

  test("of a tab without the box names no account in the history", () => {
    stubPage("/");
    const tab = made();
    tab.enter(one, false);
    tab.go(inside({ spot: "trash" }));
    expect(JSON.stringify(state)).not.toContain(one);
    expect(tab.kept()).toEqual({});
  });

  test("ends at a sign-out, with its pending correction and its notice", () => {
    vi.useFakeTimers();
    try {
      stubPage("/");
      const tab = made();
      tab.enter(one, true);
      tab.fix(home(null), "collection");
      tab.fix(inside({ entry }));
      tab.fix(inside({ entry: file }));
      tab.leave();
      expect(tab.get().address).toEqual(home(null));
      expect(tab.lost.get()).toBeNull();
      vi.advanceTimersByTime(1_000);
      expect(url).toBe("/");
      expect(tab.kept()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  test("stays until the page goes when the user asks for another account", () => {
    stubPage("/");
    const tab = made();
    tab.enter(one, true);
    tab.fix(inside({ spot: "trash" }));
    tab.choose();
    expect(url).toBe("/?in=trash");
    expect(tab.get().address).toEqual(inside({ spot: "trash" }));
    expect(tab.kept()).toEqual({ account: one, isChoosing: true });
    const next = made();
    next.leave(true);
    expect(url).toBe("/");
    expect(next.kept()).toEqual({ isChoosing: true });
  });
});

describe("a move away from work", () => {
  let tab: Here;
  beforeEach(() => {
    stubPage("/");
    tab = made();
    tab.enter(one, true);
  });
  afterEach(() => vi.unstubAllGlobals());

  test("that holds the place returns the history to it", async () => {
    tab.go(inside({ spot: "trash" }));
    const { arrival } = tab.get();
    const asked: unknown[] = [];
    tab.hold((next) => {
      asked.push(next);
      return false;
    });
    history.back();
    await vi.waitFor(() => expect(asked).toEqual([home(null)]));
    await vi.waitFor(() => expect(url).toBe("/?in=trash"));
    await new Promise((done) => setTimeout(done, 10));
    expect(tab.get()).toMatchObject({ address: inside({ spot: "trash" }), arrival });
    expect(asked).toHaveLength(1);
  });

  test("goes on once the work lets it go", async () => {
    tab.go(inside({ spot: "trash" }));
    let letGo: (isLeft: boolean) => void = () => {};
    const stop = tab.hold(() => new Promise<boolean>((done) => (letGo = done)));
    history.back();
    await vi.waitFor(() => expect(url).toBe("/?in=trash"));
    stop();
    letGo(true);
    await vi.waitFor(() => expect(tab.get().address).toEqual(home(null)));
    expect(url).toBe("/");
  });

  test("stays where the work keeps it", async () => {
    tab.go(inside({ spot: "trash" }));
    let letGo: (isLeft: boolean) => void = () => {};
    tab.hold(() => new Promise<boolean>((done) => (letGo = done)));
    history.back();
    await vi.waitFor(() => expect(url).toBe("/?in=trash"));
    letGo(false);
    await new Promise((done) => setTimeout(done, 10));
    expect(tab.get().address).toEqual(inside({ spot: "trash" }));
    expect(url).toBe("/?in=trash");
  });

  test("never undoes a step at the same place of the history, which would reload the page", () => {
    const asked = vi.fn(() => false);
    tab.hold(asked);
    popped();
    expect(goes).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
  });

  test("that does not hold lets Back go", async () => {
    tab.go(inside({ spot: "trash" }));
    tab.hold(() => true);
    history.back();
    await vi.waitFor(() => expect(tab.get().address).toEqual(home(null)));
  });

  test("by a click goes at once, because the work asks before it clicks", () => {
    const asked = vi.fn(() => false);
    tab.hold(asked);
    tab.go({ at: "decide" });
    expect(tab.get().address).toEqual({ at: "decide" });
    expect(steps).toBe(1);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("Back and Forward over a dialog", () => {
  let tab: Here;
  const uncovered: (() => void)[] = [];
  const covered = (shut: () => boolean) => {
    const off = cover(shut);
    uncovered.push(off);
    return off;
  };
  beforeEach(() => {
    stubPage("/");
    tab = made();
    tab.enter(one, true);
    tab.go(inside({ spot: "trash" }));
  });
  afterEach(() => {
    for (const off of uncovered.splice(0)) {
      off();
    }
    vi.unstubAllGlobals();
  });

  test("closes the dialog and keeps the place, and the next Back moves", async () => {
    const { arrival } = tab.get();
    const shut = vi.fn(() => true);
    const off = covered(shut);
    history.back();
    await vi.waitFor(() => expect(url).toBe("/?in=trash"));
    await new Promise((done) => setTimeout(done, 10));
    expect(shut).toHaveBeenCalledTimes(1);
    expect(tab.get()).toMatchObject({ address: inside({ spot: "trash" }), arrival });
    expect(goes).toEqual([1]);
    off();
    history.back();
    await vi.waitFor(() => expect(tab.get().address).toEqual(home(null)));
    expect(shut).toHaveBeenCalledTimes(1);
  });

  test("closes only the dialog on top", async () => {
    const below = vi.fn(() => true);
    const top = vi.fn(() => true);
    covered(below);
    covered(top);
    history.back();
    await vi.waitFor(() => expect(top).toHaveBeenCalledTimes(1));
    expect(below).not.toHaveBeenCalled();
  });

  test("asks no work while it closes a dialog", async () => {
    const asked = vi.fn(() => true);
    tab.hold(asked);
    covered(() => true);
    history.back();
    await vi.waitFor(() => expect(url).toBe("/?in=trash"));
    expect(asked).not.toHaveBeenCalled();
  });

  test("goes past a dialog that has closed already", async () => {
    covered(() => false);
    history.back();
    await vi.waitFor(() => expect(tab.get().address).toEqual(home(null)));
  });
});

describe("what the tab keeps for its session", () => {
  let kept: Map<string, string>;
  let tab: typeof import("./address.ts");
  let page: Here;
  const started = async (isStored: boolean, account = one) => {
    vi.resetModules();
    tab = await import("./address.ts");
    stubPage("/");
    page = tab.here();
    page.enter(account, isStored);
  };
  beforeEach(async () => {
    kept = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
      removeItem: (key: string) => kept.delete(key),
      key: (n: number) => [...kept.keys()][n] ?? null,
      get length() {
        return kept.size;
      },
    });
    await started(true);
  });
  afterEach(() => vi.unstubAllGlobals());

  test("of one account is not known to another account on the same storage", async () => {
    tab.remember(library, inside({ spot: { collection: shelf }, entry }));
    tab.keepOpen(library, new Set([shelf]));
    await started(true, two);
    expect(tab.placeOf(library)).toEqual(home(null));
    expect(tab.openOf(library)).toEqual(new Set());
    await started(true, one);
    expect(tab.placeOf(library)).toEqual(inside({ spot: { collection: shelf }, entry }));
  });

  test("ends at a sign-out", () => {
    tab.remember(library, inside({ spot: "trash" }));
    tab.keepOpen(library, new Set([shelf]));
    kept.set("xotero:login", "kept");
    page.leave();
    expect(kept).toEqual(new Map([["xotero:login", "kept"]]));
    page.enter(one, true);
    expect(tab.placeOf(library)).toEqual(home(null));
    expect(tab.openOf(library)).toEqual(new Set());
  });

  test("is the last place in each library, without the reader, also after a reload", async () => {
    expect(tab.placeOf(library)).toEqual(home(null));
    tab.remember(library, inside({ library, spot: { collection: shelf }, entry, reading: file }));
    await started(true);
    expect(tab.placeOf(library)).toEqual(inside({ spot: { collection: shelf }, entry }));
  });

  test("is the collections that are open in each library, also after a reload", async () => {
    expect(tab.openOf(library)).toEqual(new Set());
    tab.keepOpen(library, new Set([shelf]));
    await started(true);
    expect(tab.openOf(library)).toEqual(new Set([shelf]));
  });

  test("is written nowhere without the box, and known while the page is open", async () => {
    await started(false);
    tab.remember(library, inside({ spot: "trash" }));
    tab.keepOpen(library, new Set([shelf]));
    expect(kept).toEqual(new Map());
    expect(tab.placeOf(library)).toEqual(inside({ spot: "trash" }));
    expect(tab.openOf(library)).toEqual(new Set([shelf]));
    await started(false);
    expect(tab.placeOf(library)).toEqual(home(null));
  });

  test("is known while the page is open when the browser keeps nothing", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new DOMException("", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("", "QuotaExceededError");
      },
    });
    expect(tab.placeOf(library)).toEqual(home(null));
    tab.remember(library, inside({ spot: "trash" }));
    tab.keepOpen(library, new Set([shelf]));
    expect(tab.placeOf(library)).toEqual(inside({ spot: "trash" }));
    expect(tab.openOf(library)).toEqual(new Set([shelf]));
  });

  test("leaves out what is not an id", () => {
    kept.set(`xotero:open:${one}:${library}`, JSON.stringify([shelf, "1", 5]));
    expect(tab.openOf(library)).toEqual(new Set([shelf]));
  });
});
