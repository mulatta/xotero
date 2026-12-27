import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { bucket, openBucket, type Post } from "../../test/bucket.ts";
import { testDriver } from "../../test/driver.ts";
import { type AccessToken, limits, type Sha256 } from "../api/generated.ts";
import { type Committed, openDb } from "../core/db.ts";
import type { Fate } from "../core/log.ts";
import type { Call, Step } from "../core/sync.ts";
import { saved } from "./owner.ts";
import { type Line, send } from "./send.ts";

const committed = <T>(value: T): Committed<T> =>
  openDb(testDriver(), () => {}).change(() => value as never);

const line = (token: () => AccessToken | null = () => null): Line => ({
  origin: "https://api.example",
  bytes: {
    put: () => Promise.reject(new Error("nothing is stored here")),
    get: async (sha256) => (sha256 === known ? new Blob(["%PDF"]) : null),
    save: () => Promise.reject(new Error("nothing is stored here")),
    drop: async () => {},
    names: async () => [],
    settled: async () => {},
  },
  signal: new AbortController().signal,
  token,
  build: () => null,
});
const known = "a".repeat(64) as Sha256;
const lane = { of: "upload" } as const;
const bucketStep = (sha256: Sha256): Step => ({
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

const MINUTE = 60_000;

describe("a file on its way to the bucket", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const sending = async (sha256: Sha256 = known, given = line()) => {
    const sent = Promise.resolve(send(committed(bucketStep(sha256)), given));
    await vi.waitFor(() => expect(bucket.posts).toHaveLength(1));
    return { sent, post: bucket.posts[0] as Post };
  };

  test("goes behind the fields of its form", async () => {
    openBucket(({ answer }) => answer(201));
    const { sent, post } = await sending();
    expect(await sent).toMatchObject({ to: "bucket", reply: { kind: "posted" } });
    expect(post.url).toBe("https://bucket.example/files");
    expect([...post.body.keys()]).toEqual(["key", "policy", "file"]);
    expect(await (post.body.get("file") as File).text()).toBe("%PDF");
  });

  test.each([
    [403, { kind: "refused", status: 403 }],
    [503, { kind: "refused", status: 503 }],
    [0, { kind: "unanswered" }],
  ])("ends with the status %i", async (status, reply) => {
    openBucket(({ answer }) => answer(status));
    expect(await (await sending()).sent).toMatchObject({ reply });
  });

  test("is not sent without its bytes", async () => {
    openBucket();
    const sent = send(committed(bucketStep("b".repeat(64) as Sha256)), line());
    expect(await sent).toMatchObject({ reply: { kind: "no bytes" } });
    expect(bucket.posts).toEqual([]);
  });

  test("is given up when it stands still", async () => {
    openBucket();
    const { sent, post } = await sending();
    vi.useFakeTimers();
    post.move();
    for (let minutes = 0; minutes < 40; minutes += 4) {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(post.aborted).toBe(false);
      post.move();
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(post.aborted).toBe(true);
    expect(await sent).toMatchObject({ reply: { kind: "unanswered" } });
  });

  test("is too slow when it still moves after the time that the server gives it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    openBucket();
    const { sent, post } = await sending();
    for (let left = limits.uploadMillis; left > MINUTE; left -= MINUTE) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(post.aborted).toBe(false);
      post.move();
    }
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(post.aborted).toBe(true);
    expect(await sent).toMatchObject({ reply: { kind: "too slow" } });
  });

  test("ends with its owner", async () => {
    openBucket();
    const stop = new AbortController();
    const { sent, post } = await sending(known, { ...line(), signal: stop.signal });
    stop.abort();
    expect(await sent).toMatchObject({ reply: { kind: "unanswered" } });
    expect(post.aborted).toBe(true);
  });
});

test("a file whose bytes cannot be read is not said to have no text", async () => {
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  class Reader {
    onmessage: ((event: { data: string }) => void) | null = null;
    postMessage() {
      this.onmessage?.({ data: "started" });
      this.onmessage?.({ data: "unread" });
    }
    terminate() {}
  }
  vi.stubGlobal("Worker", Reader);
  const call = { route: "readText", lane: { of: "fileText" }, sha256: known } as unknown as Call;
  expect(await send(committed<Step>({ call }), line())).toMatchObject({
    reply: { kind: "unread" },
  });
  expect(said).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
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
