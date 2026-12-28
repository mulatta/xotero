import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { extname, join } from "node:path";
import { text } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { build, type Plugin } from "vite";
import headers from "../headers.json" with { type: "json" };
import { closeServer } from "./proxy.ts";

const types: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
};

export async function buildClient(
  outDir: string,
  plugins: () => Plugin[] = () => [],
): Promise<void> {
  await build({
    configFile: join(import.meta.dirname, "../vite.config.ts"),
    logLevel: "warn",
    plugins: plugins(),
    worker: { plugins },
    build: { outDir, emptyOutDir: true },
  });
}

interface Held {
  readonly what: RegExp;
  readonly caught: () => void;
  readonly released: Promise<void>;
}

class Gate {
  #held: Held | null = null;

  hold(what: RegExp): { caught: Promise<void>; release: () => void } {
    const [caught, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    this.#held = { what, caught: caught.resolve, released: released.promise };
    return { caught: caught.promise, release: released.resolve };
  }

  async pass(what: string): Promise<void> {
    const held = this.#held;
    if (held?.what.test(what)) {
      this.#held = null;
      held.caught();
      await held.released;
    }
  }
}

function asks(): void {
  onmessage = async ({ data: address }) => {
    for (let n = 0; n < 200; n += 1) {
      fetch(address, { mode: "no-cors" }).catch(() => {});
      await new Promise((done) => setTimeout(done, 2));
    }
  };
}

export interface Addresses {
  api: string;
  bucket: string;
}

const filled = (text: string, addresses: Addresses) =>
  text.replaceAll(/\{(api|bucket)\}/g, (_, name: keyof Addresses) => addresses[name]);

function headersOf(path: string, addresses: Addresses): Record<string, string> {
  const found: Record<string, string> = { ...headers.everywhere };
  for (const [prefix, more] of Object.entries(headers.below)) {
    if (path.startsWith(prefix)) {
      Object.assign(found, more);
    }
  }
  return Object.fromEntries(
    Object.entries(found).map(([name, value]) => [name, filled(value, addresses)]),
  );
}

export class Site {
  readonly origin: string;
  readonly asked: string[] = [];
  readonly referrers: string[] = [];
  sent = 0;
  readonly addresses: Addresses;
  readonly #gate = new Gate();
  readonly #tls: https.ServerOptions;
  #server: https.Server | null = null;
  folder: string;
  old: string | null = null;
  index: string | null = null;
  missing: RegExp | null = null;
  slow: (path: string) => Promise<void> | null = () => null;
  settings: ((api: string) => string) | null = (api) => JSON.stringify({ api });
  policy: (policy: string) => string | null = (policy) => policy;

  constructor(address: string, folder: string, addresses: Addresses, tls: https.ServerOptions) {
    this.origin = `https://${address}`;
    this.folder = folder;
    this.addresses = addresses;
    this.#tls = tls;
  }

  hold(what: RegExp): { caught: Promise<void>; release: () => void } {
    return this.#gate.hold(what);
  }

  #find(path: string): { name: string; file: Buffer } | null {
    if (path === "/config.json") {
      const text = this.settings?.(this.addresses.api);
      return text === undefined ? null : { name: path, file: Buffer.from(text) };
    }
    if (this.missing?.test(path)) {
      return null;
    }
    if (path === "/text") {
      return { name: ".txt", file: Buffer.from("window.ran = ['a text']") };
    }
    if (path === "/asks.js") {
      return { name: path, file: Buffer.from(`(${asks})();`) };
    }
    if (path === "/blank") {
      return { name: ".html", file: Buffer.from("<!doctype html><title>blank</title>") };
    }
    const isOld = path === "/old/";
    const isIndex = path === "/";
    const name = isOld || isIndex ? "/index.html" : path;
    const own = isIndex ? [this.index ?? this.folder] : [this.folder, this.old];
    for (const folder of isOld ? [this.old] : own) {
      try {
        if (folder !== null) {
          return { name, file: readFileSync(join(folder, name)) };
        }
      } catch {}
    }
    return null;
  }

