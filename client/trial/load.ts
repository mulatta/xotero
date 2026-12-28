import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import type {
  CommandBatch,
  Epoch,
  Libraries,
  LibraryId,
  Outcome,
  Tokens,
  UserId,
} from "../src/api/generated.ts";
import type { ListQuestion } from "../src/core/read/list.ts";
import type { Question } from "../src/core/read.ts";
import { figure } from "./figures.ts";
import { megabytesBelow } from "./memory.ts";

const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as unknown as Epoch;
const account = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as UserId;
const renamed = "to rename";

const english =
  "adaptive signal network river protein model early coastal memory theory urban field measure quantum soil pattern growth climate language system analysis of the and in from with under between clinical trial cohort sequencing microbial neural inference robust estimation".split(
    " ",
  );
const korean =
  "적응형 신호 네트워크 하천 단백질 모형 초기 연안 기억 이론 도시 현장 측정 양자 토양 패턴 성장 기후 언어 체계 분석 임상 시험 추정".split(
    " ",
  );
const syllables = "ka ren mo li sa ve tor an mi da ul be no ri sh el ta ko vin har".split(" ");
const types = "article article article article conference book chapter thesis report webpage".split(
  " ",
);

interface Made {
  readonly record: string;
  readonly kind: string;
  readonly cells: Record<string, unknown>;
  readonly members: readonly string[];
}

function* records(items: number): Generator<Made> {
  let state = 1;
  const chance = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (low: number, high: number) => low + Math.floor(chance() * (high - low + 1));
  const pick = <T>(from: readonly T[]) => from[Math.floor(chance() * from.length)] as T;
  const times = <T>(count: number, make: () => T) => Array.from({ length: count }, make);
  const words = (count: number, inKorean = false) =>
    times(count, () => pick(inKorean ? korean : english)).join(" ");
  const digits = (count: number) => times(count, () => between(0, 15).toString(16)).join("");
  const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const name = () => capital(times(between(2, 3), () => pick(syllables)).join(""));

  let clock = 0x19300000000;
  const make = (kind: string, cells: Record<string, unknown>, members: string[] = []): Made => {
    clock += between(1, 9);
    const time = clock.toString(16).padStart(12, "0");
    const record = `${time.slice(0, 8)}-${time.slice(8)}-7${digits(3)}-8${digits(3)}-${digits(12)}`;
    return { record, kind, cells, members: [...new Set(members)] };
  };

  const tags = Array.from(
    { length: Math.max(50, Math.floor(items / 20)) },
    (_, at) => `tag:${words(between(1, 2), at % 4 === 0)} ${at}`,
  );
  const collections: string[] = [];
  for (let left = Math.max(10, Math.floor(items / 200)); left > 0; left -= 1) {
    const parent = collections.length > 0 && chance() < 0.6 ? pick(collections) : null;
    const made = make("collection", { name: words(between(1, 4), chance() < 0.3), parent });
    collections.push(made.record);
    yield made;
  }
  for (let left = items; left > 0; left -= 1) {
    const inKorean = chance() < 0.25;
    const maybe = (share: number, value: () => unknown) => (chance() < share ? value() : undefined);
    const item = make(
      "item",
      {
        type: pick(types),
        title: capital(words(between(5, 16), inKorean)),
        creators: times(chance() < 0.02 ? between(20, 80) : between(1, 7), () => ({
          role: "author",
          family: name(),
          given: name(),
        })),
        date: `${between(1960, 2026)}-${String(between(1, 12)).padStart(2, "0")}`,
        abstract: maybe(0.75, () => words(between(90, 220), inKorean)),
        publication: words(between(2, 5), inKorean),
        volume: String(between(1, 300)),
        issue: String(between(1, 12)),
        pages: `${between(1, 900)}-${between(901, 1800)}`,
        DOI: maybe(0.8, () => `10.${between(1000, 9999)}/${digits(10)}`),
        url: maybe(0.6, () => `https://example.org/${digits(16)}`),
        language: inKorean ? "ko" : "en",
        extra: maybe(0.3, () => words(between(3, 12))),
      },
      [
        ...times(between(0, 9), () => pick(tags)),
        ...times(between(0, 2), () => `collection:${pick(collections)}`),
      ],
    );
    yield item;
    if (chance() < 0.8) {
      const attachment = make("attachment", {
        parent: item.record,
        title: "Full text PDF",
        file: {
          sha256: digits(64),
          size: between(200_000, 20_000_000),
          filename: `${words(4).replaceAll(" ", "-")}.pdf`,
          content_type: "application/pdf",
        },
      });
      yield attachment;
      for (let more = chance() < 0.15 ? between(1, 14) : 0; more > 0; more -= 1) {
        yield make("annotation", {
          parent: attachment.record,
          type: pick(["highlight", "underline", "note"]),
          page: String(between(0, 30)),
          text: words(between(8, 40), inKorean),
          comment: maybe(0.4, () => words(between(4, 20), inKorean)),
          color: "#ffd400",
          position: JSON.stringify({
            rects: times(between(1, 5), () => times(4, () => between(40, 700))),
          }),
        });
      }
    }
    if (chance() < 0.3) {
      yield make("note", {
        parent: item.record,
        text: `<p>${words(between(40, 400), inKorean)}</p>`,
      });
    }
  }
}

