import { describe, expect, test } from "vitest";
import type { CommandId } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import { docOf } from "./doc.ts";
import { dueAt, LONGEST, PAUSE, Saving, type Seen, type Store, type Stored } from "./saving.ts";
import { clean } from "./tree.ts";

const id = (name: string) => name as CommandId;
const base = (name: string | null) => ({ version: name }) as Base;
const cell = (version: string | null, ...kept: string[]): Seen => ({
  base: base(version),
  kept: kept.map(id),
});
const doc = (text: string) => docOf(clean(`<p>${text}</p>`).nodes).doc;

function store(...answers: (Stored | Error)[]) {
  const calls: { text: string; base: string | null; settles: readonly unknown[] }[] = [];
  const stored: Store = async (given, from, ...more: readonly unknown[]) => {
    calls.push({ text: given.textContent, base: from.version, settles: more.flat() });
    const answer = answers.shift();
    if (answer instanceof Error) {
      throw answer;
    }
    return answer ?? { id: id(`e${calls.length}`), base: base(`e${calls.length}`) };
  };
  return { calls, stored };
}

describe("a save of a note", () => {
  test("has the base of the text that the editor was made from, and then the save before", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store();
    saving.change(doc("ab"));
    expect(saving.get().isOpen).toBe(true);
    await saving.save(stored);
    expect(saving.get()).toEqual({ isOpen: false, why: null, isNewer: false, isKept: false });
    saving.change(doc("abc"));
    await saving.save(stored);
    expect(calls).toEqual([
      { text: "ab", base: "b0", settles: [] },
      { text: "abc", base: "e1", settles: [] },
    ]);
  });

  test("keeps the base when the user saw a newer text arrive", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store();
    saving.change(doc("ab"));
    saving.see(cell("other"));
    await saving.save(stored);
    expect(calls[0]?.base).toBe("b0");
  });

  test("does not happen when the text is the stored one", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store();
    await saving.save(stored);
    saving.change(doc("ab"));
    saving.change(doc("a"));
    await saving.save(stored);
    expect(calls).toEqual([]);
    expect(saving.get().isOpen).toBe(false);
  });

  test("that failed leaves the text open with the reason, and the next one tries again", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store({ why: "too long" }, new Error("no answer"));
    saving.change(doc("ab"));
    await saving.save(stored);
    expect(saving.get()).toMatchObject({ isOpen: true, why: "too long" });
    await saving.save(stored);
    expect(saving.get()).toMatchObject({ isOpen: true, why: "no answer" });
    await saving.save(stored);
    expect(saving.get()).toMatchObject({ isOpen: false, why: null });
    expect(calls.map(({ base }) => base)).toEqual(["b0", "b0", "b0"]);
  });

  test("leaves the keys open that were typed while it ran", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const gate = Promise.withResolvers<void>();
    const { calls, stored } = store();
    saving.change(doc("ab"));
    const first = saving.save(async (...given) => {
      await gate.promise;
      return stored(...given);
    });
    await Promise.resolve();
    expect(saving.get().isOpen).toBe(true);
    saving.change(doc("abc"));
    gate.resolve();
    await first;
    expect(saving.get().isOpen).toBe(true);
    await saving.save(stored);
    expect(saving.get().isOpen).toBe(false);
    expect(calls.map(({ text }) => text)).toEqual(["ab", "abc"]);
  });

  test("runs after the one before", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const gate = Promise.withResolvers<void>();
    const { calls, stored } = store();
    saving.change(doc("ab"));
    const first = saving.save(async (...given) => {
      await gate.promise;
      return stored(...given);
    });
    await Promise.resolve();
    saving.change(doc("abc"));
    const second = saving.save(stored);
    gate.resolve();
    await Promise.all([first, second]);
    expect(calls.map(({ base }) => base)).toEqual(["b0", "e1"]);
  });

  test("that the device refused keeps the base, and the next one takes its place", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store(
      { id: id("e1"), base: null },
      { why: "disk full" },
      { id: id("e2"), base: null },
    );
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.see(cell("b0", "e1"));
    expect(saving.get()).toMatchObject({ isOpen: false, isKept: true, isNewer: false });
    saving.change(doc("abc"));
    await saving.save(stored);
    await saving.save(stored);
    saving.change(doc("abcd"));
    await saving.save(stored);
    saving.change(doc("abcde"));
    await saving.save(stored);
    expect(calls.slice(1)).toEqual([
      { text: "abc", base: "b0", settles: ["e1"] },
      { text: "abc", base: "b0", settles: ["e1"] },
      { text: "abcd", base: "b0", settles: ["e2"] },
      { text: "abcde", base: "e4", settles: [] },
    ]);
    saving.see(cell("b0", "e2"));
    expect(saving.get()).toMatchObject({ isOpen: false, isKept: true });
  });

  test("that the user saw as saved is not settled by a later one, also once it was refused", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store(
      { id: id("e1"), base: base("e1") },
      { id: id("e2"), base: null },
    );
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.see(cell("theirs", "e1"));
    for (const text of ["something else", "something else again"]) {
      saving.change(doc(text));
      await saving.save(stored);
    }
    expect(calls.slice(1).map(({ base, settles }) => [base, settles])).toEqual([
      ["e1", []],
      ["e1", ["e2"]],
    ]);
  });

  test("of an editor that took the newer version settles nothing from before", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store({ id: id("e1"), base: null });
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.follow(cell("theirs", "e1"), doc("theirs"));
    saving.change(doc("theirs and mine"));
    await saving.save(stored);
    expect(calls[1]).toEqual({ text: "theirs and mine", base: "theirs", settles: [] });
  });
});

