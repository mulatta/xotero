import type { Creator, ItemType, RecordId } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Draft, Many } from "../core/command.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { plain, spaced } from "../library/plain.ts";
import { clean, plainOf } from "../note/tree.ts";
import { shared } from "../ui/texts.ts";
import { texts } from "./texts.ts";

export type Names = (record: RecordId) => string | undefined;

export interface Line {
  readonly what: string;
  readonly mine: string;
  readonly now: string | null;
  readonly note: {
    readonly mine: string;
    readonly now: string | null;
    readonly waits: string | null;
  } | null;
}

const isWaitingOn = (shown: Cell<unknown> | null, present: Cell<unknown> | null) =>
  shown?.text === "here" && present?.text === "here" && shown.base.version !== present.base.version;

export function waitingOn({ server, second, known }: KeptEdit): string | null {
  const later = [isWaitingOn(server, known[0]) && server, isWaitingOn(second, known[1]) && second];
  const versions = later.map((cell) => (cell && cell.text === "here" ? cell.base.version : null));
  return versions.some((version) => version !== null) ? versions.map(String).join(" ") : null;
}

const TITLE = 80;

export const fileOf = ({ command, entry }: KeptEdit): RecordId | null =>
  command.type === "annotation.create"
    ? command.parent
    : entry?.kind === "annotation"
      ? entry.parent
      : null;

export function namedIn(edit: KeptEdit): RecordId[] {
  const { command } = edit;
  const file = fileOf(edit);
  switch (command.type) {
    case "item.collect":
      return [command.collection];
    case "item.link":
      return [command.item, command.other];
    case "record.move":
      return command.parent === null ? [] : [command.parent];
    default:
      return file === null ? [] : [file];
  }
}

const creatorOf = ({ name, family, given }: Creator) =>
  name ?? [family, given].filter(Boolean).join(", ");

