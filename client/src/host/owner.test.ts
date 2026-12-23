import { expect, expectTypeOf, test, vi } from "vitest";
import { testDriver } from "../../test/driver.ts";
import type { AccessToken, Sha256 } from "../api/generated.ts";
import { type Committed, openDb } from "../core/db.ts";
import type { Fate } from "../core/log.ts";
import type { Call, Step } from "../core/sync.ts";
import { type Line, saved, send } from "./owner.ts";

const committed = <T>(value: T): Committed<T> =>
  openDb(testDriver(), () => {}).change(() => value as never);

const line = (token: () => AccessToken | null = () => null): Line => ({
  origin: "https://api.example",
  bytes: {
    put: () => Promise.reject(new Error("nothing is stored here")),
    get: async (sha256) => (sha256 === known ? new Blob(["%PDF"]) : null),
    drop: async () => {},
  },
  signal: new AbortController().signal,
  token,
});
const known = "a".repeat(64) as Sha256;
const lane = { of: "upload" } as const;
const bucket = (sha256: Sha256): Step => ({
  call: {
    route: "bucket",
    lane,
    sha256,
    form: { url: "https://bucket.example/files", fields: { key: "k", policy: "p" } },
  } as unknown as Call,
});

test("only a committed fate is reported, and only a committed step leaves", () => {
  expectTypeOf(saved).toBeCallableWith(committed<Fate[]>([]));
  const notice = { commit: 1, changes: new Map(), state: true };
  const fates = { value: [] as Fate[], notice };
  const step = { value: { wait: null }, notice };
  // @ts-expect-error fates that no transaction holds
  const loose = () => saved(fates);
  // @ts-expect-error a step that is not recorded
  const early = () => send(step, line());
  expect([loose, early]).toHaveLength(2);
});

test("a step that waits sends nothing", () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  expect(send(committed<Step>({ wait: 5 }), line())).toEqual({ wait: 5 });
  expect(fetched).not.toHaveBeenCalled();
  fetched.mockRestore();
});

test("a file goes to the bucket behind the fields of its form", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  fetched.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await send(committed(bucket(known)), line())).toMatchObject({
    to: "upload",
    reply: { kind: "posted" },
  });
  const [url, init] = fetched.mock.calls[0] ?? [];
  expect(url).toBe("https://bucket.example/files");
  const form = init?.body as FormData;
  expect([...form.keys()]).toEqual(["key", "policy", "file"]);
  expect(await (form.get("file") as File).text()).toBe("%PDF");
  expect(new Headers(init?.headers).has("Authorization")).toBe(false);

  fetched.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await send(committed(bucket(known)), line())).toMatchObject({
    reply: { kind: "refused", status: 403 },
  });
  fetched.mockRejectedValueOnce(new TypeError("no network"));
  expect(await send(committed(bucket(known)), line())).toMatchObject({
    reply: { kind: "unanswered" },
  });
  await expect(send(committed(bucket("b".repeat(64) as Sha256)), line())).rejects.toThrow();
  fetched.mockRestore();
});

test("an answer carries the time of the server, and an unreadable one is no answer", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  const step = committed<Step>({ call: { route: "libraries", lane, request: {} } });
  const date = "Thu, 17 Dec 2026 10:00:00 GMT";
  fetched.mockResolvedValueOnce(new Response('{"libraries":[]}', { headers: { Date: date } }));
  expect(await send(step, line())).toMatchObject({
    to: "libraries",
    reply: { kind: "answer", date },
  });
  fetched.mockResolvedValueOnce(new Response("<html>"));
  expect(await send(step, line())).toMatchObject({ reply: { kind: "unanswered" } });
  fetched.mockResolvedValueOnce(
    new Response("{}", { status: 503, headers: { "Retry-After": "7" } }),
  );
  expect(await send(step, line())).toMatchObject({
    reply: { kind: "refused", status: 503, problem: null, retryAfter: 7 },
  });
  fetched.mockRestore();
});

test("a clock that is corrected on the way does not change when a request left", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_000_000 });
  const fetched = vi.spyOn(globalThis, "fetch");
  const step = committed<Step>({ call: { route: "libraries", lane, request: {} } });
  fetched.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(300);
    vi.setSystemTime(90_000_000_000);
    return new Response('{"libraries":[]}');
  });
  expect(await send(step, line())).toMatchObject({
    sent: 90_000_000_000 - 300,
    received: 90_000_000_000,
  });
  fetched.mockRestore();
  vi.useRealTimers();
});