function feedOf(items: number, tagged: number) {
  const entries: string[] = [];
  let cells = 0;
  let rare = "";
  let left = tagged;
  let item = 0;
  const every = Math.max(1, Math.floor(items / Math.max(1, tagged)));
  const add = ({ record, kind }: Made, values: Record<string, unknown>, time?: string) => {
    const number = entries.length + 1;
    const command = `01a28dbf-63a8-74d9-8f1b-${number.toString(16).padStart(12, "0")}`;
    entries.push(JSON.stringify({ number, command, account, record, kind, time, cells: values }));
    cells += Object.values(values).filter((value) => value !== undefined).length;
  };
  for (const made of records(items)) {
    const time = new Date(Date.UTC(2020, 0, 1) + entries.length * 60_000).toISOString();
    add(made, { ...made.cells, purged: false }, time);
    if (made.kind === "item") {
      const names = (made.cells["creators"] as { family: string }[]).map(({ family }) => family);
      rare = names.toSorted((a, b) => b.length - a.length)[0] ?? rare;
    }
    for (const member of made.members) {
      add(made, { [member]: true });
    }
    if (made.kind === "item" && left > 0 && (item += 1) % every === 0) {
      left -= 1;
      add(made, { [`tag:${renamed}`]: true });
    }
  }
  const head = entries.length;
  const pages = new Map<number, Buffer>();
  const page = (after: number, changes: string[]) => {
    const through = after + changes.length;
    const text = `{"epoch":"${epoch}","after":${after},"through":${through},"head":${head},"changes":[${changes.join(",")}]}`;
    pages.set(after, gzipSync(text));
    return through;
  };
  let after = 0;
  let waiting: string[] = [];
  let size = 0;
  for (const entry of entries) {
    if (waiting.length >= 1000 || size + entry.length > 4_194_304) {
      after = page(after, waiting);
      waiting = [];
      size = 0;
    }
    waiting.push(entry);
    size += entry.length;
  }
  page(page(after, waiting), []);
  return { head, cells, pages, rare };
}

interface Rename {
  readonly words: string;
  readonly from: string;
  readonly to: string;
  readonly items: number;
  readonly isHeld: boolean;
}

type Task =
  | { readonly load: Tokens; readonly list?: ListQuestion }
  | { readonly screens: string }
  | { readonly open: string; readonly rename: Rename }
  | { readonly open: string; readonly ask: Record<string, Question> };

