import { afterEach, describe, expect, test, vi } from "vitest";
import { call } from "./call.ts";
import type {
  AccessToken,
  ChangeNumber,
  Epoch,
  GroupId,
  LibraryId,
  RecordId,
  SessionId,
  Sha256,
} from "./generated.ts";

const origin = "https://xotero.example.org";
const token = `xoa${"0".repeat(64)}` as AccessToken;
const library = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const attachment = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;
const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as Epoch;

function answering(answer: () => Response | Promise<Response>): Request[] {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Promise.resolve().then(answer);
  });
  return requests;
}

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), init);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a request", () => {
  test("has the method, the path and the query of its route", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token }, "changes", {
      params: { library },
      query: { epoch, after: 1011 as ChangeNumber },
    });
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe(
      `${origin}/v1/libraries/${library}/changes?epoch=${epoch}&after=1011`,
    );
  });

  test("names the protocol and the session", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token }, "libraries", {});
    expect(requests[0]?.headers.get("Xotero-Client")).toBe("1");
    expect(requests[0]?.headers.get("Authorization")).toBe(`Bearer ${token}`);
  });

  test("sends no session to a route that reads none", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token }, "login", { body: { username: "alice", password: "a password" } });
    expect(requests[0]?.headers.has("Authorization")).toBe(false);
  });

  test("sends no session when the client has none", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token: null }, "libraries", {});
    expect(requests[0]?.headers.has("Authorization")).toBe(false);
  });

  test("never sends a cookie, follows a redirect or reads a cache", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token }, "libraries", {});
    expect(requests[0]?.credentials).toBe("omit");
    expect(requests[0]?.redirect).toBe("error");
    expect(requests[0]?.cache).toBe("no-store");
  });

  test("keeps a value of the path in one segment", async () => {
    const requests = answering(() => new Response(null, { status: 204 }));
    await call({ origin, token }, "endSession", {
      params: { id: "../keys?x" as SessionId },
      query: { copy: "delete" },
    });
    expect(requests[0]?.url).toBe(`${origin}/v1/me/sessions/..%2Fkeys%3Fx?copy=delete`);
  });

  test("names the version of the group that it changes, and of nothing else", async () => {
    const requests = answering(() => new Response(null, { status: 204 }));
    const id = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;
    await call({ origin, token }, "changeGroup", {
      params: { id },
      version: 4,
      body: { name: "Rivers" },
    });
    await call({ origin, token }, "libraries", {});
    expect(requests[0]?.headers.get("If-Match")).toBe('"4"');
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url).toBe(`${origin}/v1/groups/${id}`);
    expect(requests[1]?.headers.has("If-Match")).toBe(false);
  });

  test("stops when its caller stops it", async () => {
    const requests = answering(() => json({}));
    const caller = new AbortController();
    await call({ origin, token }, "libraries", {}, caller.signal);
    expect(requests[0]?.signal.aborted).toBe(false);
    caller.abort();
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  test("sends JSON, a form or text as its route takes it", async () => {
    const requests = answering(() => json({}));
    await call({ origin, token }, "lookup", { body: { identifier: "10.1234/example.5678" } });
    await call({ origin, token: null }, "token", {
      body: {
        grant_type: "authorization_code",
        code: "a code",
        code_verifier: "a verifier",
        redirect_uri: "https://client.example.org/?a=b",
      },
    });
    await call({ origin, token }, "fileText", {
      params: { library, attachment },
      query: { sha256: "ab".repeat(32) as Sha256 },
      body: "The text of a file, é",
    });
    expect(requests.map((request) => request.headers.get("Content-Type"))).toEqual([
      "application/json",
      "application/x-www-form-urlencoded",
      "text/plain; charset=utf-8",
    ]);
    expect(await requests[0]?.json()).toEqual({ identifier: "10.1234/example.5678" });
    expect(await requests[1]?.text()).toBe(
      "grant_type=authorization_code&code=a+code&code_verifier=a+verifier&redirect_uri=https%3A%2F%2Fclient.example.org%2F%3Fa%3Db",
    );
    expect(await requests[2]?.text()).toBe("The text of a file, é");
  });
});

