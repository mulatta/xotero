import {
  type Calls,
  type CommandId,
  type GroupChange,
  type GroupId,
  type LibraryId,
  type Matches,
  type Member,
  type MemberRole,
  type RecordId,
  type Rule,
  type Sha256,
  type StoredFile,
  type Tokens,
  type UserId,
} from "../api/generated.ts";
import type { Base, Drafted, Many } from "../core/command.ts";
import type { Creation } from "../core/copy.ts";
import { copyInto, type Refusal } from "../core/copying.ts";
import {
  type Committed,
  type Db,
  type Life,
  type Look,
  type Notice,
  type Now,
  openDb,
  type Tx,
} from "../core/db.ts";
import type { Keeping } from "../core/file.ts";
import { bytes, type LocalLibrary, type LocalUpload } from "../core/ids.ts";
import {
  add,
  BrokenDraft,
  dismiss,
  type Fate,
  fatesOf,
  retryAside,
  serverBuild,
} from "../core/log.ts";
import type { Orders } from "../core/question.ts";
import { type Quote, quote, type Unmet } from "../core/quote.ts";
import { type Answer, answer, concerns, type Question } from "../core/read.ts";
import { NewerSchema, VERSION } from "../core/schema.ts";
import type { Going, Losses } from "../core/session.ts";
import type { DeviceMs } from "../core/time.ts";
import { dismissFiles, isChosen } from "../core/upload.ts";
import { project } from "../core/view.ts";
import { type AccountDir, isFull, type Place, take } from "./disk.ts";
import { localOf, openFiles } from "./file.ts";
import { openExit } from "./leave.ts";
import {
  type Asked,
  askAll,
  type Held,
  lockOf,
  nothing,
  type OfPage,
  type OfPages,
  PATIENCE,
  type Parting,
  pagesOf,
  parting,
  type Question as Counted,
  type Texts,
  textsIn,
} from "./parting.ts";
import { openRemote } from "./remote.ts";
import { openRoom } from "./room.ts";
import { accountOf, openSessions } from "./session.ts";
import { openSync } from "./sync.ts";
import type { Translated, Translation } from "./translation.ts";
import "./trusted.ts";

export interface Page {
  readonly name: string;
  readonly began: number;
}

export interface Build extends Page {
  readonly schema: number;
}

const isNewer = (one: Build, other: Build) =>
  one.schema === other.schema ? one.began > other.began : one.schema > other.schema;

export interface At {
  readonly term: number;
  readonly count: number;
}

export type Unsaved =
  | {
      readonly saved: false;
      readonly why: "disk full" | Refused;
    }
  | { readonly saved: false; readonly why: "broken"; readonly id: CommandId; readonly rule: Rule };

export type Saved = { readonly saved: true; readonly fates: readonly Fate[] } | Unsaved;

export type Quoted = Saved | { readonly saved: false; readonly why: Unmet };

export type Attached =
  | { readonly saved: true }
  | Exclude<Unsaved, { why: "broken" }>
  | { readonly saved: false; readonly why: "empty" | "too large" };

export interface Kept {
  readonly edits: readonly CommandId[];
  readonly files: readonly LocalUpload[];
}

export type Which =
  | { readonly library: LibraryId; readonly attachment: RecordId }
  | { readonly upload: LocalUpload };

export type Opened =
  | { readonly file: File; readonly sha256: Sha256 }
  | {
      readonly file: null;
      readonly why:
        | "no file"
        | "missing"
        | "denied"
        | "too old"
        | "not reached"
        | "damaged"
        | "disk full"
        | "failed"
        | Refused;
    };

type Unopened = Extract<Opened, { file: null }>["why"];

export interface Carry {
  readonly upload: string;
  readonly attachment: RecordId;
  readonly source: RecordId;
  readonly file: StoredFile;
}

export type Moved =
  | Saved
  | { readonly saved: false; readonly why: "not stored" }
  | ({ readonly saved: false } & Refusal)
  | { readonly saved: false; readonly why: Unopened; readonly source: RecordId };

export type Linked =
  | { readonly url: string }
  | {
      readonly url: null;
      readonly why:
        | "no file"
        | "missing"
        | "denied"
        | "too old"
        | "not reached"
        | "replaced"
        | "failed"
        | Refused;
    };
export type Found =
  | Matches
  | {
      readonly attachments: null;
      readonly why:
        | "denied"
        | "slow"
        | "not reached"
        | "signed out"
        | "too old"
        | "failed"
        | Refused;
    };

