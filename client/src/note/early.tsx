import { useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { Form } from "../ui/form.ts";
import type { Refused } from "../ui/typing.ts";
import { EarlyBar } from "./bar.tsx";
import type { Pictures } from "./images.ts";
import { LinkField, type Linking } from "./link.tsx";
import { Shown } from "./show.tsx";
import { texts } from "./texts.ts";
import type { Node } from "./tree.ts";

interface Taken {
  readonly text: string;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly scroll: number;
  readonly hasFocus: boolean;
  readonly refused: Refused<string> | null;
}

const nothing: Taken = { text: "", point: null, scroll: 0, hasFocus: false, refused: null };

const shown = (isOpen: boolean) => ({ isOpen, why: null, isNewer: false, isKept: false });
const [open, closed] = [shown(true), shown(false)];

export class Early {
  #now = nothing;
  #sent: readonly Taken[] = [];
  readonly #changed = new Set<() => void>();

  readonly get = () => (this.value === "" ? closed : open);
  readonly subscribe = (changed: () => void): (() => void) => {
    this.#changed.add(changed);
    return () => this.#changed.delete(changed);
  };

  get text(): string {
    return this.#now.text;
  }

  get value(): string {
    return [...this.#sent, this.#now].map(({ text }) => text).join("");
  }

  get refused(): Refused<string> | null {
    return this.#now.refused;
  }

  put(some: Partial<Taken>): void {
    const next = { ...this.#now, ...some };
    this.#go(next.text === "" ? { ...next, refused: null } : next);
  }

  take(): Taken {
    const taken = this.#now;
    this.#go(nothing);
    return taken;
  }

  async send(store: (text: string) => Promise<string | null>): Promise<void> {
    const taken = this.#now;
    this.#go(nothing, [...this.#sent, taken]);
    const why = await store(taken.text);
    const value = taken.text + this.text;
    this.#go(
      why === null ? this.#now : { ...this.#now, text: value, refused: { value, why } },
      this.#sent.filter((one) => one !== taken),
    );
  }

  save(): Promise<void> {
    return Promise.resolve();
  }

  cancel(): void {
    this.#go(nothing);
  }

  #go(next: Taken, sent = this.#sent): void {
    this.#now = next;
    this.#sent = sent;
    for (const each of this.#changed) {
      each();
    }
  }
}

interface EarlyProps {
  readonly id?: string;
  readonly early: Early;
  readonly nodes: readonly Node[];
  readonly label: string;
  readonly pictures: Pictures;
  readonly canAddPictures: boolean;
  readonly canType?: boolean;
  readonly onCompose?: (isComposing: boolean) => void;
}

export function NoEditor({
  linking,
  isAwaited = false,
  ...given
}: EarlyProps & { linking: Form<Linking | null>; isAwaited?: boolean }) {
  const { early, nodes, pictures } = given;
  const address = useId();
  const hasText = () => early.text !== "";
  const isTyped = useSyncExternalStore(early.subscribe, hasText, hasText);
  const refused = () => early.refused;
  const why = useSyncExternalStore(early.subscribe, refused, refused)?.why;
  return (
    <>
      <LinkField id={address} linking={linking} />
      {isAwaited || isTyped ? (
        <EarlyEditor {...given} />
      ) : (
        <Shown nodes={nodes} pictures={pictures} />
      )}
      {why !== undefined && (
        <p className="why" role="alert">
          {why}
        </p>
      )}
    </>
  );
}

function EarlyEditor({
  id,
  early,
  nodes,
  label,
  pictures,
  canAddPictures,
  canType = false,
  onCompose,
}: EarlyProps) {
  const box = useRef<HTMLLabelElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const lacking = useRef("");
  const isComposing = useRef(false);
  const catchUp = () => {
    const { length } = lacking.current;
    if (field.current !== null && length > 0 && !isComposing.current) {
      const { selectionStart, selectionEnd, selectionDirection } = field.current;
      field.current.setRangeText(lacking.current, 0, 0);
      field.current.setSelectionRange(
        selectionStart + length,
        selectionEnd + length,
        selectionDirection,
      );
      lacking.current = "";
    }
  };
  const compose = (is: boolean) => {
    isComposing.current = is;
    catchUp();
    onCompose?.(is);
  };
  useLayoutEffect(
    () =>
      early.subscribe(() => {
        const { text } = early;
        lacking.current = text.slice(0, text.length - (field.current?.value ?? text).length);
        catchUp();
      }),
    [early],
  );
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
      onPointerDown={({ clientX, clientY, currentTarget, target }) => {
        if (target === field.current) {
          return;
        }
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
        onInput={({ currentTarget }) => early.put({ text: lacking.current + currentTarget.value })}
        onCompositionStart={() => compose(true)}
        onCompositionEnd={() => compose(false)}
      />
    </label>
  );
}
