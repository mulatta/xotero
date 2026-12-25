import { type FoundItem, fields, itemTypes, type RecordId, routes } from "../api/generated.ts";
import type { Draft, Many } from "../core/command.ts";
import type { LibraryRow } from "../core/read.ts";
import { unset } from "../host/tab.ts";
import { clean, htmlOf } from "../note/tree.ts";
import { type At, type Changed, inSlices, SLICE } from "./edits.ts";

export const mayAdd = ({ write }: Pick<LibraryRow, "write">): boolean => write;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function bare(line: string): string {
  const text = line.trim();
  const address = /^https?:\/\/(?:(?:dx|www)\.)?doi\.org\/(.+)$/i.exec(text)?.[1];
  const doi = address === undefined ? text.replace(/^doi\s*:?\s*/i, "") : decoded(address);
  if (doi.startsWith("10.")) {
    return doi.replace(/[.,]+$/, "");
  }
  const isbn = text.replace(/^isbn(?:-1[03])?\s*:?\s*/i, "").replace(/[\s\u2010-\u2013-]/g, "");
  if (/^(\d{9}[\dx]|\d{13})$/i.test(isbn)) {
    return isbn.toUpperCase();
  }
  const pmid = /^(?:pmid\s*:?\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)(\d+)\/?$/i.exec(text);
  const arxiv =
    /^(?:arxiv\s*:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)([\w.]+?)(?:\.pdf)?(?:\s*\[[\w.-]+\])?$/i.exec(
      text,
    );
  return pmid?.[1] ?? arxiv?.[1] ?? text;
}

export function identifiersOf(text: string): string[] {
  const lines = text.split(/[\r\n]+/).map(bare);
  return [...new Set(lines.filter((line) => line !== ""))];
}

export const linesWithout = (text: string, isDone: (identifier: string) => boolean): string =>
  text
    .split(/[\r\n]+/)
    .filter((line) => line.trim() !== "" && !isDone(bare(line)))
    .join("\n");

export interface Incoming {
  readonly values: FoundItem["values"];
  readonly tags: readonly string[];
  readonly notes: readonly string[];
  readonly unknown: readonly string[];
  readonly removed: ReadonlyMap<string, number>;
}

export function incomingOf({ values, tags, notes }: FoundItem): Incoming {
  const { type = "document", ...others } = values;
  const isKnown = itemTypes.includes(type);
  const named = Object.entries(others);
  const cleaned = notes.map((note) => clean(note));
  const removed = new Map<string, number>();
  for (const [part, count] of cleaned.flatMap((note) => [...note.removed])) {
    removed.set(part, (removed.get(part) ?? 0) + count);
  }
  return {
    values: {
      type: isKnown ? type : "document",
      ...Object.fromEntries(named.filter(([name]) => name in fields.item)),
    },
    tags,
    notes: cleaned.map(({ nodes }) => htmlOf(nodes)).filter((text) => text.trim() !== ""),
    unknown: [
      ...(isKnown ? [] : [type]),
      ...named.flatMap(([name]) => (name in fields.item ? [] : [name])),
    ],
    removed,
  };
}

function draftsOf(
  { client, library }: At,
  item: RecordId,
  { values, tags, notes }: Incoming,
  collection: RecordId | null,
): Many<Draft> {
  return [
    { type: "item.create", item, values },
    ...tags.map((tag): Draft => ({ type: "item.tag", item, tag, present: true, base: unset })),
    ...notes.map(
      (text): Draft => ({
        type: "note.create",
        note: client.newRecord(library),
        parent: item,
        values: { text },
      }),
    ),
    ...(collection === null
      ? []
      : [{ type: "item.collect", item, collection, present: true, base: unset } as const]),
  ];
}

function grouped(items: readonly Incoming[], more: number): Incoming[][] {
  const groups: Incoming[][] = [];
  let room = 0;
  for (const item of items) {
    const commands = 1 + item.tags.length + item.notes.length + more;
    if (commands > room) {
      groups.push([]);
      room = SLICE;
    }
    groups.at(-1)?.push(item);
    room -= commands;
  }
  return groups;
}

export async function addFound(
  at: At,
  items: readonly Incoming[],
  collection: RecordId | null,
): Promise<Changed & { readonly last: RecordId | null }> {
  const made: RecordId[] = [];
  const changed = await inSlices(
    at,
    grouped(items, collection === null ? 0 : 1),
    (groups) =>
      groups.flat().flatMap((incoming) => {
        const item = at.client.newRecord(at.library);
        made.push(item);
        return draftsOf(at, item, incoming, collection);
      }),
    ({ type }) => Number(type === "item.create"),
    () => SLICE,
  );
  return { ...changed, last: made[changed.count - 1] ?? null };
}

export type Unread = "too large" | "empty" | "encoding" | "format" | "unread";

const isReferences = (text: string) => /^\s*TY\s*-/m.test(text) || /@[a-z]+\s*[{(]/i.test(text);

export async function readReferences(
  file: File,
): Promise<{ readonly text: string } | { readonly why: Unread }> {
  if (file.size > routes.convert.bytes) {
    return { why: "too large" };
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    return { why: "unread" };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { why: "encoding" };
  }
  if (text.trim() === "") {
    return { why: "empty" };
  }
  return isReferences(text) ? { text } : { why: "format" };
}

const attaching = new Set(["file", "path", "pdf", "sentelink"]);

function filesOfBibtex(text: string): number {
  let count = 0;
  let depth = 0;
  let closer = "}";
  let field = "";
  let isQuoted = false;
  let isAwaited = false;
  for (const [token] of text.matchAll(/\\.|@[a-z]+\s*[{(]|[{}"=,)]|[^\\@{}"=,)]+|[\\@]/gis)) {
    const isBetween = depth === 1 && !isQuoted;
    if (depth === 0) {
      if (/^@(?!string|preamble|comment)./i.test(token)) {
        depth = 1;
        closer = token.endsWith("(") ? ")" : "}";
        field = "";
        isQuoted = false;
        isAwaited = false;
      }
    } else if (isBetween && token === closer) {
      depth = 0;
    } else if (isBetween && token === ",") {
      field = "";
      isAwaited = false;
    } else if (isBetween && token === "=") {
      isAwaited = attaching.has(field.trim().toLowerCase());
    } else if (depth === 1 && token === '"') {
      isQuoted = !isQuoted;
    } else if (token === "}") {
      depth = Math.max(1, depth - 1);
    } else if (token === "{") {
      depth += 1;
    } else {
      if (isAwaited && token.trim() !== "") {
        count += 1;
        isAwaited = false;
      }
      field += isBetween ? token : "";
      depth += token.startsWith("@") && token.endsWith("{") ? 1 : 0;
    }
  }
  return count;
}

export const fileNamesIn = (text: string): number =>
  [...text.matchAll(/^[ \t]*L[124][ \t]*-[ \t]*\S/gim)].length + filesOfBibtex(text);
