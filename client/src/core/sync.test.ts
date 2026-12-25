import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import {
  commandId,
  copy,
  epochs,
  groupId,
  homeId,
  known,
  library,
  record,
  recordId,
  step,
} from "../../test/rows.ts";
import type {
  AccessToken,
  ChangeNumber,
  Command,
  CommandId,
  Epoch,
  Group,
  GroupId,
  LibraryId,
  Page,
  Problem,
  RefreshToken,
  UserId,
} from "../api/generated.ts";
import { type Db, openDb } from "./db.ts";
import { bytes, type LocalLibrary, type Seq } from "./ids.ts";
import { answer as read } from "./read.ts";
import { keepSession, type Session } from "./session.ts";
import {
  type Call,
  type Exchange,
  FIRST_PAUSE,
  fresh,
  IN_A_ROW,
  type Lane,
  LONGEST_PAUSE,
  lanes,
  learn,
  type Memory,
  next,
  type ReplyTo,
  type Step,
} from "./sync.ts";
import type { DeviceMs, Moment, SteadyMs } from "./time.ts";
import { project } from "./view.ts";

const T = 1_800_000_000_000;
const DAY = 86_400_000;
const live: Session = {
  state: "live",
  access: `xoa${"0".repeat(64)}` as AccessToken,
  refresh: `xor${"0".repeat(64)}` as RefreshToken,
  until: (T + DAY) as DeviceMs,
};
const ended: Session = { state: "ended", refresh: live.refresh };

const at = (steady: number, chance = 0, device = T + steady): Moment => ({
  device: device as DeviceMs,
  steady: steady as SteadyMs,
  chance,
  random: new Uint8Array(10),
});

function open(session: Session = live) {
  const db = openDb(testDriver(), project);
  const home = db.change((tx) => {
    keepSession(tx, session);
    const made = library(tx);
    copy(tx, made);
    return made;
  }).value;
  return { db, home };
}

const lane = (of: "commands" | "aside" | "changes" | "text", home: LocalLibrary): Lane => ({
  of,
  library: home,
});

const command = (n: number): Command => ({
  id: commandId(n),
  type: "item.set",
  item: recordId(n),
  field: "title",
  value: "A title",
  base: null,
});

function waitingEdit(db: Db, home: LocalLibrary, n: number, { time = T, sent = 1 } = {}): Seq {
  return db.change((tx) => {
    const at = record(tx, home, n);
    tx.run(
      "insert into edit(id, library, time, command, record, cell, state) values(?, ?, ?, ?, ?, 'title', 'waiting')",
      bytes(commandId(n)),
      home,
      time,
      JSON.stringify(command(n)),
      at,
    );
    const { seq } = known(tx.one<{ seq: Seq }>("select max(seq) as seq from edit"));
    tx.run(
      "insert into write(edit, record, cell, value) values(?, ?, 'title', '\"A title\"')",
      seq,
      at,
    );
    tx.run("update edit set sent = ? where seq = ?", sent, seq);
    return seq;
  }).value;
}

const account = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const otherAccount = "9c4e7a02-6d1b-4f58-a3e9-0b7d5c2f8e14" as UserId;
const params = { library: homeId };
const times = { sent: T as DeviceMs, received: T as DeviceMs };

type Refused = Extract<ReplyTo<"commands">, { kind: "refused" }>;
const refused = (
  status: number,
  { problem = null, retryAfter = null }: Partial<Refused> = {},
): Refused => ({ kind: "refused", status, problem, retryAfter });
const unanswered = { kind: "unanswered" } as const;

const commands = (
  home: LocalLibrary,
  ns: readonly number[],
  reply: ReplyTo<"commands">,
  of: "commands" | "aside" = "commands",
): Exchange => ({
  ...times,
  to: "commands",
  call: {
    route: "commands",
    lane: lane(of, home),
    request: { params, body: { epoch: epochs[0], commands: ns.map((n) => command(n)) } },
  },
  reply,
});

const answer = (
  outcomes: { id: CommandId; result: "applied"; number: ChangeNumber; version: CommandId }[],
  epoch: Epoch = epochs[0],
): ReplyTo<"commands"> => ({
  kind: "answer",
  answer: { epoch, outcomes },
  date: new Date(T).toUTCString(),
});
const applied = (n: number, number = n) => ({
  id: commandId(n),
  result: "applied" as const,
  number: number as ChangeNumber,
  version: commandId(n),
});

const page = (
  after: number,
  through: number,
  head: number,
  { epoch = epochs[0], changes = [] }: { epoch?: Epoch; changes?: Page["changes"] } = {},
): Page => ({
  epoch,
  after: after as ChangeNumber,
  through: through as ChangeNumber,
  head: head as ChangeNumber,
  changes,
});

const changes = (home: LocalLibrary, reply: ReplyTo<"changes"> | Page): Exchange => ({
  ...times,
  to: "changes",
  call: {
    route: "changes",
    lane: lane("changes", home),
    request: { params, query: { epoch: epochs[0], after: 0 as ChangeNumber } },
  },
  reply:
    "kind" in reply ? reply : { kind: "answer", answer: reply, date: new Date(T).toUTCString() },
});

type ListCall = Extract<Call, { route: "libraries" }>;

const askList = (db: Db): ListCall => {
  const step = asked(db, { of: "libraries" });
  if (!("call" in step) || step.call.route !== "libraries") {
    throw new Error("the list is not asked for");
  }
  return step.call;
};
const listed = (call: ListCall, reply: ReplyTo<"libraries">): Exchange => ({
  ...times,
  to: "libraries",
  call,
  reply,
});
const list = (head: number, epoch: Epoch = epochs[0]): ReplyTo<"libraries"> => ({
  kind: "answer",
  answer: {
    epoch,
    account,
    libraries: [
      {
        id: homeId,
        kind: "personal",
        group: null,
        role: "owner",
        head: head as ChangeNumber,
        write: true,
        files: true,
        write_files: true,
      },
    ],
  },
  date: new Date(T + 3 * DAY).toUTCString(),
});

