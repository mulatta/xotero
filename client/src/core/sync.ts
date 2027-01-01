import type { Calls, Command, LibraryId, Outcomes, Page, Problem } from "../api/generated.ts";
import type { Many } from "./command.ts";
import {
  type Copy,
  groupsDue,
  keepTexts,
  learnGroups,
  learnLibraries,
  missingText,
  syncing,
  takePages,
  takeText,
} from "./copy.ts";
import type { Build } from "./aside.ts";
import type { Committed, Db, Look, Tx } from "./db.ts";
import { type LocalLibrary, localLibrary, type Seq, uuid } from "./ids.ts";
import {
  type Aside,
  batch,
  hear,
  meetServer,
  outlive,
  prune,
  putAside,
  readyAside,
  type Sending,
} from "./log.ts";
import { after401, session } from "./session.ts";
import {
  type DeviceMs,
  type Moment,
  type ServerMs,
  type Skew,
  type SteadyMs,
  dateOf,
  serverTime,
  skewFrom,
} from "./time.ts";
import {
  type Held,
  learnUpload,
  nextText,
  nextUpload,
  settle,
  type UploadCall,
  type UploadExchange,
} from "./upload.ts";

type LibraryLane = {
  readonly of: "commands" | "aside" | "changes" | "text";
  readonly library: LocalLibrary;
};

export type Lane = LibraryLane | { readonly of: "libraries" | "groups" | "upload" | "fileText" };

type Asked = "commands" | "changes" | "noteText" | "libraries" | "groups";

type Ask<R extends Asked> = {
  readonly route: R;
  readonly lane: Lane;
  readonly request: Calls[R]["request"];
};

export type Call = { [R in Asked]: Ask<R> }[Asked] | (UploadCall & { readonly lane: Lane });

export type ReplyTo<R extends keyof Calls> =
  | { readonly kind: "answer"; readonly answer: Calls[R]["answer"]; readonly date: string | null }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly problem: Problem | null;
      readonly retryAfter: number | null;
    }
  | { readonly kind: "unanswered" };

export type Exchange = {
  readonly sent: DeviceMs;
  readonly received: DeviceMs;
  readonly build: Build | null;
} & (
  | { [R in Asked]: { readonly to: R; readonly call: Ask<R>; readonly reply: ReplyTo<R> } }[Asked]
  | (UploadExchange & { readonly call: { readonly lane: Lane } })
);

export interface Memory {
  readonly sending: Sending;
  readonly pages: readonly Page[];
  readonly held: Held | null;
  readonly misses: number;
  readonly until: SteadyMs;
}

export const fresh: Memory = {
  sending: { mode: "together", fails: 0 },
  pages: [],
  held: null,
  misses: 0,
  until: 0 as SteadyMs,
};

export type Step = { readonly call: Call } | { readonly wait: number | null };

export type Signal = "refresh" | "login" | "erase" | "too old" | "ask libraries";

export interface Learnt {
  readonly memory: Memory;
  readonly signal: Signal | null;
}

type Refused = Extract<ReplyTo<Asked>, { kind: "refused" }>;

export const LISTS_EVERY = 30_000;
export const FIRST_PAUSE = 2000;
export const LONGEST_PAUSE = 60_000;
export const IN_A_ROW = 3;
const LONGEST_WAIT = 3_600_000;
const PAGES_AT_ONCE = 8;
const DATE_STEP = 1000;

const asides: Partial<Record<number, Aside>> = { 400: "400", 413: "413", 500: "500" };

const listUnderWay = new WeakMap<Db, Call>();
const groupsUnderWay = new WeakMap<Db, Call>();

export function lanes(db: Db): Lane[] {
  const [open, hasGroupsDue] = db.look(
    (look) =>
      [
        look.all<{ library: LocalLibrary }>(
          "select id as library from library where state = 'open' order by id",
        ),
        groupsDue(look),
      ] as const,
  );
  const kinds = ["commands", "aside", "changes", "text"] as const;
  return [
    { of: "libraries" },
    ...(hasGroupsDue ? [{ of: "groups" } as const] : []),
    { of: "upload" },
    { of: "fileText" },
    ...open.flatMap(({ library }) => kinds.map((of) => ({ of, library }))),
  ];
}

