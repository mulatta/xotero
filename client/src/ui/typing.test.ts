import type { Node as Doc } from "prosemirror-model";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { commandId } from "../../test/rows.ts";
import type { CommandId, Creator } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import { people } from "../library/creators.tsx";
import { noteText } from "../library/note.tsx";
import { tagText } from "../library/tags.tsx";
import { comment } from "../reader/list.tsx";
import type { TextsOfPage } from "../host/parting.ts";
import { Form } from "./form.ts";
import { shared } from "./texts.ts";
import {
  field,
  type Here,
  type Kind,
  LONGEST,
  PAUSE,
  type Refused,
  type Stored,
  Texts,
  heldTexts,
  saveTexts,
  textsOf,
  Typing,
  watchTexts,
} from "./typing.ts";

const base = (n: number) => ({ version: commandId(n) }) as Base;
const cell = <V>(value: V, n: number, ...kept: number[]): Here<V> => ({
  text: "here",
  value,
  base: base(n),
  from: "server",
  kept: kept.map((one) => commandId(one)),
});
const tick = () => vi.advanceTimersByTimeAsync(0);

interface Way<V, C> {
  readonly kind: Kind<V, C>;
  written(text: string): C;
  said(value: V): string;
}

const plain = (kind: Kind<string>): Way<string, string> => ({
  kind,
  written: (text) => text,
  said: (value) => value,
});
const ways = {
  field: plain(field),
  creators: {
    kind: people,
    written: (name) => [{ role: "author", name }],
    said: ([one]) => one?.name ?? "",
  } satisfies Way<Creator[], Creator[]>,
  comment: plain(comment),
  note: {
    kind: noteText,
    written: (text) => `<p>${text}</p>`,
    said: (doc) => doc.textContent,
  } satisfies Way<Doc, string>,
};
type Name = keyof typeof ways;

function desk<V, C>({ kind, written, said }: Way<V, C>, isBegun = false) {
  const sent: string[] = [];
  const open: PromiseWithResolvers<Stored>[] = [];
  const at = (text: string, n: number, ...kept: number[]) => cell(written(text), n, ...kept);
  const nameOf = (id: CommandId | null) =>
    Array.from({ length: 20 }, (_, n) => n).find((n) => commandId(n) === id);
  let begun = 0;
  const begin = () => {
    begun += 1;
    return begun;
  };
  const store = (value: V, { version }: Base, settles: readonly CommandId[], draft?: number) => {
    const instead = settles.length > 0 ? ` instead of ${settles.map(nameOf)}` : "";
    const from = isBegun ? ` from key ${draft}` : "";
    sent.push(`${said(value)} on ${nameOf(version)}${instead}${from}`);
    const gate = Promise.withResolvers<Stored>();
    open.push(gate);
    return gate.promise;
  };
  const typing = isBegun
    ? new Typing<V, C, number>(kind, at("Old", 0), store, begin)
    : new Typing<V, C>(kind, at("Old", 0), store);
  const answer = (stored: Stored) => open.shift()?.resolve(stored);
  return {
    typing,
    sent,
    shows: () => ({ text: said(typing.value), ...typing.get() }),
    does: {
      types: (text: string) => typing.change(kind.read(at(text, 0))),
      sees: (text: string, n: number, ...kept: number[]) => typing.see(at(text, n, ...kept)),
      follows: (text: string, n: number, ...kept: number[]) => typing.follow(at(text, n, ...kept)),
      asks: () => void typing.save(),
      cancels: () => typing.cancel(),
      saved: (n: number) => answer({ base: base(n) }),
      away: (n: number) => answer({ away: [commandId(n)] }),
      fails: (why: string) => answer({ why }),
      breaks: () => open.shift()?.reject(new Error("no answer")),
    },
  };
}