type OfGroup = { readonly group: GroupId; readonly version: number };

export type GroupAsk =
  | ({ readonly do: "create" } & Creation)
  | ({ readonly do: "change"; readonly change: GroupChange } & OfGroup)
  | ({ readonly do: "member"; readonly user: UserId; readonly role: MemberRole } & OfGroup)
  | ({ readonly do: "remove" | "hand over" | "leave"; readonly user: UserId } & OfGroup)
  | ({ readonly do: "delete" } & OfGroup);

export type GroupDone =
  | { readonly done: true; readonly made: LibraryId | null }
  | {
      readonly done: false;
      readonly why:
        | "signed out"
        | "too old"
        | "not reached"
        | "unanswered"
        | "denied"
        | "changed"
        | "unknown"
        | "conflict"
        | "made before"
        | "invalid"
        | "too large"
        | "failed"
        | Refused;
    };

export interface Asks {
  ask: { question: Question; after: number | null };
  edit: { library: LibraryId; drafts: Many<Drafted>; settles: readonly CommandId[] };
  quote: { library: LibraryId; id: CommandId; made: RecordId; quote: Quote };
  attach: { library: LibraryId; attachment: RecordId; base: Base; file: File };
  file: { which: Which; pin: boolean };
  link: { library: LibraryId; attachment: RecordId; sha256: Sha256 };
  unpin: { library: LibraryId; attachment: RecordId };
  search: { library: LibraryId; words: string };
  translate: { [R in Translation]: { route: R; request: Calls[R]["request"] } }[Translation];
  group: { change: GroupAsk };
  members: { group: GroupId };
  dismiss: { kept: Kept };
  losses: Record<never, never>;
  leave: { accepted: Parting };
  login: { tokens: Tokens; at: DeviceMs; isChecked: boolean };
  copy: {
    library: LibraryId;
    from: LibraryId;
    drafts: Many<Drafted>;
    files: readonly Carry[];
    tops: readonly RecordId[];
  };
  confirm: { library: LibraryId; commands: readonly CommandId[] };
  keep: Keeping;
}

export interface Replies {
  ask: { readonly answer: Answer<Question> } | "same";
  edit: Saved;
  quote: Quoted;
  attach: Attached;
  copy: Moved | "prepared";
  confirm: Moved | "not prepared";
  file: Opened;
  link: Linked;
  unpin: null;
  keep: Keeping;
  search: Found;
  translate: Translated;
  group: GroupDone;
  members: readonly Member[] | null;
  dismiss: null;
  losses: Parting;
  leave: Parting;
  login: "done" | "another account" | "disk full";
}

export type Ask = { [D in keyof Asks]: { do: D } & Asks[D] }[keyof Asks];

export type Refused = "another copy" | "another build" | Going;

export type Message = { readonly tab: string; readonly build: Build } & (
  | { readonly is: "asked"; readonly id: string; readonly life: Life | null; readonly ask: Ask }
  | {
      readonly is: "answered";
      readonly id: string;
      readonly life: Life;
      readonly reply: Replies[Ask["do"]];
    }
  | { readonly is: "refused"; readonly id: string; readonly why: Refused }
  | { readonly is: "failed"; readonly id: string; readonly why: string }
  | { readonly is: "owner"; readonly at: At }
  | { readonly is: "wanted" }
  | { readonly is: "gone"; readonly life: Life; readonly why: Going }
  | OfPages
  | OfPage
);

type Body = Message extends infer M
  ? M extends Message
    ? Omit<M, "tab" | "build">
    : never
  : never;
export type Post = (body: Body) => void;

export interface Around {
  readonly visible: boolean;
  readonly online: boolean;
  readonly phone: boolean;
}

export interface Start {
  readonly who: { readonly account: AccountDir } | { readonly tokens: Tokens };
  readonly origin: string;
  readonly tab: string;
  readonly page: Page;
}

export type Order =
  | { readonly do: "start"; readonly start: Start; readonly around: Around }
  | { readonly do: "look"; readonly around: Around }
  | { readonly do: "close" };

export type Word =
  | {
      readonly is: "ready";
      readonly account: AccountDir;
      readonly channel: string;
      readonly stored: boolean;
      readonly build: Build;
    }
  | { readonly is: "failed"; readonly why: string }
  | { readonly is: "old" }
  | { readonly is: "gone"; readonly why: Going };

export interface Port {
  onmessage: ((event: MessageEvent<Order>) => unknown) | null;
  postMessage(word: Word): void;
  close(): void;
}

