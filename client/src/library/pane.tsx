import { type RefObject, useEffect, useId, useState } from "react";
import type { ItemType, RecordId } from "../api/generated.ts";
import { itemTypes } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Draft } from "../core/command.ts";
import type { ChildRow, RecordAnswer } from "../core/read/record.ts";
import type { CollectionRow } from "../core/scope.ts";
import { Button } from "../ui/button.tsx";
import { dayOf } from "../ui/format.ts";
import { untilInput } from "../ui/inputs.ts";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { useLast } from "./ask.ts";
import { useChain } from "./chain.ts";
import { Creators } from "./creators.tsx";
import { type Desk, useDesk } from "./desk.ts";
import { LinkDialog, PickItem, TypeDialog } from "./dialogs.tsx";
import { addFiles, createLink, createNote, store, trash } from "./edits.ts";
import { About, AboutAll, Field, hasKept } from "./field.tsx";
import { FilePart, FileRow, paperOf, reading } from "./file.tsx";
import { useKeptFocus } from "./focus.ts";
import type { Box } from "./keys.ts";
import { orderOf } from "./list.tsx";
import { NotePart } from "./note-part.tsx";
import { plain } from "./plain.ts";
import { type Selection, type Wish, writing } from "../ui/selection.ts";
import { AddFiles, isTrue, OpenAddress, type Shown, textOf } from "./shown.tsx";
import { Tags } from "./tags.tsx";
import { texts } from "./texts.ts";
import { fieldsOf, hiddenBy, type TextField } from "./types.ts";

const boxes: { readonly [F in TextField]?: Box } = {
  title: "long",
  abstract: "lined",
  extra: "lined",
  rights: "long",
};
const CONTROLS =
  "textarea:enabled, input:enabled:not([type=file]), select:enabled, button:enabled, a[href]";
const TEXT = "textarea, .note-editor [role=textbox]";

export function grant(
  desk: Pick<Desk, "client" | "row" | "dialog">,
  pane: HTMLElement | null,
  { to, standing, heard }: Pick<Wish, "to" | "standing" | "heard">,
  answer: RecordAnswer,
  isReadOnly: boolean,
  end: () => void,
): () => void {
  let isHeld = true;
  let unheard = () => {};
  const stop = () => {
    isHeld = false;
    unheard();
  };
  const grantNow = (work: () => void) => {
    const act = () => {
      const now = standing();
      if (isHeld && now !== "waiting") {
        stop();
        if (now === "allowed") {
          work();
        }
        end();
      }
    };
    if (isHeld) {
      unheard = heard(act);
      act();
    }
  };
  const into = (what: string) =>
    grantNow(() => (pane?.querySelector<HTMLElement>(what) ?? pane)?.focus());
  if (to === "open" && answer.kind !== "note") {
    void paperOf(desk, answer).then((paper) =>
      paper === null ? into(CONTROLS) : grantNow(() => desk.dialog(reading(paper, null))),
    );
  } else if (answer.kind !== "note" || isReadOnly || answer.cells.text.text === "here") {
    into(TEXT);
  }
  return stop;
}

export function Pane({
  pane,
  selection,
  collections,
  wish,
  onWish,
}: {
  pane: RefObject<HTMLElement | null>;
  selection: Selection;
  collections: readonly CollectionRow[];
  wish: Wish | null;
  onWish: (wish: Wish | null) => void;
}) {
  const { toList } = useDesk();
  useKeptFocus(pane);
  const { item } = texts;
  const { records, active } = selection;
  const [one] = records.size === 1 ? records : [active?.record];
  return (
    <aside
      ref={pane}
      className="pane"
      aria-label={item.label}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          toList();
        }
      }}
    >
      {records.size > 1 ? (
        <p className="empty">{item.many(records.size)}</p>
      ) : one === undefined || records.size === 0 ? (
        <p className="empty">{item.none}</p>
      ) : (
        <Record
          key={one}
          pane={pane}
          record={one}
          collections={collections}
          wish={wish}
          onWish={onWish}
        />
      )}
    </aside>
  );
}

