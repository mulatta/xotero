import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type BookSource, openBook, PATIENCE } from "./book.ts";
import { type Asked, type Contents, desk, type FromDesk, type ToDesk } from "./desk.ts";
import type { Linked } from "./tab.ts";

const contents: Contents = {
  pages: 3,
  first: { view: [0, 0, 612, 792], turn: 0, unit: 1 },
  labels: null,
};

class Desk {
  static all: Desk[] = [];
  static opens = true;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string; preventDefault(): void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  heard: ToDesk[] = [];
  isOver = false;

  constructor() {
    Desk.all.push(this);
  }
  postMessage(message: ToDesk) {
    this.heard.push(message);
    if (message.do === "open" && Desk.opens) {
      queueMicrotask(() => this.say({ is: "answer", id: message.id, answer: contents }));
    }
  }
  terminate() {
    this.isOver = true;
  }
  say(message: FromDesk) {
    this.onmessage?.({ data: message });
  }
  get last(): Asked {
    return this.heard.at(-1) as Asked;
  }
  answer(text: string) {
    this.say({ is: "answer", id: this.last.id, answer: text });
  }
}

const now = () => Desk.all.at(-1) as Desk;
const file: BookSource = { file: new Blob(["%PDF"]) };
const order = { rank: 1 };
const drawing = { turn: 0, wide: 1, high: 1, part: [0, 0, 1, 1] } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", Desk);
  Desk.all = [];
  Desk.opens = true;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("work goes out one at a time, the lowest rank first", async () => {
  const book = await openBook(file);
  const first = book.ask("text", { page: 0 }, { rank: 5 });
  const late = book.ask("text", { page: 1 }, { rank: 5 });
  const urgent = book.ask("text", { page: 2 }, { rank: 1 });
  expect(now().heard).toHaveLength(2);
  now().answer("first");
  expect(now().last).toMatchObject({ do: "text", page: 2 });
  now().answer("urgent");
  now().answer("late");
  expect(await Promise.all([first, late, urgent])).toEqual(["first", "late", "urgent"]);
});

test("work that nobody wants any more is not done", async () => {
  const book = await openBook(file);
  const first = book.ask("text", { page: 0 }, order);
  const stop = new AbortController();
  const given = book.ask("text", { page: 1 }, { rank: 0, signal: stop.signal });
  stop.abort();
  await expect(given).rejects.toMatchObject({ why: "closed" });
  now().answer("first");
  await first;
  expect(now().last).toMatchObject({ page: 0 });
});

test("a page that takes too long ends the worker, and the others go on in a new one", async () => {
  const book = await openBook(file);
  const slow = expect(book.ask("text", { page: 0 }, order)).rejects.toMatchObject({ why: "slow" });
  const next = book.ask("text", { page: 1 }, order);
  await vi.advanceTimersByTimeAsync(PATIENCE - 1);
  expect(now().isOver).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await slow;
  expect(Desk.all.map(({ isOver }) => isOver)).toEqual([true, false]);
  expect(now().last).toMatchObject({ page: 1 });
  now().answer("fine");
  expect(await next).toBe("fine");
});

test("a page that asks for too much ends the worker too, and one that is broken does not", async () => {
  const book = await openBook(file);
  const broken = expect(book.ask("text", { page: 0 }, order)).rejects.toMatchObject({
    why: "broken",
  });
  now().say({ is: "failure", id: now().last.id, why: "broken", text: "no page" });
  await broken;
  expect(Desk.all).toHaveLength(1);
  const heavy = expect(book.ask("text", { page: 1 }, order)).rejects.toMatchObject({
    why: "heavy",
  });
  now().say({ is: "failure", id: now().last.id, why: "heavy", text: "too many" });
  await heavy;
  expect(Desk.all.map(({ isOver }) => isOver)).toEqual([true, false]);
});

test("why a worker ended is in the console, and nothing of the file is", async () => {
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  const book = await openBook(file);
  const slow = book.ask("words", { page: 4 }, order).catch(() => {});
  await vi.advanceTimersByTimeAsync(PATIENCE);
  await slow;
  const dead = book.ask("links", { page: 5 }, order).catch(() => {});
  now().onerror?.({ message: "x is not a function", preventDefault: () => {} });
  await dead;
  expect(said.mock.calls).toEqual([
    ["The PDF worker ended at words: slow"],
    ["The PDF worker ended at links: broken, x is not a function"],
  ]);
  said.mockRestore();
});

test("a worker whose answer cannot be read ends", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const book = await openBook(file);
  const lost = expect(book.ask("draw", { page: 0, drawing }, order)).rejects.toMatchObject({
    why: "broken",
  });
  now().onmessageerror?.();
  await lost;
  expect(Desk.all.map(({ isOver }) => isOver)).toEqual([true, false]);
  vi.restoreAllMocks();
});

