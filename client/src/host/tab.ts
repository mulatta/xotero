import type { CommandId, LibraryId, RecordId, Tokens } from "../api/generated.ts";
import type { Base, Draft, Drafted, Many } from "../core/command.ts";
import type { Life } from "../core/db.ts";
import type { Answer, LibraryRow, Question } from "../core/read.ts";
import type { Losses } from "../core/session.ts";
import { type DeviceMs, mint, type Skew, serverTime } from "../core/time.ts";
import type { AccountDir } from "./disk.ts";
import type {
  Around,
  Ask,
  Asks,
  At,
  Attached,
  Message,
  Order,
  Refused,
  Replies,
  Saved,
  Word,
} from "./owner.ts";

export type { Attached, Saved } from "./owner.ts";

export interface Live<T> {
  get(): T | undefined;
  subscribe(changed: () => void): () => void;
}

export interface Client {
  watch<Q extends Question>(question: Q): Live<Answer<Q>>;
  newRecord(library: LibraryId): RecordId;
  edit(library: LibraryId, drafts: Many<Draft>, settles?: readonly CommandId[]): Promise<Saved>;
  attach(library: LibraryId, attachment: RecordId, base: Base, file: File): Promise<Attached>;
  dismiss(kept: Losses): Promise<void>;
  losses(): Promise<Losses>;
  signOut(accepted: Losses): Promise<"done" | Losses>;
  close(): void;
}

const AGAIN = 1_000;

class Over extends Error {
  override name = "Over";
  readonly why: Refused;

  constructor(why: Refused) {
    super(why);
    this.why = why;
  }
}

interface Watched {
  readonly question: Question;
  readonly changed: Set<() => void>;
  answer: Answer<Question> | undefined;
  asking: boolean;
  missed: boolean;
}

interface Pending {
  readonly what: Ask["do"];
  send(): void;
  settle(reply: Replies[Ask["do"]]): void;
  fail(failure: Error): void;
}

const lookAround = (): Around => ({
  visible: document.visibilityState === "visible",
  online: navigator.onLine,
  phone: matchMedia("(hover: none) and (pointer: coarse)").matches,
});

const hasTime = ({ shown, state, loading }: LibraryRow) =>
  shown || state === "lost" || (loading?.goal ?? null) !== null;

const random = () => crypto.getRandomValues(new Uint8Array(10));