function Record({
  pane,
  record,
  collections,
  wish,
  onWish,
}: {
  pane: RefObject<HTMLElement | null>;
  record: RecordId;
  collections: readonly CollectionRow[];
  wish: Wish | null;
  onWish: (wish: Wish | null) => void;
}) {
  const desk = useDesk();
  const { client, row } = desk;
  const [inner, setInner] = useState<RecordId | null>(null);
  const [had, setHad] = useState<RecordId | null>(null);
  const shown = inner ?? record;
  const answer = useAnswer(client, { ask: "record", library: row.library, record: shown });
  const last = useLast(answer ?? undefined);
  const outer = useAnswer(client, { ask: "record", library: row.library, record });
  const isReadOnly = !row.rights.records || isTrue(last?.trashed) || isTrue(outer?.trashed);
  const wished = wish?.record === shown ? answer : wish?.record === record ? outer : undefined;
  useEffect(() => {
    if (wish === null || wished === undefined) {
      return;
    }
    const end = () => onWish(null);
    if (wished === null) {
      end();
      return;
    }
    return grant(desk, pane.current, wish, wished, isReadOnly, end);
  }, [wish, wished, isReadOnly]);
  useEffect(() => {
    if (inner !== null) {
      document.getElementById("pane-back")?.focus();
    } else if (had !== null) {
      document.querySelector<HTMLElement>(`[data-child="${had}"]`)?.focus();
      setHad(null);
    }
  }, [inner]);
  if (answer === null) {
    return <p className="empty">{texts.item.gone}</p>;
  }
  if (last === undefined) {
    return null;
  }
  const back = () => {
    setHad(inner);
    setInner(null);
  };
  return (
    <div id="pane" className="pane-body">
      {inner !== null && (
        <button id="pane-back" type="button" className="text-button" onClick={back}>
          ‹ {texts.item.back(plain(titleOf(outer), 60) || texts.list.untitled)}
        </button>
      )}
      {isTrue(last.trashed) && <p className="kept">{texts.item.inTrash}</p>}
      <About cell={last.trashed} />
      {last.kind === "item" && (
        <ItemPart
          key={last.record}
          answer={last}
          collections={collections}
          isReadOnly={isReadOnly}
          onInner={setInner}
          onNew={(made, isStill) => {
            if (isStill()) {
              onWish(writing(made, isStill));
              setInner(made);
            }
          }}
        />
      )}
      {last.kind === "attachment" && (
        <FilePart key={last.record} answer={last} isReadOnly={isReadOnly} />
      )}
      {last.kind === "note" && <NotePart key={last.record} answer={last} isReadOnly={isReadOnly} />}
      {last.kind === "collection" && (
        <Field
          key={last.record}
          id={`${last.record} name`}
          label={texts.ask.name}
          cell={last.cells.name}
          isReadOnly
          store={async () => ({ why: "" })}
        />
      )}
      {last.kind === "annotation" && (
        <p className="note">
          {plain(textOf(last.cells.text) || textOf(last.cells.comment), 5_000)}
        </p>
      )}
      <Added answer={last} />
    </div>
  );
}

function titleOf(answer: RecordAnswer | null | undefined): string {
  return answer?.kind === "item" ? textOf(answer.cells.title) : "";
}

function Added({ answer: { added } }: { answer: RecordAnswer }) {
  const { item } = texts;
  const who = added.mine || added.by === null ? item.you : shared.member(added.by);
  return (
    <p className="quiet added">
      {added.at === null ? item.addedHere : item.added(dayOf(added.at), who)}
    </p>
  );
}

function ItemPart({
  answer,
  collections,
  isReadOnly,
  onInner,
  onNew,
}: {
  answer: Shown<"item">;
  collections: readonly CollectionRow[];
  isReadOnly: boolean;
  onInner: (record: RecordId) => void;
  onNew: (record: RecordId, isStill: () => boolean) => void;
}) {
  const { client, row } = useDesk();
  const at = { client, library: row.library };
  const { record: item, cells } = answer;
  const type: ItemType =
    cells.type.text === "here" && cells.type.value !== null && cells.type.value in fieldsOf
      ? cells.type.value
      : "document";
  const field = (name: TextField) => (
    <Field
      key={name}
      id={`${item} ${name}`}
      label={shared.fields[name]}
      cell={cells[name]}
      box={boxes[name] ?? "short"}
      isReadOnly={isReadOnly}
      store={(value, base) =>
        store(at, { type: "item.set", item, field: name, value, base } as Draft)
      }
      after={name === "url" && <OpenAddress address={textOf(cells.url)} />}
    />
  );
  const [title, ...others] = fieldsOf[type];
  return (
    <>
      <div className="fields">
        <Type answer={answer} isReadOnly={isReadOnly} />
        {title !== undefined && field(title)}
      </div>
      <Creators
        id={`${item} creators`}
        cell={cells.creators}
        isReadOnly={isReadOnly}
        store={(value, base) =>
          store(at, { type: "item.set", item, field: "creators", value, base })
        }
      />
      <div className="fields">{others.map(field)}</div>
      <Children answer={answer} isReadOnly={isReadOnly} onInner={onInner} onNew={onNew} />
      <Tags answer={answer} isReadOnly={isReadOnly} />
      <InCollections answer={answer} collections={collections} isReadOnly={isReadOnly} />
      <Links answer={answer} isReadOnly={isReadOnly} />
    </>
  );
}