test("a task that fails in the worker is named there", async () => {
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  const told: FromDesk[] = [];
  await desk((message) => told.push(message))({ do: "text", id: 1, page: 0 });
  expect(told).toMatchObject([{ is: "failure", why: "broken" }]);
  expect(said.mock.calls).toEqual([[new Error("no file is open")]]);
  said.mockRestore();
});

test("a worker that dies takes one page with it", async () => {
  const book = await openBook(file);
  const dead = expect(book.ask("text", { page: 0 }, order)).rejects.toMatchObject({
    why: "broken",
  });
  now().onerror?.({ preventDefault: () => {} });
  await dead;
  await vi.advanceTimersByTimeAsync(0);
  const next = book.ask("text", { page: 1 }, order);
  now().answer("fine");
  expect(await next).toBe("fine");
});

test.each([
  ["next", "another build"],
  ["mine", "broken"],
  [null, "not reached"],
])("a worker that never came, while the server has the build %s", async (build, why) => {
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("document", { querySelector: () => ({ content: "mine" }) });
  vi.stubGlobal("fetch", async () => {
    if (build === null) {
      throw new TypeError("no answer");
    }
    return new Response(`<meta name="build" content="${build}" />`);
  });
  Desk.opens = false;
  const opening = expect(openBook(file)).rejects.toMatchObject({ why });
  await vi.advanceTimersByTimeAsync(0);
  now().onerror?.({ preventDefault: () => {} });
  await opening;
  expect(now().isOver).toBe(true);
  said.mockRestore();
});

test("the time in which bytes are on their way does not count", async () => {
  const book = await openBook({ size: 9, link: async () => ({ url: "https://bucket/a" }) });
  const text = book.ask("text", { page: 0 }, order);
  await vi.advanceTimersByTimeAsync(PATIENCE / 2);
  now().say({ is: "fetching", now: true });
  await vi.advanceTimersByTimeAsync(PATIENCE * 3);
  now().say({ is: "fetching", now: false });
  await vi.advanceTimersByTimeAsync(PATIENCE / 2 - 1);
  now().answer("late, and right");
  expect(await text).toBe("late, and right");
});

test("an address that ended is asked for again, until there can be none", async () => {
  const answers: Linked[] = [
    { url: "https://bucket/a" },
    { url: null, why: "not reached" },
    { url: "https://bucket/b" },
    { url: null, why: "replaced" },
  ];
  const book = await openBook({ size: 9, link: async () => answers.shift() as Linked });
  expect(now().heard[0]).toMatchObject({ source: { size: 9, url: "https://bucket/a" } });
  now().say({ is: "wants address" });
  await vi.advanceTimersByTimeAsync(0);
  expect(book.state.get()).toEqual({ stuck: true, lost: null });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(now().heard.at(-1)).toEqual({ do: "renew", url: "https://bucket/b" });
  now().say({ is: "wants address" });
  await vi.advanceTimersByTimeAsync(0);
  expect(book.state.get()?.lost).toBe("replaced");
});

test("a file that came whole takes the place of the parts, and no work is lost", async () => {
  const book = await openBook({ size: 9, link: async () => ({ url: "https://bucket/a" }) });
  const waiting = [0, 1].map((page) => book.ask("text", { page }, order));
  now().say({ is: "fetching", now: true });
  now().say({ is: "stuck", now: true });
  const whole = new Blob(["%PDF"]);
  book.take(whole);
  await vi.advanceTimersByTimeAsync(0);
  expect(Desk.all.map(({ isOver }) => isOver)).toEqual([true, false]);
  expect(now().heard[0]).toMatchObject({ do: "open", source: { file: whole } });
  expect(book.state.get()).toEqual({ stuck: false, lost: null });
  now().answer("first");
  now().answer("second");
  expect(await Promise.all(waiting)).toEqual(["first", "second"]);
});

test("a file without an address does not open, and neither does one that takes too long", async () => {
  await expect(
    openBook({ size: 9, link: async () => ({ url: null, why: "not reached" }) }),
  ).rejects.toMatchObject({ why: "not reached" });
  expect(Desk.all).toEqual([]);
  Desk.opens = false;
  const slow = expect(openBook(file)).rejects.toMatchObject({ why: "slow" });
  await vi.advanceTimersByTimeAsync(PATIENCE);
  await slow;
  expect(now().isOver).toBe(true);
});

