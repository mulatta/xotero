import { useEffect, useId, useMemo, useRef, useState } from "react";
import { late } from "../host/late.ts";
import { Early, EarlyEditor } from "../note/early.tsx";
import type { Pictures } from "../note/images.ts";
import { clean, htmlOf, type Node } from "../note/tree.ts";
import { NotLoaded, useLate } from "../ui/late.tsx";
import type { Here } from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { saveText } from "./edits.ts";
import { About } from "./field.tsx";
import { NoteText, usePictures } from "./note-text.tsx";
import type { Shown } from "./shown.tsx";
import { texts } from "./texts.ts";

export const lateEditor = late(() => import("./note.tsx"));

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

const paragraphsOf = (typed: string): Node[] =>
  typed.split("\n").map((line) => ({ tag: "p", attrs: {}, children: line === "" ? [] : [line] }));

interface WrittenProps {
  readonly answer: Shown<"note">;
  readonly cell: Here<string>;
  readonly pictures: Pictures;
}

function Written({ answer, cell, pictures }: WrittenProps) {
  const { client, row, typed } = useDesk();
  const { note } = texts;
  const { record } = answer;
  const key = `${record} early`;
  const early = useMemo(() => typed.of(key, () => new Early()), [typed, key]);
  const field = useId();
  const editor = useLate(lateEditor);
  const [isComposing, setIsComposing] = useState(false);
  const isEarly = editor.at !== "here" || isComposing;
  const nodes = useMemo(
    () => (isEarly ? clean(cell.value ?? "").nodes : []),
    [isEarly, cell.value],
  );

  const leave = async () => {
    const { text } = early.take();
    const { nodes, removed } = clean(text === "" ? "" : (cell.value ?? ""));
    if (removed.size > 0) {
      early.put({ text });
    } else if (text !== "") {
      const whole = htmlOf([...nodes, ...paragraphsOf(text)]);
      const stored = await saveText({ client, library: row.library }, record, whole, cell.base, []);
      if ("why" in stored) {
        early.put({ text: text + early.text });
      }
    }
    typed.close(key);
  };
  const leaving = useRef(leave);
  leaving.current = leave;
  useEffect(() => () => void leaving.current(), [early]);

  if (editor.at === "here" && !isEarly) {
    return <editor.part.Written {...{ answer, cell, pictures, early }} />;
  }
  return (
    <>
      <EarlyEditor
        id={field}
        early={early}
        nodes={nodes}
        label={note.label}
        pictures={pictures}
        canAddPictures={row.rights.files}
        canType={editor.at !== "failed"}
        onCompose={setIsComposing}
      />
      {editor.at === "failed" ? (
        <NotLoaded
          why={editor.why}
          onAgain={() => {
            document.getElementById(field)?.focus();
            void lateEditor.load();
          }}
        />
      ) : (
        <p className="quiet note-state" role="status">
          {note.early}
        </p>
      )}
    </>
  );
}
