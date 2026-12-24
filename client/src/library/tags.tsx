import { useId, useRef, useState } from "react";
import { texts } from "../frame/texts.ts";
import { useAnswer } from "../ui/live.ts";
import { useLast } from "./ask.ts";
import { useChain } from "./chain.ts";
import { useDesk } from "./desk.ts";
import { cleaned, store } from "./edits.ts";
import { AboutAll } from "./field.tsx";
import { plain } from "./plain.ts";
import type { Shown } from "./shown.tsx";

const OFFERED = 20;

export function Tags({ answer, isReadOnly }: { answer: Shown<"item">; isReadOnly: boolean }) {
  const { record: item, tags: cells, unset } = answer;
  const { client, row } = useDesk();
  const { tags: said } = texts;
  const heading = useId();
  const input = useRef<HTMLInputElement>(null);
  const [words, setWords] = useState("");
  const [why, setWhy] = useState<string | null>(null);
  const held = [...cells]
    .filter(([, cell]) => cell.text === "here" && cell.value === true)
    .map(([tag]) => tag)
    .sort();
  const set = useChain(cells, unset, (tag, present: boolean, base) =>
    store({ client, library: row.library }, { type: "item.tag", item, tag, present, base }),
  );
  if (isReadOnly && held.length === 0) {
    return null;
  }
  const add = async () => {
    const tag = cleaned(words);
    const failed = tag === "" || held.includes(tag) ? null : await set(tag, true);
    setWhy(failed);
    if (failed === null) {
      setWords("");
    }
  };
  return (
    <section className="part" aria-labelledby={heading}>
      <h3 id={heading}>{said.title}</h3>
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
      {!isReadOnly && (
        <form
          className="add-tag"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <input
            ref={input}
            dir="auto"
            aria-label={said.add}
            placeholder={said.add}
            list={`${heading}-known`}
            aria-invalid={why !== null}
            value={words}
            onChange={({ target }) => {
              setWords(target.value);
              setWhy(null);
            }}
            onBlur={() => void add()}
          />
          {words !== "" && <Known id={`${heading}-known`} words={words} without={held} />}
        </form>
      )}
      {why !== null && (
        <p className="why" role="alert">
          {why}
        </p>
      )}
    </section>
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
