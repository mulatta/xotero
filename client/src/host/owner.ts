import { call, type Result, type Server } from "../api/call.ts";
import {
  type AccessToken,
  type Calls,
  type CommandId,
  type CreatedGroup,
  type GroupChange,
  type GroupId,
  type LibraryId,
  limits,
  type Matches,
  type MemberRole,
  type RecordId,
  type RefreshToken,
  type Rule,
  type Sha256,
  type StoredFile,
  type Tokens,
  type UserId,
} from "../api/generated.ts";
import type { Base, Drafted, Many } from "../core/command.ts";
import { sweep } from "../core/copy.ts";
import { type Committed, type Life, type Look, type Notice, openDb } from "../core/db.ts";
import {
  findUnneeded,
  forget,
  isHere,
  oldestOpened,
  type StoredBytes,
  unpin,
  use,
} from "../core/file.ts";
import {
  bytes,
  type LocalLibrary,
  type LocalUpload,
  localLibrary,
  localRecord,
} from "../core/ids.ts";
import { add, BrokenDraft, dismiss, type Fate, retryAside } from "../core/log.ts";
import { type Answer, answer, concerns, type Orders, type Question } from "../core/read.ts";
import { NewerSchema, VERSION } from "../core/schema.ts";
import {
  after401,
  earlier,
  type Going,
  going,
  hasMore,
  keepSession,
  type Losses,
  leave,
  losses,
  noOrder,
  type Session,
  session,
  takePlace,
  unasked,
  unheard,
} from "../core/session.ts";
import {
  type Call,
  type Exchange,
  fresh,
  type Lane,
  lanes,
  learn,
  type Memory,
  next,
  type Signal,
  type Step,
} from "../core/sync.ts";
import type { DeviceMs, Moment, SteadyMs } from "../core/time.ts";
import { choose, chosenFile, dismissFiles, isChosen } from "../core/upload.ts";
import { project } from "../core/view.ts";
import {
  type AccountDir,
  type Bytes,
  erase,
  isFull,
  OtherBytes,
  type Place,
  take,
} from "./disk.ts";
import { lockOf, nothing, type Others, type Parting, parting } from "./parting.ts";
import { NotRead, textOf } from "./text.ts";
import { type Translated, type Translation, troubleOf } from "./translation.ts";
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

export type Attached =
  | { readonly saved: true }
  | Exclude<Unsaved, { why: "broken" }>
  | { readonly saved: false; readonly why: "empty" | "too large" };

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
        | "not reached"
        | "damaged"
        | "disk full"
        | "failed"
        | Refused;
    };

export type Linked =
  | { readonly url: string }
  | {
      readonly url: null;
      readonly why:
        | "no file"
        | "missing"
        | "denied"
        | "not reached"
        | "replaced"
        | "failed"
        | Refused;
    };
export type Found =
  | Matches
  | {
      readonly attachments: null;
      readonly why: "denied" | "slow" | "not reached" | "signed out" | "failed" | Refused;
    };

type OfGroup = { readonly group: GroupId; readonly version: number };

export type GroupAsk =
  | { readonly do: "create"; readonly name: string }
  | ({ readonly do: "change"; readonly change: GroupChange } & OfGroup)
  | ({ readonly do: "member"; readonly user: UserId; readonly role: MemberRole } & OfGroup)
  | ({ readonly do: "remove" | "hand over"; readonly user: UserId } & OfGroup)
  | ({ readonly do: "delete" } & OfGroup);

export type GroupDone =
  | { readonly done: true; readonly made: LibraryId | null }
  | {
      readonly done: false;
      readonly why:
        | "signed out"
        | "not reached"
        | "unanswered"
        | "denied"
        | "changed"
        | "unknown"
        | "conflict"
        | "invalid"
        | "too large"
        | "failed"
        | Refused;
    };

export interface Asks {
  ask: { question: Question; after: number | null };
  edit: { library: LibraryId; drafts: Many<Drafted>; settles: readonly CommandId[] };
  attach: { library: LibraryId; attachment: RecordId; base: Base; file: File };
  file: { which: Which; pin: boolean };
  link: { library: LibraryId; attachment: RecordId; sha256: Sha256 };
  unpin: { library: LibraryId; attachment: RecordId };
  search: { library: LibraryId; words: string };
  translate: { [R in Translation]: { route: R; request: Calls[R]["request"] } }[Translation];
  group: { change: GroupAsk };
  dismiss: { kept: Losses };
  losses: Record<never, never>;
  leave: { accepted: Parting };
  login: { tokens: Tokens; at: DeviceMs; isChecked: boolean };
}

export interface Replies {
  ask: { readonly answer: Answer<Question> } | "same";
  edit: Saved;
  attach: Attached;
  file: Opened;
  link: Linked;
  unpin: null;
  search: Found;
  translate: Translated;
  group: GroupDone;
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
);

type Body = Message extends infer M
  ? M extends Message
    ? Omit<M, "tab" | "build">
    : never
  : never;