type Does = ReturnType<typeof desk>["does"];
type Step = { [K in keyof Does]: readonly [K, ...Parameters<Does[K]>] }[keyof Does];
interface Shows {
  readonly text: string;
  readonly isOpen?: boolean;
  readonly why?: string | null;
  readonly isNewer?: boolean;
  readonly isKept?: boolean;
}
interface Case {
  readonly it: string;
  readonly steps: readonly Step[];
  readonly sent: readonly string[];
  readonly shows: Shows;
  readonly timed?: Partial<Shows>;
  readonly note?: Partial<Shows>;
  readonly sentOfNote?: readonly string[];
}

const cases: readonly Case[] = [
  {
    it: "is saved on the version that the user saw, and not on a newer one",
    steps: [["types", "New"], ["sees", "Theirs", 5], ["asks"]],
    sent: ["New on 0"],
    shows: { text: "New", isOpen: true, isNewer: true },
  },
  {
    it: "begins on the value that is on the screen",
    steps: [["sees", "Theirs", 5], ["types", "New"], ["asks"]],
    sent: ["New on 5"],
    shows: { text: "New", isOpen: true },
    sentOfNote: ["New on 0"],
    note: { isNewer: true },
  },
  {
    it: "follows a newer value while nothing is typed, but not under an editor",
    steps: [["sees", "Theirs", 5]],
    sent: [],
    shows: { text: "Theirs" },
    note: { text: "Old", isNewer: true },
  },
  {
    it: "is not sent when it is the stored one",
    steps: [["asks"], ["types", "New"], ["types", "Old"], ["asks"]],
    sent: [],
    shows: { text: "Old" },
  },
  {
    it: "does not change under the keys of a user who is back at the stored one",
    steps: [
      ["types", "New"],
      ["types", "Old"],
      ["sees", "Theirs", 5],
    ],
    sent: [],
    shows: { text: "Old", isOpen: true, isNewer: true },
  },
  {
    it: "shows the newer value when the user is done at the stored one",
    steps: [["types", "New"], ["types", "Old"], ["sees", "Theirs", 5], ["asks"]],
    sent: [],
    shows: { text: "Theirs" },
    note: { text: "Old", isNewer: true },
  },
  {
    it: "is gone when the user takes it back",
    steps: [["types", "New"], ["cancels"], ["asks"]],
    sent: [],
    shows: { text: "Old" },
  },
  {
    it: "stays on the screen until the device answers with it",
    steps: [["types", "New"], ["asks"], ["saved", 9]],
    sent: ["New on 0"],
    shows: { text: "New" },
  },
  {
    it: "leaves the place to what comes after it",
    steps: [["types", "New"], ["asks"], ["saved", 9], ["sees", "New", 9], ["sees", "Newer", 10]],
    sent: ["New on 0"],
    shows: { text: "Newer" },
    note: { text: "New", isNewer: true },
  },
  {
    it: "is not replaced by an answer that is older than its save",
    steps: [["types", "New"], ["asks"], ["sees", "Old", 0], ["saved", 9]],
    sent: ["New on 0"],
    shows: { text: "New" },
  },
  {
    it: "goes back to the user's own save and not to the value before it",
    steps: [
      ["types", "New"],
      ["asks"],
      ["sees", "Old", 0],
      ["saved", 9],
      ["types", "Newer"],
      ["cancels"],
      ["types", "Newest"],
      ["asks"],
    ],
    sent: ["New on 0", "Newest on 9"],
    shows: { text: "Newest", isOpen: true },
  },
  {
    it: "builds on the save before it, also when that one still runs",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Two"],
      ["asks"],
      ["saved", 8],
      ["saved", 9],
      ["types", "Three"],
      ["asks"],
    ],
    sent: ["One on 0", "Two on 8", "Three on 9"],
    shows: { text: "Three", isOpen: true },
  },
  {
    it: "is saved once, however often somebody asks",
    steps: [["types", "New"], ["asks"], ["asks"], ["saved", 9], ["asks"]],
    sent: ["New on 0"],
    shows: { text: "New" },
  },
  {
    it: "stays open when it was typed during a save",
    steps: [["types", "One"], ["asks"], ["types", "Two"], ["saved", 9]],
    sent: ["One on 0"],
    shows: { text: "Two", isOpen: true },
  },
  {
    it: "goes out as it was when the save was asked for, and what came after waits",
    steps: [["types", "One"], ["asks"], ["asks"], ["types", "Two"], ["saved", 9]],
    sent: ["One on 0"],
    shows: { text: "Two", isOpen: true },
  },
  {
    it: "typed during a save goes out as it was asked for, before what came after it",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Two"],
      ["asks"],
      ["types", "Three"],
      ["saved", 8],
      ["saved", 9],
    ],
    sent: ["One on 0", "Two on 8"],
    shows: { text: "Three", isOpen: true },
  },
  {
    it: "typed during a save goes out as it was asked for, also when the user types the first words again",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Two"],
      ["asks"],
      ["types", "One"],
      ["saved", 8],
      ["saved", 9],
    ],
    sent: ["One on 0", "Two on 8"],
    shows: { text: "One", isOpen: true },
  },
  {
    it: "stays open when it comes back to the saved words during a save",
    steps: [["types", "One"], ["asks"], ["types", "Ones"], ["saved", 9], ["types", "One"]],
    sent: ["One on 0"],
    shows: { text: "One", isOpen: true },
  },
  {
    it: "that came back to the saved words sends nothing when it is saved",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Ones"],
      ["saved", 9],
      ["types", "One"],
      ["asks"],
    ],
    sent: ["One on 0"],
    shows: { text: "One" },
  },
  {
    it: "is taken back at the store too when the user takes it back during the save",
    steps: [["types", "New"], ["asks"], ["cancels"], ["saved", 9], ["asks"]],
    sent: ["New on 0", "Old on 9"],
    shows: { text: "Old", isOpen: true },
  },
  {
    it: "that is not saved stays with the reason, whatever comes",
    steps: [["types", "Bad"], ["asks"], ["fails", "too long"], ["sees", "Theirs", 5]],
    sent: ["Bad on 0"],
    shows: { text: "Bad", isOpen: true, why: "too long", isNewer: true },
  },
  {
    it: "loses the reason with the next key, unless it is saved while the user types",
    steps: [["types", "Bad"], ["asks"], ["fails", "too long"], ["types", "Better"]],
    sent: ["Bad on 0"],
    shows: { text: "Better", isOpen: true },
    timed: { why: "too long" },
  },
  {
    it: "that was typed during a save does not get the reason of the one before",
    steps: [["types", "Bad"], ["asks"], ["types", "Better"], ["fails", "too long"]],
    sent: ["Bad on 0"],
    shows: { text: "Better", isOpen: true },
    timed: { why: "too long" },
  },
  {
    it: "that was typed during a save that failed goes out when somebody asked for it",
    steps: [["types", "Bad"], ["asks"], ["types", "Better"], ["asks"], ["fails", "too long"]],
    sent: ["Bad on 0", "Better on 0"],
    shows: { text: "Better", isOpen: true },
    timed: { why: "too long" },
  },
  {
    it: "that was refused while a later one waited gives way when the later one is stored",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Two"],
      ["asks"],
      ["fails", "too long"],
      ["saved", 9],
    ],
    sent: ["One on 0", "Two on 0"],
    shows: { text: "Two" },
  },
  {
    it: "that was refused while a later one waited gives way when the later one is refused at once",
    steps: [
      ["types", "One"],
      ["asks"],
      ["types", "Two"],
      ["asks"],
      ["fails", "too long"],
      ["away", 8],
    ],
    sent: ["One on 0", "Two on 0"],
    shows: { text: "Old" },
    note: { text: "Two" },
  },
  {
    it: "has no reason any more once a later try saved it",
    steps: [
      ["types", "New"],
      ["asks"],
      ["fails", "disk full"],
      ["asks"],
      ["sees", "New", 9],
      ["saved", 9],
    ],
    sent: ["New on 0", "New on 0"],
    shows: { text: "New" },
  },
  {
    it: "has no reason any more once it is back at the stored one",
    steps: [["types", "Bad"], ["asks"], ["fails", "too long"], ["types", "Old"]],
    sent: ["Bad on 0"],
    shows: { text: "Old", isOpen: true },
  },
  {
    it: "that the device refused at once is in the place to decide, and an editor keeps it",
    steps: [["types", "Mine"], ["asks"], ["away", 9]],
    sent: ["Mine on 0"],
    shows: { text: "Old" },
    note: { text: "Mine" },
  },
  {
    it: "after a refused one takes its place only in an editor",
    steps: [
      ["types", "Mine"],
      ["asks"],
      ["away", 9],
      ["sees", "Old", 0, 9],
      ["types", "More"],
      ["asks"],
    ],
    sent: ["Mine on 0", "More on 0"],
    shows: { text: "More", isOpen: true },
    sentOfNote: ["Mine on 0", "More on 0 instead of 9"],
    note: { isKept: true },
  },
  {
    it: "that was typed while the one before was refused goes out too",
    steps: [["types", "One"], ["asks"], ["types", "Two"], ["asks"], ["away", 8], ["away", 9]],
    sent: ["One on 0", "Two on 0 instead of 8"],
    shows: { text: "Old" },
    note: { text: "Two" },
  },
  {
    it: "that was refused before the answer of its save came leaves the place to the server's",
    steps: [["types", "Mine"], ["asks"], ["sees", "Theirs", 5, 9], ["saved", 9]],
    sent: ["Mine on 0"],
    shows: { text: "Theirs" },
    note: { text: "Mine", isNewer: true, isKept: true },
  },
  {
    it: "settles a refused one until it is stored itself, and no longer",
    steps: [
      ["types", "One"],
      ["asks"],
      ["away", 7],
      ["types", "Two"],
      ["asks"],
      ["fails", "disk full"],
      ["asks"],
      ["saved", 9],
      ["types", "Three"],
      ["asks"],
    ],
    sent: ["One on 0", "Two on 0", "Two on 0", "Three on 9"],
    shows: { text: "Three", isOpen: true },
    sentOfNote: ["One on 0", "Two on 0 instead of 7", "Two on 0 instead of 7", "Three on 9"],
  },
  {
    it: "that waited when the screen opened, and was refused since, is not a save of this screen",
    steps: [["sees", "Theirs", 5, 0]],
    sent: [],
    shows: { text: "Theirs" },
    note: { text: "Old", isNewer: true },
  },
  {
    it: "that was saved, and refused later, is settled by no later one",
    steps: [
      ["types", "Mine"],
      ["asks"],
      ["saved", 1],
      ["sees", "Theirs", 5, 1],
      ["types", "One"],
      ["asks"],
      ["away", 2],
      ["types", "Two"],
      ["asks"],
    ],
    sent: ["Mine on 0", "One on 5", "Two on 5"],
    shows: { text: "Two", isOpen: true },
    sentOfNote: ["Mine on 0", "One on 1", "Two on 1 instead of 2"],
    note: { isNewer: true, isKept: true },
  },
];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function played(name: Name, steps: readonly Step[], isBegun = false) {
  const { does, sent, shows } = desk(ways[name] as Way<unknown, unknown>, isBegun);
  for (const [step, ...given] of steps) {
    (does[step] as (...given: unknown[]) => void)(...given);
    await tick();
  }
  return { sent, shows: shows() };
}

