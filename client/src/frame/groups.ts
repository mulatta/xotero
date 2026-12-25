import type { GroupChange, LibraryId, UserId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Team } from "../core/rights.ts";
import type { GroupAsk, GroupDone } from "../host/tab.ts";
import { plain } from "../library/plain.ts";
import { texts } from "./texts.ts";

const NAME_BYTES = 255;
const DESCRIPTION_CHARACTERS = 1024;
const PERSON_CHARACTERS = 100;

export type Draft = Pick<GroupChange, "name" | "description" | "libraryEditing" | "fileEditing">;

export function nameOf({ kind, library, team }: LibraryRow): string {
  if (kind === "personal") {
    return texts.sidebar.personal;
  }
  return plain(team?.name ?? "") || texts.sidebar.group(library.slice(-6));
}

export const personOf = (name: string): string =>
  plain(name, PERSON_CHARACTERS) || texts.groups.nameless;

export function aboutOf({ kind, state, shown, loading, rights }: LibraryRow): string | null {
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
    return role;
  }
  return role === null ? readOnly : `${role}, ${readOnly.toLowerCase()}`;
}

export function changeOf(team: Team, draft: Draft): GroupChange | null {
  const wanted: Draft = {
    ...draft,
    ...(draft.name === undefined ? {} : { name: draft.name.trim() }),
  };
  const changed = Object.entries(wanted).filter(
    ([key, value]) => value !== undefined && value !== team[key as keyof Draft],
  );
  return changed.length === 0 ? null : Object.fromEntries(changed);
}

export function unsaved(now: Draft, sent: Draft): Draft {
  return Object.fromEntries(
    Object.entries(now).filter(([key, value]) => value !== sent[key as keyof Draft]),
  );
}

export function wrongIn({ name, description }: Draft): string | null {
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
