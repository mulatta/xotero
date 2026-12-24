import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { extname, join } from "node:path";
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
  readonly #tls: https.ServerOptions;
  #server: https.Server | null = null;
  folder: string;
  old: string | null = null;
  index: string | null = null;
  missing: RegExp | null = null;
  settings: ((api: string) => string) | null = (api) => JSON.stringify({ api });
  policy: (policy: string) => string | null = (policy) => policy;

  constructor(address: string, folder: string, addresses: Addresses, tls: https.ServerOptions) {
    this.origin = `https://${address}`;
    this.folder = folder;
    this.addresses = addresses;
    this.#tls = tls;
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
    const server = https.createServer(this.#tls, ({ url = "/", headers }, response) => {
      const path = new URL(url, this.origin).pathname;
      this.asked.push(path);
      if (headers.referer !== undefined) {
        this.referrers.push(headers.referer);
      }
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
      response.end(body);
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

interface Hold {
  readonly what: RegExp;
  readonly caught: () => void;
  readonly released: Promise<void>;
}

export class Way {
  readonly origin: string;
  readonly asked: string[] = [];
  readonly #upstream: string;
  #server: http.Server | null = null;
  #hold: Hold | null = null;
  cut: RegExp | null = null;
  lowest = 1;

  constructor(address: string, upstream: string) {
    this.origin = `http://${address}`;
    this.#upstream = upstream;
  }

  hold(what: RegExp): { caught: Promise<void>; release: () => void } {
    const [caught, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    this.#hold = { what, caught: caught.resolve, released: released.promise };
    return { caught: caught.promise, release: released.resolve };
  }

  async #pass(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const { method = "GET", url = "/", headers } = request;
    const what = `${method} ${url.split("?")[0]}`;
    this.asked.push(what);
    if (this.cut?.test(what)) {
      request.socket.destroy();
      return;
    }
    const hold = this.#hold;
    if (hold?.what.test(what)) {
      this.#hold = null;
      hold.caught();
      await hold.released;
    }
    if (method !== "OPTIONS" && Number(headers["xotero-client"] ?? 99) < this.lowest) {
      response.writeHead(426, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json",
      });
      response.end(JSON.stringify({ code: "client_too_old", lowest: this.lowest }));
      return;
    }
    const passed = http.request(this.#upstream + url, { method, headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    passed.once("error", () => request.socket.destroy());
    request.pipe(passed);
  }

  async start(): Promise<void> {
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
