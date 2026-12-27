import { vi } from "vitest";
import type { Message } from "../src/host/owner.ts";
import type { Parting } from "../src/host/parting.ts";
import { Form } from "../src/ui/form.ts";
import { field, type Here, heldTexts, textsOf, Typing, watchTexts } from "../src/ui/typing.ts";
import { home } from "./canned.ts";
import {
  account,
  disk,
  never,
  openTab,
  pass,
  reset,
  server,
  settled,
  type Tab,
  tokens,
  until,
} from "./tabs.ts";

const MOST = 5;
const SLOWEST = 900;
const KEYS = ["extra", "date", "a name in a dialog"] as const;
type Key = (typeof KEYS)[number];

const empty = {
  text: "here",
  value: "",
  base: { version: null },
  from: "server",
  kept: [],
} as unknown as Here<string>;

class Line {
  static readonly #rooms = new Map<string, Set<Line>>();
  static lag = () => 0;
  static says = (_: Message, _by: Line): void => {};
  static clear(): void {
    Line.#rooms.clear();
  }

  onmessage: ((event: { data: unknown }) => void) | null = null;
  onmessageerror = null;
  isAsleep = false;
  leftBy: string | null = null;
  readonly withdrawn = new Set<string>();
  readonly #missed: unknown[] = [];
  readonly name: string;
  readonly #room: Set<Line>;
  #free = 0;

  constructor(name: string) {
    this.name = name;
    this.#room = Line.#rooms.get(name) ?? new Set();
    Line.#rooms.set(name, this.#room);
    this.#room.add(this);
    lines.push(this);
  }