const BEAT = 5_000;
const ORDER_AGAIN = 500;
const REPEATS = 60_000;
const LISTS = 4;

const text = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

export function saved(outcome: Committed<readonly Fate[]> | Unsaved): Saved {
  return "saved" in outcome ? outcome : { saved: true, fates: outcome.value };
}

function quoted(outcome: Committed<Fate | Unmet> | Unsaved): Quoted {
  if ("saved" in outcome) {
    return outcome;
  }
  const { value } = outcome;
  return typeof value === "string" ? { saved: false, why: value } : { saved: true, fates: [value] };
}

export interface Setting {
  readonly origin: string;
  readonly build: Build;
  readonly account: AccountDir;
  readonly isStored: boolean;
  readonly post: Post;
  around(): Around;
  readonly others: {
    ask(): Promise<Asked>;
    pages(): Promise<Counted<Held>>;
    end(press: string, accepted: Texts): void;
    isWithdrawn(press: string): boolean;
  };
}

export interface Owner {
  readonly hasLogin: boolean;
  readonly isFull: boolean;
  readonly ended: Promise<"released" | Going>;
  hear(message: Extract<Message, { is: "asked" }>): void;
  look(): void;
  release(): void;
  losses(): Losses;
  leave(press: string, accepted: Losses, texts: Texts): Promise<boolean>;
}

export interface Store {
  readonly db: Db;
  isDone(): boolean;
  tell(notice: Notice | null): void;
  tellState(): void;
  kept<T>(committed: Committed<T>): Committed<T>;
}

