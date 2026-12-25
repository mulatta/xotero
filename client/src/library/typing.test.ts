import { describe, expect, test } from "vitest";
import { commandId } from "../../test/rows.ts";
import type { Base } from "../core/command.ts";
import { type Here, type Store, Texts, Typing } from "./typing.ts";

const base = (n: number) => ({ version: commandId(n) }) as Base;
const cell = (value: string | null, n: number): Here<string> => ({
  text: "here",
  value,
  base: base(n),
  from: "server",
  kept: [],
});

function begun(value: string | null = "Old", n = 1) {
  const typing = new Typing(cell(value, n), "");
  const stored: [string, Base][] = [];
  const store: Store<string> = async (text, on) => {
    stored.push([text, on]);
    return { base: base(100 + stored.length) };
  };
  return { typing, stored, store, shows: () => typing.get().value };
}

describe("a text in a field", () => {
  test("is stored when the field is left, on the base that the user saw", async () => {
    const { typing, stored, store, shows } = begun();
    typing.change("New");
    typing.see(cell("Theirs", 2));
    expect(shows()).toBe("New");
    await typing.leave(store);
    expect(stored).toEqual([["New", base(1)]]);
  });

  test("begins on the newest value, not on the first one", async () => {
    const { typing, stored, store, shows } = begun();
    typing.see(cell("Theirs", 2));
    expect(shows()).toBe("Theirs");
    typing.change("New");
    await typing.leave(store);
    expect(stored).toEqual([["New", base(2)]]);
  });

  test("is not stored when it did not change", async () => {
    const { typing, stored, store } = begun(null);
    await typing.leave(store);
    typing.change("a");
    typing.change("");
    expect(typing.get().isOpen).toBe(false);
    await typing.leave(store);
    expect(stored).toEqual([]);
  });

  test("goes back to the stored one", async () => {
    const { typing, stored, store, shows } = begun();
    typing.change("New");
    typing.cancel();
    expect(shows()).toBe("Old");
    await typing.leave(store);
    expect(stored).toEqual([]);
  });

  test("stays on the screen until the device answers with it", async () => {
    const { typing, store, shows } = begun();
    typing.change("New");
    await typing.leave(store);
    expect(shows()).toBe("New");
    expect(typing.get().isOpen).toBe(false);
    typing.see(cell("New", 101));
    typing.see(cell("Newer", 102));
    expect(shows()).toBe("Newer");
  });

  test("builds on the edit before it, also when that one is still being stored", async () => {
    const { typing, stored, store } = begun();
    typing.change("One");
    const first = typing.leave(store);
    await Promise.resolve();
    typing.change("Two");
    await Promise.all([first, typing.leave(store)]);
    typing.change("Three");
    await typing.leave(store);
    expect(stored).toEqual([
      ["One", base(1)],
      ["Two", base(101)],
      ["Three", base(102)],
    ]);
  });

  test("that breaks a rule stays with the reason until it is changed", async () => {
    const { typing, shows } = begun();
    typing.change("Bad");
    await typing.leave(async () => ({ why: "too long" }));
    typing.see(cell("Theirs", 2));
    expect(typing.get()).toEqual({ value: "Bad", why: "too long", isOpen: true });
    typing.change("Better");
    expect(typing.get().why).toBeNull();
    expect(shows()).toBe("Better");
  });

  test("does not get the reason of the text before it", async () => {
    const { typing } = begun();
    typing.change("Bad");
    const first = typing.leave(async () => ({ why: "too long" }));
    await Promise.resolve();
    typing.change("Better");
    await first;
    expect(typing.get()).toEqual({ value: "Better", why: null, isOpen: true });
  });
});

test("a text that could not be stored is there when its field comes back", async () => {
  const texts = new Texts();
  const make = () => begun().typing;
  const first = texts.of("title", make);
  first.change("Bad");
  await first.leave(async () => ({ why: "too long" }));
  texts.close("title");
  expect(texts.isOpen).toBe(true);
  expect(texts.of("title", make).get()).toMatchObject({ value: "Bad", why: "too long" });
  first.cancel();
  texts.close("title");
  expect(texts.isOpen).toBe(false);
  expect(texts.of("title", make)).not.toBe(first);
});
