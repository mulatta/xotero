import {
  type CommandId,
  type Commands,
  type Creator,
  type ItemType,
  type Kind,
  type LibraryId,
  limits,
  type RecordId,
} from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base, CellName, Draft, Many } from "../core/command.ts";
import type { CellOfRecord } from "../core/read/cell.ts";
import type { FamilyRow } from "../core/read/family.ts";
import type { Chosen } from "../core/read/chosen.ts";
import type { Tagged } from "../core/read/tagged.ts";
import type { CollectionRow } from "../core/scope.ts";
import { type Client, type NotDone, unset } from "../host/tab.ts";
import { slicesOf } from "../ui/slices.ts";
import { shared } from "../ui/texts.ts";
import type { Stored } from "../ui/typing.ts";
import { heard, stored, whyNot } from "../ui/unsaved.ts";
import { ask } from "./ask.ts";
import { addressOf, spaced } from "./plain.ts";
import { texts } from "./texts.ts";

export interface At {
  readonly client: Client;
  readonly library: LibraryId;
}

export interface Changed {
  readonly count: number;
  readonly refused: number;
  readonly why: string | null;
}

export function told({ count, refused, why }: Changed, done: (n: number) => string): string | null {
  const rest = [refused > 0 ? texts.act.refused(refused) : null, why];
  const said = [count > 0 ? done(count) : null, rest.filter((part) => part !== null).join(" ")];
  return said.filter(Boolean).join(". ") || null;
}

export const store = ({ client, library }: At, ...drafts: Many<Draft>): Promise<Stored> =>
  stored(client.edit(library, drafts));

export const notDone = (why: NotDone | null): string | null =>
  why && shared.unsaved[why === "failed" ? why : "over"];

export const whyOf = (stored: Stored): string | null => ("why" in stored ? stored.why : null);

const lastOf = new WeakMap<Client, Promise<unknown>>();

export function inTurn<T>(client: Client, work: () => Promise<T>): Promise<T> {
  const changing = (lastOf.get(client) ?? Promise.resolve()).then(work, work);
  lastOf.set(client, changing);
  return changing;
}

function queued<T>(at: At, work: () => Promise<T>): Promise<T> {
  return inTurn(at.client, work);
}

async function sliced<T, D extends Draft>(
  at: At,
  all: readonly T[],
  draftsOf: (slice: readonly T[]) => Promise<readonly D[]> | readonly D[],
  counted: (draft: D) => number = () => 1,
  weigh: (one: T) => number = () => 1,
  stored: (draft: D, isRefused: boolean) => void = () => {},
): Promise<Changed> {
  let [count, refused] = [0, 0];
  for (const slice of slicesOf(all, weigh)) {
    const drafts = await draftsOf(slice);
    const [first, ...rest] = drafts;
    if (first !== undefined) {
      const { why, fates } = await heard(at.client.edit(at.library, [first, ...rest]));
      if (why !== null) {
        return { count, refused, why };
      }
      drafts.forEach((draft, n) => {
        const isRefused = fates[n]?.fate === "refused";
        count += isRefused ? 0 : counted(draft);
        refused += Number(isRefused);
        stored(draft, isRefused);
      });
    }
  }
  return { count, refused, why: null };
}

export function inSlices<T, D extends Draft = Draft>(
  at: At,
  all: readonly T[],
  draftsOf: (slice: readonly T[]) => Promise<readonly D[]> | readonly D[],
  counted?: (draft: D) => number,
  weigh?: (one: T) => number,
  stored?: (draft: D, isRefused: boolean) => void,
): Promise<Changed> {
  return queued(at, () => sliced(at, all, draftsOf, counted, weigh, stored));
}

export function retold(changed: Changed, tag: string, next: string | null): string | null {
  const { untagged, tagged } = texts.act.done;
  return told(changed, (n) =>
    next === null ? untagged(n, spaced(tag, 60)) : tagged(n, spaced(next, 60)),
  );
}

const absent: Cell<string> = { text: "here", value: null, base: unset, from: "server", kept: [] };

