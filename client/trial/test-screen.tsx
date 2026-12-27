import { useEffect } from "react";
import type { LibraryId, RecordId } from "../src/api/generated.ts";
import type { Draft } from "../src/core/command.ts";
import type { ListQuestion } from "../src/core/read/list.ts";
import type { Answer } from "../src/core/read.ts";
import type { ContentProps } from "../src/frame/content.tsx";
import type { Client, Live } from "../src/host/tab.ts";
import { koreanPdf } from "../test/pdf.ts";

let shown: { client: Client; library: LibraryId } | null = null;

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

const all = (library: LibraryId): ListQuestion => ({
  ask: "list",
  library,
  scope: "all",
  tags: [],
  match: "",
  sort: "title",
  down: false,
  from: 0,
  to: 50,
});

interface Times {
  readonly total: number;
  readonly page: number;
  readonly open: number;
  readonly list: number;
}
let started: Promise<Times> | null = null;

async function timed(client: Client, library: LibraryId): Promise<Times> {
  const open = performance.now();
  const { total } = await first(client.watch(all(library)), () => true);
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return { total, page: page?.responseEnd ?? 0, open, list: performance.now() };
}

const screen = {
  times: () => started,
  library: () => shown?.library ?? null,
  state: (): Promise<Answer<{ ask: "state" }>> =>
    first(held().client.watch({ ask: "state" }), () => true),
  ended: () => held().client.ended(),
  async create(title: string) {
    const { client, library } = held();
    const item: RecordId = client.newRecord(library);
    const draft: Draft = { type: "item.create", item, values: { type: "book", title } };
    return { item, answer: await client.edit(library, [draft]) };
  },
  async list(least: number) {
    const { client, library } = held();
    const { total, rows } = await first(client.watch(all(library)), ({ total }) => total >= least);
    return { total, titles: rows.map(({ title }) => title) };
  },
  async attach(text: string) {
    const { client, library } = held();
    const attachment: RecordId = client.newRecord(library);
    const draft: Draft = {
      type: "attachment.create",
      attachment,
      parent: null,
      values: { title: text },
    };
    await client.edit(library, [draft]);
    const record = client.watch({ ask: "record", library, record: attachment });
    const { unset } = (await first(record, (answer) => answer !== null)) ?? {};
    if (unset === undefined) {
      throw new Error("the attachment is not on the device");
    }
    const file = new File([koreanPdf(text)], "paper.pdf", { type: "application/pdf" });
    return {
      attachment,
      size: file.size,
      answer: await client.attach(library, attachment, unset, file),
    };
  },
  async open(attachment: RecordId) {
    const { client, library } = held();
    const found = await client.file({ library, attachment });
    return found.file?.size ?? null;
  },
  async write(text: string) {
    const { client, library } = held();
    const note: RecordId = client.newRecord(library);
    const draft: Draft = { type: "note.create", note, parent: null, values: { text } };
    return { note, answer: await client.edit(library, [draft]) };
  },
  async putAsHtml(notes: readonly RecordId[]): Promise<string[]> {
    const { client, library } = held();
    const texts: string[] = [];
    for (const note of notes) {
      const live = client.watch({ ask: "record", library, record: note });
      const answer = await first(live, (found) => found !== null);
      const text = answer?.kind === "note" ? answer.cells.text : null;
      if (text?.text !== "here" || text.value === null) {
        throw new Error(`the note ${note} has no text`);
      }
      texts.push(text.value);
    }
    const place = document.createElement("div");
    document.body.append(place);
    const refused: string[] = [];
    for (const text of texts) {
      try {
        place.append(document.createRange().createContextualFragment(text));
      } catch (failure) {
        refused.push(String(failure));
      }
    }
    for (const link of place.querySelectorAll<HTMLElement>("a")) {
      link.click();
    }
    return refused;
  },
};

export type Screen = typeof screen;

declare global {
  interface Window {
    screenOfTrial: Screen;
    ran?: string[];
    isOffline?: boolean;
    listAtRegister?: { readonly rows: number; readonly empty: string | null };
  }
}

window.screenOfTrial = screen;

export function Content({ client, row, onListed }: ContentProps) {
  shown = { client, library: row.library };
  started ??= timed(client, row.library);
  useEffect(() => {
    if (row.shown) {
      onListed();
    }
  }, [row.shown, onListed]);
  return <p>{row.shown ? "The library is loaded" : "The library loads"}</p>;
}