const quiet = { isOpen: false, why: null, isNewer: false, isKept: false };

describe.each(Object.keys(ways) as Name[])("a text of the kind %s", (name) => {
  test.each(cases)("$it", async ({ steps, sent, shows, timed, note, sentOfNote }) => {
    const isNote = name === "note";
    expect(await played(name, steps)).toEqual({
      sent: (isNote ? sentOfNote : undefined) ?? sent,
      shows: {
        ...quiet,
        ...shows,
        ...(ways[name].kind.isTimed ? timed : {}),
        ...(isNote ? note : {}),
      },
    });
  });

  test.each<{ it: string; steps: readonly Step[]; sent: readonly string[] }>([
    {
      it: "keeps what its first key read, also when it comes back to the saved words",
      steps: [
        ["types", "art"],
        ["asks"],
        ["types", "arts"],
        ["saved", 9],
        ["types", "art"],
        ["types", "artist"],
        ["asks"],
      ],
      sent: ["art on 0 from key 1", "artist on 9 from key 2"],
    },
    {
      it: "that is not taken keeps what its first key read",
      steps: [["types", "Bad"], ["asks"], ["fails", "too long"], ["types", "Better"], ["asks"]],
      sent: ["Bad on 0 from key 1", "Better on 0 from key 1"],
    },
    {
      it: "that is taken back reads again at the next key",
      steps: [["types", "One"], ["cancels"], ["types", "Two"], ["asks"]],
      sent: ["Two on 0 from key 2"],
    },
    {
      it: "that is taken back during a save reads again for the words it takes back",
      steps: [["types", "New"], ["asks"], ["cancels"], ["saved", 9], ["asks"]],
      sent: ["New on 0 from key 1", "Old on 9 from key 2"],
    },
  ])("$it", async ({ steps, sent }) => {
    expect((await played(name, steps, true)).sent).toEqual(sent);
  });

  test("stays with a reason when the store breaks, and goes out with the next try", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { does, sent, shows } = desk(ways[name] as Way<unknown, unknown>);
    does.types("New");
    does.asks();
    await tick();
    does.breaks();
    await tick();
    expect(shows()).toMatchObject({ text: "New", isOpen: true, why: shared.unsaved.failed });
    expect(said).toHaveBeenCalledTimes(1);
    does.asks();
    await tick();
    does.saved(9);
    await tick();
    expect(shows()).toEqual({ ...quiet, text: "New" });
    expect(sent).toEqual(["New on 0", "New on 0"]);
  });
});

