import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { known } from "../../test/rows.ts";
import type { Word } from "../sw/words.ts";
import { storeAfterList, type Updates, updates } from "./update.ts";

const HOUR = 3_600_000;
const SOON = 60_000;
const WITHOUT_LIST = 180_000;
const live = () => null;

class Installing extends EventTarget {
  state = "installing";
  readonly postMessage = vi.fn();

  becomes(state: string): void {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

class Registration extends EventTarget {
  installing: Installing | null = null;
  waiting: Installing | null = null;
  active: Installing | null = null;

  finds(worker: Installing): void {
    this.installing = worker;
    this.dispatchEvent(new Event("updatefound"));
  }

  async update(): Promise<this> {
    site.asked += 1;
    if (site.next !== null) {
      this.finds(site.next);
    }
    return this;
  }
}

let site: { asked: number; next: Installing | null; isAway: boolean };
let registration: Registration | undefined;
let workers: EventTarget;
let reload: ReturnType<typeof vi.fn>;
let shown: Updates;
let stop: () => void;
let started: number;

const settled = () => vi.advanceTimersByTimeAsync(0);
const says = (word: Word) =>
  workers.dispatchEvent(Object.assign(new Event("message"), { data: word, ports: [] }));

function installed(): Installing {
  const worker = registration?.installing;
  if (registration === undefined || !worker) {
    throw new Error("no worker installs");
  }
  registration.installing = null;
  registration[registration.active === null ? "active" : "waiting"] = worker;
  worker.becomes("installed");
  return worker;
}

function failed(): void {
  const worker = registration?.installing;
  if (registration !== undefined) {
    registration.installing = null;
    registration = registration.active === null ? undefined : registration;
  }
  worker?.becomes("redundant");
}

beforeEach(() => {
  vi.useFakeTimers();
  site = { asked: 0, next: null, isAway: false };
  registration = undefined;
  reload = vi.fn();
  workers = Object.assign(new EventTarget(), {
    startMessages: () => {},
    getRegistration: async () => registration,
    register: async () => {
      if (site.isAway) {
        site.asked += 1;
        throw new TypeError("no answer for sw.js");
      }
      if (registration === undefined) {
        site.asked += 1;
        registration = new Registration();
        registration.finds(new Installing());
      }
      return registration;
    },
  });
  vi.stubGlobal("navigator", { serviceWorker: workers });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { visibilityState: "visible" as const }),
  );
  vi.stubGlobal("location", { reload });
  started = 0;
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        started += 1;
      }
    },
  );
  shown = updates("this build", () => true);
  stop = shown.start();
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function stored(): Promise<void> {
  await shown.store();
  installed();
  says({ is: "active", build: "this build", isFirst: true });
  await settled();
}

async function offered(): Promise<void> {
  site.next = new Installing();
  await shown.look();
  installed();
  expect(shown.stage.get()).toBe("ready");
}

describe("the look for an update", () => {
  test("comes once an hour, and when the browser comes online", async () => {
    await stored();
    const { asked } = site;
    await vi.advanceTimersByTimeAsync(HOUR - 1_000);
    expect(site.asked).toBe(asked);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(site.asked).toBe(asked + 1);
    window.dispatchEvent(new Event("online"));
    await settled();
    expect(site.asked).toBe(asked + 2);
    expect(shown.stage.get()).toBe("none");
  });

  test("stores the client when the first try did not", async () => {
    await shown.store();
    failed();
    const { asked } = site;
    await shown.look();
    expect(site.asked).toBe(asked + 1);
    failed();
    expect(shown.stage.get()).toBe("none");
    await shown.look();
    installed();
    says({ is: "active", build: "this build", isFirst: true });
    expect(shown.stage.get()).toBe("none");
    expect(registration?.active).not.toBeNull();
  });

  test("stores nothing for a tab without a copy", async () => {
    await shown.look();
    expect(site.asked).toBe(0);
    expect(registration).toBeUndefined();
    expect(shown.stage.get()).toBe("none");
  });

  test("ends when the build does not install", async () => {
    await stored();
    site.next = new Installing();
    await shown.look();
    expect(shown.stage.get()).toBe("looking");
    failed();
    expect(shown.stage.get()).toBe("none");
  });
});

