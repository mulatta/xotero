import {
  type CommandId,
  type Creator,
  type ItemType,
  type Kind,
  type LibraryId,
  limits,
  type RecordId,
} from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { FamilyRow } from "../core/read/family.ts";
import type { CollectionRow } from "../core/scope.ts";
import { type Client, type NotDone, type Saved, unset } from "../host/tab.ts";
import type { Stored as StoredText } from "../note/saving.ts";
import { shared } from "../ui/texts.ts";
import { ask } from "./ask.ts";
import { addressOf } from "./plain.ts";
import { texts } from "./texts.ts";
import type { Stored } from "./typing.ts";

export const SLICE = 200;

export interface At {
  readonly client: Client;
  readonly library: LibraryId;
}

export interface Changed {
  readonly count: number;
  readonly why: string | null;
}

export function whyNot(answer: Saved): string | null {
  const { unsaved } = shared;
  if (answer.saved) {
    return null;
  }
  switch (answer.why) {
    case "broken":
      return answer.rule === "limit" || answer.rule === "field"
        ? unsaved[answer.rule]
        : unsaved.value;
    case "disk full":
      return unsaved["disk full"];
    default:
      return unsaved.over;
  }
}

export async function store({ client, library }: At, ...drafts: Many<Draft>): Promise<Stored> {
  let answer: Saved;
  try {
    answer = await client.edit(library, drafts);
  } catch (failure) {
    console.error(failure);
    return { why: shared.unsaved.failed };
  }
  const why = whyNot(answer);
  if (why !== null) {
    return { why };
  }
  const fate = answer.saved ? answer.fates.at(-1) : undefined;
  return { base: fate?.fate === "saved" ? fate.base : unset };
}

export const notDone = (why: NotDone | null): string | null =>
  why && shared.unsaved[why === "failed" ? why : "over"];

export const whyOf = (stored: Stored): string | null => ("why" in stored ? stored.why : null);

const lastOf = new WeakMap<Client, Promise<unknown>>();

function slicesOf<T>(all: readonly T[], weigh: (one: T) => number): T[][] {
  const slices: T[][] = [];
  let room = 0;
  for (const one of all) {
    if (weigh(one) > room) {
      slices.push([]);
      room = SLICE;
    }
    slices.at(-1)?.push(one);
    room -= weigh(one);
  }
  return slices;
}

export function inSlices<T, D extends Draft = Draft>(
  at: At,
  all: readonly T[],
  draftsOf: (slice: readonly T[]) => Promise<readonly D[]> | readonly D[],
  counted: (draft: D) => number = () => 1,
  weigh: (one: T) => number = () => 1,
): Promise<Changed> {
  const work = async () => {
    let count = 0;
    for (const slice of slicesOf(all, weigh)) {
      const drafts = await draftsOf(slice);
      const [first, ...rest] = drafts;
      if (first !== undefined) {
        const why = whyOf(await store(at, first, ...rest));
        if (why !== null) {
          return { count, why };
        }
        count += drafts.reduce((sum, draft) => sum + counted(draft), 0);
      }
    }
    return { count, why: null };
  };
  const changing = (lastOf.get(at.client) ?? Promise.resolve()).then(work, work);
  lastOf.set(at.client, changing);
  return changing;
}

async function trashDrafts(
  at: At,
  slice: readonly RecordId[],
  chosen: ReadonlySet<RecordId>,
  trashed: boolean,
) {
  const all = trashed ? slice : await withBelow(at, await inTrash(at, slice));
  const question = { ask: "cell", library: at.library, records: all, cell: "trashed" } as const;
  return (await ask(at.client, question)).flatMap(({ record, cell }) => {
    const isTrashed = cell.text === "here" && cell.value === true;
    const next = chosen.has(record) ? trashed : isTrashed;
    return cell.text === "here" && (next !== isTrashed || !chosen.has(record))
      ? [{ type: "record.trash" as const, record, trashed: next, base: cell.base }]
      : [];
  });
}

export function trash(at: At, records: readonly RecordId[], trashed: boolean): Promise<Changed> {
  const chosen = new Set(records);
  return inSlices(
    at,
    records,
    (slice) => trashDrafts(at, slice, chosen, trashed),
    (draft) => Number("record" in draft && chosen.has(draft.record)),
  );
}

export const belowRestored = async (at: At, record: RecordId) =>
  (await trashDrafts(at, [record], new Set([record]), false)).filter(
    (draft) => draft.record !== record,
  );