function serverNow(look: Look, library: LocalLibrary | null, { device }: Moment): ServerMs {
  const row = look.one<{ skew: Skew }>(
    "select skew from library where id = coalesce(?, (select min(id) from library where state = 'open'))",
    library,
  );
  return serverTime(device, row?.skew ?? (0 as Skew));
}

export function next(db: Db, lane: Lane, memory: Memory, now: Moment): Committed<Step> {
  return db.change((tx): Step => {
    if (session(tx).state !== "live") {
      return { wait: null };
    }
    if (memory.until > now.steady) {
      return { wait: memory.until - now.steady };
    }
    if ("library" in lane) {
      return nextOf(tx, lane, memory, now);
    }
    if (lane.of === "libraries") {
      const call: Call = { route: "libraries", lane, request: {} };
      listUnderWay.set(db, call);
      return { call };
    }
    if (lane.of === "groups") {
      if (!groupsDue(tx)) {
        return { wait: null };
      }
      const call: Call = { route: "groups", lane, request: {} };
      groupsUnderWay.set(db, call);
      return { call };
    }
    const asked =
      lane.of === "upload"
        ? nextUpload(tx, memory.held, serverNow(tx, null, now))
        : nextText(tx, memory.held, serverNow(tx, null, now));
    return "wait" in asked ? asked : { call: { ...asked, lane } };
  });
}

function nextOf(tx: Tx, lane: LibraryLane, memory: Memory, now: Moment): Step {
  const { library } = lane;
  const row = tx.one<{ uid: Uint8Array; head: number }>(
    "select uid, head from library where id = ? and state = 'open'",
    library,
  );
  if (row === undefined) {
    return { wait: null };
  }
  const params = { library: uuid<LibraryId>(row.uid) };
  switch (lane.of) {
    case "commands":
    case "aside": {
      const time = serverNow(tx, library, now);
      const going =
        lane.of === "aside"
          ? readyAside(tx, library, { server: time, device: now.device })
          : batch(tx, library, memory.sending, time);
      if (going === null) {
        return { wait: untilDue(tx, lane, time) };
      }
      const { epoch, commands } = going;
      return { call: { route: "commands", lane, request: { params, body: { epoch, commands } } } };
    }
    case "changes": {
      const copy = syncing(tx, library);
      const held = copy && heldFor(copy, memory).at(-1);
      if (copy === null) {
        return { wait: null };
      }
      const { epoch, cursor, goal } = copy;
      const isAtHead = goal !== null && cursor === row.head;
      if (!held && isAtHead && cursor >= goal) {
        return { wait: null };
      }
      const query = { epoch, after: held?.through ?? (isAtHead ? goal : cursor) };
      return { call: { route: "changes", lane, request: { params, query } } };
    }
    case "text": {
      const missing = missingText(tx, library);
      if (missing === null) {
        return { wait: null };
      }
      const request = { params: { ...params, note: missing.note } };
      return { call: { route: "noteText", lane, request } };
    }
  }
}

function untilDue(look: Look, { of, library }: LibraryLane, now: ServerMs): number | null {
  const row = look.one<{ wait: number | null }>(
    "select min(iif(due > ?3, min(due - ?3, ?4), ?4)) as wait from edit where library = ?1 and state = ?2 and due is not null",
    library,
    of === "aside" ? "aside" : "waiting",
    now,
    LONGEST_WAIT,
  );
  return row?.wait ?? null;
}

function heldFor(copy: Copy, { pages }: Memory): readonly Page[] {
  return copy.bulk ? pages.filter(({ epoch }) => epoch === copy.epoch) : [];
}

