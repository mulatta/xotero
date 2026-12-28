import type {
  Command,
  CommandId,
  Epoch,
  LibraryId,
  RecordId,
  UserId,
} from "../src/api/generated.ts";
import type { Base, Drafted, Many } from "../src/core/command.ts";
import type { Committed, Db, Look, Notice, Tx } from "../src/core/db.ts";
import { bytes, type LocalLibrary, localRecord, type Seq, uuid } from "../src/core/ids.ts";
import type { Fate } from "../src/core/log.ts";
import type { Around, Orders } from "../src/core/question.ts";
import type { LibraryRow } from "../src/core/read/libraries.ts";
import type { Question } from "../src/core/read.ts";
import type { Losses, Session } from "../src/core/session.ts";
import type { Exchange, Lane, Learnt, Memory, Step } from "../src/core/sync.ts";
import type { DeviceMs, Moment, ServerMs, Skew, SteadyMs } from "../src/core/time.ts";

export const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
export const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as Epoch;
export const user = "e2f4a6b8-1c3d-4e5f-8a9b-0c1d2e3f4a5b" as UserId;
export const skew = 5_000;

const first = `insert into library(uid, kind, can_write, can_read_files, can_write_files)
  values(unhex('${home}', '-'), 'personal', 1, 1, 1) on conflict do nothing`;

export const settings = {
  retried: 0,
  sweeps: 0,
  slices: [] as number[],
  sorted: 0,
  timed: true,
  slow: (_: number) => {},
};

export class BrokenDraft extends Error {
  readonly id: CommandId;
  readonly rule = "value";

  constructor(id: CommandId) {
    super("broken");
    this.id = id;
  }
}

const session = (look: Look): Session => {
  const row = look.one<{ value: string }>("select value from meta where key = 'session'");
  return row === undefined ? { state: "none" } : JSON.parse(row.value);
};

const waiting = (look: Look) =>
  look.all<{ seq: Seq; id: Uint8Array; command: string }>(
    "select seq, id, command from edit where state = 'waiting' order by seq",
  );

export const log = {
  BrokenDraft,
  add: (tx: Tx, library: LocalLibrary, drafts: Many<Drafted>): Fate[] =>
    drafts.map((draft) => {
      const { id } = draft;
      const known = tx.one("select 1 from edit where id = ?", bytes(id));
      if (known === undefined) {
        if ("value" in draft && draft.value === "") {
          throw new BrokenDraft(id);
        }
        const item = "item" in draft ? draft.item : ("" as RecordId);
        const record = localRecord(tx, library, item, "item");
        const { base, ...rest } = { base: null, ...draft };
        tx.run(
          "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 0, ?, ?, ?, 'waiting')",
          bytes(id),
          library,
          JSON.stringify({ ...rest, base }),
          record,
          id,
        );
        tx.run(
          "insert into write select max(seq), ?, ?, ? from edit",
          record,
          id,
          JSON.stringify("value" in draft ? draft.value : null),
        );
        tx.touch(record);
        tx.tell();
      }
      return { id, fate: "saved", base: { version: id } as unknown as Base };
    }),
  dismiss: (tx: Tx, ids: readonly CommandId[]) => {
    for (const id of ids) {
      tx.run(
        "update edit set state = 'refused', cause = 'conflict' where id = ? and state = 'waiting'",
        bytes(id),
      );
      tx.run("update edit set state = 'dismissed', command = null where id = ?", bytes(id));
      tx.tell();
    }
  },
  retryAside: () => {
    settings.retried += 1;
  },
  serverBuild: () => null,
};

export const quoting = {
  quote: (): never => {
    throw new Error("the canned core stores no quotation");
  },
};

