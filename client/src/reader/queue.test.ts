import { expect, test, vi } from "vitest";
import type { CommandId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import { Queue } from "./queue.ts";

const base = (version: string) => ({ version: version as CommandId }) as Base;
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
