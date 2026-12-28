import {
  Fragment,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { shared } from "../ui/texts.ts";
import {
  field,
  type Here,
  type Kind,
  type Refused as Unsaved,
  type Store,
  type Texts,
  useText,
  useTyping,
} from "../ui/typing.ts";
import { Tool } from "./bar.tsx";
import {
  afterRemoval,
  aloneIn,
  type Chosen,
  clicked,
  type Held,
  keyed,
  none,
  type Part,
  partOf,
  type Removal,
  rowsOf,
  sameTargets,
  type Targets,
  targetsOf,
} from "./chosen.ts";
import { Icon } from "./icons.tsx";
import { colours, isOnPages, type Mark, refusedOf } from "./marks.ts";
import { pagesOf } from "./position.ts";
import type { Quotation } from "./quote.ts";
import { texts } from "./texts.ts";
import { type Noting, ToNote } from "./to-note.tsx";

export interface Changes {
  readonly comments: Texts;
  comment(record: RecordId): Store<string>;
  colour(mark: Mark, colour: string): void;
  leave(): void;
}

export interface Fresh {
  readonly record: RecordId;
  readonly from: Element | null;
}

interface ListProps {
  readonly marks: readonly Mark[];
  readonly kept: readonly KeptEdit[];
  readonly unsaved: ReadonlyMap<string, Unsaved<unknown>>;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly pages: number;
  readonly chosen: Chosen;
  readonly fresh: Fresh | null;
  readonly canMark: boolean;
  readonly isOther: (mark: Mark) => boolean;
  readonly canChange: (mark: Mark) => boolean;
  readonly changes: Changes;
  readonly onSelect: (chosen: Chosen) => void;
  readonly onFocused: () => void;
  readonly onShow: (mark: Mark) => void;
  readonly onRemove: (targets: Targets) => Promise<boolean>;
  readonly onRest: () => void;
  readonly onDecide?: (() => void) | undefined;
  readonly toNote: Noting | null;
}

const heldAt = (event: KeyboardEvent | MouseEvent): Held => ({
  isWide: event.shiftKey,
  isAway: event.ctrlKey || event.metaKey,
});

export const comment: Kind<string> = { ...field, isTimed: true };

function isSeen(row: Element): boolean {
  const { left, top, width, height } = row.getBoundingClientRect();
  return row.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

const fieldOf = ({ command }: KeptEdit) =>
  command.type === "annotation.set"
    ? command.field
    : command.type === "record.trash" || command.type === "record.purge"
      ? "trashed"
      : "";
const valueOf = ({ command }: KeptEdit) =>
  command.type === "annotation.set" && command.field === "comment" ? command.value : null;

export function List({
  marks,
  kept,
  unsaved,
  library,
  attachment,
  pages,
  chosen,
  fresh,
  canMark,
  isOther,
  canChange,
  changes,
  onSelect,
  onFocused,
  onShow,
  onRemove,
  onRest,
  onDecide,
  toNote,
}: ListProps) {
  const { list } = texts;
  const box = useRef<HTMLElement>(null);
  const [asked, setAsked] = useState<{ targets: Targets; from: Element | null } | null>(null);
  const { changes: refused, creations, gone } = refusedOf(kept, library, attachment);
  const waiting =
    gone.length +
    creations.reduce((sum, { later }) => sum + 1 + later.length, 0) +
    marks.reduce((sum, { record }) => sum + (refused.get(record)?.length ?? 0), 0);
  const alive = marks.filter(({ isDeleted }) => !isDeleted);
  const deleted = marks.filter(({ isDeleted }) => isDeleted);
  const listed = new Set<string>(alive.filter(canChange).map(({ record }) => record));
  const homeless = [...unsaved].filter(([record]) => !listed.has(record));

  const { part, selection } = chosen;
  const { records, active } = selection;
  const able = (how: Removal) => targetsOf(how, chosen, marks, canChange);
  const [trash, restore, purge] = [able("trash"), able("restore"), able("purge")];
  const stopIn = (rows: readonly Mark[]) =>
    (rows.find(({ record }) => record === active?.record) ?? rows[0])?.record;
  const stops = { alive: stopIn(alive), deleted: stopIn(deleted) };
  if (asked !== null && !sameTargets(asked.targets, purge)) {
    setAsked(null);
  }

  const inRow = (record: RecordId, what: string, of: Part) =>
    [...(box.current?.querySelectorAll<HTMLElement>(`[data-part="${of}"] > [data-row]`) ?? [])]
      .find((row) => row.dataset["row"] === record)
      ?.querySelector<HTMLElement>(what);
  const buttonsIn = (of: Part) =>
    new Map(
      [
        ...(box.current?.querySelectorAll<HTMLElement>(
          `[data-part="${of}"] > [data-row] > .mark-open`,
        ) ?? []),
      ].map((button) => [button.parentElement?.dataset["row"], button]),
    );
  useEffect(() => {
    const area = fresh && inRow(fresh.record, "textarea", "alive");
    const at = document.activeElement;
    if (area && (at === fresh.from || at === document.body)) {
      area.focus();
    }
    if (area) {
      onFocused();
    }
  });
  const remove = async (targets: Targets, from = document.activeElement) => {
    let isAway = false;
    const away = ({ target }: FocusEvent) => {
      isAway ||= target !== from;
    };
    document.addEventListener("focusin", away);
    const isDone = await onRemove(targets).finally(() =>
      document.removeEventListener("focusin", away),
    );
    if (!isDone || isAway) {
      return;
    }
    const gone = new Set(targets.drafts.map(({ record }) => record));
    const buttons = buttonsIn(part);
    const stays = (record: RecordId) => !gone.has(record) && buttons.has(record);
    const next = afterRemoval(rowsOf(marks, part), chosen, stays);
    const to = next.selection.active;
    const row = to && buttons.get(to.record);
    row?.focus();
    row?.scrollIntoView({ block: "nearest" });
    if (row && isSeen(row)) {
      onSelect(next);
    } else {
      onRest();
    }
  };
  const ask = () => {
    if (purge.drafts.length > 0) {
      setAsked({ targets: purge, from: document.activeElement });
    }
  };
  const pick = (mark: Mark, held: Held) => {
    onSelect(clicked(chosen, marks, mark, held));
    if (!held.isWide && !held.isAway) {
      onShow(mark);
    }
  };
  const press = (mark: Mark, event: KeyboardEvent<HTMLElement>) => {
    const of = partOf(mark);
    if (event.key === "Delete") {
      event.preventDefault();
      if (of === "alive") {
        void remove(trash);
      } else {
        ask();
      }
      return;
    }
    const high = event.currentTarget.closest("li")?.offsetHeight ?? 0;
    const page = Math.max(1, Math.floor((box.current?.clientHeight ?? 0) / Math.max(1, high)));
    const next = keyed(chosen, marks, of, event.key, heldAt(event), page);
    if (next === null) {
      return;
    }
    event.preventDefault();
    onSelect(next);
    const to = next.selection.active;
    if (to !== null) {
      buttonsIn(of).get(to.record)?.focus();
    }
    const alone = aloneIn(next);
    const isShown = alone !== aloneIn(chosen) || event.key === " ";
    const shown = isShown ? marks.find((one) => one.record === alone) : undefined;
    if (shown !== undefined) {
      onShow(shown);
    }
  };
  const latest = useRef({ pick, press });
  latest.current = { pick, press };
  const { onPick, onPress } = useRef({
    onPick: (mark: Mark, held: Held) => latest.current.pick(mark, held),
    onPress: (mark: Mark, event: KeyboardEvent<HTMLElement>) => latest.current.press(mark, event),
  }).current;

  const row = (mark: Mark) => {
    const isSelected = records.has(mark.record);
    return (
      <Row
        key={mark.record}
        mark={mark}
        isSelected={isSelected}
        isActive={active?.record === mark.record}
        isStop={stops[partOf(mark)] === mark.record}
        isEdited={isSelected && records.size === 1 && canChange(mark) && !mark.isDeleted}
        isAlone={isSelected && records.size === 1 && !mark.isDeleted}
        toNote={isSelected && records.size === 1 && !mark.isDeleted ? toNote : null}
        isOther={isOther(mark)}
        hasPage={mark.place === null || isOnPages(mark.place, pages)}
        refused={refused.get(mark.record)}
        unsaved={listed.has(mark.record) ? unsaved.get(mark.record)?.why : undefined}
        changes={changes}
        onPick={onPick}
        onPress={onPress}
      />
    );
  };
  return (
    <aside ref={box} className="reader-list" aria-label={list.title}>
      <div className="mark-bar">
        <h2>
          {list.title} <span className="about">{alive.length}</span>
        </h2>
        {canMark && (
          <div role="toolbar" aria-label={list.actions}>
            <Tool
              icon="trash"
              label={list.delete}
              disabled={trash.drafts.length === 0}
              onClick={() => void remove(trash)}
            />
          </div>
        )}
      </div>
      {onDecide !== undefined && waiting > 0 && (
        <p className="mark-waiting">
          {list.waiting(waiting)}{" "}
          <Button variant="outline" onClick={onDecide}>
            {list.decide}
          </Button>
        </p>
      )}
      {homeless.map(([record, { value, why }]) => (
        <div key={record} className="mark-refused">
          <p role="alert">{why}</p>
          <blockquote>{String(value)}</blockquote>
        </div>
      ))}
      {creations.map(({ id, texts, later }) => (
        <Fragment key={id}>
          <div className="mark-refused">
            <p>{list.refusedNew}</p>
            {texts.map((text, at) => (
              <blockquote key={at}>{text}</blockquote>
            ))}
          </div>
          {later.map((edit) => (
            <Refused key={edit.id} edit={edit} say={list.refused} />
          ))}
        </Fragment>
      ))}
      {gone.map((edit) => (
        <Refused key={edit.id} edit={edit} say={list.gone} />
      ))}
      {alive.length === 0 && (
        <p className="quiet">
          {list.empty} {canMark && list.hint}
        </p>
      )}
      <ol data-part="alive">{alive.map(row)}</ol>
      {deleted.length > 0 && (
        <details
          onToggle={({ currentTarget }) => {
            if (!currentTarget.open && part === "deleted") {
              onSelect(none);
            }
          }}
        >
          <summary>{list.deleted(deleted.length)}</summary>
          {canMark && (
            <div className="mark-bar" role="toolbar" aria-label={list.deletedActions}>
              <Tool
                icon="restore"
                label={list.restore}
                disabled={restore.drafts.length === 0}
                onClick={() => void remove(restore)}
              />
              <Button variant="destructive" disabled={purge.drafts.length === 0} onClick={ask}>
                {list.purge}
              </Button>
            </div>
          )}
          <ol data-part="deleted">{deleted.map(row)}</ol>
        </details>
      )}
      {asked !== null && (
        <Dialog
          title={list.ask.title(asked.targets.drafts.length)}
          onClose={() => setAsked(null)}
          actions={
            <>
              <Button variant="outline" onClick={() => setAsked(null)}>
                {list.ask.cancel}
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setAsked(null);
                  void remove(asked.targets, asked.from);
                }}
              >
                {list.purge}
              </Button>
            </>
          }
        >
          <p>{list.ask.final}</p>
        </Dialog>
      )}
    </aside>
  );
}

