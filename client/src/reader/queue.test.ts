import { describe, expect, test, vi } from "vitest";
import type { CommandId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many, Seen } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import type { Removed } from "./marks.ts";
import { Queue } from "./queue.ts";

const base = (version: string) => ({ version: version as CommandId }) as Base;
const record = "r" as RecordId;
const colour = (value: string, version: string): Many<Draft> => [
  { type: "annotation.set", annotation: record, field: "color", value, base: base(version) },
];

function line() {
  const sent: (string | null | undefined)[][] = [];
  const records: string[][] = [];
  const open: ((saved: Saved) => void)[] = [];
  const queue = new Queue((drafts) => {
    sent.push(drafts.map((draft) => ("base" in draft ? draft.base.version : undefined)));
    records.push(drafts.map((draft) => ("record" in draft ? draft.record : "")));
    return new Promise((done) => open.push(done));
  });
  const say = async (saved: Saved) => {
    await vi.waitFor(() => expect(open).toHaveLength(1));
    open.shift()?.(saved);
    await new Promise((done) => setTimeout(done));
  };
  const answer = (...versions: string[]) =>
    say({
      saved: true,
      fates: versions.map((version) => ({
        id: version as CommandId,
        fate: "saved" as const,
        base: base(version),
      })),
    });
  return { queue, sent, records, answer, say };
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

test("a turn begins when the change before it is stored, and the next change waits for it", async () => {
  const { queue, sent, answer } = line();
  const work = Promise.withResolvers<string>();
  let isBegun = false;
  void queue.send(colour("#111111", "a"));
  const turned = queue.turn(() => {
    isBegun = true;
    return work.promise;
  });
  void queue.send(colour("#333333", "x"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  await new Promise((done) => setTimeout(done));
  expect(isBegun).toBe(false);
  await answer("b");
  expect(isBegun).toBe(true);
  await new Promise((done) => setTimeout(done));
  expect(sent).toHaveLength(1);
  work.resolve("done");
  expect(await turned).toBe("done");
  await answer("c");
  expect(sent).toEqual([["a"], ["x"]]);
});

describe("the annotations of one press", () => {
  const trash = (n: number): Removed => ({
    type: "record.trash",
    record: `r${n}` as RecordId,
    trashed: true,
    base: base("a"),
  });
  const many = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => trash(from + at));
  const sizes = (sent: readonly unknown[][]) => sent.map(({ length }) => length);
  const taken = (count: number, refused = 0) => ({
    saved: true as const,
    fates: Array.from({ length: count }, (_, at) =>
      at < refused
        ? { id: `c${at}` as CommandId, fate: "refused" as const }
        : { id: `c${at}` as CommandId, fate: "saved" as const, base: base(`c${at}`) },
    ),
  });
  const full = "The disk is full, so this is not saved. Free some space on this device.";

  test("are one save, and a second press while it waits sends nothing", async () => {
    const { queue, records, say } = line();
    const first = queue.sendAll(many(0, 2));
    const second = queue.sendAll(many(0, 2));
    await say(taken(2));
    expect([await first, await second]).toEqual([{ saved: 2, left: 0, why: null }, null]);
    expect(records).toEqual([["r0", "r1"]]);
  });

  test("leave out what another press sends already, and send the rest", async () => {
    const { queue, records, say } = line();
    const first = queue.sendAll(many(0, 2));
    const second = queue.sendAll(many(1, 4));
    await say(taken(2));
    await say(taken(2));
    expect([await first, await second]).toEqual([
      { saved: 2, left: 0, why: null },
      { saved: 2, left: 0, why: null },
    ]);
    expect(records).toEqual([
      ["r0", "r1"],
      ["r2", "r3"],
    ]);
  });

  test("are the same permanent deletion when the list names what it knew in another order", async () => {
    const { queue, records, say } = line();
    const purge = (...cells: string[]): Removed => ({
      type: "record.purge",
      record: "r0" as RecordId,
      seen: cells.map((cell) => [cell, `of ${cell}`]) as unknown as Seen,
    });
    const first = queue.sendAll([purge("type", "trashed")]);
    const second = queue.sendAll([purge("trashed", "type")]);
    await say(taken(1));
    await first;
    expect(records).toEqual([["r0"]]);
    expect(await second).toBeNull();
  });

  test("can be sent again when their save is over", async () => {
    const { queue, sent, say } = line();
    const first = queue.sendAll(many(0, 1));
    await say({ saved: false, why: "disk full" });
    expect(await first).toEqual({ saved: 0, left: 1, why: full });
    const again = queue.sendAll(many(0, 1));
    await say(taken(1));
    expect(await again).toEqual({ saved: 1, left: 0, why: null });
    expect(sizes(sent)).toEqual([1, 1]);
  });

  test("go out in saves of 200, one after the other", async () => {
    const { queue, sent, say } = line();
    const all = queue.sendAll(many(0, 401));
    await new Promise((done) => setTimeout(done));
    expect(sizes(sent)).toEqual([200]);
    await say(taken(200));
    expect(sizes(sent)).toEqual([200, 200]);
    await say(taken(200));
    await say(taken(1));
    expect(await all).toEqual({ saved: 401, left: 0, why: null });
    expect(sizes(sent)).toEqual([200, 200, 1]);
  });

  test("stop at a save that fails, and say how many were saved and how many were not", async () => {
    const { queue, sent, say } = line();
    const all = queue.sendAll(many(0, 401));
    await say(taken(200));
    await say({ saved: false, why: "disk full" });
    expect(await all).toEqual({ saved: 200, left: 201, why: full });
    expect(sizes(sent)).toEqual([200, 200]);
  });

  test("do not count as saved where the device refused the command", async () => {
    const { queue, say } = line();
    const all = queue.sendAll(many(0, 201));
    await say(taken(200, 2));
    await say({ saved: false, why: "disk full" });
    expect(await all).toEqual({ saved: 198, left: 3, why: full });
  });

  test("are nothing to send when there are none", async () => {
    const { queue, sent } = line();
    expect(await queue.sendAll([])).toBeNull();
    expect(sent).toEqual([]);
  });
});