function shownOf(field: string, value: unknown): string {
  const { decide } = texts;
  const { types } = shared;
  if (value === null || value === undefined || value === "") {
    return decide.empty;
  }
  if (field === "creators" && Array.isArray(value)) {
    return (value as Creator[]).map(creatorOf).join("; ") || decide.empty;
  }
  if (field === "type" && typeof value === "string" && Object.hasOwn(types, value)) {
    return types[value as ItemType];
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

const firstLine = (html: string) => plain(plainOf(clean(html).nodes).split("\n")[0] ?? "", TITLE);

export function lineOf({ command, server, second, known, entry }: KeptEdit, names: Names): Line {
  const { decide } = texts;
  const { fields } = shared;
  const { what, values } = decide;
  const titled = (title: string | undefined) =>
    title === undefined
      ? decide.unknownEntry
      : plain(title, TITLE) === ""
        ? decide.untitled
        : decide.entry(plain(title, TITLE));
  const other = (record: RecordId) => titled(names(record));
  const quoted = (words: string) => (plain(words, TITLE) === "" ? null : titled(words));
  const named =
    entry?.kind === "annotation"
      ? decide.annotation(
          quoted(entry.title),
          entry.parent === null ? titled(undefined) : other(entry.parent),
        )
      : entry === null && command.type.startsWith("annotation.")
        ? decide.unknownAnnotation
        : titled(entry?.title);
  const present = known[0]?.text === "here" ? known[0].value : undefined;
  const sideOf = (
    shownCell: Cell<unknown> | null,
    knownCell: Cell<unknown> | null,
    shown: (value: unknown) => string,
  ) => {
    if (shownCell?.text !== "here" || knownCell?.text !== "here") {
      return null;
    }
    const now = shown(knownCell.value);
    return shownCell.base.version === knownCell.base.version
      ? now
      : values.waits(now, shown(shownCell.value));
  };
  const each = (tag: string, to: string, shown: (value: unknown) => string) => {
    const [first, then] = [sideOf(server, known[0], shown), sideOf(second, known[1], shown)];
    return first === null || then === null
      ? null
      : values.each(spaced(tag), first, spaced(to), then);
  };
  const nowOf = (shown: (value: unknown) => string) => sideOf(server, known[0], shown);
  const flag = (yes: string, no: string) => nowOf((isSet) => (isSet === true ? yes : no));
  const flagOf = (isSet: unknown) => (isSet === true ? values.there : values.notThere);
  const label = (field: string) =>
    (fields as Record<string, string>)[field] ??
    (decide.fields as Record<string, string>)[field] ??
    field;
  const plainLine = (about: string, mine: string, now: string | null): Line => ({
    what: about.charAt(0).toUpperCase() + about.slice(1),
    mine,
    now,
    note: null,
  });
  const field = (name: string, value: unknown) =>
    plainLine(
      what.field(label(name), named),
      shownOf(name, value),
      nowOf((shown) => shownOf(name, shown)),
    );
  const colour = (value: unknown, known: Readonly<Record<string, string>>, none: string) =>
    typeof value === "string" ? (known[value.toLowerCase()] ?? value) : none;
  const ofMark = (value: unknown) => colour(value, shared.colours, decide.empty);
  const ofTag = (value: unknown) => colour(value, shared.tagColours, values.noColor);
  switch (command.type) {
    case "item.set":
    case "attachment.set":
    case "collection.set":
      return field(command.field, command.value);
    case "annotation.set": {
      const about = what.field(label(command.field), named);
      if (command.field === "position" || command.field === "order") {
        return plainLine(about, values.place, present === undefined ? null : values.placeNow);
      }
      return command.field === "color"
        ? plainLine(about, ofMark(command.value), nowOf(ofMark))
        : field(command.field, command.value);
    }
    case "note.set_text": {
      const text = typeof present === "string" ? present : present === null ? "" : null;
      const later = isWaitingOn(server, known[0]) && server?.text === "here" ? server.value : null;
      return {
        what: what.text(named),
        mine: command.text,
        now: text,
        note: { mine: command.text, now: text, waits: typeof later === "string" ? later : null },
      };
    }
    case "item.tag":
      return plainLine(
        what.tag(plain(command.tag, TITLE), named),
        command.present ? values.added : values.removed,
        nowOf(flagOf),
      );
    case "item.retag": {
      const [tag, to] = [spaced(command.tag), spaced(command.to)];
      return plainLine(
        what.retag(tag, to, named),
        values.renamed(tag, to),
        each(command.tag, command.to, flagOf),
      );
    }
    case "item.collect":
      return plainLine(
        what.collect(named, other(command.collection)),
        command.present ? values.added : values.removed,
        flag(values.there, values.notThere),
      );
    case "item.link": {
      const [low, high] =
        command.item < command.other
          ? [command.item, command.other]
          : [command.other, command.item];
      return plainLine(
        what.link(entry === null ? other(low) : named, other(high)),
        command.present ? values.added : values.removed,
        flag(values.there, values.notThere),
      );
    }
    case "record.trash":
      return plainLine(
        what.trash(named),
        command.trashed ? values.trashed : values.notTrashed,
        flag(values.trashed, values.notTrashed),
      );
    case "record.move": {
      const below = (parent: unknown) =>
        typeof parent === "string" ? values.below(other(parent as RecordId)) : values.top;
      return plainLine(what.move(named), below(command.parent), nowOf(below));
    }
    case "record.purge":
      return plainLine(what.purge(named), values.deleted, null);
    case "tag.color":
      return plainLine(what.color(plain(command.tag, TITLE)), ofTag(command.color), nowOf(ofTag));
    case "tag.recolor": {
      const [tag, to] = [spaced(command.tag), spaced(command.to)];
      return plainLine(
        what.recolor(tag, to),
        values.moved(ofTag(command.color), tag, to),
        each(command.tag, command.to, ofTag),
      );
    }
    case "attachment.set_file":
      return plainLine(what.file(named), command.filename, null);
    case "item.create":
    case "note.create":
    case "attachment.create":
    case "annotation.create":
    case "collection.create": {
      const kind = command.type.split(".")[0] as keyof typeof decide.kinds;
      const given = command.values as Record<string, unknown>;
      const text =
        typeof given["text"] === "string" && kind === "note" ? firstLine(given["text"]) : undefined;
      const isMark = command.type === "annotation.create";
      const title = [
        given["title"],
        given["name"],
        isMark ? given["text"] : text,
        given["comment"],
        given["url"],
      ].find((value): value is string => typeof value === "string" && value !== "");
      const all = Object.entries(given)
        .filter(([name]) => !isMark || name === "text" || name === "comment")
        .map(
          ([name, value]) =>
            `${label(name)}: ${name === "text" && kind === "note" ? (text ?? "") : shownOf(name, value)}`,
        )
        .join("\n");
      return plainLine(
        isMark
          ? what.createIn(decide.kinds[kind], quoted(title ?? ""), other(command.parent))
          : what.create(decide.kinds[kind], titled(title ?? "")),
        all || decide.empty,
        null,
      );
    }
  }
}

export function whyOf(why: KeptEdit["why"]): string {
  const { decide } = texts;
  if (why.startsWith("invalid:")) {
    const rule = why.slice("invalid:".length);
    return rule === "limit" || rule === "cells" ? decide.why[rule] : decide.why.invalid;
  }
  return (decide.why as Record<string, string>)[why] ?? decide.why.invalid;
}

const AGAIN: readonly KeptEdit["why"][] = ["conflict", "device", "expired"];

const isAside = (cell: Cell<unknown> | null) =>
  cell?.text === "here" &&
  cell.from === "own" &&
  cell.base.version !== null &&
  cell.kept.includes(cell.base.version);

function draftOf(
  { command, server, second, why, purging }: KeptEdit,
  mayWrite: boolean,
): Draft | null {
  if (
    !mayWrite ||
    purging ||
    !AGAIN.includes(why) ||
    server?.text !== "here" ||
    !("base" in command)
  ) {
    return null;
  }
  const isWhole = command.type === "record.purge" || command.type.endsWith(".create");
  if (isWhole || command.type === "attachment.set_file") {
    return null;
  }
  const { id: _, ...rest } = command;
  if ("to_base" in command) {
    return second?.text === "here"
      ? ({ ...rest, base: server.base, to_base: second.base } as Draft)
      : null;
  }
  return { ...rest, base: server.base } as Draft;
}

const isOnAside = ({ server, second }: KeptEdit) => isAside(server) || isAside(second);

export const again = (edit: KeptEdit, mayWrite: boolean): Draft | null =>
  isOnAside(edit) ? null : draftOf(edit, mayWrite);

export const waitsOnAside = (edit: KeptEdit, mayWrite: boolean): boolean =>
  isOnAside(edit) && draftOf(edit, mayWrite) !== null;

export async function retaken(
  draft: Draft,
  below: (record: RecordId) => Promise<readonly Draft[]>,
): Promise<Many<Draft>> {
  const isRestore = draft.type === "record.trash" && !draft.trashed;
  const [first, ...rest] = [...(isRestore ? await below(draft.record) : []), draft];
  return [first ?? draft, ...rest];
}
