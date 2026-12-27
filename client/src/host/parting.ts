import type { Losses } from "../core/session.ts";
import type { AccountDir } from "./disk.ts";

export interface Held {
  readonly open: number;
  readonly mark: number;
}

export type Texts = Readonly<Record<string, Held | null>>;

export type Others = Readonly<Record<string, Losses>>;

export interface Parting extends Losses {
  readonly tab: string;
  readonly others: Others;
  readonly texts: Texts;
}

export interface TextsOfPage {
  save(): Promise<void>;
  held(): Held;
  subscribe(changed: () => void): () => void;
}

export const PATIENCE = 2_000;
export const nothing: Losses = { edits: [], files: [] };

const isNothing = ({ edits, files }: Losses) => edits.length + files.length === 0;

export const mayLeave = ({ open, mark }: Held, accepted: Held | null | undefined): boolean =>
  open === 0 || mark === accepted?.mark;

export const hasNew = (now: Texts, accepted: Texts): boolean =>
  Object.entries(now).some(([tab, held]) =>
    held === null ? accepted[tab] !== null : !mayLeave(held, accepted[tab]),
  );

export const lockOf = (account: AccountDir, tab: string) => `xotero:${account}:${tab}`;

const channelOf = (account: AccountDir) => `xotero:${account}:sign-out`;

export const pageLock = (channel: string, tab: string) => `page ${channel} ${tab}`;

async function tabsWith(prefix: string): Promise<string[]> {
  const { held = [] } = await navigator.locks.query();
  return held.flatMap(({ name = "" }) =>
    name.startsWith(prefix) ? [name.slice(prefix.length)] : [],
  );
}

export interface Question<T> {
  readonly id: string;
  readonly heard: ReadonlyMap<string, T>;
  readonly silent: ReadonlySet<string>;
  within(ms: number): Promise<void>;
  close(): void;
}

function questions<T>(prefix: string, own?: string) {
  const open = new Map<string, (tab: string, answer: T) => void>();
  const here = async () => (await tabsWith(prefix)).filter((tab) => tab !== own);
  const ask = async (): Promise<Question<T>> => {
    const id = crypto.randomUUID();
    const heard = new Map<string, T>();
    const silent = new Set(await here());
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => {
      if (silent.size === 0) {
        resolve();
      }
    };
    look();
    open.set(id, (tab, answer) => {
      heard.set(tab, answer);
      silent.delete(tab);
      look();
    });
    return {
      id,
      heard,
      silent,
      within: async (ms) => {
        const late = setTimeout(resolve, ms);
        await promise;
        clearTimeout(late);
        const left = silent.size > 0 ? await here() : [];
        for (const tab of silent) {
          if (!left.includes(tab)) {
            silent.delete(tab);
          }
        }
      },
      close: () => open.delete(id),
    };
  };
  const hear = (id: string, tab: string, answer: T) => open.get(id)?.(tab, answer);
  return { ask, hear };
}

const silence = ({ silent }: Question<unknown>) =>
  Object.fromEntries([...silent].map((tab) => [tab, null]));

export const textsIn = (asked: Question<Held>): Texts => ({
  ...silence(asked),
  ...Object.fromEntries(asked.heard),
});

export type OfPages =
  | { readonly is: "counting"; readonly id: string }
  | { readonly is: "leaving"; readonly id: string; readonly texts: Texts };

export type OfPage =
  | { readonly is: "counted"; readonly id: string; readonly held: Held }
  | { readonly is: "withdrawn"; readonly id: string };

export function answering(held: () => Held, say: (said: OfPage) => void) {
  const answered = new Set<string>();
  const count = (id: string) => {
    answered.add(id);
    say({ is: "counted", id, held: held() });
  };
  return {
    count,
    changed: () => {
      for (const id of [...answered]) {
        count(id);
        if (held().open > 0) {
          answered.delete(id);
        }
      }
    },
  };
}