type Post = (body: Body) => void;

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
const LISTS = 4;
const SLICE = 100;
const RETRY = 60_000;
const LOGOUT = 5_000;
const ORDER = 3_600_000;
const ANSWER = 300_000;
const SOON = 30_000;
const LISTED = 5_000;
const PARTING = 5_000;
const LONGEST = 2_147_483_647;
const none: Session = { state: "none" };

const text = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

const moment = (): Moment => ({
  device: Date.now() as DeviceMs,
  steady: performance.now() as SteadyMs,
  chance: Math.random(),
  random: crypto.getRandomValues(new Uint8Array(10)),
});

const waitAfter = (misses: number) => Math.min(1_000 * 2 ** misses, RETRY) * (1 + Math.random());

type GroupRoute =
  | "createGroup"
  | "changeGroup"
  | "setMember"
  | "removeMember"
  | "handOver"
  | "deleteGroup";

const groupRefusals: Partial<Record<number, Extract<GroupDone, { done: false }>["why"]>> = {
  400: "invalid",
  401: "signed out",
  403: "denied",
  404: "unknown",
  409: "conflict",
  412: "changed",
  413: "invalid",
  428: "invalid",
  507: "too large",
};

const soon = (stop: AbortSignal) => AbortSignal.any([stop, AbortSignal.timeout(SOON)]);

const sessionOf = (tokens: Tokens, at: number) =>
  ({
    state: "live",
    access: tokens.accessToken,
    refresh: tokens.refreshToken,
    until: (at + tokens.accessTokenExpiresIn * 1000) as DeviceMs,
  }) satisfies Session;

function localOf(look: Look, library: LibraryId): LocalLibrary {
  const local = localLibrary(look, library);
  if (local === undefined) {
    throw new Error(`the library ${library} is not on this device`);
  }
  return local;
}

export function saved(outcome: Committed<readonly Fate[]> | Unsaved): Saved {
  return "saved" in outcome ? outcome : { saved: true, fates: outcome.value };
}

type Reply<To extends Exchange["to"]> = Extract<Exchange, { to: To }>["reply"];

function untilStill(signal: AbortSignal) {
  const still = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => still.abort(), ANSWER);
  };
  moved();
  return {
    signal: AbortSignal.any([signal, still.signal]),
    moved,
    end: () => clearTimeout(timer),
  };
}

async function post(
  { form, sha256 }: Extract<Call, { route: "bucket" }>,
  bytes: Bytes,
  stop: AbortSignal,
): Promise<Reply<"bucket">> {
  const file = await bytes.get(sha256);
  if (file === null) {
    return { kind: "no bytes" };
  }
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) {
    body.append(name, value);
  }
  body.append("file", file);
  const { signal, moved, end } = untilStill(stop);
  let isTooSlow = false;
  const request = new XMLHttpRequest();
  const last = setTimeout(() => {
    isTooSlow = true;
    request.abort();
  }, limits.uploadMillis);
  const status = await new Promise<number>((resolve) => {
    request.upload.onprogress = moved;
    request.onloadend = () => resolve(request.status);
    signal.addEventListener("abort", () => {
      request.abort();
      resolve(0);
    });
    request.open("POST", form.url);
    request.send(body);
  });
  end();
  clearTimeout(last);
  if (status === 0) {
    return { kind: isTooSlow ? "too slow" : "unanswered" };
  }
  return status < 300
    ? { kind: "posted" }
    : { kind: "refused", status, problem: null, retryAfter: null };
}

async function read(
  { sha256 }: Extract<Call, { route: "readText" }>,
  bytes: Bytes,
  signal: AbortSignal,
): Promise<Reply<"readText">> {
  const file = await bytes.get(sha256);
  try {
    return { kind: "read", text: file && (await textOf(file, signal)) };
  } catch (failure) {
    if (!signal.aborted) {
      console.warn(failure);
    }
    return { kind: failure instanceof NotRead ? "unread" : "not started" };
  }
}

function replyOf<A>(result: Result<A>) {
  if (result.ok) {
    return { kind: "answer", answer: result.answer, date: result.headers.get("Date") } as const;
  }
  if (result.failure.kind === "refused") {
    const { status, problem, retryAfter } = result.failure;
    return { kind: "refused", status, problem, retryAfter } as const;
  }
  return { kind: "unanswered" } as const;
}

export interface Line {
  readonly origin: string;
  readonly bytes: Bytes;
  readonly signal: AbortSignal;
  token(): AccessToken | null;
}

