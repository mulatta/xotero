import { useEffect, useMemo } from "react";
import { type Shown, type Text, type Texts, useText } from "./typing.ts";

const shown = (isOpen: boolean): Shown => ({ isOpen, why: null, isNewer: false, isKept: false });
const [open, closed] = [shown(true), shown(false)];

export class Form<V> implements Text {
  readonly refused = null;
  readonly #first: V;
  readonly #isTyped: (value: V) => boolean;
  #value: V;
  readonly #changed = new Set<() => void>();

  constructor(first: V, isTyped: (value: V) => boolean = (value) => value !== first) {
    this.#first = first;
    this.#value = first;
    this.#isTyped = isTyped;
  }

  readonly get = (): Shown => (this.#isTyped(this.#value) ? open : closed);
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get value(): V {
    return this.#value;
  }

  get isOpen(): boolean {
    return this.get().isOpen;
  }

  change(value: V): void {
    this.#value = value;
    for (const each of this.#changed) {
      each();
    }
  }

  cancel(): void {
    this.change(this.#first);
  }

  async save(): Promise<void> {}
}

export function useForm<V>(
  texts: Texts,
  key: string,
  first: V,
  isTyped?: (value: V) => boolean,
): Form<V> {
  const form = useMemo(() => texts.of(key, () => new Form(first, isTyped)), [texts, key]);
  useEffect(() => () => texts.close(key), [texts, key]);
  useText(form);
  return form;
}