const page = `
import { open } from "/src/host/tab.ts";
const { load, list: first, open: account, ask } = await (await fetch("/task")).json();
const took = {};
const timed = async (name, work) => {
  const from = performance.now();
  const value = await work();
  took[name] = performance.now() - from;
  return value;
};
let client;
const until = (question, enough) => new Promise((done) => {
  const live = client.watch(question);
  const look = () => {
    const answer = live.get();
    if (answer !== undefined && enough(answer)) {
      queueMicrotask(() => stop());
      done(answer);
    }
  };
  const stop = live.subscribe(look);
  look();
});
if (load) {
  await timed("first load", async () => {
    client = await open({ tokens: load }, location.origin);
    await until({ ask: "libraries" }, (rows) => rows.length > 0 && rows.every((row) => row.shown));
  });
  if (first) {
    took.total = (await timed("list", () => until(first, ({ total }) => total > 0))).total;
  }
  took.stored = (await navigator.storage.estimate()).usage ?? 0;
} else {
  const { list, ...others } = ask;
  took.total = (await timed("open and list", async () => {
    client = await open({ account }, location.origin);
    return until(list, () => true);
  })).total;
  for (const [name, question] of Object.entries(others)) {
    const { total } = await timed(name, () => until(question, () => true));
    if (question.match) {
      took[name + ", rows"] = total;
    }
  }
}
await fetch("/done", { method: "POST", body: JSON.stringify(took) });
`;

const rendered = `
import "/src/frame/frame.css";
import "/src/library/library.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Library } from "/src/frame/library.tsx";
import { open } from "/src/host/tab.ts";
for (const failure of ["error", "unhandledrejection"]) {
  window.addEventListener(failure, ({ message, reason }) => {
    const said = String(reason?.stack ?? message);
    void fetch("/done", { method: "POST", body: JSON.stringify({ said }) });
  });
}
const took = {};
const live = (value) => ({ get: () => value, subscribe: () => () => {} });
const frames = (many) => new Promise((done) => {
  const next = () => (many-- > 0 ? requestAnimationFrame(next) : done());
  next();
});
const all = (selector) => [...document.querySelectorAll(selector)];
const until = async (holds) => {
  while (!holds()) {
    await frames(1);
  }
};
const typed = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
const typeInto = (input, text) => {
  typed.call(input, text);
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
};
const render = async (account, seenBy = (client) => client) => {
  const client = seenBy(await open({ account }, location.origin));
  const state = client.watch({ ask: "state" });
  const libraries = client.watch({ ask: "libraries" });
  state.subscribe(() => {});
  libraries.subscribe(() => {});
  await until(() => state.get() && libraries.get());
  const updates = {
    stage: live("none"),
    hasFiles: live(true),
    start: () => () => {},
    store: async () => {},
    look: async () => {},
    take: () => {},
  };
  const place = { at: "open", client, state, libraries };
  const root = createRoot(document.getElementById("root"));
  root.render(createElement(Library, { place, frame: {}, updates }));
  return { client, state, close: () => { root.unmount(); client.close(); } };
};
`;

const renames = `${rendered}
import Waiting from "/trial/waiting.ts?worker";
const { open: account, rename: { words, from, to, items, isHeld } } = await (await fetch("/task")).json();
const counted = () => new Promise((done) => {
  const worker = new Waiting();
  worker.onmessage = ({ data }) => { worker.terminate(); done(data); };
  worker.postMessage(account);
});
const before = isHeld ? await counted() : null;
let [opened, began] = [Number.NaN, Number.NaN];
const noted = (name) => { took[name] ??= performance.now() - began; };
const { client, state, close } = await render(account, (client) => ({
  ...client,
  watch: (question) => {
    const live = client.watch(question);
    return question.ask !== "tagged" || question.tag !== from ? live : {
      get: live.get,
      subscribe: (changed) => live.subscribe(() => {
        if (live.get() !== undefined) {
          took["known"] ??= performance.now() - opened;
        }
        changed();
      }),
    };
  },
  edit: async (...given) => {
    const saved = await client.edit(...given);
    noted("first stored");
    took["stored on the device"] = performance.now() - began;
    return saved;
  },
}));
const rowOf = (tag) => all(".tag-button").find(
  (row) => row.ariaLabel.startsWith(tag + ", ") && row.getClientRects().length > 0,
);
const holds = (tag, many) =>
  rowOf(tag)?.ariaLabel === tag + ", " + many.toLocaleString("en") + (many === 1 ? " item" : " items");
const sent = () => until(() => state.get().waiting === 0);
const read = async () => {
  const last = await (await fetch("/last")).json();
  if (last !== null) {
    const { record, cell } = last;
    const held = client.watch({ ask: "cell", library: account, records: [record], cell });
    const stop = held.subscribe(() => {});
    await until(() => held.get()?.[0]?.cell.from === "server");
    stop();
  }
};
const press = (element, key) =>
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const filter = () => document.querySelector('[aria-label="Find a tag"]');
await until(() => filter() || rowOf(from));
await sent();
await read();
if (filter()) {
  typeInto(filter(), words);
}
await until(() => holds(from, items));
rowOf(from).focus();
await fetch("/ready", { method: "POST" });
opened = performance.now();
press(rowOf(from), "F2");
const dialog = () => document.querySelector("dialog[open]");
await until(dialog);
await until(() => took["known"] !== undefined && !dialog().querySelector("input").readOnly);
typeInto(dialog().querySelector("input"), to);
await until(() => !dialog().querySelector("[type=submit]").disabled);
await frames(2);
began = performance.now();
dialog().querySelector("[type=submit]").click();
await until(() => rowOf(to));
noted("first shown");
await until(() => !dialog());
noted("dialog closed");
await until(() => holds(to, items) && !rowOf(from));
await frames(1);
noted("on the screen");
if (isHeld) {
  close();
  const { edits, commands, pages } = await counted();
  Object.assign(took, { edits, commands, pages: pages - before.pages });
} else {
  await sent();
  noted("at the server");
  await read();
  noted("read back");
}
await fetch("/done", { method: "POST", body: JSON.stringify(took) });
`;