export async function open(
  who: { account: AccountDir } | { tokens: Tokens },
  origin: string,
): Promise<Client> {
  const tab = crypto.randomUUID();
  const build = { name: import.meta.url, began: performance.timeOrigin };
  const worker = new Worker(new URL("./owner.ts", import.meta.url), { type: "module" });
  const order = (given: Order) => worker.postMessage(given);
  const ready = Promise.withResolvers<Extract<Word, { is: "ready" }>>();
  const ended = Promise.withResolvers<void>();
  const pending = new Map<string, Pending>();
  const watched = new Set<Watched>();
  let channel: BroadcastChannel | null = null;
  let life: Life | null = null;
  let heard: At = { term: 0, count: 0 };
  let over: Over | null = null;

  const failAll = (failure: Error, but?: Ask["do"]) => {
    for (const { what, fail } of [...pending.values()]) {
      if (what !== but) {
        fail(failure);
      }
    }
  };
  const close = (failure: Error = new Error("the client is closed")) => {
    ready.reject(failure);
    ended.resolve();
    failAll(failure);
    clearInterval(repeats);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("online", look);
    window.removeEventListener("offline", look);
    channel?.close();
    channel = null;
    order({ do: "close" });
  };
  const finish = (why: Refused) => {
    if (over === null) {
      over = new Over(why);
      const last = why === "another build" ? { tooOld: true } : { session: "none" };
      for (const one of watched) {
        if (one.question.ask === "state" && one.answer !== undefined) {
          show(one, { ...one.answer, ...last } as Answer<Question>);
        }
      }
    }
    ended.resolve();
    if (why === "signing out") {
      failAll(over, "leave");
    } else {
      close(over);
    }
  };

  const request = <D extends Ask["do"]>(what: D, asked: Asks[D]): Promise<Replies[D]> => {
    if (over !== null || channel === null) {
      return Promise.reject(over ?? new Error("the client is closed"));
    }
    const line = channel;
    const id = crypto.randomUUID();
    const ask = { do: what, ...asked } as unknown as Ask;
    const send = () => {
      const message: Message = { is: "asked", id, life, ask, tab, build };
      line.postMessage(message);
    };
    const { promise, resolve, reject } = Promise.withResolvers<Replies[D]>();
    pending.set(id, {
      what,
      send,
      settle: (reply) => {
        pending.delete(id);
        resolve(reply as Replies[D]);
      },
      fail: (failure) => {
        pending.delete(id);
        reject(failure);
      },
    });
    send();
    return promise;
  };
  const sendAgain = () => {
    for (const { send } of pending.values()) {
      send();
    }
  };
  const repeats = setInterval(sendAgain, AGAIN);

  const show = (one: Watched, answer: Answer<Question>) => {
    one.answer = answer;
    for (const each of one.changed) {
      each();
    }
  };
  const refresh = async (one: Watched, after: number | null): Promise<void> => {
    if (one.asking) {
      one.missed = true;
      return;
    }
    const since = one.missed ? null : after;
    one.asking = true;
    one.missed = false;
    try {
      const reply = await request("ask", { question: one.question, after: since });
      if (reply !== "same") {
        show(one, reply.answer);
      }
    } catch (failure) {
      one.asking = false;
      one.missed = true;
      if (channel !== null && over === null) {
        console.error(failure);
      }
      return;
    }
    one.asking = false;
    if (one.missed) {
      await refresh(one, null);
    }
  };
  const refreshAll = (after: number | null) => {
    for (const one of watched) {
      void refresh(one, after);
    }
  };
  const look = () => {
    const around = lookAround();
    order({ do: "look", around });
    if (around.visible) {
      refreshAll(null);
    }
  };

  const hear = ({ data: message }: MessageEvent<Message>) => {
    if (message.is === "owner") {
      const { term, count } = message.at;
      const isNew = term > heard.term;
      if (isNew) {
        sendAgain();
      }
      if (isNew || (term === heard.term && count !== heard.count)) {
        const isNext = !isNew && count === heard.count + 1;
        heard = message.at;
        refreshAll(isNext ? count : null);
      }
    } else if (message.is === "gone") {
      if (message.life === life) {
        finish("signing out");
        close(over ?? undefined);
      }
    } else if (message.is !== "asked" && message.is !== "wanted") {
      const asked = pending.get(message.id);
      if (asked === undefined) {
        return;
      }
      if (message.is === "answered") {
        life ??= message.life;
        asked.settle(message.reply);
      } else if (message.is === "failed") {
        asked.fail(new Error(message.why));
      } else {
        finish(message.why);
      }
    }
  };
  const fail = (why: string) => {
    if (life === null) {
      close(new Error(why));
    } else {
      console.error(why);
    }
  };

  worker.onerror = ({ message }) => fail(message);
  worker.onmessage = ({ data: word }: MessageEvent<Word>) => {
    if (word.is === "ready") {
      ready.resolve(word);
    } else if (word.is === "failed") {
      fail(word.why);
    } else if (word.is === "old") {
      finish("another build");
    } else {
      finish("signing out");
      close(over ?? undefined);
    }
  };
  document.addEventListener("visibilitychange", look);
  window.addEventListener("online", look);
  window.addEventListener("offline", look);
  order({ do: "start", start: { who, origin, tab, build }, around: lookAround() });

  const { channel: name, stored } = await ready.promise;
  channel = new BroadcastChannel(name);
  channel.onmessage = hear;
  if ("tokens" in who) {
    await request("login", { tokens: who.tokens, at: Date.now() as DeviceMs });
  }
  const askLibraries = async () => {
    const reply = await request("ask", { question: { ask: "libraries" }, after: null });
    return (reply === "same" ? [] : reply.answer) as readonly LibraryRow[];
  };
  let rows = await askLibraries();
  if (stored) {
    void navigator.storage.persist();
  }

  const watch = <Q extends Question>(question: Q): Live<Answer<Q>> => {
    const one: Watched = {
      question,
      changed: new Set(),
      answer: undefined,
      asking: false,
      missed: false,
    };
    return {
      get: () => one.answer as Answer<Q> | undefined,
      subscribe: (changed) => {
        one.changed.add(changed);
        if (!watched.has(one)) {
          watched.add(one);
          void refresh(one, null);
        }
        return () => {
          one.changed.delete(changed);
          if (one.changed.size === 0) {
            watched.delete(one);
          }
        };
      },
    };
  };
  let lastEdit: Promise<unknown> = Promise.resolve();
  const libraries = watch({ ask: "libraries" });
  libraries.subscribe(() => {
    rows = libraries.get() ?? rows;
  });
  const rowOf = (library: LibraryId) => rows.find((row) => row.library === library);
  const untilTimed = async (library: LibraryId): Promise<void> => {
    if (rowOf(library) === undefined) {
      rows = await askLibraries();
    }
    const timed = Promise.withResolvers<void>();
    const look = () => {
      const row = rowOf(library);
      if (row === undefined || hasTime(row)) {
        timed.resolve();
      }
    };
    const stop = libraries.subscribe(look);
    look();
    await Promise.race([timed.promise, ended.promise]);
    stop();
  };
  const mintFor = <Id extends CommandId | RecordId>(library: LibraryId): Id => {
    const skew = rowOf(library)?.skew ?? (0 as Skew);
    return mint<Id>(serverTime(Date.now() as DeviceMs, skew), random());
  };
  const whyOver = (failure: unknown) => {
    if (failure instanceof Over) {
      return { saved: false, why: failure.why } as const;
    }
    throw failure;
  };

  return {
    watch,
    newRecord: (library) => mintFor<RecordId>(library),
    edit: (library, drafts, settles = []) => {
      const saving = lastEdit.then(async () => {
        await untilTimed(library);
        const named = drafts.map((draft) => ({ ...draft, id: mintFor<CommandId>(library) }));
        return request("edit", { library, drafts: named as Many<Drafted>, settles });
      });
      lastEdit = saving.catch(() => {});
      return saving.catch(whyOver);
    },
    attach: (library, attachment, base, file) =>
      request("attach", { library, attachment, base, file }).catch(whyOver),
    dismiss: async (kept) => {
      await request("dismiss", { kept });
    },
    losses: () => request("losses", {}),
    signOut: (accepted) =>
      request("leave", { accepted }).catch((failure) => {
        if (failure instanceof Over && failure.why !== "another build") {
          return "done";
        }
        throw failure;
      }),
    close: () => close(),
  };
}
