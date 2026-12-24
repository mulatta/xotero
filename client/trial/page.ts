import type { CommandId, LibraryId, RecordId, Tokens } from "../src/api/generated.ts";
import type { Base, Draft, Many, Seen } from "../src/core/command.ts";
import type { Answer, Cell, Question } from "../src/core/read.ts";
import type { AccountDir } from "../src/host/disk.ts";
import { type Client, open } from "../src/host/tab.ts";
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

function opened(): Client {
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
  state: () => ask({ ask: "state" }),
  login: (tokens: Tokens) => opened().login(tokens),
  async aside(): Promise<number> {
    const { edits } = await ask({ ask: "kept" });
    return edits.filter(({ why }) => ["400", "413", "500", "behind"].includes(why)).length;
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