  postMessage(message: unknown): void {
    const data = structuredClone(message);
    Line.says(data as Message, this);
    this.#free = Math.max(this.#free, Date.now() + Line.lag());
    const others = [...this.#room].filter((one) => one !== this);
    setTimeout(() => {
      for (const one of others) {
        one.#hear(data);
      }
    }, this.#free - Date.now());
  }

  #hear(data: unknown): void {
    if (this.isAsleep) {
      this.#missed.push(data);
    } else if (this.#room.has(this)) {
      const { is, id } = data as { readonly is: string; readonly id: string };
      if (is === "leaving") {
        this.leftBy ??= id;
      } else if (is === "withdrawn") {
        this.withdrawn.add(id);
      }
      this.onmessage?.({ data });
    }
  }

  wake(): void {
    this.isAsleep = false;
    for (const data of this.#missed.splice(0)) {
      this.#hear(data);
    }
  }

  close(): void {
    this.#room.delete(this);
  }
}

const lines: Line[] = [];

function dice(seed: number) {
  let state = seed;
  const roll = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (n: number) => Math.floor(roll() * n);
  return {
    below,
    chance: (part: number) => roll() < part,
    one: <T>(list: readonly T[]): T | undefined => list[below(list.length)],
  };
}

interface Page {
  readonly name: string;
  readonly tab: Tab;
  readonly isStored: boolean;
  readonly lines: readonly Line[];
  readonly texts: ReadonlyMap<Key, Typing<string> | Form<string>>;
  readonly heldAt: Map<number, readonly string[]>;
  answersAfter: number | null;
  left: boolean;
}

interface Question {
  readonly by: Page;
  readonly asked: Parting;
}

export async function play(seed: number, steps: number): Promise<ReadonlySet<string>> {
  const pages: Page[] = [];
  try {
    return await playWith(pages, seed, steps);
  } finally {
    for (const { tab } of pages) {
      tab.client.close();
    }
    await pass(6_000);
  }
}

async function playWith(pages: Page[], seed: number, steps: number): Promise<ReadonlySet<string>> {
  const { below, chance, one } = dice(seed);
  const met = new Set<string>();
  const trace: string[] = [];
  const questions: Question[] = [];
  const accepted = new Map<string, ReadonlySet<string>>();
  const wrong: string[] = [];
  let words = 0;
  let names = 0;

  const say = (what: string) => trace.push(`${Date.now() - 1_000_000} ms ${what}`);
  const check = () => {
    if (wrong.length > 0) {
      throw new Error(`seed ${seed}: ${wrong.join("; ")}\n${trace.join("\n")}`);
    }
  };

  reset();
  Line.clear();
  lines.length = 0;
  Line.lag = () => 0;
  Line.says = (said, by) => {
    if (said.is === "asked" && said.ask.do === "leave") {
      accepted.set(said.id, textsOfAll(said.ask.accepted));
    } else if (said.is === "leaving" && by.withdrawn.has(said.id)) {
      wrong.push("a sign-out that was cancelled went on");
    }
  };
  vi.stubGlobal("BroadcastChannel", Line);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  server.answers["commands"] = never;

  const heldIn = ({ texts }: Page) =>
    [...texts.values()].filter((text) => text.get().isOpen).map(({ value }) => value);
  const isOpen = (page: Page) => !page.left && page.tab.client.ended() === null;
  const isAsleep = ({ lines }: Page) => lines.some((line) => line.isAsleep);
  const awake = () => pages.filter((page) => isOpen(page) && !isAsleep(page));
  const textsOfAll = ({ texts }: Parting): ReadonlySet<string> =>
    new Set(
      pages.flatMap(({ tab, heldAt }) => {
        const held = texts[tab.id];
        const known = (held && heldAt.get(held.mark)) ?? [];
        if (held && held.open !== known.length) {
          wrong.push(`a page with ${known.length} texts at ${held.mark} says ${held.open}`);
        }
        return known;
      }),
    );

  const open = async (isStored: boolean) => {
    const who =
      isStored && disk.accounts.has(account)
        ? { account }
        : { tokens: tokens(pages.length + 1, isStored) };
    const tab = await openTab({ who }).catch((failure) => {
      say(`a tab did not open: ${Object(failure).why ?? failure}`);
      return null;
    });
    if (tab === null) {
      met.add("a tab that did not open");
      return;
    }
    const { client } = tab;
    const screen: Pick<typeof client, "typed"> = {
      typed: (given) =>
        client.typed({
          ...given,
          subscribe: (changed) =>
            given.subscribe(() => {
              page.heldAt.set(heldTexts(screen).mark, heldIn(page));
              changed();
            }),
          save: async () => {
            await given.save();
            await late();
          },
        }),
    };
    const texts = textsOf(screen, "a place");
    const refuses = async () => ({ why: "too long" });
    const page: Page = {
      name: `${isStored ? "stored" : "guest"} ${++names}`,
      tab,
      isStored,
      lines: lines.slice(-2),
      texts: new Map<Key, Typing<string> | Form<string>>([
        ["extra", texts.of("extra", () => new Typing(field, empty, refuses))],
        [
          "date",
          texts.of(
            "date",
            () =>
              new Typing(field, empty, async (value) => {
                const saved = await client.edit(home, [
                  { type: "item.set", item: home, field: "date", value, base: null },
                ] as never);
                return saved.saved ? { away: [] } : { why: String(saved.why) };
              }),
          ),
        ],
        ["a name in a dialog", texts.of("name", () => new Form(""))],
      ]),
      heldAt: new Map([[0, []]]),
      answersAfter: 0,
      left: false,
    };
    const late = async () => {
      if (page.answersAfter === null) {
        met.add("a tab that never answers");
        await new Promise(() => {});
      } else if (page.answersAfter > 0) {
        await new Promise((resolve) => setTimeout(resolve, page.answersAfter ?? 0));
      }
    };
    watchTexts(screen, tab.window);
    const state = client.watch({ ask: "state" });
    state.subscribe(() => {
      const session = state.get()?.session;
      if (page.left || (session !== "none" && session !== "deleted")) {
        return;
      }
      page.left = true;
      const known = accepted.get(page.lines.at(-1)?.leftBy ?? "");
      const lost = heldIn(page).filter((text) => !known?.has(text));
      if (lost.length > 0) {
        wrong.push(`${page.name} lost ${lost.join(", ")} without a word`);
      }
      const held = heldIn(page).length > 0;
      met.add(held ? "a tab that left with an accepted text" : "a tab that left with nothing");
      say(`${page.name} left${held ? ` with the accepted ${heldIn(page).join(", ")}` : ""}`);
    });
    pages.push(page);
    say(`${page.name} opens`);
  };

  const note = (question: Question) => {
    const { asked, by } = question;
    questions.push(question);
    const told = Object.entries(asked.texts).map(([tab, held]) => {
      const name = pages.find((page) => page.tab.id === tab)?.name ?? "a tab that is gone";
      met.add(held === null ? "a silent tab" : "a tab that answered");
      return `${name}: ${held === null ? "silent" : `${held.open} at ${held.mark}`}`;
    });
    say(`${by.name} is told ${told.join(", ")}, ${asked.edits.length} edits`);
  };
  const ask = (by: Page) => {
    say(`${by.name} asks`);
    void by.tab.client.losses().then(
      (asked) => note({ by, asked }),
      (failure) => say(`${by.name} hears no numbers: ${Object(failure).message}`),
    );
  };
  const confirm = ({ by, asked }: Question) => {
    say(`${by.name} signs out`);
    const stop = new AbortController();
    if (chance(0.2)) {
      setTimeout(() => {
        if (isOpen(by)) {
          say(`${by.name} cancels its sign-out`);
          met.add("a sign-out that was cancelled");
          stop.abort();
        }
      }, below(3) * 500);
    }
    void by.tab.client.signOut(asked, stop.signal).then(
      (left) => {
        met.add(left === "done" ? "a sign-out" : "a question that came again");
        if (left === "done") {
          say(`${by.name} is signed out`);
        } else {
          note({ by, asked: left });
        }
      },
      (failure) => say(`${by.name} did not sign out: ${Object(failure).message}`),
    );
  };

  const wake = ({ lines }: Page) => {
    for (const line of lines) {
      line.wake();
    }
  };
  const type = (page: Page) => {
    const key = one(KEYS) ?? "extra";
    const text = `${key} ${++words}`;
    say(`${page.name} types ${text}`);
    page.texts.get(key)?.change(text);
    met.add("a text");
  };
  const act = async () => {
    const page = one(awake());
    const what = below(100);
    if (page === undefined || (what < 8 && pages.filter(isOpen).length < MOST)) {
      await open(chance(0.6));
    } else if (what < 34) {
      type(page);
    } else if (what < 42) {
      const key = one(KEYS) ?? "extra";
      say(`${page.name} takes ${key} back`);
      page.texts.get(key)?.cancel();
    } else if (what < 45) {
      say(`${page.name} takes a name back and types another text`);
      page.texts.get("a name in a dialog")?.cancel();
      type(page);
    } else if (what < 49) {
      say(`${page.name} closes`);
      page.left = true;
      page.tab.client.close();
    } else if (what < 57) {
      const after = one([0, 0, 400, 1_500, 3_000, null]);
      page.answersAfter = after === undefined ? 0 : after;
      say(`${page.name} ${after === null ? "never answers" : `answers after ${after} ms`}`);
    } else if (what < 61) {
      say(`${page.name} falls asleep`);
      met.add("a tab that slept");
      for (const line of page.lines) {
        line.isAsleep = true;
      }
    } else if (what < 66) {
      const asleep = one(pages.filter(isAsleep));
      if (asleep !== undefined) {
        say(`${asleep.name} wakes`);
        wake(asleep);
      }
    } else if (what < 70) {
      const isShown = chance(0.5);
      say(`${page.name} is ${isShown ? "shown" : "hidden"}`);
      page.tab.show(isShown);
    } else if (what < 74) {
      const ms = one([0, 0, 700, 2_500]) ?? 0;
      say(`the disk marks after ${ms} ms`);
      disk.marking = Promise.resolve();
      if (ms > 0) {
        disk.marking = new Promise((resolve) => setTimeout(resolve, ms));
      }
    } else if (what < 77) {
      const isSlow = chance(0.5);
      say(`the server ${isSlow ? "does not answer" : "answers"} a logout`);
      if (isSlow) {
        server.answers["logout"] = never;
      } else {
        delete server.answers["logout"];
      }
    } else if (what < 80) {
      const most = one([0, 0, 30, SLOWEST]) ?? 0;
      say(`a message takes up to ${most} ms`);
      Line.lag = () => (most === 0 ? 0 : below(most));
    } else if (what < 90) {
      ask(page);
    } else {
      const [question] = questions.splice(below(questions.length), 1);
      if (question !== undefined && isOpen(question.by)) {
        if (chance(0.25)) {
          say(`${question.by.name} cancels its question`);
          met.add("a question that was cancelled");
        } else {
          confirm(question);
        }
      }
    }
    await pass(one([0, 0, 0, 20, 250, 1_000, 2_000]) ?? 0);
  };

  await open(true);
  for (let step = 0; step < steps; step += 1) {
    await act();
    check();
  }

  say("everything is awake and quick");
  Line.lag = () => 0;
  disk.marking = Promise.resolve();
  delete server.answers["logout"];
  for (const page of pages) {
    page.answersAfter = 0;
    wake(page);
  }
  await pass(12_000);
  check();
  for (const page of pages) {
    const why = page.tab.client.ended();
    if (page.left || heldIn(page).length === 0) {
      continue;
    }
    const shown = page.tab.client.watch({ ask: "state" });
    let state: ReturnType<typeof shown.get>;
    shown.subscribe(() => {
      state = shown.get();
    });
    await settled();
    if (why === null && state?.stayed) {
      met.add("a tab that stayed signed in");
    } else if (why !== null) {
      met.add("a tab that kept its page");
      if (state?.session !== "ended") {
        wrong.push(`${page.name} kept its page and does not say why`);
      }
    }
  }
  const hadCopy = pages.some((page) => page.isStored && isOpen(page));
  for (const page of pages.filter(isOpen)) {
    if (!isOpen(page)) {
      continue;
    }
    const { client } = page.tab;
    let asked: Parting | "done" = await soon(client.losses(), "the last question");
    for (let tries = 0; asked !== "done"; tries += 1) {
      if (tries === 3 || !isOpen(page)) {
        break;
      }
      asked = await soon(client.signOut(asked), "the last sign-out");
    }
    if (isOpen(page)) {
      wrong.push(`${page.name} cannot sign out`);
    }
    check();
  }
  await pass(12_000);
  check();
  if (hadCopy && disk.accounts.has(account)) {
    wrong.push("the copy is left at the end");
  }
  check();
  return met;

  async function soon<T>(work: Promise<T>, what: string): Promise<T | "done"> {
    let answer: { readonly value: T | "done" } | undefined;
    work.then(
      (value) => {
        answer = { value };
      },
      () => {
        answer = { value: "done" };
      },
    );
    await until(() => answer !== undefined, 60_000).catch(() => {
      wrong.push(`${what} has no answer`);
      check();
    });
    return (answer as { readonly value: T | "done" }).value;
  }
}
