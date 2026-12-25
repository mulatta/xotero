import type { Node as Doc } from "prosemirror-model";
import type { CommandId } from "../api/generated.ts";
import type { Base } from "../core/command.ts";

export interface Seen {
  readonly base: Base;
  readonly kept: readonly CommandId[];
}

export type Stored =
  | { readonly id: CommandId; readonly base: Base | null }
  | { readonly why: string };

export type Store = (doc: Doc, base: Base, settles: readonly CommandId[]) => Promise<Stored>;

export interface Shown {
  readonly isOpen: boolean;
  readonly why: string | null;
  readonly isNewer: boolean;
  readonly isKept: boolean;
}

export const PAUSE = 1_000;
export const LONGEST = 5_000;

export const dueAt = (firstKey: number, lastKey: number): number =>
  Math.min(lastKey + PAUSE, firstKey + LONGEST);

export class Saving {
  #cell: Seen;
  #built: Base;
  #settles: readonly CommandId[] = [];
  #mine: (CommandId | null)[];
  #stored: Doc;
  #doc: Doc;
  #why: string | null = null;
  #isStoring = false;
  #queue: Promise<void> = Promise.resolve();
  #shown: Shown;
  readonly #changed = new Set<() => void>();

  constructor(cell: Seen, doc: Doc) {
    this.#cell = cell;
    this.#built = cell.base;
    this.#mine = [cell.base.version];
    this.#stored = doc;
    this.#doc = doc;
    this.#shown = this.#show();
  }

  readonly get = (): Shown => this.#shown;
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get doc(): Doc {
    return this.#doc;
  }

  get canFollow(): boolean {
    const { isNewer, isOpen, isKept } = this.#shown;
    return isNewer && !isOpen && !isKept;
  }

  #show(): Shown {
    const saves = this.#mine.slice(1);
    return {
      isOpen: this.#isStoring || !this.#doc.eq(this.#stored),
      why: this.#why,
      isNewer: !this.#mine.includes(this.#cell.base.version),
      isKept: this.#cell.kept.some((id) => saves.includes(id)),
    };
  }

  #tell(): void {
    const { isOpen, why, isNewer, isKept } = this.#show();
    const before = this.#shown;
    if (
      isOpen !== before.isOpen ||
      why !== before.why ||
      isNewer !== before.isNewer ||
      isKept !== before.isKept
    ) {
      this.#shown = { isOpen, why, isNewer, isKept };
      for (const each of this.#changed) {
        each();
      }
    }
  }

  see(cell: Seen): void {
    this.#cell = cell;
    this.#tell();
  }

  change(doc: Doc): void {
    this.#doc = doc;
    this.#tell();
  }

  follow(cell: Seen, doc: Doc): void {
    this.#cell = cell;
    this.#built = cell.base;
    this.#settles = [];
    this.#mine = [cell.base.version];
    this.#stored = doc;
    this.#doc = doc;
    this.#why = null;
    this.#tell();
  }

  save(store: Store): Promise<void> {
    this.#queue = this.#queue.then(() => this.#store(store));
    return this.#queue;
  }

  async #store(store: Store): Promise<void> {
    const doc = this.#doc;
    if (doc.eq(this.#stored)) {
      return;
    }
    this.#isStoring = true;
    this.#tell();
    const mine = this.#mine;
    let answer: Stored;
    try {
      answer = await store(doc, this.#built, this.#settles);
    } catch (failure) {
      answer = { why: failure instanceof Error ? failure.message : String(failure) };
    }
    this.#isStoring = false;
    if (mine !== this.#mine) {
      this.#tell();
      return;
    }
    if ("why" in answer) {
      this.#why = answer.why;
    } else {
      this.#stored = doc;
      this.#mine = [...mine, answer.id];
      this.#built = answer.base ?? this.#built;
      this.#settles = answer.base === null ? [answer.id] : [];
      this.#why = null;
    }
    this.#tell();
  }
}
