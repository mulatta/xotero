/// <reference types="vite/client" />
import { expect, test } from "vitest";

const sources = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const allowed: Record<string, readonly string[]> = {
  "api/brand": [],
  "api/generated": [],
  "api/call": ["api/generated"],
  "core/ids": [],
  "core/schema": [],
  "core/db": ["core/ids", "core/schema"],
  "core/time": ["api/generated", "core/ids"],
  "core/command": ["api/generated", "core/ids", "@noble/hashes"],
  "core/log": ["api/generated", "core/command", "core/ids", "core/time"],
  "core/view": ["core/command", "core/ids", "core/time"],
  "core/copy": ["core/command", "core/ids", "core/log", "core/view"],
  "core/rights": [],
  "core/read": [
    "api/generated",
    "core/copy",
    "core/file",
    "core/ids",
    "core/log",
    "core/rights",
    "core/session",
    "core/time",
    "core/upload",
    "core/view",
  ],
  "core/session": ["core/ids", "core/log", "core/upload"],
  "core/file": ["core/ids"],
  "core/upload": ["api/generated", "core/file", "core/ids", "core/log", "core/time"],
  "core/sync": ["core/copy", "core/ids", "core/log", "core/session", "core/time", "core/upload"],
  "host/sqlite": [],
  "host/copies": [],
  "host/parting": [],
  "host/builds": [],
  "host/trusted": [],
  "host/disk": [
    "core/ids",
    "host/copies",
    "host/sqlite",
    "@noble/hashes",
    "@sqlite.org/sqlite-wasm",
  ],
  "host/owner": [
    "core/db",
    "core/ids",
    "core/log",
    "core/read",
    "core/schema",
    "core/time",
    "core/upload",
    "core/view",
    "host/disk",
    "host/file",
    "host/leave",
    "host/parting",
    "host/remote",
    "host/room",
    "host/session",
    "host/sync",
    "host/trusted",
  ],
  "host/file": ["api/generated", "core/file", "core/ids", "core/upload", "host/disk", "host/send"],
  "host/leave": ["core/session", "host/disk", "host/parting"],
  "host/remote": ["core/copy", "host/send", "host/translation"],
  "host/room": ["core/file", "host/disk"],
  "host/send": ["api/call", "api/generated", "host/text"],
  "host/session": ["api/call", "core/session"],
  "host/sync": ["core/copy", "core/sync", "host/send"],
  "host/text": ["api/generated"],
  "host/translation": [],
  "host/pdf": ["host/desk", "host/shipped", "pdfjs-dist"],
  "host/shipped": [],
  "host/glyphs": ["pdfjs-dist"],
  "host/ranges": [],
  "host/paper": ["host/glyphs", "host/shipped", "pdfjs-dist"],
  "host/desk": ["host/paper", "host/ranges"],
  "host/book": ["host/trusted"],
  "host/tab": ["core/ids", "core/time", "host/builds"],
  "host/accounts": ["api/call", "host/copies", "host/tab"],
  "sw/sw": [],
  "sw/words": [],
  "note/tree": [],
  "note/diff": [],
  "note/doc": ["prosemirror-model"],
  "note/saving": [],
  "note/images": [],
  "note/show": ["react"],
  "note/editor": [
    "react",
    "prosemirror-commands",
    "prosemirror-history",
    "prosemirror-keymap",
    "prosemirror-schema-list",
    "prosemirror-state",
    "prosemirror-view",
  ],
};
const screens = [
  "api/generated",
  "host/accounts",
  "host/book",
  "host/tab",
  "host/trusted",
  "react",
  "react-dom",
];
const isScreen = (module: string) => /^(frame|library|note|reader|ui)\//.test(module);

interface Import {
  readonly from: string;
  readonly code: boolean;
}

