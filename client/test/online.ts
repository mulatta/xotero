import { vi } from "vitest";
import type { LibraryId, Sha256, SignedForm, UserId } from "../src/api/generated.ts";
import { openBucket, type Post } from "./bucket.ts";
import { groupId, homeId } from "./rows.ts";
import { alice, bob, type ModelServer, modelServer } from "./server.ts";
import { origin, refusal, tokens } from "./tabs.ts";

export const bobsHome = "0d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b99" as LibraryId;

const accounts = new Map<string, UserId>([
  [`Bearer ${tokens(1).accessToken}`, alice],
  [`Bearer ${tokens(2).accessToken}`, bob],
]);

export const online = {
  server: modelServer(0) as ModelServer,
  blobs: new Map<Sha256, Blob>(),
  isDown: (_: string): boolean => false,
  asked: [] as string[],
};

function routeOf(method: string, path: string) {
  const [, , , library, of, id, more] = path.split("/");
  const params = { library };
  switch (of) {
    case undefined:
      return { route: "libraries", params };
    case "uploads":
      return id === undefined
        ? { route: "askUpload", params }
        : { route: "finishUpload", params: { ...params, upload: id } };
    case "files":
      return {
        route: more === "text" && method === "PUT" ? "fileText" : "download",
        params: { ...params, attachment: id },
      };
    case "notes":
      return { route: "noteText", params: { ...params, note: id } };
    default:
      return { route: of, params };
  }
}

async function take({ url, body, answer }: Post): Promise<void> {
  if (online.isDown(new URL(url).pathname)) {
    answer(0);
    return;
  }
  const file = body.get("file") as File;
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("") as Sha256;
  const { file: _, ...fields } = Object.fromEntries(body);
  const status = online.server.post({ url, fields } as SignedForm, sha256, file.size);
  if (status === 201) {
    online.blobs.set(sha256, file);
  }
  answer(status);
}

export function connect(): void {
  const server = modelServer(Date.now());
  server.open(groupId, "group");
  server.open(homeId, "personal");
  server.open(bobsHome, "personal");
  server.admit(homeId, alice, true);
  server.admit(bobsHome, bob, true);
  server.admit(groupId, alice, true);
  server.admit(groupId, bob, true);
  Object.assign(online, { server, blobs: new Map(), isDown: () => false, asked: [] });
  openBucket((post) => {
    server.clock = Date.now();
    void take(post);
  });
  vi.stubGlobal(
    "fetch",
    async (address: string, { method = "GET", headers, body }: RequestInit) => {
      const { pathname, searchParams, host } = new URL(address, origin);
      online.asked.push(pathname);
      if (online.isDown(pathname)) {
        throw new TypeError("no network");
      }
      if (host === "bucket.example") {
        return new Response(online.blobs.get(pathname.split("/").at(-1) as Sha256) ?? null);
      }
      const account = accounts.get(new Headers(headers).get("Authorization") ?? "");
      if (account === undefined) {
        return refusal(401);
      }
      server.clock = Date.now();
      const { route, params } = routeOf(method, pathname);
      const query = Object.fromEntries(searchParams);
      const request = {
        params,
        query: { ...query, after: Number(query["after"]) },
        body: route === "fileText" ? body : typeof body === "string" ? JSON.parse(body) : null,
      };
      const reply = server.answer(account, route as "commands", request as never);
      if (reply.kind !== "answer") {
        const { status, problem } = reply as { status: number; problem: { code: string } | null };
        return refusal(status, problem?.code);
      }
      return reply.answer === null
        ? new Response(null, { status: 204 })
        : Response.json(reply.answer, { headers: { Date: String(reply.date) } });
    },
  );
}
