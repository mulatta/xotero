import type { RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Saved } from "../host/tab.ts";
import { texts } from "./texts.ts";

export type Kept = { readonly base: Base | null } | { readonly why: string };
export interface Unsaved {
  readonly text: string;
  readonly why: string;
}

type Fates = Extract<Saved, { saved: true }>["fates"];

export async function heard(
  saving: Promise<Saved>,
): Promise<{ readonly why: string | null; readonly fates: Fates }> {
  const { notSaved } = texts;
  let answer: Saved;
  try {
    answer = await saving;
  } catch (failure) {
    console.error(failure);
    return { why: notSaved.other, fates: [] };
  }
  if (answer.saved) {
    return { why: null, fates: answer.fates };
  }
  if (answer.why === "disk full") {
    return { why: notSaved["disk full"], fates: [] };
  }
  const isTooLong = answer.why === "broken" && answer.rule === "limit";
  return { why: isTooLong ? notSaved.limit : notSaved.other, fates: [] };
}

export class Writing {
  readonly #send: (text: string, base: Base) => Promise<Kept>;
  readonly #tell: () => void;
  #now: { text: string; base: Base; sent: string } | null = null;
  #sending: Promise<string | null> | null = null;
  #why: string | null = null;

  constructor(send: (text: string, base: Base) => Promise<Kept>, tell: () => void = () => {}) {
    this.#send = send;
    this.#tell = tell;
  }

  get text(): string | null {
    return this.#now?.text ?? null;
  }

  get isSaved(): boolean {
    return this.#sending === null && this.#now?.text === this.#now?.sent;
  }

  get unsaved(): Unsaved | null {
    const { text, why } = { text: this.text, why: this.#why };
    return text === null || why === null || this.isSaved ? null : { text, why };
  }

  type(text: string, shown: string, base: Base): void {
    if (this.#now === null) {
      this.#now = { text, base, sent: shown };
    } else {
      this.#now.text = text;
    }
  }

  settle(): void {
    if (this.isSaved) {
      this.#now = null;
    }
  }

  flush(): Promise<string | null> {
    if (this.isSaved && this.#why === null) {
      return Promise.resolve(null);
    }
    this.#sending ??= this.#sendAll().finally(() => {
      this.#sending = null;
      this.#tell();
    });
    return this.#sending;
  }

  async #sendAll(): Promise<string | null> {
    this.#why = null;
    while (this.#now !== null && this.#now.text !== this.#now.sent) {
      const { text, base } = this.#now;
      const answer = await this.#send(text, base);
      if ("why" in answer) {
        this.#why = answer.why;
        return answer.why;
      }
      const isLast = this.#now.text === text;
      this.#now =
        answer.base === null && isLast
          ? null
          : { ...this.#now, base: answer.base ?? base, sent: text };
    }
    return null;
  }
}

export class Writings {
  readonly #send: (record: RecordId, text: string, base: Base) => Promise<Kept>;
  readonly #tell: (unsaved: ReadonlyMap<RecordId, Unsaved>) => void;
  readonly #all = new Map<RecordId, Writing>();

  constructor(
    send: (record: RecordId, text: string, base: Base) => Promise<Kept>,
    tell: (unsaved: ReadonlyMap<RecordId, Unsaved>) => void,
  ) {
    this.#send = send;
    this.#tell = tell;
  }

  of(record: RecordId): Writing {
    const known = this.#all.get(record);
    if (known !== undefined) {
      return known;
    }
    const made = new Writing(
      (text, base) => this.#send(record, text, base),
      () => this.#tell(this.#unsaved()),
    );
    this.#all.set(record, made);
    return made;
  }

  get isSaved(): boolean {
    return [...this.#all.values()].every(({ isSaved }) => isSaved);
  }

  async flush(): Promise<boolean> {
    await Promise.all([...this.#all.values()].map((writing) => writing.flush()));
    return this.isSaved;
  }

  #unsaved(): ReadonlyMap<RecordId, Unsaved> {
    return new Map(
      [...this.#all].flatMap(([record, { unsaved }]) =>
        unsaved === null ? [] : [[record, unsaved] as const],
      ),
    );
  }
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
