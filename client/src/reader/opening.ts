import { useCallback, useEffect, useState } from "react";
import type { LibraryId, RecordId, StoredFile } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import { type Book, type BookSource, NoAnswer, openBook, type Why } from "../host/book.ts";
import type { Client, Opened } from "../host/tab.ts";

const WHOLE = 8 * 1024 * 1024;

const AGAIN = 5_000;

type NoFile = Extract<Opened, { file: null }>["why"] | "replaced";

export type Opening =
  | { readonly at: "opening"; readonly isStuck: boolean }
  | { readonly at: "locked"; readonly file: StoredFile; readonly isWrong: boolean }
  | { readonly at: "failed"; readonly why: Why | NoFile }
  | {
      readonly at: "open";
      readonly book: Book;
      readonly file: StoredFile;
      readonly isRemote: boolean;
    };

export function fileOf(answer: RecordAnswer | null | undefined): StoredFile | null {
  const attached = answer?.file.text === "here" ? answer.file.value : null;
  return answer?.device.waiting ?? attached;
}

interface Asked {
  readonly client: Client;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly record: RecordAnswer | null | undefined;
}

async function sourceOf(
  { client, library, attachment }: Asked,
  { sha256, size }: StoredFile,
  isHere: boolean,
): Promise<BookSource | NoFile> {
  if (!isHere && size > WHOLE) {
    return { size, link: () => client.link(library, attachment, sha256) };
  }
  const opened = await client.file({ library, attachment });
  if (opened.file === null) {
    return opened.why;
  }
  return opened.sha256 === sha256 ? { file: opened.file } : "replaced";
}

export function useOpening(asked: Asked) {
  const { client, library, attachment, record } = asked;
  const [opening, setOpening] = useState<Opening>({ at: "opening", isStuck: false });
  const [attempt, setAttempt] = useState<{ readonly n: number; readonly password?: string }>({
    n: 0,
  });
  const wanted = fileOf(record);
  const isKnown = record !== undefined;
  const digest = wanted?.sha256 ?? null;

  useEffect(() => {
    if (!isKnown || opening.at === "open") {
      return;
    }
    if (wanted === null) {
      setOpening({ at: "failed", why: "no file" });
      return;
    }
    let isWanted = true;
    const stop = new AbortController();
    let book: Book | null = null;
    const isHere = record?.device.here === true || record?.device.waiting !== null;
    const open = async (): Promise<Opening> => {
      const source = await sourceOf({ client, library, attachment, record }, wanted, isHere);
      if (typeof source === "string") {
        return { at: "failed", why: source };
      }
      book = await openBook(source, {
        password: attempt.password,
        signal: stop.signal,
        onStuck: (isStuck) => {
          if (isWanted && book === null) {
            setOpening({ at: "opening", isStuck });
          }
        },
      });
      return { at: "open", book, file: wanted, isRemote: !("file" in source) };
    };
    void open()
      .catch((failure): Opening => {
        if (!(failure instanceof NoAnswer)) {
          console.error(failure);
        }
        const why = failure instanceof NoAnswer ? failure.why : "failed";
        return why === "locked"
          ? { at: "locked", file: wanted, isWrong: attempt.password !== undefined }
          : { at: "failed", why };
      })
      .then((next) => {
        if (isWanted) {
          setOpening(next);
        } else {
          book?.close();
        }
      });
    return () => {
      isWanted = false;
      stop.abort();
    };
  }, [client, library, attachment, isKnown, digest, attempt]);

  const book = opening.at === "open" ? opening.book : null;
  useEffect(() => () => book?.close(), [book]);

  useEffect(() => {
    if (opening.at !== "failed" || opening.why !== "not reached") {
      return;
    }
    const timer = setTimeout(() => setAttempt(({ n }) => ({ n: n + 1 })), AGAIN);
    return () => clearTimeout(timer);
  }, [opening]);

  const again = useCallback((password?: string) => {
    setOpening({ at: "opening", isStuck: false });
    setAttempt(({ n }) => ({ n: n + 1, ...(password === undefined ? {} : { password }) }));
  }, []);
  return { opening, again, wanted };
}
