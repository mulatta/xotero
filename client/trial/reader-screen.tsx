import { useEffect, useState } from "react";
import type { LibraryId, RecordId } from "../src/api/generated.ts";
import type { Draft, Many } from "../src/core/command.ts";
import type { AnnotationRow } from "../src/core/read/annotations.ts";
import type { LibraryRow } from "../src/core/read/libraries.ts";
import type { Answer, Question } from "../src/core/read.ts";
import type { ContentProps } from "../src/frame/content.tsx";
import type { Client, Live } from "../src/host/tab.ts";
import { Reader } from "../src/reader/dialog.tsx";
import { type Large, papers } from "./papers.ts";

let shown: { client: Client; row: LibraryRow; open(attachment: RecordId | null): void } | null =
  null;

function held() {
  if (shown === null) {
    throw new Error("no library is open");
  }
  return shown;
}

function first<T>({ get, subscribe }: Live<T>, enough: (answer: T) => boolean): Promise<T> {
  return new Promise((done) => {
    const look = () => {
      const answer = get();
      if (answer !== undefined && enough(answer)) {
        queueMicrotask(() => stop());
        done(answer);
      }
    };
    const stop = subscribe(look);
    look();
  });
}
const reals = new WeakMap<Client, Pick<Client, "watch" | "file" | "edit">>();
const ask = <Q extends Question>(question: Q): Promise<Answer<Q>> => {
  const { client } = held();
  return first((reals.get(client) ?? client).watch(question), () => true);
};

const recordOf = (attachment: RecordId) => {
  const { client, row } = held();
  return first(
    client.watch({ ask: "record", library: row.library, record: attachment }),
    (answer) => answer !== null,
  );
};

type Late = "the file" | "the rights" | "a save" | "the list";
const late = new Map<Late, PromiseWithResolvers<void>>();
const told = new Set<() => void>();

const saves: number[] = [];
let room = Number.POSITIVE_INFINITY;

function slow(client: Client): void {
  if (reals.has(client)) {
    return;
  }
  const real = {
    watch: client.watch.bind(client),
    file: client.file.bind(client),
    edit: client.edit.bind(client),
  };
  reals.set(client, real);
  client.edit = async (library, drafts, settles) => {
    saves.push(drafts.length);
    await late.get("a save")?.promise;
    if (room <= 0) {
      return { saved: false, why: "disk full" };
    }
    room -= 1;
    return real.edit(library, drafts, settles);
  };
  client.watch = (question) => {
    const live = real.watch(question);
    const hold: Late | null =
      question.ask === "annotations"
        ? "the list"
        : question.ask === "libraries" && late.has("the rights")
          ? "the rights"
          : null;
    if (hold === null) {
      return live;
    }
    let before = hold === "the list" ? live.get() : undefined;
    return {
      get: () => {
        before = late.has(hold) ? before : live.get();
        return before;
      },
      subscribe: (each) => {
        told.add(each);
        const stop = live.subscribe(each);
        return () => {
          told.delete(each);
          stop();
        };
      },
    } as typeof live;
  };
  client.file = async (...asked) => {
    await late.get("the file")?.promise;
    return real.file(...asked);
  };
}

const trial = {
  hold(what: Late): void {
    late.set(what, Promise.withResolvers());
  },
  release(what: Late): void {
    late.get(what)?.resolve();
    late.delete(what);
    for (const each of told) {
      each();
    }
  },
  library: () => (shown === null ? null : held().row.library),
  isLoaded: () => shown?.row.shown === true,
  async add(name: keyof typeof papers, large?: Large): Promise<RecordId> {
    const { client, row } = held();
    const attachment: RecordId = client.newRecord(row.library);
    const values = { title: `A paper: ${name}` };
    await client.edit(row.library, [
      { type: "attachment.create", attachment, parent: null, values },
    ]);
    await trial.give(attachment, name, large);
    return attachment;
  },
  async give(attachment: RecordId, name: keyof typeof papers, large?: Large): Promise<void> {
    const { client, row } = held();
    const answer = await recordOf(attachment);
    if (answer?.file.text !== "here") {
      throw new Error("the attachment is not on the device");
    }
    const file = new File([await papers[name](large)], `${name}.pdf`, { type: "application/pdf" });
    const given = await client.attach(row.library, attachment, answer.file.base, file);
    if (!given.saved) {
      throw new Error(`the file is not stored: ${given.why}`);
    }
  },
  async isSent(attachment: RecordId): Promise<boolean> {
    const answer = await recordOf(attachment);
    return (
      answer?.device.waiting === null && answer.file.text === "here" && answer.file.value !== null
    );
  },
  async digest(attachment: RecordId): Promise<string> {
    const answer = await recordOf(attachment);
    return (answer?.file.text === "here" && answer.file.value?.sha256) || "none";
  },
  isHere: async (attachment: RecordId) => (await recordOf(attachment))?.device.here,
  isPinned: async (attachment: RecordId) => (await recordOf(attachment))?.device.pinned,
  open: (attachment: RecordId | null) => held().open(attachment),
  annotations: (attachment: RecordId): Promise<readonly AnnotationRow[]> =>
    ask({ ask: "annotations", library: held().row.library, attachment }),
  kept: async () => (await ask({ ask: "kept" })).edits,
  state: () => ask({ ask: "state" }),
  edit: (drafts: Many<Draft>, library: LibraryId = held().row.library) =>
    held().client.edit(library, drafts),
  newRecord: () => held().client.newRecord(held().row.library),
  saves: () => saves,
  fill(savesLeft: number | null): void {
    room = savesLeft ?? Number.POSITIVE_INFINITY;
  },
};

export type ReaderTrial = typeof trial;

declare global {
  interface Window {
    readerOfTrial: ReaderTrial;
  }
}

window.readerOfTrial = trial;

export function Content({ client, row, onListed }: ContentProps) {
  const [attachment, setAttachment] = useState<RecordId | null>(null);
  slow(client);
  shown = { client, row, open: setAttachment };
  useEffect(() => {
    if (row.shown) {
      onListed();
    }
  }, [row.shown, onListed]);
  return (
    <>
      <p>{row.shown ? "The library is loaded" : "The library loads"}</p>
      {attachment !== null && (
        <Reader
          key={attachment}
          client={client}
          library={row.library}
          attachment={attachment}
          onClose={() => setAttachment(null)}
        />
      )}
    </>
  );
}
