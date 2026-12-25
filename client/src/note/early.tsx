import { useLayoutEffect, useRef } from "react";
import { EarlyBar } from "./bar.tsx";
import type { Pictures } from "./images.ts";
import { Shown } from "./show.tsx";
import { texts } from "./texts.ts";
import type { Node } from "./tree.ts";

interface Taken {
  readonly text: string;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly scroll: number;
  readonly hasFocus: boolean;
}

const nothing: Taken = { text: "", point: null, scroll: 0, hasFocus: false };

const shown = (isOpen: boolean) => ({ isOpen, why: null, isNewer: false, isKept: false });
const [open, closed] = [shown(true), shown(false)];

export class Early {
  #now = nothing;
  readonly #changed = new Set<() => void>();
  readonly refused = null;

  readonly get = () => (this.#now.text === "" ? closed : open);
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get text(): string {
    return this.#now.text;
  }

  get value(): string {
    return this.#now.text;
  }

  put(some: Partial<Taken>): void {
    this.#go({ ...this.#now, ...some });
  }

  take(): Taken {
    const taken = this.#now;
    this.#go(nothing);
    return taken;
  }

  save(): Promise<void> {
    return Promise.resolve();
  }

  cancel(): void {
    this.#go(nothing);
  }

  #go(next: Taken): void {
    const before = this.get();
    this.#now = next;
    if (this.get() !== before) {
      for (const each of this.#changed) {
        each();
      }
    }
  }
}

export function EarlyEditor({
  id,
  early,
  nodes,
  label,
  pictures,
  canAddPictures,
  canType,
  onCompose,
}: {
  id: string;
  early: Early;
  nodes: readonly Node[];
  label: string;
  pictures: Pictures;
  canAddPictures: boolean;
  canType: boolean;
  onCompose: (isComposing: boolean) => void;
}) {
  const box = useRef<HTMLLabelElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const shownIn = (label: HTMLLabelElement | null) => label?.querySelector(".note-text");
  useLayoutEffect(() => {
    const [shown, text] = [shownIn(box.current), field.current];
    return () => {
      early.put({
        scroll: shown?.scrollTop ?? 0,
        hasFocus: document.activeElement === text,
      });
    };
  }, [early]);
  return (
    <label
      ref={box}
      htmlFor={id}
      className={nodes.length === 0 ? "note-editor note-early" : "note-editor note-early has-text"}
      onPointerDown={({ clientX, clientY, currentTarget }) => {
        const { left = 0, top = 0 } = shownIn(currentTarget)?.getBoundingClientRect() ?? {};
        early.put({ point: { x: clientX - left, y: clientY - top } });
      }}
    >
      <EarlyBar canAddPictures={canAddPictures} />
      <Shown nodes={nodes} pictures={pictures} />
      <textarea
        ref={field}
        id={id}
        aria-label={label}
        defaultValue={early.text}
        placeholder={texts.placeholder}
        readOnly={!canType}
        onChange={({ target }) => early.put({ text: target.value })}
        onCompositionStart={() => onCompose(true)}
        onCompositionEnd={() => onCompose(false)}
      />
    </label>
  );
}