function colourMoved({ colors }: Tagged, tag: string, next: string) {
  const [from, to] = [colors.get(tag) ?? absent, colors.get(next) ?? absent];
  return from.text === "here" && from.value !== null && to.text === "here"
    ? { color: from.value, base: from.base, was: to.value, to_base: to.base }
    : null;
}

async function retag(
  at: At,
  tag: string,
  next: string | null,
  found: Tagged,
  stored: (draft: Draft, isRefused: boolean) => void = () => {},
): Promise<Changed> {
  const ofItems = found.items.map(({ record: item, tags }): Draft => {
    const base = tags.get(tag) ?? unset;
    return next === null
      ? { type: "item.tag", item, tag, present: false, base }
      : { type: "item.retag", item, tag, to: next, base, to_base: tags.get(next) ?? unset };
  });
  const moved = colourMoved(found, tag, next ?? tag);
  const colourOf = (): Draft[] => {
    if (moved === null) {
      return [];
    }
    const { base, to_base } = moved;
    const color = moved.color as Commands["tag.recolor"]["color"];
    return [
      next === null
        ? { type: "tag.color", tag, color: null, base }
        : { type: "tag.recolor", tag, to: next, color, base, to_base },
    ];
  };
  const last = [...ofItems.slice(-1), ...colourOf()];
  const changed = await inSlices(
    at,
    [...ofItems.slice(0, -1).map((draft) => [draft]), last],
    (together) => together.flat(),
    ({ type }) => Number(type.startsWith("item.")),
    (together) => together.length,
    stored,
  );
  return { ...changed, why: changed.why && retold(changed, tag, next) };
}

export interface Renaming {
  readonly shows: (next: string) => readonly string[];
  readonly save: (next: string) => Promise<Changed>;
}

const colourName = (value: string) => shared.tagColours[value.toLowerCase()] ?? value;

export async function renamingOf(at: At, tag: string): Promise<Renaming> {
  const shown = await ask(at.client, { ask: "tagged", library: at.library, tag });
  const done = new Map<RecordId, boolean>();
  let agreed: string | null = null;
  const said = texts.ask.renameTag;
  const leftOf = () => shown.items.filter(({ record }) => !done.has(record));
  const shows = (next: string) => {
    const name = cleaned(next);
    const left = leftOf();
    const refused = [...done.values()].filter(Boolean).length;
    const items = [
      said.items(spaced(tag), shown.items.length),
      ...(done.size === 0 ? [] : [said.done(done.size - refused, refused, left.length)]),
    ];
    if (name === "" || name === tag) {
      return items;
    }
    const held = shown.holders.get(name) ?? 0;
    const gains = left.filter((item) => !item.held.has(name)).length;
    const moved = colourMoved(shown, tag, name);
    const was = moved?.was ?? null;
    const colour =
      moved &&
      said.colour(spaced(tag), spaced(name), colourName(moved.color), was && colourName(was));
    return [
      ...items,
      held === 0 ? said.items(spaced(name), 0) : said.used(spaced(name), held),
      ...(left.length === 0
        ? []
        : [said.takes(spaced(tag), left.length), said.gains(spaced(name), gains, left.length)]),
      ...(colour === null ? [] : [colour]),
    ];
  };
  const save = async (next: string) => {
    const name = cleaned(next);
    if (name !== agreed) {
      agreed = null;
    }
    if (name === "" || name === tag) {
      return { count: 0, refused: 0, why: null };
    }
    if (agreed === null) {
      const held = await ask(at.client, { ask: "holders", library: at.library, tag: name });
      if (held > 0) {
        agreed = name;
        const why = texts.ask.mergeTags(spaced(tag), spaced(name), held);
        return { count: 0, refused: 0, why };
      }
    }
    return retag(at, tag, name, { ...shown, items: leftOf() }, (draft, isRefused) => {
      if ("item" in draft) {
        done.set(draft.item, isRefused);
      }
    });
  };
  return { shows, save };
}

export const removeTag = (at: At, tag: string, found: Tagged): Promise<Changed> =>
  retag(at, tag, null, found);

