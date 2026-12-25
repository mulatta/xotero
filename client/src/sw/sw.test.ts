import { beforeEach, expect, test, vi } from "vitest";
import type { Word } from "./words.ts";

const files = ["/", "/assets/quick.js", "/assets/slow.js"];
const settings = { "Content-Security-Policy": "default-src 'none'" };

let stored: Map<string, Map<string, Response>>;
let asked: string[];
let refused: string[];
let told: Word[];
let active: object | null;
let isFull: boolean;

const cacheOf = (name: string) => {
  const found = stored.get(name) ?? new Map<string, Response>();
  stored.set(name, found);
  return found;
};

async function installs(): Promise<unknown> {
  return happens("install");
}

async function happens(type: "install" | "activate"): Promise<unknown> {
  const heard = new Map<string, (event: object) => void>();
  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: (event: object) => void) =>
      heard.set(type, listener),
    registration: { active },
    clients: {
      matchAll: async () => [{ postMessage: (word: Word) => told.push(word) }],
      claim: async () => {},
    },
  });
  vi.resetModules();
  await vi.importActual("./sw.ts" as string);
  const { promise, resolve } = Promise.withResolvers<unknown>();
  heard.get(type)?.({
    waitUntil: (work: Promise<void>) =>
      work.then(
        () => resolve(null),
        (failure) => resolve(failure),
      ),
  });
  return promise;
}

beforeEach(() => {
  [stored, asked, refused, told, active] = [new Map(), [], [], [], null];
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
