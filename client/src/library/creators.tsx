import { type FocusEvent, useId, useRef, useState } from "react";
import { type Creator, type CreatorRole, creatorRoles } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import { MenuButton } from "../ui/menu.tsx";
import {
  type Here,
  type Kind,
  type Store,
  useIsRefused,
  useText,
  useTyping,
} from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { cleanedCreators } from "./edits.ts";
import { About } from "./field.tsx";
import { plain } from "./plain.ts";
import { texts } from "./texts.ts";

const SHOWN = 30;
const READ = 200;

export const people: Kind<Creator[]> = {
  read: ({ value }) => value ?? [],
  same: (one, other) =>
    JSON.stringify(cleanedCreators(one) ?? one) === JSON.stringify(cleanedCreators(other) ?? other),
  follows: true,
  isTimed: false,
  replaces: true,
};

const nameOf = ({ name, family, given }: Creator) =>
  plain(name ?? (given ? `${family}, ${given}` : family), 200);

export function Creators({
  id,
  cell,
  isReadOnly,
  store,
}: {
  id: string;
  cell: Cell<Creator[]>;
  isReadOnly: boolean;
  store: Store<Creator[]>;
}) {
  const { creators: said } = texts;
  const heading = useId();
  const isRefused = useIsRefused(useDesk().typed, id);
  if (
    cell.text !== "here" ||
    (isReadOnly && !isRefused && !cell.value?.length && cell.kept.length === 0)
  ) {
    return null;
  }
  return (
    <section className="part" aria-labelledby={heading}>
      <h3 id={heading}>{said.title}</h3>
      {isReadOnly && !isRefused ? (
        <Names creators={cell.value ?? []} />
      ) : (
        <Editor id={id} cell={cell} isReadOnly={isReadOnly} store={store} />
      )}
      <About cell={cell} />
    </section>
  );
}

function Names({ creators }: { creators: readonly Creator[] }) {
  const { creators: said } = texts;
  const list = useRef<HTMLUListElement>(null);
  const [isWhole, setIsWhole] = useState(false);
  const shown = isWhole ? creators : creators.slice(0, READ);
  return (
    <>
      <ul ref={list} tabIndex={-1} aria-label={said.title} className="names">
        {shown.map((creator, n) => (
          <li key={`${n}-${nameOf(creator)}`}>
            <bdi>{nameOf(creator)}</bdi>
            {creator.role !== "author" && <span className="about">{said.roles[creator.role]}</span>}
          </li>
        ))}
      </ul>
      {shown.length < creators.length && (
        <button
          type="button"
          className="text-button"
          onClick={() => {
            setIsWhole(true);
            list.current?.focus({ preventScroll: true });
          }}
        >
          {said.all(creators.length)}
        </button>
      )}
    </>
  );
}

