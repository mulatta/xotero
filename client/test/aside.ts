import {
  type ChangeNumber,
  type CommandId,
  type Libraries,
  limits,
  type UserId,
} from "../src/api/generated.ts";
import { type Aside, buildOf } from "../src/core/aside.ts";
import type { Drafted, Many } from "../src/core/command.ts";
import { openDb } from "../src/core/db.ts";
import { add, putAside, retryAside, serverBuild } from "../src/core/log.ts";
import { keepSession } from "../src/core/session.ts";
import {
  type Call,
  type Exchange,
  fresh,
  type Lane,
  learn,
  next,
  type ReplyTo,
} from "../src/core/sync.ts";
import {
  DAY,
  type DeviceMs,
  type Moment,
  mint,
  type ServerMs,
  type SteadyMs,
} from "../src/core/time.ts";
import { project } from "../src/core/view.ts";
import { testDriver } from "./driver.ts";
import { copy, epochs, homeId, known, library, recordId } from "./rows.ts";
import { dice } from "./schedule.ts";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const account = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const named = ["one", "two", "three", null] as const;
const passes = [
  1000,
  20_000,
  MINUTE,
  5 * MINUTE,
  20 * MINUTE,
  45 * MINUTE,
  2 * HOUR,
  9 * HOUR,
  DAY,
];
const jumps = [2 * MINUTE, -2 * MINUTE, 90 * MINUTE, -90 * MINUTE, 3 * DAY, -3 * DAY];

type Named = (typeof named)[number] | undefined;
type Why = "its interval ran out" | "it got no answer yet" | "the server changed";
type Silence = "a 503" | "no answer" | "a restart";

interface Edit {
  readonly id: CommandId;
  readonly name: string;
  readonly time: number;
  readonly on: Edit | null;
  state: "behind" | "aside" | "done";
  ordinary: { readonly at: number; readonly failures: number };
  hasExtraFailed: boolean;
  failedBy: Named;
  owed: { readonly since: Why; after: Silence | null } | null;
  hour: number | null;
}

interface Flying {
  readonly edit: Edit;
  readonly call: Extract<Call, { route: "commands" }>;
  readonly left: number;
  known: Exchange["build"];
  listed: Named;
  reached: Named;
  isListedAgain: boolean;
}

