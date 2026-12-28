import type { RecordId } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import type { CollectionRow } from "../core/scope.ts";
import { fileOf } from "../reader/file.ts";
import type { InLibrary, Lost } from "../ui/address.ts";
import { PDF } from "./file.tsx";
import { isTrue } from "./shown.tsx";

export async function lostIn(
  { spot, files, entry, reading }: InLibrary,
  collections: Promise<readonly CollectionRow[]>,
  recordOf: (record: RecordId) => Promise<RecordAnswer | null>,
  canRead: boolean,
  isListed: (entry: RecordId) => Promise<boolean>,
): Promise<Exclude<Lost, "library"> | null> {
  const isShelf = typeof spot === "object";
  if (isShelf && !(await collections).some(({ record }) => record === spot.collection)) {
    return "collection";
  }
  const shown = entry === null ? null : await recordOf(entry);
  const isTrash = spot === "trash" && files === null;
  if (entry !== null && (shown === null || (isTrue(shown.trashed) && !isTrash))) {
    return "entry";
  }
  if (shown !== null && !isTrue(shown.trashed) && isTrash) {
    return "restored";
  }
  if (entry !== null && !(await isListed(entry))) {
    return "outside";
  }
  if (reading === null) {
    return null;
  }
  const file = reading === entry ? shown : await recordOf(reading);
  const isShown =
    file?.kind === "attachment" &&
    (reading === entry ||
      (file.parent.text === "here" &&
        (entry === null || file.parent.value === entry) &&
        !isTrue(file.trashed)));
  return canRead && isShown && fileOf(file)?.content_type === PDF ? null : "file";
}

export function nearest(
  now: InLibrary,
  lost: Exclude<Lost, "library">,
  from: InLibrary,
): InLibrary | null {
  const below: InLibrary = { ...now, reading: null };
  if (lost === "file") {
    return now.reading === from.reading ? below : null;
  }
  if (lost === "entry" || lost === "restored" || lost === "outside") {
    return now.entry === from.entry ? { ...below, entry: null } : null;
  }
  const isSame = JSON.stringify(now.spot) === JSON.stringify(from.spot);
  return isSame ? { ...below, spot: "all", entry: null } : null;
}