function Type({ answer, isReadOnly }: { answer: Shown<"item">; isReadOnly: boolean }) {
  const { client, row, typed, dialog, say } = useDesk();
  const id = useId();
  const { record: item, cells } = answer;
  const cell = cells.type;
  const chain = useChain(new Map([["type", cell]]), answer.unset, (_, value: ItemType, base) =>
    store({ client, library: row.library }, { type: "item.set", item, field: "type", value, base }),
  );
  if (cell.text !== "here") {
    return null;
  }
  const { value: from } = cell;
  const set = (value: ItemType) => chain("type", value);
  const choose = (to: ItemType) => {
    const valueOf = (field: TextField) =>
      String(typed.shown(`${item} ${field}`) ?? textOf(cells[field]));
    const hidden = from === null ? [] : hiddenBy(from, to, valueOf);
    if (hidden.length === 0) {
      void set(to).then((why) => why !== null && say(why));
    } else {
      dialog(
        <TypeDialog
          type={to}
          hidden={hidden.map((field) => [field, valueOf(field)])}
          onConfirm={() => set(to)}
        />,
      );
    }
  };
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {texts.item.type}
      </label>
      {isReadOnly ? (
        <span id={id} className="field-text">
          {from === null ? texts.item.noType : shared.types[from]}
        </span>
      ) : (
        <select
          id={id}
          value={from ?? ""}
          onChange={({ target }) => choose(target.value as ItemType)}
        >
          {from === null && <option value="">{texts.item.noType}</option>}
          {itemTypes.map((type) => (
            <option key={type} value={type}>
              {shared.types[type]}
            </option>
          ))}
        </select>
      )}
      <About cell={cell} />
    </div>
  );
}

function Children({
  answer: { record: item, children },
  isReadOnly,
  onInner,
  onNew,
}: {
  answer: Shown<"item">;
  isReadOnly: boolean;
  onInner: (record: RecordId) => void;
  onNew: (record: RecordId, isStill: () => boolean) => void;
}) {
  const { client, row, dialog, say } = useDesk();
  const at = { client, library: row.library };
  const heading = useId();
  const { below, act } = texts;
  const [isOver, setIsOver] = useState(false);
  const shown = children.filter(({ trashed }) => !trashed);
  const canAdd = !isReadOnly && row.rights.files;
  const add = async (files: readonly File[]) => {
    const { count, why } = await addFiles(at, item, files);
    say([count > 0 ? act.done.files(count) : null, why].filter(Boolean).join(". ") || null);
  };
  const remove = async (child: ChildRow) => {
    const { count, why } = await trash(at, [child.record], true);
    say(why ?? act.done.trash(count));
    if (why === null) {
      document.getElementById(heading)?.focus();
    }
  };
  if (isReadOnly && shown.length === 0) {
    return null;
  }
  return (
    <section
      className={isOver ? "part drop-now" : "part"}
      aria-labelledby={heading}
      onDragOver={(event) => {
        if (canAdd && event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setIsOver(true);
        }
      }}
      onDragLeave={() => setIsOver(false)}
      onDrop={(event) => {
        setIsOver(false);
        if (canAdd && event.dataTransfer.files.length > 0) {
          event.preventDefault();
          void add([...event.dataTransfer.files]);
        }
      }}
    >
      <h3 id={heading} tabIndex={-1}>
        {below.title}
      </h3>
      <ul className="children">
        {shown.map((child) => {
          const title = plain(child.title) || texts.list.untitled;
          return (
            <li key={child.record}>
              <span className={`kind kind-${child.kind}`} aria-hidden="true" />
              <button
                type="button"
                className="child"
                data-child={child.record}
                aria-label={below.open(title)}
                onClick={() => onInner(child.record)}
              >
                <bdi>{title}</bdi>
              </button>
              {!isReadOnly && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={below.trash(title)}
                  title={below.trash(title)}
                  onClick={() => void remove(child)}
                >
                  ×
                </button>
              )}
              {child.kind === "attachment" && <FileRow record={child.record} title={title} />}
            </li>
          );
        })}
      </ul>
      {!isReadOnly && (
        <div className="part-actions">
          {canAdd && <AddFiles onFiles={add} />}
          <Button
            variant="outline"
            onClick={() =>
              dialog(<LinkDialog onAdd={async (link) => (await createLink(at, item, link)).why} />)
            }
          >
            {below.addLink}
          </Button>
          <Button
            variant="outline"
            onClick={async () => {
              const isStill = untilInput();
              const { note, why } = await createNote(at, item);
              if (why === null) {
                onNew(note, isStill);
              } else {
                say(why);
              }
            }}
          >
            {texts.note.add}
          </Button>
        </div>
      )}
    </section>
  );
}

