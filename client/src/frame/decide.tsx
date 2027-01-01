import { useEffect, useMemo, useRef, useState } from "react";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { KeptEdit, KeptFile } from "../core/read/kept.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Client } from "../host/tab.ts";
import { belowRestored, notDone } from "../library/edits.ts";
import { useKeptFocus } from "../library/focus.ts";
import { NoteText, usePictures } from "../library/note-text.tsx";
import { download, plain } from "../library/plain.ts";
import { compared } from "../note/diff.ts";
import type { Pictures } from "../note/images.ts";
import { Shown } from "../note/show.tsx";
import { clean, htmlOf, plainOf } from "../note/tree.ts";
import { Button } from "../ui/button.tsx";
import { whenOf } from "../ui/format.ts";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { whyNot } from "../ui/unsaved.ts";
import {
  again,
  fileOf,
  lineOf,
  type Names,
  namedIn,
  retaken,
  waitingOn,
  waitsOnAside,
  whyOf,
} from "./kept.ts";
import { texts } from "./texts.ts";

function useNames(client: Client, library: LibraryId, edits: readonly KeptEdit[]): Names {
  const records = useMemo(() => [...new Set(edits.flatMap(namedIn))].sort(), [edits]);
  const titles = useAnswer(client, { ask: "cell", library, records, cell: "title" });
  const names = useAnswer(client, { ask: "cell", library, records, cell: "name" });
  return useMemo(() => {
    const known = new Map<RecordId, string>();
    for (const { record, kind, cell } of [...(titles ?? []), ...(names ?? [])]) {
      const isName = kind === "collection";
      const value = cell.text === "here" ? cell.value : null;
      if (typeof value === "string" && (isName || !known.has(record))) {
        known.set(record, value);
      }
    }
    return (record) => known.get(record);
  }, [titles, names]);
}

async function copy(text: string, html: string | null): Promise<boolean> {
  try {
    if (html !== null && typeof ClipboardItem !== "undefined") {
      const item = new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
    } else {
      await navigator.clipboard.writeText(text);
    }
    return true;
  } catch {
    return false;
  }
}

type Step = "first" | "sure" | "back" | "replace" | "kept";
const focused = (button: HTMLButtonElement | null) => button?.focus();

export function Decide({
  client,
  rows,
  nameOf,
  from,
}: {
  client: Client;
  rows: readonly LibraryRow[];
  nameOf: (row: LibraryRow) => string;
  from: RecordId | null | undefined;
}) {
  const place = useRef<HTMLElement>(null);
  useKeptFocus(place);
  const kept = useAnswer(client, { ask: "kept" });
  const { content, decide, sidebar } = texts;
  const { edits, files } = kept ?? { edits: [], files: [] };
  const isEmpty = edits.length + files.length === 0;
  const libraries = [...new Set([...edits, ...files].map(({ library }) => library))];
  const isRead = kept !== undefined;
  useEffect(() => {
    if (isRead && from !== undefined) {
      const first = edits.find((edit) => fileOf(edit) === from);
      (document.getElementById(`decide ${first?.id}`) ?? place.current)?.focus();
    }
  }, [isRead]);
  return (
    <section
      ref={place}
      className={isEmpty ? "empty" : "decide"}
      aria-label={sidebar.decide}
      tabIndex={-1}
    >
      {kept !== undefined && isEmpty && <p>{content.decide.none}</p>}
      {!isEmpty && (
        <>
          <p>{content.decide.some({ changes: edits.length, files: files.length })}</p>
          <p className="quiet">{content.decide.why}</p>
        </>
      )}
      {libraries.map((library) => {
        const row = rows.find((each) => each.library === library && each.state !== "lost");
        return (
          <Of
            key={library}
            client={client}
            library={library}
            row={row}
            name={row === undefined ? decide.lostLibrary : nameOf(row)}
            edits={edits.filter((edit) => edit.library === library)}
            files={files.filter((file) => file.library === library)}
          />
        );
      })}
    </section>
  );
}

function Of({
  client,
  library,
  row,
  name,
  edits,
  files,
}: {
  client: Client;
  library: LibraryId;
  row: LibraryRow | undefined;
  name: string;
  edits: readonly KeptEdit[];
  files: readonly KeptFile[];
}) {
  const names = useNames(client, library, edits);
  const titles = useAnswer(client, {
    ask: "cell",
    library,
    records: files.map(({ attachment }) => attachment),
    cell: "title",
  });
  const { decide } = texts;
  return (
    <section className="decide-library" aria-label={name}>
      <h2>{name}</h2>
      <ul className="decide-list">
        {edits.map((edit) => (
          <Edit key={edit.id} client={client} row={row} edit={edit} names={names} />
        ))}
        {files.map((file) => {
          const cell = titles?.find(({ record }) => record === file.attachment)?.cell;
          const title = cell?.text === "here" && typeof cell.value === "string" ? cell.value : "";
          const entry =
            plain(title, 80) === "" ? decide.unknownEntry : decide.entry(plain(title, 80));
          return <FileOf key={file.upload} client={client} file={file} entry={entry} />;
        })}
      </ul>
    </section>
  );
}