const noteText = (home: LocalLibrary, reply: ReplyTo<"noteText">): Exchange => ({
  ...times,
  to: "noteText",
  call: {
    route: "noteText",
    lane: lane("text", home),
    request: { params: { library: homeId, note: recordId(1) } },
  },
  reply,
});

const heard = (db: Db, exchange: Exchange, memory: Memory = fresh, now = at(0)) =>
  learn(db, exchange, memory, now).value;
const asked = (db: Db, lane: Lane, memory: Memory = fresh, now = at(0)): Step =>
  next(db, lane, memory, now).value;
const waitOf = (step: Step) => ("wait" in step ? step.wait : "a call");
const callOf = (step: Step) => ("call" in step ? step.call : step.wait);
const stateOf = (db: Db, n: number) =>
  known(
    db.look((look) =>
      look.one<{ state: string; sent: number; cause: string | null }>(
        "select state, sent, cause from edit where id = ?",
        bytes(commandId(n)),
      ),
    ),
  );
const homeOf = (db: Db) =>
  known(
    db.look((look) =>
      look.one<{ state: string; head: number; skew: number; shown: number | null }>(
        "select state, head, skew, shown from library",
      ),
    ),
  );

describe("a request that failed", () => {
  const together = { mode: "together", fails: 0 } as const;

  test.each([400, 413])("a %i sends the commands of the batch one at a time", (status) => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    const last = waitingEdit(db, home, 2);
    const { memory, signal } = heard(db, commands(home, [1, 2], refused(status)));
    expect(memory.sending).toEqual({ mode: "alone", until: last, fails: 0 });
    expect(memory.until).toBeLessThanOrEqual(0);
    expect(signal).toBeNull();
    expect([1, 2].map((n) => stateOf(db, n).state)).toEqual(["waiting", "waiting"]);
  });

  test("the third 500 in a row sends one at a time", () => {
    const { db, home } = open();
    const last = waitingEdit(db, home, 1);
    const seen = [];
    let memory = fresh;
    for (let round = 0; round < 3; round++) {
      memory = heard(db, commands(home, [1], refused(500)), memory).memory;
      seen.push(memory.sending);
    }
    expect(seen).toEqual([
      { mode: "together", fails: 1, first: commandId(1) },
      { mode: "together", fails: 2, first: commandId(1) },
      { mode: "alone", until: last, fails: 0 },
    ]);
    expect(stateOf(db, 1).state).toBe("waiting");
  });

  test.each([400, 413])("a %i to one command alone puts it aside", (status) => {
    const { db, home } = open();
    const [first, last] = [waitingEdit(db, home, 1), waitingEdit(db, home, 2)];
    expect(first).toBeLessThan(last);
    const alone: Memory = { ...fresh, sending: { mode: "alone", until: last, fails: 0 } };
    const once = heard(db, commands(home, [1], refused(status)), alone).memory;
    expect(once.sending).toEqual(alone.sending);
    expect(stateOf(db, 1)).toMatchObject({ state: "aside", cause: String(status) });
    expect(stateOf(db, 2).state).toBe("waiting");
    const twice = heard(db, commands(home, [2], refused(status)), once).memory;
    expect(twice.sending).toEqual(together);
    expect(stateOf(db, 2).state).toBe("aside");
  });

  test("one command alone goes aside after three more 500", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    let memory = fresh;
    const states = [];
    for (let round = 0; round < 6; round++) {
      memory = heard(db, commands(home, [1], refused(500)), memory).memory;
      states.push(stateOf(db, 1).state);
    }
    expect(states).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting", "aside"]);
    expect(memory.sending).toEqual(together);
  });

  test("a 500 to another first command starts the count and the wait again", () => {
    const { db, home } = open();
    const proved = waitingEdit(db, home, 1);
    waitingEdit(db, home, 2);
    const longest = at(0, 1);
    const waits = (memory: Memory) => waitOf(asked(db, lane("commands", home), memory));
    const once = heard(db, commands(home, [1, 2], refused(500)), fresh, longest).memory;
    const twice = heard(db, commands(home, [1, 2], refused(500)), once, longest).memory;
    expect([once, twice].map(waits)).toEqual([FIRST_PAUSE, 2 * FIRST_PAUSE]);
    db.change((tx) => step(tx, proved, "applied"));
    const anew = heard(db, commands(home, [2], refused(500)), twice, longest).memory;
    expect(anew.sending).toEqual({ mode: "together", fails: 1, first: commandId(2) });
    expect(waits(anew)).toBe(FIRST_PAUSE);
    const again = heard(db, commands(home, [2], refused(500)), anew, longest).memory;
    expect(again.sending).toEqual({ mode: "together", fails: 2, first: commandId(2) });
    expect(waits(again)).toBe(2 * FIRST_PAUSE);
    expect(stateOf(db, 2).state).toBe("waiting");
  });

  test.each<[string, Partial<Memory>]>([
    ["another command was counted", { sending: { ...together, fails: 2, first: commandId(7) } }],
    ["requests got no answer", {}],
  ])("a command that gets 500 each time goes aside within two counts after %s", (_, worn) => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    let memory: Memory = { ...fresh, misses: 9, ...worn };
    let clock = 0;
    for (let steps = 0; steps < 8 * IN_A_ROW && stateOf(db, 1).state === "waiting"; steps++) {
      const asks = asked(db, lane("commands", home), memory, at(clock));
      if ("call" in asks) {
        expect(asks.call).toMatchObject({ request: { body: { commands: [command(1)] } } });
        memory = heard(db, commands(home, [1], refused(500)), memory, at(clock, 1)).memory;
      } else {
        clock += asks.wait ?? 0;
      }
    }
    const count = Array.from({ length: IN_A_ROW - 1 }, (_, wait) =>
      Math.min(LONGEST_PAUSE, FIRST_PAUSE * 2 ** wait),
    ).reduce((sum, pause) => sum + pause);
    expect(stateOf(db, 1)).toMatchObject({ state: "aside", cause: "500" });
    expect(clock).toBe(2 * count);
  });

  test("the wait goes on doubling while 500 and 503 take turns for one first command", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    let memory = fresh;
    const waits = [500, 503, 500, 503, 500].map((status) => {
      memory = heard(db, commands(home, [1], refused(status)), memory, at(0, 1)).memory;
      return waitOf(asked(db, lane("commands", home), memory));
    });
    expect(waits).toEqual([1, 2, 4, 8, 16].map((times) => times * FIRST_PAUSE));
    expect(stateOf(db, 1).state).toBe("waiting");
  });

  test.each([
    ["502", refused(502)],
    ["503", refused(503)],
    ["504", refused(504)],
    ["no answer", unanswered],
  ])("%s repeats the same batch after a wait, and ends a row of 500", (_, reply) => {
    const { db, home } = open();
    const until = waitingEdit(db, home, 1);
    const twice = { fails: 2, first: commandId(1) } as const;
    for (const mode of [{ mode: "together" }, { mode: "alone", until }] as const) {
      const sending = { ...mode, ...twice };
      const { memory, signal } = heard(db, commands(home, [1], reply), { ...fresh, sending });
      expect(memory.sending).toMatchObject({ ...mode, fails: 0 });
      const again = heard(db, commands(home, [1], refused(500)), memory).memory;
      expect(again.sending).toMatchObject({ ...mode, fails: 1 });
      expect(signal).toBeNull();
      expect(waitOf(asked(db, lane("commands", home), memory))).toBeGreaterThanOrEqual(1000);
    }
    expect(stateOf(db, 1).state).toBe("waiting");
  });

  test("a wait doubles to a minute, with a part of chance", () => {
    const { db, home } = open();
    const waits = [0, 1].map((chance) => {
      let memory = fresh;
      return Array.from({ length: 8 }, () => {
        memory = heard(db, commands(home, [], unanswered), memory, at(0, chance)).memory;
        return waitOf(asked(db, lane("commands", home), memory));
      });
    });
    expect(waits).toEqual([
      [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000],
      [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000],
    ]);
  });

  test("a wait is at least what the server names, and runs on the steady clock", () => {
    const { db, home } = open();
    const reply = refused(503, { retryAfter: 51 });
    const { memory } = heard(db, commands(home, [], reply), fresh, at(7000));
    expect(waitOf(asked(db, lane("commands", home), memory, at(8000, 0, T + 9 * DAY)))).toBe(
      50_000,
    );
  });

  test("a changed epoch asks for the libraries and keeps the edit", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    const problem: Problem = { code: "epoch_changed" };
    const { memory, signal } = heard(db, commands(home, [1], refused(409, { problem })));
    expect(signal).toBe("ask libraries");
    expect(memory.sending).toEqual(together);
    expect(waitOf(asked(db, lane("commands", home), memory))).toBeGreaterThan(0);
    expect(stateOf(db, 1).state).toBe("waiting");
  });

  test("an old client is told, and keeps the edit", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    const problem: Problem = { code: "client_too_old", lowest: 2 };
    expect(heard(db, commands(home, [1], refused(426, { problem })))).toEqual({
      memory: fresh,
      signal: "too old",
    });
    expect(stateOf(db, 1).state).toBe("waiting");
  });
});

