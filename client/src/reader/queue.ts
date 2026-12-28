import type { RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import { slicesOf } from "../ui/slices.ts";
import { heard } from "../ui/unsaved.ts";
import { keyOf, type Removed } from "./marks.ts";

export interface Sent {
  readonly saved: number;
  readonly left: number;
  readonly why: string | null;
}

const cellOf = (draft: Draft): string | null =>
  draft.type === "annotation.set"
    ? `${draft.annotation} ${draft.field}`
    : draft.type === "record.trash"
      ? `${draft.record} trashed`
      : null;

interface Own {
  readonly passed: Set<string | null>;
  last: Base | null;
  waiting: number;
}

export class Queue {
  readonly #edit: (drafts: Many<Draft>) => Promise<Saved>;
  readonly #own = new Map<string, Own>();
  readonly #leaving = new Set<string>();
  readonly #waiting = new Map<string, Promise<unknown>>();
  #before: Promise<unknown> = Promise.resolve();

  constructor(edit: (drafts: Many<Draft>) => Promise<Saved>) {
    this.#edit = edit;
  }

  isBehind(record: RecordId, field: string, { version }: Base): boolean {
    const own = this.#own.get(`${record} ${field}`);
    return own !== undefined && (own.waiting > 0 || own.passed.has(version));
  }

  send(drafts: Many<Draft>): Promise<Saved> {
    const own = drafts.map((draft) => this.#ownOf(draft));
    const wait = (by: number) => {
      for (const one of own) {
        if (one !== null) {
          one.waiting += by;
        }
      }
    };
    wait(1);
    const saving = this.#before.then(() => this.#send(drafts, own));
    this.#before = saving.catch(() => {}).then(() => wait(-1));
    return saving;
  }

  turn<T>(work: () => Promise<T>): Promise<T> {
    const turning = this.#before.then(work);
    this.#before = turning.catch(() => {});
    return turning;
  }

  once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.#waiting.get(key);
    if (before !== undefined) {
      return before as Promise<T>;
    }
    const turning = this.turn(work);
    this.#waiting.set(key, turning);
    const forget = () => this.#waiting.delete(key);
    turning.then(forget, forget);
    return turning;
  }

  async settled(): Promise<void> {
    await this.#before;
  }

  async sendAll(drafts: readonly Removed[]): Promise<Sent | null> {
    const mine = new Map(drafts.map((draft) => [keyOf(draft), draft]));
    for (const key of this.#leaving) {
      mine.delete(key);
    }
    for (const key of mine.keys()) {
      this.#leaving.add(key);
    }
    let saved = 0;
    let why: string | null = null;
    for (const [first, ...more] of slicesOf([...mine.values()])) {
      if (first === undefined || why !== null) {
        break;
      }
      const answer = await heard(this.send([first, ...more]));
      saved += answer.fates.filter(({ fate }) => fate === "saved").length;
      why = answer.why;
    }
    for (const key of mine.keys()) {
      this.#leaving.delete(key);
    }
    return mine.size === 0 ? null : { saved, left: mine.size - saved, why };
  }

  async #send(drafts: Many<Draft>, own: readonly (Own | null)[]): Promise<Saved> {
    const sent = drafts.map((draft, at) => {
      const { passed, last } = own[at] ?? {};
      return last && "base" in draft && passed?.has(draft.base.version)
        ? { ...draft, base: last }
        : draft;
    }) as Many<Draft>;
    const answer = await this.#edit(sent);
    for (const [at, draft] of sent.entries()) {
      const [one, fate] = [own[at], answer.saved ? answer.fates[at] : undefined];
      if (one && "base" in draft && fate?.fate === "saved") {
        one.passed.add(draft.base.version);
        one.last = fate.base;
      }
    }
    return answer;
  }

  #ownOf(draft: Draft): Own | null {
    const cell = cellOf(draft);
    if (cell === null) {
      return null;
    }
    const own = this.#own.get(cell) ?? { passed: new Set(), last: null, waiting: 0 };
    this.#own.set(cell, own);
    return own;
  }
}