function Edit({
  client,
  row,
  edit,
  names,
}: {
  client: Client;
  row: LibraryRow | undefined;
  edit: KeptEdit;
  names: Names;
}) {
  const { decide } = texts;
  const [said, setSaid] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("first");
  const [isBusy, setIsBusy] = useState(false);
  const line = lineOf(edit, names);
  const mayWrite = row?.rights.records === true && row.state === "open";
  const retake = again(edit, mayWrite);
  const isAside = ["400", "413", "500", "behind", "lost"].includes(edit.why);
  const waits = edit.nowUnknown && edit.why !== "lost";
  const ids = [edit.id, ...edit.before.map(({ id }) => id)];
  const later = waitingOn(edit);
  useEffect(() => {
    if (waits) {
      setStep("first");
    }
  }, [waits]);
  useEffect(() => {
    setStep((now) => (now === "replace" ? "first" : now));
  }, [later]);
  const useMine = async () => {
    if (retake === null || isBusy || waits) {
      return;
    }
    if (later !== null && step !== "replace") {
      setStep("replace");
      return;
    }
    setStep("first");
    setIsBusy(true);
    try {
      const drafts = await retaken(retake, (record) =>
        belowRestored({ client, library: edit.library }, record),
      );
      const why = whyNot(await client.edit(edit.library, drafts, ids));
      setSaid(why === null ? null : decide.failed(why));
    } catch (failure) {
      console.error(failure);
      setSaid(decide.failed(shared.unsaved.failed));
    }
    setIsBusy(false);
  };
  const giveUp = async () => {
    if (!waits) {
      setSaid(notDone(await client.dismiss({ edits: ids, files: [] })));
    }
  };
  const copyMine = async (note = line.note?.mine) => {
    const nodes = note === undefined ? null : clean(note).nodes;
    const isCopied = await (nodes === null
      ? copy(line.mine, null)
      : copy(plainOf(nodes), htmlOf(nodes)));
    setSaid(isCopied ? decide.copied : decide.notCopied);
  };
  return (
    <li className="decide-entry">
      <h3 id={`decide ${edit.id}`} tabIndex={-1}>
        {line.what}
      </h3>
      <p className="quiet">
        {edit.wentAgain && `${decide.lostInRestore} `}
        {whyOf(edit.why)} {decide.made(whenOf(edit.made))}
      </p>
      {line.note !== null ? (
        <Sides
          client={client}
          row={row}
          library={edit.library}
          mine={line.note.mine}
          now={line.note.now}
          later={line.note.waits}
          isComing={row !== undefined && edit.nowUnknown}
          before={edit.before}
          onCopy={(text) => void copyMine(text)}
        />
      ) : (
        <dl className="decide-values">
          <dt>{decide.mine}</dt>
          <dd>
            <bdi>{line.mine}</bdi>
          </dd>
          <dt>{decide.now}</dt>
          <dd>
            {line.now === null ? (
              <span className="quiet">{decide.nowUnknown}</span>
            ) : (
              <bdi>{line.now}</bdi>
            )}
          </dd>
        </dl>
      )}
      {step === "sure" && !waits ? (
        <div className="decide-actions">
          <span>{decide.sure}</span>
          <Button variant="destructive" onClick={() => void giveUp()}>
            {decide.confirm}
          </Button>
          <Button ref={focused} variant="outline" onClick={() => setStep("back")}>
            {decide.cancel}
          </Button>
        </div>
      ) : step === "replace" && !waits && retake !== null && later !== null ? (
        <div className="decide-actions">
          <span>{decide.sureReplace}</span>
          <Button aria-disabled={isBusy} variant="destructive" onClick={() => void useMine()}>
            {decide.confirmReplace}
          </Button>
          <Button ref={focused} variant="outline" onClick={() => setStep("kept")}>
            {decide.cancel}
          </Button>
        </div>
      ) : (
        <div className="decide-actions">
          {retake !== null && !waits && (
            <Button
              ref={step === "kept" ? focused : undefined}
              aria-disabled={isBusy}
              onClick={() => void useMine()}
            >
              {decide.useMine}
            </Button>
          )}
          {!waits && waitsOnAside(edit, mayWrite) && (
            <span className="quiet">{decide.waitsAside}</span>
          )}
          {waits ? (
            <span className="quiet">{decide.waitsForNow}</span>
          ) : (
            <Button
              ref={step === "back" ? focused : undefined}
              variant="outline"
              onClick={() => setStep("sure")}
            >
              {isAside || line.now === null ? decide.giveUp : decide.useTheirs}
            </Button>
          )}
          <Button variant="ghost" onClick={() => void copyMine()}>
            {decide.copy}
          </Button>
        </div>
      )}
      {said !== null && (
        <p className="quiet" role="status">
          {said}
        </p>
      )}
    </li>
  );
}

