import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Ranges } from "./ranges.ts";

const bytes = Uint8Array.from({ length: 100 }, (_, at) => at);
const heard: string[] = [];
const tell = {
  fetching: (now: boolean) => heard.push(`fetching ${now}`),
  stuck: (now: boolean) => heard.push(`stuck ${now}`),
  wantAddress: () => heard.push("wants address"),
};
let answer: (url: string, range: [number, number]) => Response | Promise<Response>;
const asked: [string, string][] = [];

const part = (_: string, [from, to]: [number, number]) =>
  new Response(bytes.slice(from, to + 1), { status: 206 });

beforeEach(() => {
  vi.useFakeTimers();
  heard.length = 0;
  asked.length = 0;
  answer = part;
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), ms);
    return stop.signal;
  });
  vi.stubGlobal(
    "fetch",
    async (
      url: string,
      { headers, signal, redirect }: RequestInit & { headers: { Range: string } },
    ) => {
      asked.push([url, headers.Range]);
      const [from = 0, to = 0] = headers.Range.replace("bytes=", "").split("-").map(Number);
      const ended = new Promise<never>((_, fail) =>
        signal?.addEventListener("abort", () => fail(signal.reason)),
      );
      const response = await Promise.race([answer(url, [from, to]), ended]);
      if (response.status !== 302) {
        return response;
      }
      if (redirect === "error") {
        throw new TypeError("a redirect");
      }
      return part(url, [from, to]);
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a piece has the bytes that were asked for", async () => {
  const ranges = new Ranges("https://bucket/a", tell);
  expect(Array.from(await ranges.read(10, 14))).toEqual([10, 11, 12, 13]);
  expect(asked).toEqual([["https://bucket/a", "bytes=10-13"]]);
  expect(heard).toEqual(["fetching true", "fetching false"]);
});

test("a refused address is asked for once, and the read goes on with the new one", async () => {
  answer = (url, range) =>
    url.endsWith("/a") ? new Response("", { status: 403 }) : part(url, range);
  const ranges = new Ranges("https://bucket/a", tell);
  const both = Promise.all([ranges.read(0, 2), ranges.read(2, 4)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(heard).toEqual(["fetching true", "wants address"]);
  ranges.renew("https://bucket/b");
  expect((await both).map((piece) => Array.from(piece))).toEqual([
    [0, 1],
    [2, 3],
  ]);
});

test.each<[string, () => Response | Promise<Response>]>([
  ["no answer", () => Promise.reject(new TypeError("no network"))],
  ["the whole file", () => new Response(new ReadableStream(), { status: 200 })],
  ["half of the piece", () => new Response(bytes.slice(0, 2), { status: 206 })],
  ["an error of the bucket", () => new Response("", { status: 503 })],
  ["a way to another server", () => new Response(null, { status: 302 })],
])("%s is no piece, and the read tries again", async (_, wrong) => {
  answer = wrong;
  const ranges = new Ranges("https://bucket/a", tell);
  const piece = ranges.read(0, 4);
  await vi.advanceTimersByTimeAsync(100);
  expect(heard).toEqual(["fetching true", "stuck true"]);
  answer = part;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(Array.from(await piece)).toEqual([0, 1, 2, 3]);
  expect(heard).toEqual(["fetching true", "stuck true", "stuck false", "fetching false"]);
});

test("a part that never comes is said after 15 seconds and asked for again after 60", async () => {
  answer = () => new Promise<Response>(() => {});
  const ranges = new Ranges("https://bucket/a", tell);
  const piece = ranges.read(0, 4);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(heard).toEqual(["fetching true"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(heard).toEqual(["fetching true", "stuck true"]);
  answer = part;
  await vi.advanceTimersByTimeAsync(44_999);
  expect(asked).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(501);
  expect(Array.from(await piece)).toEqual([0, 1, 2, 3]);
  expect(heard).toEqual(["fetching true", "stuck true", "stuck false", "fetching false"]);
});

test("a part that comes in time is no reason to say anything", async () => {
  answer = async (url, range) => {
    await new Promise((resolve) => setTimeout(resolve, 14_000));
    return part(url, range);
  };
  const piece = new Ranges("https://bucket/a", tell).read(0, 4);
  await vi.advanceTimersByTimeAsync(60_000);
  await piece;
  expect(heard).toEqual(["fetching true", "fetching false"]);
});

test("a bucket that stays away is asked at least every 15 seconds", async () => {
  answer = () => Promise.reject(new TypeError("no network"));
  void new Ranges("https://bucket/a", tell).read(0, 4);
  await vi.advanceTimersByTimeAsync(3_600_000);
  asked.length = 0;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked).toHaveLength(4);
});
