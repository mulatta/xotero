import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { extname, join, relative } from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import headers from "../../client/headers.json" with { type: "json" };

export interface Origins {
  readonly client: string;
  readonly api: string;
  readonly bucket: string;
}

const types: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

function filesOf(folder: string): Map<string, Buffer> {
  const entries = readdirSync(folder, { recursive: true, withFileTypes: true });
  return new Map(
    entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [`/${relative(folder, path)}`, readFileSync(path)]),
  );
}

export function clientSite(folder: string, { api, bucket }: Origins): http.Server {
  const files = filesOf(folder);
  files.set("/config.json", Buffer.from(JSON.stringify({ api })));
  const filled = (given: object) =>
    Object.entries(given).map(([name, value]: [string, string]) => [
      name,
      value.replace("{api}", api).replace("{bucket}", bucket),
    ]);
  return http.createServer(({ url = "/" }, response) => {
    const [asked = "/"] = url.split("?");
    const path = asked === "/" ? "/index.html" : asked;
    const file = files.get(path);
    const below = Object.entries(headers.below)
      .filter(([prefix]) => file !== undefined && path.startsWith(prefix))
      .flatMap(([, more]) => filled(more));
    response.writeHead(file === undefined ? 404 : 200, {
      ...Object.fromEntries([...filled(headers.everywhere), ...below]),
      "Content-Type": types[extname(path)] ?? "application/octet-stream",
    });
    response.end(file);
  });
}

const LOGIN = "/v1/auth/authorize";
const TOKEN = "/v1/auth/token";

const toServer = (fields: string) =>
  fields.replaceAll("redirect_uri=http%3A", "redirect_uri=https%3A");

// The server gives a session to HTTPS origins only. A browser trusts plain HTTP on 127.0.0.1 as well.
export function apiFront(upstream: string, { client, api }: Origins): http.Server {
  const toBrowser = (answer: string) =>
    [client, api].reduce(
      (text, origin) => text.replaceAll(origin.replace("http:", "https:"), origin),
      answer,
    );
  const pass = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const { method, url = "/", headers } = request;
    const path = url.split("?")[0];
    const isLogin = path === LOGIN;
    const fields = isLogin || path === TOKEN ? toServer(await text(request)) : null;
    const sent = http.request(new URL(upstream), {
      method,
      path: isLogin ? toServer(url) : url,
      headers: fields ? { ...headers, "content-length": Buffer.byteLength(fields) } : headers,
    });
    const answered = new Promise<http.IncomingMessage>((resolve, reject) => {
      sent.once("response", resolve).on("error", reject);
    });
    if (fields === null) {
      pipeline(request, sent).catch(() => {});
    } else {
      sent.end(fields);
    }
    const answer = await answered;
    if (!isLogin) {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      await pipeline(answer, response);
      return;
    }
    const page = toBrowser(await text(answer));
    delete answer.headers["transfer-encoding"];
    for (const [name, value] of Object.entries(answer.headers)) {
      response.setHeader(name, typeof value === "string" ? toBrowser(value) : (value ?? ""));
    }
    response.setHeader("content-length", Buffer.byteLength(page));
    response.writeHead(answer.statusCode ?? 502).end(page);
  };
  return http.createServer((request, response) => {
    pass(request, response).catch(() => {
      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(502).end();
      }
    });
  });
}