function importsOf(module: string, source: string): Import[] {
  const folder = module.split("/").slice(0, -1);
  const resolved = (from: string) => {
    if (!from.startsWith(".")) {
      return from
        .split("/")
        .slice(0, from.startsWith("@") ? 2 : 1)
        .join("/");
    }
    const path = [...folder];
    for (const part of from.replace(/\.tsx?$/, "").split("/")) {
      if (part === "..") {
        path.pop();
      } else if (part !== ".") {
        path.push(part);
      }
    }
    return path.join("/");
  };
  const named = [...source.matchAll(/^(?:import|export)\s+(type\s)?([^;"']*?)\s*from\s+"(.+?)"/gm)];
  const bare = [...source.matchAll(/^import\s+"(.+?)"|\bimport\(\s*"(.+?)"/gm)];
  return [
    ...named.map(([, type, names = "", from = ""]) => ({
      from: resolved(from),
      code: type === undefined && !/^\{(\s*type\s[^,}]+,?)+\s*\}$/.test(names),
    })),
    ...bare.map(([, whole, late]) => ({ from: resolved(whole ?? late ?? ""), code: true })),
  ];
}

const layer = (module: string) =>
  module.includes("/") && !isScreen(module) ? module.split("/")[0] : "screen";
const below: Record<string, readonly string[]> = {
  sw: ["sw"],
  api: ["api"],
  core: ["api", "core"],
  host: ["api", "core", "host"],
};

function wrong(module: string, source: string): string[] {
  return importsOf(module, source)
    .filter(({ from, code }) => {
      if (code) {
        const rows = allowed[module] ?? screens;
        return !(rows.includes(from) || (layer(module) === "screen" && isScreen(from)));
      }
      const types = below[layer(module) ?? ""] ?? ["api", "core", "host", "screen", "sw"];
      return !from.startsWith("@") && !types.includes(layer(from) ?? "");
    })
    .map(({ from, code }) => `${module} imports ${code ? "code" : "a type"} of ${from}`);
}

const modules = Object.entries(sources).map(
  ([path, source]) => [path.slice(2).replace(/\.tsx?$/, ""), source] as const,
);

function cyclesOf(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const reached = (start: string) => {
    const before = new Map<string, string>();
    const queue = [start];
    for (const module of queue) {
      for (const next of graph.get(module) ?? []) {
        if (!before.has(next)) {
          before.set(next, module);
          queue.push(next);
        }
      }
    }
    return before;
  };
  const named = new Set<string>();
  const cycles: string[] = [];
  for (const start of [...graph.keys()].sort()) {
    const before = reached(start);
    if (named.has(start) || !before.has(start)) {
      continue;
    }
    const path = [start];
    for (let at = before.get(start); at !== undefined && at !== start; at = before.get(at)) {
      path.unshift(at);
    }
    for (const module of before.keys()) {
      if (reached(module).has(start)) {
        named.add(module);
      }
    }
    cycles.push([start, ...path].join(" -> "));
  }
  return cycles;
}

test.each(modules)("%s imports what its row allows", (module, source) => {
  expect(layer(module) === "screen" || module in allowed).toBe(true);
  expect(wrong(module, source)).toEqual([]);
});

test("a wrong import is found", () => {
  const found = [
    'import { open } from "../host/tab.ts";',
    'import type { Client } from "../host/tab.ts";',
    'import { type Copy, begin } from "./copy.ts";',
    'import { type Copy, type Many } from "./copy.ts";',
    'import {\n  begin,\n} from "./copy.ts";',
    'export { begin } from "./copy.ts";',
    'import * as copy from "./copy.ts";',
    'import "./copy.ts";',
    'const copy = await import("./copy.ts");',
    'import { sha256 } from "@noble/hashes/sha2.js";',
    'import type { Copy } from "./copy.ts";',
    'import { bytes } from "./ids.ts";',
  ].map((source) => wrong("core/log", source).length);
  expect(found).toEqual([1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 0, 0]);
  expect(wrong("main", 'import { add } from "./core/log.ts";')).toHaveLength(1);
  expect(wrong("frame/place", 'import { add } from "../core/log.ts";')).toHaveLength(1);
  expect(wrong("frame/place", 'import { Button } from "../ui/button.tsx";')).toHaveLength(0);
  expect(wrong("host/tab", 'import { texts } from "../frame/texts.ts";')).toHaveLength(1);
  expect(wrong("sw/sw", 'import type { Client } from "../host/tab.ts";')).toHaveLength(1);
  expect(wrong("api/call", 'import type { Db } from "../core/db.ts";')).toHaveLength(1);
});

test("no module is in a cycle of imports", () => {
  const graph = (rows: readonly (readonly [string, string])[]) =>
    new Map(
      rows.map(([module, source]) => [
        module,
        importsOf(module, source).flatMap(({ from, code }) => (code ? [from] : [])),
      ]),
    );
  const made = graph([
    ["core/a", 'import { b } from "./b.ts";\nimport type { F } from "./f.ts";'],
    ["core/b", 'import { c } from "./c.ts";\nimport { d } from "./d.ts";'],
    ["core/c", 'import { a } from "./a.ts";\nimport { sha256 } from "@noble/hashes/sha2.js";'],
    ["core/d", 'const d = await import("./d.ts");'],
    ["core/e", 'import { a } from "./a.ts";\nimport { b } from "./b.ts";'],
    ["core/f", 'import { type A, a } from "./a.ts";'],
  ]);
  expect(cyclesOf(made)).toEqual(["core/a -> core/b -> core/c -> core/a", "core/d -> core/d"]);
  expect(cyclesOf(graph(modules))).toEqual([]);
});

test("no module of the client sends a password", () => {
  const isLogin = (source: string) => /\bcall\([^;]*"login"/.test(source);
  expect(isLogin('await call(server, "login", { body });')).toBe(true);
  expect(modules.filter(([, source]) => isLogin(source))).toEqual([]);
});