describe("a lost right", () => {
  const order: Problem = { code: "delete_copy" };
  const cases = [
    ["a session that is not live", live, refused(401), "refresh"],
    ["an ended session", ended, refused(401), "login"],
    ["an order to delete", live, refused(401, { problem: order }), "erase"],
    ["a missing right", live, refused(403, { problem: { code: "denied" } }), "ask libraries"],
  ] as const;

  const withFile = (session: Session = live) => {
    const { db, home } = open(session);
    waitingEdit(db, home, 1);
    db.change((tx) => {
      const sha256 = bytes("ab".repeat(32));
      tx.run("insert into file(sha256, size) values(?, 1)", sha256);
      tx.run(
        "insert into upload(uid, library, attachment, sha256, filename, content_type, state) values(randomblob(16), ?, ?, ?, 'a', 'b', 'waiting')",
        home,
        record(tx, home, 2, "attachment"),
        sha256,
      );
    });
    return { db, home };
  };
  const filesOf = (db: Db) => db.look((look) => look.all("select state from upload"));

  test.each(cases)("%s keeps the library, its edit and its file", (_, session, reply, signal) => {
    const { db, home } = withFile(session);
    for (const exchange of [
      commands(home, [1], reply),
      changes(home, reply),
      noteText(home, reply),
    ]) {
      expect(heard(db, exchange).signal).toBe(signal);
    }
    expect(homeOf(db).state).toBe("open");
    expect(stateOf(db, 1).state).toBe("waiting");
    expect(filesOf(db)).toEqual([{ state: "waiting" }]);
  });

  test("a missing right waits for a minute", () => {
    const { db, home } = open();
    const { memory } = heard(db, commands(home, [], refused(403)));
    expect(waitOf(asked(db, lane("commands", home), memory))).toBe(60_000);
  });

  test("a library out of reach is hidden, and none of its lanes asks", () => {
    for (const exchange of [
      (home: LocalLibrary) => commands(home, [1], refused(404)),
      (home: LocalLibrary) => changes(home, refused(404)),
    ]) {
      const { db, home } = withFile();
      const committed = learn(db, exchange(home), fresh, at(0));
      expect(committed.value.signal).toBe("ask libraries");
      expect(committed.notice.state).toBe(true);
      expect(homeOf(db).state).toBe("hidden");
      expect(stateOf(db, 1).state).toBe("waiting");
      expect(filesOf(db)).toEqual([{ state: "waiting" }]);
      expect(lanes(db)).toEqual([{ of: "libraries" }, { of: "upload" }, { of: "fileText" }]);
      for (const of of ["commands", "aside", "changes", "text"] as const) {
        expect(asked(db, lane(of, home))).toEqual({ wait: null });
      }
    }
  });

  test("a missing text hides nothing", () => {
    const { db, home } = open();
    const { memory, signal } = heard(db, noteText(home, refused(404)));
    expect(signal).toBe("ask libraries");
    expect(homeOf(db).state).toBe("open");
    expect(waitOf(asked(db, lane("text", home), memory))).toBeGreaterThan(0);
  });

  test.each(["hidden", "lost", "halted"])("a library that is %s sends nothing", (state) => {
    const { db, home } = open();
    const seq = waitingEdit(db, home, 2);
    waitingEdit(db, home, 1, { sent: 0 });
    db.change((tx) => {
      step(tx, seq, "aside");
      return tx.run("update library set state = ?", state);
    });
    expect(lanes(db)).toEqual([{ of: "libraries" }, { of: "upload" }, { of: "fileText" }]);
    for (const of of ["commands", "aside", "changes", "text"] as const) {
      expect(asked(db, lane(of, home))).toEqual({ wait: null });
    }
    expect(stateOf(db, 1)).toMatchObject({ state: "waiting", sent: 0 });
  });

  test("a library that is lost or halted does not become hidden", () => {
    for (const state of ["lost", "halted"]) {
      const { db, home } = open();
      db.change((tx) => tx.run("update library set state = ?", state));
      heard(db, commands(home, [], refused(404)));
      expect(homeOf(db).state).toBe(state);
    }
  });

  test.each([ended, { state: "none" }] as const)(
    "nothing is asked without a live session",
    (session) => {
      const { db } = open(session);
      for (const each of lanes(db)) {
        expect(asked(db, each)).toEqual({ wait: null });
      }
    },
  );
});