describe("a newer version of an open note", () => {
  test("is none when the cell holds a save of this editor", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { stored } = store();
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.see(cell("b0"));
    expect(saving.get().isNewer).toBe(false);
    saving.see(cell("e1"));
    expect(saving.get().isNewer).toBe(false);
    expect(saving.canFollow).toBe(false);
  });

  test("is one when the cell holds another version", () => {
    const saving = new Saving(cell("b0"), doc("a"));
    saving.see(cell("other"));
    expect(saving.get().isNewer).toBe(true);
    expect(saving.canFollow).toBe(true);
  });

  test("is not followed while a text is open", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    saving.change(doc("ab"));
    saving.see(cell("other"));
    expect(saving.get()).toMatchObject({ isNewer: true, isOpen: true });
    expect(saving.canFollow).toBe(false);
  });

  test("is not followed while a save of this editor waits for a decision", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { stored } = store();
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.see(cell("other", "e1"));
    expect(saving.get()).toMatchObject({ isNewer: true, isKept: true, isOpen: false });
    expect(saving.canFollow).toBe(false);
  });

  test("becomes the text of the editor when the user takes it", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const { calls, stored } = store();
    saving.change(doc("ab"));
    await saving.save(stored);
    saving.follow(cell("other", "e1"), doc("theirs"));
    expect(saving.get()).toEqual({ isOpen: false, why: null, isNewer: false, isKept: false });
    saving.change(doc("theirs and mine"));
    await saving.save(stored);
    expect(calls[1]).toEqual({ text: "theirs and mine", base: "other", settles: [] });
  });

  test("taken while a save runs is not undone by the answer", async () => {
    const saving = new Saving(cell("b0"), doc("a"));
    const gate = Promise.withResolvers<void>();
    saving.change(doc("ab"));
    const first = saving.save(async () => {
      await gate.promise;
      return { id: id("e1"), base: base("e1") };
    });
    await Promise.resolve();
    saving.follow(cell("other"), doc("theirs"));
    gate.resolve();
    await first;
    const { calls, stored } = store();
    saving.change(doc("theirs!"));
    await saving.save(stored);
    expect(calls[0]).toEqual({ text: "theirs!", base: "other", settles: [] });
  });
});

test("a save is due a pause after the last key, and at the latest a while after the first", () => {
  expect(dueAt(0, 0)).toBe(PAUSE);
  expect(dueAt(0, 900)).toBe(900 + PAUSE);
  expect(dueAt(0, LONGEST - 1)).toBe(LONGEST);
  expect(dueAt(0, LONGEST + 500)).toBe(LONGEST);
});
