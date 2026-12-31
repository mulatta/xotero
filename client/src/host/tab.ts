import type {
  Calls,
  CommandId,
  GroupId,
  LibraryId,
  Member,
  RecordId,
  Sha256,
  Tokens,
} from "../api/generated.ts";
import type { Base, Draft, Drafted, Many } from "../core/command.ts";
import type { Life } from "../core/db.ts";
import type { Keeping } from "../core/file.ts";
import type { Quote } from "../core/quote.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import type { Answer, Question } from "../core/read.ts";
import { uuid } from "../core/ids.ts";
import type { Going } from "../core/session.ts";
import { type DeviceMs, mint, type Skew, serverTime } from "../core/time.ts";
import { firstMet } from "./builds.ts";
import type { AccountDir } from "./disk.ts";
import type {
  Around,
  Ask,
  Asks,
  At,
  Attached,
  Build,
  Carry,
  Found,
  GroupAsk,
  GroupDone,
  Kept,
  Linked,
  Message,
  Moved,
  Opened,
  Order,
  Quoted,
  Refused,
  Replies,
  Saved,
  Which,
  Word,
} from "./owner.ts";
import {
  answering,
  type Held,
  mayLeave,
  type OfPage,
  type Parting,
  pageLock,
  staying,
  type TextsOfPage,
} from "./parting.ts";
import type { Translated, Translation } from "./translation.ts";

export type {
  Attached,
  Carry,
  Found,
  GroupAsk,
  GroupDone,
  Linked,
  Moved,
  Opened,
  Quoted,
  Saved,
  Which,
} from "./owner.ts";
export type { Translated, Translation, Trouble } from "./translation.ts";

export const unset = { version: null } as Base;

export interface Live<T> {
  get(): T | undefined;
  subscribe(changed: () => void): () => void;
}

export type NotDone = Refused | "failed";

export interface Client {
  watch<Q extends Question>(question: Q, isCurrent?: boolean): Live<Answer<Q>>;
  newRecord(library: LibraryId): RecordId;
  copyRecord(
    from: LibraryId,
    to: LibraryId,
    root: RecordId,
    source: RecordId,
    generation: number,
  ): Promise<RecordId>;
  edit(library: LibraryId, drafts: Many<Draft>, settles?: readonly CommandId[]): Promise<Saved>;
  quote(library: LibraryId, quote: Quote): Promise<Quoted>;
  attach(library: LibraryId, attachment: RecordId, base: Base, file: File): Promise<Attached>;
  copy(
    from: LibraryId,
    to: LibraryId,
    drafts: Many<Draft>,
    files: readonly Omit<Carry, "upload">[],
    tops: readonly RecordId[],
  ): Promise<Moved>;
  saving<T>(work: Promise<T>): Promise<T>;
  file(which: Which, pin?: boolean): Promise<Opened>;
  link(library: LibraryId, attachment: RecordId, sha256: Sha256): Promise<Linked>;
  unpin(library: LibraryId, attachment: RecordId): Promise<NotDone | null>;
  keepAdded(wanted: Keeping): Promise<Keeping | null>;
  search(library: LibraryId, words: string): Promise<Found>;
  translate<R extends Translation>(route: R, request: Calls[R]["request"]): Promise<Translated<R>>;
  group(change: GroupAsk): Promise<GroupDone>;
  members(group: GroupId): Promise<readonly Member[] | null>;
  login(tokens: Tokens): Promise<Replies["login"]>;
  dismiss(kept: Kept): Promise<NotDone | null>;
  losses(): Promise<Parting>;
  signOut(accepted: Parting, stop?: AbortSignal): Promise<"done" | Parting>;
  typed(texts: TextsOfPage): () => void;
  ended(): Refused | null;
  staying(): Live<number>;
  close(): void;
}

const AGAIN = 1_000;
const PATIENCE = 5_000;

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
  readonly isCurrent: boolean;
  readonly changed: Set<() => void>;
  answer: Answer<Question> | undefined;
  asOf: number | null;
  asking: boolean;
  missed: boolean;
  failed: boolean;
}

interface Pending {
  readonly what: Ask["do"];
  readonly isOnce: boolean;
  send(): void;
  settle(reply: Replies[Ask["do"]]): void;
  fail(failure: Error): void;
}