describe("the list of the libraries", () => {
  test("is asked at the start and every half minute", () => {
    const { db } = open();
    expect(callOf(asked(db, { of: "libraries" }))).toEqual({
      route: "libraries",
      lane: { of: "libraries" },
      request: {},
    });
    const { memory } = heard(db, listed(askList(db), list(0)), fresh, at(5000));
    expect(asked(db, { of: "libraries" }, memory, at(6000))).toEqual({ wait: 29_000 });
    expect(callOf(asked(db, { of: "libraries" }, memory, at(35_000)))).toMatchObject({
      route: "libraries",
    });
  });

  test("does not ask for itself when it is refused", () => {
    const { db } = open();
    for (const status of [403, 404, 409]) {
      const { memory, signal } = heard(db, listed(askList(db), refused(status)));
      expect(signal).toBeNull();
      expect(waitOf(asked(db, { of: "libraries" }, memory))).toBeGreaterThan(0);
    }
  });

  test("is learned once, and only from the last request of this owner", () => {
    const driver = testDriver();
    const before = openDb(driver, project);
    before.change((tx) => keepSession(tx, live));
    const epochOf = (db: Db) =>
      db.look((look) => look.all("select e.uid from copy c join epoch e on e.rank = c.epoch"));
    const earlier = askList(before);
    const db = openDb(driver.reopen(), project);
    const givenUp = askList(db);
    const last = askList(db);
    for (const call of [earlier, givenUp]) {
      expect(heard(db, listed(call, list(0, epochs[1])))).toEqual({ memory: fresh, signal: null });
    }
    expect(epochOf(db)).toEqual([]);
    heard(db, listed(last, list(0)));
    heard(db, listed(last, list(0, epochs[1])));
    expect(epochOf(db)).toEqual([{ uid: bytes(epochs[0]) }]);
  });

  test("says nothing about the time of a library", () => {
    const { db } = open();
    heard(db, listed(askList(db), list(0)));
    expect(homeOf(db).skew).toBe(0);
  });
});

