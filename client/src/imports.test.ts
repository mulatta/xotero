/// <reference types="vite/client" />
import { expect, test } from "vitest";

const sources = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const screens = [
  "api/generated",
  "host/accounts",
  "host/book",
  "host/late",
  "host/tab",
  "host/trusted",
  "react",
  "react-dom",
];
const reads = [
  "api/generated",
  "core/cells",
  "core/copy",
  "core/file",
  "core/ids",
  "core/log",
  "core/question",
  "core/rights",
  "core/scope",
  "core/session",
  "core/time",
  "core/undecided",
  "core/upload",
];
const allowed: Record<string, readonly string[]> = {
  "api/brand": [],
  "api/generated": [],
  "api/call": ["api/generated"],
  "core/ids": [],
  "core/schema": [],
  "core/db": ["core/ids", "core/schema"],
  "core/time": ["api/generated", "core/ids"],
  "core/command": ["api/generated", "core/ids", "@noble/hashes"],
  "core/aside": ["core/time"],
  "core/log": ["api/generated", "core/aside", "core/command", "core/ids", "core/time"],
  "core/view": ["api/generated", "core/command", "core/ids", "core/log", "core/time", "note/tree"],
  "core/copy": ["core/command", "core/ids", "core/log", "core/view"],
  "core/rights": [],
  "core/cells": ["core/ids", "core/log", "core/view"],
  "core/question": ["core/ids"],
  "core/scope": ["core/ids", "core/view"],
  "core/undecided": [],
  "core/questions": ["core/read/"],
  "core/read": ["core/questions"],
  "core/read/": reads,
  "core/read/branches": [...reads, "core/read/life", "core/read/record", "note/tree"],
  "core/session": ["core/ids", "core/log", "core/upload"],
  "core/file": ["core/ids"],
  "core/upload": ["api/generated", "core/file", "core/ids", "core/log", "core/time"],
  "core/quote": ["core/log", "core/question", "core/read/"],
  "core/copying": [
    "core/command",
    "core/log",
    "core/question",
    "core/read/libraries",
    "core/read/life",
  ],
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
    "core/copying",
    "core/db",
    "core/ids",
    "core/log",
    "core/quote",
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
  "host/book": ["host/late", "host/trusted"],
  "host/late": [],
  "host/tab": ["core/ids", "core/time", "host/builds", "host/parting"],
  "host/accounts": ["api/call", "host/copies", "host/tab"],
  "sw/sw": [],
  "sw/words": [],
  "ui/": [...screens, "ui/"],
  "note/": [...screens, "note/", "ui/"],
  "note/tree": [],
  "note/diff": ["note/"],
  "note/doc": ["note/", "prosemirror-model"],
  "note/images": [],
  "note/show": ["note/", "react"],
  "note/editor": [
    "note/",
    "ui/",
    "react",
    "prosemirror-commands",
    "prosemirror-history",
    "prosemirror-keymap",
    "prosemirror-schema-list",
    "prosemirror-state",
    "prosemirror-view",
  ],
  "reader/": [...screens, "reader/", "ui/"],
  "library/": [...screens, "library/", "note/", "reader/", "ui/"],
  "frame/": [...screens, "frame/", "library/", "note/", "reader/", "ui/"],
  main: [...screens, "frame/", "ui/"],
};

interface Import {
  readonly from: string;
  readonly code: boolean;
  readonly isLate?: boolean;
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
    ...bare.map(([, whole, late]) => ({
      from: resolved(whole ?? late ?? ""),
      code: true,
      isLate: late !== undefined,
    })),
  ];
}

const below: Record<string, readonly string[]> = {
  sw: ["sw"],
  api: ["api"],
  core: ["api", "core"],
  host: ["api", "core", "host"],
};
const folderOf = (module: string) => module.slice(0, module.lastIndexOf("/") + 1);
const layer = (module: string) => {
  const [first = ""] = module.split("/");
  return first in below ? first : "screen";
};
const rowOf = (module: string) => allowed[module] ?? allowed[folderOf(module)];
const isScreen = (module: string) => layer(module) === "screen" && rowOf(module) !== undefined;
const isOfOneFolder = (module: string) => module.endsWith("/texts") && module !== "ui/texts";

function wrong(module: string, source: string): string[] {
  const row = rowOf(module) ?? [];
  const types = below[layer(module)] ?? ["api", "core", "host", "screen", "sw"];
  return importsOf(module, source)
    .filter(({ from, code }) => {
      if (isOfOneFolder(from) && folderOf(from) !== folderOf(module)) {
        return true;
      }
      return code || (isScreen(module) && isScreen(from))
        ? !row.includes(from) && !row.includes(folderOf(from))
        : !from.startsWith("@") && !types.includes(layer(from));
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
  expect(rowOf(module)).toBeDefined();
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

test("a folder of screens imports only the folders below it", () => {
  const folders = ["ui", "note", "reader", "library", "frame"];
  const seen = (kind: string, file: string) =>
    folders.map((module) =>
      folders.filter((from) => {
        const source = `import ${kind} { it } from "../${from}/${file}.ts";`;
        return wrong(`${module}/new`, source).length === 0;
      }),
    );
  const order = [
    ["ui"],
    ["ui", "note"],
    ["ui", "reader"],
    ["ui", "note", "reader", "library"],
    ["ui", "note", "reader", "library", "frame"],
  ];
  expect(seen("", "one")).toEqual(order);
  expect(seen("type", "one")).toEqual(order);
  expect(seen("", "texts")).toEqual(folders.map((own) => (own === "ui" ? ["ui"] : ["ui", own])));
});

test("every question is in the list of the questions", () => {
  const files = modules.flatMap(([module]) => (folderOf(module) === "core/read/" ? [module] : []));
  const [, list = ""] = modules.find(([module]) => module === "core/questions") ?? [];
  expect(files.length).toBeGreaterThan(0);
  const listed = importsOf("core/questions", list).map(({ from }) => from);
  expect(listed.sort()).toEqual(files.sort());
  expect(
    wrong("core/read/list", 'import { query } from "./tags.ts";'),
    "a question uses no other one",
  ).toHaveLength(1);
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

function firstOf(sources: ReadonlyMap<string, string>, start: string): string[] {
  const met = new Set([start]);
  for (const module of met) {
    for (const { from, code, isLate } of importsOf(module, sources.get(module) ?? "")) {
      if (code && !isLate) {
        met.add(from);
      }
    }
  }
  return [...met].sort();
}

test("the first script holds no screen of a library, no reader and no editor of notes", () => {
  const made = new Map([
    ["main", 'import { a } from "./ui/a.ts";\nimport type { T } from "./ui/t.ts";'],
    ["ui/a", 'import "./b.ts";\nconst late = () => import("./late.tsx");'],
    ["ui/late", 'import { view } from "prosemirror-view";'],
  ]);
  expect(firstOf(made, "main")).toEqual(["main", "ui/a", "ui/b"]);
  const first = firstOf(new Map(modules), "main");
  expect(first).toContain("frame/content");
  const parts =
    /^(prosemirror-.*|host\/book|note\/editor|reader\/pages|library\/(view|list|pane|dialogs))$/;
  expect(first.filter((module) => parts.test(module))).toEqual([]);
});

test("no module of the client sends a password", () => {
  const isLogin = (source: string) => /\bcall\([^;]*"login"/.test(source);
  expect(isLogin('await call(server, "login", { body });')).toBe(true);
  expect(modules.filter(([, source]) => isLogin(source))).toEqual([]);
});