  async start(): Promise<void> {
    if (this.#server !== null) {
      return;
    }
    const server = https.createServer(this.#tls, async ({ url = "/", headers }, response) => {
      const path = new URL(url, this.origin).pathname;
      this.asked.push(path);
      if (headers.referer !== undefined) {
        this.referrers.push(headers.referer);
      }
      await this.#gate.pass(path);
      const found = this.#find(path);
      if (found === null) {
        response.writeHead(404).end();
        return;
      }
      const { "Content-Security-Policy": sent = "", ...others } = headersOf(path, this.addresses);
      const policy = this.policy(sent);
      response.writeHead(200, {
        ...others,
        ...(policy === null ? {} : { "Content-Security-Policy": policy }),
        "Content-Encoding": "gzip",
        "Content-Type": types[extname(found.name) || found.name] ?? "application/octet-stream",
        Vary: "Accept-Encoding",
      });
      const body = gzipSync(found.file);
      this.sent += body.length;
      void Promise.resolve(this.slow(path)).then(() => response.end(body));
    });
    const { hostname, port } = new URL(this.origin);
    server.listen(Number(port), hostname);
    await new Promise((ready) => server.once("listening", ready));
    this.#server = server;
  }

  stop(): void {
    if (this.#server !== null) {
      closeServer(this.#server);
      this.#server = null;
    }
  }
}

export class Way {
  readonly origin: string;
  readonly asked: string[] = [];
  readonly answers: string[] = [];
  readonly bodies: string[] = [];
  readonly #gate = new Gate();
  readonly #upstream: string;
  #server: http.Server | null = null;
  cut: RegExp | null = null;
  loses: RegExp | null = null;
  lowest = 1;
  refuses: { readonly what: RegExp; readonly status: number; readonly code?: string } | null = null;
  edits: { readonly what: RegExp; readonly edit: (answer: string) => string } | null = null;
  keeps: RegExp | null = null;

  constructor(address: string, upstream: string) {
    this.origin = `http://${address}`;
    this.#upstream = upstream;
  }

  hold(what: RegExp): { caught: Promise<void>; release: () => void } {
    return this.#gate.hold(what);
  }

  async #pass(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const { method = "GET", url = "/", headers } = request;
    const what = `${method} ${url.split("?")[0]}`;
    this.asked.push(what);
    response.once("close", () => {
      const isWhole = response.writableFinished;
      this.answers.push(`${what} ${isWhole ? response.statusCode : "cut"}`);
    });
    if (this.cut?.test(what)) {
      request.socket.destroy();
      return;
    }
    await this.#gate.pass(what);
    if (method !== "OPTIONS" && Number(headers["xotero-client"] ?? 99) < this.lowest) {
      response.writeHead(426, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json",
      });
      response.end(JSON.stringify({ code: "client_too_old", lowest: this.lowest }));
      return;
    }
    const { refuses } = this;
    if (method !== "OPTIONS" && refuses?.what.test(url)) {
      response.writeHead(refuses.status, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json",
      });
      response.end(refuses.code === undefined ? "" : JSON.stringify({ code: refuses.code }));
      return;
    }
    const edits = method === "GET" && this.edits?.what.test(url) ? this.edits : null;
    const sent = edits === null ? headers : { ...headers, "accept-encoding": "identity" };
    const passed = http.request(this.#upstream + url, { method, headers: sent }, (answer) => {
      if (this.loses?.test(what)) {
        answer.resume();
        request.socket.destroy();
        return;
      }
      const { "content-length": length, ...others } = answer.headers;
      response.writeHead(answer.statusCode ?? 502, edits === null ? answer.headers : others);
      if (edits === null) {
        answer.pipe(response);
      } else {
        void text(answer).then((whole) => response.end(edits.edit(whole)));
      }
    });
    passed.once("error", () => request.socket.destroy());
    if (this.keeps?.test(what)) {
      const parts: Buffer[] = [];
      request.on("data", (part: Buffer) => parts.push(part));
      request.once("end", () => this.bodies.push(Buffer.concat(parts).toString()));
    }
    request.pipe(passed);
  }

  async start(): Promise<void> {
    if (this.#server !== null) {
      return;
    }
    const server = http.createServer((request, response) => {
      this.#pass(request, response).catch(() => request.socket.destroy());
    });
    const { hostname, port } = new URL(this.origin);
    server.listen(Number(port), hostname);
    await new Promise((ready) => server.once("listening", ready));
    this.#server = server;
  }

  stop(): void {
    if (this.#server !== null) {
      closeServer(this.#server);
      this.#server = null;
    }
  }
}