const held = <K,>(cells: ReadonlyMap<K, Cell<boolean>>): K[] =>
  [...cells].flatMap(([key, cell]) => (isTrue(cell) ? [key] : []));

function InCollections({
  answer: { record: item, collections: cells, unset },
  collections,
  isReadOnly,
}: {
  answer: Shown<"item">;
  collections: readonly CollectionRow[];
  isReadOnly: boolean;
}) {
  const { client, row, say } = useDesk();
  const heading = useId();
  const names = new Map(collections.map(({ record, name }) => [record, plain(name)]));
  const inside = held(cells).filter((collection) => names.has(collection));
  const set = useChain(cells, unset, (collection, present: boolean, base) =>
    store(
      { client, library: row.library },
      { type: "item.collect", item, collection, present, base },
    ),
  );
  if (inside.length === 0 && !hasKept(cells.values())) {
    return null;
  }
  const remove = async (collection: RecordId) => {
    say(await set(collection, false));
    document.getElementById(heading)?.focus();
  };
  return (
    <section className="part" aria-labelledby={heading}>
      <h3 id={heading} tabIndex={-1}>
        {texts.collections.title}
      </h3>
      <AboutAll cells={cells.values()} />
      <ul className="chips">
        {inside.map((collection) => {
          const name = names.get(collection) || texts.list.untitled;
          return (
            <li key={collection} className="chip">
              <bdi>{name}</bdi>
              {!isReadOnly && (
                <button
                  type="button"
                  aria-label={texts.collections.remove(name)}
                  onClick={() => void remove(collection)}
                >
                  ×
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Links({
  answer: { record: item, links: cells, unset },
  isReadOnly,
}: {
  answer: Shown<"item">;
  isReadOnly: boolean;
}) {
  const { client, row, dialog, say, show } = useDesk();
  const at = { client, library: row.library };
  const heading = useId();
  const { linked, list } = texts;
  const records = held(cells).sort();
  const order = orderOf(row.library, { records });
  const asked = useAnswer(client, { ask: "list", ...order, from: 0, to: 500 });
  const rows = useLast(asked)?.rows ?? [];
  const link = useChain(cells, unset, (other, present: boolean, base) =>
    store(at, { type: "item.link", item, other, present, base }),
  );
  if (isReadOnly && records.length === 0 && !hasKept(cells.values())) {
    return null;
  }
  return (
    <section className="part" aria-labelledby={heading}>
      <h3 id={heading} tabIndex={-1}>
        {linked.title}
      </h3>
      <AboutAll cells={cells.values()} />
      <ul className="children" aria-busy={asked === undefined}>
        {rows
          .filter(({ record }) => records.includes(record))
          .map(({ record, title, creators, year }) => {
            const name = plain(title) || list.untitled;
            return (
              <li key={record}>
                <span className="kind kind-item" aria-hidden="true" />
                <button
                  type="button"
                  className="child"
                  aria-label={texts.below.open(name)}
                  onClick={() => show(record)}
                >
                  <bdi>{name}</bdi>
                  <span className="about">
                    {[plain(creators, 60), year].filter(Boolean).join(", ")}
                  </span>
                </button>
                {!isReadOnly && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={linked.remove(name)}
                    title={linked.remove(name)}
                    onClick={() =>
                      void link(record, false).then((why) => {
                        say(why);
                        document.getElementById(heading)?.focus();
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
        <div className="part-actions">
          <Button
            variant="outline"
            onClick={() =>
              dialog(
                <PickItem
                  title={linked.add}
                  confirm={texts.ask.add}
                  without={new Set([item, ...records])}
                  onPick={(other) => link(other, true)}
                />,
              )
            }
          >
            {linked.add}
          </Button>
        </div>
      )}
    </section>
  );
}
