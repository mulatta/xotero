import { Fragment, memo, useEffect, useId, useRef } from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { Button } from "../ui/button.tsx";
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
import { Icon } from "./icons.tsx";
import { colours, isOnPages, type Mark, refusedOf } from "./marks.ts";
import { texts } from "./texts.ts";

export interface Changes {
  readonly comments: Texts;
  comment(record: RecordId): Store<string>;
  colour(mark: Mark, colour: string): void;
  delete(mark: Mark, isDeleted: boolean): void;
  purge(mark: Mark): void;
  leave(): void;
}

interface ListProps {
  readonly marks: readonly Mark[];
  readonly kept: readonly KeptEdit[];
  readonly unsaved: ReadonlyMap<string, Unsaved<unknown>>;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly pages: number;
  readonly chosen: RecordId | null;
  readonly fresh: RecordId | null;
  readonly canMark: boolean;
  readonly isOther: (mark: Mark) => boolean;
  readonly canChange: (mark: Mark) => boolean;
  readonly changes: Changes;
  readonly onChoose: (mark: Mark) => void;
  readonly onDecide?: (() => void) | undefined;
}

export const comment: Kind<string> = { ...field, isTimed: true };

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
  onChoose,
  onDecide,
}: ListProps) {
  const { list } = texts;
  const { changes: refused, creations, gone } = refusedOf(kept, library, attachment);
  const waiting =
    gone.length +
    creations.reduce((sum, { later }) => sum + 1 + later.length, 0) +
    marks.reduce((sum, { record }) => sum + (refused.get(record)?.length ?? 0), 0);
  const alive = marks.filter(({ isDeleted }) => !isDeleted);
  const deleted = marks.filter(({ isDeleted }) => isDeleted);
  const listed = new Set<string>(alive.filter(canChange).map(({ record }) => record));
  const homeless = [...unsaved].filter(([record]) => !listed.has(record));
  const row = (mark: Mark) => (
    <Row
      key={mark.record}
      mark={mark}
      isChosen={mark.record === chosen}
      isFresh={mark.record === fresh}
      isOther={isOther(mark)}
      canChange={canChange(mark)}
      hasPage={mark.place === null || isOnPages(mark.place, pages)}
      refused={refused.get(mark.record)}
      unsaved={listed.has(mark.record) ? unsaved.get(mark.record)?.why : undefined}
      changes={changes}
      onChoose={onChoose}
    />
  );
  return (
    <aside className="reader-list" aria-label={list.title}>
      <h2>
        {list.title} <span className="about">{alive.length}</span>
      </h2>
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
      <ol>{alive.map(row)}</ol>
      {deleted.length > 0 && (
        <details>
          <summary>{list.deleted(deleted.length)}</summary>
          <ol>{deleted.map(row)}</ol>
        </details>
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
  readonly isChosen: boolean;
  readonly isFresh: boolean;
  readonly isOther: boolean;
  readonly canChange: boolean;
  readonly hasPage: boolean;
  readonly refused: readonly KeptEdit[] | undefined;
  readonly unsaved: string | undefined;
  readonly changes: Changes;
  readonly onChoose: (mark: Mark) => void;
}

const idsOf = (edits: readonly KeptEdit[] | undefined) => edits?.map(({ id }) => id).join() ?? "";

const Row = memo(
  function Row({
    mark,
    isChosen,
    isFresh,
    isOther,
    canChange,
    hasPage,
    refused,
    unsaved,
    changes,
    onChoose,
  }: RowProps) {
    const { list } = texts;
    const { type, row } = mark;
    const item = useRef<HTMLLIElement>(null);
    useEffect(() => {
      if (isChosen) {
        item.current?.scrollIntoView({ block: "nearest" });
      }
    }, [isChosen]);
    const name = type === null ? texts.unknownType : texts.tool[type];
    const isEdited = isChosen && canChange && !mark.isDeleted;
    return (
      <li
        ref={item}
        className={isChosen ? "mark-row mark-row-chosen" : "mark-row"}
        data-row={mark.record}
      >
        <button
          type="button"
          className="mark-open"
          aria-current={isChosen ? "true" : undefined}
          onClick={() => onChoose(mark)}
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
        {isEdited && <Editor key={mark.record} mark={mark} isFresh={isFresh} changes={changes} />}
        {canChange && mark.isDeleted && (
          <div className="mark-actions">
            <Button variant="outline" onClick={() => changes.delete(mark, false)}>
              {list.restore}
            </Button>
            <Button variant="ghost" onClick={() => changes.purge(mark)}>
              {list.purge}
            </Button>
          </div>
        )}
      </li>
    );
  },
  (one, other) =>
    one.mark === other.mark &&
    one.isChosen === other.isChosen &&
    one.isFresh === other.isFresh &&
    one.isOther === other.isOther &&
    one.canChange === other.canChange &&
    one.hasPage === other.hasPage &&
    one.changes === other.changes &&
    one.onChoose === other.onChoose &&
    one.unsaved === other.unsaved &&
    idsOf(one.refused) === idsOf(other.refused),
);

function Comment({
  mark,
  cell,
  isFresh,
  changes,
}: {
  mark: Mark;
  cell: Here<string>;
  isFresh: boolean;
  changes: Changes;
}) {
  const { list } = texts;
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const { record, type } = mark;
  const typing = useTyping(changes.comments, record, comment, cell, changes.comment(record));
  const value = useText(typing);
  useEffect(() => {
    if (isFresh) {
      area.current?.focus();
    }
  }, [isFresh]);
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
    </>
  );
}

function Editor({ mark, isFresh, changes }: { mark: Mark; isFresh: boolean; changes: Changes }) {
  const { list } = texts;
  const cell = mark.row.cells.comment;
  return (
    <div className="mark-editor">
      {cell.text === "here" && (
        <Comment mark={mark} cell={cell} isFresh={isFresh} changes={changes} />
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
        <Button variant="ghost" onClick={() => changes.delete(mark, true)}>
          {list.delete}
        </Button>
      </div>
    </div>
  );
}