function own(place: Place, setting: Setting): Owner {
  const { origin, build, account, isStored, post, around, others } = setting;
  const db = openDb(place.driver, project);
  const stop = new AbortController();
  const quit = new AbortController();
  const isDone = () => stop.signal.aborted;

  const known = (look: Look, key: string) =>
    look.one<{ value: unknown }>("select value from meta where key = ?", key)?.value;
  const lastTerm = (look: Look) => Number(known(look, "term") ?? 0);
  const enrol = () =>
    db.change((tx) => {
      const keep = (key: string, value: string | number) =>
        tx.run(
          "insert into meta(key, value) values(?, ?) on conflict do update set value = excluded.value",
          key,
          value,
        );
      const mine = lastTerm(tx) + 1;
      keep("term", mine);
      if (known(tx, "build") !== build.name) {
        keep("build", build.name);
        retryAside(tx);
      }
      return mine;
    });
  let term = db.look(lastTerm) + Math.random();
  let isEnrolled = false;
  try {
    term = enrol().value;
    isEnrolled = true;
  } catch (failure) {
    if (!isFull(failure)) {
      throw failure;
    }
  }

  let count = 0;
  let last: Notice | null = null;
  const orders: Orders = new Map();
  let ordered = Number.NEGATIVE_INFINITY;
  let ordering = false;
  const announce = () => post({ is: "owner", at: { term, count } });
  const tell = (notice: Notice | null) => {
    if (notice !== null && !notice.state && notice.changes.size === 0) {
      return;
    }
    if (notice !== null && notice.changes.size > 0 && !ordering) {
      const wait = ordered + ORDER_AGAIN - performance.now();
      if (wait <= 0) {
        forgetOrders();
      } else {
        ordering = true;
        setTimeout(() => {
          ordering = false;
          if (!isDone()) {
            forgetOrders();
            tell(null);
          }
        }, wait);
      }
    }
    count += 1;
    last = notice;
    announce();
  };
  const forgetOrders = () => {
    orders.clear();
    ordered = performance.now();
  };

  let persistent = false;
  let online = around().online;
  let listed: DeviceMs | null = null;
  let daysLeft: number | undefined;
  const answerTo = <Q extends Question>(question: Q): Answer<Q> => {
    const now = Date.now() as DeviceMs;
    const found = {
      now,
      stored: isStored,
      persistent,
      online,
      tooOld: sessions.isTooOld,
      diskFull: room.isFull,
      stayed: exit.stayed,
      listed,
    };
    return db.look((look) => answer<Question>(look, question, orders, found)) as Answer<Q>;
  };
  const tellState = () => tell({ commit: db.commits, changes: new Map(), state: true });
  const beat = async () => {
    announce();
    void room.clean();
    const now = (await navigator.storage?.persisted?.()) ?? false;
    if (isDone()) {
      return;
    }
    try {
      if (!isEnrolled) {
        const enrolled = enrol();
        term = enrolled.value;
        isEnrolled = true;
        kept(enrolled);
      }
    } catch (failure) {
      complain(failure);
    }
    const left = answerTo({ ask: "state" }).oldest?.daysLeft;
    if (now !== persistent || left !== daysLeft) {
      persistent = now;
      daysLeft = left;
      tellState();
    }
  };
  const kept = <T>(committed: Committed<T>): Committed<T> => {
    tell(committed.notice);
    room.wrote();
    sync.wake();
    return committed;
  };

  const store: Store = { db, isDone, tell, tellState, kept };
  const room = openRoom(store, place.bytes);
  const { noteFull, complain } = room;
  const sessions = openSessions(store, {
    origin,
    account,
    stop: stop.signal,
    quit: quit.signal,
    room,
    expel: () => exit.expel(),
  });
  const sync = openSync(store, {
    line: {
      origin,
      bytes: place.bytes,
      signal: stop.signal,
      token: sessions.access,
      build: () => db.look(serverBuild),
    },
    sessions,
    complain,
    expel: () => exit.expel(),
    listed: () => {
      listed = Date.now() as DeviceMs;
      tellState();
    },
  });
  const exit = openExit(store, {
    place,
    account,
    isStored,
    stop,
    quit,
    room,
    sessions,
    others,
    post,
    storing: () => files.storing,
    stopBeat: () => clearInterval(beats),
  });
  const stored = <T>(work: (tx: Tx) => T & Now<T>): Committed<T> | Unsaved => {
    try {
      return kept(db.change(work));
    } catch (failure) {
      if (failure instanceof BrokenDraft) {
        return { saved: false, why: "broken", id: failure.id, rule: failure.rule };
      }
      if (noteFull(failure)) {
        return { saved: false, why: "disk full" };
      }
      throw failure;
    }
  };
  const copied = (
    library: LibraryId,
    drafts: Many<Drafted>,
    filed: readonly RecordId[],
    tops: readonly RecordId[],
    also: (tx: Tx, local: LocalLibrary) => void,
  ): Moved => {
    const outcome = stored((tx) => {
      const landed = copyInto(tx, library, drafts, filed, tops);
      if ("fates" in landed) {
        also(tx, localOf(tx, library));
      }
      return landed;
    });
    if ("saved" in outcome) {
      return outcome;
    }
    const { value } = outcome;
    return "fates" in value ? { saved: true, fates: value.fates } : { saved: false, ...value };
  };
  const files = openFiles(store, {
    isStored,
    bytes: place.bytes,
    stop: stop.signal,
    room,
    sessions,
    exit,
    answerTo,
    save: copied,
  });
  const remote = openRemote(store, {
    stop: stop.signal,
    sessions,
    sync,
    complain,
    isOnline: () => online,
  });

  const beats = setInterval(() => void beat().catch(complain), BEAT);
  void beat().catch(complain);

  const answered = async (
    id: string,
    ask: Ask,
    tab: string,
  ): Promise<Replies[Ask["do"]] | undefined> => {
    switch (ask.do) {
      case "ask": {
        if (last !== null && ask.after === count && !concerns(ask.question, last)) {
          return "same";
        }
        const value = answerTo(ask.question);
        for (const list of [...orders.keys()].slice(0, -LISTS)) {
          orders.delete(list);
        }
        return { answer: value };
      }
      case "edit":
        return saved(
          stored((tx) => add(tx, localOf(tx, ask.library), ask.drafts, [...ask.settles])),
        );
      case "quote":
        return quoted(stored((tx) => quote(tx, ask.library, ask.id, ask.made, ask.quote)));
      case "attach":
        return files.attached(id, ask);
      case "copy":
        return files.copied(ask);
      case "confirm": {
        const fates = db.look((look) => fatesOf(look, ask.commands));
        return fates === null ? files.confirmed(ask) : { saved: true, fates };
      }
      case "file":
        return files.opened(ask);
      case "link":
        return files.linked(ask);
      case "unpin":
        return files.unpinned(ask);
      case "keep":
        return files.keepingAdded(ask);
      case "search":
        return remote.searched(ask);
      case "translate":
        return remote.translated(ask);
      case "group":
        return remote.grouped(ask.change);
      case "members":
        return remote.members(ask);
      case "dismiss":
        kept(
          db.change((tx) => {
            dismiss(tx, ask.kept.edits);
            dismissFiles(tx, ask.kept.files);
          }),
        );
        return null;
      case "losses":
        return exit.lossesOfAll(tab);
      case "leave":
        return exit.signOut(ask.accepted, tab, id);
      case "login":
        return sessions.loggedIn(ask);
    }
  };
  const busy = new Set<string>();
  const given = new Map<string, Body>();
  const isKnown = (id: string, ask: Ask) =>
    db.look((look) =>
      ask.do === "edit" || ask.do === "quote"
        ? (ask.do === "edit" ? ask.drafts.map(({ id }) => id) : [ask.id]).every(
            (edit) => look.one("select 1 from edit where id = ?", bytes(edit)) !== undefined,
          )
        : ask.do === "attach"
          ? isChosen(look, id)
          : ask.do === "confirm" && fatesOf(look, ask.commands) !== null,
    );
  const hear = async ({ id, life, ask, tab, build: from }: Extract<Message, { is: "asked" }>) => {
    if (exit.released && exit.leaving === null) {
      return;
    }
    if (from.name !== build.name && (exit.leaving !== null || !isKnown(id, ask))) {
      post({ is: "refused", id, why: "another build" });
      return;
    }
    if (life === null ? ask.do !== "ask" && ask.do !== "login" : life !== db.life) {
      post({ is: "refused", id, why: "another copy" });
      return;
    }
    if (exit.leaving !== null) {
      if (ask.do !== "leave" && (life !== null || ask.do === "ask")) {
        post({ is: "refused", id, why: exit.leaving });
      }
      return;
    }
    const before = given.get(id);
    if (before !== undefined) {
      post(before);
      return;
    }
    if (busy.has(id)) {
      return;
    }
    busy.add(id);
    const give = (body: Body) => {
      post(body);
      if (ask.do !== "ask") {
        given.set(id, body);
        setTimeout(() => given.delete(id), REPEATS);
      }
    };
    try {
      const reply = await answered(id, ask, tab);
      if (reply !== undefined) {
        give({ is: "answered", id, life: db.life, reply });
      }
    } catch (failure) {
      if (!exit.released) {
        noteFull(failure);
        give({ is: "failed", id, why: text(failure) });
      }
    } finally {
      busy.delete(id);
    }
  };

  exit.resume();
  if (exit.leaving === null) {
    sync.wake();
    void sessions.hearOrder();
  }
  return {
    get hasLogin() {
      return sessions.hasLogin;
    },
    get isFull() {
      return room.isFull;
    },
    ended: exit.ended,
    hear: (message) => void hear(message),
    look: () => {
      if (isDone() || online === around().online) {
        return;
      }
      online = around().online;
      if (online) {
        sync.askAgain();
        sessions.hurry();
        sync.wake();
        void sessions.hearOrder();
      }
      tellState();
    },
    release: exit.release,
    losses: exit.losses,
    leave: exit.follow,
  };
}