function Refused({ edit, say }: { edit: KeptEdit; say: (what: string) => string }) {
  const { list } = texts;
  const [field, value] = [fieldOf(edit), valueOf(edit)];
  return (
    <div className="mark-refused">
      <p>{say(list.fields[field] ?? field)}</p>
      {value !== null && <blockquote>{value || list.empties}</blockquote>}
    </div>
  );
}

interface RowProps {
  readonly mark: Mark;
  readonly isSelected: boolean;
  readonly isActive: boolean;
  readonly isStop: boolean;
  readonly isEdited: boolean;
  readonly isAlone: boolean;
  readonly toNote: Noting | null;
  readonly isOther: boolean;
  readonly hasPage: boolean;
  readonly refused: readonly KeptEdit[] | undefined;
  readonly unsaved: string | undefined;
  readonly changes: Changes;
  readonly onPick: (mark: Mark, held: Held) => void;
  readonly onPress: (mark: Mark, event: KeyboardEvent<HTMLElement>) => void;
}

const idsOf = (edits: readonly KeptEdit[] | undefined) => edits?.map(({ id }) => id).join() ?? "";

const Row = memo(
  function Row({
    mark,
    isSelected,
    isActive,
    isStop,
    isEdited,
    isAlone,
    toNote,
    isOther,
    hasPage,
    refused,
    unsaved,
    changes,
    onPick,
    onPress,
  }: RowProps) {
    const { list } = texts;
    const { type, row } = mark;
    const item = useRef<HTMLLIElement>(null);
    useEffect(() => {
      if (isActive) {
        item.current?.scrollIntoView({ block: "nearest" });
      }
    }, [isActive]);
    const name = type === null ? texts.unknownType : texts.tool[type];
    const [first] = mark.place === null || isOther || !hasPage ? [] : pagesOf(mark.place);
    const quotePage = mark.page || (first === undefined ? "" : String(first + 1));
    return (
      <li
        ref={item}
        className={isSelected ? "mark-row mark-row-chosen" : "mark-row"}
        data-row={mark.record}
      >
        <button
          type="button"
          className="mark-open"
          aria-pressed={isSelected}
          tabIndex={isStop ? 0 : -1}
          onClick={(event) => {
            event.currentTarget.focus();
            onPick(mark, heldAt(event));
          }}
          onKeyDown={(event) => onPress(mark, event)}
        >
          <span className="mark-head">
            <span className="mark-type" style={{ color: mark.colour }}>
              <Icon name={type ?? "list"} />
            </span>
            <span>{name}</span>
            {mark.page !== "" && <span className="about">{texts.page(mark.page)}</span>}
          </span>
          {!row.mine && <span className="about">{texts.by(shared.member(row.by))}</span>}
          {mark.text !== "" && <span className="mark-quote">{mark.text}</span>}
          {mark.comment !== "" && !isEdited && <span className="mark-comment">{mark.comment}</span>}
        </button>
        {row.waiting && <p className="about">{list.waits}</p>}
        {mark.place === null && <p className="mark-warning">{list.noPlace}</p>}
        {!hasPage && <p className="mark-warning">{list.noPage}</p>}
        {isOther && <p className="mark-warning">{list.other}</p>}
        {refused?.map((edit) => (
          <Refused key={edit.id} edit={edit} say={list.refused} />
        ))}
        {unsaved !== undefined && !mark.isDeleted && (
          <p role="alert" className="mark-warning">
            {unsaved} {!isEdited && list.unsaved}
          </p>
        )}
        {isEdited && (
          <Editor
            key={mark.record}
            mark={mark}
            changes={changes}
            toNote={toNote}
            quotePage={quotePage}
          />
        )}
        {isAlone && !(isEdited && mark.row.cells.comment.text === "here") && (
          <Quote
            key={`${mark.record} quote`}
            mark={mark}
            page={quotePage}
            noting={toNote}
            comment={mark.comment}
          />
        )}
      </li>
    );
  },
  (one, other) =>
    one.mark === other.mark &&
    one.isSelected === other.isSelected &&
    one.isActive === other.isActive &&
    one.isStop === other.isStop &&
    one.isEdited === other.isEdited &&
    one.isAlone === other.isAlone &&
    one.toNote === other.toNote &&
    one.isOther === other.isOther &&
    one.hasPage === other.hasPage &&
    one.changes === other.changes &&
    one.onPick === other.onPick &&
    one.onPress === other.onPress &&
    one.unsaved === other.unsaved &&
    idsOf(one.refused) === idsOf(other.refused),
);

