import { expect, test, vi } from "vitest";
import type { CommandId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import { heard, type Kept, Queue, type Unsaved, Writing, Writings } from "./writing.ts";

const base = (version: string) => ({ version: version as CommandId }) as Base;

function desk() {
  const sent: [text: string, base: string | null][] = [];
  const open: ((kept: Kept) => void)[] = [];
  const writing = new Writing((text, { version }) => {
    sent.push([text, version]);
    return new Promise((done) => open.push(done));
  });
  const answer = async (kept: Kept) => {
    open.shift()?.(kept);
    await new Promise((done) => setTimeout(done));
  };
  return { writing, sent, answer };
}

test("a text goes out once, however often somebody asks for it", async () => {
  const { writing, sent, answer } = desk();
  writing.type("One", "", base("a"));
  void writing.flush();
  void writing.flush();
  await answer({ base: base("b") });
  void writing.flush();
  expect(sent).toEqual([["One", "a"]]);
  expect(writing.text).toBe("One");
  writing.settle();
  expect(writing.text).toBeNull();
});

test("what the user writes during a save builds on that save", async () => {
  const { writing, sent, answer } = desk();
  writing.type("One", "", base("a"));
  void writing.flush();
  writing.type("One and two", "", base("a"));
  writing.settle();
  await answer({ base: base("b") });
  expect(sent).toEqual([
    ["One", "a"],
    ["One and two", "b"],
  ]);
});

test("a text that is back at what the cell says is not sent", async () => {
  const { writing, sent } = desk();
  writing.type("One", "Before", base("a"));
  writing.type("Before", "Before", base("a"));
  expect(await writing.flush()).toBeNull();
  expect(sent).toEqual([]);
});

test("a text that was not saved stays, and goes out with the next try", async () => {
  const { writing, sent, answer } = desk();
  writing.type("One", "", base("a"));
  const first = writing.flush();
  await answer({ why: "disk full" });
  expect(await first).toBe("disk full");
  writing.settle();
  expect(writing.text).toBe("One");
  void writing.flush();
  expect(sent).toHaveLength(2);
});

test("a text that the server will refuse leaves the place to the value of the cell", async () => {
  const { writing, answer } = desk();
  writing.type("Mine", "", base("a"));
  void writing.flush();
  await answer({ base: null });
  expect(writing.text).toBeNull();
});

test("what the user writes while a text is refused goes out too, so that nothing is lost", async () => {
  const { writing, sent, answer } = desk();
  writing.type("One", "", base("a"));
  void writing.flush();
  writing.type("One and two", "", base("a"));
  await answer({ base: null });
  expect(writing.text).toBe("One and two");
  await answer({ base: null });
  expect(sent).toEqual([
    ["One", "a"],
    ["One and two", "a"],
  ]);
  expect(writing.text).toBeNull();
});

test("a text is not saved until its last letter is", async () => {
  const { writing, answer } = desk();
  expect(writing.isSaved).toBe(true);
  writing.type("One", "", base("a"));
  expect(writing.isSaved).toBe(false);
  const saving = writing.flush();
  expect(writing.isSaved).toBe(false);
  await answer({ base: base("b") });
  await saving;
  expect(writing.isSaved).toBe(true);
});

test("a text that the user takes back while it is sent is taken back at the server too", async () => {
  const { writing, sent, answer } = desk();
  writing.type("One", "", base("a"));
  const saving = writing.flush();
  writing.type("", "", base("a"));
  writing.settle();
  expect(writing.isSaved).toBe(false);
  await answer({ base: base("b") });
  await answer({ base: base("c") });
  await saving;
  expect(sent).toEqual([
    ["One", "a"],
    ["", "b"],
  ]);
});

test("a text that was not saved is there with its reason when somebody asks again", async () => {
  let [why, unsaved]: [string | null, ReadonlyMap<RecordId, Unsaved>] = ["too long", new Map()];
  const [one, other] = ["one", "other"] as [RecordId, RecordId];
  const writings = new Writings(
    async () => (why === null ? { base: base("b") } : { why }),
    (now) => {
      unsaved = now;
    },
  );
  writings.of(one).type("A long text", "", base("a"));
  expect(await writings.flush()).toBe(false);
  expect([...unsaved]).toEqual([[one, { text: "A long text", why: "too long" }]]);
  expect(writings.of(one).text).toBe("A long text");
  expect(writings.of(other).text).toBeNull();
  why = null;
  expect(await writings.flush()).toBe(true);
  expect(unsaved.size).toBe(0);
});

test("a text that is back at what the cell says needs no notice any more", async () => {
  let unsaved: ReadonlyMap<RecordId, Unsaved> = new Map();
  const writings = new Writings(
    async () => ({ why: "too long" }),
    (now) => {
      unsaved = now;
    },
  );
  const writing = writings.of("one" as RecordId);
  writing.type("A long text", "Before", base("a"));
  await writing.flush();
  expect(unsaved.size).toBe(1);
  writing.type("Before", "Before", base("a"));
  await writing.flush();
  expect(unsaved.size).toBe(0);
});

const record = "r" as RecordId;
const colour = (value: string, version: string): Many<Draft> => [
  { type: "annotation.set", annotation: record, field: "color", value, base: base(version) },
];

function line() {
  const sent: (string | null | undefined)[][] = [];
  const open: ((saved: Saved) => void)[] = [];
  const queue = new Queue((drafts) => {
    sent.push(drafts.map((draft) => ("base" in draft ? draft.base.version : undefined)));
    return new Promise((done) => open.push(done));
  });
  const answer = async (...versions: string[]) => {
    const fates = versions.map((version) => ({
      id: version as CommandId,
      fate: "saved" as const,
      base: base(version),
    }));
    await vi.waitFor(() => expect(open).toHaveLength(1));
    open.shift()?.({ saved: true, fates });
    await new Promise((done) => setTimeout(done));
  };
  return { queue, sent, answer };
}

test("a change waits for the one before and builds on it, though the screen shows an older value", async () => {
  const { queue, sent, answer } = line();
  void queue.send(colour("#111111", "a"));
  void queue.send(colour("#222222", "a"));
  await answer("b");
  await answer("c");
  void queue.send(colour("#333333", "a"));
  void queue.send(colour("#444444", "b"));
  await answer("d");
  await answer("e");
  expect(sent).toEqual([["a"], ["b"], ["c"], ["d"]]);
});

test("a change of what another device wrote builds on that", async () => {
  const { queue, sent, answer } = line();
  void queue.send(colour("#111111", "a"));
  await answer("b");
  void queue.send(colour("#222222", "from elsewhere"));
  await answer("c");
  expect(sent).toEqual([["a"], ["from elsewhere"]]);
});

test("a change that was not saved leaves the next one where it was", async () => {
  const { queue, sent } = line();
  const failing = new Queue(async () => Promise.reject(new Error("closed")));
  await expect(failing.send(colour("#111111", "a"))).rejects.toThrow("closed");
  await expect(failing.send(colour("#111111", "a"))).rejects.toThrow("closed");
  void queue.send(colour("#111111", "a"));
  await new Promise((done) => setTimeout(done));
  expect(sent).toEqual([["a"]]);
});

test("a value is behind from the moment of the change until the screen shows the last one", async () => {
  const { queue, answer } = line();
  const isBehind = (version: string) => queue.isBehind(record, "color", base(version));
  expect(isBehind("a")).toBe(false);
  void queue.send(colour("#111111", "a"));
  void queue.send(colour("#222222", "a"));
  expect(isBehind("a")).toBe(true);
  await answer("b");
  expect(isBehind("b")).toBe(true);
  await answer("c");
  expect(["a", "b", "c", "from elsewhere"].map(isBehind)).toEqual([true, true, false, false]);
});

test("a change that failed is named once in the console, and the user hears of it", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("a read failed");
  expect(await heard(Promise.reject(failure))).toEqual({
    why: "This is not saved, because something went wrong. Try again.",
    fates: [],
  });
  expect(said.mock.calls).toEqual([[failure]]);
  const full = Promise.resolve({ saved: false, why: "disk full" } as const);
  expect((await heard(full)).why).toContain("The disk is full");
  expect(await heard(Promise.resolve({ saved: true, fates: [] }))).toEqual({
    why: null,
    fates: [],
  });
  expect(said).toHaveBeenCalledTimes(1);
  said.mockRestore();
});
