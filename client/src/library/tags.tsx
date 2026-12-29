import { type RefObject, useId, useRef, useState } from "react";
import { unset } from "../host/tab.ts";
import { useAnswer } from "../ui/live.ts";
import { field, type Here, useIsRefused, useText, useTyping } from "../ui/typing.ts";
import { useLast } from "./ask.ts";
import { useChain } from "./chain.ts";
import { useDesk } from "./desk.ts";
import { cleaned, store } from "./edits.ts";
import { AboutAll, hasKept } from "./field.tsx";
import { plain } from "./plain.ts";
import type { Shown } from "./shown.tsx";
import { texts } from "./texts.ts";

const OFFERED = 20;

const nothing: Here<string> = { text: "here", value: "", base: unset, from: "own", kept: [] };

export function Tags({ answer, isReadOnly }: { answer: Shown<"item">; isReadOnly: boolean }) {
  const { record: item, tags: cells } = answer;
  const { client, row, typed } = useDesk();
  const { tags: said } = texts;
  const isRefused = useIsRefused(typed, `${item} tag`);
  const heading = useId();
  const input = useRef<HTMLInputElement>(null);
  const [why, setWhy] = useState<string | null>(null);
  const held = [...cells]
    .filter(([, cell]) => cell.text === "here" && cell.value === true)
    .map(([tag]) => tag)
    .sort();
  const set = useChain(cells, answer.unset, (tag, present: boolean, base) =>
    store({ client, library: row.library }, { type: "item.tag", item, tag, present, base }),
  );
  if (isReadOnly && !isRefused && held.length === 0 && !hasKept(cells.values())) {
    return null;
  }
  return (
    <section className="part" data-part="tags" aria-labelledby={heading}>
      <h3 id={heading} tabIndex={-1}>
        {said.title}
      </h3>
      <AboutAll cells={cells.values()} />
      <ul className="chips">
        {held.map((tag) => {
          const name = plain(tag, 200);
          return (
            <li key={tag} className="chip">
              <bdi>{name}</bdi>
              {!isReadOnly && (
                <button
                  type="button"
                  aria-label={said.remove(name)}
                  onClick={() =>
                    void set(tag, false).then((failed) => {
                      setWhy(failed);
                      input.current?.focus();
                    })
                  }
                >
                  ×
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {(!isReadOnly || isRefused) && (
        <AddTag
          input={input}
          id={`${item} tag`}
          held={held}
          isReadOnly={isReadOnly}
          add={(tag) => set(tag, true)}
          why={why}
          onTyped={() => setWhy(null)}
        />
      )}
    </section>
  );
}

function AddTag({
  input,
  id,
  held,
  isReadOnly,
  add,
  why: stays,
  onTyped,
}: {
  input: RefObject<HTMLInputElement | null>;
  id: string;
  held: readonly string[];
  isReadOnly: boolean;
  add: (tag: string) => Promise<string | null>;
  why: string | null;
  onTyped: () => void;
}) {
  const { typed } = useDesk();
  const { tags: said } = texts;
  const known = useId();
  const typing = useTyping(typed, id, field, nothing, async (words) => {
    const tag = cleaned(words);
    const why = tag === "" || held.includes(tag) ? null : await add(tag);
    return why === null ? { away: [] } : { why };
  });
  const words = useText(typing);
  const why = typing.get().why ?? stays;
  return (
    <>
      <form
        className="add-tag"
        onSubmit={(event) => {
          event.preventDefault();
          void typing.save();
        }}
      >
        <input
          ref={input}
          dir="auto"
          aria-label={said.add}
          placeholder={said.add}
          list={known}
          aria-invalid={why !== null}
          value={words}
          readOnly={isReadOnly}
          onChange={({ target }) => {
            typing.change(target.value);
            onTyped();
          }}
          onBlur={() => void typing.save()}
          onKeyDown={(event) => {
            if (isReadOnly && event.key === "Escape") {
              event.stopPropagation();
              typing.cancel();
            }
          }}
        />
        {words !== "" && <Known id={known} words={words} without={held} />}
      </form>
      {why !== null && (
        <p className="why" role="alert">
          {why}
        </p>
      )}
    </>
  );
}

function Known({ id, words, without }: { id: string; words: string; without: readonly string[] }) {
  const { client, row } = useDesk();
  const rows = useLast(useAnswer(client, { ask: "tags", library: row.library, scope: "all" }));
  const wanted = words.toLocaleLowerCase();
  const offered = (rows ?? [])
    .filter(({ tag }) => tag.toLocaleLowerCase().includes(wanted) && !without.includes(tag))
    .slice(0, OFFERED);
  return (
    <datalist id={id}>
      {offered.map(({ tag }) => (
        <option key={tag} value={tag} />
      ))}
    </datalist>
  );
}
