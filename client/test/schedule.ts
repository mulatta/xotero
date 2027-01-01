import {
  type Command,
  type CommandId,
  type Epoch,
  limits,
  type Outcomes,
  type Page,
  type RecordId,
  type Sha256,
} from "../src/api/generated.ts";
import type { Build } from "../src/core/aside.ts";
import type { Base, Drafted, Many, Seen } from "../src/core/command.ts";
import { begin, sweep } from "../src/core/copy.ts";
import { type Db, type Look, openDb } from "../src/core/db.ts";
import { findUnneeded, forget, type StoredBytes } from "../src/core/file.ts";
import {
  type CopyId,
  type EpochRank,
  bytes,
  type LocalLibrary,
  type LocalRecord,
  type LocalUpload,
  localLibrary,
  type Seq,
  uuid,
} from "../src/core/ids.ts";
import { add, dismiss, overtaken, retryAside, serverBuild } from "../src/core/log.ts";
import { answer } from "../src/core/read.ts";
import { steps as schemas } from "../src/core/schema.ts";
import { keepSession } from "../src/core/session.ts";
import {
  type Call,
  type Exchange,
  fresh,
  type Lane,
  lanes,
  learn,
  type Memory,
  next,
} from "../src/core/sync.ts";
import type { DeviceMs, Moment, SteadyMs } from "../src/core/time.ts";
import { type Choice, choose, dismissFiles } from "../src/core/upload.ts";
import {
  type CellRow,
  isOver,
  project,
  type ShownCell,
  shown as shownCells,
  type WriteRow,
} from "../src/core/view.ts";
import { Killed, type TestDriver, testDriver } from "./driver.ts";
import { next as nextSchema } from "./migrations/next.ts";
import { groupId, known, tokens } from "./rows.ts";
import {
  alice,
  bob,
  type Decision,
  digestOf,
  idAt,
  modelServer,
  namesOf,
  type Work,
  workOf,
} from "./server.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = 1_800_000_000_000;
const LONGEST_CALL = 5 * MINUTE;
const RECORDS = 5;
const large = ["x", "y"].map((letter) => letter.repeat(limits.largeTextBytes + 1));

type Place = Work["record"];
type Route = Exclude<Call["route"], "bucket" | "readText">;

interface Sight {
  readonly version: CommandId | null;
  readonly value: string | null;
}

interface Edit {
  readonly call?: string;
  readonly command: Command;
  readonly work: Work;
  readonly saw: ReadonlyMap<string, Sight>;
  saved: boolean;
}

interface Save {
  readonly drafts: Many<Drafted>;
  readonly settles: readonly CommandId[];
}

interface Proposal {
  readonly commands: readonly Command[];
  readonly settles: readonly CommandId[];
}

interface Chosen {
  readonly choice: Omit<Choice, "library">;
  readonly saw: Sight;
  saved: boolean;
  dismissed: boolean;
}

interface Device {
  readonly account: typeof alice;
  readonly disk: Map<Sha256, number>;
  readonly choices: Map<string, Chosen>;
  readonly unsureFiles: Chosen[];
  readonly edits: Map<CommandId, Edit>;
  readonly seen: Map<string, Sight[]>;
  readonly floor: Map<string, number>;
  readonly named: Map<CommandId, CommandId>;
  still?: Still | undefined;
  readonly memory: Map<string, Memory>;
  readonly unsure: Save[];
  driver: TestDriver;
  db: Db;
  schema: readonly string[];
  off: number;
  screen: ReadonlyMap<Place, Screen>;
  readonly opened: Map<Place, Screen>;
  checked: string;
}

interface Screen {
  readonly kind: string;
  readonly cells: ReadonlyMap<string, ShownCell>;
}

interface Still {
  readonly rank: EpochRank;
  readonly made: ReadonlySet<CommandId>;
  readonly named: ReadonlyMap<CommandId, CommandId>;
  readonly screen: ReadonlyMap<Place, Screen>;
}

interface Flying {
  readonly from: Device;
  readonly call: Call;
  readonly at: number;
  readonly build: Build | null;
  readonly reply?: Exchange["reply"];
}

interface EditRow {
  readonly seq: Seq;
  readonly state:
    | "waiting"
    | "aside"
    | "applied"
    | "expired"
    | "refused"
    | "replaced"
    | "dismissed";
  readonly command: string | null;
  readonly cause: string | null;
  readonly rank: EpochRank | null;
  readonly number: number | null;
  readonly version: CommandId | null;
  readonly due: number | null;
  readonly again: number;
}

interface UploadRow {
  readonly id: LocalUpload;
  readonly state: "waiting" | "posting" | "commanded" | "text" | "stopped" | "over";
  readonly sha256: Sha256 | null;
  readonly cause: string | null;
  readonly became: string | null;
  readonly why: string | null;
}

interface CopyRow {
  readonly id: CopyId;
  readonly rank: EpochRank;
  readonly epoch: Epoch;
  readonly cursor: number;
  readonly taken: Seq;
  readonly cells: ReadonlyMap<Place, ReadonlyMap<string, CellRow>>;
}

function told({ to, reply, call }: Exchange): string {
  if ("upload" in call && reply.kind !== "refused") {
    return `${call.upload} ${reply.kind}`;
  }
  if (reply.kind === "refused") {
    return `${reply.status}`;
  }
  if (reply.kind !== "answer") {
    return reply.kind;
  }
  if (to === "commands") {
    const { epoch, outcomes } = reply.answer as Outcomes;
    return `${epoch.slice(-2)}: ${outcomes.map(({ id, result }) => `${id} ${result}`).join(", ")}`;
  }
  if (to === "groups") {
    return `${reply.answer.length} groups`;
  }
  const { epoch, ...rest } = reply.answer as Page;
  const read = to === "changes" ? `${rest.after} to ${rest.through} of ${rest.head}` : "";
  return `${epoch.slice(-2)}: ${read}`;
}

export function dice(seed: number) {
  let state = seed;
  const roll = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (n: number) => Math.floor(roll() * n);
  return {
    roll,
    below,
    chance: (part: number) => roll() < part,
    one: <T>(list: readonly T[]): T | undefined => list[below(list.length)],
  };
}

const keyOf = (record: Place, cell: string) => `${record} ${cell}`;
const around = {
  now: START as DeviceMs,
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
};
const madeAt = (id: CommandId) => Number.parseInt(id.replace("-", "").slice(0, 12), 16);
const isFile = ({ type }: Command) => type === "attachment.set_file";
const digest = (n: number) => String(n).repeat(64) as Sha256;
const isOpen = (state: string) => state === "waiting" || state === "aside";
const withoutBase = (command: Command) => JSON.stringify({ ...command, base: null });

function writesOf(work: Work): [cell: string, value: string][] {
  const cells =
    work.does === "create"
      ? { purged: false, ...(work.kind !== "item" && { parent: work.parent }), ...work.values }
      : work.does === "purge"
        ? { purged: true }
        : work.does === "rename"
          ? Object.fromEntries(work.seats.map(({ cell, value }) => [cell, value]))
          : { [work.cell]: work.value };
  return Object.entries(cells).map(([cell, value]) => [cell, JSON.stringify(value)]);
}

function draftOf(command: Command, saw: Edit["saw"]): Drafted {
  if (command.type === "record.purge") {
    const { id, type, record } = command;
    const seen = Array.from(saw, ([cell, { version }]) => [cell, version] as const);
    return { id, type, record, seen: seen as unknown as Seen };
  }
  return ("base" in command
    ? { ...command, base: { version: command.base } as Base }
    : command) as unknown as Drafted;
}