describe("the files of the client", () => {
  test("are on the device once the first worker is installed, and stay during an update", async () => {
    const seen: (boolean | undefined)[] = [];
    const { hasFiles } = shown;
    hasFiles.subscribe(() => {
      if (seen.at(-1) !== hasFiles.get()) {
        seen.push(hasFiles.get());
      }
    });
    expect(updates("this build", () => true).hasFiles.get()).toBeUndefined();
    await settled();
    expect(hasFiles.get()).toBe(false);
    await shown.store();
    failed();
    expect(hasFiles.get()).toBe(false);
    await shown.look();
    installed();
    expect(hasFiles.get()).toBe(true);
    says({ is: "active", build: "this build", isFirst: true });
    await offered();
    expect(seen).toEqual([false, true]);
  });

  test("are known at the next start", async () => {
    await stored();
    const next = updates("this build", () => true);
    const end = next.start();
    await settled();
    expect(next.hasFiles.get()).toBe(true);
    end();
  });

  test("are known to a tab that takes the worker which another tab stored", async () => {
    await settled();
    expect(shown.hasFiles.get()).toBe(false);
    registration = new Registration();
    registration.active = new Installing();
    await shown.store();
    expect(shown.hasFiles.get()).toBe(true);
    expect(site.asked).toBe(0);
  });

  test("are never on a device whose browser has no worker", async () => {
    vi.stubGlobal("navigator", {});
    const next = updates("this build", () => true);
    const end = next.start();
    await settled();
    expect(next.hasFiles.get()).toBe(false);
    end();
  });
});

describe("the files of a first visit", () => {
  test("are not asked for while the first list is not there", async () => {
    storeAfterList(shown, false, live);
    await vi.advanceTimersByTimeAsync(WITHOUT_LIST - 1_000);
    expect(site.asked).toBe(0);
    expect(registration).toBeUndefined();
    expect(shown.hasFiles.get()).toBe(false);
  });

  test("are asked for once the first list is there", async () => {
    const end = storeAfterList(shown, false, live);
    await vi.advanceTimersByTimeAsync(SOON);
    end();
    storeAfterList(shown, true, live);
    await settled();
    expect(site.asked).toBe(1);
    installed();
    expect(shown.hasFiles.get()).toBe(true);
    await vi.advanceTimersByTimeAsync(WITHOUT_LIST);
    expect(site.asked).toBe(1);
  });

  test("are asked for after three minutes without a list", async () => {
    storeAfterList(shown, false, live);
    await vi.advanceTimersByTimeAsync(WITHOUT_LIST);
    expect(site.asked).toBe(1);
    expect(registration?.installing).toBeInstanceOf(Installing);
  });

  test.each([null, "signing out", "deleted by order"] as const)(
    "are not asked for after the page left the account: %s",
    async (why) => {
      const end = storeAfterList(shown, false, () => why);
      end();
      await vi.advanceTimersByTimeAsync(HOUR / 2);
      expect(site.asked).toBe(0);
    },
  );

  test("are asked for when the database of the tab was replaced before the list", async () => {
    let ended: "another copy" | null = null;
    const end = storeAfterList(shown, false, () => ended);
    ended = "another copy";
    end();
    await settled();
    expect(site.asked).toBe(1);
  });

  test("are not asked for by a look that the user did not ask for", async () => {
    storeAfterList(shown, false, live);
    window.dispatchEvent(new Event("online"));
    await shown.look();
    expect(site.asked).toBe(0);
    expect(registration).toBeUndefined();
  });

  test("are asked for at once when the user looks for the update", async () => {
    const end = storeAfterList(shown, false, live);
    await shown.look(true);
    expect(site.asked).toBe(1);
    expect(shown.stage.get()).toBe("looking");
    installed();
    says({ is: "active", build: "the next build", isFirst: true });
    expect(shown.stage.get()).toBe("ready");
    expect(shown.hasFiles.get()).toBe(true);
    end();
  });
});

describe("an update that fails", () => {
  const warned = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  test("is named in the console when the browser cannot get the worker", async () => {
    await stored();
    const said = warned();
    const lost = new TypeError("no answer for sw.js");
    vi.spyOn(known(registration), "update").mockRejectedValue(lost);
    await shown.look();
    expect(shown.stage.get()).toBe("none");
    expect(said.mock.calls).toEqual([[lost]]);
  });

  test("is named in the console when its worker does not install, and not when it is replaced", async () => {
    await stored();
    await offered();
    const said = warned();
    known(registration?.waiting ?? undefined).becomes("redundant");
    expect(said).not.toHaveBeenCalled();
    site.next = new Installing();
    await known(registration).update();
    failed();
    expect(said).toHaveBeenCalledTimes(1);
  });
});

