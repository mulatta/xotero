import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import type { Chance } from "./proxy.ts";
import { closeServer, listen, originOf } from "./proxy.ts";

const kinds = {
  "drop a file": 0.05,
  "drop the answer to a file": 0.05,
  "refuse a file": 0.03,
  "503 of the bucket": 0.03,
};
type Kind = keyof typeof kinds;

export interface Keys {
  readonly access: string;
  readonly secret: string;
}

export interface Bucket {
  readonly origin: string;
  readonly counts: Record<string, number>;
  readonly posts: Map<string, number>;
  faults: boolean;
  meet: (
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ) => boolean | Promise<boolean>;
  close(): void;
}

const readable = { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain" };

// The bucket checks the signature of an address over the header Host, so the proxy passes it on.
function forward(
  upstream: URL,
  { method, url, headers }: http.IncomingMessage,
  body: Buffer,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = upstream;
    const request = http.request(
      { hostname, port, method, path: url, headers, agent: false },
      async (response) => {
        try {
          const parts: Buffer[] = [];
          for await (const part of response) {
            parts.push(part);
          }
          const { statusCode: status = 502, headers } = response;
          resolve({ status, headers, body: Buffer.concat(parts) });
        } catch (failure) {
          reject(failure);
        }
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

export async function openBucket(
  address: string,
  chance: Chance,
  note: (what: string) => void,
): Promise<Bucket> {
  const upstream = new URL(address);
  const counts: Record<string, number> = {};
  const posts = new Map<string, number>();
  const choose = (): Kind | null => {
    let at = chance();
    for (const [kind, share] of Object.entries(kinds) as [Kind, number][]) {
      if (at < share) {
        counts[kind] = (counts[kind] ?? 0) + 1;
        return kind;
      }
      at -= share;
    }
    return null;
  };

  async function handle(request: http.IncomingMessage, response: http.ServerResponse) {
    if (await bucket.meet(request, response)) {
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of request) {
      parts.push(part);
    }
    const body = Buffer.concat(parts);
    const isPost = request.method === "POST";
    const kind = bucket.faults && isPost ? choose() : null;
    const key = /name="key"\r\n\r\n([0-9a-f]{64})/.exec(body.toString("latin1"))?.[1] ?? "";
    const about = `bucket ${request.method} ${key || request.url?.split("?")[0]}`;
    if (kind !== null) {
      note(`${about}: ${kind}`);
    }
    if (kind === "drop a file") {
      request.socket.destroy();
      return;
    }
    if (kind === "refuse a file" || kind === "503 of the bucket") {
      response.writeHead(kind === "refuse a file" ? 403 : 503, readable).end();
      return;
    }
    if (isPost) {
      posts.set(key, (posts.get(key) ?? 0) + 1);
    }
    const answer = await forward(upstream, request, body).catch((failure: unknown) => {
      note(`${about} ${failure}`);
      throw failure;
    });
    note(`${about} ${answer.status}`);
    if (kind === "drop the answer to a file") {
      request.socket.destroy();
      return;
    }
    response.writeHead(answer.status, answer.headers);
    response.end(answer.body);
  }

  const server = await listen((request, response) => {
    handle(request, response).catch(() => request.socket.destroy());
  });
  const bucket: Bucket = {
    origin: originOf(server),
    counts,
    posts,
    faults: false,
    meet: () => false,
    close: () => closeServer(server),
  };
  return bucket;
}

export async function makeBucket(address: string, name: string, keys: Keys): Promise<void> {
  const { host } = new URL(address);
  const time = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const day = time.slice(0, 8);
  const scope = `${day}/us-east-1/s3/aws4_request`;
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const signed = (key: string | Buffer, text: string) =>
    createHmac("sha256", key).update(text).digest();
  const names = "host;x-amz-content-sha256;x-amz-date";
  const asked = [
    ...["PUT", `/${name}`, ""],
    ...[`host:${host}`, `x-amz-content-sha256:${hash("")}`, `x-amz-date:${time}`, ""],
    ...[names, hash("")],
  ].join("\n");
  const key = ["us-east-1", "s3", "aws4_request"].reduce(signed, signed(`AWS4${keys.secret}`, day));
  const signature = signed(key, ["AWS4-HMAC-SHA256", time, scope, hash(asked)].join("\n"));
  const response = await fetch(`${address}/${name}`, {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": hash(""),
      "x-amz-date": time,
      Authorization: `AWS4-HMAC-SHA256 Credential=${keys.access}/${scope}, SignedHeaders=${names}, Signature=${signature.toString("hex")}`,
    },
  });
  if (!response.ok) {
    throw new Error(`the bucket was not made: ${response.status} ${await response.text()}`);
  }
}
