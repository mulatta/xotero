import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { CommandId } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base } from "../core/command.ts";
import type { Client } from "../host/tab.ts";
import { shared } from "./texts.ts";

export type Here<V> = Extract<Cell<V>, { text: "here" }>;

export type Stored =
  | { readonly base: Base }
  | { readonly away: readonly CommandId[] }
  | { readonly why: string };

export type Store<V> = (value: V, base: Base, settles: readonly CommandId[]) => Promise<Stored>;

export interface Kind<V, C = V> {
  read(cell: Here<C>): V;
  same(one: V, other: V): boolean;
  readonly follows: boolean;
  readonly isTimed: boolean;
}

export const field: Kind<string> = {
  read: ({ value }) => value ?? "",
  same: Object.is,
  follows: true,
  isTimed: false,
};

export interface Refused<V> {
  readonly value: V;
  readonly why: string;
}

interface Ground<V> {
  readonly cell: Here<unknown> | null;
  readonly value: V;
  readonly base: Base;
  readonly own: readonly Base["version"][];
  readonly settles: readonly CommandId[];
}

type State<V> =
  | { readonly at: "rest" }
  | { readonly at: "typed" | "saving"; readonly value: V; readonly refused: Refused<V> | null };

export interface Shown {
  readonly isOpen: boolean;
  readonly why: string | null;
  readonly isNewer: boolean;
  readonly isKept: boolean;
}

export const PAUSE = 1_000;
export const LONGEST = 5_000;

const rest = { at: "rest" } as const;

export class Typing<V, C = V> {
  store: Store<V>;
  readonly #kind: Kind<V, C>;
  #cell: Here<C>;
  #ground: Ground<V>;
  #state: State<V> = rest;
  #shown: Shown;
  #queue: Promise<void> = Promise.resolve();
  #clock: { readonly first: number; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  readonly #changed = new Set<() => void>();

  constructor(kind: Kind<V, C>, cell: Here<C>, store: Store<V>) {
    this.store = store;
    this.#kind = kind;
    this.#cell = cell;
    this.#ground = this.#groundOf(cell);
    this.#shown = this.#show();
  }

  readonly get = (): Shown => this.#shown;
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get value(): V {
    return this.#state.at === "rest" ? this.#ground.value : this.#state.value;
  }

  get refused(): Refused<V> | null {
    return this.#shown.why === null || this.#state.at === "rest" ? null : this.#state.refused;
  }

  get canFollow(): boolean {
    const { isNewer, isOpen, isKept } = this.#shown;
    return isNewer && !isOpen && !isKept;
  }

  see(cell: Here<C>): void {
    if (cell !== this.#cell) {
      this.#cell = cell;
      this.#go(this.#state);
    }
  }

  follow(cell: Here<C>): void {
    this.#cell = cell;
    this.#ground = this.#groundOf(cell);
    this.#go(rest);
  }

  change(value: V): void {
    const now = this.#state;
    this.#go(now.at === "rest" ? { at: "typed", value, refused: null } : { ...now, value });
    if (this.#kind.isTimed) {
      this.#wind();
    }
  }

  cancel(): void {
    const now = this.#state;
    this.#go(now.at === "saving" ? { ...now, value: this.#ground.value } : rest);
  }

  save(): Promise<void> {
    clearTimeout(this.#clock?.timer);
    this.#clock = null;
    this.#queue = this.#queue.then(() => this.#save());
    return this.#queue;
  }

  #groundOf(cell: Here<C>): Ground<V> {
    const { base } = cell;
    return { cell, value: this.#kind.read(cell), base, own: [base.version], settles: [] };
  }

  #show(): Shown {
    const { isTimed, same } = this.#kind;
    const { value, own } = this.#ground;
    const { base, kept } = this.#cell;
    const now = this.#state;
    const saves = own.slice(1);
    const isOpen = now.at === "saving" || (now.at === "typed" && !same(now.value, value));
    const refused = isOpen ? now.refused : null;
    return {
      isOpen,
      why: refused && (isTimed || same(this.value, refused.value)) ? refused.why : null,
      isNewer: !own.includes(base.version),
      isKept: kept.some((id) => saves.includes(id)),
    };
  }

  #go(state: State<V>): void {
    if (state.at === "rest" && this.#kind.follows && this.#ground.cell !== this.#cell) {
      this.#ground = this.#groundOf(this.#cell);
    }
    this.#state = state;
    const next = this.#show();
    const before = this.#shown;
    if (
      next.isOpen !== before.isOpen ||
      next.why !== before.why ||
      next.isNewer !== before.isNewer ||
      next.isKept !== before.isKept
    ) {
      this.#shown = next;
    }
    for (const each of this.#changed) {
      each();
    }
  }

  #wind(): void {
    const now = performance.now();
    const first = this.#clock?.first ?? now;
    clearTimeout(this.#clock?.timer);
    const due = Math.min(PAUSE, first + LONGEST - now);
    this.#clock = { first, timer: setTimeout(() => void this.save(), due) };
  }

  async #save(): Promise<void> {
    const typed = this.#state;
    if (typed.at !== "typed") {
      return;
    }
    const { same } = this.#kind;
    const { value: sent, refused } = typed;
    if (same(sent, this.#ground.value)) {
      this.#go(rest);
      return;
    }
    this.#go({ at: "saving", value: sent, refused });
    const answer = await this.#ask(sent);
    const now = this.#state;
    if (now.at !== "saving") {
      return;
    }
    const { value } = now;
    if ("why" in answer) {
      this.#go({ at: "typed", value, refused: { value: sent, why: answer.why } });
      return;
    }
    const isAway = "away" in answer;
    const { base, own } = this.#ground;
    const saves = isAway ? answer.away : [answer.base.version];
    const seen = [this.#cell.base.version, ...this.#cell.kept];
    const isSeen = isAway || seen.includes(answer.base.version);
    this.#ground = {
      cell: isSeen ? null : this.#cell,
      value: sent,
      base: isAway ? base : answer.base,
      own: [...own, ...saves],
      settles: isAway ? answer.away : [],
    };
    this.#go(same(value, sent) ? rest : { at: "typed", value, refused: null });
  }

  async #ask(value: V): Promise<Stored> {
    try {
      return await this.store(value, this.#ground.base, this.#ground.settles);
    } catch (failure) {
      console.error(failure);
      return { why: shared.unsaved.failed };
    }
  }
}