function Sides({
  client,
  row,
  library,
  mine,
  now,
  later,
  isComing,
  before,
  onCopy,
}: {
  client: Client;
  row: LibraryRow | undefined;
  library: LibraryId;
  mine: string;
  now: string | null;
  later: string | null;
  isComing: boolean;
  before: KeptEdit["before"];
  onCopy: (text: string) => void;
}) {
  const { decide } = texts;
  const pictures = usePictures(client, library, row?.rights.readFiles === true);
  const sides = useMemo(
    () => (now === null ? null : compared(clean(mine).nodes, clean(now).nodes)),
    [mine, now],
  );
  return (
    <>
      <div className="decide-sides">
        <section aria-label={decide.mine}>
          <h4>{decide.mine}</h4>
          {sides === null ? (
            <NoteText text={mine} pictures={pictures} />
          ) : (
            <Shown nodes={sides.mine} pictures={pictures} />
          )}
        </section>
        <section aria-label={decide.now}>
          <h4>{decide.now}</h4>
          {sides === null ? (
            <p className="quiet">{isComing ? decide.nowComing : decide.nowUnknown}</p>
          ) : (
            <Shown nodes={sides.theirs} pictures={pictures} />
          )}
        </section>
      </div>
      {sides !== null && <p className="quiet">{decide[sides.state]}</p>}
      {later !== null && (
        <Earlier
          text={later}
          latest={mine}
          pictures={pictures}
          onCopy={onCopy}
          words={decide.waiting}
          isOpen
        />
      )}
      {before.map(({ id, text }) => (
        <Earlier key={id} text={text} latest={mine} pictures={pictures} onCopy={onCopy} />
      ))}
    </>
  );
}

function Earlier({
  text,
  latest,
  pictures,
  onCopy,
  words = texts.decide.earlier,
  isOpen = false,
}: {
  text: string;
  latest: string;
  pictures: Pictures;
  onCopy: (text: string) => void;
  words?: { readonly title: string; readonly copy: string };
  isOpen?: boolean;
}) {
  const { mine, hasMore } = useMemo(
    () => compared(clean(text).nodes, clean(latest).nodes),
    [text, latest],
  );
  return (
    <details className="decide-earlier" open={isOpen || hasMore}>
      <summary>{words.title}</summary>
      <Shown nodes={mine} pictures={pictures} />
      <Button variant="ghost" onClick={() => onCopy(text)}>
        {words.copy}
      </Button>
    </details>
  );
}

function FileOf({ client, file, entry }: { client: Client; file: KeptFile; entry: string }) {
  const { decide } = texts;
  const [said, setSaid] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("first");
  const name = plain(file.filename, 200);
  const save = async () => {
    const opened = await client.file({ upload: file.upload });
    if (opened.file === null) {
      setSaid(decide.noFile);
    } else {
      download(opened.file, name);
    }
  };
  const giveUp = async () =>
    setSaid(notDone(await client.dismiss({ edits: [], files: [file.upload] })));
  return (
    <li className="decide-entry">
      <h3>{decide.fileOf(name, entry)}</h3>
      <p className="quiet">{decide.fileWhy(file.why)}</p>
      {step === "sure" ? (
        <div className="decide-actions">
          <span>{decide.sureFile}</span>
          <Button variant="destructive" onClick={() => void giveUp()}>
            {decide.confirmFile}
          </Button>
          <Button ref={focused} variant="outline" onClick={() => setStep("back")}>
            {decide.cancel}
          </Button>
        </div>
      ) : (
        <div className="decide-actions">
          <Button onClick={() => void save()}>{decide.save}</Button>
          <Button
            ref={step === "back" ? focused : undefined}
            variant="outline"
            onClick={() => setStep("sure")}
          >
            {decide.giveUpFile}
          </Button>
        </div>
      )}
      {said !== null && (
        <p className="quiet" role="status">
          {said}
        </p>
      )}
    </li>
  );
}
