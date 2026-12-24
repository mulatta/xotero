import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Word } from "../sw/words.ts";
import { type Updates, updates } from "./update.ts";

const HOUR = 3_600_000;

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

let site: { asked: number; next: Installing | null };
let registration: Registration | undefined;
let workers: EventTarget;
let reload: ReturnType<typeof vi.fn>;
let shown: Updates;
let stop: () => void;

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
  site = { asked: 0, next: null };
  registration = undefined;
  reload = vi.fn();
  workers = Object.assign(new EventTarget(), {
    startMessages: () => {},
    getRegistration: async () => registration,
    register: async () => {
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

describe("a worker that takes over", () => {
  test("with another build loads the page again", async () => {
    await stored();
    await offered();
    shown.take();
    expect(shown.stage.get()).toBe("taking");
    says({ is: "active", build: "another build", isFirst: false });
    expect(reload).toHaveBeenCalledOnce();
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
