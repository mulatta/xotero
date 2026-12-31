import type { LibraryId, RecordId, StoredFile } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Draft, Many } from "../core/command.ts";
import type { Branch, Branches } from "../core/read/branches.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import { type Carry, type Client, type Moved, unset } from "../host/tab.ts";
import { clean, imagesIn, plainOf } from "../note/tree.ts";
import { shared } from "../ui/texts.ts";
import { whyNot } from "../ui/unsaved.ts";
import { ask } from "./ask.ts";
import { type At, inTurn, store, whyOf } from "./edits.ts";
import { texts } from "./texts.ts";

const GENERATIONS = 16;

const valuesOf = (record: RecordAnswer): Record<string, unknown> =>
  Object.fromEntries(
    (Object.entries(record.cells) as [string, Cell<unknown>][]).flatMap(([field, cell]) =>
      cell.text === "here" && cell.value !== null && cell.value !== "" ? [[field, cell.value]] : [],
    ),
  );

const present = <K>(cells: ReadonlyMap<K, Cell<boolean>>): K[] =>
  [...cells].flatMap(([name, cell]) => (cell.text === "here" && cell.value ? [name] : []));

export async function duplicate(
  at: At,
  item: RecordId,
  collection: RecordId | null,
): Promise<{ readonly item: RecordId | null; readonly why: string | null }> {
  const read = await ask(at.client, { ask: "branches", library: at.library, records: [item] });
  if (read === "part") {
    return { item: null, why: texts.act.partial };
  }
  const source = read.picked[0]?.source;
  if (source?.kind !== "item") {
    return { item: null, why: texts.act.onlyItemsDuplicate };
  }
  const made = at.client.newRecord(at.library);
  const drafts: Many<Draft> = [
    { type: "item.create", item: made, values: valuesOf(source) } as Draft,
    ...present(source.tags).map(
      (tag): Draft => ({ type: "item.tag", item: made, tag, present: true, base: unset }),
    ),
    ...present(source.links).map(
      (other): Draft => ({ type: "item.link", item: made, other, present: true, base: unset }),
    ),
    ...(collection === null
      ? []
      : [{ type: "item.collect", item: made, collection, present: true, base: unset } as const]),
  ];
  const why = whyOf(await store(at, ...drafts));
  return { item: why === null ? made : null, why };
}

export interface Target {
  readonly library: LibraryId;
  readonly name: string;
  readonly about: string;
}

export interface Copied {
  readonly made: number;
  readonly refused: number;
  readonly there: number;
  readonly undecided: number;
  readonly uploading: number;
  readonly filesLeft: number;
  readonly tooOften: number;
  readonly why: string | null;
}

type Carried = Omit<Carry, "upload">;

interface Family {
  readonly top: RecordId;
  readonly copies: readonly RecordId[];
  readonly name: string;
  readonly drafts: readonly Draft[];
  readonly files: readonly Carried[];
  readonly filesLeft: number;
}

interface Ways {
  readonly mayFile: boolean;
  readonly stopped: ReadonlySet<RecordId>;
}

const held = <V>(cell: Cell<V>): V | null => (cell.text === "here" ? cell.value : null);

const UNQUOTED = /[^\s>]*/y;

