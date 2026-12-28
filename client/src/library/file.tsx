import { useEffect, useId, useState } from "react";
import type { RecordId } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import type { Opened } from "../host/tab.ts";
import { Reader } from "../reader/dialog.tsx";
import { fileOf } from "../reader/file.ts";
import { sizeOf } from "../ui/format.ts";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { ask } from "./ask.ts";
import { type Desk, useDesk } from "./desk.ts";
import { attachFile, notDone, store } from "./edits.ts";
import { About, Field } from "./field.tsx";
import { download, plain } from "./plain.ts";
import { AddFiles, isTrue, OpenAddress, type Shown, textOf } from "./shown.tsx";
import { texts } from "./texts.ts";

type Attachment = Shown<"attachment">;

export type Where = "here" | "pinned" | "waits" | "away" | "none";

export function whereOf({ device, file }: Pick<Attachment, "device" | "file">): Where {
  if (device.waiting !== null) {
    return "waits";
  }
  if (file.text !== "here" || file.value === null) {
    return "none";
  }
  return device.here ? (device.pinned ? "pinned" : "here") : "away";
}

function whyClosed(opened: Opened): string | null {
  if (opened.file !== null) {
    return null;
  }
  const known: Readonly<Record<string, string>> = shared.notOpened;
  return opened.why === "not reached"
    ? texts.file.notReached
    : (known[opened.why] ?? shared.notOpened.over);
}

export const PDF = "application/pdf";

export async function paperOf(
  { client, row }: Pick<Desk, "client" | "row">,
  answer: RecordAnswer,
): Promise<RecordId | null> {
  const files =
    answer.kind === "item"
      ? answer.children.filter(({ kind }) => kind === "attachment")
      : answer.kind === "attachment"
        ? [answer]
        : [];
  for (const { record } of row.rights.readFiles ? files : []) {
    const file = await ask(client, { ask: "record", library: row.library, record });
    const isBelow =
      file?.parent.text === "here" && file.parent.value === answer.record && !isTrue(file.trashed);
    if ((record === answer.record || isBelow) && fileOf(file)?.content_type === PDF) {
      return record;
    }
  }
  return null;
}

export const reading = (attachment: RecordId, opener: HTMLElement | null, onClose: () => void) => (
  <Reading key={attachment} attachment={attachment} opener={opener} onClose={onClose} />
);

function Reading({
  attachment,
  opener,
  onClose,
}: {
  attachment: RecordId;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const { client, row, toList, decide, hold } = useDesk();
  useEffect(
    () => () => {
      if (opener?.isConnected) {
        opener.focus();
      } else {
        toList();
      }
    },
    [],
  );
  return (
    <Reader
      client={client}
      library={row.library}
      attachment={attachment}
      onClose={onClose}
      onDecide={() => decide(attachment)}
      onHold={hold}
    />
  );
}

function Bytes({ answer, title }: { answer: Attachment; title: string }) {
  const { client, row, read } = useDesk();
  const { file: said } = texts;
  const [why, setWhy] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const { record: attachment, device, file } = answer;
  const at = { library: row.library, attachment };
  const where = whereOf(answer);
  const stored = fileOf(answer);
  const fetch = async (isPin: boolean) => {
    if (isBusy) {
      return;
    }
    setIsBusy(true);
    setWhy(null);
    const opened = await client.file(at, isPin);
    setWhy(whyClosed(opened));
    if (opened.file !== null && !isPin) {
      download(opened.file, stored?.filename ?? opened.file.name);
    }
    setIsBusy(false);
  };
  const unpin = async () => setWhy(notDone(await client.unpin(at.library, attachment)));
  const canPin = where !== "none" && where !== "waits";
  return (
    <>
      <span className={`where where-${where}`} role="status">
        {isBusy ? said.opening : said[where]}
      </span>
      {row.rights.readFiles && stored !== null && (
        <span className="file-actions">
          {stored.content_type === PDF && (
            <button
              type="button"
              className="text-button"
              aria-label={said.openOf(title)}
              onClick={({ currentTarget }) => read(attachment, currentTarget)}
            >
              {said.open}
            </button>
          )}
          <button
            type="button"
            className="text-button"
            aria-disabled={isBusy}
            aria-label={said.downloadOf(title)}
            onClick={() => void fetch(false)}
          >
            {said.download}
          </button>
          {canPin && (
            <button
              type="button"
              className="text-button"
              aria-disabled={isBusy}
              aria-label={device.pinned ? said.unpinOf(title) : said.pinOf(title)}
              onClick={() => void (device.pinned ? unpin() : fetch(true))}
            >
              {device.pinned ? said.unpin : said.pin}
            </button>
          )}
        </span>
      )}
      {why !== null && (
        <p className="why" role="alert">
          {why}
        </p>
      )}
      <About cell={file} />
    </>
  );
}

const isLink = ({ cells, file, device }: Attachment) =>
  textOf(cells.url) !== "" && device.waiting === null && (file.text !== "here" || !file.value);

export function FileRow({ record, title }: { record: RecordId; title: string }) {
  const { client, row } = useDesk();
  const answer = useAnswer(client, { ask: "record", library: row.library, record });
  if (answer?.kind !== "attachment") {
    return null;
  }
  return (
    <div className="child-file">
      {isLink(answer) ? (
        <OpenAddress address={textOf(answer.cells.url)} />
      ) : (
        <Bytes answer={answer} title={title} />
      )}
    </div>
  );
}

export function FilePart({ answer, isReadOnly }: { answer: Attachment; isReadOnly: boolean }) {
  const { client, row, say } = useDesk();
  const at = { client, library: row.library };
  const heading = useId();
  const { record: attachment, cells, file, unset } = answer;
  const stored = fileOf(answer);
  const field = (name: "title" | "url" | "accessed") => (
    <Field
      id={`${attachment} ${name}`}
      label={shared.fields[name]}
      cell={cells[name]}
      isReadOnly={isReadOnly}
      store={(value, base) =>
        store(at, { type: "attachment.set", attachment, field: name, value, base })
      }
      after={name === "url" && <OpenAddress address={textOf(cells.url)} />}
    />
  );
  return (
    <>
      <div className="fields">
        {field("title")}
        {field("url")}
        {field("accessed")}
      </div>
      {!isLink(answer) && (
        <section className="part" aria-labelledby={heading}>
          <h3 id={heading}>{texts.file.title}</h3>
          {stored !== null && (
            <p className="file-name">
              <bdi>{plain(stored.filename, 1_024)}</bdi> <span>{sizeOf(stored.size)}</span>
            </p>
          )}
          <Bytes answer={answer} title={plain(textOf(cells.title)) || texts.list.untitled} />
          {stored === null && !isReadOnly && row.rights.files && (
            <AddFiles
              label={texts.file.choose}
              isOne
              onFiles={async ([chosen]) => {
                const base = file.text === "here" ? file.base : unset;
                say(chosen ? await attachFile(at, attachment, base, chosen) : null);
              }}
            />
          )}
        </section>
      )}
    </>
  );
}
