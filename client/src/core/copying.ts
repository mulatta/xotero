import type { LibraryId, RecordId } from "../api/generated.ts";
import { commandOf, type Drafted, type Many, recordOf } from "./command.ts";
import type { Tx } from "./db.ts";
import { add, type Fate } from "./log.ts";
import { shownCopy } from "./question.ts";
import { rightsIn } from "./read/libraries.ts";
import { lives } from "./read/life.ts";

export type Refusal =
  | { readonly why: "rights" }
  | { readonly why: "not shown" }
  | { readonly why: "there"; readonly record: RecordId }
  | { readonly why: "undecided"; readonly record: RecordId }
  | { readonly why: "uploading"; readonly record: RecordId };

export type Landed = { readonly fates: readonly Fate[] } | Refusal;

export function copyInto(
  tx: Tx,
  library: LibraryId,
  drafts: Many<Drafted>,
  filed: readonly RecordId[],
  tops: readonly RecordId[],
): Landed {
  const rights = rightsIn(tx, library);
  if (!(filed.length > 0 ? rights?.files : rights?.records)) {
    return { why: "rights" };
  }
  const at = shownCopy(tx, library);
  if (at === undefined) {
    return { why: "not shown" };
  }
  const live = lives(tx, at, tops).indexOf("live");
  if (live !== -1) {
    return { why: "there", record: tops[live] as RecordId };
  }
  const made = drafts.flatMap((drafted) =>
    drafted.type.endsWith(".create")
      ? [recordOf(commandOf(drafted), library).record as RecordId]
      : [],
  );
  const found = lives(tx, at, made);
  const there = made.findIndex((_, n) => found[n] !== "absent");
  if (there !== -1) {
    const life = found[there];
    const why = life === "undecided" || life === "uploading" ? life : "there";
    return { why, record: made[there] as RecordId };
  }
  return { fates: add(tx, at.library, drafts, []) };
}