const withBelow = async (at: At, records: readonly RecordId[]) =>
  (await familyOf(at, records)).map(({ record }) => record);

export async function collect(
  at: At,
  records: readonly RecordId[],
  collection: RecordId,
  present: boolean,
): Promise<Changed> {
  let isRefused = false;
  const { count, why } = await inSlices(at, records, async (slice) => {
    const cell = `collection:${collection}` as const;
    const question = { ask: "cell", library: at.library, records: slice, cell } as const;
    const rows = await ask(at.client, question);
    isRefused ||= present && rows.some(({ kind }) => kind !== "item");
    return rows.flatMap(({ record, kind, cell }) =>
      kind === "item" && cell.text === "here" && (cell.value === true) !== present
        ? [{ type: "item.collect" as const, item: record, collection, present, base: cell.base }]
        : [],
    );
  });
  return { count, why: why ?? (isRefused ? texts.act.onlyItems : null) };
}

export async function inTrash(
  { client, library }: At,
  records: readonly RecordId[],
): Promise<RecordId[]> {
  const rows = await ask(client, { ask: "cell", library, records, cell: "trashed" });
  return rows.flatMap(({ record, cell }) =>
    cell.text === "here" && cell.value === true ? [record] : [],
  );
}

export const familyOf = ({ client, library }: At, records: readonly RecordId[]) =>
  ask(client, { ask: "family", library, records });

type Purge = Extract<Draft, { type: "record.purge" }>;

type Family = readonly [top: FamilyRow, ...below: FamilyRow[]];

function familiesOf(chosen: ReadonlySet<RecordId>, family: readonly FamilyRow[]): Family[] {
  const below = Map.groupBy(family, ({ above }) => above);
  const taken = new Set<RecordId>();
  return family.toReversed().flatMap((top): Family[] => {
    if (!chosen.has(top.record) || taken.has(top.record)) {
      return [];
    }
    const part: [FamilyRow, ...FamilyRow[]] = [top];
    taken.add(top.record);
    for (const row of part) {
      for (const child of below.get(row.record) ?? []) {
        if (!taken.has(child.record)) {
          taken.add(child.record);
          part.push(child);
        }
      }
    }
    return [part];
  });
}

const isTooLarge = (family: Family) =>
  family.reduce((sum, { seen }) => sum + seen.length, 0) > limits.purgedCells;

export const goesInParts = (records: readonly RecordId[], family: readonly FamilyRow[]) =>
  familiesOf(new Set(records), family).some(isTooLarge);

function purgesOf(family: Family): Purge[] {
  const [top, ...below] = family;
  const alone = ({ record, seen }: FamilyRow): Purge => ({ type: "record.purge", record, seen });
  const rest = below.map(({ record, seen }) => [record, seen] as const);
  return isTooLarge(family) ? family.toReversed().map(alone) : [{ ...alone(top), below: rest }];
}

const takenBy = ({ record, below = [] }: Purge) => [record, ...below.map(([lower]) => lower)];

export function purge(
  at: At,
  records: readonly RecordId[],
  family: readonly FamilyRow[],
): Promise<Changed> {
  const chosen = new Set(records);
  return inSlices(
    at,
    familiesOf(chosen, family).flatMap(purgesOf),
    (slice) => slice,
    (draft) => takenBy(draft).filter((record) => chosen.has(record)).length,
    (draft) => takenBy(draft).length,
  );
}

export async function createItem(
  at: At,
  type: ItemType,
  collection: RecordId | null,
): Promise<{ item: RecordId; why: string | null }> {
  const item = at.client.newRecord(at.library);
  const drafts: Many<Draft> = [{ type: "item.create", item, values: { type } }];
  if (collection !== null) {
    drafts.push({ type: "item.collect", item, collection, present: true, base: unset });
  }
  return { item, why: whyOf(await store(at, ...drafts)) };
}

export async function createLink(
  at: At,
  parent: RecordId | null,
  { url, title }: { url: string; title: string },
): Promise<{ attachment: RecordId; why: string | null }> {
  const attachment = at.client.newRecord(at.library);
  const values = { url, title: title || (addressOf(url)?.host ?? url) };
  const draft: Draft = { type: "attachment.create", attachment, parent, values };
  return { attachment, why: whyOf(await store(at, draft)) };
}

export async function createNote(
  at: At,
  parent: RecordId | null,
): Promise<{ note: RecordId; why: string | null }> {
  const note = at.client.newRecord(at.library);
  const draft: Draft = { type: "note.create", note, parent, values: {} };
  return { note, why: whyOf(await store(at, draft)) };
}