export type Text = Pick<
  Typing<unknown>,
  "get" | "subscribe" | "save" | "cancel" | "value" | "refused"
>;

export class Texts {
  readonly #raise: () => void;
  readonly #all = new Map<string, Text>();
  #refused: ReadonlyMap<string, Refused<unknown>> = new Map();
  readonly #changed = new Set<() => void>();

  constructor(raise: () => void = () => {}) {
    this.#raise = raise;
  }

  readonly refused = (): ReadonlyMap<string, Refused<unknown>> => this.#refused;
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get open(): number {
    return [...this.#all.values()].filter((typing) => typing.get().isOpen).length;
  }

  get isOpen(): boolean {
    return this.open > 0;
  }

  of<T extends Text>(key: string, make: () => T): T {
    const known = this.#all.get(key) as T | undefined;
    if (known !== undefined) {
      return known;
    }
    const made = make();
    this.#all.set(key, made);
    let held: { readonly value: unknown } | null = null;
    made.subscribe(() => {
      const now = made.get().isOpen ? { value: made.value } : null;
      if (now !== null) {
        this.#all.set(key, made);
      }
      const isSame = now?.value === held?.value && (now === null) === (held === null);
      held = now;
      if (!isSame) {
        this.#raise();
      }
      this.#tell();
    });
    return made;
  }

  shown(key: string): unknown {
    return this.#all.get(key)?.value;
  }

  async save(): Promise<void> {
    await Promise.all([...this.#all.values()].map((typing) => typing.save()));
  }

  close(key: string): void {
    if (this.#all.get(key)?.get().isOpen === false) {
      this.#all.delete(key);
    }
  }

  cancel(): void {
    for (const [key, typing] of this.#all) {
      typing.cancel();
      this.close(key);
    }
  }

  #tell(): void {
    const next = [...this.#all].flatMap(([key, { refused }]) =>
      refused === null ? [] : [[key, refused] as const],
    );
    const before = this.#refused;
    if (next.length !== before.size || next.some(([key, one]) => before.get(key) !== one)) {
      this.#refused = new Map(next);
      for (const each of this.#changed) {
        each();
      }
    }
  }
}

interface Held {
  readonly places: Map<string, Texts>;
  readonly changed: Set<() => void>;
  mark: number;
}

const all = new WeakMap<object, Held>();

function heldBy(client: object): Held {
  const held = all.get(client) ?? { places: new Map(), changed: new Set(), mark: 0 };
  all.set(client, held);
  return held;
}

export function textsOf(client: object, place: string): Texts {
  const held = heldBy(client);
  const raise = () => {
    held.mark += 1;
    for (const each of held.changed) {
      each();
    }
  };
  const texts = held.places.get(place) ?? new Texts(raise);
  held.places.set(place, texts);
  return texts;
}

const allOf = (client: object): Texts[] => [...heldBy(client).places.values()];

export async function saveTexts(client: object): Promise<void> {
  await Promise.all(allOf(client).map((texts) => texts.save()));
}

export const heldTexts = (client: object) => ({
  open: allOf(client).reduce((sum, { open }) => sum + open, 0),
  mark: heldBy(client).mark,
});

type Page = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export function watchTexts(client: Pick<Client, "typed">, page: Page): () => void {
  const save = () => void saveTexts(client);
  const stay = (event: Event) => {
    if (heldTexts(client).open > 0) {
      event.preventDefault();
      if (event.isTrusted) {
        save();
      }
    }
  };
  const hide = () => {
    if (document.visibilityState === "hidden") {
      save();
    }
  };
  page.addEventListener("beforeunload", stay);
  page.addEventListener("pagehide", save);
  page.addEventListener("visibilitychange", hide, true);
  const { changed } = heldBy(client);
  const forget = client.typed({
    save: () => saveTexts(client),
    held: () => heldTexts(client),
    subscribe: (each) => {
      changed.add(each);
      return () => changed.delete(each);
    },
  });
  return () => {
    forget();
    page.removeEventListener("beforeunload", stay);
    page.removeEventListener("pagehide", save);
    page.removeEventListener("visibilitychange", hide, true);
  };
}

export function useTyping<V, C>(
  texts: Texts,
  key: string,
  kind: Kind<V, C>,
  cell: Here<C>,
  store: Store<V>,
): Typing<V, C> {
  const typing = useMemo(() => texts.of(key, () => new Typing(kind, cell, store)), [texts, key]);
  typing.store = store;
  useLayoutEffect(() => typing.see(cell), [typing, cell]);
  useEffect(
    () => () => {
      void typing.save().then(() => texts.close(key));
    },
    [typing],
  );
  useSyncExternalStore(typing.subscribe, typing.get, typing.get);
  return typing;
}

export function useIsRefused(texts: Texts, key: string): boolean {
  const get = () => texts.refused().has(key);
  return useSyncExternalStore(texts.subscribe, get, get);
}

export function useText<V>(typing: Pick<Typing<V>, "value" | "subscribe">): V {
  const get = () => typing.value;
  return useSyncExternalStore(typing.subscribe, get, get);
}