export function send(
  step: Committed<Step>,
  line: Line,
): Promise<Exchange> | { wait: number | null } {
  if ("wait" in step.value) {
    return step.value;
  }
  const { call: asked } = step.value;
  let from = performance.now();
  const exchange = (reply: unknown) => {
    const received = Date.now();
    const sent = received - (performance.now() - from);
    return { to: asked.route, call: asked, reply, sent, received } as Exchange;
  };
  if (asked.route === "bucket") {
    return post(asked, line.bytes, line.signal).then(exchange);
  }
  if (asked.route === "readText") {
    return read(asked, line.bytes, line.signal).then(exchange);
  }
  const signal = AbortSignal.any([line.signal, AbortSignal.timeout(ANSWER)]);
  const ask = async (): Promise<Exchange> => {
    const token = line.token();
    from = performance.now();
    const server: Server = { origin: line.origin, token };
    const request = asked.request as Calls[typeof asked.route]["request"];
    const reply = replyOf(await call(server, asked.route, request, signal));
    const newer = line.token() !== null && line.token() !== token;
    if (reply.kind === "refused" && reply.status === 401 && reply.problem === null && newer) {
      return ask();
    }
    return exchange(reply);
  };
  return ask();
}

interface Setting {
  readonly origin: string;
  readonly build: Build;
  readonly account: AccountDir;
  readonly isStored: boolean;
  readonly post: Post;
  around(): Around;
  readonly others: { ask(): Promise<Others>; leave(accepted: Others): void };
}

export interface Owner {
  readonly hasLogin: boolean;
  readonly isFull: boolean;
  readonly ended: Promise<"released" | Going>;
  hear(message: Extract<Message, { is: "asked" }>): void;
  look(): void;
  release(): void;
  losses(): Losses;
  leave(accepted: Losses): void;
}