const remote = (link: () => Promise<Linked>): BookSource => ({ size: 9, link });
const address: Linked = { url: "https://bucket/a" };
const away: Linked = { url: null, why: "not reached" };
const heavyPage = async (book: Awaited<ReturnType<typeof openBook>>) => {
  const heavy = expect(book.ask("text", { page: 0 }, order)).rejects.toMatchObject({
    why: "heavy",
  });
  now().say({ is: "failure", id: now().last.id, why: "heavy", text: "too many" });
  await heavy;
  await vi.advanceTimersByTimeAsync(0);
};

test("a worker that ends while the server is away gets a successor when the server is back", async () => {
  let answer: Linked = address;
  const book = await openBook(remote(async () => answer));
  answer = away;
  await heavyPage(book);
  const [before, after] = [1, 2].map((page) => book.ask("text", { page }, order));
  expect(book.state.get()).toEqual({ stuck: true, lost: null });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Desk.all).toHaveLength(1);
  answer = address;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(Desk.all).toHaveLength(2);
  expect(book.state.get()).toEqual({ stuck: false, lost: null });
  now().answer("fine");
  now().answer("fine too");
  expect(await Promise.all([before, after])).toEqual(["fine", "fine too"]);
});

test("a file that is gone when its worker ends says so, and each page asks again", async () => {
  let answer: Linked = address;
  const book = await openBook(remote(async () => answer));
  answer = { url: null, why: "missing" };
  await heavyPage(book);
  expect(book.state.get()).toEqual({ stuck: false, lost: "missing" });
  await expect(book.ask("text", { page: 1 }, order)).rejects.toMatchObject({ why: "missing" });
  answer = address;
  const back = book.ask("text", { page: 1 }, order);
  await vi.advanceTimersByTimeAsync(0);
  now().answer("fine");
  expect(await back).toBe("fine");
  expect(book.state.get()).toEqual({ stuck: false, lost: null });
});

test("the opening says that the bucket does not answer, and when it does again", async () => {
  Desk.opens = false;
  const said: boolean[] = [];
  const opening = openBook(
    remote(async () => address),
    { onStuck: (now) => said.push(now) },
  );
  await vi.advanceTimersByTimeAsync(0);
  now().say({ is: "fetching", now: true });
  now().say({ is: "stuck", now: true });
  await vi.advanceTimersByTimeAsync(PATIENCE * 3);
  expect(said.at(-1)).toBe(true);
  now().say({ is: "stuck", now: false });
  expect(said.at(-1)).toBe(false);
  now().say({ is: "answer", id: now().last.id, answer: contents });
  expect((await opening).contents).toEqual(contents);
});

test("the opening ends with the reason when there can be no other address", async () => {
  Desk.opens = false;
  const answers: Linked[] = [address, { url: null, why: "missing" }];
  const opening = openBook(remote(async () => answers.shift() as Linked));
  const failing = expect(opening).rejects.toMatchObject({ why: "missing" });
  await vi.advanceTimersByTimeAsync(0);
  now().say({ is: "fetching", now: true });
  now().say({ is: "wants address" });
  await failing;
  expect(now().isOver).toBe(true);
});

test("nobody waits for a file that the user closed while it opened", async () => {
  Desk.opens = false;
  const stop = new AbortController();
  const opening = openBook(
    remote(async () => address),
    { signal: stop.signal },
  );
  const failing = expect(opening).rejects.toMatchObject({ why: "closed" });
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();
  await failing;
  expect(now().isOver).toBe(true);
});

test("a reader that waited for an address says no longer that it waits", async () => {
  const answers: Linked[] = [address, away, address];
  const book = await openBook(remote(async () => answers.shift() as Linked));
  now().say({ is: "wants address" });
  await vi.advanceTimersByTimeAsync(0);
  expect(book.state.get()?.stuck).toBe(true);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(book.state.get()?.stuck).toBe(false);
});

test("an address that comes after the worker has ended changes nothing", async () => {
  const late = Promise.withResolvers<Linked>();
  const answers = [Promise.resolve(address), late.promise];
  const book = await openBook(remote(() => answers.shift() ?? Promise.resolve(away)));
  now().say({ is: "wants address" });
  book.take(new Blob(["%PDF"]));
  await vi.advanceTimersByTimeAsync(0);
  late.resolve({ url: null, why: "replaced" });
  await vi.advanceTimersByTimeAsync(0);
  expect(book.state.get()).toEqual({ stuck: false, lost: null });
  expect(now().heard.map((message) => message.do)).toEqual(["open"]);
});

test("an answer to another task is not the answer to this one", async () => {
  const book = await openBook(file);
  const text = book.ask("text", { page: 0 }, order);
  now().say({ is: "answer", id: now().last.id - 1, answer: "of the task before" });
  now().answer("right");
  expect(await text).toBe("right");
});