const nothingLeft: StateAnswer = {
  stored: true,
  persistent: false,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
  session: "none",
  clockWrong: false,
  waiting: 0,
  undecided: 0,
  files: 0,
  saved: true,
  keeping: { added: false, changes: 0 },
  oldest: null,
  halted: [],
};

const lookAround = (): Around => ({
  visible: document.visibilityState === "visible",
  online: navigator.onLine,
  phone: matchMedia("(hover: none) and (pointer: coarse)").matches,
});

const hasTime = ({ shown, state, loading }: LibraryRow) =>
  shown || state === "lost" || (loading?.goal ?? null) !== null;

const isFull = (failure: unknown) => failure instanceof Error && failure.message === "disk full";

const random = () => crypto.getRandomValues(new Uint8Array(10));

export async function open(
  who: { account: AccountDir } | { tokens: Tokens },
  origin: string,
): Promise<Client> {
  const tab = crypto.randomUUID();
  const stores = "account" in who || who.tokens.remember;
  const name = import.meta.url;
  const now = performance.timeOrigin;
  const page = { name, began: stores ? firstMet(name, now) : now };
  const worker = new Worker(new URL("./owner.ts", import.meta.url), { type: "module" });
  const order = (given: Order) => worker.postMessage(given);
  const ready = Promise.withResolvers<Extract<Word, { is: "ready" }>>();
  const ended = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const pending = new Map<string, Pending>();
  const watched = new Set<Watched>();
  let line: { readonly channel: BroadcastChannel; readonly build: Build } | null = null;
  let life: Life | null = null;
  let heard: At = { term: 0, count: 0 };
  let over: Over | null = null;
  let stored = true;
  const saves = new Set<Promise<unknown>>();
  let calls = 0;
  let texts: TextsOfPage | null = null;
  const held = (): Held => texts?.held() ?? { open: 0, mark: 0 };
  const say = (said: OfPage) => {
    if (line !== null) {
      line.channel.postMessage({ ...said, tab, build: line.build } satisfies Message);
    }
  };
  const answers = answering(held, say);
  let isKept = false;

  const failAll = (failure: Error, ...but: Ask["do"][]) => {
    for (const { what, fail } of [...pending.values()]) {
      if (!but.includes(what)) {
        fail(failure);
      }
    }
  };
  const close = (failure: Error = new Error("the client is closed")) => {
    ready.reject(failure);
    ended.resolve();
    closed.resolve();
    failAll(failure);
    clearInterval(repeats);
    window.removeEventListener("visibilitychange", look);
    window.removeEventListener("online", look);
    window.removeEventListener("offline", look);
    window.removeEventListener("beforeunload", warn);
    line?.channel.close();
    line = null;
    order({ do: "close" });
  };
  const finish = (why: Refused, accepted?: Held | null) => {
    if (over === null) {
      over = new Over(why);
      isKept = (why === "signing out" || why === "another copy") && !mayLeave(held(), accepted);
      for (const one of watched) {
        showEnd(one, over);
      }
    }
    ended.resolve();
    if (why === "signing out" || why === "deleted by order") {
      failAll(over, "leave");
    } else if (why === "another build") {
      failAll(over, "edit", "quote", "attach", "copy", "confirm");
    } else {
      close(over);
    }
  };

  const end = (why: Going) => {
    finish(why);
    close(over ?? undefined);
  };

  const request = <D extends Ask["do"]>(
    what: D,
    asked: Asks[D],
    isOnce = false,
    stop: AbortSignal | null = null,
  ): Promise<Replies[D]> => {
    if (over !== null || line === null) {
      return Promise.reject(over ?? new Error("the client is closed"));
    }
    const { channel, build } = line;
    const id = crypto.randomUUID();
    const ask = { do: what, ...asked } as unknown as Ask;
    const send = () => {
      const message: Message = { is: "asked", id, life, ask, tab, build };
      channel.postMessage(message);
    };
    const { promise, resolve, reject } = Promise.withResolvers<Replies[D]>();
    pending.set(id, {
      what,
      isOnce,
      send,
      settle: (reply) => {
        pending.delete(id);
        if (what === "leave") {
          say({ is: "withdrawn", id });
        }
        resolve(reply as Replies[D]);
      },
      fail: (failure) => {
        pending.delete(id);
        reject(failure);
      },
    });
    stop?.addEventListener("abort", () => {
      if (over === null && pending.delete(id)) {
        say({ is: "withdrawn", id });
        reject(stop.reason);
      }
    });
    send();
    return promise;
  };
  const sendAgain = () => {
    for (const { send, isOnce } of pending.values()) {
      if (!isOnce) {
        send();
      }
    }
  };
  const unanswered = new Error("no answer");
  const giveUpOnce = () => {
    for (const { isOnce, fail } of [...pending.values()]) {
      if (isOnce) {
        fail(unanswered);
      }
    }
  };
  const repeats = setInterval(sendAgain, AGAIN);

  const show = (one: Watched, answer: Answer<Question>) => {
    const isKnown = one.question.ask !== "state" || stored || one.asOf === calls;
    one.answer = isKnown ? answer : { ...(answer as StateAnswer), saved: false };
    for (const each of one.changed) {
      each();
    }
  };
  const showEnd = (one: Watched, { why }: Over) => {
    if (one.question.ask !== "state") {
      return;
    }
    const known = one.answer as StateAnswer | undefined;
    if (why !== "another build") {
      const session = isKept ? "ended" : why === "deleted by order" ? "deleted" : "none";
      show(one, { ...(known ?? { ...nothingLeft, stored }), session });
    } else if (known !== undefined) {
      show(one, { ...known, tooOld: true });
    }
  };
  const statesShown = () => [...watched].filter(({ question }) => question.ask === "state");
  const counted = <T>(saving: Promise<T>): Promise<T> => {
    const settled = () => {
      saves.delete(saving);
      if (!stored && saves.size === 0) {
        for (const one of statesShown()) {
          void refresh(one, null);
        }
      }
    };
    saves.add(saving);
    calls += 1;
    for (const one of statesShown()) {
      if (!stored && one.answer !== undefined) {
        show(one, one.answer);
      }
    }
    saving.then(settled, settled);
    return saving;
  };
  const refresh = async (one: Watched, after: number | null): Promise<void> => {
    if (one.asking) {
      one.missed = true;
      return;
    }
    const since = one.missed || one.isCurrent ? null : after;
    const asOf = saves.size === 0 ? calls : null;
    one.asking = true;
    one.missed = false;
    try {
      const reply = await request("ask", { question: one.question, after: since });
      one.failed = false;
      one.asking = false;
      if (reply !== "same") {
        one.asOf = asOf;
        show(one, reply.answer);
      }
    } catch (failure) {
      one.asking = false;
      one.missed = true;
      if (over !== null) {
        showEnd(one, over);
      } else if (line !== null && !one.failed) {
        console.error(failure);
      }
      if (one.question.ask === "state" && one.answer !== undefined && isFull(failure)) {
        show(one, { ...(one.answer as StateAnswer), diskFull: true });
      }
      one.failed = true;
      return;
    }
    if (one.missed) {
      await refresh(one, null);
    }
  };
  const refreshAll = (after: number | null) => {
    for (const one of watched) {
      void refresh(one, after);
    }
  };
  const settled = async () => {
    if (saves.size > 0) {
      const late = new Promise((resolve) => setTimeout(resolve, PATIENCE));
      await Promise.race([Promise.allSettled(saves), late]);
    }
  };
  const look = async () => {
    const { phone, visible } = lookAround();
    if (phone && !visible) {
      await settled();
    }
    const around = lookAround();
    order({ do: "look", around });
    if (around.visible) {
      refreshAll(null);
    }
  };

  const warn = (event: Event) => {
    const isWaiting = statesShown().some(
      ({ answer }) => (answer as StateAnswer | undefined)?.saved === false,
    );
    if (saves.size > 0 || isWaiting) {
      event.preventDefault();
    }
  };

  const hear = ({ data: message }: MessageEvent<Message>) => {
    if (message.is === "owner") {
      const { term, count } = message.at;
      const isNew = term !== heard.term;
      if (isNew) {
        sendAgain();
        giveUpOnce();
      }
      if (isNew || (term === heard.term && count !== heard.count)) {
        const isNext = !isNew && count === heard.count + 1;
        heard = message.at;
        refreshAll(isNext ? count : null);
      } else {
        for (const one of watched) {
          if (one.failed) {
            void refresh(one, null);
          }
        }
      }
    } else if (message.is === "gone") {
      if (message.life === life) {
        end(message.why);
      }
    } else if (message.is === "counting") {
      void count(message.id);
    } else if (message.is === "leaving") {
      const accepted = message.texts[tab];
      partings.part(message.id, !mayLeave(held(), accepted));
      finish("signing out", accepted);
    } else if (message.is === "answered" || message.is === "refused" || message.is === "failed") {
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
        asked.fail(new Over(message.why));
      }
    }
  };
  const count = async (id: string) => {
    await texts?.save();
    answers.count(id);
  };
  const fail = (why: string) => {
    if (life === null) {
      close(new Error(why));
    }
  };

  worker.onerror = ({ message }) => fail(message);
  worker.onmessageerror = () => {
    console.error("a message of the worker cannot be read");
    fail("a message of the worker cannot be read");
  };
  worker.onmessage = ({ data: word }: MessageEvent<Word>) => {
    if (word.is === "ready") {
      ready.resolve(word);
    } else if (word.is === "failed") {
      fail(word.why);
    } else if (word.is === "old") {
      finish("another build");
    } else {
      end(word.why);
    }
  };
  window.addEventListener("visibilitychange", look);
  window.addEventListener("online", look);
  window.addEventListener("offline", look);
  window.addEventListener("beforeunload", warn);
  order({ do: "start", start: { who, origin, tab, page }, around: lookAround() });

  const found = await ready.promise;
  stored = found.stored;
  const partings = staying(found.account);
  line = { channel: new BroadcastChannel(found.channel), build: found.build };
  line.channel.onmessage = hear;
  line.channel.onmessageerror = () => console.error("a message of the owner cannot be read");
  void navigator.locks.request(pageLock(found.channel, tab), () => closed.promise);
  const login = (tokens: Tokens, isChecked: boolean) =>
    request("login", { tokens, at: Date.now() as DeviceMs, isChecked });
  const askLibraries = async () => {
    const reply = await request("ask", { question: { ask: "libraries" }, after: null });
    return (reply === "same" ? [] : reply.answer) as readonly LibraryRow[];
  };
  let rows: readonly LibraryRow[];
  try {
    if ("tokens" in who) {
      await login(who.tokens, true);
    }
    rows = await askLibraries();
  } catch (failure) {
    close();
    partings.close();
    throw failure;
  }
  if (stored) {
    void navigator.storage.persist();
  }

  const watch = <Q extends Question>(question: Q, isCurrent = false): Live<Answer<Q>> => {
    const one: Watched = {
      question,
      isCurrent,
      changed: new Set(),
      answer: undefined,
      asOf: null,
      asking: false,
      missed: false,
      failed: false,
    };
    return {
      get: () =>
        isCurrent && (one.asking || one.missed) ? undefined : (one.answer as Answer<Q> | undefined),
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
  if (!stored) {
    watch({ ask: "state" }).subscribe(() => {});
  }
  const lastEdits = new Map<LibraryId, Promise<unknown>>();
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
  const whyNot = (failure: unknown): NotDone => {
    if (failure instanceof Over) {
      return failure.why;
    }
    console.error(failure);
    return "failed";
  };

  return {
    watch,
    newRecord: (library) => mintFor<RecordId>(library),
    copyRecord: async (from, to, root, source, generation) => {
      const named = new TextEncoder().encode(
        `xotero copy\0${from}\0${to}\0${root}\0${source}\0${generation}`,
      );
      const id = new Uint8Array(await crypto.subtle.digest("SHA-256", named)).slice(0, 16);
      id[6] = ((id[6] ?? 0) & 0x0f) | 0x80;
      id[8] = ((id[8] ?? 0) & 0x3f) | 0x80;
      return uuid<RecordId>(id);
    },
    edit: (library, drafts, settles = []) => {
      const given = structuredClone({ drafts, settles });
      const saving = (lastEdits.get(library) ?? Promise.resolve()).then(async () => {
        await untilTimed(library);
        const named = given.drafts.map((draft) => ({ ...draft, id: mintFor<CommandId>(library) }));
        return request("edit", {
          library,
          drafts: named as Many<Drafted>,
          settles: given.settles,
        });
      });
      lastEdits.set(
        library,
        saving.catch(() => {}),
      );
      return counted(saving.catch(whyOver));
    },
    quote: (library, quote) => {
      const quoting = (lastEdits.get(library) ?? Promise.resolve()).then(async () => {
        await untilTimed(library);
        const [id, made] = [mintFor<CommandId>(library), mintFor<RecordId>(library)];
        return request("quote", { library, id, made, quote });
      });
      lastEdits.set(
        library,
        quoting.catch(() => {}),
      );
      return counted(quoting.catch(whyOver));
    },
    attach: (library, attachment, base, file) => {
      const attaching = (lastEdits.get(library) ?? Promise.resolve()).then(() =>
        request("attach", { library, attachment, base, file }),
      );
      return counted(attaching.catch(whyOver));
    },
    copy: (from, to, drafts, files, tops) => {
      const given = structuredClone({ drafts, files, tops });
      const copying = (lastEdits.get(to) ?? Promise.resolve()).then(async () => {
        await untilTimed(to);
        const named = given.drafts.map((draft) => ({ ...draft, id: mintFor<CommandId>(to) }));
        const carried = given.files.map((one) => ({ ...one, upload: crypto.randomUUID() }));
        const asked = {
          library: to,
          from,
          drafts: named as Many<Drafted>,
          files: carried,
          tops: given.tops,
        };
        const commands = named.map(({ id }) => id);
        for (;;) {
          const prepared = await request("copy", asked);
          if (prepared !== "prepared") {
            return prepared;
          }
          const confirmed = await request("confirm", { library: to, commands });
          if (confirmed !== "not prepared") {
            return confirmed;
          }
        }
      });
      lastEdits.set(
        to,
        copying.catch(() => {}),
      );
      return counted(copying.catch(whyOver));
    },
    saving: counted,
    file: (which, pin = false) =>
      request("file", { which, pin }).catch((failure) => ({ file: null, why: whyNot(failure) })),
    link: (library, attachment, sha256) =>
      request("link", { library, attachment, sha256 }).catch((failure) => ({
        url: null,
        why: whyNot(failure),
      })),
    unpin: (library, attachment) => request("unpin", { library, attachment }).catch(whyNot),
    keepAdded: (wanted) =>
      request("keep", wanted).catch((failure) => {
        whyNot(failure);
        return null;
      }),
    search: (library, words) =>
      request("search", { library, words }).catch((failure) => ({
        attachments: null,
        why: whyNot(failure),
      })),
    group: (change) =>
      request("group", { change }, true).catch((failure) => {
        const why = failure === unanswered ? "unanswered" : whyNot(failure);
        return { done: false, why: why === "failed" ? "unanswered" : why };
      }),
    members: (group) =>
      request("members", { group }).catch((failure) => {
        whyNot(failure);
        return null;
      }),
    translate: <R extends Translation>(route: R, asked: Calls[R]["request"]) =>
      request("translate", { route, request: asked } as Asks["translate"]).catch((failure) => ({
        answer: null,
        trouble: { why: whyNot(failure) },
      })) as Promise<Translated<R>>,
    login: (tokens) => login(tokens, false),
    dismiss: (kept) => request("dismiss", { kept }).catch(whyNot),
    losses: async () => {
      await settled();
      return request("losses", {});
    },
    signOut: async (accepted, stop) => {
      await settled();
      stop?.throwIfAborted();
      return request("leave", { accepted }, false, stop).catch((failure) => {
        if (failure instanceof Over && failure.why !== "another build") {
          return "done";
        }
        throw failure;
      });
    },
    typed: (given) => {
      texts = given;
      const stop = given.subscribe(answers.changed);
      return () => {
        stop();
        if (texts === given) {
          texts = null;
        }
      };
    },
    ended: () => over?.why ?? null,
    staying: () => partings.others,
    close: () => {
      close();
      partings.close();
    },
  };
}
