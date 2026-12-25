import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type LibraryId, limits } from "../api/generated.ts";
import type { Draft } from "../core/command.ts";
import { texts } from "../frame/texts.ts";
import { type Client, type Saved, unset } from "../host/tab.ts";
import { docOf, treeOf } from "../note/doc.ts";
import { Editor, type Handle } from "../note/editor.tsx";
import { type Picture, type Pictures, pictures as picturesOf } from "../note/images.ts";
import { dueAt, Saving, type Store } from "../note/saving.ts";
import { Shown as ShownNote } from "../note/show.tsx";
import { clean, htmlOf } from "../note/tree.ts";
import { useDesk } from "./desk.ts";
import { attachFile, store as storeEdit, whyNot, whyOf } from "./edits.ts";
import { About } from "./field.tsx";
import type { Shown } from "./shown.tsx";
import type { Here } from "./typing.ts";

const MOST_PARTS = 8;
const ENDINGS: Readonly<Record<Picture, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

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

function read(text: string) {
  const { nodes, removed } = clean(text);
  const { doc, lost } = docOf(nodes);
  return { nodes, doc, parts: partsOf(removed, lost) };
}

export function NoteText({ text, pictures }: { text: string; pictures: Pictures }) {
  const nodes = useMemo(() => clean(text).nodes, [text]);
  return <ShownNote nodes={nodes} pictures={pictures} />;
}

export function NotePart({ answer, isReadOnly }: { answer: Shown<"note">; isReadOnly: boolean }) {
  const { client, row } = useDesk();
  const cell = answer.cells.text;
  const pictures = usePictures(client, row.library, row.rights.readFiles);
  const { note } = texts;
  return (
    <>
      <h3>{note.title}</h3>
      {cell.text !== "here" ? (
        <p className="quiet">{note.loading}</p>
      ) : isReadOnly ? (
        <NoteText text={cell.value ?? ""} pictures={pictures} />
      ) : (
        <Written answer={answer} cell={cell} pictures={pictures} />
      )}
      <div className="note-about">
        <About cell={cell} />
      </div>
    </>
  );
}

function Written({
  answer,
  cell,
  pictures,
}: {
  answer: Shown<"note">;
  cell: Here<string>;
  pictures: Pictures;
}) {
  const { client, row, typed, say, decide } = useDesk();
  const { note } = texts;
  const { record } = answer;
  const key = `${record} text`;
  const at = { client, library: row.library };
  const handle = useRef<Handle | null>(null);
  const first = useMemo(() => read(cell.value ?? ""), []);
  const saving = useMemo(() => typed.of(key, () => new Saving(cell, first.doc)), [typed, key]);
  const shown = useSyncExternalStore(saving.subscribe, saving.get);
  const [opened, setOpened] = useState(first);
  const [isAsked, setIsAsked] = useState(saving.doc === first.doc && first.parts !== null);
  const parts = isAsked ? opened.parts : null;
  const [share, setShare] = useState(0);
  const [hasSaved, setHasSaved] = useState(false);
  const keys = useRef<{ first: number; timer: ReturnType<typeof setTimeout> } | null>(null);

  const store: Store = async (doc, base) => {
    const text = htmlOf(treeOf(doc));
    setShare(new TextEncoder().encode(text).length / limits.noteTextBytes);
    let saved: Saved;
    try {
      saved = await client.edit(row.library, [{ type: "note.set_text", note: record, text, base }]);
    } catch (failure) {
      console.error(failure);
      return { why: texts.unsaved.failed };
    }
    const why = whyNot(saved);
    const fate = saved.saved ? saved.fates[0] : undefined;
    if (why !== null || fate === undefined) {
      const isTooLong = !saved.saved && saved.why === "broken" && saved.rule === "limit";
      return { why: isTooLong ? note.tooLong : (why ?? texts.unsaved.failed) };
    }
    setHasSaved(true);
    return { id: fate.id, base: fate.fate === "saved" ? fate.base : null };
  };
  const storing = useRef(store);
  storing.current = store;
  const save = () => {
    clearTimeout(keys.current?.timer);
    keys.current = null;
    return saving.save((...given) => storing.current(...given));
  };
  const follow = () => {
    const next = read(cell.value ?? "");
    saving.follow(cell, next.doc);
    setOpened(next);
    setIsAsked(next.parts !== null);
    handle.current?.replace(next.doc);
  };

  useLayoutEffect(() => {
    saving.see(cell);
    if (saving.canFollow && (parts !== null || handle.current?.hasFocus() !== true)) {
      follow();
    }
  }, [saving, cell]);
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState === "hidden") {
        void save();
      }
    };
    const leave = () => void save();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      void save().then(() => typed.close(key));
    };
  }, [saving]);

  const addPicture = (file: Blob, name: string, type: Picture): string => {
    const attachment = client.newRecord(row.library);
    const ending = ENDINGS[type];
    const title = (/\.[a-z0-9]{2,5}$/i.test(name) ? name : `${name}.${ending}`).toWellFormed();
    const named = new File([file], title, { type });
    const parent = answer.parent.text === "here" ? answer.parent.value : null;
    void pictures.put(attachment, named);
    void (async () => {
      const draft: Draft = { type: "attachment.create", attachment, parent, values: { title } };
      const why =
        whyOf(await storeEdit(at, draft)) ?? (await attachFile(at, attachment, unset, named));
      if (why !== null) {
        say(note.picture.failed(why));
      } else {
        await client.file({ library: row.library, attachment });
      }
    })();
    return attachment;
  };

  if (parts !== null) {
    return (
      <>
        <ShownNote nodes={opened.nodes} pictures={pictures} />
        <p className="kept">
          {note.lossy} {note.lossyParts(parts)}{" "}
          <button type="button" className="text-button" onClick={() => setIsAsked(false)}>
            {note.edit}
          </button>
        </p>
      </>
    );
  }
  return (
    <>
      {(shown.isNewer || shown.isKept) && (
        <p className="kept" role="status">
          {shown.isNewer ? (shown.isKept ? note.overtaken : note.newer) : note.notTaken}{" "}
          {shown.isNewer && (
            <button
              type="button"
              className="text-button"
              onClick={() => void save().then(() => !saving.get().isOpen && follow())}
            >
              {note.showNewer}
            </button>
          )}{" "}
          {shown.isKept && (
            <button type="button" className="text-button" onClick={() => decide()}>
              {texts.item.decide}
            </button>
          )}
        </p>
      )}
      <Editor
        doc={saving.doc}
        label={note.label}
        pictures={pictures}
        canAddPictures={row.rights.files}
        handle={handle}
        onChange={(doc) => {
          saving.change(doc);
          const now = performance.now();
          const began = keys.current?.first ?? now;
          clearTimeout(keys.current?.timer);
          keys.current = {
            first: began,
            timer: setTimeout(() => void save(), dueAt(began, now) - now),
          };
        }}
        onLeave={() => void save()}
        addPicture={addPicture}
        say={say}
      />
      {shown.why !== null ? (
        <p className="why" role="alert">
          {shown.why}
        </p>
      ) : (
        <p className="quiet note-state" role="status">
          {shown.isOpen ? note.unsaved : hasSaved ? note.saved : ""}
        </p>
      )}
      {share >= 0.9 && share <= 1 && <p className="kept">{note.nearLimit(share)}</p>}
    </>
  );
}