describe("the groups", () => {
  const teamId = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;
  const withGroup = (
    flags: Partial<Record<"write" | "write_files", boolean>> = {},
  ): ReplyTo<"libraries"> => {
    const reply = list(0) as Extract<ReplyTo<"libraries">, { kind: "answer" }>;
    const shared = {
      ...known(reply.answer.libraries[0]),
      id: groupId,
      kind: "group" as const,
      group: teamId,
      ...flags,
    };
    return {
      ...reply,
      answer: { ...reply.answer, libraries: [...reply.answer.libraries, shared] },
    };
  };
  const group = (version: number, more: Partial<Group> = {}): Group => ({
    groupID: teamId,
    libraryID: groupId,
    ownerUserID: account,
    version,
    name: "Rivers",
    description: "",
    url: "",
    libraryEditing: "members",
    fileEditing: "members",
    ...more,
  });
  type GroupsCall = Extract<Call, { route: "groups" }>;
  const askGroups = (db: Db): GroupsCall => {
    const step = asked(db, { of: "groups" });
    if (!("call" in step) || step.call.route !== "groups") {
      throw new Error("the groups are not asked for");
    }
    return step.call;
  };
  const told = (call: GroupsCall, reply: ReplyTo<"groups"> | Group[]): Exchange => ({
    ...times,
    to: "groups",
    call,
    reply:
      "kind" in reply ? reply : { kind: "answer", answer: reply, date: new Date(T).toUTCString() },
  });
  const isDue = (db: Db) => lanes(db).some(({ of }) => of === "groups");
  const kept = (db: Db) =>
    db.look((look) => look.one<{ value: string }>("select value from meta where key = 'groups'"));

  test("are asked for after a list that has a group, and not after one without", () => {
    const { db } = open();
    heard(db, listed(askList(db), list(0)));
    expect(isDue(db)).toBe(false);
    expect(asked(db, { of: "groups" })).toEqual({ wait: null });
    heard(db, listed(askList(db), withGroup()));
    expect(isDue(db)).toBe(true);
    expect(askGroups(db)).toEqual({ route: "groups", lane: { of: "groups" }, request: {} });
  });

  test("are stored, and asked for again only after the next list", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    const learnt = learn(db, told(askGroups(db), [group(1)]), fresh, at(0));
    expect(learnt.value.memory).toEqual(fresh);
    expect(learnt.notice.state).toBe(true);
    expect(JSON.parse(known(kept(db)).value)).toEqual([group(1)]);
    expect(isDue(db)).toBe(false);
    heard(db, listed(askList(db), withGroup()));
    expect(isDue(db)).toBe(true);
  });

  test("stay due when a list arrived after they were asked for", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    const early = askGroups(db);
    heard(db, listed(askList(db), withGroup()));
    heard(db, told(early, [group(1)]));
    expect(isDue(db)).toBe(true);
    heard(db, told(askGroups(db), [group(1)]));
    expect(isDue(db)).toBe(false);
  });

  test("ask for the list again when a group is new or has another version than the stored one", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    expect(heard(db, told(askGroups(db), [group(1)])).signal).toBe("ask libraries");
    heard(db, listed(askList(db), withGroup()));
    expect(heard(db, told(askGroups(db), [group(1)])).signal).toBeNull();
    heard(db, listed(askList(db), withGroup()));
    expect(heard(db, told(askGroups(db), [group(2)])).signal).toBe("ask libraries");
  });

  test("are forgotten with the last group of the list", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    heard(db, told(askGroups(db), [group(1)]));
    heard(db, listed(askList(db), list(0)));
    expect(kept(db)).toBeUndefined();
    expect(isDue(db)).toBe(false);
  });

  test("keep the name of a group that is missing until the list lacks its library", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    heard(db, told(askGroups(db), [group(1)]));
    heard(db, listed(askList(db), withGroup()));
    expect(heard(db, told(askGroups(db), [])).signal).toBeNull();
    expect(JSON.parse(known(kept(db)).value)).toEqual([group(1)]);
    const { answer, ...reply } = withGroup() as Extract<ReplyTo<"libraries">, { kind: "answer" }>;
    const other = {
      ...known(answer.libraries[1]),
      id: "7b3d1f5e-2a4c-4e68-9f0b-c1d3e5a7f902" as LibraryId,
    };
    const libraries = [known(answer.libraries[0]), other];
    heard(db, listed(askList(db), { ...reply, answer: { ...answer, libraries } }));
    expect(JSON.parse(known(kept(db)).value)).toEqual([]);
  });

  describe("tell a role only when the flags and the rules belong together", () => {
    const [closed, all] = [
      { write: false, write_files: false },
      { write: true, write_files: true },
    ];
    const byAdmins = { libraryEditing: "admins", fileEditing: "members" } as const;
    const byMembers = { libraryEditing: "members", fileEditing: "members" } as const;
    const of = (version: number, rules: Partial<Group>) => [
      group(version, { ownerUserID: otherAccount, ...rules }),
    ];
    const around = { now: 0, stored: true, persistent: true, online: true } as never;
    const roleOf = (db: Db) => {
      const rows = db.look((look) => read(look, { ask: "libraries" }, new Map() as never, around));
      const rights = known(rows.find(({ kind }) => kind === "group")).rights;
      expect(rights.settings).toBe(rights.role === "admin");
      return rights.role;
    };
    const started = (flags: typeof all, rules: Partial<Group>) => {
      const { db } = open();
      const lists = (flags: typeof all) => {
        heard(db, listed(askList(db), withGroup(flags)));
        return roleOf(db);
      };
      const groups = (version: number, rules: Partial<Group>) => {
        const { signal } = heard(db, told(askGroups(db), of(version, rules)));
        return [roleOf(db), signal];
      };
      expect(lists(flags)).toBeNull();
      expect(groups(1, rules)).toEqual([null, "ask libraries"]);
      const role = lists(flags);
      expect(groups(1, rules)).toEqual([role, null]);
      return { db, role, lists, groups };
    };

    test("a member stays none when a rule opens the library", () => {
      const { db, role, lists, groups } = started(closed, byAdmins);
      expect(role).toBe("member");
      expect(lists(all)).toBeNull();
      heard(db, told(askGroups(db), refused(503)));
      expect(lists(all)).toBeNull();
      expect(groups(2, byMembers)).toEqual([null, "ask libraries"]);
      expect(lists(all)).toBeNull();
      expect(groups(2, byMembers)).toEqual([null, null]);
    });

    test("a member stays none when a rule closes the library after the list", () => {
      const { lists, groups } = started(all, byMembers);
      expect(lists(all)).toBeNull();
      expect(groups(2, byAdmins)).toEqual([null, "ask libraries"]);
      expect(lists(closed)).toBeNull();
      expect(groups(2, byAdmins)).toEqual([null, "ask libraries"]);
      expect(lists(closed)).toBe("member");
    });

    test("a rule that closes the library between the first list and the first groups", () => {
      const { db } = open();
      heard(db, listed(askList(db), withGroup(all)));
      heard(db, told(askGroups(db), of(2, byAdmins)));
      expect(roleOf(db)).toBeNull();
    });

    test("a list that was asked for before the groups came tells nothing about them", () => {
      const { db } = started(all, byMembers);
      heard(db, listed(askList(db), withGroup(all)));
      const early = askList(db);
      heard(db, told(askGroups(db), of(2, byAdmins)));
      heard(db, listed(early, withGroup(all)));
      expect(roleOf(db)).toBeNull();
    });

    test("an admin stays one while the rules change and both tell it", () => {
      const { role, lists, groups } = started(all, byAdmins);
      expect(role).toBe("admin");
      expect(lists(all)).toBe("admin");
      expect(groups(2, { libraryEditing: "admins", fileEditing: "admins" })).toEqual([
        "admin",
        "ask libraries",
      ]);
      expect(lists(all)).toBe("admin");
    });

    test("a member who becomes an admin is told so after the next list", () => {
      const { lists, groups } = started(closed, byAdmins);
      expect(lists(all)).toBeNull();
      expect(groups(2, byAdmins)).toEqual([null, "ask libraries"]);
      expect(lists(all)).toBe("admin");
    });
  });

  test("stay due and wait after a refusal and after no answer", () => {
    for (const reply of [refused(503), refused(403), unanswered]) {
      const { db } = open();
      heard(db, listed(askList(db), withGroup()));
      const { memory } = heard(db, told(askGroups(db), reply));
      expect(isDue(db)).toBe(true);
      expect(waitOf(asked(db, { of: "groups" }, memory))).toBeGreaterThan(0);
      expect(kept(db)).toBeUndefined();
    }
  });

  test("end the session's requests like any other route", () => {
    const { db } = open();
    heard(db, listed(askList(db), withGroup()));
    expect(heard(db, told(askGroups(db), refused(401))).signal).toBe("refresh");
    expect(heard(db, told(askGroups(db), refused(426))).signal).toBe("too old");
  });
});