const trashedOf = (
  cells: readonly CellOfRecord[],
  chosen: ReadonlySet<RecordId>,
  trashed: boolean,
) =>
  cells.flatMap(({ record, cell }) => {
    const isTrashed = cell.text === "here" && cell.value === true;
    const next = chosen.has(record) ? trashed : isTrashed;
    return cell.text === "here" && (next !== isTrashed || !chosen.has(record))
      ? [{ type: "record.trash" as const, record, trashed: next, base: cell.base }]
      : [];
  });

async function trashDrafts(
  at: At,
  slice: readonly RecordId[],
  chosen: ReadonlySet<RecordId>,
  trashed: boolean,
) {
  const all = trashed ? slice : await withBelow(at, await inTrash(at, slice));
  const question = { ask: "cell", library: at.library, records: all, cell: "trashed" } as const;
  return trashedOf(await ask(at.client, question), chosen, trashed);
}

export type Shelved =
  | { readonly is: "trashed"; readonly changed: Changed }
  | { readonly is: "changed"; readonly row: CollectionRow; readonly rows: readonly CollectionRow[] }
  | { readonly is: "hidden" };

export const trashShelf = (
  at: At,
  record: RecordId,
  gone: ReadonlySet<RecordId>,
  cells: readonly CellOfRecord[],
): Promise<Shelved> =>
  queued(at, async (): Promise<Shelved> => {
    const rows = await ask(at.client, { ask: "collections", library: at.library });
    const row = rows.find((one) => one.record === record);
    const after = belowOf(rows, record);
    if (row === undefined) {
      return { is: "hidden" };
    }
    if (after.size !== gone.size || [...after].some((one) => !gone.has(one))) {
      return { is: "changed", row, rows };
    }
    const drafts = trashedOf(cells, new Set(cells.map((cell) => cell.record)), true);
    return { is: "trashed", changed: await sliced(at, drafts, (slice) => slice) };
  });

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

function membersAll(
  at: At,
  chosen: readonly Chosen[],
  name: CellName,
  present: boolean,
  draftOf: (record: RecordId, base: Base) => Draft,
): Promise<Changed> {
  return inSlices(at, chosen, async (slice) => {
    const records = slice.map(({ record }) => record);
    const rows = await ask(at.client, { ask: "cell", library: at.library, records, cell: name });
    const now = new Map(rows.map((row) => [row.record, row.cell]));
    return slice.flatMap(({ record, kind, members }) => {
      const shown = now.get(record);
      return kind === "item" && shown?.text === "here" && (shown.value === true) !== present
        ? [draftOf(record, members.get(name) ?? unset)]
        : [];
    });
  });
}

export async function collect(
  at: At,
  chosen: readonly Chosen[],
  collection: RecordId,
  present: boolean,
): Promise<Changed> {
  const { why, ...changed } = await membersAll(
    at,
    chosen,
    `collection:${collection}`,
    present,
    (item, base) => ({ type: "item.collect", item, collection, present, base }),
  );
  const isRefused = present && chosen.some(({ kind }) => kind !== "item");
  return { ...changed, why: why ?? (isRefused ? texts.act.onlyItems : null) };
}

export async function tagAll(
  at: At,
  chosen: readonly Chosen[],
  tag: string,
): Promise<Changed & { readonly isUntaken: boolean }> {
  const { why, ...changed } = await membersAll(at, chosen, `tag:${tag}`, true, (item, base) => ({
    type: "item.tag",
    item,
    tag,
    present: true,
    base,
  }));
  const isRefused = chosen.some(({ kind }) => kind !== "item");
  const isUntaken = why !== null && changed.count + changed.refused === 0;
  return { ...changed, why: why ?? (isRefused ? texts.act.onlyItemsTag : null), isUntaken };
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

export function saveText(
  { client, library }: At,
  note: RecordId,
  text: string,
  base: Base,
  settles: readonly CommandId[],
): Promise<Stored> {
  const saving = client.edit(library, [{ type: "note.set_text", note, text, base }], settles);
  return stored(saving, (answer) =>
    !answer.saved && answer.why === "broken" && answer.rule === "limit"
      ? texts.note.tooLong
      : whyNot(answer),
  );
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
  return { count, refused: 0, last, why: why.length === 0 ? null : why.join(" ") };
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
