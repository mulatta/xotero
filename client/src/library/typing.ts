import type { Cell } from "../core/cells.ts";
import type { Base } from "../core/command.ts";

export type Here<V> = Extract<Cell<V>, { text: "here" }>;
export type Stored = { readonly base: Base } | { readonly why: string };
export type Store<V> = (value: V, base: Base) => Promise<Stored>;

export interface Typed<V> {
  readonly value: V;
  readonly why: string | null;
  readonly isOpen: boolean;
}

interface Text<V> {
  readonly value: V;
  readonly stored: V;
  readonly base: Base;
  readonly why: string | null;
  readonly isStored: boolean;
}

export class Typing<V> {
  #cell: Here<V>;
  readonly #empty: V;
  readonly #same: (a: V, b: V) => boolean;
  #text: Text<V> | null = null;
  #saving: Promise<void> = Promise.resolve();
  #shown: Typed<V>;
  readonly #changed = new Set<() => void>();

  constructor(cell: Here<V>, empty: V, same: (a: V, b: V) => boolean = Object.is) {
    this.#cell = cell;
    this.#empty = empty;
    this.#same = same;
    this.#shown = this.#show();
  }

  readonly get = (): Typed<V> => this.#shown;
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  #show(): Typed<V> {
    const { value, why, stored } = this.#text ?? {
      value: this.#cell.value ?? this.#empty,
      why: null,
      stored: null,
    };
    const isOpen = this.#text !== null && (why !== null || !this.#same(value, stored as V));
    return { value, why, isOpen };
  }

  #put(text: Text<V> | null): void {
    this.#text = text;
    this.#shown = this.#show();
    for (const each of this.#changed) {
      each();
    }
  }

  see(cell: Here<V>): void {
    if (cell === this.#cell) {
      return;
    }
    this.#cell = cell;
    if (this.#text === null || this.#text.isStored) {
      this.#put(null);
    }
  }

  change(value: V): void {
    const { base, stored } = this.#text ?? {
      base: this.#cell.base,
      stored: this.#cell.value ?? this.#empty,
    };
    this.#put({ value, base, stored, why: null, isStored: false });
  }

  cancel(): void {
    this.#put(null);
  }

  leave(store: Store<V>): Promise<void> {
    this.#saving = this.#saving.then(() => this.#store(store));
    return this.#saving;
  }

  async #store(store: Store<V>): Promise<void> {
    const text = this.#text;
    if (text === null || text.isStored) {
      return;
    }
    if (this.#same(text.value, text.stored)) {
      this.#put(null);
      return;
    }
    const { value } = text;
    const answer = await store(value, text.base);
    const now = this.#text;
    if (now === null) {
      return;
    }
    const isSame = this.#same(now.value, value);
    if ("why" in answer) {
      this.#put({ ...now, why: isSame ? answer.why : null });
    } else {
      this.#put({ ...now, base: answer.base, stored: value, isStored: isSame });
    }
  }
}

interface Open {
  get(): { readonly isOpen: boolean; readonly value?: unknown };
}

export class Texts {
  readonly #open = new Map<string, Open>();

  of<T extends Open>(key: string, make: () => T): T {
    const known = this.#open.get(key) as T | undefined;
    const typing = known ?? make();
    this.#open.set(key, typing);
    return typing;
  }

  shown(key: string): unknown {
    return this.#open.get(key)?.get().value;
  }

  close(key: string): void {
    if (this.#open.get(key)?.get().isOpen === false) {
      this.#open.delete(key);
    }
  }

  get isOpen(): boolean {
    return [...this.#open.values()].some((typing) => typing.get().isOpen);
  }
}
