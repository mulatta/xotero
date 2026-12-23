import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import type { Epoch, Libraries, LibraryId, Tokens } from "../src/api/generated.ts";
import type { Answer, ListQuestion, Question } from "../src/core/read.ts";

const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as unknown as Epoch;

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

function feedOf(items: number) {
  const entries: string[] = [];
  let cells = 0;
  const add = ({ record, kind }: Made, values: Record<string, unknown>, time?: string) => {
    const number = entries.length + 1;
    const command = `01a28dbf-63a8-74d9-8f1b-${number.toString(16).padStart(12, "0")}`;
    const account = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03";
    entries.push(JSON.stringify({ number, command, account, record, kind, time, cells: values }));
    cells += Object.values(values).filter((value) => value !== undefined).length;
  };
  for (const made of records(items)) {
    add(made, { ...made.cells, purged: false }, "2026-01-01T00:00:00Z");
    for (const member of made.members) {
      add(made, { [member]: true });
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
  return { head, cells, pages };
}

interface Loading {
  open(who: { tokens: Tokens } | { account: string }): Promise<void>;
  loaded(): Promise<void>;
  ask<Q extends Question>(question: Q): Promise<Answer<Q>>;
}

declare global {
  interface Window {
    loading: Loading;
  }
}

const page = `
import { open } from "/src/host/tab.ts";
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
window.loading = {
  open: async (who) => { client = await open(who, location.origin); },
  loaded: async () => {
    await until({ ask: "libraries" }, (rows) => rows.length > 0 && rows.every((row) => row.shown));
  },
  ask: (question) => until(question, () => true),
};
`;

async function buildPage(folder: string): Promise<void> {
  const entry = "virtual:load";
  await build({
    root: join(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "warn",
    plugins: [
      {
        name: "load",
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? page : null),
      },
    ],
    build: {
      outDir: folder,
      emptyOutDir: true,
      target: "esnext",
      modulePreload: false,
      rollupOptions: { input: entry, output: { entryFileNames: "page.js" } },
    },
    worker: { format: "es" },
  });
  writeFileSync(
    join(folder, "index.html"),
    '<!doctype html><title>load</title><script type="module" src="/page.js"></script>',
  );
}

const contentTypes: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
};

async function serve(folder: string, { head, pages }: ReturnType<typeof feedOf>) {
  const libraries: Libraries = {
    epoch,
    libraries: [
      {
        id: home,
        kind: "personal",
        group: null,
        head: head as Libraries["libraries"][number]["head"],
        write: true,
        files: true,
        write_files: true,
      },
    ],
  };
  const server = createServer(({ url = "/" }, response) => {
    const { pathname, searchParams } = new URL(url, "http://load");
    const changes = pages.get(Number(searchParams.get("after")));
    if (pathname === "/v1/libraries") {
      response.setHeader("Content-Type", "application/json").end(JSON.stringify(libraries));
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

function descendants(parent: number): number[] {
  const parents = readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return [
          [Number(pid), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])] as const,
        ];
      } catch {
        return [];
      }
    });
  const below = (pid: number): number[] =>
    parents.filter(([, of]) => of === pid).flatMap(([child]) => [child, ...below(child)]);
  return below(parent);
}

function browserMegabytes(): number {
  const kilobytes = descendants(process.pid).map((pid) => {
    try {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      return Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
    } catch {
      return 0;
    }
  });
  return (kilobytes.reduce((sum, one) => sum + one, 0) * 1024) / 1e6;
}