export async function createCollection(
  at: At,
  parent: RecordId | null,
  name: string,
): Promise<{ collection: RecordId; why: string | null }> {
  const collection = at.client.newRecord(at.library);
  const draft: Draft = { type: "collection.create", collection, parent, values: { name } };
  return { collection, why: whyOf(await store(at, draft)) };
}

export async function attachFile(
  { client, library }: At,
  attachment: RecordId,
  base: Base,
  file: File,
): Promise<string | null> {
  const { notAdded: refused } = shared;
  try {
    const answer = await client.attach(library, attachment, base, file);
    if (answer.saved) {
      return null;
    }
    const { why } = answer;
    return why === "empty" || why === "too large"
      ? refused[why](file.name)
      : whyNot({ saved: false, why });
  } catch (failure) {
    console.error(failure);
    return refused.unread(file.name);
  }
}

async function addFile(
  at: At,
  parent: RecordId | null,
  attachment: RecordId,
  file: File,
): Promise<string | null> {
  const values = { title: file.name.toWellFormed() };
  const draft: Draft = { type: "attachment.create", attachment, parent, values };
  return whyOf(await store(at, draft)) ?? (await attachFile(at, attachment, unset, file));
}

export async function addImage(
  at: At,
  note: RecordId,
  attachment: RecordId,
  file: File,
): Promise<string | null> {
  const why = await addFile(at, note, attachment, file);
  if (why === null) {
    await at.client.file({ library: at.library, attachment });
  }
  return why;
}

export async function saveText(
  { client, library }: At,
  note: RecordId,
  text: string,
  base: Base,
  settles: readonly CommandId[],
): Promise<StoredText> {
  const { unsaved } = shared;
  let answer: Saved;
  try {
    answer = await client.edit(library, [{ type: "note.set_text", note, text, base }], settles);
  } catch (failure) {
    console.error(failure);
    return { why: unsaved.failed };
  }
  const why = whyNot(answer);
  const fate = answer.saved ? answer.fates[0] : undefined;
  if (why !== null || fate === undefined) {
    const isTooLong = !answer.saved && answer.why === "broken" && answer.rule === "limit";
    return { why: isTooLong ? texts.note.tooLong : (why ?? unsaved.failed) };
  }
  return { id: fate.id, base: fate.fate === "saved" ? fate.base : null };
}

const isReadable = (file: File) =>
  file
    .slice(0, 1)
    .arrayBuffer()
    .then(
      ({ byteLength }) => byteLength === 1,
      () => false,
    );

export async function addFiles(
  at: At,
  parent: RecordId | null,
  files: readonly File[],
): Promise<Changed & { readonly last: RecordId | null }> {
  const { notAdded: refused } = shared;
  let count = 0;
  let last: RecordId | null = null;
  const why: string[] = [];
  for (const file of files) {
    if (file.size > limits.fileBytes) {
      why.push(refused["too large"](file.name));
    } else if (!(await isReadable(file))) {
      why.push(refused.empty(file.name));
    } else {
      const attachment = at.client.newRecord(at.library);
      const failed = await addFile(at, parent, attachment, file);
      if (failed === null) {
        count += 1;
        last = attachment;
      } else {
        why.push(failed);
      }
    }
  }
  return { count, last, why: why.length === 0 ? null : why.join(" ") };
}

export const cleaned = (text: string) => text.trim().toWellFormed();

export function cleanedCreators(creators: readonly Creator[]): Creator[] | null {
  const kept = creators
    .map((creator): Creator => {
      const { role } = creator;
      if (creator.name !== undefined) {
        return { role, name: cleaned(creator.name) };
      }
      const [family, given] = [cleaned(creator.family), cleaned(creator.given ?? "")];
      return given === "" ? { role, family } : { role, family, given };
    })
    .filter(({ name, family, given }) => name || family || given);
  return kept.some(({ name, family }) => !name && !family) ? null : kept;
}

export function belowOf(rows: readonly CollectionRow[], top: RecordId): ReadonlySet<RecordId> {
  const found = new Set([top]);
  let size = 0;
  while (size !== found.size) {
    size = found.size;
    for (const { record, parent } of rows) {
      if (parent !== null && found.has(parent)) {
        found.add(record);
      }
    }
  }
  return found;
}

export function countOf(family: readonly FamilyRow[]): readonly (readonly [Kind, number])[] {
  return [...Map.groupBy(family, ({ kind }) => kind)].map(([kind, rows]) => [kind, rows.length]);
}