describe("an answer", () => {
  test("is the body of its route with the headers", async () => {
    const body = { epoch, libraries: [] };
    answering(() => json(body, { headers: { Date: "Thu, 07 Jan 2027 09:30:00 GMT" } }));
    const result = await call({ origin, token }, "libraries", {});
    expect(result).toMatchObject({ ok: true, answer: body });
    expect(result.ok && result.headers.get("Date")).toBe("Thu, 07 Jan 2027 09:30:00 GMT");
  });

  test("is text or nothing where the route says so", async () => {
    answering(() => new Response("TY  - BOOK"));
    const request = { params: { library }, body: { records: [], format: "ris" as const } };
    expect(await call({ origin, token }, "export", request)).toMatchObject({
      answer: "TY  - BOOK",
    });
    answering(() => new Response(null, { status: 204 }));
    const params = { id: "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b03" as SessionId };
    expect(await call({ origin, token }, "withdrawCopyOrder", { params })).toMatchObject({
      ok: true,
      answer: null,
    });
  });
});

describe("a failure", () => {
  const failure = async (answer: () => Response | Promise<Response>) => {
    answering(answer);
    const result = await call({ origin, token }, "libraries", {});
    return result.ok ? null : result.failure;
  };

  test("carries the code of the server and what comes with it", async () => {
    const tooOld = { code: "client_too_old", lowest: 2 };
    expect(await failure(() => json(tooOld, { status: 426 }))).toEqual({
      kind: "refused",
      status: 426,
      problem: tooOld,
      message: null,
      retryAfter: null,
    });
  });

  test("carries the message of an account route", async () => {
    const body = { error: "Refresh token already used" };
    expect(await failure(() => json(body, { status: 409 }))).toMatchObject({
      status: 409,
      problem: null,
      message: "Refresh token already used",
    });
  });

  test("carries the seconds to wait", async () => {
    const busy = { status: 503, headers: { "Retry-After": "2" } };
    expect(await failure(() => new Response(null, busy))).toMatchObject({
      status: 503,
      problem: null,
      retryAfter: 2,
    });
    const dated = { status: 503, headers: { "Retry-After": "Thu, 07 Jan 2027 09:30:00 GMT" } };
    expect(await failure(() => new Response(null, dated))).toMatchObject({ retryAfter: null });
  });

  test.each([
    "<h1>Bad gateway</h1>",
    "null",
    '"denied"',
    '{"code":"of a later server"}',
    '{"code":7,"error":7}',
  ])("has no code when a body says %s", async (body) => {
    expect(await failure(() => new Response(body, { status: 502 }))).toMatchObject({
      kind: "refused",
      status: 502,
      problem: null,
      message: null,
    });
  });

  test("is unreadable when a success holds no JSON", async () => {
    expect(await failure(() => new Response("<h1>Sign in to this network</h1>"))).toEqual({
      kind: "unreadable",
      status: 200,
    });
  });

  test("is unreadable when a page stands where the route sends text or nothing", async () => {
    const page = () =>
      new Response("<h1>Sign in to this network</h1>", {
        headers: { "Content-Type": "text/html" },
      });
    const unreadable = { ok: false, failure: { kind: "unreadable", status: 200 } };
    const params = { id: "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b03" as SessionId };
    const body = { currentPassword: "a password", newPassword: "another password" };
    const records = { params: { library }, body: { records: [], format: "ris" as const } };
    answering(page);
    expect(await call({ origin, token }, "changePassword", { body })).toEqual(unreadable);
    expect(await call({ origin, token }, "endSession", { params, query: {} })).toEqual(unreadable);
    expect(await call({ origin, token }, "export", records)).toEqual(unreadable);
  });

  test("is unanswered when no whole answer arrived", async () => {
    const lost = new TypeError("fetch failed");
    expect(await failure(() => Promise.reject(lost))).toEqual({ kind: "unanswered", cause: lost });
    const broken = new ReadableStream({ start: (stream) => stream.error(lost) });
    expect(await failure(() => new Response(broken))).toEqual({ kind: "unanswered", cause: lost });
  });
});