export function learn(db: Db, exchange: Exchange, before: Memory, now: Moment): Committed<Learnt> {
  return db.change((tx): Learnt => {
    const memory = inARow(exchange.reply) ? before : countedAnew(before);
    if (exchange.to === "libraries") {
      if (listUnderWay.get(db) !== exchange.call) {
        return { memory, signal: null };
      }
      listUnderWay.delete(db);
    }
    if (isUpload(exchange)) {
      return uploaded(tx, exchange, memory, now);
    }
    if (exchange.reply.kind === "unanswered") {
      return missed(memory, now);
    }
    if (exchange.reply.kind === "refused") {
      return refused(tx, exchange, exchange.reply, memory, now);
    }
    if (exchange.to === "libraries") {
      learnLibraries(tx, exchange.reply.answer);
      meetServer(tx, exchange.reply.answer.build);
      groupsUnderWay.delete(db);
      return done({ until: (now.steady + LISTS_EVERY) as SteadyMs });
    }
    if (exchange.to === "groups") {
      const isNewest = groupsUnderWay.get(db) === exchange.call;
      const isChanged = learnGroups(tx, exchange.reply.answer, isNewest);
      return { ...done(), signal: isChanged ? "ask libraries" : null };
    }
    const library = localLibrary(tx, exchange.call.request.params.library);
    if (library === undefined) {
      return { memory, signal: null };
    }
    keepTime(tx, library, exchange, exchange.reply.date);
    const dated = exchange.reply.date === null ? null : dateOf(exchange.reply.date);
    let learnt: Learnt;
    switch (exchange.to) {
      case "commands":
        learnt = decided(tx, library, exchange.call, exchange.reply.answer, memory);
        settle(tx, serverNow(tx, library, now));
        break;
      case "changes":
        learnt = read(tx, library, exchange.reply.answer, memory);
        settle(tx, serverNow(tx, library, now));
        break;
      case "noteText":
        learnt = takeText(tx, library, exchange.call.request.params.note, exchange.reply.answer)
          ? done()
          : missed(memory, now, { signal: "ask libraries" });
        break;
    }
    if (dated !== null) {
      outlive(tx, library, dated);
    }
    return learnt;
  });
}

function isUpload<E extends Exchange>(exchange: E): exchange is E & UploadExchange {
  return "upload" in exchange.call;
}

function uploaded(
  tx: Tx,
  exchange: Extract<Exchange, UploadExchange>,
  memory: Memory,
  now: Moment,
): Learnt {
  const { to, call, reply } = exchange;
  const status = reply.kind === "refused" ? reply.status : null;
  if (to !== "bucket" && status !== null && [401, 426].includes(status)) {
    return refused(tx, exchange, reply as Refused, memory, now);
  }
  const at = serverNow(tx, call.library, now);
  const { then, held } = learnUpload(tx, exchange, at, now.random);
  if (then === "go on") {
    return done({ held, misses: held === null ? 0 : memory.misses });
  }
  const atLeast = ((reply as Partial<Refused>).retryAfter ?? 0) * 1000;
  const signal = then === "wait" ? null : then;
  return missed({ ...memory, held }, now, { atLeast, signal });
}

function inARow(reply: Exchange["reply"]): boolean {
  return reply.kind === "answer" || (reply.kind === "refused" && reply.status === 500);
}

function countedAnew(memory: Memory): Memory {
  return { ...memory, sending: { ...memory.sending, fails: 0 } };
}

function done(memory: Partial<Memory> = {}): Learnt {
  return { memory: { ...fresh, ...memory }, signal: null };
}

function missed(
  memory: Memory,
  { steady, chance }: Moment,
  { atLeast = 0, signal = null }: { atLeast?: number; signal?: Signal | null } = {},
): Learnt {
  const longest = Math.min(LONGEST_PAUSE, FIRST_PAUSE * 2 ** memory.misses);
  const pause = Math.max(atLeast, (longest * (1 + chance)) / 2);
  const until = (steady + pause) as SteadyMs;
  return { memory: { ...memory, misses: memory.misses + 1, until }, signal };
}

function refused(
  tx: Tx,
  exchange: Exchange,
  { status, problem, retryAfter }: Refused,
  memory: Memory,
  now: Moment,
): Learnt {
  if (status === 401) {
    return { memory, signal: after401(problem, session(tx)) };
  }
  if (status === 426) {
    return { memory, signal: "too old" };
  }
  const cause = asides[status];
  if (exchange.to === "commands" && cause !== undefined) {
    return failed(tx, exchange.call, cause, exchange.build, memory, now);
  }
  const signal = exchange.to === "libraries" ? null : "ask libraries";
  switch (status) {
    case 403:
      return missed(memory, now, { atLeast: LONGEST_PAUSE, signal });
    case 404:
      if (exchange.to === "commands" || exchange.to === "changes") {
        hide(tx, exchange.call.request.params.library);
      }
      return missed(memory, now, { signal });
    case 409:
      return missed(memory, now, { signal });
    default:
      return missed(memory, now, { atLeast: (retryAfter ?? 0) * 1000 });
  }
}