function Editor({
  id,
  cell,
  isReadOnly,
  store,
}: {
  id: string;
  cell: Here<Creator[]>;
  isReadOnly: boolean;
  store: Store<Creator[]>;
}) {
  const { creators: said } = texts;
  const group = useRef<HTMLFieldSetElement>(null);
  const adding = useRef<HTMLButtonElement>(null);
  const [isWhole, setIsWhole] = useState(false);
  const { typed } = useDesk();
  const typing = useTyping(typed, id, people, cell, async (value, ...on) => {
    const kept = cleanedCreators(value);
    return kept === null ? { why: said.nameless } : store(kept, ...on);
  });
  const value = useText(typing);
  const { why, isOpen } = typing.get();
  const change = (next: Creator[]) => typing.change(next);
  const shown = isWhole ? value : value.slice(0, SHOWN);
  const focus = (n: number, what: "input" | "button") =>
    setTimeout(() => {
      const row = group.current?.querySelector(`[data-n="${n}"]`);
      (row?.querySelector<HTMLElement>(what) ?? adding.current)?.focus();
    });
  const set = (n: number, creator: Creator) => change(value.with(n, creator));
  const join = (n: number) => {
    const { role = "author", family, given } = value[n] ?? {};
    set(n, { role, name: [given, family].filter(Boolean).join(" ") });
  };
  const split = (n: number, name: string) => {
    const words = name.trim().split(/\s+/);
    const family = words.pop() ?? "";
    const given = words.join(" ");
    set(n, { role: value[n]?.role ?? "author", family, ...(given && { given }) });
  };
  const move = (n: number, by: number) => {
    const next = [...value];
    next.splice(n + by, 0, ...next.splice(n, 1));
    change(next);
    focus(n + by, "button");
  };
  const remove = (n: number) => {
    change(value.toSpliced(n, 1));
    focus(Math.min(n, value.length - 2), "button");
  };
  const blur = ({ currentTarget }: FocusEvent) => {
    setTimeout(() => {
      if (!currentTarget.contains(document.activeElement)) {
        void typing.save();
      }
    });
  };
  return (
    <fieldset
      ref={group}
      aria-label={said.title}
      className="creators"
      tabIndex={isReadOnly && value.length === 0 ? 0 : undefined}
      onBlur={blur}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          return;
        }
        if (event.key === "Escape" && isOpen) {
          event.stopPropagation();
          typing.cancel();
        } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          void typing.save();
        }
      }}
    >
      {shown.map((creator, n) => {
        const { role, name, family, given } = creator;
        const at = n + 1;
        return (
          <div key={n} data-n={n} className="creator">
            <select
              aria-label={said.role(at)}
              value={role}
              disabled={isReadOnly}
              onChange={({ target }) =>
                set(n, { ...creator, role: target.value as CreatorRole } as Creator)
              }
            >
              {creatorRoles.map((role) => (
                <option key={role} value={role}>
                  {said.roles[role]}
                </option>
              ))}
            </select>
            {name === undefined ? (
              <>
                <input
                  dir="auto"
                  aria-label={said.family(at)}
                  placeholder={said.familyHint}
                  value={family}
                  readOnly={isReadOnly}
                  onChange={({ target }) =>
                    set(n, { role, family: target.value, ...(given && { given }) })
                  }
                />
                <input
                  dir="auto"
                  aria-label={said.given(at)}
                  placeholder={said.givenHint}
                  value={given ?? ""}
                  readOnly={isReadOnly}
                  onChange={({ target }) =>
                    set(n, {
                      role,
                      family: family ?? "",
                      ...(target.value && { given: target.value }),
                    })
                  }
                />
              </>
            ) : (
              <input
                dir="auto"
                className="creator-whole"
                aria-label={said.whole(at)}
                placeholder={said.wholeHint}
                value={name}
                readOnly={isReadOnly}
                onChange={({ target }) => set(n, { role, name: target.value })}
              />
            )}
            {!isReadOnly && (
              <MenuButton
                label="⋯"
                name={said.actions(at)}
                variant="ghost"
                choices={[
                  name === undefined
                    ? { label: said.one, run: () => join(n) }
                    : { label: said.two, run: () => split(n, name) },
                  ...(n > 0 ? [{ label: said.up, run: () => move(n, -1) }] : []),
                  ...(at < value.length ? [{ label: said.down, run: () => move(n, 1) }] : []),
                  { label: said.remove, run: () => remove(n) },
                ]}
              />
            )}
          </div>
        );
      })}
      {shown.length < value.length && (
        <button
          type="button"
          className="text-button"
          onClick={() => {
            setIsWhole(true);
            focus(SHOWN, "input");
          }}
        >
          {said.all(value.length)}
        </button>
      )}
      {why !== null && (
        <p className="why" role="alert">
          {why}
        </p>
      )}
      {!isReadOnly && (
        <button
          ref={adding}
          type="button"
          className="text-button"
          onClick={() => {
            const role = value.at(-1)?.role ?? "author";
            setIsWhole(isWhole || value.length >= SHOWN);
            change([...value, { role, family: "" }]);
            focus(value.length, "input");
          }}
        >
          {said.add}
        </button>
      )}
    </fieldset>
  );
}