describe("the lane of the commands", () => {
  test("sends what waits and records that it was sent", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1, { sent: 0 });
    expect(stateOf(db, 1).sent).toBe(0);
    expect(callOf(asked(db, lane("commands", home)))).toMatchObject({
      route: "commands",
      lane: lane("commands", home),
      request: { params, body: { epoch: epochs[0], commands: [command(1)] } },
    });
    expect(stateOf(db, 1).sent).toBe(1);
    db.change((tx) => tx.run("update edit set state = 'refused', cause = 'conflict'"));
    expect(asked(db, lane("commands", home))).toEqual({ wait: null });
  });

  test("an answer ends its edits, raises the head and gives the time of the server", () => {
    const { db, home } = open();
    const last = waitingEdit(db, home, 1);
    const sending = { mode: "alone", until: last, fails: 2 } as const;
    const exchange = commands(home, [1], answer([applied(1, 7)]));
    const behind = { sent: (T + 3 * DAY) as DeviceMs, received: (T + 3 * DAY) as DeviceMs };
    const before: Memory = { ...fresh, sending, misses: 3 };
    const { memory, signal } = heard(db, { ...exchange, ...behind }, before);
    expect(memory).toEqual(fresh);
    expect(signal).toBeNull();
    expect(stateOf(db, 1).state).toBe("applied");
    expect(homeOf(db).head).toBe(7);
    expect(Math.abs(homeOf(db).skew + 3 * DAY)).toBeLessThanOrEqual(1000);
  });

  test("an answer that the copy already holds drops the text at once", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    const theirs = {
      number: 7 as ChangeNumber,
      command: commandId(9),
      record: recordId(1),
      kind: "item",
      account,
      cells: { title: "A title" },
    } as const;
    heard(db, changes(home, page(0, 7, 7, { changes: [theirs] })));
    const equal = { ...applied(1, 7), version: commandId(9) };
    heard(db, commands(home, [1], answer([equal])));
    const text = db.look((look) => look.one("select state, command from edit"));
    expect(text).toEqual({ state: "applied", command: null });
  });

  test("goes on alone up to the last command of the failed batch", () => {
    const { db, home } = open();
    const [, until] = [waitingEdit(db, home, 1), waitingEdit(db, home, 2)];
    const alone: Memory = { ...fresh, sending: { mode: "alone", until, fails: 1 } };
    const { memory } = heard(db, commands(home, [1], answer([applied(1)])), alone);
    expect(memory.sending).toEqual({ mode: "alone", until, fails: 0 });
    expect(heard(db, commands(home, [2], answer([applied(2)])), memory).memory.sending).toEqual({
      mode: "together",
      fails: 0,
    });
  });

  test("an answer of another epoch changes nothing", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1);
    db.change((tx) => copy(tx, home, epochs[1]));
    const before: Memory = { ...fresh, sending: { mode: "together", fails: 2 } };
    expect(heard(db, commands(home, [1], answer([applied(1)])), before)).toEqual({
      memory: before,
      signal: null,
    });
    expect(stateOf(db, 1).state).toBe("waiting");
    expect(homeOf(db).head).toBe(0);
  });

  test("a failure of an edit that the feed proved in the meantime changes nothing", () => {
    const { db, home } = open();
    const seq = waitingEdit(db, home, 1);
    db.change((tx) => step(tx, seq, "applied"));
    const twice = { fails: 2, first: commandId(1) } as const;
    const alone: Memory = { ...fresh, sending: { mode: "alone", until: seq, ...twice } };
    heard(db, commands(home, [1], refused(500)), alone);
    expect(stateOf(db, 1)).toMatchObject({ state: "applied", cause: null });
  });

  test("an early edit waits on the clock of the server, whatever the device shows", () => {
    const { db, home } = open();
    waitingEdit(db, home, 1, { time: T + 3 * DAY });
    db.change((tx) => tx.run("update library set skew = ?", -3 * DAY));
    const ahead = at(0, 0, T + 3 * DAY);
    const early: ReplyTo<"commands"> = {
      kind: "answer",
      answer: { epoch: epochs[0], outcomes: [{ id: commandId(1), result: "early" }] },
      date: null,
    };
    const { memory } = heard(db, commands(home, [1], early), fresh, ahead);
    expect(asked(db, lane("commands", home), memory, ahead)).toEqual({ wait: 3_600_000 });
    const later = at(0, 0, T + 5 * DAY);
    expect(callOf(asked(db, lane("commands", home), memory, later))).toMatchObject({
      route: "commands",
    });
  });

  test("looks again when an early edit may go, and at least every hour", () => {
    const { db, home } = open();
    const seq = waitingEdit(db, home, 1);
    const due = (ms: number) => db.change((tx) => tx.run("update edit set due = ?", T + ms));
    expect(seq).toBe(1);
    due(5000);
    expect(asked(db, lane("commands", home))).toEqual({ wait: 5000 });
    due(400 * DAY);
    expect(asked(db, lane("commands", home))).toEqual({ wait: 3_600_000 });
  });
});