function hide(tx: Tx, library: LibraryId): void {
  const hidden = "update library set state = 'hidden' where id = ? and state = 'open'";
  const local = localLibrary(tx, library);
  if (local !== undefined && tx.run(hidden, local) > 0) {
    tx.turn(local);
    tx.tell();
  }
}

function failed(
  tx: Tx,
  { lane, request }: Ask<"commands">,
  cause: Aside,
  build: Build | null,
  memory: Memory,
  now: Moment,
): Learnt {
  const { sending } = memory;
  const { commands } = request.body;
  const aside = lane.of === "aside";
  const first = commands[0]?.id;
  const counted = sending.first === first;
  const before = counted ? sending.fails : 0;
  if (cause === "500" && !aside && before < IN_A_ROW - 1) {
    const fails = before === 0 ? 1 : 2;
    const misses = counted ? memory.misses : 0;
    return missed({ ...memory, misses, sending: { ...sending, fails, first } }, now);
  }
  const last = lastOf(tx, commands);
  if (!aside && sending.mode === "together") {
    return done({ sending: { mode: "alone", until: last, fails: 0 } });
  }
  const time = serverNow(tx, localLibrary(tx, request.params.library) ?? null, now);
  for (const { id } of commands) {
    putAside(tx, id, cause, time, build);
  }
  return done({ sending: past(sending, last) });
}

function lastOf(look: Look, commands: readonly Command[]): Seq {
  const sent = look.numbers(
    "select seq from edit where id in (select unhex(value, '-') from json_each(?))",
    JSON.stringify(commands.map(({ id }) => id)),
  );
  return Math.max(0, ...sent) as Seq;
}

function past(sending: Sending, last: Seq): Sending {
  return sending.mode === "alone" && last < sending.until
    ? { ...sending, fails: 0 }
    : { mode: "together", fails: 0 };
}

function keepTime(
  tx: Tx,
  library: LocalLibrary,
  { sent, received }: Exchange,
  date: string | null,
): void {
  const skew = date === null ? null : skewFrom(date, sent, received);
  const kept = "update library set skew = ?1 where id = ?2 and abs(skew - ?1) > ?3";
  if (skew !== null && tx.run(kept, skew, library, DATE_STEP) > 0) {
    tx.tell();
  }
}

function decided(
  tx: Tx,
  library: LocalLibrary,
  { request }: Ask<"commands">,
  { epoch, outcomes }: Outcomes,
  memory: Memory,
): Learnt {
  const copy = syncing(tx, library);
  if (copy?.epoch !== epoch) {
    return { memory, signal: null };
  }
  const numbers = outcomes.map((one) => (one.result === "applied" ? one.number : 0));
  raiseHead(tx, library, Math.max(0, ...numbers));
  hear(tx, library, copy.rank, outcomes);
  keepTexts(tx, library, outcomes);
  prune(tx, library);
  return done({ sending: past(memory.sending, lastOf(tx, request.body.commands)) });
}

function read(tx: Tx, library: LocalLibrary, page: Page, memory: Memory): Learnt {
  const copy = syncing(tx, library);
  const [first, ...rest] = copy === null ? [] : heldFor(copy, memory);
  const pages: Many<Page> = first === undefined ? [page] : [first, ...rest, page];
  if (copy?.bulk && pages.length < PAGES_AT_ONCE && page.through !== page.head) {
    return done({ pages });
  }
  if (takePages(tx, library, pages) === "ignored" && page.epoch === copy?.epoch) {
    raiseHead(tx, library, page.head);
  }
  return done();
}

function raiseHead(tx: Tx, library: LocalLibrary, head: number): void {
  tx.run("update library set head = max(head, ?) where id = ?", head, library);
}
