import type { GroupChange, LibraryId, UserId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Team } from "../core/rights.ts";
import type { GroupAsk, GroupDone } from "../host/tab.ts";
import type { Target } from "../library/copying.ts";
import { plain } from "../library/plain.ts";
import { texts } from "./texts.ts";

const NAME_BYTES = 255;
const DESCRIPTION_CHARACTERS = 1024;
const PERSON_CHARACTERS = 100;

const settings = ["name", "description", "libraryEditing", "fileEditing"] as const;

export type Setting = (typeof settings)[number];
export type Settings = Pick<GroupChange, Setting>;

export interface Draft {
  readonly version: number;
  readonly seen: Settings;
  readonly now: Settings;
  readonly at: "typed" | "sent" | "compared";
}

export function nameOf({ kind, library, team }: LibraryRow): string {
  if (kind === "personal") {
    return texts.sidebar.personal;
  }
  return plain(team?.name ?? "") || texts.sidebar.group(library.slice(-6));
}

const takersOf = (rows: readonly LibraryRow[], from: LibraryRow | undefined) =>
  rows.filter((row) => row !== from && row.state === "open" && row.shown && row.rights.records);

function twinOf(row: LibraryRow, takers: readonly LibraryRow[]): string | null {
  const name = nameOf(row);
  const isTwin =
    row.kind === "group" &&
    takers.some((other) => other !== row && other.kind === "group" && nameOf(other) === name);
  return isTwin ? texts.sidebar.group(row.library.slice(-6)) : null;
}

export function targetsOf(rows: readonly LibraryRow[], from: LibraryRow | undefined): Target[] {
  const { copied } = texts.sidebar;
  const takers = takersOf(rows, from);
  return takers.map((row) => ({
    library: row.library,
    name: nameOf(row),
    about: row.kind === "personal" ? copied.personal : (twinOf(row, takers) ?? copied.group),
  }));
}

export const personOf = (name: string): string =>
  plain(name, PERSON_CHARACTERS) || texts.groups.nameless;

export function aboutOf(
  library: LibraryRow,
  rows: readonly LibraryRow[] = [],
  from?: LibraryRow,
): string | null {
  const { kind, state, shown, loading, rights } = library;
  const { halted, readOnly, roles } = texts.sidebar;
  if (state === "halted") {
    return halted;
  }
  if (!shown && loading !== null) {
    const { cursor, goal } = loading;
    return texts.sidebar.loading(goal === null || goal === 0 ? null : Math.min(1, cursor / goal));
  }
  const role = kind === "group" && rights.role !== null ? roles[rights.role] : null;
  if (rights.records) {
    const takers = takersOf(rows, from);
    const twin = takers.includes(library) ? twinOf(library, takers) : null;
    return twin === null ? role : role === null ? twin : `${role}, ${twin.toLowerCase()}`;
  }
  return role === null ? readOnly : `${role}, ${readOnly.toLowerCase()}`;
}

function changed(draft: Draft): Draft | null {
  const { seen, now } = draft;
  const differing = settings.filter((each) => each in now && now[each] !== seen[each]);
  const only = (from: Settings): Settings =>
    Object.fromEntries(differing.map((each) => [each, from[each]]));
  return differing.length > 0 ? { ...draft, seen: only(seen), now: only(now) } : null;
}

export const typedIn = (draft: Draft | null, team: Team, typed: Settings): Draft | null =>
  changed({
    version: draft?.version ?? team.version,
    at: draft?.at ?? "typed",
    seen: { ...team, ...draft?.seen },
    now: { ...draft?.now, ...typed },
  });

export function changeOf(draft: Draft): GroupChange | null {
  const { name } = draft.now;
  const now = name === undefined ? draft.now : { ...draft.now, name: name.trim() };
  return changed({ ...draft, now })?.now ?? null;
}

export const isBehind = (draft: Draft | null, team: Team): draft is Draft =>
  draft !== null && draft.at !== "typed" && team.version > draft.version;

export const comparedWith = ({ now }: Draft, team: Team): Draft | null =>
  changed({ version: team.version, at: "compared", seen: team, now });

export const theirs = (draft: Draft | null): Settings =>
  draft?.at === "compared" ? draft.seen : {};

export function wrongIn({ name, description }: Settings): string | null {
  const { wrong } = texts.groups;
  if (name !== undefined && (name.trim() === "" || name.includes("\0"))) {
    return wrong.name;
  }
  if (name !== undefined && new TextEncoder().encode(name.trim()).length > NAME_BYTES) {
    return wrong.nameLong;
  }
  if (description !== undefined && [...description].length > DESCRIPTION_CHARACTERS) {
    return wrong.descriptionLong;
  }
  return null;
}

export function userOf(text: string): UserId | null {
  const id = text.trim().toLowerCase();
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? (id as UserId) : null;
}

export function saidOf(done: GroupDone, what: GroupAsk["do"]): string | null {
  const { why, create } = texts.groups;
  if (done.done) {
    return null;
  }
  switch (done.why) {
    case "signed out":
    case "too old":
    case "denied":
    case "changed":
    case "unknown":
    case "conflict":
    case "made before":
    case "invalid":
    case "failed":
      return why[done.why];
    case "too large":
      return why.tooLarge;
    case "not reached":
    case "unanswered":
      return what === "create" ? create.again : why.unanswered;
    default:
      return why.over;
  }
}

export interface Gone {
  readonly library: LibraryId;
  readonly name: string;
}

export function goneOf(
  gone: readonly Gone[],
  before: readonly LibraryRow[],
  now: readonly LibraryRow[],
): Gone[] {
  const isReached = ({ state }: LibraryRow) => state !== "lost";
  const had = before.filter(isReached).map((row) => ({ library: row.library, name: nameOf(row) }));
  return [...gone, ...had].filter(
    ({ library }) => !now.some((row) => row.library === library && isReached(row)),
  );
}
