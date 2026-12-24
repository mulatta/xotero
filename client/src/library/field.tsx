import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { Cell } from "../core/read.ts";
import { texts } from "../frame/texts.ts";
import { useDesk } from "./desk.ts";
import { cleaned } from "./edits.ts";
import { type Here, type Store, type Typed, Typing } from "./typing.ts";

export interface Editing<V> extends Typed<V> {
  change(value: V): void;
  cancel(): void;
  leave(): void;
}

export function useTyping<V>(
  key: string,
  cell: Here<V>,
  empty: V,
  store: Store<V>,
  same?: (a: V, b: V) => boolean,
): Editing<V> {
  const { typed } = useDesk();
  const typing = useMemo(() => typed.of(key, () => new Typing(cell, empty, same)), [typed, key]);
  const storing = useRef(store);
  storing.current = store;
  useLayoutEffect(() => typing.see(cell), [typing, cell]);
  const leave = () => typing.leave((value, base) => storing.current(value, base));
  useEffect(
    () => () => {
      void leave().then(() => typed.close(key));
    },
    [typing],
  );
  const shown = useSyncExternalStore(typing.subscribe, typing.get);
  return {
    ...shown,
    change: (value) => typing.change(value),
    cancel: () => typing.cancel(),
    leave: () => void leave(),
  };
}

export function About({ cell }: { cell: Cell<unknown> }) {
  return cell.text === "here" ? <AboutAll cells={[cell]} /> : null;
}

export function AboutAll({ cells }: { cells: Iterable<Cell<unknown>> }) {
  const { decide } = useDesk();
  const { item } = texts;
  const here = [...cells].filter((cell) => cell.text === "here");
  const kept = here.reduce((sum, cell) => sum + cell.kept.length, 0);
  return (
    <>
      {here.some(({ from }) => from === "own") && (
        <span className="waits" title={item.waitsLong}>
          {item.waits}
        </span>
      )}
      {kept > 0 && (
        <p className="kept">
          {item.kept(kept)}{" "}
          <button type="button" className="text-button" onClick={() => decide()}>
            {item.decide}
          </button>
        </p>
      )}
    </>
  );
}

export function Field({
  id,
  label,
  cell,
  isLong = false,
  isReadOnly,
  store,
  after,
}: {
  id: string;
  label: string;
  cell: Cell<string>;
  isLong?: boolean;
  isReadOnly: boolean;
  store: Store<string>;
  after?: ReactNode;
}) {
  const input = useId();
  if (cell.text !== "here" || (isReadOnly && !cell.value && cell.kept.length === 0)) {
    return null;
  }
  return (
    <div className="field">
      {isReadOnly ? (
        <>
          <span className="field-label">{label}</span>
          <bdi className="field-text">{cell.value}</bdi>
        </>
      ) : (
        <>
          <label className="field-label" htmlFor={input}>
            {label}
          </label>
          <Input id={id} input={input} cell={cell} isLong={isLong} store={store} />
        </>
      )}
      {after}
      <About cell={cell} />
    </div>
  );
}

function Input({
  id,
  input,
  cell,
  isLong,
  store,
}: {
  id: string;
  input: string;
  cell: Here<string>;
  isLong: boolean;
  store: Store<string>;
}) {
  const { value, why, isOpen, change, cancel, leave } = useTyping(id, cell, "", (text, base) =>
    store(cleaned(text), base),
  );
  const props = {
    id: input,
    value,
    dir: "auto",
    spellCheck: isLong,
    "aria-invalid": why !== null,
    "aria-describedby": why === null ? undefined : `${input}-why`,
    onChange: ({ target }: { target: { value: string } }) => change(target.value),
    onBlur: leave,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.nativeEvent.isComposing) {
        return;
      }
      if (event.key === "Escape" && isOpen) {
        event.stopPropagation();
        cancel();
      } else if (event.key === "Enter" && !(isLong && event.shiftKey)) {
        event.preventDefault();
        leave();
      }
    },
  };
  return (
    <>
      {isLong ? <textarea rows={1} {...props} /> : <input {...props} />}
      {why !== null && (
        <p id={`${input}-why`} className="why" role="alert">
          {why}
        </p>
      )}
    </>
  );
}