describe("the lane of the edits put aside", () => {
  const putAside = (db: Db, home: LocalLibrary, n: number, due: number, time = T) => {
    const seq = waitingEdit(db, home, n, { time });
    db.change((tx) => {
      step(tx, seq, "aside");
      tx.run("update edit set due = ? where seq = ?", due, seq);
    });
  };

  test("sends one alone when its time has come", () => {
    const { db, home } = open();
    putAside(db, home, 1, T + 60_000);
    putAside(db, home, 2, T + 60_000);
    expect(asked(db, lane("aside", home))).toEqual({ wait: 60_000 });
    const call = callOf(asked(db, lane("aside", home), fresh, at(60_000)));
    expect(call).toMatchObject({
      route: "commands",
      lane: lane("aside", home),
      request: { params, body: { epoch: epochs[0], commands: [command(1)] } },
    });
  });

  test("looks again every hour while one cannot go yet", () => {
    const { db, home } = open();
    putAside(db, home, 1, T - 1, T + 3 * DAY);
    expect(asked(db, lane("aside", home))).toEqual({ wait: 3_600_000 });
  });

  test("a failure of any kind puts it aside for longer", () => {
    for (const status of [400, 413, 500]) {
      const { db, home } = open();
      putAside(db, home, 1, T);
      const { memory } = heard(db, commands(home, [1], refused(status), "aside"));
      expect(memory).toEqual(fresh);
      expect(stateOf(db, 1)).toMatchObject({ state: "aside", cause: String(status) });
      expect(waitOf(asked(db, lane("aside", home)))).toBeGreaterThanOrEqual(60_000);
    }
  });

  test("an outcome ends it", () => {
    const { db, home } = open();
    putAside(db, home, 1, T);
    heard(db, commands(home, [1], answer([applied(1)]), "aside"));
    expect(stateOf(db, 1).state).toBe("applied");
  });
});