function standIn(post: Post, build: Build): Owner {
  const ended = Promise.withResolvers<"released">();
  const release = () => ended.resolve("released");
  setTimeout(release, BEAT);
  post({ is: "owner", at: { term: Math.random(), count: 1 } });
  return {
    hasLogin: false,
    isFull: false,
    ended: ended.promise,
    hear: ({ id, life, ask, build: from }) => {
      if (from.name !== build.name) {
        return;
      }
      if (life !== null && ["edit", "quote", "attach", "copy", "confirm"].includes(ask.do)) {
        post({ is: "answered", id, life, reply: { saved: false, why: "disk full" } });
      } else if (life !== null && ask.do === "file") {
        post({ is: "answered", id, life, reply: { file: null, why: "disk full" } });
      } else {
        post({ is: "failed", id, why: "disk full" });
      }
    },
    look: () => {},
    release,
    losses: () => nothing,
    leave: async () => false,
  };
}

export function start(port: Port): void {
  let isClosed = false;
  let isStored = true;
  let around: Around = { visible: false, online: true, phone: false };
  let owner: Owner | null = null;
  let queued: AbortController | null = null;
  let looked = () => {};
  let want = () => {};
  const closing = new AbortController();
  const isAway = () => isStored && around.phone && !around.visible;
  const leaveQueue = () => {
    queued?.abort();
    queued = null;
  };
  const close = () => {
    isClosed = true;
    closing.abort();
    owner?.release();
    leaveQueue();
    looked();
  };

  const begin = async ({ who, origin, tab, page }: Start) => {
    const build: Build = { ...page, schema: VERSION };
    const account =
      "account" in who ? who.account : await accountOf(origin, who.tokens, closing.signal);
    isStored = "account" in who || who.tokens.remember;
    const channel = new BroadcastChannel(isStored ? `xotero:${account}` : lockOf(account, tab));
    const post: Post = (body) => channel.postMessage({ ...body, tab, build } as Message);
    const guest = () => (isStored ? null : owner);
    const pages = pagesOf(channel.name, post);
    const here = () => pages.count(PATIENCE / 2);
    const parted = parting(account, tab, {
      losses: () => guest()?.losses() ?? null,
      texts: async () => {
        const asked = await here();
        asked.close();
        return textsIn(asked);
      },
      leave: async (...said) => (await guest()?.leave(...said)) ?? false,
    });
    const others = {
      ask: () => askAll(pages, parted),
      pages: here,
      isWithdrawn: pages.isWithdrawn,
      end: pages.leave,
    };
    const setting = {
      origin,
      build,
      account,
      isStored,
      post,
      around: () => around,
      others,
    };
    let makes = "tokens" in who;
    let joining: string | null = null;
    const hear = ({ data: message }: MessageEvent<Message>) => {
      if (message.is === "asked" && message.tab === tab && message.ask.do === "login") {
        joining = message.id;
      } else if (message.is === "answered" && message.id === joining) {
        makes = false;
      }
      if (message.is === "counted" || message.is === "withdrawn") {
        pages.hear(message.tab, message);
      } else if (message.build.name !== build.name) {
        if (isNewer(message.build, build)) {
          port.postMessage({ is: "old" });
          close();
        } else if (message.is === "asked") {
          owner?.hear(message);
        }
      } else if (message.is === "asked") {
        owner?.hear(message);
      } else if (message.is === "wanted" && !around.visible && !owner?.isFull) {
        owner?.release();
        leaveQueue();
      } else if (message.is === "owner" && message.at.count === 0) {
        want();
      }
    };
    const hold = async () => {
      try {
        await holdOpen();
      } catch (failure) {
        if (!isFull(failure)) {
          throw failure;
        }
        console.error(failure);
        port.postMessage({ is: "failed", why: text(failure) });
        owner = standIn(post, build);
        if (isClosed || isAway()) {
          owner.release();
        }
        await owner.ended;
        owner = null;
      }
    };
    const holdOpen = async () => {
      const place = isStored ? await take(account, makes) : await take(null);
      if (place === null) {
        isClosed = true;
        port.postMessage({ is: "gone", why: "signing out" });
        return;
      }
      try {
        owner = own(place, setting);
      } catch (failure) {
        place.release();
        if (failure instanceof NewerSchema) {
          isClosed = true;
          port.postMessage({ is: "old" });
          return;
        }
        throw failure;
      }
      if (isClosed || isAway()) {
        owner.release();
      }
      const how = await owner.ended;
      await place.bytes.settled();
      makes &&= how !== "released" && !owner.hasLogin;
      owner = null;
      if (how !== "released" && !makes) {
        isClosed = true;
        port.postMessage({ is: "gone", why: how });
      }
    };

    channel.onmessage = hear;
    channel.onmessageerror = () => console.error("a message to the owner cannot be read");
    port.postMessage({ is: "ready", account, channel: channel.name, stored: isStored, build });
    want = () => {
      if (around.visible && owner === null && !isClosed) {
        post({ is: "wanted" });
      }
    };
    want();
    while (!isClosed) {
      if (isAway()) {
        await new Promise<void>((resolve) => {
          looked = resolve;
        });
        continue;
      }
      const queue = new AbortController();
      queued = queue;
      try {
        const { signal } = queue;
        await navigator.locks.request(channel.name, { signal }, async () => {
          queued = null;
          await hold();
        });
        if (!isStored) {
          break;
        }
      } catch (failure) {
        if (!queue.signal.aborted) {
          console.error(failure);
          port.postMessage({ is: "failed", why: text(failure) });
          await new Promise((resolve) => setTimeout(resolve, BEAT));
        }
      }
    }
    channel.close();
    parted.close();
    port.close();
  };

  port.onmessage = ({ data: order }) => {
    if (order.do === "close") {
      close();
      return;
    }
    around = order.around;
    if (order.do === "start") {
      begin(order.start).catch((failure) => {
        console.error(failure);
        port.postMessage({ is: "failed", why: text(failure) });
      });
      return;
    }
    if (isAway()) {
      owner?.release();
      leaveQueue();
    }
    looked();
    want();
    owner?.look();
  };
}

if ("importScripts" in globalThis) {
  start(globalThis as unknown as Port);
}