export const sync = {
  fresh: { sending: { mode: "together", fails: 0 }, pages: [], misses: 0, until: 0 },
  lanes: (db: Db): Lane[] =>
    db.look((look) => [
      { of: "libraries" },
      ...look
        .all<{ id: LocalLibrary }>("select id from library")
        .map(({ id }) => ({ of: "commands", library: id }) as const),
    ]),
  next: (db: Db, lane: Lane, memory: Memory, now: Moment): Committed<Step> =>
    db.change((tx): Step => {
      if (memory.until > now.steady) {
        return { wait: memory.until - now.steady };
      }
      if (lane.of === "libraries") {
        return { call: { route: "libraries", lane, request: {} } };
      }
      const batch = waiting(tx);
      if (batch.length === 0) {
        return { wait: null };
      }
      tx.run("update edit set sent = 1 where state = 'waiting'");
      const commands = batch.map(({ command }) => JSON.parse(command) as Command);
      return {
        call: {
          route: "commands",
          lane,
          request: { params: { library: home }, body: { epoch, commands } },
        },
      };
    }),
  learn: (db: Db, exchange: Exchange, memory: Memory, now: Moment): Committed<Learnt> =>
    db.change((tx): Learnt => {
      const { reply } = exchange;
      const later = (wait: number) => ({
        ...memory,
        misses: memory.misses + 1,
        until: (now.steady + wait) as SteadyMs,
      });
      if (reply.kind === "refused" && reply.status === 401) {
        if (reply.problem?.code === "delete_copy") {
          return { memory, signal: "erase" };
        }
        return { memory, signal: session(tx).state === "live" ? "refresh" : "login" };
      }
      if (reply.kind === "refused" && reply.status === 409) {
        return { memory: later(1_000), signal: "ask libraries" };
      }
      if (reply.kind === "refused" && reply.status === 426) {
        return { memory, signal: "too old" };
      }
      if (reply.kind !== "answer") {
        return { memory: later(1_000), signal: null };
      }
      if (exchange.to === "libraries") {
        tx.run(first);
        tx.tell();
        return { memory: later(3_600_000), signal: null };
      }
      if (exchange.to === "commands" && exchange.reply.kind === "answer") {
        tx.run("insert into epoch(uid) values(?) on conflict do nothing", bytes(epoch));
        for (const { id } of exchange.reply.answer.outcomes) {
          tx.run(
            "update edit set state = 'applied', epoch = 1, number = seq, version = id where id = ? and state = 'waiting'",
            bytes(id),
          );
        }
        tx.tell();
      }
      return { memory: { ...memory, misses: 0 }, signal: null };
    }),
};

export const read = {
  answer: (look: Look, question: Question, orders: Orders, around: Around): unknown => {
    switch (question.ask) {
      case "state": {
        const { length } = waiting(look);
        return {
          ...around,
          session: session(look).state,
          waiting: length,
          saved: around.stored || length === 0,
        };
      }
      case "libraries":
        return [
          {
            library: home,
            skew: (settings.timed ? skew : 0) as Skew,
            shown: false,
            loading: { cursor: 0, goal: settings.timed ? 9 : null },
          } as LibraryRow,
        ];
      case "record": {
        const row = look.one<{ value: string }>(
          "select w.value from write w join record r on r.id = w.record where r.uid = ? order by w.edit desc",
          bytes(question.record),
        );
        return row === undefined ? null : JSON.parse(row.value);
      }
      case "list": {
        const key = JSON.stringify([question.scope, question.sort, question.match]);
        let order = orders.get(key);
        if (order === undefined) {
          settings.sorted += 1;
          order = { records: look.numbers("select id from record order by id"), commit: 0 };
          orders.set(key, order);
        }
        return { total: order.records.length, rows: [], kept: orders.size };
      }
      default:
        return [];
    }
  },
  concerns: (question: Question, notice: Notice): boolean =>
    question.ask === "record" || question.ask === "list"
      ? notice.changes.has(question.library)
      : notice.state,
};

const undecided = (look: Look): Losses => ({
  edits: waiting(look).map(({ id }) => uuid<CommandId>(id)),
  files: [],
});

export const outcome = {
  losses: undecided,
  leave: (tx: Tx, accepted: Losses | "all"): "leaving" | Losses => {
    const now = undecided(tx);
    if (accepted !== "all" && now.edits.some((id) => !accepted.edits.includes(id))) {
      return now;
    }
    tx.run("insert into meta(key, value) values('erase', 1) on conflict do nothing");
    tx.tell();
    return "leaving";
  },
};

export const copy = {
  sweep: (_: Tx, records: number): boolean => {
    if (settings.sweeps === 0) {
      return false;
    }
    settings.sweeps -= 1;
    settings.slices.push(records);
    settings.slow(records);
    return settings.sweeps > 0;
  },
};

export const view = { project: () => {} };

export const time = {
  serverTime: (device: DeviceMs, by: Skew) => (device + by) as ServerMs,
  mint: (now: ServerMs, random: Uint8Array) => {
    const digits =
      now.toString(16).padStart(12, "0") +
      Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return uuid(bytes(digits));
  },
};
