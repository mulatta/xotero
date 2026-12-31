import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Command, CommandBatch, LibraryId, Outcomes, Page } from "../src/api/generated.ts";
import type { Exchanged } from "./check.ts";

export type Chance = () => number;

export function chances(...seeds: number[]): Chance {
  let state = 0x9e3779b9;
  for (const seed of seeds) {
    state = Math.imul(state ^ (seed + 0x7f4a7c15), 0x85ebca6b) >>> 0;
  }
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

const kinds = {
  "drop the request": 0.04,
  "drop the answer": 0.04,
  "send twice": 0.1,
  "delay the request": 0.05,
  "delay the answer": 0.1,
  "500 before": 0.03,
  "500 after": 0.02,
  "503": 0.03,
  "413": 0.02,
};
type Kind = keyof typeof kinds;
const cutPages = 0.5;
export const ILL_APPLIES = 2;

const readable = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Date, ETag, Retry-After, Total-Results, WWW-Authenticate",
  "Content-Type": "text/plain",
};
const perHop = new Set(["connection", "content-encoding", "content-length", "transfer-encoding"]);

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

export type Rebase = (library: LibraryId, commands: Command[]) => Promise<Command[]>;

export interface Options {
  devices: readonly string[];
  upstream: string;
  chance: Chance;
  rebase: Rebase | null;
  note(what: string): void;
}

export interface Proxy {
  readonly wire: Exchanged[];
  readonly counts: Record<string, number>;
  readonly open: number;
  faults: boolean;
  origin(device: string): string;
  offline(device: string, ms: number): void;
  ill(device: string, ms: number): void;
  slow(device: string, pages: number): void;
  tooOld(device: string, old: boolean): void;
  hold(device: string, held: boolean): void;
  close(): void;
}

export async function listen(handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await new Promise((ready) => server.once("listening", ready));
  return server;
}

export const originOf = (server: http.Server) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

export function closeServer(server: http.Server): void {
  server.close();
  server.closeAllConnections();
}