describe("the lane of the changes", () => {
  const query = (step: Step) => {
    const call = callOf(step);
    return typeof call === "object" && call?.route === "changes" ? call.request.query : call;
  };
  const load = (db: Db, home: LocalLibrary, cursor: number, head = cursor) =>
    db.change((tx) => {
      tx.run("update copy set goal = ?, cursor = ?", cursor, cursor);
      tx.run("update library set head = ?, shown = (select max(id) from copy)", head);
      return home;
    });

  test("an empty library gets one page and is shown", () => {
    const { db, home } = open();
    expect(query(asked(db, lane("changes", home)))).toEqual({ epoch: epochs[0], after: 0 });
    const { memory } = heard(db, changes(home, page(0, 0, 0)));
    expect(homeOf(db).shown).not.toBeNull();
    expect(asked(db, lane("changes", home), memory)).toEqual({ wait: null });
  });

  test("asks while the head differs from the cursor", () => {
    const { db, home } = open();
    load(db, home, 90);
    expect(asked(db, lane("changes", home))).toEqual({ wait: null });
    for (const head of [60, 95]) {
      db.change((tx) => tx.run("update library set head = ?", head));
      expect(query(asked(db, lane("changes", home)))).toEqual({ epoch: epochs[0], after: 90 });
    }
  });

  test("a server that fell behind stops the library", () => {
    const { db, home } = open();
    load(db, home, 90);
    heard(db, listed(askList(db), list(60)));
    expect(homeOf(db)).toMatchObject({ state: "open", head: 60 });
    expect(query(asked(db, lane("changes", home)))).toMatchObject({ after: 90 });
    heard(db, changes(home, page(90, 60, 60)));
    expect(homeOf(db).state).toBe("halted");
    for (const of of ["commands", "aside", "changes", "text"] as const) {
      expect(asked(db, lane(of, home))).toEqual({ wait: null });
    }
  });

  test("a list that was overtaken stops nothing", () => {
    const { db, home } = open();
    load(db, home, 90);
    heard(db, listed(askList(db), list(60)));
    heard(db, changes(home, page(90, 95, 95)));
    expect(homeOf(db)).toMatchObject({ state: "open", head: 95 });
    expect(asked(db, lane("changes", home))).toEqual({ wait: null });
  });

  const reload = (db: Db, home: LocalLibrary, head: number) => {
    load(db, home, 90);
    db.change((tx) => copy(tx, home));
    heard(db, changes(home, page(0, 60, head)));
    heard(db, listed(askList(db), list(60)));
  };

  test("a server that fell behind stops the library while a second copy loads", () => {
    const { db, home } = open();
    reload(db, home, 60);
    expect(query(asked(db, lane("changes", home)))).toMatchObject({ after: 90 });
    heard(db, changes(home, page(90, 90, 60)));
    expect(homeOf(db).state).toBe("halted");
  });

  test("a list that was overtaken stops nothing while a second copy loads", () => {
    const { db, home } = open();
    reload(db, home, 95);
    expect(query(asked(db, lane("changes", home)))).toMatchObject({ after: 95 });
    heard(db, changes(home, page(95, 95, 95)));
    expect(homeOf(db)).toMatchObject({ state: "open", head: 95 });
    expect(query(asked(db, lane("changes", home)))).toMatchObject({ after: 60 });
  });

  const cursorOf = (db: Db) =>
    db.look((look) =>
      look.all<{ cursor: number }>("select cursor from copy order by id").map((row) => row.cursor),
    );
  const bulk = () => {
    const db = openDb(testDriver(), project);
    const home = db.change((tx) => {
      keepSession(tx, live);
      const made = library(tx);
      copy(tx, made, epochs[0], 1);
      return made;
    }).value;
    return { db, home };
  };

  test("the first load commits eight pages at once", () => {
    const { db, home } = bulk();
    let memory = fresh;
    for (let at = 0; at < 80; at += 10) {
      expect(query(asked(db, lane("changes", home), memory))).toMatchObject({ after: at });
      expect(cursorOf(db)).toEqual([0]);
      memory = heard(db, changes(home, page(at, at + 10, 95)), memory).memory;
    }
    expect(cursorOf(db)).toEqual([80]);
    memory = heard(db, changes(home, page(80, 90, 95)), memory).memory;
    expect(cursorOf(db)).toEqual([80]);
    expect(homeOf(db).shown).toBeNull();
    memory = heard(db, changes(home, page(90, 95, 95)), memory).memory;
    expect(cursorOf(db)).toEqual([95]);
    expect(homeOf(db).shown).not.toBeNull();
    expect(asked(db, lane("changes", home), memory)).toEqual({ wait: null });
  });

  test("pages that wait for a commit do not reach another epoch", () => {
    const { db, home } = bulk();
    const { memory } = heard(db, changes(home, page(0, 10, 95)));
    db.change((tx) => copy(tx, home, epochs[1], 1));
    expect(query(asked(db, lane("changes", home), memory))).toEqual({
      epoch: epochs[1],
      after: 0,
    });
    const late = heard(db, changes(home, page(0, 95, 95)), memory).memory;
    heard(db, changes(home, page(0, 5, 5, { epoch: epochs[1] })), late);
    expect(cursorOf(db)).toEqual([0, 5]);
  });

  test("a page gives the time of the server", () => {
    const { db, home } = open();
    const behind = { sent: (T - 3 * DAY) as DeviceMs, received: (T - 3 * DAY) as DeviceMs };
    heard(db, { ...changes(home, page(0, 0, 0)), ...behind });
    expect(Math.abs(homeOf(db).skew - 3 * DAY)).toBeLessThanOrEqual(1000);
  });

  test("the second in which the server answers changes nothing", () => {
    const { db, home } = open();
    const of = (by: number) => ({ sent: (T + by) as DeviceMs, received: (T + by) as DeviceMs });
    heard(db, { ...changes(home, page(0, 0, 0)), ...of(-DAY) });
    const { skew } = homeOf(db);
    for (const by of [-DAY, -DAY + 499, -DAY + 999]) {
      const { notice } = learn(db, { ...changes(home, page(0, 0, 0)), ...of(by) }, fresh, at(0));
      expect(notice.state).toBe(false);
      expect(homeOf(db).skew).toBe(skew);
    }
    heard(db, { ...changes(home, page(0, 0, 0)), ...of(-DAY + 5000) });
    expect(homeOf(db).skew).toBe(skew - 5000);
  });
});

describe("the lane of the large notes", () => {
  const withNote = () => {
    const { db, home } = open();
    const entry = {
      number: 1 as ChangeNumber,
      command: commandId(9),
      record: recordId(1),
      kind: "note",
      account,
      cells: { purged: false, parent: null },
      large: ["text"],
    } as const;
    const read = page(0, 1, 1, { changes: [{ ...entry, large: ["text"] }] });
    heard(db, changes(home, read));
    return { db, home };
  };
  const text = (version: CommandId, epoch: Epoch = epochs[0]): ReplyTo<"noteText"> => ({
    kind: "answer",
    answer: { epoch, version, number: 1 as ChangeNumber, text: "A text" },
    date: new Date(T).toUTCString(),
  });

  test("asks for a missing text until it is there", () => {
    const { db, home } = withNote();
    expect(callOf(asked(db, lane("text", home)))).toEqual({
      route: "noteText",
      lane: lane("text", home),
      request: { params: { library: homeId, note: recordId(1) } },
    });
    const learnt = heard(db, noteText(home, text(commandId(9))));
    expect(learnt).toEqual({ memory: fresh, signal: null });
    expect(asked(db, lane("text", home))).toEqual({ wait: null });
  });

  test("the tabs hear of another time of the server", () => {
    const { db, home } = withNote();
    const answered = noteText(home, text(commandId(9)));
    const off = { sent: (T + DAY) as DeviceMs, received: (T + DAY) as DeviceMs };
    expect(learn(db, { ...answered, ...off }, fresh, at(0)).notice.state).toBe(true);
    expect(learn(db, { ...answered, ...off }, fresh, at(0)).notice.state).toBe(false);
  });

  test("a text that does not fit the copy waits for the changes", () => {
    for (const reply of [text(commandId(8)), text(commandId(9), epochs[1])]) {
      const { db, home } = withNote();
      const { memory, signal } = heard(db, noteText(home, reply));
      expect(signal).toBe("ask libraries");
      expect(waitOf(asked(db, lane("text", home), memory))).toBeGreaterThan(0);
      expect(callOf(asked(db, lane("text", home), memory, at(2000)))).toMatchObject({
        route: "noteText",
      });
    }
  });
});

test("each open library has four lanes", () => {
  const { db, home } = open();
  expect(lanes(db)).toEqual([
    { of: "libraries" },
    { of: "upload" },
    { of: "fileText" },
    lane("commands", home),
    lane("aside", home),
    lane("changes", home),
    lane("text", home),
  ]);
});