interface Tab {
  goto(url: string): Promise<unknown>;
  evaluate<R, A>(work: (given: A) => R, given: A): Promise<Awaited<R>>;
  waitForFunction(work: () => boolean): Promise<unknown>;
}
interface Context {
  newPage(): Promise<Tab>;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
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
const questions: Record<string, Question> = {
  "order by year": { ...list, sort: "year" },
  "order by creators": { ...list, sort: "creators" },
  search: { ...list, match: "protein" },
  unfiled: { ...list, scope: "unfiled" },
  tags: { ask: "tags", library: home, scope: "all" },
};
const limits: Record<string, number> = {
  "first load, s": 180,
  "open and list, ms": 1000,
  "memory added, MB": 1000,
  "stored, MB": 2000,
};

async function measured(launcher: Launcher, browser: string, origin: string, items: number) {
  const profile = mkdtempSync(join(tmpdir(), "load-profile-"));
  const start = async () => {
    const context = await launcher.launchPersistentContext(profile, {
      headless: true,
      args: browser === "chromium" ? ["--no-sandbox"] : [],
      firefoxUserPrefs: {
        "dom.storageManager.prompt.testing": true,
        "dom.storageManager.prompt.testing.allow": true,
      },
    });
    const tab = await context.newPage();
    await tab.goto(origin);
    await tab.waitForFunction(() => window.loading !== undefined);
    return { context, tab };
  };
  try {
    const first = await start();
    const before = browserMegabytes();
    let peak = before;
    const watching = setInterval(() => {
      peak = Math.max(peak, browserMegabytes());
    }, 1000);
    const tokens = {
      accessToken: "access",
      accessTokenExpiresIn: 86_400,
      refreshToken: "refresh",
      refreshTokenExpiresIn: 86_400,
      remember: true,
    } as Tokens;
    const load = await first.tab.evaluate(async (given) => {
      const from = performance.now();
      await window.loading.open({ tokens: given });
      await window.loading.loaded();
      return performance.now() - from;
    }, tokens);
    clearInterval(watching);
    const stored = await first.tab.evaluate(
      async () => (await navigator.storage.estimate()).usage ?? 0,
      null,
    );
    await first.context.close();

    const second = await start();
    const opened = await second.tab.evaluate(
      async ({ account, question }) => {
        const from = performance.now();
        await window.loading.open({ account });
        const { total } = await window.loading.ask(question);
        return { took: performance.now() - from, total };
      },
      { account: home, question: list },
    );
    if (opened.total !== items) {
      throw new Error(`the list has ${opened.total} of ${items} items`);
    }
    const took: Record<string, number> = {
      "first load, s": load / 1000,
      "open and list, ms": opened.took,
      "memory added, MB": peak - before,
      "stored, MB": stored / 1e6,
    };
    for (const [name, question] of Object.entries(questions)) {
      took[`${name}, ms`] = await second.tab.evaluate(async (asked) => {
        const from = performance.now();
        await window.loading.ask(asked);
        return performance.now() - from;
      }, question);
    }
    await second.context.close();
    return took;
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "firefox" },
    runs: { type: "string", default: "10" },
    items: { type: "string", default: "100000" },
  },
});
const driver = process.env["PLAYWRIGHT_DRIVER"];
if (driver === undefined) {
  throw new Error("PLAYWRIGHT_DRIVER is not set");
}
const browser = given.browser === "chromium" ? "chromium" : "firefox";
const items = Number(given.items);
const { default: playwright }: { default: Record<typeof browser, Launcher> } = await import(
  join(driver, "index.mjs")
);
const folder = mkdtempSync(join(tmpdir(), "load-"));
await buildPage(folder);
const feed = feedOf(items);
console.log(
  `${items} items, ${feed.head} entries, ${feed.cells} cells, ${feed.pages.size - 1} pages`,
);
const { server, origin } = await serve(folder, feed);
const runs: Record<string, number>[] = [];
try {
  for (let left = Number(given.runs); left > 0; left -= 1) {
    const took = await measured(playwright[browser], browser, origin, items);
    console.log(JSON.stringify(took));
    runs.push(took);
  }
} finally {
  server.close();
  await rm(folder, { recursive: true, force: true });
}
for (const name of Object.keys(runs[0] ?? {})) {
  const sorted = runs.map((run) => run[name] ?? Number.NaN).sort((a, b) => a - b);
  const [low, middle, high] = [0, sorted.length >> 1, sorted.length - 1].map((at) =>
    (sorted[at] ?? Number.NaN).toFixed(name.endsWith(" s") ? 1 : 0),
  );
  const limit = limits[name];
  const verdict =
    limit === undefined ? "" : Number(high) <= limit ? `, limit ${limit}` : `, OVER ${limit}`;
  console.log(`${name}: ${middle} (${low} to ${high})${verdict}`);
  if (verdict.includes("OVER")) {
    process.exitCode = 1;
  }
}
