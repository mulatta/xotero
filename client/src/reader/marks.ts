import type { Fields, LibraryId, RecordId, Sha256 } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Draft, Many } from "../core/command.ts";
import type { AnnotationRow } from "../core/read/annotations.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { type MarkType, type Place, pagesOf, positionOf, writtenPosition } from "./position.ts";

export const colours = ["#f5c400", "#e5484d", "#30a46c", "#0b84d8", "#8e4ec6", "#7c7f88"] as const;
export type Colour = (typeof colours)[number];

export const markTypes: readonly MarkType[] = [
  "highlight",
  "underline",
  "note",
  "text",
  "image",
  "ink",
];

export interface Mark {
  readonly record: RecordId;
  readonly row: AnnotationRow;
  readonly type: MarkType | null;
  readonly place: Place | null;
  readonly file: Sha256 | null;
  readonly colour: string;
  readonly text: string;
  readonly comment: string;
  readonly page: string;
  readonly order: string;
  readonly isDeleted: boolean;
}

const valueOf = <V>(cell: Cell<V>): V | null => (cell.text === "here" ? cell.value : null);
const isMarkType = (type: string | null): type is MarkType =>
  markTypes.some((known) => known === type);

function markOf(row: AnnotationRow): Mark {
  const cell = (field: keyof Fields["annotation"]) => valueOf(row.cells[field]);
  const type = cell("type");
  const position = positionOf(type, cell("position"));
  const colour = cell("color") ?? "";
  return {
    record: row.record,
    row,
    type: isMarkType(type) ? type : null,
    place: position?.place ?? null,
    file: position?.file ?? null,
    colour: /^#[0-9a-f]{6}$/i.test(colour) ? colour : "#7c7f88",
    text: cell("text") ?? "",
    comment: cell("comment") ?? "",
    page: cell("page") ?? "",
    order: cell("order") ?? "~",
    isDeleted: valueOf(row.trashed) === true,
  };
}

const compare = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0);

export function marksOf(rows: readonly AnnotationRow[], before: readonly Mark[] = []): Mark[] {
  const known = new Map(before.map((mark) => [mark.record, mark]));
  return rows
    .map((row) => {
      const old = known.get(row.record);
      return old !== undefined && JSON.stringify(old.row) === JSON.stringify(row)
        ? old
        : markOf(row);
    })
    .toSorted((one, other) => compare(one.order, other.order) || compare(one.record, other.record));
}

export function isOnPages(place: Place, pages: number): boolean {
  return pagesOf(place).every((page) => page < pages);
}

interface NewMark {
  readonly annotation: RecordId;
  readonly attachment: RecordId;
  readonly place: Place;
  readonly file: Sha256;
  readonly colour: string;
  readonly text: string | null;
  readonly page: string;
  readonly order: string;
}

export function creationOf(mark: NewMark): Many<Draft> | null {
  const position = writtenPosition(mark.place, mark.file);
  if (position === null) {
    return null;
  }
  const { annotation, attachment, place, colour, text, page, order } = mark;
  const values = { type: place.type, color: colour, page, order, position };
  return [
    {
      type: "annotation.create",
      annotation,
      parent: attachment,
      values: text === null ? values : { ...values, text },
    },
  ];
}

export function changeOf(
  { record, row }: Mark,
  field: keyof Fields["annotation"],
  value: string,
): Draft | null {
  const cell = row.cells[field];
  return cell.text === "here"
    ? { type: "annotation.set", annotation: record, field, value, base: cell.base }
    : null;
}

export function moveOf(mark: Mark, place: Place, file: Sha256, order: string): Many<Draft> | null {
  const position = writtenPosition(place, file);
  const drafts = [
    position === null ? null : changeOf(mark, "position", position),
    changeOf(mark, "order", order),
  ].filter((draft) => draft !== null);
  const [first, ...more] = drafts;
  return position === null || first === undefined ? null : [first, ...more];
}

export type Removed = Extract<Draft, { type: "record.trash" | "record.purge" }>;

export function deletionOf({ record, row: { trashed } }: Mark, isDeleted: boolean): Removed | null {
  return trashed.text === "here"
    ? { type: "record.trash", record, trashed: isDeleted, base: trashed.base }
    : null;
}

export const purgeOf = ({ record, row: { seen } }: Mark): Removed => ({
  type: "record.purge",
  record,
  seen,
});

export const keyOf = (draft: Removed): string =>
  (draft.type === "record.purge"
    ? [draft.type, draft.record, ...draft.seen.map((known) => known.join(" ")).toSorted()]
    : [draft.type, draft.record, draft.trashed, draft.base.version]
  ).join("\n");

export function refusedOf(edits: readonly KeptEdit[], library: LibraryId, attachment: RecordId) {
  const changes = Map.groupBy(
    edits.filter(({ command }) => command.type !== "annotation.create"),
    ({ record }) => record as RecordId,
  );
  const creations = edits.flatMap(({ id, command }) =>
    command.type === "annotation.create" && command.parent === attachment
      ? [
          {
            id,
            texts: [command.values.text, command.values.comment].filter((text) => text),
            later: changes.get(command.annotation) ?? [],
          },
        ]
      : [],
  );
  const created = new Set(
    edits.flatMap(({ command, record }) => (command.type === "annotation.create" ? [record] : [])),
  );
  const gone = edits.filter(
    ({ command, server, record, ...edit }) =>
      command.type === "annotation.set" &&
      server === null &&
      edit.library === library &&
      !created.has(record),
  );
  return { changes, creations, gone };
}
