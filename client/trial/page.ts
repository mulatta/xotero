import type { CommandId, LibraryId, RecordId, Tokens, Sha256 } from "../src/api/generated.ts";
import type { Cell } from "../src/core/cells.ts";
import type { Base, Draft, Many, Seen } from "../src/core/command.ts";
import type { LocalUpload } from "../src/core/ids.ts";
import type { Answer, Question } from "../src/core/read.ts";
import type { AccountDir } from "../src/host/disk.ts";
import { type Attached, type Client, open } from "../src/host/tab.ts";
import { line, pdf } from "../test/pdf.ts";
import type { Dump } from "./check.ts";

export interface Read {
  cells: [name: string, cell: Cell<unknown>][];
  unset: Base;
  seen: Seen;
}

let client: Client | undefined;
let lastLeft = 0;
new BroadcastChannel("trial").onmessage = ({ data }: MessageEvent<number>) => {
  lastLeft = Math.max(lastLeft, data);
};
let visible = true;
Object.defineProperty(document, "visibilityState", {
  get: () => (visible ? "visible" : "hidden"),
});
Object.defineProperty(document, "hidden", { get: () => !visible });

export function opened(): Client {
  if (client === undefined) {
    throw new Error("the client is not open");
  }
  return client;
}

function ask<Q extends Question>(question: Q): Promise<Answer<Q>> {
  const live = opened().watch(question);
  return new Promise((done) => {
    const stop = live.subscribe(look);
    look();
    function look() {
      const answer = live.get();
      if (answer !== undefined) {
        queueMicrotask(() => stop());
        done(answer);
      }
    }
  });
}

async function digest(file: Blob): Promise<Sha256> {
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  ) as Sha256;
}

const trial = {
  async open(...how: Parameters<typeof open>): Promise<void> {
    client = await open(...how);
  },
  async read(library: LibraryId, record: RecordId): Promise<Read | null> {
    const answer = await ask({ ask: "record", library, record });
    return (
      answer && {
        cells: [
          ...Object.entries(answer.cells),
          ["trashed", answer.trashed],
          ...(answer.kind === "attachment"
            ? [["file", answer.file] as [string, Cell<unknown>]]
            : []),
          ...[...answer.tags].map(([tag, cell]): [string, Cell<unknown>] => [`tag:${tag}`, cell]),
        ],
        unset: answer.unset,
        seen: answer.seen,
      }
    );
  },
  async lists(library: LibraryId): Promise<"loaded" | "loading" | null> {
    const row = (await ask({ ask: "libraries" })).find((row) => row.library === library);
    if (row === undefined) {
      return null;
    }
    return row.shown || typeof row.loading?.goal === "number" ? "loaded" : "loading";
  },
  newRecord: (library: LibraryId) => opened().newRecord(library),
  edit: (library: LibraryId, drafts: Many<Draft>, settles: CommandId[]) =>
    opened().edit(library, drafts, settles),
  async attach(
    library: LibraryId,
    attachment: RecordId,
    base: Base,
    word: string,
    padding: number,
  ): Promise<{ answer: Attached; sha256: Sha256 }> {
    const file = new File([pdf([line(`The word is ${word}`)], { padding })], `${word}.pdf`, {
      type: "application/pdf",
    });
    const answer = await opened().attach(library, attachment, base, file);
    return { answer, sha256: await digest(file) };
  },
  async file(library: LibraryId, attachment: RecordId, pin: boolean): Promise<string> {
    const found = await opened().file({ library, attachment }, pin);
    return found.file === null ? found.why : digest(found.file);
  },
  async hasTexts(chosen: number): Promise<boolean> {
    const kept = new Set((await trial.kept()).files.map(({ upload }) => upload));
    const uploads = Array.from({ length: chosen }, (_, at) => (at + 1) as LocalUpload).filter(
      (upload) => !kept.has(upload),
    );
    const found = await Promise.all(uploads.map((upload) => opened().file({ upload }, false)));
    return found.some((one) => one.file !== null || one.why !== "no file");
  },
  state: () => ask({ ask: "state" }),
  login: (tokens: Tokens) => opened().login(tokens),
  kept: () => ask({ ask: "kept" }),
  async aside(): Promise<number> {
    const { edits, files } = await trial.kept();
    return [...edits, ...files].filter(({ why }) => /^(\d+|behind)$/.test(why)).length;
  },
  lastLeft: () => lastLeft,
  show(now: boolean): void {
    visible = now;
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  },
  dump: (account: AccountDir): Promise<Dump | null> =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./dump.ts", import.meta.url), { type: "module" });
      worker.onerror = ({ message }) => reject(new Error(message));
      worker.onmessage = ({ data }) => {
        worker.terminate();
        resolve(data);
      };
      worker.postMessage(account);
    }),
  async stored(): Promise<string[]> {
    const names = [...Object.keys(localStorage), ...(await caches.keys())];
    for await (const name of (await navigator.storage.getDirectory()).keys()) {
      names.push(name);
    }
    return [...names, ...(await indexedDB.databases()).map(({ name }) => name ?? "")];
  },
};

export type Trial = typeof trial;

declare global {
  interface Window {
    trial: Trial;
  }
}
window.trial = trial;
