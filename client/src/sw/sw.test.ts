import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Word } from "./words.ts";

const files = ["/", "/assets/quick.js", "/assets/slow.js"];
const settings = { "Content-Security-Policy": "default-src 'none'" };

let stored: Map<string, Map<string, Response>>;
let asked: string[];
let refused: string[];
let told: Word[];
let active: object | null;
let later: { installing?: object; waiting?: object };
let isFull: boolean;

const cacheOf = (name: string) => {
  const found = stored.get(name) ?? new Map<string, Response>();
  stored.set(name, found);
  return found;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function installs(): Promise<unknown> {
  return happens("install");
}

async function happens(type: "install" | "activate" | "fetch", more = {}): Promise<unknown> {
  const heard = new Map<string, (event: object) => void>();
  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: (event: object) => void) =>
      heard.set(type, listener),
    registration: { active, ...later },
    clients: {
      matchAll: async () => [{ postMessage: (word: Word) => told.push(word) }],
      claim: async () => {},
    },
  });
  vi.resetModules();
  await vi.importActual("./sw.ts" as string);
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const works: Promise<unknown>[] = [];
  const hold = (work: Promise<unknown>) => void works.push(work);
  heard.get(type)?.({ waitUntil: hold, respondWith: hold, ...more });
  Promise.all(works).then(() => resolve(null), resolve);
  return promise;
}

beforeEach(() => {
  [stored, asked, refused, told, active, later] = [new Map(), [], [], [], null, {}];
  isFull = false;
  vi.stubGlobal("__SHELL__", {
    build: "a build",
    files: Object.fromEntries(files.map((path) => [path, "sha256-"])),
  });
  vi.stubGlobal("caches", {
    open: async (name: string) => ({
      match: async (path: string) => cacheOf(name).get(path),
      put: async (path: string, answer: Response) => {
        if (isFull) {
          throw new DOMException("no space", "QuotaExceededError");
        }
        cacheOf(name).set(path, answer);
      },
    }),
    keys: async () => [...stored.keys()],
    delete: async (name: string) => stored.delete(name),
    match: async (path: string, { cacheName }: { cacheName?: string } = {}) =>
      [...stored]
        .filter(([name]) => cacheName === undefined || name === cacheName)
        .map(([, cache]) => cache.get(path))
        .find((answer) => answer !== undefined),
  });
  vi.stubGlobal("fetch", async (path: string) => {
    asked.push(path);
    if (refused.includes(path)) {
      return new Response(null, { status: 404 });
    }
    if (path === "/assets/slow.js") {
      await new Promise((done) => setTimeout(done, 20));
    }
    return new Response("{}", { headers: settings });
  });
});

test("an install after one that failed asks only for the files that did not arrive", async () => {
  refused = ["/assets/quick.js"];
  expect(String(await installs())).toContain("/assets/quick.js answered 404");
  asked = [];
  refused = [];
  expect(await installs()).toBeNull();
  expect(asked.sort()).toEqual(["/assets/quick.js", "/config.json"]);
  expect([...cacheOf("xotero:build:a build").keys()].sort()).toEqual(files);
});

test("a first install that fails tells the pages why", async () => {
  refused = ["/assets/quick.js"];
  await installs();
  expect(told).toEqual([{ is: "not installed", why: "Error: /assets/quick.js answered 404" }]);
});

test("an update that fails tells no page, because an older page does not know the word", async () => {
  active = {};
  refused = ["/assets/quick.js"];
  await installs();
  expect(told).toEqual([]);
});

test("a full disk that refuses the note of the build does not stop the worker", async () => {
  isFull = true;
  expect(await happens("activate")).toBeNull();
  expect(told).toEqual([{ is: "active", build: "a build", isFirst: false }]);
});

test("a worker that becomes active removes the files of the builds before the last one", async () => {
  cacheOf("xotero:lasting").set("/build", new Response("the last build"));
  for (const build of ["an old build", "the last build", "a build"]) {
    cacheOf(`xotero:build:${build}`).set("/", new Response("a page"));
  }
  await happens("activate");
  expect([...stored.keys()].sort()).toEqual([
    "xotero:build:a build",
    "xotero:build:the last build",
    "xotero:lasting",
  ]);
});

test.each([
  ["is being installed", { installing: {} }],
  ["waits", { waiting: {} }],
])("a worker that becomes active leaves the files of a build that %s", async (_, next) => {
  cacheOf("xotero:build:a build").set("/", new Response("a page"));
  cacheOf("xotero:build:the next build").set("/", new Response("a page"));
  later = next;
  await happens("activate");
  expect([...stored.keys()]).toContain("xotero:build:the next build");
});

test.each([
  ["the settings", "navigate", "/"],
  ["a file that is not stored", "no-cors", "/assets/of-another-build.js"],
])("a server that never answers for %s does not hold the worker", async (_, mode, path) => {
  cacheOf("xotero:build:a build").set("/", new Response("a page"));
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(AbortSignal, "timeout").mockImplementation((after) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(), after);
    return limit.signal;
  });
  vi.stubGlobal("location", { origin: "https://xotero.test" });
  vi.stubGlobal("fetch", (what: string, { signal }: RequestInit = {}) => {
    asked.push(what);
    const { promise, reject } = Promise.withResolvers();
    signal?.addEventListener("abort", () => reject(signal.reason));
    return promise;
  });
  let isOver = false;
  const request = { url: `https://xotero.test${path}`, method: "GET", mode };
  void happens("fetch", { request }).then(() => {
    isOver = true;
  });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(isOver).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(isOver).toBe(true);
});

test("a file that is not stored may take longer than the limit once its answer began", async () => {
  cacheOf("xotero:build:a build").set("/", new Response("a page"));
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((after) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(), after);
    return limit.signal;
  });
  vi.stubGlobal("location", { origin: "https://xotero.test" });
  let limit: AbortSignal | null | undefined;
  vi.stubGlobal("fetch", async (_: string, { signal }: RequestInit = {}) => {
    limit = signal;
    return new Response("the first bytes");
  });
  const request = { url: "https://xotero.test/assets/large.js", method: "GET", mode: "no-cors" };
  await happens("fetch", { request });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(limit?.aborted).toBe(false);
});
