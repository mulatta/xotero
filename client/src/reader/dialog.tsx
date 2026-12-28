import { type KeyboardEvent, useEffect, useRef } from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import { late } from "../host/late.ts";
import type { Client } from "../host/tab.ts";
import { NotLoaded, useLate } from "../ui/late.tsx";
import { useAnswer } from "../ui/live.ts";
import { BeforePages } from "./bar.tsx";
import { fileOf } from "./file.ts";
import { texts } from "./texts.ts";

export const lateReader = late(() => import("./reader.tsx"));

const HELD = /^(\S|Home|End)$/u;

export interface ReaderProps {
  readonly client: Client;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly onClose: () => void;
  readonly onDecide?: (() => void) | undefined;
  readonly onHold?: (draft: { holds(): boolean; mayDiscard(): Promise<boolean> }) => () => void;
}

export function Reader({ onClose, ...given }: ReaderProps) {
  const { client, library, attachment } = given;
  const dialog = useRef<HTMLDialogElement>(null);
  const early = useRef<string[] | null>([]);
  const record = useAnswer(client, { ask: "record", library, record: attachment });
  const reader = useLate(lateReader);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const title =
    (record?.kind === "attachment" && record.cells.title.text === "here"
      ? record.cells.title.value
      : null) ||
    (fileOf(record)?.filename ?? "");
  const hold = (event: KeyboardEvent) => {
    const { key, ctrlKey, metaKey, altKey, target } = event;
    const isTyped = (target as Element).closest("input, select, textarea") !== null;
    if (early.current !== null && !isTyped && !ctrlKey && !metaKey && !altKey && HELD.test(key)) {
      early.current.push(key);
      event.stopPropagation();
    }
  };

  return (
    <dialog
      ref={dialog}
      className="reader"
      aria-label={title}
      onCancel={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
        }
      }}
      onClose={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      onKeyDownCapture={hold}
    >
      {reader.at === "here" ? (
        <reader.part.Reading
          {...given}
          record={record}
          title={title}
          early={early}
          onClose={onClose}
        />
      ) : (
        <BeforePages key={reader.at} title={title} onClose={onClose}>
          {reader.at === "coming" ? (
            <p role="status">{texts.opening}</p>
          ) : (
            <NotLoaded why={reader.why} onAgain={() => void lateReader.load()} />
          )}
        </BeforePages>
      )}
    </dialog>
  );
}
