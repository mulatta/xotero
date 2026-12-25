import { useEffect, useRef, useState } from "react";
import type { Cell } from "../core/cells.ts";
import type { Base } from "../core/command.ts";
import type { Stored } from "../ui/typing.ts";
import { whyOf } from "./edits.ts";

interface Sent<V> {
  readonly from: Base["version"];
  readonly value: V;
  readonly stored: Promise<Stored>;
}

export class Chain<K, V> {
  readonly #sent = new Map<K, Sent<V>>();

  set(
    key: K,
    value: V,
    base: Base,
    send: (value: V, base: Base) => Promise<Stored>,
  ): Promise<Stored> {
    const last = this.#sent.get(key);
    const isNext = last !== undefined && last.from === base.version;
    if (isNext && last.value === value) {
      return last.stored;
    }
    const stored = isNext
      ? last.stored.then((answer) => send(value, "base" in answer ? answer.base : base))
      : send(value, base);
    const sent = { from: base.version, value, stored };
    this.#sent.set(key, sent);
    void stored.then((answer) => {
      if ("why" in answer && this.#sent.get(key) === sent) {
        this.#sent.delete(key);
      }
    });
    return stored;
  }

  see(baseOf: (key: K) => Base): void {
    for (const [key, { from }] of this.#sent) {
      if (baseOf(key).version !== from) {
        this.#sent.delete(key);
      }
    }
  }
}

export function useChain<K, V>(
  cells: ReadonlyMap<K, Cell<unknown>>,
  unset: Base,
  send: (key: K, value: V, base: Base) => Promise<Stored>,
): (key: K, value: V) => Promise<string | null> {
  const [chain] = useState(() => new Chain<K, V>());
  const latest = useRef({ cells, send });
  latest.current = { cells, send };
  const baseOf = (key: K) => {
    const cell = latest.current.cells.get(key);
    return cell?.text === "here" ? cell.base : unset;
  };
  useEffect(() => chain.see(baseOf));
  return async (key, value) =>
    whyOf(
      await chain.set(key, value, baseOf(key), (value, base) =>
        latest.current.send(key, value, base),
      ),
    );
}