interface Track {
  readonly lane: Lane;
  memory: Memory;
  busy: boolean;
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function own(place: Place, setting: Setting): Owner {
  const { origin, build, account, isStored, post, around, others } = setting;
  const db = openDb(place.driver, project);
  const stop = new AbortController();
  const quit = new AbortController();
  const ended = Promise.withResolvers<"released" | Going>();
  const isDone = () => stop.signal.aborted;
  let leaving: Going | null = null;
  let released = false;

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
  let tooOld = false;
  let diskFull = false;
  let daysLeft: number | undefined;
  const answerTo = <Q extends Question>(question: Q): Answer<Q> => {
    const now = Date.now() as DeviceMs;
    const found = { now, stored: isStored, persistent, online, tooOld, diskFull };
    return db.look((look) => answer<Question>(look, question, orders, found)) as Answer<Q>;
  };
  const tellState = () => tell({ commit: db.commits, changes: new Map(), state: true });
  const beat = async () => {
    announce();
    void clean();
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
    if (diskFull) {
      diskFull = false;
      tellState();
    }
    wake();
    return committed;
  };
  const noteFull = (failure: unknown) => {
    if (!isFull(failure)) {
      return false;
    }
    if (!diskFull) {
      diskFull = true;
      tellState();
    }
    return true;
  };

  const complain = (failure: unknown) => {
    if (!noteFull(failure)) {
      console.error(failure);
    }
  };

  let writers = 0;
  let cleaning: Promise<void> | null = null;
  let hasStrays = true;
  const clean = async () => {
    if (writers > 0 || cleaning !== null || isDone()) {
      return;
    }
    cleaning = dropUnneeded().catch(complain);
    await cleaning;
    cleaning = null;
  };
  const dropUnneeded = async () => {
    const names = hasStrays ? await place.bytes.names() : [];
    if (isDone()) {
      return;
    }
    const unneeded = db.change((tx) => findUnneeded(tx)).value;
    const strays = db.look((look) => names.filter((name) => !isHere(look, name)));
    for (const sha256 of new Set([...unneeded, ...strays])) {
      if (isDone()) {
        return;
      }
      await place.bytes.drop(sha256);
    }
    if (isDone()) {
      return;
    }
    db.change((tx) => forget(tx, unneeded));
    hasStrays = false;
  };
  const writing = async <T>(work: () => Promise<T>): Promise<T> => {
    while (cleaning !== null) {
      await cleaning;
    }
    writers += 1;
    try {
      return await work();
    } catch (failure) {
      hasStrays = true;
      throw failure;
    } finally {
      writers -= 1;
    }
  };
  const withRoom = async <T>(size: number, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (failure) {
      const opened =
        writers === 1 && isFull(failure) && !isDone()
          ? db.look((look) => oldestOpened(look, size))
          : [];
      if (opened.length === 0) {
        throw failure;
      }
      for (const sha256 of opened) {
        await place.bytes.drop(sha256);
      }
      tell(db.change((tx) => forget(tx, opened)).notice);
      return work();
    }
  };

  const beats = setInterval(() => void beat().catch(complain), BEAT);
  void beat().catch(complain);

  const tracks = new Map<string, Track>();
  const live = () => {
    const held = db.look(session);
    return held.state === "live" ? held : null;
  };
  const line: Line = {
    origin,
    bytes: place.bytes,
    signal: stop.signal,
    token: () => (isDone() ? null : (live()?.access ?? null)),
  };
  const wake = () => {
    waking ??= setTimeout(runAll, 0);
  };
  let waking: ReturnType<typeof setTimeout> | undefined;
  const runAll = () => {
    waking = undefined;
    if (isDone() || tooOld) {
      return;
    }
    let due: Lane[];
    try {
      const held = live();
      if (held === null || held.refresh === refreshing || db.look(unheard).length > 0) {
        return;
      }
      due = lanes(db);
    } catch (failure) {
      complain(failure);
      setTimeout(wake, RETRY);
      return;
    }
    for (const lane of due) {
      const key = "library" in lane ? `${lane.of} ${lane.library}` : lane.of;
      const track = tracks.get(key) ?? { lane, memory: fresh, busy: false, again: false };
      tracks.set(key, track);
      if (!track.busy) {
        void run(track);
      }
    }
    sweepAll();
  };
  let waitForGroups: (() => void)[] = [];
  const newGroups = () =>
    new Promise<void>((resolve) => {
      waitForGroups.push(resolve);
      setTimeout(resolve, LISTED);
    });
  const run = async (track: Track) => {
    const wakeAfter = (wait: number) => {
      track.timer = setTimeout(runAll, Math.min(wait, LONGEST));
    };
    clearTimeout(track.timer);
    track.busy = true;
    try {
      const step = next(db, track.lane, track.memory, moment());
      tell(step.notice);
      const sent = send(step, line);
      if (!(sent instanceof Promise)) {
        track.busy = false;
        if (sent.wait !== null) {
          wakeAfter(sent.wait);
        }
        return;
      }
      const waiting = track.lane.of === "groups" ? waitForGroups.splice(0) : [];
      const exchange = await sent;
      if (isDone()) {
        return;
      }
      const learnt = learn(db, exchange, track.memory, moment());
      if (exchange.reply.kind === "answer") {
        waiting.forEach((goOn) => goOn());
      } else {
        waitForGroups.push(...waiting);
      }
      const { memory, signal } = learnt.value;
      track.memory = track.again ? fresh : memory;
      track.again = false;
      track.busy = false;
      heed(signal);
      kept(learnt);
    } catch (failure) {
      track.busy = false;
      if (isDone()) {
        return;
      }
      complain(failure);
      wakeAfter(RETRY);
    }
  };
  const stopTooOld = () => {
    tooOld = true;
    tellState();
  };
  const heed = (signal: Signal | null) => {
    if (signal === "refresh") {
      refresh();
    } else if (signal === "erase") {
      void expel().catch(complain);
    } else if (signal === "too old") {
      stopTooOld();
    } else if (signal === "ask libraries") {
      const track = tracks.get("libraries");
      if (track?.busy) {
        track.again = true;
      } else if (track !== undefined) {
        track.memory = fresh;
      }
    }
  };

  let refreshing: RefreshToken | null = null;
  let hurry = () => {};
  const keep = (now: Session) => kept(db.change((tx) => keepSession(tx, now)));
  const pause = (wait: number) =>
    new Promise<void>((resolve) => {
      hurry = resolve;
      setTimeout(resolve, wait);
    });
  let refreshed: Promise<void> | null = null;
  const refresh = () => {
    const token = live()?.refresh ?? null;
    if (token !== null && token !== refreshing) {
      refreshing = token;
      refreshed = renew(token);
    }
  };
  const renew = async (token: RefreshToken) => {
    const isCurrent = () => !quit.signal.aborted && !tooOld && live()?.refresh === token;
    const body = { refreshToken: token };
    let result: Result<Tokens> | null = null;
    for (let misses = 0; !isDone(); misses += 1) {
      try {
        if (!isCurrent()) {
          break;
        }
        result ??= await call({ origin, token: null }, "refresh", { body }, soon(quit.signal));
        if (!isCurrent()) {
          break;
        }
        const refusal = !result.ok && result.failure.kind === "refused" ? result.failure : null;
        if (result.ok) {
          keep(sessionOf(result.answer, Date.now()));
        } else if (refusal?.status === 401 && after401(refusal.problem, none) === "erase") {
          await expel();
        } else if (refusal?.status === 401 || refusal?.status === 409) {
          keep({ state: "ended", refresh: token });
        } else if (refusal?.status === 426) {
          stopTooOld();
        } else {
          result = null;
          await pause(waitAfter(misses));
        }
      } catch (failure) {
        complain(failure);
        await pause(BEAT);
      }
    }
    if (refreshing === token) {
      refreshing = null;
      refreshed = null;
    }
  };

  let slice = SLICE;
  let sweeping = false;
  const sweepAll = (rest = 0) => {
    if (sweeping) {
      return;
    }
    sweeping = true;
    setTimeout(() => {
      sweeping = false;
      if (isDone()) {
        return;
      }
      try {
        const from = performance.now();
        const { value: isMore, notice } = db.change((tx) => sweep(tx, slice));
        const took = performance.now() - from;
        if (took > 100) {
          slice = Math.max(1, Math.floor(slice / 2));
        }
        tell(notice);
        if (isMore) {
          sweepAll(took);
        }
      } catch (failure) {
        complain(failure);
      }
    }, rest);
  };

  const release = () => {
    if (isDone()) {
      return;
    }
    stop.abort();
    hurry();
    const part = () => {
      if (leaving === null) {
        end();
        ended.resolve("released");
      }
    };
    if (refreshed === null && cleaning === null) {
      part();
    } else {
      const late = new Promise((resolve) => setTimeout(resolve, PARTING));
      void Promise.race([Promise.all([refreshed, cleaning]), late]).then(part);
    }
  };
  const end = () => {
    released = true;
    stop.abort();
    quit.abort();
    clearInterval(beats);
    clearTimeout(askingAgain);
    place.release();
  };
  const endSessions = async () => {
    const held = live();
    const open = [
      ...(held === null ? [] : [held.refresh]),
      ...db.look(unheard).map(({ refresh }) => refresh),
    ];
    const signal = AbortSignal.timeout(LOGOUT);
    await Promise.all(
      open.map((refreshToken) =>
        call({ origin, token: null }, "logout", { body: { refreshToken } }, signal),
      ),
    );
  };
  const depart = async (how: Going) => {
    if (leaving !== null || released) {
      return;
    }
    leaving = how;
    tell(null);
    stop.abort();
    quit.abort();
    if (how === "signing out") {
      await endSessions().catch(complain);
    }
    end();
    try {
      if (isStored) {
        await erase(account);
      }
    } catch (failure) {
      console.error(failure);
      setTimeout(() => ended.resolve("released"), BEAT);
      return;
    }
    post({ is: "gone", life: db.life, why: how });
    ended.resolve(how);
  };
  const leaves = (accepted: Losses | "all"): Losses | null => {
    try {
      const { value } = db.change((tx) => leave(tx, accepted));
      return value === "leaving" ? null : value;
    } catch (failure) {
      if (!noteFull(failure)) {
        throw failure;
      }
      return accepted === "all" ? null : db.look((look) => unasked(look, accepted));
    }
  };
  const mark = (how: Going | null) => place.mark(how).catch(complain);
  const expel = async () => {
    await mark("deleted by order");
    if (leaving === null && !released) {
      leaves("all");
      void depart("deleted by order");
    }
  };
  const signOut = async ({ others: theirs, ...mine }: Parting): Promise<Parting | undefined> => {
    const left = await others.ask();
    if (isDone()) {
      return undefined;
    }
    const held = db.look(losses);
    const isNew = Object.entries(left).some(([tab, its]) => hasMore(its, theirs[tab] ?? nothing));
    if (isNew || hasMore(held, mine)) {
      return { ...held, others: left };
    }
    await mark("signing out");
    if (isDone()) {
      return undefined;
    }
    const now = leaves(mine);
    if (now !== null) {
      await mark(null);
      return { ...now, others: left };
    }
    others.leave(theirs);
    void depart("signing out");
    return undefined;
  };

  let askingAgain: ReturnType<typeof setTimeout> | undefined;
  let hearing: Promise<void> | null = null;
  let silent = 0;
  const hearOrder = (): Promise<void> => {
    hearing ??= askForOrders()
      .catch((failure) => {
        complain(failure);
        return false;
      })
      .then((isAnswered) => {
        hearing = null;
        if (!isDone()) {
          silent = isAnswered ? 0 : silent + 1;
          clearTimeout(askingAgain);
          askingAgain = setTimeout(hearOrder, isAnswered ? ORDER : waitAfter(silent));
        }
      });
    return hearing;
  };
  const askForOrders = async (): Promise<boolean> => {
    if (tooOld) {
      return true;
    }
    const held = db.look(session);
    const answers = await Promise.all([
      held.state !== "ended" || askForOrder(held.refresh, false),
      ...db.look(earlier).map(({ refresh }) => askForOrder(refresh, true)),
    ]);
    return answers.every((isAnswered) => isAnswered);
  };
  const askForOrder = async (refreshToken: RefreshToken, isEarlier: boolean): Promise<boolean> => {
    const [server, request] = [{ origin, token: null }, { body: { refreshToken } }];
    const signal = soon(quit.signal);
    const logout = isEarlier ? await call(server, "logout", request, signal) : null;
    const result =
      logout === null || logout.ok ? await call(server, "refresh", request, signal) : logout;
    if (isDone()) {
      return true;
    }
    const refusal = !result.ok && result.failure.kind === "refused" ? result.failure : null;
    if (refusal?.status === 426) {
      stopTooOld();
      return true;
    }
    if (refusal?.status === 401 || refusal?.status === 409) {
      if (after401(refusal.problem, none) === "erase") {
        await expel();
      } else if (isEarlier) {
        kept(db.change((tx) => noOrder(tx, refreshToken)));
      }
      return true;
    }
    if (result.ok && !isEarlier) {
      keep(sessionOf(result.answer, Date.now()));
      return true;
    }
    return false;
  };

  const answered = async (id: string, ask: Ask): Promise<Replies[Ask["do"]] | undefined> => {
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
        return saved(edited(ask));
      case "attach":
        return attached(id, ask);
      case "file":
        return opened(ask);
      case "link":
        return linked(ask);
      case "unpin":
        kept(
          db.change((tx) => {
            const library = localOf(tx, ask.library);
            unpin(tx, library, localRecord(tx, library, ask.attachment));
          }),
        );
        return null;
      case "search":
        return searched(ask);
      case "translate":
        return translated(ask);
      case "group":
        return grouped(ask.change);
      case "dismiss":
        kept(
          db.change((tx) => {
            dismiss(tx, ask.kept.edits);
            dismissFiles(tx, ask.kept.files);
          }),
        );
        return null;
      case "losses": {
        const theirs = await others.ask();
        return isDone() ? undefined : { ...db.look(losses), others: theirs };
      }
      case "leave":
        return signOut(ask.accepted);
      case "login":
        return loggedIn(ask);
    }
  };
  let hasLogin = false;
  const loggedIn = async ({ tokens, at, isChecked }: Extract<Ask, { do: "login" }>) => {
    const whose = isChecked
      ? account
      : await accountOf(origin, tokens, stop.signal).catch((failure) => {
          if (isDone()) {
            return null;
          }
          throw failure;
        });
    if (isDone()) {
      return undefined;
    }
    if (whose !== account) {
      return "another account";
    }
    await hearing;
    if (isDone()) {
      return undefined;
    }
    const held = live();
    const given = sessionOf(tokens, at);
    try {
      if (held === null || held.until < given.until) {
        kept(db.change((tx) => takePlace(tx, given)));
      }
    } catch (failure) {
      if (noteFull(failure)) {
        hasLogin = true;
        return "disk full";
      }
      throw failure;
    }
    await hearOrder();
    if (isDone()) {
      return undefined;
    }
    hasLogin = true;
    return "done";
  };
  const edited = (ask: Extract<Ask, { do: "edit" }>): Committed<Fate[]> | Unsaved => {
    try {
      return kept(
        db.change((tx) => add(tx, localOf(tx, ask.library), ask.drafts, [...ask.settles])),
      );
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
  const attached = async (
    id: string,
    ask: Extract<Ask, { do: "attach" }>,
  ): Promise<Attached | undefined> => {
    const { library, attachment, base, file } = ask;
    if (isKnown(id, ask)) {
      return { saved: true };
    }
    if (file.size === 0) {
      return { saved: false, why: "empty" };
    }
    if (file.size > limits.fileBytes) {
      return { saved: false, why: "too large" };
    }
    try {
      return await writing(async () => {
        const stored = await withRoom(file.size, () => place.bytes.put(file));
        if (leaving !== null) {
          return { saved: false, why: leaving };
        }
        if (released) {
          return undefined;
        }
        const { name: filename, type: contentType } = file;
        kept(
          db.change((tx) =>
            choose(tx, {
              id,
              library: localOf(tx, library),
              attachment,
              base,
              file: stored,
              filename,
              contentType,
            }),
          ),
        );
        return { saved: true };
      });
    } catch (failure) {
      if (released) {
        return undefined;
      }
      if (noteFull(failure)) {
        return { saved: false, why: "disk full" };
      }
      throw failure;
    }
  };

  const fileOf = (which: Which): StoredFile | null => {
    if ("upload" in which) {
      return db.look((look) => ({ is: chosenFile(look, which.upload) })).is;
    }
    const { library, attachment } = which;
    const answer = answerTo({ ask: "record", library, record: attachment });
    const attached = answer?.file.text === "here" ? answer.file.value : null;
    return answer?.device.waiting ?? attached;
  };
  const opened = async ({
    which,
    pin,
  }: Extract<Ask, { do: "file" }>): Promise<Opened | undefined> => {
    const wanted = fileOf(which);
    if (wanted === null) {
      return { file: null, why: "no file" };
    }
    const { sha256, size, filename } = wanted;
    const stored = async () =>
      db.look((look) => isHere(look, sha256)) ? place.bytes.get(sha256) : null;
    try {
      return await writing(async () => {
        let file = await stored();
        if ("upload" in which) {
          return file === null
            ? { file, why: "no file" }
            : { file: new File([file], filename), sha256 };
        }
        if (file === null) {
          const why = await withRoom(size, () => download(which, sha256));
          if (why !== null) {
            return released ? undefined : { file, why };
          }
          file = await place.bytes.get(sha256);
        }
        if (released) {
          return undefined;
        }
        if (file === null) {
          return { file, why: "not reached" };
        }
        if (fileOf(which) === null) {
          hasStrays = true;
          return { file: null, why: "no file" };
        }
        const at = Date.now() as DeviceMs;
        kept(
          db.change((tx) => {
            const library = localOf(tx, which.library);
            const attachment = localRecord(tx, library, which.attachment);
            const file = { sha256, size } as StoredBytes;
            use(tx, { library, attachment, file, pinned: pin, at });
          }),
        );
        return { file: new File([file], filename), sha256 };
      });
    } catch (failure) {
      if (released) {
        return undefined;
      }
      if (noteFull(failure)) {
        return { file: null, why: "disk full" };
      }
      throw failure;
    }
  };
  const signed = async <R extends "download" | "search" | Translation | GroupRoute>(
    route: R,
    request: Calls[R]["request"],
    signalOf = () => soon(stop.signal),
  ): Promise<Result<Calls[R]["answer"]>> => {
    const ask = () => call({ origin, token: line.token() }, route, request, signalOf());
    const result = await ask();
    if (!result.ok && result.failure.kind === "refused" && result.failure.status === 401) {
      refresh();
      await Promise.race([refreshed, new Promise((resolve) => setTimeout(resolve, SOON))]);
      return ask();
    }
    return result;
  };
  const address = async (params: {
    library: LibraryId;
    attachment: RecordId;
  }): Promise<
    { url: string } | { url: null; why: "denied" | "missing" | "no file" | "not reached" }
  > => {
    const result = await signed("download", { params });
    if (result.ok) {
      return { url: result.answer.url };
    }
    const { status = 0, problem = null } = result.failure.kind === "refused" ? result.failure : {};
    const why =
      problem?.code === "denied"
        ? "denied"
        : problem?.code === "file_missing"
          ? "missing"
          : status === 404
            ? "no file"
            : "not reached";
    return { url: null, why };
  };
  const linked = async ({
    library,
    attachment,
    sha256,
  }: Extract<Ask, { do: "link" }>): Promise<Linked | undefined> => {
    const found = await address({ library, attachment });
    if (isDone()) {
      return undefined;
    }
    const isSame = found.url === null || new URL(found.url).pathname.endsWith(`/${sha256}`);
    return isSame ? found : { url: null, why: "replaced" };
  };
  const searched = async ({
    library,
    words,
  }: Extract<Ask, { do: "search" }>): Promise<Found | undefined> => {
    if (live() === null) {
      return { attachments: null, why: "signed out" };
    }
    const result = await signed("search", { params: { library }, query: { q: words } });
    if (isDone()) {
      return undefined;
    }
    if (result.ok) {
      return result.answer;
    }
    const status = result.failure.kind === "refused" ? result.failure.status : 0;
    const why =
      status === 401
        ? "signed out"
        : status >= 500
          ? "slow"
          : status === 0
            ? "not reached"
            : "denied";
    return { attachments: null, why };
  };
  const translated = async ({
    route,
    request,
  }: Extract<Ask, { do: "translate" }>): Promise<Translated | undefined> => {
    if (live() === null) {
      return { answer: null, trouble: { why: "signed out" } };
    }
    if (!online) {
      return { answer: null, trouble: { why: "offline" } };
    }
    const result = await signed(route, request, () =>
      AbortSignal.any([stop.signal, AbortSignal.timeout(ANSWER)]),
    );
    if (isDone()) {
      return undefined;
    }
    if (result.ok) {
      return { answer: result.answer };
    }
    const trouble = troubleOf(result.failure);
    if (trouble.why === "too old") {
      stopTooOld();
    }
    return { answer: null, trouble };
  };
  const sendGroup = (ask: GroupAsk): Promise<Result<CreatedGroup | null>> => {
    if (ask.do === "create") {
      const groupID = crypto.randomUUID() as string as GroupId;
      return signed("createGroup", { body: { groupID, name: ask.name } });
    }
    const { group: id, version } = ask;
    switch (ask.do) {
      case "change":
        return signed("changeGroup", { params: { id }, version, body: ask.change });
      case "member": {
        const params = { id, userId: ask.user };
        return signed("setMember", { params, version, body: { role: ask.role } });
      }
      case "remove":
        return signed("removeMember", { params: { id, userId: ask.user }, version });
      case "hand over":
        return signed("handOver", { params: { id }, version, body: { ownerUserID: ask.user } });
      case "delete":
        return signed("deleteGroup", { params: { id }, version });
    }
  };
  const grouped = async (ask: GroupAsk): Promise<GroupDone | undefined> => {
    if (live() === null) {
      return { done: false, why: "signed out" };
    }
    const result = await sendGroup(ask);
    if (isDone()) {
      return undefined;
    }
    heed("ask libraries");
    wake();
    const failure = result.ok ? null : result.failure;
    if (failure !== null && failure.kind !== "refused") {
      return { done: false, why: "not reached" };
    }
    const why = failure && (groupRefusals[failure.status] ?? "failed");
    if (why === "changed" || (why === null && ask.do !== "delete")) {
      await newGroups();
    }
    return why === null
      ? { done: true, made: (result.ok && result.answer?.libraryID) || null }
      : { done: false, why };
  };
  const download = async (
    params: { library: LibraryId; attachment: RecordId },
    sha256: Sha256,
  ): Promise<Extract<Opened, { file: null }>["why"] | null> => {
    const found = await address(params);
    if (found.url === null) {
      return found.why;
    }
    const { signal, moved, end } = untilStill(stop.signal);
    try {
      const { ok, body } = await fetch(found.url, {
        signal,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
      if (!ok || body === null) {
        return "not reached";
      }
      const watched = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform: (piece, out) => {
          moved();
          out.enqueue(piece);
        },
      });
      await place.bytes.save(sha256, body.pipeThrough(watched));
      return null;
    } catch (failure) {
      if (isFull(failure)) {
        throw failure;
      }
      if (failure instanceof OtherBytes) {
        return "damaged";
      }
      if (!(failure instanceof TypeError || signal.aborted)) {
        console.error(failure);
      }
      return "not reached";
    } finally {
      end();
    }
  };

  const busy = new Set<string>();
  const isKnown = (id: string, ask: Ask) =>
    db.look((look) =>
      ask.do === "edit"
        ? ask.drafts.every(
            (draft) => look.one("select 1 from edit where id = ?", bytes(draft.id)) !== undefined,
          )
        : ask.do === "attach" && isChosen(look, id),
    );
  const hear = async ({ id, life, ask, build: from }: Extract<Message, { is: "asked" }>) => {
    if (released && leaving === null) {
      return;
    }
    if (from.name !== build.name && (leaving !== null || !isKnown(id, ask))) {
      post({ is: "refused", id, why: "another build" });
      return;
    }
    if (life === null ? ask.do !== "ask" && ask.do !== "login" : life !== db.life) {
      post({ is: "refused", id, why: "another copy" });
      return;
    }
    if (leaving !== null) {
      if (ask.do !== "leave" && (life !== null || ask.do === "ask")) {
        post({ is: "refused", id, why: leaving });
      }
      return;
    }
    if (busy.has(id)) {
      return;
    }
    busy.add(id);
    try {
      const reply = await answered(id, ask);
      if (reply !== undefined) {
        post({ is: "answered", id, life: db.life, reply });
      }
    } catch (failure) {
      if (!released) {
        noteFull(failure);
        post({ is: "failed", id, why: text(failure) });
      }
    } finally {
      busy.delete(id);
    }
  };

  const isEmpty = db.look(session).state === "none";
  const orderLeft = db.look(going) ?? (isEmpty ? place.going : null);
  if (orderLeft !== null) {
    void depart(orderLeft);
  } else {
    if (place.going !== null) {
      void mark(null);
    }
    wake();
    void hearOrder();
  }
  return {
    get hasLogin() {
      return hasLogin;
    },
    get isFull() {
      return diskFull;
    },
    ended: ended.promise,
    hear: (message) => void hear(message),
    look: () => {
      if (isDone() || online === around().online) {
        return;
      }
      online = around().online;
      if (online) {
        for (const track of tracks.values()) {
          track.memory = { ...track.memory, until: 0 as SteadyMs };
        }
        heed("ask libraries");
        hurry();
        wake();
        void hearOrder();
      }
      tellState();
    },
    release,
    losses: () => (isDone() ? nothing : db.look(losses)),
    leave: (accepted) => {
      if (!isDone() && leaves(accepted) === null) {
        void depart("signing out");
      }
    },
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
      if (life !== null && (ask.do === "edit" || ask.do === "attach")) {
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
    leave: () => {},
  };
}

async function accountOf(
  origin: string,
  { accessToken }: Tokens,
  stop: AbortSignal,
): Promise<AccountDir> {
  const result = await call({ origin, token: accessToken }, "libraries", {}, soon(stop));
  if (!result.ok) {
    throw new Error("the server did not list the libraries", { cause: result.failure });
  }
  const home = result.answer.libraries.find(({ kind }) => kind === "personal");
  if (home === undefined) {
    throw new Error("the account has no library of its own");
  }
  return home.id as string as AccountDir;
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
    const parted = parting(account, tab, {
      losses: () => guest()?.losses() ?? null,
      leave: (accepted) => guest()?.leave(accepted),
    });
    const setting = {
      origin,
      build,
      account,
      isStored,
      post,
      around: () => around,
      others: parted,
    };
    let makes = "tokens" in who;
    let joining: string | null = null;
    const hear = ({ data: message }: MessageEvent<Message>) => {
      if (message.is === "asked" && message.tab === tab && message.ask.do === "login") {
        joining = message.id;
      } else if (message.is === "answered" && message.id === joining) {
        makes = false;
      }
      if (message.build.name !== build.name) {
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
      makes &&= how !== "released" && !owner.hasLogin;
      owner = null;
      if (how !== "released" && !makes) {
        isClosed = true;
        port.postMessage({ is: "gone", why: how });
      }
    };

    channel.onmessage = hear;
    channel.onmessageerror = () => console.error("a message to the owner cannot be read");
    port.postMessage({ is: "ready", channel: channel.name, stored: isStored, build });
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