function tablesOf(look: Look) {
  const library = known(
    look.one<{ id: LocalLibrary; shown: CopyId | null; skew: number; state: string }>(
      "select id, shown, skew, state from library",
    ),
  );
  const ids = (row: Uint8Array | null) => (row === null ? null : uuid<CommandId>(row));
  const copies = look
    .all<Omit<CopyRow, "epoch" | "cells"> & { uid: Uint8Array }>(
      `select c.id, c.epoch as rank, e.uid, c.cursor, c.taken from copy c join epoch e on e.rank = c.epoch
      where c.library = ?1 and (c.id = ?2 or c.id = (select max(id) from copy where library = ?1))
      order by c.id`,
      library.id,
      library.shown,
    )
    .map(({ uid, ...copy }): CopyRow => {
      const cells = new Map<Place, Map<string, CellRow>>();
      const rows = look.all<Omit<CellRow, "version"> & { record: Uint8Array; version: Uint8Array }>(
        "select r.uid as record, name, value, version, number from cell join record r on r.id = record where copy = ?",
        copy.id,
      );
      for (const { record, version, ...cell } of rows) {
        const place = uuid<RecordId>(record);
        const held = cells.get(place) ?? new Map<string, CellRow>();
        cells.set(place, held.set(cell.name, { ...cell, version: uuid(version) }));
      }
      return { ...copy, epoch: uuid(uid), cells };
    });
  const edits = new Map(
    look
      .all<
        Omit<EditRow, "version"> & {
          id: Uint8Array;
          version: Uint8Array | null;
        }
      >(
        "select seq, id, state, command, cause, epoch as rank, number, version, due, again from edit",
      )
      .map(({ id, version, ...row }): [CommandId, EditRow] => [
        uuid(id),
        { ...row, version: ids(version) },
      ]),
  );
  const records = look.all<{ id: LocalRecord; uid: Uint8Array; kind: string | null }>(
    "select id, uid, kind from record",
  );
  const shown = copies.find(({ id }) => id === library.shown);
  const uploads = look
    .all<UploadRow & { uid: Uint8Array; command: Uint8Array | null }>(
      `select u.id, u.uid, u.state, lower(hex(u.sha256)) as sha256, u.cause, u.edit as command,
         d.state as became, coalesce(u.cause, d.cause, d.state) as why
       from upload u left join edit d on d.id = u.edit order by u.id`,
    )
    .map(({ uid, command, ...row }) => ({ ...row, call: uuid<string>(uid), edit: ids(command) }));
  return { library, copies, shown, newest: copies.at(-1), edits, records, uploads };
}

type Tables = ReturnType<typeof tablesOf>;

