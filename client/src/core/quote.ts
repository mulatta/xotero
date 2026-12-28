import type { CommandId, LibraryId, RecordId } from "../api/generated.ts";
import type { Drafted } from "./command.ts";
import type { Tx } from "./db.ts";
import { add, already, type Fate } from "./log.ts";
import { shownCopy } from "./question.ts";
import { record } from "./read/record.ts";

export interface Quote {
  readonly attachment: RecordId;
  readonly item: RecordId;
  readonly note: RecordId | null;
  readonly html: string;
}

export type Unmet = "moved" | "gone" | "away";

export function quote(
  tx: Tx,
  library: LibraryId,
  id: CommandId,
  made: RecordId,
  { attachment, item, note, html }: Quote,
): Fate | Unmet {
  const before = already(tx, id);
  if (before !== undefined) {
    return before;
  }
  const at = shownCopy(tx, library);
  const file = at && record(tx, at, attachment);
  if (at === undefined || file?.parent.text !== "here" || file.parent.value !== item) {
    return "moved";
  }
  const write = (drafted: Drafted) => add(tx, at.library, [drafted], [])[0] as Fate;
  if (note === null) {
    return write({ id, type: "note.create", note: made, parent: item, values: { text: html } });
  }
  const found = record(tx, at, note);
  const isUnder =
    found?.kind === "note" &&
    found.parent.text === "here" &&
    found.parent.value === item &&
    found.trashed.text === "here" &&
    found.trashed.value !== true;
  if (!isUnder) {
    return "gone";
  }
  const { text } = found.cells;
  if (text.text !== "here") {
    return "away";
  }
  return write({
    id,
    type: "note.set_text",
    note,
    text: `${text.value ?? ""}${html}`,
    base: text.base,
  });
}
