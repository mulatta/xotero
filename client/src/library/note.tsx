import type { Node as Doc } from "prosemirror-model";
import { useLayoutEffect, useRef, useState } from "react";
import { limits } from "../api/generated.ts";
import { docOf, treeOf } from "../note/doc.ts";
import { type Early, NoEditor } from "../note/early.tsx";
import { Editor, type Handle } from "../note/editor.tsx";
import type { Picture, Pictures } from "../note/images.ts";
import type { Linking } from "../note/link.tsx";
import { clean, htmlOf } from "../note/tree.ts";
import type { Form } from "../ui/form.ts";
import { type Here, type Kind, useTyping } from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { addImage, saveText } from "./edits.ts";
import { partsOf } from "./note-text.tsx";
import type { Shown } from "./shown.tsx";
import { texts } from "./texts.ts";

const ENDINGS: Readonly<Record<Picture, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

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
  replaces: true,
};

export function Written({
  answer,
  cell,
  isReadOnly,
  pictures,
  early,
  linking,
}: {
  answer: Shown<"note">;
  cell: Here<string>;
  isReadOnly: boolean;
  pictures: Pictures;
  early: Early;
  linking: Form<Linking | null>;
}) {
  const { client, row, typed, say, decide } = useDesk();
  const { note } = texts;
  const { record } = answer;
  const at = { client, library: row.library };
  const handle = useRef<Handle | null>(null);
  const [share, setShare] = useState(0);
  const [hasSaved, setHasSaved] = useState(false);
  const typing = useTyping(typed, `${record} text`, noteText, cell, async (doc, base, settles) => {
    const html = htmlOf(treeOf(doc));
    setShare(new TextEncoder().encode(html).length / limits.noteTextBytes);
    const stored = await saveText(at, record, html, base, settles);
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

  if (isReadOnly || parts !== null) {
    return (
      <>
        <NoEditor
          early={early}
          linking={linking}
          nodes={typing.value === doc ? nodes : treeOf(typing.value)}
          label={note.label}
          pictures={pictures}
          canAddPictures={row.rights.files}
        />
        {shown.why !== null && (
          <p className="why" role="alert">
            {shown.why}
          </p>
        )}
        {!isReadOnly && parts !== null && (
          <p className="kept">
            {note.lossy} {note.lossyParts(parts)}{" "}
            <button type="button" className="text-button" onClick={() => setIsAsked(false)}>
              {note.edit}
            </button>
          </p>
        )}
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
        early={early}
        linking={linking}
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