export function play(seed: number, steps: number): ReadonlySet<string> {
  const { roll, below, chance, one } = dice(seed);
  const server = modelServer(START);
  server.open(groupId, "group");
  const requests: Flying[] = [];
  const replies: Flying[] = [];
  const verdicts = new Map<CommandId, Decision[]>();
  const sick = new Map<CommandId, { status: number; applies: boolean }>();
  const trace: string[] = [];
  const met = new Set<string>();
  let judged = 0;
  let ids = 0;
  let calm = false;
  let steady = 1;
  let restore = server.save();

  const idFrom = <Id extends CommandId | RecordId>(time: number) => idAt<Id>(time, ++ids);

  const fail = (what: string): never => {
    throw new Error(`seed ${seed}: ${what}\n${trace.join("\n")}`);
  };
  const say = (who: Device | null, what: string) => {
    const name = who === null ? "server" : who.account === alice ? "alice" : "bob";
    trace.push(`${trace.length} ${name} ${what}`);
  };

  const start = (account: typeof alice): Device => {
    const driver = testDriver();
    const db = openDb(driver, project);
    const token = "0".repeat(64);
    db.change((tx) =>
      keepSession(tx, {
        state: "live",
        access: `xoa${token}` as never,
        refresh: `xor${token}` as never,
        until: Number.MAX_SAFE_INTEGER as DeviceMs,
      }),
    );
    server.admit(groupId, account, true);
    return {
      account,
      disk: new Map(),
      choices: new Map(),
      unsureFiles: [],
      edits: new Map(),
      seen: new Map(),
      floor: new Map(),
      named: new Map(),
      memory: new Map(),
      unsure: [],
      driver,
      db,
      schema: schemas,
      off: one([0, 0, 3 * DAY, -3 * DAY]) ?? 0,
      screen: new Map(),
      opened: new Map(),
      checked: "",
    };
  };
  const devices = [start(alice), start(bob)] as const;

  const clockOf = (device: Device) => (server.clock + device.off) as DeviceMs;
  const moment = (device: Device): Moment => ({
    device: clockOf(device),
    steady: steady as SteadyMs,
    chance: roll(),
    random: Uint8Array.from({ length: 10 }, () => below(256)),
  });
  const pass = (ms: number) => {
    server.clock += ms;
    steady += ms;
  };

  const restart = (device: Device) => {
    say(device, "is killed");
    device.driver = device.driver.reopen();
    device.db = openDb(device.driver, project, device.schema);
    device.memory.clear();
  };

  const migrate = (device: Device) => {
    say(device, "is updated and has another schema");
    met.add("a migration");
    device.schema = [...schemas, nextSchema];
    device.memory.clear();
    for (let isKilled = true; isKilled; ) {
      device.driver = device.driver.reopen();
      if (chance(0.7)) {
        device.driver.killAfter(below(70));
      }
      try {
        device.db = openDb(device.driver, project, device.schema);
        device.driver.killAfter(Number.POSITIVE_INFINITY);
        isKilled = false;
      } catch (failure) {
        if (!(failure instanceof Killed)) {
          throw failure;
        }
        met.add("a migration that was killed");
      }
    }
  };

  const risked = <T>(device: Device, work: () => T): T | null => {
    if (!calm && chance(0.05)) {
      device.driver.killAfter(below(60));
    }
    try {
      return work();
    } catch (failure) {
      if (failure instanceof Killed) {
        restart(device);
        return null;
      }
      return fail(String(failure instanceof Error ? failure.stack : failure));
    } finally {
      device.driver.killAfter(Number.POSITIVE_INFINITY);
    }
  };

  const wrote = (id: CommandId, before: Epoch) =>
    (verdicts.get(id) ?? []).some(
      ({ epoch, outcome }) =>
        epoch !== before && outcome.result === "applied" && outcome.version === id,
    );

  const gaveWay = ({ edits }: Device, id: CommandId, to: CommandId) =>
    Array.from(edits).some(
      ([later, { work }]) =>
        later !== to &&
        work.does === "set" &&
        (verdicts.get(later) ?? []).some(
          ({ command, outcome }) =>
            "base" in command &&
            command.base === id &&
            outcome.result === "applied" &&
            outcome.version === later,
        ),
    );

  const sightsOf = (
    device: Device,
    rows: Tables["edits"],
    edit: Edit,
    cell: string,
    again?: Epoch,
    sent = edit.command.id,
  ): Sight[] => {
    const sight = known(edit.saw.get(cell));
    const own = sight.version === null ? undefined : device.edits.get(sight.version);
    const row = own && rows.get(own.command.id);
    if (own === undefined) {
      return [sight];
    }
    if (row?.state === "replaced" || row?.cause === "file_missing") {
      return sightsOf(device, rows, own, cell, again, sent);
    }
    const tookPlace =
      again !== undefined &&
      own.work.does === "set" &&
      own.work.cell === cell &&
      row?.state === "applied" &&
      wrote(sent, again);
    if (!tookPlace) {
      return [sight];
    }
    const deeper = sightsOf(device, rows, own, cell, again);
    const isHeld =
      madeAt(own.command.id) + limits.validMillis > server.clock &&
      !gaveWay(device, own.command.id, sent);
    return isHeld ? deeper : [sight, ...deeper];
  };

  const wentOn = (
    device: Device,
    rows: Tables["edits"],
    id: CommandId,
    epoch: Epoch,
  ): CommandId | null | undefined => {
    const edit = known(device.edits.get(id));
    if (edit.work.does !== "set") {
      return undefined;
    }
    const again = rows.get(id)?.again === 1 ? epoch : undefined;
    const sights = sightsOf(device, rows, edit, edit.work.cell, again);
    const bases = [...new Set(sights.map(({ version }) => version))];
    if (bases.length === 1) {
      return bases[0];
    }
    const sent = verdicts
      .get(id)
      ?.find(({ epoch: of, outcome }) => of === epoch && outcome.result === "applied")?.command;
    const base = sent && "base" in sent ? (sent.base as CommandId | null) : undefined;
    return base !== undefined && bases.includes(base) ? base : undefined;
  };

  const judge = () => {
    for (const decision of server.decisions.slice(judged)) {
      const { command, outcome, account, over } = decision;
      const { id } = command;
      verdicts.set(id, [...(verdicts.get(id) ?? []), decision]);
      const device = known(devices.find((each) => each.account === account));
      const edit = known(device.edits.get(id));
      const rows = device.db.look(tablesOf).edits;
      const creations = [edit.work.record, ...namesOf(edit.work)].flatMap((record) =>
        Array.from(device.edits, ([other, { work }]) =>
          work.does === "create" && work.record === record ? other : null,
        ),
      );
      const base = "base" in command && command.type !== "record.purge" ? command.base : null;
      const saw = edit.work.does === "purge" ? [...edit.saw.values()].map((s) => s.version) : [];
      for (const before of new Set([base, ...saw, ...creations])) {
        const row = before === null || before === id ? undefined : rows.get(before);
        if (
          before !== null &&
          row !== undefined &&
          isOpen(row.state) &&
          !server.library(groupId).outcomes.has(before) &&
          madeAt(before) + limits.validMillis > server.library(groupId).time
        ) {
          fail(`${id} was decided before ${before}, which it builds on`);
        }
      }
      if (outcome.result === "applied" && outcome.version === id && edit.work.does === "set") {
        const { cell } = edit.work;
        const again = rows.get(id)?.again === 1 ? decision.epoch : undefined;
        const sights = sightsOf(device, rows, edit, cell, again);
        const held = over.get(cell);
        const isSeen = ({ version, value }: Sight) =>
          (held?.version ?? null) === version && (held?.value ?? null) === value;
        if (!sights.some(isSeen)) {
          const seen = sights.map(({ version }) => version).join(" or ");
          fail(`${id} replaced ${held?.version}, and its user had seen ${seen}`);
        }
      }
    }
    judged = server.decisions.length;
  };

  const checkKept = ({ db, edits: mine }: Device, { edits }: Tables) => {
    const { kept, waiting } = db.look((look) => ({
      kept: answer(look, { ask: "kept" }, new Map(), around).edits,
      waiting: answer(look, { ask: "state" }, new Map(), around).waiting,
    }));
    const texts = new Map(kept.map(({ id, command }) => [id, withoutBase(command)]));
    for (const { id, text } of kept.flatMap(({ before }) => before)) {
      const { command } = known(mine.get(id));
      texts.set(id, withoutBase({ ...command, text } as Command));
      met.add("refused: a text under a later one");
    }
    const ofUser = [...edits].filter(([id]) => !isFile(known(mine.get(id)).command));
    for (const [id, { state }] of ofUser) {
      const text = ["aside", "expired", "refused"].includes(state)
        ? withoutBase(known(mine.get(id)).command)
        : undefined;
      if (texts.get(id) !== text) {
        fail(`the edit ${id} is ${state}, and the user is not shown that`);
      }
    }
    if (waiting !== ofUser.filter(([, { state }]) => state === "waiting").length) {
      fail(`the user reads that ${waiting} edits wait`);
    }
  };

  const checkFiles = ({ db, disk, choices, edits: mine }: Device, { uploads }: Tables) => {
    const { files, open } = db.look((look) => ({
      files: answer(look, { ask: "kept" }, new Map(), around).files,
      open: answer(look, { ask: "state" }, new Map(), around).files,
    }));
    const rows = new Map(uploads.map((row) => [row.call, row]));
    if (rows.size !== uploads.length || uploads.some(({ call }) => !choices.has(call))) {
      fail("an upload has no choice");
    }
    let onWay = 0;
    for (const [call, { choice, saved, dismissed }] of choices) {
      const row = rows.get(call);
      if (row === undefined) {
        if (saved) {
          fail(`the chosen file ${call} is gone`);
        }
        continue;
      }
      const { id, state, sha256, cause, became, why } = row;
      const isKept =
        cause !== null || (state === "commanded" && !["waiting", "applied"].includes(became ?? ""));
      if (files.find(({ upload }) => upload === id)?.why !== (isKept ? why : undefined)) {
        fail(`the file ${call} is ${state} and ${became}, and the user is not shown that`);
      }
      met.add(isKept ? `file kept: ${why}` : `file ${state}`);
      if (state !== "over") {
        onWay += state === "text" || isKept ? 0 : 1;
        if (sha256 !== choice.file.sha256 || !disk.has(choice.file.sha256)) {
          fail(`the file ${call} is ${state} and lacks its bytes`);
        }
        continue;
      }
      const isAttached = Array.from(mine.values()).some(
        ({ command, call: of }) =>
          of === call &&
          verdicts.get(command.id)?.some(({ outcome }) => outcome.result === "applied"),
      );
      const isCancelled = uploads.some(
        (later) =>
          later.id > id && choices.get(later.call)?.choice.attachment === choice.attachment,
      );
      met.add(`file ${isAttached ? "attached" : dismissed ? "dismissed" : "cancelled"}`);
      if (!isAttached && !isCancelled && !dismissed) {
        fail(`the file ${call} is over and has no fate`);
      }
    }
    if (open !== onWay) {
      fail(`the user reads that ${open} files are on their way, and ${onWay} are`);
    }
  };

  const checkEdits = (device: Device, { edits, newest }: Tables) => {
    for (const [id, edit] of device.edits) {
      const row = edits.get(id);
      if (edit.call !== undefined && row?.cause === "file_missing" && row.state === "dismissed") {
        met.add("file uploaded again");
      }
      if (row === undefined) {
        if (edit.saved) {
          fail(`the saved edit ${id} is gone`);
        }
        continue;
      }
      const decided = verdicts.get(id) ?? [];
      const applied = decided.some(({ outcome }) => outcome.result === "applied");
      const now = server.library(groupId).outcomes.get(id)?.outcome.result;
      const { state } = row;
      met.add(row.cause === null ? state : `${state}: ${row.cause}`);
      if (row.again === 1) {
        met.add(`went again: ${state}`);
      }
      if (state === "waiting" && row.due !== null) {
        met.add("waiting: early");
      }
      if (state === "applied" && row.number === null) {
        met.add("applied: proved by a later edit");
      }
      if (state === "applied" && row.version !== id) {
        met.add("applied: equal");
      }
      if (
        state === "waiting" &&
        withoutBase(JSON.parse(row.command ?? "{}")) !== withoutBase(edit.command)
      ) {
        fail(`the edit ${id} waits and lost its text`);
      }
      if (
        state === "applied" &&
        (!applied ||
          (row.rank === newest?.rank && newest?.epoch === server.epoch && now !== "applied"))
      ) {
        fail(`the edit ${id} counts as applied, and the server says ${now}`);
      }
      if (state === "refused" && row.cause !== "device") {
        if (now === "applied" || !decided.some(({ outcome }) => outcome.result !== "applied")) {
          fail(`the edit ${id} counts as refused, and the server says ${now}`);
        }
      }
      if (state === "replaced" && decided.length > 0) {
        fail(`the edit ${id} was replaced after it had been sent`);
      }
      if (newest !== undefined && (isOpen(state) || state === "expired")) {
        const proof = Array.from(edits).find(
          ([other, { version, rank }]) =>
            rank === newest.rank &&
            version === other &&
            wentOn(device, edits, other, newest.epoch) === id,
        );
        const delivered = [...(newest?.cells.values() ?? [])].some((cells) =>
          [...cells.values()].some(({ version }) => version === id),
        );
        if (proof !== undefined || delivered) {
          fail(`the edit ${id} is ${state}, and the device knows that it was applied`);
        }
      }
    }
  };

  const written = (version: CommandId, cell: string): string | undefined => {
    const edit = devices.map(({ edits }) => edits.get(version)).find((each) => each !== undefined);
    return edit && writesOf(edit.work).find(([name]) => name === cell)?.[1];
  };

  const checkCopies = ({ copies, newest, edits }: Tables) => {
    for (const { cells } of copies) {
      for (const [record, held] of cells) {
        for (const [cell, { version, value }] of held) {
          if (value !== null && value !== written(version, cell)) {
            fail(`${cell} of ${record} is not the one that ${version} wrote`);
          }
        }
        if (held.get("purged")?.value === "true" && held.size > 1) {
          fail(`${record} is purged and has other cells`);
        }
      }
    }
    for (const [record, held] of newest?.cells ?? []) {
      const text = held.get("text");
      const other = copies[0]?.cells.get(record)?.get("text");
      if (text?.value === null) {
        const own = Array.from(edits).some(
          ([id, { command, version }]) =>
            command !== null && (id === text.version || version === text.version),
        );
        if (own || (other?.version === text.version && other.value !== null)) {
          fail(`the text of ${record} is on the device, and the copy lacks it`);
        }
      }
    }
    if (newest?.epoch !== server.epoch) {
      return;
    }
    const { cells, head } = server.library(groupId);
    if (newest.cursor > head) {
      fail(`the cursor ${newest.cursor} is above the head ${head}`);
    }
    for (const [record, held] of cells) {
      for (const [cell, { version, number, value }] of held) {
        const mine = newest.cells.get(record)?.get(cell);
        const same = mine?.version === version && (mine.value === value || mine.value === null);
        if (number <= newest.cursor && !same) {
          fail(`the copy lacks ${cell} of ${record} at ${number}`);
        }
      }
    }
    for (const [record, held] of newest.cells) {
      const purge = cells.get(record)?.get("purged");
      for (const [cell, { number }] of held) {
        const theirs = cells.get(record)?.get(cell) ?? purge;
        if (theirs === undefined || theirs.number < number) {
          fail(`the copy has ${cell} of ${record} at ${number}, which the server has not`);
        }
      }
    }
  };

  const expected = (
    device: Device,
    { edits }: Tables,
    copy: CopyRow,
    record: Place,
  ): Map<string, ShownCell> => {
    const { still } = device;
    const stored = copy.cells.get(record) ?? new Map<string, CellRow>();
    const cells = still === undefined ? stored : (still.screen.get(record)?.cells ?? new Map());
    const nowOf = (before: CommandId, name: string) => {
      const answers = Array.from(device.edits).flatMap(([id, { work }]) => {
        const row = edits.get(id);
        const isAnswered =
          still?.made.has(id) === true &&
          (still.named.get(id) ?? id) === before &&
          work.record === record &&
          writesOf(work).some(([cell]) => cell === name) &&
          row?.state === "applied" &&
          row.rank === still.rank;
        return isAnswered && row.version !== null ? [row.version] : [];
      });
      const held = stored.get(name)?.version;
      const version = answers.find((answer) => answer === held) ?? answers.at(-1) ?? before;
      const row = edits.get(version);
      const waits = row?.state === "waiting" || (row?.state === "aside" && row.again === 1);
      const from = still !== undefined && waits ? ("own" as const) : ("server" as const);
      return { version, from };
    };
    const purged = cells.get("purged");
    if (purged?.value === "true") {
      const { version } = nowOf(purged.version, "purged");
      return new Map([["purged", { value: "true", version, from: "server" }]]);
    }
    const found = new Map<string, ShownCell & { place: readonly [number, number, number] }>();
    for (const [name, { value, version }] of cells) {
      const number = still === undefined ? (stored.get(name)?.number ?? 0) : 0;
      const place = [copy.rank, number, 1e9] as const;
      found.set(name, {
        value: value ?? stored.get(name)?.value ?? null,
        ...nowOf(version, name),
        place,
      });
    }
    const later = (seq: Seq, name: string) =>
      Array.from(device.edits).some(([other, { work: done }]) => {
        const row = edits.get(other);
        return (
          row?.state === "applied" &&
          row.seq > seq &&
          done.record === record &&
          writesOf(done).some(([cell]) => cell === name)
        );
      });
    for (const [id, { work }] of device.edits) {
      const row = edits.get(id);
      const waits = row?.state === "waiting" || (row?.state === "aside" && row.again === 1);
      if (work.record !== record || (!waits && row?.state !== "applied") || row === undefined) {
        continue;
      }
      if (still?.made.has(id)) {
        continue;
      }
      const place = waits
        ? ([1e9, row.seq, 0] as const)
        : ([row.rank ?? 0, row.number ?? 0, row.seq] as const);
      for (const [name, value] of writesOf(work)) {
        if (waits && later(row.seq, name)) {
          continue;
        }
        const best = found.get(name)?.place ?? [copy.rank, -1, 0];
        const at = place.findIndex((part, index) => part !== best[index]);
        if (at >= 0 && (place[at] ?? 0) > (best[at] ?? 0)) {
          const version = waits ? id : (row.version ?? id);
          found.set(name, { value, version, from: "own", place });
        }
      }
    }
    return new Map(
      Array.from(found, ([name, { value, version, from }]) => [name, { value, version, from }]),
    );
  };

  const checkScreen = (device: Device, tables: Tables) => {
    const { shown, newest, records, edits } = tables;
    if (shown === undefined || newest === undefined || newest.rank === shown.rank) {
      device.still = undefined;
    } else if (device.still?.rank !== newest.rank) {
      const [made, named] = [new Set(edits.keys()), new Map(device.named)];
      device.still = { rank: newest.rank, made, named, screen: device.screen };
    }
    for (const [id, { version }] of edits) {
      if (version !== null) {
        device.named.set(id, version);
      }
    }
    if (shown === undefined) {
      device.screen = new Map();
      return;
    }
    const writes = device.db.look((look) =>
      look
        .all<{
          uid: Uint8Array;
          id: Uint8Array;
          version: Uint8Array | null;
          state: string;
          again: number;
          overtaken: number;
        }>(
          `select r.uid, w.edit, w.cell, w.value, e.id, e.state, e.epoch as rank, e.number, e.version,
             e.again, ${overtaken("e", "w")} as overtaken
          from write w join edit e on e.seq = w.edit join record r on r.id = w.record
          where e.state in ('waiting', 'applied', 'aside')`,
        )
        .filter(isOver)
        .map(({ uid, id, version, state, ...row }) => ({
          ...row,
          state: state === "aside" ? "waiting" : state,
          record: uuid<RecordId>(uid),
          id: uuid<CommandId>(id),
          version: version && uuid<CommandId>(version),
        })),
    );
    const screen = new Map<Place, Screen>();
    const members: string[] = [];
    for (const { uid, kind } of records) {
      const record = uuid<RecordId>(uid);
      const cells = shownCells(
        [...(shown.cells.get(record)?.values() ?? [])],
        writes.filter((write) => write.record === record) as unknown as WriteRow[],
        shown,
      );
      const wanted = expected(device, tables, shown, record);
      const gone = wanted.get("purged")?.value === "true";
      const sorted = (map: ReadonlyMap<string, ShownCell>) =>
        JSON.stringify(
          Array.from(map)
            .filter(([name]) => !gone || name === "purged")
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        );
      if (sorted(cells) !== sorted(wanted)) {
        fail(
          `the screen of ${record} shows ${sorted(cells).slice(0, 2000)}\nand not ${sorted(wanted).slice(0, 2000)}`,
        );
      }
      const question = { ask: "record", library: groupId, record: record as RecordId } as const;
      const read = device.db.look((look) => answer(look, question, new Map(), around));
      const versions = (seen: Iterable<readonly [string, unknown]>) =>
        JSON.stringify([...seen].sort());
      const live = cells.get("purged")?.value === "false";
      const whole = Array.from(
        live ? wanted : [],
        ([name, { version }]) => [name, version] as const,
      );
      if (versions(read?.seen ?? []) !== versions(whole)) {
        fail(
          `the user reads ${versions(read?.seen ?? [])} of ${record} and not ${versions(whole)}`,
        );
      }
      const isMember = ([name, { value }]: readonly [string, ShownCell]) =>
        /^(?:tag|collection):/.test(name) ? value === "true" : name.startsWith("link:");
      members.push(
        ...Array.from(live ? wanted : [])
          .filter(isMember)
          .map(([name]) => keyOf(record, name)),
      );
      const behind = newest !== undefined && newest.rank > shown.rank ? newest.cells : undefined;
      for (const [name, { version }] of behind?.get(record) ?? []) {
        const seen = wanted.get(name);
        if (live && edits.has(version) && seen?.from === "server" && seen.version !== version) {
          met.add("an edit of the device that only the copy behind the screen holds");
        }
      }
      for (const [id, { work }] of live && device.still !== undefined ? device.edits : []) {
        const row = edits.get(id);
        const isHeard = row?.again === 1 && ["applied", "refused"].includes(row.state);
        if (isHeard && work.record === record && device.still?.made.has(id)) {
          for (const [name, value] of writesOf(work)) {
            const isOnScreen = wanted.get(name)?.value === value;
            if (isOnScreen === (row.state === "refused")) {
              met.add(
                `a resend that is ${row.state} and ${isOnScreen ? "stays" : "is not"} on the screen`,
              );
            }
            const before = device.still.named.get(id);
            if (row.version !== null && before !== row.version && isOnScreen) {
              met.add("a resend on the screen whose answer names another version than before");
            }
          }
        }
      }
      screen.set(record, { kind: kind ?? "", cells });
      if (cells.get("purged")?.value === "false") {
        device.opened.set(record, { kind: kind ?? "", cells });
      }
      for (const [name, cell] of cells) {
        const key = keyOf(record, name);
        const list = device.seen.get(key) ?? [];
        device.seen.set(key, list);
        const before = list.findLast(({ version }) => version === cell.version);
        if (before === undefined || (before.value === null && cell.value !== null)) {
          list.push({ version: cell.version, value: cell.value });
        }
      }
    }
    const listed = device.db.look((look) =>
      look
        .all<{ uid: Uint8Array; name: string }>(
          "select r.uid, m.name from member m cross join record r on r.id = m.record where m.copy = ?",
          shown.id,
        )
        .map(({ uid, name }) => keyOf(uuid<RecordId>(uid), name)),
    );
    if (JSON.stringify(listed.sort()) !== JSON.stringify(members.sort())) {
      fail(`the lists hold ${listed.join(", ")}\nand the screen ${members.join(", ")}`);
    }
    device.screen = screen;
    if (device.still !== undefined) {
      device.floor.clear();
      return;
    }
    const rank = `${shown.rank}`;
    const floors = new Map<string, number>();
    for (const [record, held] of shown.cells) {
      for (const [name, { number }] of held) {
        floors.set(`${rank} ${keyOf(record, name)}`, number);
      }
    }
    for (const [id, { work }] of device.edits) {
      const row = edits.get(id);
      if (row?.state === "applied" && row.rank === shown.rank && row.number !== null) {
        for (const [name] of writesOf(work)) {
          const key = `${rank} ${keyOf(work.record, name)}`;
          floors.set(key, Math.max(floors.get(key) ?? 0, row.number));
        }
      }
    }
    for (const [key, number] of device.floor) {
      const [of, record = "", name] = key.split(" ");
      const purged = shown.cells.get(record as RecordId)?.get("purged")?.value === "true";
      if (of === rank && (floors.get(key) ?? 0) < number && !purged) {
        fail(`${name} of ${record} was known at ${number} and is now older`);
      }
    }
    device.floor.clear();
    for (const [key, number] of floors) {
      device.floor.set(key, number);
    }
  };

  const checkLists = ({ db }: Device, { records, copies }: Tables) => {
    class Undone extends Error {}
    const lists = (look: Look) =>
      JSON.stringify([
        ...["entry", "member"].map((table) =>
          look.all(
            `select * from ${table} where copy in (select value from json_each(?))`,
            JSON.stringify(copies.map(({ id }) => id)),
          ),
        ),
        tokens(look, ...copies.map(({ id }) => id)),
      ]);
    let [kept, anew] = ["", ""];
    try {
      db.change((tx) => {
        kept = lists(tx);
        for (const table of ["entry", "member", "search"]) {
          tx.run(`delete from ${table}`);
        }
        project(tx, new Set(records.map(({ id }) => id)));
        anew = lists(tx);
        throw new Undone();
      });
    } catch (failure) {
      if (!(failure instanceof Undone)) {
        throw failure;
      }
    }
    if (kept !== anew) {
      fail(`the lists are ${kept.slice(0, 2000)}\nand anew ${anew.slice(0, 2000)}`);
    }
  };

  const check = (device: Device) => {
    const written = () =>
      `${server.epoch} ${device.db.look((look) => look.one<{ rows: number }>("select total_changes() as rows"))?.rows}`;
    const listed = device.db.look((look) => localLibrary(look, groupId)) !== undefined;
    if (!listed || device.checked === written()) {
      return;
    }
    const tables = device.db.look(tablesOf);
    if (tables.library.state !== "open") {
      fail(`the library is ${tables.library.state}`);
    }
    checkEdits(device, tables);
    checkKept(device, tables);
    checkFiles(device, tables);
    checkCopies(tables);
    checkScreen(device, tables);
    if (calm || chance(0.3)) {
      checkLists(device, tables);
    }
    device.checked = written();
  };

  const save = (device: Device, call: Save) => {
    const fates = risked(device, () =>
      device.db.change((tx) =>
        add(tx, known(localLibrary(tx, groupId)), call.drafts, call.settles),
      ),
    )?.value;
    if (fates === undefined) {
      if (chance(0.7)) {
        device.unsure.push(call);
      }
      return;
    }
    if (chance(0.1)) {
      device.unsure.push(call);
    }
    for (const fate of fates) {
      const edit = known(device.edits.get(fate.id));
      edit.saved = true;
      if (fate.fate === "saved") {
        for (const [name, value] of writesOf(edit.work)) {
          const key = keyOf(edit.work.record, name);
          const sight = { version: fate.base.version, value };
          device.seen.set(key, [...(device.seen.get(key) ?? []), sight]);
        }
      }
    }
    say(device, `saved ${fates.map(({ id, fate }) => `${id} ${fate}`).join(", ")}`);
  };

  const propose = (device: Device): Proposal | null => {
    const { edits, library } = device.db.look(tablesOf);
    const id = () => idFrom<CommandId>(clockOf(device) + library.skew);
    const screens = chance(0.15) ? device.opened : device.screen;
    const live = [...screens].flatMap(([record, { kind, cells }]) =>
      cells.get("purged")?.value === "false" ? [{ record: record as RecordId, kind, cells }] : [],
    );
    const of = (kind: string) => live.filter((each) => each.kind === kind);
    const sight = (record: Place, cell: string): Sight | undefined => {
      const never = { version: null, value: null };
      const now = device.screen.get(record)?.cells.get(cell) ?? never;
      const picked = chance(0.6) ? now : one(device.seen.get(keyOf(record, cell)) ?? [never]);
      return picked?.version !== null && picked?.value === null ? undefined : picked;
    };
    const word = () => one(["a", "b", "c"]) ?? "a";
    const long = () => one(["a", ...large]) ?? "a";
    const [item, other] = [one(of("item")), one(of("item"))];
    const [note, collection] = [one(of("note")), one(of("collection"))];
    const alone = (command: Command) => ({ commands: [command], settles: [] });
    const on = (
      record: Place | undefined,
      cell: string,
      make: (base: CommandId | null) => object,
    ) => {
      const saw = record && sight(record, cell);
      return saw ? alone({ id: id(), ...make(saw.version) } as Command) : null;
    };
    const room = live.length < RECORDS;
    const present = chance(0.7);
    switch (below(16)) {
      case 0:
      case 1: {
        const made = idFrom<RecordId>(server.clock);
        const tag = {
          type: "item.tag",
          item: made,
          tag: word(),
          present: true,
          base: null,
        } as const;
        return room
          ? {
              commands: [
                { id: id(), type: "item.create", item: made, values: { title: word() } },
                { id: id(), ...tag },
              ],
              settles: [],
            }
          : null;
      }
      case 2: {
        const [made, parent] = [idFrom<RecordId>(server.clock), item?.record ?? null];
        const values = { text: long() };
        return room ? alone({ id: id(), type: "note.create", note: made, parent, values }) : null;
      }
      case 3: {
        const [made, parent] = [idFrom<RecordId>(server.clock), collection?.record ?? null];
        const values = { name: word() };
        return room
          ? alone({ id: id(), type: "collection.create", collection: made, parent, values })
          : null;
      }
      case 4:
      case 5:
      case 6: {
        const field = one(["title", "date"] as const) ?? "title";
        return on(item?.record, field, (base) => ({
          type: "item.set",
          item: item?.record,
          field,
          value: word(),
          base,
        }));
      }
      case 7:
      case 8:
        return on(note?.record, "text", (base) => ({
          type: "note.set_text",
          note: note?.record,
          text: long(),
          base,
        }));
      case 9: {
        const tag = word();
        return on(item?.record, `tag:${tag}`, (base) => ({
          type: "item.tag",
          item: item?.record,
          tag,
          present,
          base,
        }));
      }
      case 10:
        return collection
          ? on(item?.record, `collection:${collection.record}`, (base) => ({
              type: "item.collect",
              item: item?.record,
              collection: collection.record,
              present,
              base,
            }))
          : null;
      case 11: {
        const [low, high] = [item?.record, other?.record].sort();
        return low === high
          ? null
          : on(low, `link:${high}`, (base) => ({
              type: "item.link",
              item: high,
              other: low,
              present,
              base,
            }));
      }
      case 12: {
        const moved = chance(0.7) ? note : collection;
        const into = moved === note ? item : one(of("collection"));
        return on(moved?.record, "parent", (base) => ({
          type: "record.move",
          record: moved?.record,
          parent: chance(0.8) ? (into?.record ?? null) : null,
          base,
        }));
      }
      case 13: {
        const any = one(live);
        if (any === undefined || chance(0.5)) {
          return on(any?.record, "trashed", (base) => ({
            type: "record.trash",
            record: any?.record,
            trashed: chance(0.5),
            base,
          }));
        }
        const base = digestOf(Array.from(any.cells, ([name, { version }]) => [name, version]));
        return alone({ id: id(), type: "record.purge", record: any.record, base });
      }
      case 14: {
        const [made, parent] = [idFrom<RecordId>(server.clock), item?.record ?? null];
        const values = { title: word() };
        return room
          ? alone({ id: id(), type: "attachment.create", attachment: made, parent, values })
          : null;
      }
      default: {
        const kept = [...device.edits].flatMap(([refused, { command, work }]) => {
          if (isFile(command)) {
            return [];
          }
          const cell = work.does === "set" && edits.get(refused)?.state === "refused" && work.cell;
          const now = cell && device.screen.get(work.record)?.cells.get(cell);
          return now && now.value !== null ? [{ refused, command, version: now.version }] : [];
        });
        const again = one(kept);
        return again
          ? {
              commands: [{ ...again.command, id: id(), base: again.version } as Command],
              settles: [again.refused],
            }
          : null;
      }
    }
  };

  const issue = (device: Device, { commands, settles }: Proposal): Save => {
    const [first, ...rest] = commands.map((command) => {
      const work = workOf(command, groupId);
      const cells = device.screen.get(work.record)?.cells ?? new Map<string, ShownCell>();
      const base = "base" in command ? (command.base as CommandId | null) : null;
      const saw = new Map<string, Sight>(work.does === "purge" ? cells : []);
      if (work.does === "set") {
        const seen = device.seen.get(keyOf(work.record, work.cell)) ?? [];
        const sight = seen.findLast(({ version }) => version === base);
        saw.set(work.cell, sight ?? { version: base, value: null });
      }
      device.edits.set(command.id, { command, work, saw, saved: false });
      if (!calm && chance(work.does === "create" ? 0.2 : 0.07)) {
        const status = one([400, 413, 500, 500]) ?? 500;
        sick.set(command.id, { status, applies: status === 500 && chance(0.5) });
      }
      say(device, `edits ${withoutBase(command).slice(0, 200)} on ${base}`);
      return draftOf(command, saw);
    });
    return { drafts: [known(first), ...rest], settles };
  };

  const edit = (device: Device) => {
    const unsure = device.unsure.shift();
    const proposed = unsure === undefined ? propose(device) : null;
    const call = unsure ?? (proposed && issue(device, proposed));
    if (call !== null) {
      save(device, call);
    }
  };

  const store = (device: Device, chosen: Chosen) => {
    const { choice } = chosen;
    device.disk.set(choice.file.sha256, choice.file.size);
    const done = risked(device, () =>
      device.db.change((tx) =>
        choose(tx, { ...choice, library: known(localLibrary(tx, groupId)) }),
      ),
    );
    chosen.saved ||= done !== null;
    if (done === null || chance(0.1)) {
      device.unsureFiles.push(chosen);
    }
  };

  const chooseFile = (device: Device) => {
    const again = device.unsureFiles.shift();
    if (again !== undefined) {
      store(device, again);
      return;
    }
    const attachment = one(
      [...device.screen].filter(
        ([, { kind, cells }]) => kind === "attachment" && cells.get("purged")?.value === "false",
      ),
    )?.[0] as RecordId | undefined;
    if (attachment === undefined) {
      return;
    }
    const never = { version: null, value: null };
    const now = device.screen.get(attachment)?.cells.get("file") ?? never;
    const saw = chance(0.8)
      ? now
      : (one(device.seen.get(keyOf(attachment, "file")) ?? [never]) ?? never);
    const n = 1 + below(4);
    const id = idFrom<RecordId>(server.clock);
    const chosen: Chosen = {
      choice: {
        id,
        attachment,
        base: { version: saw.version } as Base,
        file: { sha256: digest(n), size: n } as StoredBytes,
        filename: `${n}.pdf`,
        contentType: chance(0.7) ? "application/pdf" : "text/plain",
        kept: clockOf(device),
      },
      saw,
      saved: false,
      dismissed: false,
    };
    device.choices.set(id, chosen);
    say(device, `chooses the file ${n} for ${attachment} as ${id} on ${saw.version}`);
    store(device, chosen);
  };

  const meetCommands = (device: Device) => {
    if (device.db.look((look) => localLibrary(look, groupId)) === undefined) {
      return;
    }
    for (const { edit, call } of device.db.look(tablesOf).uploads) {
      if (edit === null || device.edits.has(edit)) {
        continue;
      }
      const row = known(
        device.db.look((look) =>
          look.one<{ command: string }>("select command from edit where id = ?", bytes(edit)),
        ),
      );
      const command = JSON.parse(row.command) as Command;
      const work = workOf(command, groupId);
      const saw = new Map([["file", known(device.choices.get(call)).saw]]);
      device.edits.set(edit, { call, command, work, saw, saved: true });
      if (!calm && chance(0.1)) {
        const status = one([400, 413, 500]) ?? 500;
        sick.set(edit, { status, applies: status === 500 && chance(0.5) });
      }
      say(device, `makes ${edit} for ${call} on ${"base" in command ? command.base : ""}`);
    }
  };

  const cleanDisk = (device: Device) => {
    const gone = risked(device, () => device.db.change((tx) => findUnneeded(tx)))?.value ?? [];
    for (const sha256 of gone) {
      device.disk.delete(sha256);
    }
    risked(device, () => device.db.change((tx) => forget(tx, gone)));
  };

  const dismissFile = (device: Device) => {
    const kept = one(
      device.db.look((look) => answer(look, { ask: "kept" }, new Map(), around).files),
    );
    if (kept === undefined) {
      return;
    }
    const { uploads } = device.db.look(tablesOf);
    const { call } = known(uploads.find(({ id }) => id === kept.upload));
    say(device, `dismisses the file ${call}`);
    if (risked(device, () => device.db.change((tx) => dismissFiles(tx, [kept.upload])))) {
      known(device.choices.get(call)).dismissed = true;
    }
  };

  const nameOf = (lane: Lane) => ("library" in lane ? `${lane.of} ${lane.library}` : lane.of);
  const memoryOf = (device: Device, lane: Lane) => device.memory.get(nameOf(lane)) ?? fresh;

  const ask = (device: Device, lane: Lane): Flying | null => {
    const step = risked(device, () =>
      next(device.db, lane, memoryOf(device, lane), moment(device)),
    )?.value;
    if (step === undefined || !("call" in step)) {
      return null;
    }
    const { call } = step;
    const what = call.route === "commands" ? call.request.body.commands.map(({ id }) => id) : "";
    say(device, `asks ${call.route} ${what}`);
    return { from: device, call, at: steady, build: device.db.look(serverBuild) };
  };

  const answered = ({ from, call }: Flying): Exchange["reply"] => {
    if (call.route !== "bucket" && call.route !== "readText") {
      return server.answer(
        from.account,
        call.route as Route,
        call.request as never,
      ) as Exchange["reply"];
    }
    const size = from.disk.get(call.sha256);
    if (size === undefined) {
      return { kind: "unanswered" };
    }
    if (call.route === "readText") {
      return { kind: "read", text: size === 4 ? null : call.sha256 };
    }
    const status = server.post(call.form, call.sha256, size);
    return status === 201
      ? { kind: "posted" }
      : { kind: "refused", status, problem: null, retryAfter: null };
  };

  const receive = (flying: Flying): Exchange["reply"] => {
    const { call } = flying;
    const ill =
      call.route === "commands" &&
      call.request.body.commands.map(({ id }) => sick.get(id)).find((each) => each !== undefined);
    const refused = (status: number) =>
      ({ kind: "refused", status, problem: null, retryAfter: null }) as const;
    if (ill) {
      if (ill.applies) {
        answered(flying);
      }
      return refused(ill.status);
    }
    if (call.route === "readText") {
      return answered(flying);
    }
    switch (below(16)) {
      case 0:
        return { kind: "unanswered" };
      case 1:
        return refused(one([500, 503]) ?? 503);
      case 2:
        answered(flying);
        return chance(0.5) ? { kind: "unanswered" } : refused(500);
      default:
        return answered(flying);
    }
  };

  const hear = ({ from, call, at, build, reply }: Flying) => {
    const received = clockOf(from);
    const passed = steady - at;
    const heard = passed > LONGEST_CALL ? { kind: "unanswered" } : reply;
    const exchange = {
      to: call.route,
      call,
      reply: heard,
      sent: received - passed,
      received,
      build,
    } as Exchange;
    const learnt = risked(from, () =>
      learn(from.db, exchange, memoryOf(from, call.lane), moment(from)),
    )?.value;
    say(from, `hears ${call.route} ${told(exchange)}`);
    meetCommands(from);
    const isTimed = ["commands", "changes", "noteText"].includes(call.route);
    if (learnt !== undefined && exchange.reply.kind === "answer" && isTimed) {
      const { skew } = from.db.look(tablesOf).library;
      if (Math.abs(skew + from.off) > LONGEST_CALL / 2 + 2000) {
        fail(`the device takes its clock to be off by ${-skew} ms, and it is off by ${from.off}`);
      }
    }
    if (learnt !== undefined) {
      from.memory.set(nameOf(call.lane), learnt.memory);
      if (learnt.signal === "ask libraries") {
        from.memory.delete("libraries");
      }
    }
  };

  const take = (list: Flying[], again: number): Flying | undefined => {
    const at = below(list.length);
    return chance(again) ? list[at] : list.splice(at, 1)[0];
  };

  const dismissOne = (device: Device) => {
    const { edits } = device.db.look(tablesOf);
    const over = [...edits].filter(
      ([id, { state }]) =>
        ["refused", "expired", "aside"].includes(state) &&
        !isFile(known(device.edits.get(id)).command),
    );
    const id = one(over)?.[0];
    if (id !== undefined) {
      say(device, `dismisses ${id}`);
      risked(device, () => device.db.change((tx) => dismiss(tx, [id])));
    }
  };

  const update = (device: Device) => {
    const { library, newest, shown } = device.db.look(tablesOf);
    if (device.schema === schemas && chance(0.3)) {
      migrate(device);
      risked(device, () => device.db.change(retryAside));
      return;
    }
    restart(device);
    if (newest !== undefined && newest === shown) {
      say(device, "is updated and loads the library again");
      risked(device, () =>
        device.db.change((tx) => {
          retryAside(tx);
          begin(tx, library.id, newest.rank);
        }),
      );
    }
  };

  const talk = (device: Device, lane: Lane, turns: number, via: typeof receive) => {
    for (let turn = 0; turn < turns; turn += 1) {
      const pause = memoryOf(device, lane).until - steady;
      if (pause > 0 && pause <= 2 * MINUTE) {
        pass(Math.ceil(pause));
      }
      const flying = ask(device, lane);
      if (flying === null) {
        return;
      }
      const reply = via(flying);
      judge();
      hear({ ...flying, reply });
    }
  };

  const pick = (device: Device): Lane => {
    const open = lanes(device.db);
    const of = one([
      ...["commands", "commands", "changes", "changes", "aside", "text", "libraries"],
      ...["upload", "upload", "fileText"],
    ]);
    return open.find((lane) => lane.of === of) ?? { of: "libraries" };
  };

  const loseAnswer = (device: Device) => {
    const lane = lanes(device.db).find(({ of }) => of === "commands");
    const flying = lane && ask(device, lane);
    if (flying?.call.route !== "commands") {
      return;
    }
    answered(flying);
    judge();
    say(device, "never hears of it, and 91 days pass");
    pass(91 * DAY);
    const last = flying.call.request.body.commands.at(-1);
    if (last !== undefined && "base" in last && last.type !== "record.purge" && !isFile(last)) {
      const { skew } = device.db.look(tablesOf).library;
      const again = { ...last, id: idFrom<CommandId>(clockOf(device) + skew), base: last.id };
      save(device, issue(device, { commands: [again], settles: [] }));
    }
  };

  const goBack = () => {
    const before = server.library(groupId).outcomes;
    say(null, "is restored");
    restore();
    const after = server.library(groupId).outcomes;
    for (const [id, { outcome }] of before) {
      if (!calm && outcome.result === "applied" && !after.has(id) && chance(0.2)) {
        const status = one([400, 413, 500]) ?? 500;
        sick.set(id, { status, applies: status === 500 && chance(0.5) });
      }
    }
  };

  const hearAll = (device: Device, of: Lane["of"], turns = 9) => {
    const lane = lanes(device.db).find((each) => each.of === of);
    if (lane !== undefined) {
      talk(device, lane, turns, answered);
      check(device);
    }
  };

  const put = (device: Device, made: Omit<Command, "id">) => {
    const { skew } = device.db.look(tablesOf).library;
    const command = { ...made, id: idFrom<CommandId>(clockOf(device) + skew) } as Command;
    save(device, issue(device, { commands: [command], settles: [] }));
    check(device);
  };

  const write = (device: Device, made: Omit<Command, "id">) => {
    put(device, made);
    hearAll(device, "commands");
    hearAll(device, "changes");
  };

  const born = (device: Device): RecordId => {
    hearAll(device, "libraries", 1);
    const item = idFrom<RecordId>(server.clock);
    write(device, { type: "item.create", item, values: { title: "born" } } as Omit<Command, "id">);
    return item;
  };

  const writeCell = (
    device: Device,
    item: RecordId,
    cell: string,
    value: string | boolean,
    by = write,
  ) => {
    const base = device.screen.get(item)?.cells.get(cell)?.version ?? null;
    by(
      device,
      typeof value === "string"
        ? ({ type: "item.set", item, field: cell, value, base } as Omit<Command, "id">)
        : ({ type: "item.tag", item, tag: cell.slice(4), present: value, base } as Omit<
            Command,
            "id"
          >),
    );
  };

  const fallBack = (device: Device) => {
    const item = born(device);
    writeCell(device, item, "title", "first");
    writeCell(device, item, "tag:a", true);
    writeCell(device, item, "date", String(below(3000)));
    say(null, "is saved");
    restore = server.save();
    writeCell(device, item, "title", "last");
    writeCell(device, item, "tag:a", false);
    goBack();
    hearAll(device, "libraries", 1);
    hearAll(device, "commands");
    server.pageEntries = 1;
    for (let turn = 0; turn < 9; turn += 1) {
      hearAll(device, "changes", 1);
    }
  };

  const fallBackTwice = ([one, other]: readonly [Device, Device]) => {
    server.pageEntries = limits.pageEntries;
    const item = born(one);
    writeCell(one, item, "title", "first");
    say(null, "is saved");
    restore = server.save();
    hearAll(other, "libraries", 1);
    hearAll(other, "changes");
    writeCell(other, item, "title", "theirs");
    for (const value of ["last", null]) {
      say(null, "is restored");
      restore();
      hearAll(one, "libraries", 1);
      hearAll(one, "commands");
      hearAll(one, "changes");
      if (value !== null) {
        writeCell(one, item, "title", value);
      }
    }
  };

  const answerAnew = ([one, other]: readonly [Device, Device]) => {
    server.pageEntries = limits.pageEntries;
    const item = born(one);
    const attachment = idFrom<RecordId>(server.clock);
    const values = { title: "born" };
    write(one, { type: "attachment.create", attachment, parent: item, values } as Omit<
      Command,
      "id"
    >);
    chooseFile(one);
    hearAll(one, "upload");
    hearAll(one, "commands");
    writeCell(one, item, "tag:a", true);
    say(null, "is saved");
    restore = server.save();
    hearAll(other, "libraries", 1);
    hearAll(other, "changes");
    writeCell(other, item, "title", "theirs");
    writeCell(other, item, "tag:a", false);
    hearAll(one, "changes");
    writeCell(other, item, "tag:a", true);
    writeCell(one, item, "tag:a", true);
    say(null, "is restored");
    restore();
    hearAll(one, "libraries", 1);
    hearAll(one, "commands");
    writeCell(one, item, "title", "mine", put);
    hearAll(one, "libraries", 1);
    hearAll(one, "commands");
    writeCell(one, item, "tag:a", false);
  };

  type Act = (device: Device) => void;
  const everywhere: readonly (readonly [weight: number, act: Act])[] = [
    [18, (device) => talk(device, pick(device), 1 + below(8), receive)],
    [
      16,
      (device) => {
        const flying = ask(device, pick(device));
        if (chance(0.04)) {
          restart(device);
        }
        if (flying !== null && chance(0.97)) {
          requests.push(flying);
        }
      },
    ],
    [
      14,
      () => {
        const flying = take(requests, 0.1);
        if (flying !== undefined) {
          const reply = receive(flying);
          judge();
          replies.push({ ...flying, reply });
        }
      },
    ],
    [
      14,
      () => {
        const flying = take(replies, 0.1);
        if (flying !== undefined) {
          hear(flying);
          check(flying.from);
        }
      },
    ],
    [1, restart],
    [
      2,
      () => {
        const ms = one([MINUTE, 60 * MINUTE, DAY, 10 * DAY, 40 * DAY, 91 * DAY]) ?? DAY;
        say(null, `moves its clock by ${ms / DAY} days`);
        pass(ms);
      },
    ],
    [
      1,
      (device) => {
        device.off = one([0, 3 * DAY, -3 * DAY]) ?? 0;
        say(device, `has a clock that is off by ${device.off / DAY} days`);
      },
    ],
    [
      1,
      () => {
        say(null, "is saved");
        restore = server.save();
      },
    ],
    [2, goBack],
    [1, () => sick.clear()],
    [
      1,
      () => {
        say(null, "is updated");
        server.build += 1;
      },
    ],
    [
      2,
      () => {
        say(null, "loses the uploads that no command used");
        server.uploads.clear();
        server.collect();
      },
    ],
  ];
  const listed: typeof everywhere = [
    [28, edit],
    [8, chooseFile],
    [2, cleanDisk],
    [1, dismissFile],
    [1, loseAnswer],
    [2, dismissOne],
    [3, update],
    [2, (device) => risked(device, () => device.db.change((tx) => sweep(tx, 3)))],
  ];

  const step = () => {
    const device = devices[below(2) as 0 | 1];
    const known = device.db.look((look) => localLibrary(look, groupId)) !== undefined;
    const acts = known ? [...everywhere, ...listed] : everywhere;
    let left = below(acts.reduce((sum, [weight]) => sum + weight, 0));
    pass(below(4000));
    server.pageEntries = 1 + below(4);
    acts.find(([weight]) => (left -= weight) < 0)?.[1](device);
    check(device);
  };

  const converse = () => {
    server.pageEntries = limits.pageEntries;
    for (const device of [...devices, ...devices]) {
      talk(device, { of: "libraries" }, 1, answered);
      for (const lane of lanes(device.db)) {
        talk(device, lane, lane.of === "libraries" ? 1 : 200, answered);
      }
    }
    devices.forEach(check);
  };

  const meet = () => {
    const [device] = devices;
    calm = true;
    converse();
    const [item, note, collection, attachment] = [START, START, START, START].map((time) =>
      idFrom<RecordId>(time),
    );
    const born = [
      { type: "item.create", item, values: { title: "a" } },
      { type: "note.create", note, parent: item, values: { text: "a" } },
      { type: "collection.create", collection, parent: null, values: { name: "a" } },
      { type: "attachment.create", attachment, parent: item, values: { title: "a" } },
    ].map((made) => ({ ...made, id: idFrom<CommandId>(server.clock) }) as Command);
    save(device, issue(device, { commands: born, settles: [] }));
    converse();
    calm = false;
  };

  const settle = () => {
    sick.clear();
    calm = true;
    say(null, "hears everybody");
    for (let day = 0; day < 12; day += 1) {
      converse();
      pass(DAY);
    }
    const { cells } = server.library(groupId);
    const serverCells = (record: Place) =>
      Array.from(cells.get(record) ?? [], ([name, { version, value }]) => [name, version, value]);
    for (const device of devices) {
      const { edits, newest, shown, uploads } = device.db.look(tablesOf);
      for (const { call, state, cause, became } of uploads) {
        const isDecided = ["over", "stopped"].includes(state) || became === "refused";
        if (!isDecided && became !== "expired" && became !== "aside") {
          fail(`the file ${call} is still ${state} at the end, ${cause}, ${became}`);
        }
      }
      for (const [id, { state }] of edits) {
        const made = madeAt(id);
        if (
          state === "waiting" ||
          (state === "aside" && made + limits.validMillis > server.clock)
        ) {
          fail(`the edit ${id} is still ${state} at the end`);
        }
      }
      if (newest === undefined || newest !== shown) {
        fail("the newest copy is not shown at the end");
      }
      const undecidable = new Set(
        Array.from(edits)
          .filter(
            ([id, { state, again }]) =>
              state === "aside" && again === 1 && madeAt(id) + limits.validMillis <= server.clock,
          )
          .flatMap(([id]) => {
            const { work } = known(device.edits.get(id));
            return writesOf(work).map(([name]) => `${work.record} ${name}`);
          }),
      );
      for (const [record, { cells: mine }] of device.screen) {
        const decidable = ([name]: unknown[]) => !undecidable.has(`${record} ${name}`);
        const ours = Array.from(mine, ([name, { version, value }]) => [name, version, value]);
        const theirs = serverCells(record).filter(decidable);
        const same =
          JSON.stringify(ours.filter(decidable).sort()) === JSON.stringify(theirs.sort());
        if (!same) {
          fail(`${record} is not the one of the server at the end`);
        }
      }
      for (const record of cells.keys()) {
        if (!device.screen.has(record)) {
          fail(`${record} is missing at the end`);
        }
      }
    }
  };

  if (chance(0.7)) {
    meet();
  }
  for (let done = 0; done < steps; done += 1) {
    step();
  }
  fallBack(devices[below(2) as 0 | 1]);
  fallBackTwice(devices);
  answerAnew(devices);
  settle();
  return met;
}