describe("a first install that failed", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  test("is tried again soon, without an event and without a reload", async () => {
    await shown.store();
    failed();
    await vi.advanceTimersByTimeAsync(SOON);
    expect(site.asked).toBe(2);
    installed();
    says({ is: "active", build: "this build", isFirst: true });
    expect(registration?.active).not.toBeNull();
    expect(shown.stage.get()).toBe("none");
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    expect(site.asked).toBe(2);
  });

  test("is named in the console with its reason", async () => {
    await shown.store();
    says({ is: "not installed", why: "/assets/a.js answered 404" });
    failed();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/service worker.*\/assets\/a\.js answered 404/),
    );
    expect(shown.stage.get()).toBe("none");
    expect(reload).not.toHaveBeenCalled();
  });

  test("is tried again when the browser refused the registration", async () => {
    site.isAway = true;
    await shown.store();
    expect(registration).toBeUndefined();
    site.isAway = false;
    await vi.advanceTimersByTimeAsync(SOON);
    expect(registration?.installing).toBeInstanceOf(Installing);
  });

  test("is tried again when it failed before the page heard of it", async () => {
    const { register } = workers as unknown as ServiceWorkerContainer;
    Object.assign(workers, { register: async () => new Registration() });
    await shown.store();
    Object.assign(workers, { register });
    await vi.advanceTimersByTimeAsync(SOON);
    expect(registration?.installing).toBeInstanceOf(Installing);
  });

  test("counts once when the browser tells of its worker again after register()", async () => {
    await shown.store();
    for (const [n, pause] of [2_000, 4_000, 8_000].entries()) {
      registration?.dispatchEvent(new Event("updatefound"));
      failed();
      await vi.advanceTimersByTimeAsync(pause);
      expect(site.asked).toBe(n + 2);
    }
  });

  test.each(["the install", "the registration"])(
    "waits longer each time that %s fails, up to an hour",
    async (what) => {
      site.isAway = what === "the registration";
      const times: number[] = [];
      await shown.store();
      for (let minute = 0, { asked } = site; minute < 24 * 60; minute += 1) {
        failed();
        await vi.advanceTimersByTimeAsync(HOUR / 60);
        if (site.asked > asked) {
          times.push(minute);
          ({ asked } = site);
        }
      }
      const pauses = times.slice(1).map((time, n) => time - (times[n] ?? 0));
      expect(times[0]).toBe(0);
      expect(site.asked).toBeGreaterThan(24);
      expect(site.asked).toBeLessThan(45);
      expect(Math.max(...pauses)).toBeLessThanOrEqual(60);
    },
  );

  test("is not tried again while the next one installs", async () => {
    await shown.store();
    failed();
    await vi.advanceTimersByTimeAsync(SOON);
    const { installing } = registration ?? {};
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    expect(site.asked).toBe(2);
    expect(registration?.installing).toBe(installing);
  });

  test("is not tried again by a tab without a copy", async () => {
    registration = new Registration();
    registration.finds(new Installing());
    stop();
    stop = shown.start();
    await settled();
    failed();
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    expect(site.asked).toBe(0);
    expect(registration).toBeUndefined();
  });

  test("is not tried again after the page stopped", async () => {
    await shown.store();
    failed();
    stop();
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    expect(site.asked).toBe(1);
  });
});

describe("a worker that takes over", () => {
  test("with another build loads the page again", async () => {
    await stored();
    await offered();
    shown.take();
    expect(shown.stage.get()).toBe("taking");
    says({ is: "active", build: "another build", isFirst: false });
    expect(reload).toHaveBeenCalledOnce();
  });

  test("too late is called again every 2 seconds, until it comes", async () => {
    await stored();
    await offered();
    window.addEventListener("beforeunload", (event) => event.preventDefault());
    shown.take();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(started).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(started).toBe(2);
    says({ is: "active", build: "another build", isFirst: false });
    await vi.advanceTimersByTimeAsync(SOON);
    expect(started).toBe(2);
  });

  test("too late is named, and the page still follows it", async () => {
    await stored();
    await offered();
    shown.take();
    await vi.advanceTimersByTimeAsync(SOON);
    expect(shown.stage.get()).toBe("late");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(shown.stage.get()).toBe("late");
    says({ is: "active", build: "another build", isFirst: false });
    expect(reload).toHaveBeenCalledOnce();
  });

  test("in time is not named as late while a tab objects", async () => {
    await stored();
    await offered();
    window.addEventListener("beforeunload", (event) => event.preventDefault());
    const seen = new Set<string | undefined>();
    shown.stage.subscribe(() => seen.add(shown.stage.get()));
    shown.take();
    says({ is: "active", build: "another build", isFirst: false });
    await vi.advanceTimersByTimeAsync(SOON);
    expect([...seen]).toEqual(["taking"]);
    expect(reload).not.toHaveBeenCalled();
  });

  test("with the build of the page ends the update, and the page looks again", async () => {
    await stored();
    await offered();
    shown.take();
    says({ is: "active", build: "this build", isFirst: false });
    expect(shown.stage.get()).toBe("none");
    expect(reload).not.toHaveBeenCalled();
    const { asked } = site;
    await shown.look();
    expect(site.asked).toBe(asked + 1);
  });

  test("as the first one asks the user before the page loads again", async () => {
    await shown.store();
    installed();
    says({ is: "active", build: "another build", isFirst: true });
    expect(shown.stage.get()).toBe("ready");
    expect(reload).not.toHaveBeenCalled();
    shown.take();
    expect(reload).toHaveBeenCalledOnce();
  });
});