export function pagesOf(channel: string, say: (said: OfPages) => void) {
  const counts = questions<Held>(pageLock(channel, ""));
  const count = async (patience = PATIENCE): Promise<Question<Held>> => {
    const asked = await counts.ask();
    say({ is: "counting", id: asked.id });
    await asked.within(patience);
    return asked;
  };
  const leave = (id: string, texts: Texts) => say({ is: "leaving", id, texts });
  const withdrawn = new Set<string>();
  const hear = (tab: string, said: OfPage) => {
    if (said.is === "counted") {
      counts.hear(said.id, tab, said.held);
    } else {
      withdrawn.add(said.id);
    }
  };
  return { count, leave, hear, isWithdrawn: (press: string) => withdrawn.has(press) };
}

type Said =
  | { readonly is: "asking"; readonly id: string }
  | {
      readonly is: "loses";
      readonly id: string;
      readonly tab: string;
      readonly losses: Losses;
      readonly texts: Texts;
    }
  | {
      readonly is: "leaving";
      readonly id: string;
      readonly losses: Others;
      readonly texts: Texts;
    }
  | { readonly is: "stays"; readonly id: string };

export function staying(account: AccountDir) {
  const channel = new BroadcastChannel(channelOf(account));
  const said: string[] = [];
  const changed = new Set<() => void>();
  let left: string | null = null;
  const tell = () => {
    for (const each of changed) {
      each();
    }
  };
  channel.onmessage = ({ data }: MessageEvent<Said>) => {
    if (data.is === "stays") {
      said.push(data.id);
      tell();
    }
  };
  return {
    part: (id: string, stays: boolean) => {
      if (stays) {
        channel.postMessage({ is: "stays", id } satisfies Said);
      } else {
        left = id;
        tell();
      }
    },
    others: {
      get: () => said.filter((id) => id === left).length,
      subscribe: (each: () => void) => {
        changed.add(each);
        return () => changed.delete(each);
      },
    },
    close: () => channel.close(),
  };
}

interface Peers {
  readonly others: Others;
  readonly texts: Texts;
}

export function parting(
  account: AccountDir,
  tab: string,
  own: {
    losses(): Losses | null;
    texts(): Promise<Texts>;
    leave(id: string, accepted: Losses, texts: Texts): Promise<boolean>;
  },
) {
  const channel = new BroadcastChannel(channelOf(account));
  const asking = questions<Peers>(lockOf(account, ""), tab);
  const say = (said: Said) => channel.postMessage(said);
  const answer = async (id: string) => {
    if (own.losses() === null) {
      return;
    }
    const texts = await own.texts();
    const losses = own.losses();
    if (losses !== null) {
      say({ is: "loses", id, tab, losses, texts });
    }
  };
  const part = async (id: string, accepted: Losses, texts: Texts) => {
    if (await own.leave(id, accepted, texts)) {
      say({ is: "stays", id });
    }
  };
  channel.onmessage = ({ data: said }: MessageEvent<Said>) => {
    if (said.is === "loses") {
      const others = isNothing(said.losses) ? {} : { [said.tab]: said.losses };
      asking.hear(said.id, said.tab, { others, texts: said.texts });
    } else if (said.is === "leaving") {
      void part(said.id, said.losses[tab] ?? nothing, said.texts);
    } else if (said.is === "asking") {
      void answer(said.id);
    }
  };
  const ask = async (): Promise<Peers> => {
    const asked = await asking.ask();
    if (asked.silent.size > 0) {
      say({ is: "asking", id: asked.id });
      await asked.within(PATIENCE);
    }
    asked.close();
    const answers = [...asked.heard.values()];
    return {
      others: Object.assign({}, ...answers.map(({ others }) => others)),
      texts: Object.assign(silence(asked), ...answers.map(({ texts }) => texts)),
    };
  };
  const leave = (id: string, losses: Others, texts: Texts) =>
    say({ is: "leaving", id, losses, texts });
  return { ask, leave, close: () => channel.close() };
}

export interface Asked {
  readonly others: Others;
  texts(): Texts;
  leave(id: string, accepted: Others): void;
  close(): void;
}

export async function askAll(
  pages: ReturnType<typeof pagesOf>,
  parted: ReturnType<typeof parting>,
): Promise<Asked> {
  const [peers, mine] = await Promise.all([parted.ask(), pages.count()]);
  const texts = () => ({ ...peers.texts, ...textsIn(mine) });
  return {
    others: peers.others,
    texts,
    leave: (id, accepted) => {
      const now = texts();
      pages.leave(id, now);
      parted.leave(id, accepted, now);
    },
    close: mine.close,
  };
}
