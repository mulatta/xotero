import { vi } from "vitest";
import type { LibraryId, Sha256, SignedForm, Tokens, UserId } from "../src/api/generated.ts";
import { openBucket, type Post } from "./bucket.ts";
import { groupId, homeId, known } from "./rows.ts";
import { alice, bob, type ModelServer, modelServer } from "./server.ts";
import { origin, refusal, tokens } from "./tabs.ts";

export const bobsHome = "0d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b99" as LibraryId;

export interface SessionOf {
  readonly account: UserId;
  current: Tokens;
  readonly spent: Set<string>;
  state: "live" | "ended" | "ordered";
}

export const online = {
  sessions: [] as SessionOf[],
  server: modelServer(0) as ModelServer,
  blobs: new Map<Sha256, Blob>(),
  isDown: (_: string): boolean => false,
  isOld: false,
  asked: [] as string[],
  login: (account: UserId, remember = true): Tokens => {
    const current = tokens(online.sessions.length + 1, remember);
    online.sessions.push({ account, current, spent: new Set(), state: "live" });
    return current;
  },
  session: (n: number) => known(online.sessions[n - 1]),
  disable: (account: UserId): void => {
    for (const session of online.sessions.filter((one) => one.account === account)) {
      session.state = session.current.remember ? "ordered" : "ended";
    }
  },
};

const order = () => refusal(401, "delete_copy");

function signs(route: string, { refreshToken }: { refreshToken: string }): Response {
  const session = online.sessions.find(
    ({ current, spent }) => current.refreshToken === refreshToken || spent.has(refreshToken),
  );
  if (route === "logout") {
    if (session?.state === "live") {
      session.state = "ended";
    }
    return new Response(null, { status: 204 });
  }
  if (session?.state !== "live") {
    return session?.state === "ordered" ? order() : refusal(401);
  }
  if (session.spent.has(refreshToken)) {
    return refusal(409);
  }
  session.spent.add(refreshToken);
  const n = 1000 * (online.sessions.indexOf(session) + 1) + session.spent.size;
  session.current = tokens(n, session.current.remember);
  return Response.json(session.current);
}

function routeOf(method: string, path: string) {
  const [, , , library, of, id, more] = path.split("/");
  const params = { library };
  if (path === "/v1/groups") {
    return { route: "groups", params };
  }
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
  Object.assign(online, { server, blobs: new Map(), isDown: () => false, asked: [], sessions: [] });
  online.isOld = false;
  online.login(alice);
  online.login(bob);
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
      if (online.isOld) {
        return refusal(426);
      }
      if (host === "bucket.example") {
        return new Response(online.blobs.get(pathname.split("/").at(-1) as Sha256) ?? null);
      }
      if (pathname.startsWith("/v1/auth/")) {
        return signs(pathname.slice("/v1/auth/".length), JSON.parse(String(body)));
      }
      const credential = new Headers(headers).get("Authorization");
      const session = online.sessions.find(
        ({ current }) => `Bearer ${current.accessToken}` === credential,
      );
      if (session?.state !== "live") {
        return session?.state === "ordered" ? order() : refusal(401);
      }
      const { account } = session;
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