const screens = `${rendered}
const { screens: account } = await (await fetch("/task")).json();
const from = performance.now();
await render(account);
await until(() => all("tr[data-record]").length > 0);
await frames(1);
took["first rows"] = performance.now() - from;
const grid = document.querySelector("[role=grid]");
took.total = Number(grid.getAttribute("aria-rowcount")) - 1;
await until(() => all(".tag-button").length > 0);
took["first rows and tags"] = performance.now() - from;
const quiet = 600;
const settled = async (work) => {
  await new Promise((done) => setTimeout(done, quiet));
  let last = null;
  const watching = new MutationObserver(() => {
    last = performance.now();
  });
  watching.observe(grid, { subtree: true, childList: true, attributes: true, characterData: true });
  const began = performance.now();
  work();
  while (last === null || performance.now() - last < quiet) {
    if (performance.now() - began > 20_000) {
      throw new Error("the list did not change");
    }
    await new Promise((done) => setTimeout(done, 20));
  }
  watching.disconnect();
  return last - began;
};
const search = document.querySelector(".search input");
const type = (text) => typeInto(search, text);
const keys = [];
for (const word of ["protein", "river"]) {
  for (let at = 1; at <= word.length; at += 1) {
    keys.push(await settled(() => type(word.slice(0, at))));
  }
  keys.push(await settled(() => type("")));
}
took["a key in the search, median"] = keys.toSorted((a, b) => a - b)[keys.length >> 1];
took["a key in the search, slowest"] = Math.max(...keys);
took["a word typed at 100 ms for each key"] = await (async () => {
  let ended = 0;
  let began = 0;
  const whole = await settled(() => {
    began = performance.now();
    [..."coastal"].forEach((_, at) => setTimeout(() => {
      type("coastal".slice(0, at + 1));
      ended = performance.now();
    }, at * 100));
  });
  return whole - (ended - began);
})();
await settled(() => type(""));
const head = (name) => all("th button").find(({ textContent }) => textContent.startsWith(name));
for (const name of ["Year", "Creator", "Added", "Title"]) {
  took["order by " + name] = await settled(() => head(name).click());
}
took["turned round"] = await settled(() => head("Title").click());
await new Promise((done) => setTimeout(done, quiet));
const row = all("tr[data-record]")[3];
const title = row.querySelector("bdi").textContent;
const clicked = performance.now();
row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
await until(() => document.querySelector(".pane textarea")?.value === title);
await frames(1);
took["the entry of a row"] = performance.now() - clicked;
const shelf = document.querySelector("[role=treeitem]");
took["a collection"] = await settled(() => shelf.click());
took["back to all items"] = await settled(() => document.querySelector(".side button").click());
took["a tag"] = await settled(() => all(".tag-button")[0].click());
await settled(() => all(".tag-button")[0].click());
const scroll = async (step, many) => {
  let longest = 0;
  let empty = 0;
  let last = await new Promise(requestAnimationFrame);
  for (let frame = 0; frame < many; frame += 1) {
    grid.scrollTop += step;
    const now = await new Promise(requestAnimationFrame);
    longest = Math.max(longest, now - last);
    last = now;
    const { left, top, height } = grid.getBoundingClientRect();
    const hit = document.elementFromPoint(left + 40, top + height / 2);
    empty += hit?.closest("tr[data-record]") ? 0 : 1;
  }
  return { longest, empty };
};
grid.scrollTop = 0;
await frames(30);
const slow = await scroll(60, 300);
took["scrolling 2 rows for each frame, longest frame"] = slow.longest;
took["scrolling 2 rows for each frame, frames without rows"] = slow.empty;
const fast = await scroll(280, 300);
took["scrolling 10 rows for each frame, longest frame"] = fast.longest;
took["scrolling 10 rows for each frame, frames without rows"] = fast.empty;
took["a jump to the middle"] = await settled(() => {
  grid.scrollTop = grid.scrollHeight / 2;
});
await fetch("/done", { method: "POST", body: JSON.stringify(took) });
`;

