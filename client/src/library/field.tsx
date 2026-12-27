import { type KeyboardEvent, type ReactNode, useId } from "react";
import type { Cell } from "../core/cells.ts";
import { field, type Here, type Store, useIsRefused, useText, useTyping } from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { cleaned } from "./edits.ts";
import { texts } from "./texts.ts";

export function About({ cell }: { cell: Cell<unknown> }) {
  return cell.text === "here" ? <AboutAll cells={[cell]} /> : null;
}

export const hasKept = (cells: Iterable<Cell<unknown>>): boolean =>
  [...cells].some((cell) => cell.text === "here" && cell.kept.length > 0);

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
  const isRefused = useIsRefused(useDesk().typed, id);
  if (cell.text !== "here" || (isReadOnly && !isRefused && !cell.value && cell.kept.length === 0)) {
    return null;
  }
  return (
    <div className="field">
      {isReadOnly && !isRefused ? (
        <>
          <span className="field-label">{label}</span>
          <bdi className="field-text">{cell.value}</bdi>
        </>
      ) : (
        <>
          <label className="field-label" htmlFor={input}>
            {label}
          </label>
          <Input {...{ id, input, cell, isLong, isReadOnly, store }} />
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
  isReadOnly,
  store,
}: {
  id: string;
  input: string;
  cell: Here<string>;
  isLong: boolean;
  isReadOnly: boolean;
  store: Store<string>;
}) {
  const { typed } = useDesk();
  const typing = useTyping(typed, id, field, cell, (text, ...on) => store(cleaned(text), ...on));
  const value = useText(typing);
  const { why, isOpen } = typing.get();
  const props = {
    id: input,
    value,
    dir: "auto",
    spellCheck: isLong,
    readOnly: isReadOnly,
    "aria-invalid": why !== null,
    "aria-describedby": why === null ? undefined : `${input}-why`,
    onChange: ({ target }: { target: { value: string } }) => typing.change(target.value),
    onBlur: () => void typing.save(),
    onKeyDown: (event: KeyboardEvent) => {
      if (event.nativeEvent.isComposing) {
        return;
      }
      if (event.key === "Escape" && isOpen) {
        event.stopPropagation();
        typing.cancel();
      } else if (event.key === "Enter" && !(isLong && event.shiftKey)) {
        event.preventDefault();
        void typing.save();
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
