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

export type Store<V, D = undefined> = (
  value: V,
  base: Base,
  settles: readonly CommandId[],
  draft: D,
) => Promise<Stored>;

export interface Kind<V, C = V> {
  read(cell: Here<C>): V;
  same(one: V, other: V): boolean;
  readonly follows: boolean;
  readonly isTimed: boolean;
  readonly replaces: boolean;
}

export const field: Kind<string> = {
  read: ({ value }) => value ?? "",
  same: Object.is,
  follows: true,
  isTimed: false,
  replaces: true,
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

interface Draft<V, D> {
  readonly value: V;
  readonly opened: D;
}

interface Entry<V, D> extends Draft<V, D> {
  readonly era: number;
}

interface Failed<V, D> extends Draft<V, D> {
  readonly why: string;
}

export interface Shown {
  readonly isOpen: boolean;
  readonly why: string | null;
  readonly isNewer: boolean;
  readonly isKept: boolean;
}

export const PAUSE = 1_000;
export const LONGEST = 5_000;

export class Typing<V, C = V, D = undefined> {
  store: Store<V, D>;
  begin: () => D;
  readonly #kind: Kind<V, C>;
  #cell: Here<C>;
  #ground: Ground<V>;
  #draft: Draft<V, D> | null = null;
  #entries: readonly Entry<V, D>[] = [];
  #failed: readonly Failed<V, D>[] = [];
  #refused: Refused<V> | null = null;
  #era = 0;
  #shown: Shown;
  #queue: Promise<void> = Promise.resolve();
  #clock: { readonly first: number; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  readonly #changed = new Set<() => void>();

  constructor(kind: Kind<V, C>, cell: Here<C>, store: Store<V, D>, begin?: () => D) {
    this.store = store;
    this.begin = begin ?? (() => undefined as D);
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
    return (this.#draft ?? this.#entries.at(-1) ?? this.#ground).value;
  }

  get refused(): Refused<V> | null {
    return this.#shown.why === null ? null : this.#refused;
  }

  get canFollow(): boolean {
    const { isNewer, isOpen, isKept } = this.#shown;
    return isNewer && !isOpen && !isKept;
  }

  see(cell: Here<C>): void {
    if (cell !== this.#cell) {
      this.#cell = cell;
      this.#go();
    }
  }

  follow(cell: Here<C>): void {
    this.#cell = cell;
    this.#ground = this.#groundOf(cell);
    this.#draft = null;
    this.#entries = [];
    this.#failed = [];
    this.#era += 1;
    this.#go();
  }

  change(value: V): void {
    const draft = this.#draft;
    this.#draft = draft === null ? { value, opened: this.begin() } : { ...draft, value };
    this.#go();
    if (this.#kind.isTimed) {
      this.#wind();
    }
  }

  cancel(): void {
    const isSaving = this.#entries.length > 0;
    this.#draft = isSaving ? { value: this.#ground.value, opened: this.begin() } : null;
    this.#go();
  }

  save(): Promise<void> {
    clearTimeout(this.#clock?.timer);
    this.#clock = null;
    const draft = this.#draft;
    if (draft !== null) {
      const entry = { ...draft, era: this.#era };
      this.#draft = null;
      this.#entries = [...this.#entries, entry];
      this.#queue = this.#queue.then(() => this.#save(entry));
      this.#go();
    }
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
    const saves = own.slice(1);
    const isOpen = this.#draft !== null || this.#entries.length > 0;
    const refused = isOpen ? this.#refused : null;
    const isShown =
      refused !== null && (isTimed ? !same(this.value, value) : same(this.value, refused.value));
    return {
      isOpen,
      why: isShown ? refused.why : null,
      isNewer: !own.includes(base.version),
      isKept: kept.some((id) => saves.includes(id)),
    };
  }

  #go(): void {
    const failed = this.#failed.at(-1);
    if (this.#draft === null && this.#entries.length === 0 && failed !== undefined) {
      this.#failed = this.#failed.slice(0, -1);
      this.#draft = { value: failed.value, opened: failed.opened };
      this.#refused = { value: failed.value, why: failed.why };
    } else if (this.#draft === null && this.#entries.length === 0) {
      this.#refused = null;
      if (this.#kind.follows && this.#ground.cell !== this.#cell) {
        this.#ground = this.#groundOf(this.#cell);
      }
    }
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

  async #save(entry: Entry<V, D>): Promise<void> {
    if (entry.era !== this.#era) {
      return;
    }
    if (this.#kind.same(entry.value, this.#ground.value)) {
      this.#done(entry);
      return;
    }
    const answer = await this.#ask(entry);
    if (entry.era !== this.#era) {
      return;
    }
    if ("why" in answer) {
      const { value, opened } = entry;
      if (this.#draft === null && this.#entries.at(-1) === entry) {
        this.#draft = { value, opened };
        this.#refused = { value, why: answer.why };
      } else if (this.#kind.replaces) {
        this.#refused = { value, why: answer.why };
      } else {
        this.#failed = [...this.#failed, { value, opened, why: answer.why }];
      }
      this.#done(entry);
      return;
    }
    const isAway = "away" in answer;
    const { base, own } = this.#ground;
    const saves = isAway ? answer.away : [answer.base.version];
    const seen = [this.#cell.base.version, ...this.#cell.kept];
    const isSeen = isAway || seen.includes(answer.base.version);
    this.#ground = {
      cell: isSeen ? null : this.#cell,
      value: this.#kind.replaces ? entry.value : this.#ground.value,
      base: isAway ? base : answer.base,
      own: [...own, ...saves],
      settles: isAway ? answer.away : [],
    };
    this.#refused = null;
    this.#done(entry);
  }

  #done(entry: Entry<V, D>): void {
    this.#entries = this.#entries.filter((one) => one !== entry);
    this.#go();
  }

  async #ask({ value, opened }: Entry<V, D>): Promise<Stored> {
    try {
      return await this.store(value, this.#ground.base, this.#ground.settles, opened);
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

export function useTyping<V, C, D = undefined>(
  texts: Texts,
  key: string,
  kind: Kind<V, C>,
  cell: Here<C>,
  store: Store<V, D>,
  begin?: () => D,
): Typing<V, C, D> {
  const make = () => new Typing(kind, cell, store, begin);
  const typing = useMemo(() => texts.of(key, make), [texts, key]);
  typing.store = store;
  typing.begin = begin ?? typing.begin;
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