async function buildPage(folder: string, source: string): Promise<void> {
  const entry = "virtual:load";
  await build({
    root: join(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "warn",
    plugins: [
      {
        name: "load",
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? source : null),
      },
    ],
    build: {
      outDir: folder,
      emptyOutDir: true,
      target: "esnext",
      modulePreload: false,
      rollupOptions: {
        input: entry,
        output: { entryFileNames: "page.js", assetFileNames: "assets/[name][extname]" },
      },
      assetsInlineLimit: 0,
    },
    worker: { format: "es" },
  });
  const styles = readdirSync(join(folder, "assets")).find((name) => name.endsWith(".css")) ?? "";
  writeFileSync(
    join(folder, "index.html"),
    `<!doctype html><title>load</title><link rel="stylesheet" href="/assets/${styles}">
     <div id="root"></div><script type="module" src="/page.js"></script>`,
  );
}

const contentTypes: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

type Took = Record<string, number>;

interface Desk {
  task(response: ServerResponse): void;
  ready(): void;
  done(took: Took): void;
}

const sent = { requests: 0, commands: 0, pages: 0, ms: 0, isHeld: false };

async function textOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) {
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}

async function serve(folder: string, { head, pages }: ReturnType<typeof feedOf>, desk: Desk) {
  const libraries: Libraries = {
    build: "0123456789abcdef",
    epoch,
    account,
    libraries: [
      {
        id: home,
        kind: "personal",
        group: null,
        role: "owner",
        head: head as Libraries["libraries"][number]["head"],
        write: true,
        files: true,
        write_files: true,
      },
    ],
  };
  const applied: string[] = [];
  const outcomes = new Map<string, Outcome>();
  let last: { readonly record: string; readonly cell: string } | null = null;
  const take = (text: string) => {
    const from = performance.now();
    const { commands }: CommandBatch = JSON.parse(text);
    const decided = commands.map((command) => {
      const known = outcomes.get(command.id);
      if (known !== undefined) {
        return known;
      }
      if (command.type !== "item.retag") {
        throw new Error(`the program takes no ${command.type}`);
      }
      const { id, item: record, tag, to } = command;
      const number = head + applied.length + 1;
      const cells = { [`tag:${tag}`]: false, [`tag:${to}`]: true };
      last = { record, cell: `tag:${to}` };
      applied.push(JSON.stringify({ number, command: id, account, record, kind: "item", cells }));
      const outcome = { id, result: "applied", number, version: id } as Outcome;
      outcomes.set(id, outcome);
      return outcome;
    });
    sent.requests += 1;
    sent.commands += commands.length;
    sent.ms += performance.now() - from;
    return JSON.stringify({ epoch, outcomes: decided });
  };
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://load");
    const after = Number(searchParams.get("after"));
    const changes = pages.get(after);
    const isLate = pathname === `/v1/libraries/${home}/changes` && after >= head;
    if (pathname === "/task") {
      desk.task(response);
    } else if (pathname === "/ready") {
      desk.ready();
      response.end();
    } else if (pathname === "/last") {
      response.setHeader("Content-Type", "application/json").end(JSON.stringify(last));
    } else if (pathname === `/v1/libraries/${home}/commands` && sent.isHeld) {
      response.writeHead(503).end();
    } else if (pathname === `/v1/libraries/${home}/commands`) {
      response.setHeader("Content-Type", "application/json").end(take(await textOf(request)));
    } else if (isLate && applied.length > 0) {
      const late = applied.slice(after - head, after - head + 1000);
      sent.pages += late.length > 0 ? 1 : 0;
      response
        .setHeader("Content-Type", "application/json")
        .end(
          `{"epoch":"${epoch}","after":${after},"through":${after + late.length},"head":${head + applied.length},"changes":[${late.join(",")}]}`,
        );
    } else if (pathname === "/done") {
      desk.done(JSON.parse(await textOf(request)));
      response.end();
    } else if (pathname === "/v1/libraries") {
      const now = (head + applied.length) as Libraries["libraries"][number]["head"];
      const listed = libraries.libraries.map((library) => ({ ...library, head: now }));
      response
        .setHeader("Content-Type", "application/json")
        .end(JSON.stringify({ ...libraries, libraries: listed }));
    } else if (pathname === `/v1/libraries/${home}/changes` && changes !== undefined) {
      response
        .setHeader("Content-Type", "application/json")
        .setHeader("Content-Encoding", "gzip")
        .end(changes);
    } else {
      const name = pathname === "/" ? "/index.html" : pathname;
      try {
        const file = readFileSync(join(folder, name));
        response.setHeader("Content-Type", contentTypes[extname(name)] ?? "text/plain").end(file);
      } catch {
        response.writeHead(404).end();
      }
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const list: ListQuestion = {
  ask: "list",
  library: home,
  scope: "all",
  tags: [],
  match: "",
  sort: "title",
  down: false,
  from: 0,
  to: 60,
};
const questions = (rare: string): Record<string, Question> => ({
  list,
  "order by year": { ...list, sort: "year" },
  "order by creators": { ...list, sort: "creators" },
  "search for one letter": { ...list, match: "p" },
  "search for a common word": { ...list, match: "protein" },
  "search for a rare word": { ...list, match: rare },
  "search for two words": { ...list, match: "coastal memory" },
  unfiled: { ...list, scope: "unfiled" },
  tags: { ask: "tags", library: home, scope: "all" },
});
const limits: Record<string, number> = {
  "first load, s": 180,
  "open and list, ms": 1000,
  "memory added, MB": 1000,
  "stored, MB": 2000,
  "start without the box, s": 30,
};

const settled = 5000;
const flags = {
  firefox: (profile: string) => [
    "-no-remote",
    "-headless",
    "-width=1440",
    "-height=900",
    "-profile",
    profile,
  ],
  chromium: (profile: string) => [
    "--headless",
    "--no-sandbox",
    "--no-first-run",
    "--window-size=1440,900",
    `--user-data-dir=${profile}`,
  ],
};
type Browser = keyof typeof flags;

const preferences = {
  "dom.storageManager.prompt.testing": true,
  "dom.storageManager.prompt.testing.allow": true,
  "browser.shell.checkDefaultBrowser": false,
  "datareporting.policy.dataSubmissionEnabled": false,
};

async function visit(
  binary: string,
  options: readonly string[],
  origin: string,
  task: Task,
  sampled = 1000,
) {
  const asked = Promise.withResolvers<ServerResponse>();
  const done = Promise.withResolvers<Took>();
  desk.task = asked.resolve;
  desk.done = done.resolve;
  const child = spawn(binary, [...options, origin], { stdio: "ignore" });
  const ended = new Promise<never>((_, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      reject(new Error(`the browser ended with ${code ?? signal}`));
    });
  });
  try {
    const response = await Promise.race([asked.promise, ended]);
    await new Promise((resolve) => setTimeout(resolve, settled));
    let before = megabytesBelow(process.pid);
    let peak = before;
    desk.ready = () => {
      before = megabytesBelow(process.pid);
      peak = before;
    };
    const watching = setInterval(() => {
      peak = Math.max(peak, megabytesBelow(process.pid));
    }, sampled);
    response.setHeader("Content-Type", "application/json").end(JSON.stringify(task));
    try {
      return { took: await Promise.race([done.promise, ended]), added: peak - before };
    } finally {
      clearInterval(watching);
    }
  } finally {
    child.kill();
    await ended.catch(() => {});
  }
}