function relinked(text: string, images: ReadonlyMap<RecordId, RecordId>): string {
  const isShown = (at: number, length: number) => {
    const probe = crypto.randomUUID();
    return imagesIn(text.slice(0, at) + probe + text.slice(at + length)).has(probe);
  };
  let next = "";
  let after = 0;
  for (const found of text.matchAll(/data-attachment\s*=\s*(["']?)/gi)) {
    const quote = found[1] ?? "";
    const at = found.index + found[0].length;
    UNQUOTED.lastIndex = at;
    const end = quote ? text.indexOf(quote, at) : at + (UNQUOTED.exec(text)?.[0].length ?? 0);
    const value = text.slice(at, Math.max(at, end));
    const [named] = imagesIn(`<img data-attachment=${quote}${value}${quote}>`);
    if (named !== undefined && isShown(at, value.length)) {
      next += text.slice(after, at) + (images.get(named as RecordId) ?? (quote ? "" : '""'));
      after = at + value.length;
    }
  }
  return next + text.slice(after);
}

const everyIn = (branch: Branch): Branch[] => [branch, ...branch.below.flatMap(everyIn)];

const textOf = (source: RecordAnswer) =>
  source.kind === "note" ? String(held(source.cells.text) ?? "") : "";

type Way =
  | { readonly is: "record" }
  | { readonly is: "link" }
  | { readonly is: "file"; readonly file: StoredFile }
  | { readonly is: "refused"; readonly why: string };

type Attachment = Extract<RecordAnswer, { kind: "attachment" }>;

const nameOf = (source: Attachment) =>
  String(held(source.cells.title) ?? "") ||
  (source.device.waiting ?? held(source.file))?.filename ||
  source.record;

function titleOf(source: RecordAnswer): string {
  switch (source.kind) {
    case "attachment":
      return nameOf(source);
    case "note": {
      const lines = plainOf(clean(textOf(source)).nodes).split("\n");
      return lines.find((line) => line.trim() !== "")?.trim() || texts.list.untitled;
    }
    case "item":
      return String(held(source.cells.title) ?? "") || texts.list.untitled;
    default:
      return source.record;
  }
}

const isMadeWith = (source: RecordAnswer, cell: Cell<unknown>) =>
  cell.text === "here" &&
  cell.base.version !== null &&
  source.seen.some(([name, version]) => name === "purged" && version === cell.base.version);

function wayOf(source: RecordAnswer, stopped: ReadonlySet<RecordId>): Way {
  if (source.kind !== "attachment") {
    return { is: "record" };
  }
  if (source.device.waiting !== null) {
    return { is: "file", file: source.device.waiting };
  }
  if (stopped.has(source.record)) {
    return { is: "refused", why: texts.copy.fileRefused };
  }
  const file = held(source.file);
  if (file !== null) {
    return { is: "file", file };
  }
  const { url } = source.cells;
  if (!held(url)) {
    return { is: "refused", why: texts.copy.notUp };
  }
  return isMadeWith(source, url)
    ? { is: "link" }
    : { is: "refused", why: texts.copy.unresolved(nameOf(source)) };
}

const isFile = (way: Way) => way.is === "file" || way.is === "refused";

interface Taken {
  readonly source: RecordAnswer;
  readonly parent: RecordId | null;
}

interface Tried {
  readonly tree: Branch;
  readonly generation: number;
  readonly copies: readonly RecordId[];
}

interface Chosen extends Tried {
  readonly taken: readonly Taken[];
  readonly filesLeft: number;
}

function chosenOf(
  { mayFile, stopped }: Ways,
  { tree, generation, copies }: Tried,
  named: ReadonlySet<string>,
): Chosen {
  const taken: Taken[] = [];
  let filesLeft = 0;
  const take = ({ source, below }: Branch, parent: RecordId | null) => {
    if (isFile(wayOf(source, stopped)) && !mayFile) {
      filesLeft += 1;
      return;
    }
    taken.push({ source, parent });
    for (const lower of below) {
      if (source.kind !== "note" || named.has(lower.source.record)) {
        take(lower, source.record);
      }
    }
  };
  take(tree, null);
  return { tree, generation, copies, taken, filesLeft };
}

function outsideOf(every: readonly Branch[], pictures: Branches["pictures"]): string | null {
  const chosen = new Set<string>(every.map(({ source }) => source.record));
  for (const { source } of every) {
    for (const image of imagesIn(textOf(source)) as ReadonlySet<RecordId>) {
      if (chosen.has(image)) {
        continue;
      }
      const found = pictures.get(image) ?? "absent";
      if (typeof found !== "string") {
        if (found.kind === "attachment") {
          return texts.copy.pictureOutside(nameOf(found));
        }
      } else if (found === "purging") {
        return texts.copy.pictureGoing(titleOf(source));
      } else if (found !== "purged") {
        return texts.copy.pictureNotYet(titleOf(source));
      }
    }
  }
  return null;
}

function familyOf(
  { stopped }: Ways,
  { tree, copies, taken, filesLeft }: Chosen,
  ids: ReadonlyMap<RecordId, RecordId>,
  images: ReadonlyMap<RecordId, RecordId>,
): Family | string {
  const copyOf = (record: RecordId) => ids.get(record) as RecordId;
  const drafts: Draft[] = [];
  const files: Carried[] = [];
  for (const { source, parent: from } of taken) {
    const top = copyOf(source.record);
    const parent = from === null ? null : copyOf(from);
    const way = wayOf(source, stopped);
    if (way.is === "refused") {
      return way.why;
    }
    if (Object.values<Cell<unknown>>(source.cells).some(({ text }) => text !== "here")) {
      return texts.copy.notLoaded;
    }
    const values = valuesOf(source);
    switch (source.kind) {
      case "item":
        drafts.push({ type: "item.create", item: top, values } as Draft);
        for (const tag of present(source.tags)) {
          drafts.push({ type: "item.tag", item: top, tag, present: true, base: unset });
        }
        break;
      case "note":
        drafts.push({
          type: "note.create",
          note: top,
          parent,
          values: { text: relinked(textOf(source), images) },
        });
        break;
      case "attachment": {
        if (way.is !== "file") {
          drafts.push({ type: "attachment.create", attachment: top, parent, values } as Draft);
          break;
        }
        const { url, ...rest } = values;
        drafts.push({ type: "attachment.create", attachment: top, parent, values: rest } as Draft);
        if (url !== undefined) {
          const setting = { type: "attachment.set", attachment: top, field: "url", value: url };
          drafts.push({ ...setting, base: unset } as Draft);
        }
        files.push({ attachment: top, source: source.record, file: way.file });
        break;
      }
      case "annotation":
        drafts.push({ type: "annotation.create", annotation: top, parent, values } as Draft);
        break;
      case "collection":
        break;
    }
  }
  const top = copyOf(tree.source.record);
  return { top, copies, name: titleOf(tree.source), drafts, files, filesLeft };
}

const createdBy = (draft: Draft): RecordId | null =>
  draft.type === "item.create"
    ? draft.item
    : draft.type === "note.create"
      ? draft.note
      : draft.type === "attachment.create"
        ? draft.attachment
        : draft.type === "annotation.create"
          ? draft.annotation
          : null;

function whyCopied(
  moved: Moved,
  every: readonly Branch[],
  families: readonly Family[],
): string | null {
  if (moved.saved) {
    return null;
  }
  if (moved.why === "not stored") {
    return texts.copy.notStored;
  }
  if (moved.why === "rights") {
    return texts.copy.rightsChanged;
  }
  if (moved.why === "not shown") {
    return texts.copy.notShown;
  }
  if (moved.why === "there" || moved.why === "undecided" || moved.why === "uploading") {
    const { record } = moved;
    const family = families.find(
      ({ copies, drafts }) =>
        copies.includes(record) || drafts.some((one) => createdBy(one) === record),
    );
    const name = family?.name ?? record;
    return moved.why === "there"
      ? texts.copy.arrived(name)
      : moved.why === "undecided"
        ? texts.copy.earlier(name)
        : texts.copy.earlierUploading(name);
  }
  if ("source" in moved) {
    const found = every.find(({ source }) => source.record === moved.source)?.source;
    const name = found?.kind === "attachment" ? nameOf(found) : moved.source;
    return texts.copy.fileNot(moved.why, name) ?? shared.unsaved.over;
  }
  return whyNot(moved);
}

export function copyTo(
  client: Client,
  from: LibraryId,
  to: LibraryId,
  records: readonly RecordId[],
): Promise<Copied> {
  return client.saving(inTurn(client, () => copying(client, from, to, records)));
}

async function copying(
  client: Client,
  from: LibraryId,
  to: LibraryId,
  records: readonly RecordId[],
): Promise<Copied> {
  const { copy } = texts;
  const none = {
    made: 0,
    refused: 0,
    there: 0,
    undecided: 0,
    uploading: 0,
    filesLeft: 0,
    tooOften: 0,
  };
  const rights = (await ask(client, { ask: "libraries" })).find(
    ({ library }) => library === to,
  )?.rights;
  if (from === to || rights?.records !== true) {
    return { ...none, why: copy.notThere };
  }
  const read = await ask(client, { ask: "branches", library: from, records });
  if (read === "part") {
    return { ...none, why: copy.partial };
  }
  const { picked, pictures, stopped } = read;
  const ways = { mayFile: rights.files, stopped };
  const entries = picked.filter(
    ({ source }) => source.kind !== "annotation" && source.kind !== "collection",
  );
  const trashed = entries.find(
    ({ source, aboveInTrash }) => aboveInTrash || held(source.trashed) === true,
  );
  if (trashed !== undefined) {
    return { ...none, why: copy.inTrash(titleOf(trashed.source)) };
  }
  const trees: Tried[] = [];
  let there = 0;
  let undecided = 0;
  let uploading = 0;
  let tooOften = 0;
  for (const tree of entries) {
    const { record } = tree.source;
    if (held(tree.source.parent) !== null) {
      continue;
    }
    const ids = await Promise.all(
      Array.from({ length: GENERATIONS }, (_, n) => client.copyRecord(from, to, record, record, n)),
    );
    const lives = await ask(client, { ask: "life", library: to, records: ids });
    if (lives.includes("live")) {
      there += 1;
      continue;
    }
    if (lives.includes("undecided")) {
      undecided += 1;
      continue;
    }
    if (lives.includes("uploading")) {
      uploading += 1;
      continue;
    }
    const generation = lives.indexOf("absent");
    if (generation === -1) {
      tooOften += 1;
      continue;
    }
    trees.push({ tree, generation, copies: ids });
  }
  const every = trees.flatMap(({ tree }) => everyIn(tree));
  const named = new Set(every.flatMap(({ source }) => [...imagesIn(textOf(source))]));
  const unshown = outsideOf(every, pictures);
  if (unshown !== null) {
    return { ...none, why: unshown };
  }
  const chosen = trees.map((tried) => chosenOf(ways, tried, named));
  const ids = new Map<RecordId, RecordId>();
  const images = new Map<RecordId, RecordId>();
  for (const { tree, taken, generation } of chosen) {
    const root = tree.source.record;
    ids.set(root, await client.copyRecord(from, to, root, root, generation));
    for (const { source } of taken) {
      const made = await client.copyRecord(from, to, root, source.record, generation);
      ids.set(source.record, made);
      if (source.kind === "attachment") {
        images.set(source.record, made);
      }
    }
  }
  const families: Family[] = [];
  for (const one of chosen) {
    const family = familyOf(ways, one, ids, images);
    if (typeof family === "string") {
      return { ...none, why: family };
    }
    families.push(family);
  }
  const filesLeft = families.reduce((sum, family) => sum + family.filesLeft, 0);
  const drafts = families.flatMap((family) => family.drafts);
  const [first, ...rest] = drafts;
  if (first === undefined) {
    return { ...none, there, undecided, uploading, filesLeft, tooOften, why: null };
  }
  const files = families.flatMap((family) => family.files);
  const copies = families.flatMap((family) => (family.drafts.length > 0 ? family.copies : []));
  const answer = await client.copy(from, to, [first, ...rest], files, copies).catch((failure) => {
    console.error(failure);
    return null;
  });
  if (answer === null || !answer.saved) {
    const why = answer === null ? shared.unsaved.failed : whyCopied(answer, every, families);
    return { ...none, there, undecided, uploading, tooOften, why };
  }
  const tops = new Set(families.map(({ top }) => top));
  const made = answer.fates.filter(
    ({ fate }, n) => fate === "saved" && tops.has(createdBy(drafts[n] as Draft) as RecordId),
  ).length;
  const refused = answer.fates.filter(({ fate }) => fate === "refused").length;
  return { made, refused, there, undecided, uploading, filesLeft, tooOften, why: null };
}

export function toldCopy(
  { made, refused, there, undecided, uploading, filesLeft, tooOften, why }: Copied,
  name: string,
): string | null {
  const { copy, act } = texts;
  const said = [
    made > 0 ? `${copy.done(made, name)}.` : null,
    there > 0 ? `${copy.there(there)}.` : null,
    undecided > 0 ? `${copy.undecided(undecided)}.` : null,
    uploading > 0 ? `${copy.uploading(uploading)}.` : null,
    filesLeft > 0 ? `${copy.filesLeft(filesLeft)}.` : null,
    tooOften > 0 ? `${copy.tooOften(tooOften)}.` : null,
    refused > 0 ? act.refused(refused) : null,
    why,
  ];
  return said.filter((part) => part !== null).join(" ") || null;
}