function Comment({
  mark,
  cell,
  changes,
  toNote,
  quotePage,
}: {
  mark: Mark;
  cell: Here<string>;
  changes: Changes;
  toNote: Noting | null;
  quotePage: string;
}) {
  const { list } = texts;
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const { record, type } = mark;
  const typing = useTyping(changes.comments, record, comment, cell, changes.comment(record));
  const value = useText(typing);
  return (
    <>
      <label htmlFor={id}>{type === "text" ? list.onPage : list.comment}</label>
      <textarea
        ref={area}
        id={id}
        rows={3}
        value={value}
        onChange={({ target }) => typing.change(target.value)}
        onBlur={() => void typing.save()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void typing.save();
          } else if (event.key === "Escape") {
            event.stopPropagation();
            event.preventDefault();
            changes.leave();
          }
        }}
      />
      <Quote mark={mark} page={quotePage} noting={toNote} comment={value} />
    </>
  );
}

function Quote({
  mark,
  page,
  noting,
  comment,
}: {
  mark: Mark;
  page: string;
  noting: Noting | null;
  comment: string;
}) {
  const [said, setSaid] = useState<{ readonly of: Quotation; readonly text: string } | null>(null);
  const isOfThis = said?.of.text === mark.text && said.of.comment === comment;
  if ((mark.text === "" && comment === "") || (noting === null && !isOfThis)) {
    return null;
  }
  const choose = async (to: Noting, note: RecordId | null, title: string) => {
    const quotation = { text: mark.text, comment, page };
    const asked = {
      of: JSON.stringify([mark.record, quotation]),
      quotation: async () => quotation,
    };
    const text = await to.put(asked, note, title);
    setSaid(text === null ? null : { of: quotation, text });
  };
  return (
    <div className="mark-actions">
      {noting !== null && (
        <ToNote noting={noting} onChoose={(note, title) => choose(noting, note, title)} />
      )}
      {isOfThis && (
        <p role="status" className="about">
          {said.text}
        </p>
      )}
    </div>
  );
}

function Editor({
  mark,
  changes,
  toNote,
  quotePage,
}: {
  mark: Mark;
  changes: Changes;
  toNote: Noting | null;
  quotePage: string;
}) {
  const cell = mark.row.cells.comment;
  return (
    <div className="mark-editor">
      {cell.text === "here" && (
        <Comment mark={mark} cell={cell} changes={changes} toNote={toNote} quotePage={quotePage} />
      )}
      <div className="mark-actions">
        <fieldset className="swatches">
          <legend className="only-read">{texts.bar.colour}</legend>
          {colours.map((colour) => (
            <button
              key={colour}
              type="button"
              className="swatch"
              style={{ backgroundColor: colour }}
              aria-label={shared.colours[colour]}
              aria-pressed={mark.colour === colour}
              onClick={() => changes.colour(mark, colour)}
            />
          ))}
        </fieldset>
      </div>
    </div>
  );
}
