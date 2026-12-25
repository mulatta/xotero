import type { Node as Doc } from "prosemirror-model";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type LibraryId, limits } from "../api/generated.ts";
import type { Client } from "../host/tab.ts";
import { docOf, treeOf } from "../note/doc.ts";
import { Editor, type Handle } from "../note/editor.tsx";
import { type Picture, type Pictures, pictures as picturesOf } from "../note/images.ts";
import { Shown as ShownNote } from "../note/show.tsx";
import { clean, htmlOf } from "../note/tree.ts";
import { type Here, type Kind, useTyping } from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { addImage, saveText } from "./edits.ts";
import { About } from "./field.tsx";
import type { Shown } from "./shown.tsx";
import { texts } from "./texts.ts";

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

const known = new WeakMap<Here<string>, ReturnType<typeof read>>();

function opened(cell: Here<string>) {
  const made = known.get(cell) ?? read(cell.value ?? "");
  known.set(cell, made);
  return made;
}

export const noteText: Kind<Doc, string> = {
  read: (cell) => opened(cell).doc,
  same: (one, other) => one.eq(other),
  follows: false,
  isTimed: true,
};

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
  const at = { client, library: row.library };
  const handle = useRef<Handle | null>(null);
  const [share, setShare] = useState(0);
  const [hasSaved, setHasSaved] = useState(false);
  const typing = useTyping(typed, `${record} text`, noteText, cell, async (doc, ...on) => {
    const html = htmlOf(treeOf(doc));
    setShare(new TextEncoder().encode(html).length / limits.noteTextBytes);
    const stored = await saveText(at, record, html, ...on);
    setHasSaved((before) => before || !("why" in stored));
    return stored;
  });
  const shown = typing.get();
  const [from, setFrom] = useState(cell);
  const { nodes, doc, parts: lost } = opened(from);
  const [isAsked, setIsAsked] = useState(typing.value === doc && lost !== null);
  const parts = isAsked ? lost : null;
  const follow = () => {
    typing.follow(cell);
    setFrom(cell);
    setIsAsked(opened(cell).parts !== null);
    handle.current?.replace(typing.value);
  };

  useLayoutEffect(() => {
    if (typing.canFollow && (parts !== null || handle.current?.hasFocus() !== true)) {
      follow();
    }
  }, [typing, cell]);

  const addPicture = (file: Blob, name: string, type: Picture): string => {
    const attachment = client.newRecord(row.library);
    const ending = ENDINGS[type];
    const title = (/\.[a-z0-9]{2,5}$/i.test(name) ? name : `${name}.${ending}`).toWellFormed();
    const named = new File([file], title, { type });
    void pictures.put(attachment, named);
    void addImage(at, record, attachment, named).then(
      (why) => why !== null && say(note.picture.failed(why)),
    );
    return attachment;
  };

  if (parts !== null) {
    return (
      <>
        <ShownNote nodes={nodes} pictures={pictures} />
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
              onClick={() => void typing.save().then(() => !typing.get().isOpen && follow())}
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
        doc={typing.value}
        label={note.label}
        pictures={pictures}
        canAddPictures={row.rights.files}
        handle={handle}
        onChange={(doc) => typing.change(doc)}
        onLeave={() => void typing.save()}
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