const tokens = (remember: boolean) =>
  ({
    accessToken: "access",
    accessTokenExpiresIn: 86_400,
    refreshToken: "refresh",
    refreshTokenExpiresIn: 86_400,
    remember,
  }) as Tokens;

function profileFor(): string {
  const profile = mkdtempSync(join(tmpdir(), "load-profile-"));
  writeFileSync(
    join(profile, "user.js"),
    Object.entries(preferences)
      .map(([name, value]) => `user_pref("${name}", ${value});\n`)
      .join(""),
  );
  return profile;
}

async function* screensMeasured(
  binary: string,
  browser: Browser,
  origin: string,
  items: number,
  runs: number,
): AsyncGenerator<Took> {
  const profile = profileFor();
  const options = flags[browser](profile);
  try {
    await visit(binary, options, origin, { load: tokens(true) });
    await buildPage(folder, screens);
    for (let left = runs; left > 0; left -= 1) {
      const { total, ...took } = (await visit(binary, options, origin, { screens: home })).took;
      if (total !== items) {
        throw new Error(`the list has ${total} of ${items} items: ${JSON.stringify(took)}`);
      }
      yield took;
    }
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function renamesMeasured(
  binary: string,
  browser: Browser,
  origin: string,
  tagged: number,
  runs: number,
): Promise<Took[]> {
  const profile = profileFor();
  const options = flags[browser](profile);
  try {
    await visit(binary, options, origin, { load: tokens(true) });
    await buildPage(folder, renames);
    const nameOf = (run: number) => (run === 0 ? renamed : `${renamed} ${run}`);
    const visited = (run: number, isHeld: boolean) => {
      const names = { words: renamed, from: nameOf(run - 1), to: nameOf(run) };
      const rename = { ...names, items: tagged, isHeld };
      return visit(binary, options, origin, { open: home, rename }, 250);
    };
    const timed: Took[] = [];
    for (let run = 1; run <= runs; run += 1) {
      const before = { ...sent };
      const { took, added } = await visited(run, false);
      const commands = sent.commands - before.commands;
      if (commands !== tagged) {
        throw new Error(
          `${tagged} items are renamed with ${commands} commands: ${JSON.stringify(took)}`,
        );
      }
      timed.push({
        "the dialog knows the items of the tag, ms from F2": took["known"] ?? Number.NaN,
        "the first step is stored, ms": took["first stored"] ?? Number.NaN,
        "the sidebar shows the new name, ms": took["first shown"] ?? Number.NaN,
        "the edits are stored on the device, ms": took["stored on the device"] ?? Number.NaN,
        "the dialog closes, ms": took["dialog closed"] ?? Number.NaN,
        "the sidebar shows only the new name, ms": took["on the screen"] ?? Number.NaN,
        "the server has every command, s": (took["at the server"] ?? Number.NaN) / 1000,
        "the device has read its changes back, s": (took["read back"] ?? Number.NaN) / 1000,
        "requests for commands": sent.requests - before.requests,
        "of it in this program, ms": sent.ms - before.ms,
        "pages of changes read back": sent.pages - before.pages,
        "memory added from F2 until the end of the rename, MB": added,
      });
      console.log(JSON.stringify(timed.at(-1)));
    }
    sent.isHeld = true;
    const { took } = await visited(runs + 1, true);
    if (took["edits"] !== tagged) {
      throw new Error(`${took["edits"]} edits wait after ${tagged} items are renamed`);
    }
    return timed.map((one) => ({
      ...one,
      "edits that wait without a connection": took["edits"] ?? Number.NaN,
      "text of their commands, kB": (took["commands"] ?? Number.NaN) / 1000,
      "pages that their rows take in the local database, kB": (took["pages"] ?? Number.NaN) / 1000,
    }));
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function measured(binary: string, browser: Browser, origin: string, items: number) {
  const profile = profileFor();
  const options = flags[browser](profile);
  try {
    if (given["without-box"]) {
      const { took, added } = await visit(binary, options, origin, { load: tokens(false), list });
      const { "first load": loaded = Number.NaN, list: listed = Number.NaN, total, stored } = took;
      if (total !== items || stored !== 0) {
        throw new Error(`the list has ${total} of ${items} items, and ${stored} bytes are stored`);
      }
      return {
        "start without the box, s": (loaded + listed) / 1000,
        "of it the list, ms": listed,
        "memory added, MB": added,
      } satisfies Took;
    }
    const first = await visit(binary, options, origin, { load: tokens(true) });
    const second = await visit(binary, options, origin, { open: home, ask: questions(feed.rare) });
    const { "first load": loaded = Number.NaN, stored = Number.NaN } = first.took;
    const { total, "open and list": opened = Number.NaN, ...others } = second.took;
    if (total !== items) {
      throw new Error(`the list has ${total} of ${items} items`);
    }
    return {
      "first load, s": loaded / 1000,
      "open and list, ms": opened,
      "memory added, MB": first.added,
      "stored, MB": stored / 1e6,
      ...Object.fromEntries(
        Object.entries(others).map(([name, took]) => [
          name.endsWith(" rows") ? name : `${name}, ms`,
          took,
        ]),
      ),
    } satisfies Took;
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "firefox" },
    runs: { type: "string", default: "10" },
    items: { type: "string", default: "100000" },
    "without-box": { type: "boolean", default: false },
    screens: { type: "boolean", default: false },
    rename: { type: "string" },
    binary: { type: "string" },
  },
});
const browser = given.browser === "chromium" ? "chromium" : "firefox";
const items = Number(given.items);
const tagged = Number(given.rename ?? 0);
if (tagged > items) {
  throw new Error(`--rename=${tagged} names more items than --items=${items} makes`);
}

async function shipped(): Promise<string> {
  const driver = process.env["PLAYWRIGHT_DRIVER"];
  if (driver === undefined) {
    throw new Error("PLAYWRIGHT_DRIVER is not set, and --binary names no browser");
  }
  const { default: playwright }: { default: Record<Browser, { executablePath(): string }> } =
    await import(join(driver, "index.mjs"));
  return playwright[browser].executablePath();
}
const binary = given.binary ?? (await shipped());
const folder = mkdtempSync(join(tmpdir(), "load-"));
await buildPage(folder, page);
const feed = feedOf(items, tagged);
console.log(
  `${items} items, ${feed.head} entries, ${feed.cells} cells, ${feed.pages.size - 1} pages`,
);
const desk: Desk = { task: () => {}, ready: () => {}, done: () => {} };
const { server, origin } = await serve(folder, feed, desk);
const runs: Took[] = [];
try {
  if (given.screens) {
    const all = screensMeasured(binary, browser, origin, items, Number(given.runs));
    for await (const took of all) {
      console.log(JSON.stringify(took));
      runs.push(took);
    }
  }
  if (tagged > 0) {
    runs.push(...(await renamesMeasured(binary, browser, origin, tagged, Number(given.runs))));
  }
  for (let left = given.screens || tagged > 0 ? 0 : Number(given.runs); left > 0; left -= 1) {
    const took = await measured(binary, browser, origin, items);
    console.log(JSON.stringify(took));
    runs.push(took);
  }
} finally {
  server.close();
  await rm(folder, { recursive: true, force: true });
}
for (const name of Object.keys(runs[0] ?? {})) {
  const line = figure(
    name,
    runs.map((run) => run[name] ?? Number.NaN),
    limits[name],
  );
  console.log(line);
  if (line.includes("OVER")) {
    process.exitCode = 1;
  }
}