export async function openProxy(options: Options): Promise<Proxy> {
  const { devices, upstream, chance, rebase, note } = options;
  const wire: Exchanged[] = [];
  const counts: Record<string, number> = {};
  const offline = new Map<string, number>();
  const ill = new Map<string, number>();
  const illApplied = new Map<string, number>();
  const slow = new Map<string, number>();
  const old = new Set<string>();
  const held = new Set<string>();
  const servers = new Map<string, http.Server>();
  const count = (what: string) => {
    counts[what] = (counts[what] ?? 0) + 1;
  };

  async function forward(
    device: string,
    { method = "GET", url = "/", headers }: http.IncomingMessage,
    body: Buffer<ArrayBuffer>,
  ): Promise<Answer> {
    const library = /^\/v1\/libraries\/([^/]+)\/commands$/.exec(url)?.[1] as LibraryId | undefined;
    const batch = library && method === "POST" ? (JSON.parse(String(body)) as CommandBatch) : null;
    const exchanged: Exchanged | null = batch && {
      device,
      epoch: batch.epoch,
      commands: batch.commands,
      outcomes: null,
    };
    if (exchanged !== null) {
      wire.push(exchanged);
    }
    const passed = Object.entries(headers).filter(([name]) => !perHop.has(name) && name !== "host");
    try {
      const rebased =
        library !== undefined && batch !== null && rebase !== null
          ? JSON.stringify({ ...batch, commands: await rebase(library, batch.commands) })
          : body;
      const response = await fetch(upstream + url, {
        method,
        headers: passed.map(([name, value]) => [name, String(value)]),
        ...(body.length > 0 ? { body: rebased } : {}),
      });
      const answer = Buffer.from(await response.arrayBuffer());
      if (/\/files\/[^/]+\/text/.test(url) && method === "PUT") {
        count(`the text of a file got ${response.status}`);
      }
      if (exchanged !== null && response.status === 200) {
        exchanged.outcomes = (JSON.parse(String(answer)) as Outcomes).outcomes;
      }
      return {
        status: response.status,
        headers: Object.fromEntries([...response.headers].filter(([name]) => !perHop.has(name))),
        body: answer,
      };
    } catch {
      count("the server was away");
      return { status: 502, headers: readable, body: "" };
    }
  }

  function cut(answer: Answer): Answer {
    const page = JSON.parse(String(answer.body)) as Page;
    if (page.through - page.after < 2 || chance() >= cutPages) {
      return answer;
    }
    count("cut a page");
    const through = page.after + 1 + Math.floor(chance() * (page.through - page.after - 1));
    const changes = page.changes.filter(({ number }) => number <= through);
    return { ...answer, body: JSON.stringify({ ...page, through, changes }) };
  }

  function choose(commands: number): Kind | null {
    let at = chance();
    for (const [kind, share] of Object.entries(kinds) as [Kind, number][]) {
      if (at < share) {
        const fits = commands > (kind === "413" ? 1 : kind === "send twice" ? 0 : -1);
        return fits ? kind : null;
      }
      at -= share;
    }
    return null;
  }

  async function answerOf(
    device: string,
    request: http.IncomingMessage,
    body: Buffer<ArrayBuffer>,
  ): Promise<Answer | null> {
    const pass = () => forward(device, request, body);
    const { method, url = "/", headers } = request;
    const isIll = (ill.get(device) ?? 0) > Date.now();
    if (method === "OPTIONS" && (isIll || old.has(device))) {
      const allowed = {
        "Access-Control-Allow-Methods": "GET, POST, PUT",
        "Access-Control-Allow-Headers": headers["access-control-request-headers"] ?? "",
      };
      return { status: 204, headers: { ...readable, ...allowed }, body: "" };
    }
    if (method === "OPTIONS" || !url.startsWith("/v1/libraries")) {
      return pass();
    }
    if ((offline.get(device) ?? 0) > Date.now()) {
      count("offline");
      return null;
    }
    if (old.has(device)) {
      count("426");
      const typed = { ...readable, "Content-Type": "application/json" };
      return { status: 426, headers: typed, body: '{"code":"client_too_old","lowest":2}' };
    }
    const isBatch = method === "POST" && /\/commands$/.test(url);
    if (method === "POST" && isIll) {
      count("500 from an ill server");
      if (isBatch) {
        count("500 to commands from an ill server");
      }
      const applied = illApplied.get(device) ?? 0;
      const isAlone = isBatch && (JSON.parse(String(body)) as CommandBatch).commands.length === 1;
      if ((!isBatch || (isAlone && applied < ILL_APPLIES)) && chance() < 0.5) {
        if (isBatch) {
          count("an ill server applied a command");
          illApplied.set(device, applied + 1);
        }
        await pass();
      }
      return { status: 500, headers: readable, body: "" };
    }
    if (isBatch && held.has(device)) {
      count("commands held back");
      return { status: 503, headers: { ...readable, "Retry-After": "1" }, body: "" };
    }
    const slowPages = slow.get(device) ?? 0;
    if (url.includes("/changes?") && slowPages > 0) {
      count("a slow first page");
      slow.set(device, slowPages - 1);
      await sleep(3000);
    }
    if (!proxy.faults) {
      return pass();
    }
    const isPage = /\/changes\?/.test(url);
    const later = async () => {
      const answer = await pass();
      return isPage && answer.status === 200 ? cut(answer) : answer;
    };
    const kind = choose(
      isBatch
        ? (JSON.parse(String(body)) as CommandBatch).commands.length
        : method === "GET"
          ? 0
          : 1,
    );
    if (kind === null) {
      return later();
    }
    count(kind);
    const amount = chance();
    switch (kind) {
      case "drop the request":
        return null;
      case "drop the answer":
        await pass();
        return null;
      case "send twice": {
        const first = pass();
        const second = sleep(chance() * 3000).then(pass);
        return amount < 0.7 ? first : second;
      }
      case "delay the request":
        await sleep(200 + amount * 3800);
        return later();
      case "delay the answer": {
        const answer = await later();
        await sleep(100 + amount * 3900);
        return answer;
      }
      case "500 before":
        return { status: 500, headers: readable, body: "" };
      case "500 after":
        await pass();
        return { status: 500, headers: readable, body: "" };
      case "503":
        return { status: 503, headers: { ...readable, "Retry-After": "1" }, body: "" };
      case "413":
        return { status: 413, headers: readable, body: "" };
    }
  }

  let open = 0;
  async function handle(
    device: string,
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    open += 1;
    let answer: Answer | null;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      answer = await answerOf(device, request, Buffer.concat(chunks));
    } finally {
      open -= 1;
    }
    const what = request.url?.replace(/^\/v1\/(libraries\/[^/]+\/)?/, "");
    note(`${device} ${request.method} ${what} ${answer?.status ?? "dropped"}`);
    if (answer === null) {
      request.socket.destroy();
      return;
    }
    response.writeHead(answer.status, answer.headers);
    response.end(answer.body);
  }

  const proxy: Proxy = {
    wire,
    counts,
    get open() {
      return open;
    },
    faults: false,
    origin: (device) => {
      const server = servers.get(device);
      if (server === undefined) {
        throw new Error(`no device ${device}`);
      }
      return originOf(server);
    },
    offline: (device, ms) => {
      offline.set(device, Date.now() + ms);
    },
    slow: (device, pages) => {
      slow.set(device, pages);
    },
    ill: (device, ms) => {
      ill.set(device, Date.now() + ms);
    },
    tooOld: (device, isOld) => {
      if (isOld) {
        old.add(device);
      } else {
        old.delete(device);
      }
    },
    hold: (device, isHeld) => {
      if (isHeld) {
        held.add(device);
      } else {
        held.delete(device);
      }
    },
    close: () => {
      for (const server of servers.values()) {
        closeServer(server);
      }
    },
  };
  for (const device of devices) {
    const server = await listen((request, response) => {
      handle(device, request, response).catch(() => request.socket.destroy());
    });
    servers.set(device, server);
  }
  return proxy;
}

