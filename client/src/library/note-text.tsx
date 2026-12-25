import { useEffect, useMemo } from "react";
import type { LibraryId } from "../api/generated.ts";
import type { Client } from "../host/tab.ts";
import { type Pictures, pictures as picturesOf } from "../note/images.ts";
import { Shown as ShownNote } from "../note/show.tsx";
import { clean } from "../note/tree.ts";
import { texts } from "./texts.ts";

const MOST_PARTS = 8;

export function usePictures(client: Client, library: LibraryId, canRead: boolean): Pictures {
  const made = useMemo(() => picturesOf(client, library, canRead), [client, library, canRead]);
  useEffect(() => () => made.close(), [made]);
  return made;
}

export function partsOf(...taken: readonly ReadonlyMap<string, number>[]): string | null {
  const { parts } = texts.note;
  const counted = new Map<string, number>();
  for (const [what, count] of taken.flatMap((each) => [...each])) {
    const name =
      what === "<!--" ||
      what === "<" ||
      what === "too deep" ||
      what === "too many" ||
      what === "address" ||
      what === "image"
        ? parts[what]
        : what.endsWith("=")
          ? parts.attribute(what.slice(0, -1))
          : parts.element(what);
    counted.set(name, (counted.get(name) ?? 0) + count);
  }
  if (counted.size === 0) {
    return null;
  }
  const named = [...counted].map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
  const more = named.length - MOST_PARTS;
  return [...named.slice(0, MOST_PARTS), ...(more > 0 ? [parts.more(more)] : [])].join(", ");
}

export function NoteText({ text, pictures }: { text: string; pictures: Pictures }) {
  const nodes = useMemo(() => clean(text).nodes, [text]);
  return <ShownNote nodes={nodes} pictures={pictures} />;
}
