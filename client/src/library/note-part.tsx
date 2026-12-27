import { useEffect, useId, useMemo, useRef, useState } from "react";
import { late } from "../host/late.ts";
import { Early, NoEditor } from "../note/early.tsx";
import type { Pictures } from "../note/images.ts";
import type { Linking } from "../note/link.tsx";
import { clean, htmlOf, type Node } from "../note/tree.ts";
import { NotLoaded, useLate } from "../ui/late.tsx";
import { type Form, useForm } from "../ui/form.ts";
import { type Here, useIsRefused } from "../ui/typing.ts";
import { useDesk } from "./desk.ts";
import { saveText } from "./edits.ts";
import { About } from "./field.tsx";
import { NoteText, usePictures } from "./note-text.tsx";
import type { Shown } from "./shown.tsx";
import { texts } from "./texts.ts";

export const lateEditor = late(() => import("./note.tsx"));

const isLinkTyped = (now: Linking | null) => now !== null && now.href !== now.first;

export function NotePart({ answer, isReadOnly }: { answer: Shown<"note">; isReadOnly: boolean }) {
  const { client, row, typed } = useDesk();
  const { record } = answer;
  const cell = answer.cells.text;
  const pictures = usePictures(client, row.library, row.rights.readFiles);
  const { note } = texts;
  const linking = useForm<Linking | null>(typed, `${record} link`, null, isLinkTyped);
  const isTextHeld = useIsRefused(typed, `${record} text`);
  const isEarlyHeld = useIsRefused(typed, `${record} early`);
  const isHeld = isTextHeld || isEarlyHeld || linking.isOpen;
  return (
    <>
      <h3>{note.title}</h3>
      {cell.text !== "here" ? (
        <p className="quiet">{note.loading}</p>
      ) : isReadOnly && !isHeld ? (
        <NoteText text={cell.value ?? ""} pictures={pictures} />
      ) : (
        <Written {...{ answer, cell, isReadOnly, pictures, linking }} />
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
  readonly isReadOnly: boolean;
  readonly pictures: Pictures;
  readonly linking: Form<Linking | null>;
}

function Written({ answer, cell, isReadOnly, pictures, linking }: WrittenProps) {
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
    await early.send(async (text) => {
      const { nodes, removed } = clean(text === "" ? "" : (cell.value ?? ""));
      if (text === "" || removed.size > 0) {
        return text === "" ? null : note.lossyEarly;
      }
      const whole = htmlOf([...nodes, ...paragraphsOf(text)]);
      const stored = await saveText({ client, library: row.library }, record, whole, cell.base, []);
      return "why" in stored ? stored.why : null;
    });
    typed.close(key);
  };
  const leaving = useRef(leave);
  leaving.current = leave;
  useEffect(() => () => void leaving.current(), [early]);

  if (editor.at === "here" && !isEarly) {
    return <editor.part.Written {...{ answer, cell, isReadOnly, pictures, early, linking }} />;
  }
  return (
    <>
      <NoEditor
        id={field}
        early={early}
        linking={linking}
        nodes={nodes}
        label={note.label}
        pictures={pictures}
        canAddPictures={row.rights.files}
        isAwaited={!isReadOnly}
        canType={!isReadOnly && editor.at !== "failed"}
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
          {isReadOnly ? "" : note.early}
        </p>
      )}
    </>
  );
}