export function play(seed: number, steps: number): ReadonlySet<string> {
  const { roll, below, chance, one } = dice(seed);
  const trace: string[] = [];
  const reached = new Set<string>();
  const say = (what: string) => {
    trace.push(`${trace.length} ${what}`);
  };
  const fail = (what: string): never => {
    throw new Error(`seed ${seed}: ${what}\n${trace.join("\n")}`);
  };

  const db = openDb(testDriver(), project);
  const home = db.change((tx) => {
    keepSession(tx, {
      state: "live",
      access: `xoa${"0".repeat(64)}` as never,
      refresh: `xor${"0".repeat(64)}` as never,
      until: Number.MAX_SAFE_INTEGER as DeviceMs,
    });
    const made = library(tx);
    copy(tx, made);
    return made;
  }).value;
  const lane: Lane = { of: "aside", library: home };

  let device = START;
  let steady = 0;
  let skew = 0;
  let build: Named;
  let before: Named;
  let memory = fresh;
  let flying: Flying | null = null;
  let numbers = 0;

  const server = () => device + skew;
  const moment = (): Moment => ({
    device: device as DeviceMs,
    steady: steady as SteadyMs,
    chance: roll(),
    random: new Uint8Array(10),
  });
  const times = () => ({ sent: device as DeviceMs, received: device as DeviceMs });

  const names = (now: (typeof named)[number]) => {
    const asked = next(db, { of: "libraries" }, fresh, moment()).value;
    if (!("call" in asked) || asked.call.route !== "libraries") {
      return fail("the list is not asked for");
    }
    const listed = {
      ...(now === null ? {} : { build: now }),
      epoch: epochs[0],
      account,
      libraries: [
        {
          id: homeId,
          kind: "personal",
          group: null,
          role: "owner",
          head: 0 as ChangeNumber,
          write: true,
          files: true,
          write_files: true,
        },
      ],
    } as Libraries;
    const reply: ReplyTo<"libraries"> = { kind: "answer", answer: listed, date: null };
    const exchange = { ...times(), build: db.look(serverBuild), call: asked.call, reply };
    learn(db, { ...exchange, to: "libraries" }, fresh, moment());
    const isOther = now !== build;
    before = isOther ? build : before;
    build = now;
    say(`a list names ${now === null ? "no build" : now}`);
    reached.add(now === null ? "a list names no build" : "a list names a build");
    if (flying !== null && isOther && flying.listed === build) {
      flying.isListedAgain = true;
    }
  };

  const pause = (cause: Aside, failures: number) =>
    cause === "500" ? Math.min(HOUR, MINUTE * 2 ** failures) : DAY;
  const isExpired = (edit: Edit) => edit.time <= server() - limits.validMillis;
  const isTooEarly = (edit: Edit) => edit.time > server() + limits.aheadMillis;
  const isBlocked = ({ on }: Edit) => on !== null && on.state !== "done" && !isExpired(on);
  const canGo = (edit: Edit) => !isExpired(edit) && !isTooEarly(edit) && !isBlocked(edit);
  const isChanged = (edit: Edit) => edit.failedBy !== undefined && edit.failedBy !== build;
  const isHourOver = (edit: Edit) => edit.hour === null || Math.abs(device - edit.hour) >= HOUR;
  const whyOf = (edit: Edit): Why | null => {
    if (edit.owed !== null) {
      return "it got no answer yet";
    }
    if (server() >= edit.ordinary.at) {
      return "its interval ran out";
    }
    return isChanged(edit) && isHourOver(edit) ? "the server changed" : null;
  };
  const fails = (edit: Edit, cause: Aside, by: Named, left: number) => {
    const { at, failures } = edit.ordinary;
    edit.hasExtraFailed = left < at;
    if (!edit.hasExtraFailed) {
      edit.ordinary = { at: server() + pause(cause, failures), failures: failures + 1 };
    }
    edit.failedBy = by;
    edit.owed = null;
    edit.state = "aside";
  };
  const elsewhere = () =>
    chance(0.3) ? known(one(named.filter((each) => each !== build))) : build;

  if (chance(0.8)) {
    names("one");
  }
  const edits: Edit[] = [];
  const more = () => {
    const n = edits.length + 1;
    const roots = edits.filter((edit) => edit.on === null && edit.state !== "done");
    const on = chance(0.4) ? (one(roots) ?? null) : null;
    const age = roll();
    const time =
      age < 0.3
        ? server() - limits.validMillis + (1 + below(6)) * HOUR
        : age < 0.4
          ? server() + limits.aheadMillis + (1 + below(3)) * HOUR
          : server();
    const id = mint<CommandId>(
      time as ServerMs,
      Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, n >> 8, n]),
    );
    const item = recordId(on === null ? n : edits.indexOf(on) + 1);
    const draft =
      on === null
        ? { type: "item.create", item, values: {} }
        : { type: "item.tag", item, tag: `tag ${n}`, present: true, base: { version: null } };
    db.change((tx) => add(tx, home, [{ ...draft, id }] as unknown as Many<Drafted>, []));
    const edit: Edit = {
      id,
      name: `edit ${n}`,
      time,
      on,
      state: "behind",
      ordinary: { at: 0, failures: 0 },
      hasExtraFailed: false,
      failedBy: undefined,
      owed: null,
      hour: null,
    };
    edits.push(edit);
    if (on === null || chance(0.5)) {
      const cause = one(["400", "413", "500"] as const) ?? "400";
      const by = chance(0.2) ? before : build;
      const known = by === undefined ? null : buildOf(by ?? undefined);
      db.change((tx) => putAside(tx, id, cause, server() as ServerMs, known));
      fails(edit, cause, by, server());
      const sent = by === build ? "" : ", by a request that left before the last update";
      say(
        `${edit.name} is put aside after ${cause}${sent}${on ? `, and it builds on ${on.name}` : ""}`,
      );
      reached.add(by === build ? "put aside" : "put aside by a request from before the update");
      if (by === undefined) {
        reached.add("put aside before the first list");
      }
    } else {
      say(`${edit.name} waits behind ${on.name}`);
    }
  };
  more();

  const broken = (expected: Edit | null, actual: Edit | null): string => {
    if (actual !== null && !canGo(actual)) {
      return `d: ${actual.name} left, and it cannot be sent`;
    }
    if (actual !== null && whyOf(actual) === null) {
      return isChanged(actual)
        ? `b, e: ${actual.name} left because of the server twice in an hour`
        : `c: ${actual.name} left before its interval, and the build that the device knows failed it`;
    }
    const went = actual === null ? "nothing" : actual.name;
    const why = expected && whyOf(expected);
    const rule =
      why === "the server changed" || why === "it got no answer yet" ? "a" : "the interval";
    return `${rule}: ${expected?.name} did not leave although ${why}, and ${went} left`;
  };

  const runs = () => {
    if (flying !== null) {
      return;
    }
    const able = edits.filter((edit) => edit.state !== "done" && canGo(edit));
    const atInterval = able.find((edit) => server() >= edit.ordinary.at);
    const expected = atInterval ?? able.find((edit) => whyOf(edit) !== null) ?? null;
    const why = expected && whyOf(expected);
    const step = next(db, lane, memory, moment()).value;
    if (memory.until > steady) {
      if ("call" in step) {
        fail("the lane sent during its wait");
      }
      reached.add(expected === null ? "waits" : `waits while an edit is due: ${why}`);
      return;
    }
    const call = "call" in step && step.call.route === "commands" ? step.call : null;
    const sent = call?.request.body.commands.map(({ id }) => id) ?? [];
    const actual = sent.length === 0 ? null : (edits.find(({ id }) => id === sent[0]) ?? null);
    if (sent.length > 1 || actual !== expected) {
      say(`the lane sends ${sent.join(", ") || "nothing"}`);
      fail(broken(expected, actual));
    }
    for (const edit of edits.filter(({ state }) => state === "aside")) {
      if (edit !== actual && isChanged(edit)) {
        const held = isExpired(edit)
          ? "it expired"
          : isTooEarly(edit)
            ? "it is too early"
            : isBlocked(edit)
              ? "it waits for one that it builds on"
              : whyOf(edit) === null
                ? "its hour is not over"
                : "another one goes first";
        reached.add(`held after the server changed: ${held}`);
      }
    }
    if (actual === null || call === null || why === null) {
      return;
    }
    say(`${actual.name} leaves because ${why}`);
    reached.add(`left: ${why}`);
    if (why === "its interval ran out" && actual.hasExtraFailed) {
      reached.add("left at its interval after an extra request failed");
    }
    if (actual.owed !== null) {
      const { since, after } = actual.owed;
      reached.add(`left again after ${after}`);
      if (since === "the server changed" && actual.failedBy === build) {
        reached.add(
          `left again after ${after}, while the list names the build that failed it before`,
        );
      }
      if (since === "its interval ran out" && server() < actual.ordinary.at) {
        reached.add(`left again after ${after}, with its interval ahead again`);
      }
    }
    if (why === "the server changed") {
      actual.hour = device;
    }
    actual.owed ??= { since: why, after: null };
    flying = {
      edit: actual,
      call,
      left: server(),
      known: db.look(serverBuild),
      listed: build,
      reached: elsewhere(),
      isListedAgain: false,
    };
  };

  const answers = () => {
    if (flying === null) {
      return;
    }
    const { edit, call, left, known: sentWith, listed, reached: sentTo, isListedAgain } = flying;
    flying = null;
    const kind = below(10);
    const refused = (status: number, retryAfter: number | null = null): ReplyTo<"commands"> => ({
      kind: "refused",
      status,
      problem: null,
      retryAfter,
    });
    const cause = one(["400", "413", "500"] as const) ?? "400";
    const applied: ReplyTo<"commands"> = {
      kind: "answer",
      answer: {
        epoch: epochs[0],
        outcomes: [
          { id: edit.id, result: "applied", number: ++numbers as ChangeNumber, version: edit.id },
        ],
      },
      date: null,
    };
    const reply: ReplyTo<"commands"> =
      kind < 5
        ? refused(Number(cause))
        : kind < 7
          ? refused(503, one([null, 30, 120]) ?? null)
          : kind < 9
            ? { kind: "unanswered" }
            : applied;
    const exchange: Exchange = { ...times(), build: sentWith, to: "commands", call, reply };
    memory = learn(db, exchange, memory, moment()).value.memory;
    if (reply === applied) {
      say(`${edit.name} is applied${edit.on ? `, which proves ${edit.on.name}` : ""}`);
      edit.state = "done";
      if (edit.on !== null) {
        edit.on.state = "done";
      }
    } else if (reply.kind === "refused" && reply.status !== 503) {
      say(`${edit.name} fails with ${cause}, sent to ${sentTo} after a list of ${listed}`);
      if (sentTo !== listed) {
        reached.add("failed on another server than the one that the list named");
      }
      if (left < edit.ordinary.at) {
        reached.add(`an extra request failed with ${cause}`);
        if (server() >= edit.ordinary.at) {
          reached.add("an extra request failed after the interval had run out");
        }
      }
      reached.add(
        listed !== build
          ? "failed after the list named another build"
          : isListedAgain
            ? "failed on the build that the list left and named again"
            : "failed while the last list was the same",
      );
      fails(edit, cause, listed, left);
    } else {
      const after = reply.kind === "refused" ? "a 503" : "no answer";
      say(`${edit.name} gets ${after}`);
      if (edit.owed !== null) {
        edit.owed.after = after;
      }
    }
  };

  const restarts = () => {
    if (flying?.edit.owed) {
      flying.edit.owed.after = "a restart";
    }
    memory = fresh;
    flying = null;
  };

  const acts: [number, () => void][] = [
    [30, runs],
    [22, answers],
    [3, more],
    [
      14,
      () => {
        const other = known(one(named.filter((each) => each !== build)));
        names(build === undefined || chance(0.6) ? other : build);
      },
    ],
    [
      18,
      () => {
        const ms = one(passes) ?? 0;
        device += ms;
        steady += ms;
        say(`${ms / 1000} s pass`);
      },
    ],
    [
      3,
      () => {
        if (flying !== null) {
          reached.add(
            flying.listed === build
              ? "a new token"
              : "a new token after the list named another build",
          );
          flying = {
            ...flying,
            known: db.look(serverBuild),
            listed: build,
            reached: elsewhere(),
            isListedAgain: false,
          };
          say(`${flying.edit.name} leaves again with a new token`);
        }
      },
    ],
    [
      3,
      () => {
        restarts();
        say("the device starts again");
      },
    ],
    [
      2,
      () => {
        restarts();
        db.change(retryAside);
        for (const edit of edits.filter(({ ordinary }) => ordinary.at > 0)) {
          edit.ordinary = { ...edit.ordinary, at: 0 };
        }
        say("the client is updated");
      },
    ],
    [
      3,
      () => {
        const ms = one(jumps) ?? 0;
        device += ms;
        say(`the clock of the device is set by ${ms / 1000} s`);
      },
    ],
    [
      3,
      () => {
        skew = one([0, HOUR, -HOUR, 2 * DAY, -2 * DAY]) ?? 0;
        db.change((tx) => tx.run("update library set skew = ?", skew));
        say(`the time of the server seems to be ${skew / 1000} s off`);
      },
    ],
  ];
  const weight = acts.reduce((sum, [share]) => sum + share, 0);

  try {
    for (let at = 0; at < steps; at += 1) {
      let left = below(weight);
      const [, act] = known(acts.find(([share]) => (left -= share) < 0));
      act();
    }
  } finally {
    db.close();
  }
  return reached;
}