const types: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
};
const policy =
  "default-src 'none'; img-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' http://127.0.0.1:*";

const daysAhead = 3;
const aheadClock = `if (!globalThis.clockIsAhead) {
  globalThis.clockIsAhead = true;
  const Real = Date;
  const now = () => Real.now() + ${daysAhead * 24 * 60 * 60 * 1000};
  globalThis.Date = class extends Real {
    constructor(...given) {
      super(...(given.length === 0 ? [now()] : given));
    }
    static now = now;
  };
}
`;

const traced = `if ("importScripts" in globalThis && !globalThis.isTraced) {
  globalThis.isTraced = true;
  const { fetch } = globalThis;
  const { error } = console;
  const channel = new BroadcastChannel("trial");
  globalThis.fetch = (url, ...rest) => {
    if (!String(url).startsWith(location.origin)) {
      channel.postMessage(performance.timeOrigin + performance.now());
    }
    return fetch(url, ...rest);
  };
  console.error = (...said) => error.call(console, said.map(String).join(" "));
}
`;

export interface Files {
  origin: string;
  close(): void;
}

export async function openFiles(folder: string, ...servers: string[]): Promise<Files> {
  const allowed = [policy, ...servers].join(" ");
  const server = await listen((request, response) => {
    const path = normalize(new URL(request.url ?? "/", "http://files").pathname);
    const ahead = path.startsWith("/ahead/");
    const name = ahead ? path.slice("/ahead".length) : path;
    readFile(join(folder, name === "/" ? "index.html" : name)).then(
      (file) => {
        const type = types[extname(name)] ?? "text/html";
        response.writeHead(200, { "Content-Type": type, "Content-Security-Policy": allowed });
        const before = type === "text/javascript" ? traced + (ahead ? aheadClock : "") : "";
        response.end(before === "" ? file : before + file);
      },
      () => response.writeHead(404).end(),
    );
  });
  return { origin: originOf(server), close: () => closeServer(server) };
}