test.each(["comment", "note"] as const)("a %s is saved while the user types", async (name) => {
  const { does, sent } = desk(ways[name] as Way<unknown, unknown>);
  does.types("One");
  await vi.advanceTimersByTimeAsync(PAUSE - 1);
  expect(sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual(["One on 0"]);
  does.saved(1);
  for (let ms = 0; ms < LONGEST; ms += PAUSE / 2) {
    expect(sent).toHaveLength(1);
    does.types(`Two ${ms}`);
    await vi.advanceTimersByTimeAsync(PAUSE / 2);
  }
  expect(sent).toEqual(["One on 0", `Two ${LONGEST - PAUSE / 2} on 1`]);
});

test.each(["field", "creators"] as const)("a text of %s waits until it is left", async (name) => {
  const { does, sent } = desk(ways[name] as Way<unknown, unknown>);
  does.types("One");
  await vi.advanceTimersByTimeAsync(10 * LONGEST);
  expect(sent).toEqual([]);
});

describe("a newer version of an open note", () => {
  test("may take the place of a text that is saved, and of no other", async () => {
    const { typing, does } = desk(ways.note);
    expect(typing.canFollow).toBe(false);
    does.sees("Theirs", 5);
    expect(typing.canFollow).toBe(true);
    does.types("Mine");
    expect(typing.canFollow).toBe(false);
    does.asks();
    await tick();
    expect(typing.canFollow).toBe(false);
    does.saved(9);
    await tick();
    expect(typing.canFollow).toBe(true);
    does.sees("Mine", 9);
    expect(typing.canFollow).toBe(false);
    does.sees("Theirs", 5, 9);
    expect(typing.canFollow).toBe(false);
  });

  test("that the user takes is what the next save builds on, and settles nothing", async () => {
    const steps: readonly Step[] = [["types", "Mine"], ["asks"], ["away", 9]];
    const after: readonly Step[] = [["follows", "Theirs", 5, 9], ["types", "Both"], ["asks"]];
    expect(await played("note", [...steps, ...after])).toEqual({
      sent: ["Mine on 0", "Both on 5"],
      shows: { ...quiet, text: "Both", isOpen: true },
    });
  });

  test("that the user takes while a save runs is not undone by its answer", async () => {
    const steps: readonly Step[] = [["types", "Mine"], ["asks"], ["follows", "Theirs", 5]];
    const after: readonly Step[] = [["types", "Both"], ["asks"], ["saved", 9]];
    expect(await played("note", [...steps, ...after])).toEqual({
      sent: ["Mine on 0", "Both on 5"],
      shows: { ...quiet, text: "Both", isOpen: true },
    });
  });
});

test("a text that goes to another place leaves its field empty for what is typed meanwhile", async () => {
  const gate = Promise.withResolvers<Stored>();
  const typing = new Typing(field, cell("", 0), () => gate.promise);
  typing.change("ice");
  const saving = typing.save();
  await tick();
  typing.change("snow");
  gate.resolve({ away: [] });
  await saving;
  expect(typing.value).toBe("snow");
  typing.change("ice");
  await typing.save();
  expect(typing.value).toBe("");
});

describe("a text of a tag", () => {
  function tagging() {
    const sent: string[] = [];
    const open: PromiseWithResolvers<Stored>[] = [];
    let begun = 0;
    const store = (words: string, _: Base, __: readonly CommandId[], key: number) => {
      sent.push(`${words} from key ${key}`);
      const gate = Promise.withResolvers<Stored>();
      open.push(gate);
      return gate.promise;
    };
    const typing = new Typing(tagText, cell("", 0), store, () => {
      begun += 1;
      return begun;
    });
    const answer = async (stored: Stored) => {
      open.shift()?.resolve(stored);
      await tick();
    };
    const shows = () => ({ text: typing.value, ...typing.get() });
    return { typing, sent, answer, shows };
  }

  test("rests empty after its saves, so Escape during one brings no tag before it back", async () => {
    const { typing, sent, answer, shows } = tagging();
    typing.change("art");
    void typing.save();
    await tick();
    typing.change("arts");
    await answer({ away: [] });
    void typing.save();
    await tick();
    typing.cancel();
    expect(typing.value).toBe("");
    await answer({ away: [] });
    await typing.save();
    expect(sent).toEqual(["art from key 1", "arts from key 2"]);
    expect(shows()).toEqual({ ...quiet, text: "" });
  });

  test("that is refused stays with its reason and its first key when a later one is taken", async () => {
    const { typing, sent, answer, shows } = tagging();
    typing.change("long");
    void typing.save();
    await tick();
    typing.change("rain");
    void typing.save();
    await tick();
    await answer({ why: "too long" });
    await answer({ away: [] });
    expect(shows()).toEqual({ ...quiet, text: "long", isOpen: true, why: "too long" });
    void typing.save();
    await tick();
    expect(sent).toEqual(["long from key 1", "rain from key 2", "long from key 1"]);
    await answer({ why: "too long" });
    expect(shows()).toEqual({ ...quiet, text: "long", isOpen: true, why: "too long" });
    typing.cancel();
    expect(shows()).toEqual({ ...quiet, text: "" });
  });
});

describe("the texts of a place", () => {
  const long: Stored = { why: "too long" };
  const make = (stored: Stored = long) => new Typing(field, cell("Old", 0), async () => stored);

  test("keep one that was not saved for the field that comes back", async () => {
    const texts = new Texts();
    const typing = texts.of("title", make);
    typing.change("Bad");
    await typing.save();
    texts.close("title");
    expect(texts.isOpen).toBe(true);
    expect(texts.of("title", make)).toBe(typing);
    expect(texts.shown("title")).toBe("Bad");
    typing.cancel();
    texts.close("title");
    expect(texts.isOpen).toBe(false);
    expect(texts.of("title", make)).not.toBe(typing);
  });

  test("keep one that the user came back to before its save ended", async () => {
    const texts = new Texts();
    const typing = texts.of("title", () => make({ base: base(9) }));
    typing.change("New");
    const left = typing.save().then(() => texts.close("title"));
    expect(texts.of("title", make)).toBe(typing);
    await left;
    typing.change("Newer");
    expect(texts.isOpen).toBe(true);
    expect(texts.of("title", make)).toBe(typing);
  });

  test("name those that were not saved, until they are saved or given up", async () => {
    const texts = new Texts();
    const heard = vi.fn();
    texts.subscribe(heard);
    const typing = texts.of("one", make);
    texts.of("other", make).change("Not asked");
    typing.change("Bad");
    expect(texts.refused().size).toBe(0);
    await typing.save();
    const named: [string, Refused<string>][] = [["one", { value: "Bad", why: "too long" }]];
    expect([...texts.refused()]).toEqual(named);
    expect(heard).toHaveBeenCalledTimes(1);
    const before = texts.refused();
    typing.see(cell("Theirs", 5));
    expect(texts.refused()).toBe(before);
    typing.store = async () => ({ base: base(9) });
    await typing.save();
    expect(texts.refused().size).toBe(0);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  test("are gone when the user gives them up, also after the screen closed", async () => {
    const texts = new Texts();
    const typing = texts.of("one", make);
    typing.change("Bad");
    await texts.save();
    texts.cancel();
    await typing.save();
    expect(texts.isOpen).toBe(false);
    expect(texts.refused().size).toBe(0);
  });

  test("are those of one client and one place", () => {
    const [client, other] = [{}, {}];
    expect(textsOf(client, "home")).toBe(textsOf(client, "home"));
    expect(textsOf(client, "home")).not.toBe(textsOf(client, "group"));
    expect(textsOf(client, "home")).not.toBe(textsOf(other, "home"));
  });
});

test("the texts of an account are saved, and those that are not are counted", async () => {
  const client = {};
  const type = (place: string, key: string, answer: Stored) => {
    const typing = textsOf(client, place).of(
      key,
      () => new Typing(field, cell("Old", 0), async () => answer),
    );
    typing.change("New");
    return typing;
  };
  const good = type("home", "title", { base: base(9) });
  type("home", "extra", { why: "too long" });
  type("group", "extra", { why: "too long" });
  expect(heldTexts(client).open).toBe(3);
  await saveTexts(client);
  expect(heldTexts(client).open).toBe(2);
  expect(good.get().isOpen).toBe(false);
  expect(heldTexts({})).toEqual({ open: 0, mark: 0 });
});

describe("the mark of the texts of an account", () => {
  const open = (answer: () => Promise<Stored>) => {
    const client = {};
    const typing = textsOf(client, "home").of(
      "title",
      () => new Typing(field, cell("Old", 0), answer),
    );
    const mark = () => heldTexts(client).mark;
    return { client, typing, mark };
  };
  const refuses = async (): Promise<Stored> => ({ why: "too long" });

  test("changes when a text is typed, typed on, taken back or put in the place of another", () => {
    const { client, typing, mark } = open(refuses);
    const name = textsOf(client, "a dialog").of("name", () => new Form(""));
    const marks = [mark()];
    for (const change of [
      () => typing.change("New"),
      () => typing.change("Newer"),
      () => name.change("Coasts"),
      () => typing.cancel(),
      () => typing.change("New"),
      () => name.cancel(),
    ]) {
      change();
      marks.push(mark());
    }
    expect(new Set(marks).size).toBe(marks.length);
  });

  test("changes when a text is saved, and not when a save is refused", async () => {
    const answers: Stored[] = [{ why: "too long" }, { why: "too long" }, { base: base(9) }];
    const { client, typing, mark } = open(async () => answers.shift() ?? { why: "" });
    typing.change("New");
    const typed = mark();
    await saveTexts(client);
    await saveTexts(client);
    expect(mark()).toBe(typed);
    await saveTexts(client);
    expect(heldTexts(client).open).toBe(0);
    expect(mark()).not.toBe(typed);
  });

  test("stays when nothing that was typed changes", () => {
    const { typing, mark } = open(refuses);
    typing.see(cell("Theirs", 5));
    typing.cancel();
    expect(mark()).toBe(0);
    typing.change("New");
    const typed = mark();
    typing.see(cell("Again theirs", 6));
    expect(mark()).toBe(typed);
  });
});

describe("the end of a tab", () => {
  const alone = { typed: () => () => {} };
  const page = () => {
    const [client, tab] = [{ ...alone }, new EventTarget()];
    const stored = vi.fn(async (): Promise<Stored> => ({ why: "too long" }));
    const typing = textsOf(client, "home").of(
      "title",
      () => new Typing(field, cell("Old", 0), stored),
    );
    const tell = (name: string) => tab.dispatchEvent(new Event(name, { cancelable: true }));
    return { typing, stored, tell, stop: watchTexts(client, tab) };
  };

  test("is not free while a text is not saved, wherever the user is", async () => {
    const { typing, tell, stop } = page();
    expect(tell("beforeunload")).toBe(true);
    typing.change("Bad");
    expect(tell("beforeunload")).toBe(false);
    await typing.save();
    expect(tell("beforeunload")).toBe(false);
    typing.cancel();
    expect(tell("beforeunload")).toBe(true);
    typing.change("Bad");
    stop();
    expect(tell("beforeunload")).toBe(true);
  });

  test("saves what is typed while the browser asks, and not when a script does", async () => {
    const client = { ...alone };
    const stored = vi.fn(async (): Promise<Stored> => ({ base: base(9) }));
    const typing = textsOf(client, "home").of(
      "title",
      () => new Typing(field, cell("Old", 0), stored),
    );
    const heard = new Map<string, (event: object) => void>();
    const addEventListener = (name: string, hear: unknown) =>
      heard.set(name, hear as (event: object) => void);
    watchTexts(client, { addEventListener, removeEventListener: () => {} });
    typing.change("New");
    const preventDefault = vi.fn();
    for (const isTrusted of [false, true]) {
      expect(stored).not.toHaveBeenCalled();
      heard.get("beforeunload")?.({ isTrusted, preventDefault });
      await tick();
    }
    expect(stored).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["pagehide", "visible", 1],
    ["visibilitychange", "hidden", 1],
    ["visibilitychange", "visible", 0],
  ])("saves what is typed: %s, %s", async (event, visibilityState, times) => {
    vi.stubGlobal("document", { visibilityState });
    const { typing, stored, tell } = page();
    typing.change("New");
    tell(event);
    await tick();
    expect(stored).toHaveBeenCalledTimes(times);
  });

  test("another tab that signs out hears how many texts are not saved, and each change", async () => {
    let texts: TextsOfPage | null = null;
    const client = {
      typed: (given: TextsOfPage) => {
        texts = given;
        return () => {
          texts = null;
        };
      },
    };
    const type = (key: string, answer: Stored) => {
      const typing = textsOf(client, "home").of(
        key,
        () => new Typing(field, cell("Old", 0), async () => answer),
      );
      typing.change("New");
      return typing;
    };
    const good = type("title", { base: base(9) });
    const bad = type("extra", { why: "too long" });
    const stop = watchTexts(client, new EventTarget());
    const given = texts as TextsOfPage | null;
    await given?.save();
    expect(given?.held().open).toBe(1);
    expect(good.get().isOpen).toBe(false);
    const changed = vi.fn();
    given?.subscribe(changed);
    bad.change("Newer");
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    expect(texts).toBe(null);
  });
});
