import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import { epochs, groupId, homeId, known, recordId } from "../../test/rows.ts";
import type {
  AccessToken,
  ChangeNumber,
  CommandId,
  Entry,
  Epoch,
  GroupId,
  Library,
  Outcome,
  RecordId,
  RefreshToken,
  Timestamp,
  UserId,
} from "../api/generated.ts";
import { again, lineOf, waitingOn } from "../frame/kept.ts";
import type { Cell } from "./cells.ts";
import type { Base, Draft, Drafted, Seen } from "./command.ts";
import { learnLibraries, syncing, takePages, takeText } from "./copy.ts";
import { openDb } from "./db.ts";
import { findUnneeded } from "./file.ts";
import { bytes, localLibrary, uuid } from "./ids.ts";
import { add, batch, dismiss, hear, putAside, readyAside, retryAside } from "./log.ts";
import type { Around } from "./question.ts";
import type { KeptEdit } from "./read/kept.ts";
import { answer } from "./read.ts";
import { keepSession } from "./session.ts";
import { type Exchange, fresh, learn, next } from "./sync.ts";
import { type DeviceMs, mint, type Moment, type ServerMs, type SteadyMs } from "./time.ts";
import { project } from "./view.ts";

const T = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const [first, second] = epochs;
const third = "c4d2e8f1-6a3b-4c59-9e07-1b2d3f4a5c6e" as Epoch;
const account = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const other = "9b3e5d7f-1a2c-4e6b-8d0f-2a4c6e8a0b1d" as UserId;
const born = "2026-12-19T10:00:01.482Z" as Timestamp;
const item = recordId(1);
const note = recordId(2);

const id = (n: number, at = T) =>
  mint<CommandId>(at as ServerMs, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, n >> 8, n]));
const created = id(900);
const on = (version: CommandId | null) => ({ version }) as Base;
const title = (value: string, base: Base): Draft => ({
  type: "item.set",
  item,
  field: "title",
  value,
  base,
});
const date = (value: string, base: Base): Draft => ({
  type: "item.set",
  item,
  field: "date",
  value,
  base,
});

const attach = {
  type: "attachment.set_file",
  attachment: recordId(5),
  content_type: "application/pdf",
  filename: "a.pdf",
  sha256: "a1".repeat(32),
  size: 3,
  base: on(null),
} as Draft;

const applied = (of: CommandId, number: number, version = of): Outcome => ({
  id: of,
  result: "applied",
  number: number as ChangeNumber,
  version,
});
const conflict = (of: CommandId): Outcome => ({ id: of, result: "conflict" });

const home = (head: number): Library => ({
  id: homeId,
  kind: "personal",
  group: null,
  role: "owner",
  head: head as ChangeNumber,
  write: true,
  files: true,
  write_files: true,
});

const entry = (
  number: number,
  command: CommandId,
  cells: Record<string, unknown>,
  { by = other, record = item, kind = "item", large = [] as string[] } = {},
) =>
  ({
    number,
    command,
    account: by,
    record,
    kind,
    cells,
    ...("purged" in cells && { time: born }),
    ...(large.length > 0 && { large }),
  }) as unknown as Entry;

const around: Around = {
  now: T as DeviceMs,
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
};

const moment = (device = T): Moment => ({
  device: device as DeviceMs,
  steady: 0 as SteadyMs,
  chance: 0,
  random: new Uint8Array(10),
});

function device() {
  const db = openDb(testDriver(), project);
  const at = db.change((tx) => {
    keepSession(tx, {
      state: "live",
      access: `xoa${"0".repeat(64)}` as AccessToken,
      refresh: `xor${"0".repeat(64)}` as RefreshToken,
      until: (T + DAY) as DeviceMs,
    });
    learnLibraries(tx, { build: "b", epoch: first, account, libraries: [home(1)] });
    return known(localLibrary(tx, homeId));
  }).value;
  const it = {
    db,
    home: at,
    page(epoch: Epoch, after: number, through: number, changes: Entry[], head = through) {
      const page = {
        epoch,
        after: after as ChangeNumber,
        through: through as ChangeNumber,
        head: head as ChangeNumber,
        changes,
      };
      return db.change((tx) => takePages(tx, at, [page])).value;
    },
    entryTitle(): string | null {
      return db.look(
        (look) =>
          look.one<{ title: string | null }>(
            `select e.title from library l cross join entry e on e.copy = l.shown
             cross join record r on r.id = e.record where r.uid = ?`,
            bytes(item),
          )?.title ?? null,
      );
    },
    save(n: number, draft: Draft, time = T): CommandId {
      const of = id(n, time);
      const [fate] = db.change((tx) => add(tx, at, [{ ...draft, id: of } as Drafted], [])).value;
      expect(fate).toMatchObject({ fate: "saved" });
      return of;
    },
    sent(now = T): CommandId[] {
      const going = db.change((tx) =>
        batch(tx, at, { mode: "together", fails: 0 }, now as ServerMs),
      ).value;
      return going?.commands.map((command) => command.id) ?? [];
    },
    going: (now = T) =>
      db.change((tx) => batch(tx, at, { mode: "together", fails: 0 }, now as ServerMs)).value
        ?.commands ?? [],
    hear: (...outcomes: Outcome[]) =>
      db.change((tx) => hear(tx, at, known(syncing(tx, at) ?? undefined).rank, outcomes)),
    aside: (of: CommandId, cause: "500" | "413" = "500") =>
      db.change((tx) => putAside(tx, of, cause, T as ServerMs, null)),
    readyAside(now = T + HOUR): CommandId | null {
      const going = db.change((tx) => {
        retryAside(tx);
        return readyAside(tx, at, { server: now as ServerMs, device: now as DeviceMs });
      }).value;
      return going?.commands[0].id ?? null;
    },
    restore(epoch: Epoch, { head = 1, listed = true } = {}) {
      const libraries = listed ? [home(head)] : [];
      db.change((tx) => learnLibraries(tx, { build: "b", epoch, account, libraries }));
    },
    list(epoch: Epoch, now: number, libraries = [home(1)]) {
      const step = next(db, { of: "libraries" }, fresh, moment(now)).value;
      if (!("call" in step) || step.call.route !== "libraries") {
        throw new Error("no list was asked for");
      }
      const answer = { build: "b", epoch, account, libraries };
      const reply = { kind: "answer", answer, date: null } as const;
      const times = { sent: now as DeviceMs, received: now as DeviceMs, build: null };
      learn(db, { ...times, to: "libraries", call: step.call, reply }, fresh, moment(now));
    },
    reply(epoch: Epoch, date: number, now = date, library = homeId) {
      const local = known(db.look((look) => localLibrary(look, library)));
      const { cursor } = known(db.look((look) => syncing(look, local) ?? undefined));
      const after = cursor as ChangeNumber;
      const answer = { epoch, after, through: after, head: after, changes: [] };
      const call = {
        route: "changes",
        lane: { of: "changes", library: local },
        request: { params: { library }, query: { epoch, after } },
      } as const;
      const reply = { kind: "answer", answer, date: new Date(date).toUTCString() } as const;
      const times = { sent: now as DeviceMs, received: now as DeviceMs, build: null };
      learn(db, { ...times, to: "changes", call, reply }, fresh, moment(now));
    },
    answer(to: "commands" | "changes", answer: unknown, date: number) {
      const step = next(db, { of: to, library: at }, fresh, moment(date)).value;
      if (!("call" in step) || step.call.route !== to) {
        throw new Error(`no ${to} were asked for`);
      }
      const reply = { kind: "answer", answer, date: new Date(date).toUTCString() };
      const times = { sent: date as DeviceMs, received: date as DeviceMs, build: null };
      const exchange = { ...times, to, call: step.call, reply } as unknown as Exchange;
      learn(db, exchange, fresh, moment(date));
    },
    state(of: CommandId): string | undefined {
      const row = db.look((look) =>
        look.one<{ state: string; cause: string | null }>(
          "select state, cause from edit where id = ?",
          bytes(of),
        ),
      );
      return row && (row.cause === null ? row.state : `${row.state} ${row.cause}`);
    },
    shown(cell = "title", record = item) {
      const found = db.look((look) =>
        answer(look, { ask: "record", library: homeId, record }, new Map(), around),
      );
      const value = (found?.cells as Record<string, { text: string; value?: unknown }>)[cell];
      return value?.text === "here" ? value.value : value?.text;
    },
    held(): CommandId[] {
      return db.look((look) =>
        look
          .all<{ id: Uint8Array }>(
            "select e.id from held h cross join edit e on e.seq = h.edit order by e.seq",
          )
          .map(({ id }) => uuid<CommandId>(id)),
      );
    },
    tags(record = item): string[] {
      const found = db.look((look) =>
        answer(look, { ask: "record", library: homeId, record }, new Map(), around),
      );
      const tags = (found?.tags ?? new Map()) as ReadonlyMap<
        string,
        { text: string; value?: unknown }
      >;
      return [...tags].filter(([, cell]) => cell.value === true).map(([tag]) => tag);
    },
    listed(): string[] {
      return db.look((look) =>
        look
          .all<{ name: string }>(
            `select m.name from library l cross join member m on m.copy = l.shown
             where m.name glob 'tag:*' order by m.name`,
          )
          .map(({ name }) => name),
      );
    },
    kept(now = T): readonly KeptEdit[] {
      const at = { ...around, now: now as DeviceMs };
      return db.look((look) => answer(look, { ask: "kept" }, new Map(), at)).edits;
    },
  };
  it.page(first, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
  return it;
}

describe("an edit that the server applied, after a restore", () => {
  test("goes again under its id before the edits made after it, and no new edit takes its place", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    const sent = it.going();
    it.hear(applied(a, 2));
    const b = it.save(2, date("B", on(null)));
    it.restore(second);
    const c = it.save(3, title("C", on(a)));
    expect(it.going()).toEqual([
      sent[0],
      expect.objectContaining({ id: b }),
      expect.objectContaining({ id: c, base: a }),
    ]);
  });

  test("goes again after the copy covered its cell and the device gave up its text", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    const [sent] = it.going();
    it.hear(applied(a, 2));
    it.page(first, 1, 2, [entry(2, a, { title: "A" }, { by: account })]);
    expect(it.state(a)).toBe("applied");
    it.restore(second);
    expect(it.going()).toEqual([sent]);
  });

  test("goes again while the last answer of its library is dated less than 90 days after its id", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.reply(first, T + 90 * DAY - 1000);
    it.list(second, T + 90 * DAY);
    expect(it.sent(T + 90 * DAY)).toEqual([a]);
  });

  test("goes no more once an answer of its library is dated 90 days after the time in its id", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.reply(first, T + 90 * DAY);
    it.list(second, T + 90 * DAY);
    expect(it.sent(T + 90 * DAY)).toEqual([]);
    expect(it.state(a)).toBe("applied");
  });

  test("goes again when only an answer of another library is dated 90 days after its id", () => {
    const it = device();
    const team = {
      ...home(0),
      id: groupId,
      kind: "group",
      group: groupId as unknown as GroupId,
    } as const;
    it.list(first, T, [home(1), team]);
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.reply(first, T + 90 * DAY, T + DAY, groupId);
    it.list(second, T + DAY, [home(1), team]);
    expect(it.sent(T + DAY)).toEqual([a]);
  });

  test("goes again when only a correction of the clock that the device learned before says that 90 days passed", () => {
    const it = device();
    it.reply(first, T, T - 3 * DAY);
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.page(first, 1, 2, [entry(2, a, { title: "A" }, { by: account })]);
    it.list(second, T + 88 * DAY);
    expect(it.sent(T + 88 * DAY)).toEqual([a]);
  });

  test("gives way to a later edit of its cell that names it and wrote, which goes on its base", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const b = it.save(2, title("B", on(a)));
    const [sent] = it.going();
    it.hear(applied(b, 3));
    it.restore(second);
    expect(it.going()).toEqual([{ ...sent, base: created }]);
  });

  test("gives way twice, and the last edit goes on the base that the first one had", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const b = it.save(2, title("B", on(a)));
    it.sent();
    it.hear(applied(b, 3));
    const c = it.save(3, title("C", on(b)));
    const [sent] = it.going();
    it.hear(applied(c, 4));
    it.restore(second);
    expect(it.going()).toEqual([{ ...sent, base: created }]);
  });

  test("gives way also when the answer of the later edit proves the first", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    const b = it.save(2, title("B", on(a)));
    const [, sent] = it.going();
    it.hear(applied(b, 3));
    expect(it.state(a)).toBe("applied");
    it.restore(second);
    expect(it.going()).toEqual([{ ...sent, base: created }]);
  });

  test("leaves the file of an attachment to the repair of files after a restore", () => {
    const it = device();
    const set = it.save(1, attach);
    it.sent();
    it.hear(applied(set, 2));
    it.restore(second);
    expect(it.sent()).toEqual([]);
    expect(it.state(set)).toBe("applied");
  });

  test("goes again beside a later edit that the server applied with another version", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const b = it.save(2, title("B", on(a)));
    it.sent();
    it.hear(applied(b, 3, id(800)));
    it.restore(second);
    expect(it.sent()).toEqual([a, b]);
  });

  test("goes again after a second restore when the first restored server applied it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.sent()).toEqual([a]);
    it.hear(applied(a, 2));
    it.restore(third);
    expect(it.sent()).toEqual([a]);
  });

  test("is held no more once the restored server refuses it, and its text stays to decide", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.hear(conflict(a));
    expect(it.state(a)).toBe("refused conflict");
    expect(it.held()).toEqual([]);
    it.restore(third);
    expect(it.sent()).toEqual([]);
    expect(it.kept().map(({ id, command }) => [id, command])).toEqual([
      [a, expect.objectContaining({ value: "A" })],
    ]);
  });
});

describe("an edit that names one that goes again", () => {
  const seen = (...cells: [string, CommandId][]) => cells as unknown as Seen;

  test("waits behind it, a purge by the versions that it stored, and goes aside with it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const purge = it.save(2, {
      type: "record.purge",
      record: item,
      seen: seen(["purged", created], ["title", a]),
    });
    it.sent();
    it.hear(applied(purge, 3));
    it.restore(second);
    expect(it.sent()).toEqual([a, purge]);
    it.aside(a);
    expect(it.state(purge)).toBe("aside behind");
  });

  test("waits behind an edit of a record below whose version it stored, and goes aside with it", () => {
    const it = device();
    const text = it.save(1, { type: "note.set_text", note, text: "t", base: on(null) });
    it.sent();
    it.hear(applied(text, 2));
    const purge = it.save(2, {
      type: "record.purge",
      record: item,
      seen: seen(["purged", created]),
      below: [[note, seen(["text", text])]],
    });
    it.sent();
    it.hear(applied(purge, 3));
    it.restore(second);
    expect(it.sent()).toEqual([text, purge]);
    it.aside(text);
    expect(it.state(purge)).toBe("aside behind");
  });

  test("keeps a purge that went again and waits aside behind it on the screen, and a copy passes over its record", () => {
    const it = device();
    it.page(first, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    const life = () =>
      it.db.look((look) =>
        answer(look, { ask: "life", library: homeId, records: [item] }, new Map(), around),
      );
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const purge = it.save(2, {
      type: "record.purge",
      record: item,
      seen: seen(["purged", created], ["title", a]),
    });
    it.sent();
    it.hear(applied(purge, 3));
    it.restore(second);
    expect(it.sent()).toEqual([a, purge]);
    expect(life()).toEqual(["purging"]);
    it.aside(a);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.state(purge)).toBe("aside behind");
    expect(it.entryTitle()).toBeNull();
    expect(life()).toEqual(["purging"]);
  });

  test("waits for it also when it was put aside before the restore", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const purge = it.save(2, {
      type: "record.purge",
      record: item,
      seen: seen(["purged", created], ["title", a]),
    });
    it.sent();
    it.aside(purge);
    it.restore(second);
    expect(it.readyAside()).toBeNull();
    expect(it.sent()).toEqual([a]);
    it.hear(applied(a, 2));
    expect(it.readyAside()).toBe(purge);
  });

  test("goes aside behind it when it went aside before, also from the outbox", () => {
    const it = device();
    const ice = it.save(1, { type: "item.tag", item, tag: "ice", present: true, base: on(null) });
    const rename = it.save(2, {
      type: "item.retag",
      item,
      tag: "ice",
      to: "snow",
      base: on(ice),
      to_base: on(null),
    });
    expect(it.sent()).toEqual([ice, rename]);
    it.aside(ice);
    it.page(first, 1, 2, [
      entry(2, rename, { "tag:ice": false, "tag:snow": true }, { by: account }),
    ]);
    expect([it.state(ice), it.state(rename)]).toEqual(["aside 500", "applied"]);
    const again = it.save(3, {
      type: "item.tag",
      item,
      tag: "ice",
      present: true,
      base: on(rename),
    });
    it.restore(second);
    expect([it.state(rename), it.state(again)]).toEqual(["aside behind", "aside behind"]);
    expect(it.sent()).toEqual([]);
  });

  test("waits for the creation of its record that goes again", () => {
    const it = device();
    const made = recordId(3);
    const creation = it.save(1, { type: "item.create", item: made, values: { title: "New" } });
    it.sent();
    it.hear(applied(creation, 2));
    const edit = it.save(2, { ...date("1999", on(null)), item: made } as Draft);
    it.restore(second);
    it.aside(creation);
    expect(it.state(edit)).toBe("aside behind");
  });
});

describe("a copy of a book that another device copied again after the restore", () => {
  const book = recordId(3);
  const bobs = id(801);
  const copied = () => {
    const it = device();
    const creation = it.save(1, { type: "item.create", item: book, values: { title: "Rivers" } });
    const tag: Draft = { type: "item.tag", item: book, tag: "ice", present: true, base: on(null) };
    const tagged = it.save(2, tag);
    it.sent();
    it.hear(applied(creation, 2), applied(tagged, 3));
    it.restore(second, { head: 3 });
    return { it, creation, tagged };
  };
  const page = (it: ReturnType<typeof device>, tagged: CommandId) =>
    it.page(second, 0, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, bobs, { purged: false, title: "Coasts" }, { record: book }),
      entry(3, tagged, { "tag:ice": true }, { by: account, record: book }),
    ]);
  const refusedRivers = (it: ReturnType<typeof device>, creation: CommandId) => {
    expect(it.state(creation)).toBe("refused conflict");
    const kept = it.kept().find((edit) => edit.id === creation);
    expect(kept?.command).toMatchObject({ type: "item.create", values: { title: "Rivers" } });
    expect(kept?.wentAgain).toBe(true);
  };

  test("is no proof of the creation of this device when the page with the other creation and the tag comes first", () => {
    const { it, creation, tagged } = copied();
    page(it, tagged);
    expect([it.state(creation), it.state(tagged)]).toEqual(["waiting", "applied"]);
    it.hear(conflict(creation), applied(tagged, 3));
    refusedRivers(it, creation);
  });

  test("keeps the refused creation also when the answer comes before the page", () => {
    const { it, creation, tagged } = copied();
    it.hear(conflict(creation), applied(tagged, 3));
    page(it, tagged);
    refusedRivers(it, creation);
  });

  test("is no proof of the creation of this device when only the answer of the tag has come", () => {
    const { it, creation, tagged } = copied();
    it.hear(applied(tagged, 3));
    expect(it.state(creation)).toBe("waiting");
  });

  test("proves the creation by a page that names it, or by a later edit that wrote on its version", () => {
    const { it, creation, tagged } = copied();
    it.page(second, 0, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, creation, { purged: false, title: "Rivers" }, { by: account, record: book }),
      entry(3, tagged, { "tag:ice": true }, { by: account, record: book }),
    ]);
    expect([it.state(creation), it.state(tagged)]).toEqual(["applied", "applied"]);
    const other = copied();
    const renamed = other.it.save(3, {
      ...title("Ponds", on(other.creation)),
      item: book,
    } as Draft);
    other.it.hear(applied(renamed, 4));
    expect(other.it.state(other.creation)).toBe("applied");
  });
});

describe("an edit of a library that the first list after the restore leaves out", () => {
  test("waits with the lost library, is not sent, and goes when a later list names it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second, { listed: false });
    expect(it.kept().map(({ id, why }) => [id, why])).toEqual([[a, "lost"]]);
    const commands = { of: "commands", library: it.home } as const;
    expect(next(it.db, commands, fresh, moment()).value).toEqual({ wait: null });
    it.restore(second);
    const step = next(it.db, commands, fresh, moment()).value;
    expect(step).toMatchObject({ call: { request: { body: { epoch: second } } } });
    const body = "call" in step && step.call.route === "commands" ? step.call.request.body : null;
    expect(body?.commands.map(({ id }) => id)).toEqual([a]);
  });
});

describe("an edit of a library that comes back after the restore", () => {
  test("has no known present value until the first copy of the library is shown", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second, { listed: false });
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.hear(conflict(a));
    expect(it.kept().map(({ id, why, nowUnknown }) => [id, why, nowUnknown])).toEqual([
      [a, "conflict", true],
    ]);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.kept().map(({ nowUnknown }) => nowUnknown)).toEqual([false]);
  });
});

describe("an edit of a library that the device lost before the restore", () => {
  test("goes again when the list of the new epoch names the library", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(first, { listed: false });
    expect(it.kept()).toEqual([]);
    it.restore(second);
    expect(it.sent()).toEqual([a]);
  });
});

describe("the screen after a restore", () => {
  test("shows the value of an edit that went again while it is put aside", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.state(a)).toBe("aside 500");
    expect(it.shown()).toBe("A");
  });

  test("shows no waiting edit over a later one of its cell that is applied, whatever version it names", () => {
    const it = device();
    const draft = it.save(1, title("Draft", on(created)));
    it.sent();
    it.hear(applied(draft, 2));
    it.page(first, 1, 2, [entry(2, draft, { title: "Draft" }, { by: account })]);
    const revision = id(700);
    it.page(first, 2, 3, [entry(3, revision, { title: "Revision" })]);
    const final = it.save(2, title("Final", on(revision)));
    it.sent();
    it.hear(applied(final, 4));
    it.restore(second);
    expect(it.sent()).toEqual([draft, final]);
    it.aside(draft);
    expect(it.sent()).toEqual([final]);
    it.hear(applied(final, 4, id(701)));
    expect(it.state(draft)).toBe("aside 500");
    expect(it.shown()).toBe("Final");
    const { base } = titleOf(it);
    expect(base).toEqual(on(id(701)));
    it.save(3, title("Fixed", base));
    expect(it.shown()).toBe("Fixed");
  });

  test("shows no waiting edit over a later one of its cell that a page proves before the answer of both", () => {
    const it = device();
    const draft = it.save(1, title("Draft", on(created)));
    it.sent();
    it.hear(applied(draft, 2));
    it.page(first, 1, 2, [entry(2, draft, { title: "Draft" }, { by: account })]);
    const revision = id(700);
    it.page(first, 2, 3, [entry(3, revision, { title: "Revision" })]);
    const final = it.save(2, title("Final", on(revision)));
    it.sent();
    it.hear(applied(final, 4));
    it.restore(second, { head: 5 });
    expect(it.sent()).toEqual([draft, final]);
    it.page(
      second,
      0,
      4,
      [entry(1, created, { purged: false }), entry(4, final, { title: "Final" }, { by: account })],
      5,
    );
    expect([it.state(draft), it.state(final)]).toEqual(["waiting", "applied"]);
    expect([it.shown(), it.entryTitle()]).toEqual(["Final", "Final"]);
  });

  test("shows a page that proves a rename over earlier edits of both its tags that are put aside", () => {
    const it = device();
    it.page(first, 1, 2, [entry(2, id(500), { "tag:snow": true })]);
    const ice = it.save(1, { type: "item.tag", item, tag: "ice", present: true, base: on(null) });
    const unsnow = it.save(2, {
      type: "item.tag",
      item,
      tag: "snow",
      present: false,
      base: on(id(500)),
    });
    const rename = it.save(3, {
      type: "item.retag",
      item,
      tag: "ice",
      to: "snow",
      base: on(ice),
      to_base: on(unsnow),
    });
    it.sent();
    it.hear(applied(ice, 3), applied(unsnow, 4), applied(rename, 5));
    it.restore(second, { head: 5 });
    expect(it.sent()).toEqual([ice, unsnow, rename]);
    it.aside(ice);
    it.aside(unsnow);
    it.page(second, 0, 5, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(5, rename, { "tag:ice": false, "tag:snow": true }, { by: account }),
    ]);
    expect([it.state(ice), it.state(unsnow), it.state(rename)]).toEqual([
      "aside 500",
      "aside 500",
      "applied",
    ]);
    expect(it.tags()).toEqual(["snow"]);
    expect(it.listed()).toEqual(["tag:snow"]);
  });

  test("shows the last text of the user until the second copy is shown, and then the final text that only that copy holds", () => {
    const it = device();
    const draft = it.save(1, title("Draft", on(created)));
    it.sent();
    it.hear(applied(draft, 2));
    it.page(first, 1, 2, [entry(2, draft, { title: "Draft" }, { by: account })]);
    const revision = id(700);
    it.page(first, 2, 3, [entry(3, revision, { title: "Revision" })]);
    const final = it.save(2, title("Final", on(revision)));
    it.sent();
    it.hear(applied(final, 4));
    const correction = it.save(3, title("Corrected", on(final)));
    it.sent();
    it.hear(applied(correction, 5));
    it.page(first, 3, 5, [entry(5, correction, { title: "Corrected" }, { by: account })]);
    it.restore(second, { head: 4 });
    expect(it.sent()).toEqual([draft, correction]);
    it.hear(applied(draft, 2), conflict(correction));
    expect([it.shown(), it.entryTitle()]).toEqual(["Corrected", "Corrected"]);
    it.page(
      second,
      0,
      4,
      [entry(1, created, { purged: false }), entry(4, final, { title: "Final" }, { by: account })],
      5,
    );
    expect([it.shown(), it.entryTitle()]).toEqual(["Corrected", "Corrected"]);
    it.page(second, 4, 5, [entry(5, id(702), { date: "2020" })]);
    expect([it.shown(), it.entryTitle()]).toEqual(["Final", "Final"]);
  });

  const named = () => {
    const it = device();
    const old = it.save(1, title("Mine", on(created)));
    it.sent();
    it.hear(applied(old, 2));
    it.page(first, 1, 2, [entry(2, old, { title: "Mine" }, { by: account })]);
    it.page(first, 2, 3, [entry(3, id(703), { title: "Theirs" })]);
    it.reply(first, T + 90 * DAY);
    it.restore(second, { head: 3 });
    expect([it.sent(T + 90 * DAY), it.shown(), it.entryTitle()]).toEqual([[], "Theirs", "Theirs"]);
    it.page(
      second,
      0,
      2,
      [entry(1, created, { purged: false }), entry(2, old, { title: "Mine" }, { by: account })],
      3,
    );
    expect([it.shown(), it.entryTitle()]).toEqual(["Theirs", "Theirs"]);
    return it;
  };

  test("shows an old edit that a page of the second copy names once that copy is shown", () => {
    const it = named();
    it.page(second, 2, 3, [entry(3, id(706), { date: "2020" })]);
    expect([it.shown(), it.entryTitle()]).toEqual(["Mine", "Mine"]);
  });

  test("shows no old edit that a page of the second copy names after a third epoch begins", () => {
    const it = named();
    it.restore(third, { head: 3 });
    expect([it.sent(T + 90 * DAY), it.shown(), it.entryTitle()]).toEqual([[], "Theirs", "Theirs"]);
  });

  test("shows the comment of an annotation that a page of the second copy names once that copy is shown, in the reader as in the record", () => {
    const it = device();
    const [file, mark] = [recordId(4), recordId(5)];
    const of = (kind: string, record = mark) => ({ record, kind });
    const made = [
      entry(2, id(610), { purged: false, parent: null }, of("attachment", file)),
      entry(3, id(611), { purged: false, parent: file, comment: "Old" }, of("annotation")),
    ];
    it.page(first, 1, 3, made);
    const old = it.save(1, {
      type: "annotation.set",
      annotation: mark,
      field: "comment",
      value: "Mine",
      base: on(id(611)),
    });
    it.sent();
    it.hear(applied(old, 4));
    it.page(first, 3, 4, [
      entry(4, old, { comment: "Mine" }, { by: account, ...of("annotation") }),
    ]);
    it.page(first, 4, 5, [
      entry(5, id(705), { comment: "Later" }, { by: account, ...of("annotation") }),
    ]);
    it.reply(first, T + 90 * DAY);
    it.restore(second, { head: 5 });
    const comments = () => {
      const [row] = it.db.look((look) =>
        answer(look, { ask: "annotations", library: homeId, attachment: file }, new Map(), around),
      );
      const comment = row?.cells.comment;
      return comment?.text === "here" ? [comment.value, comment.base] : comment;
    };
    expect([it.sent(T + 90 * DAY), comments(), it.shown("comment", mark)]).toEqual([
      [],
      ["Later", on(id(705))],
      "Later",
    ]);
    it.page(
      second,
      0,
      4,
      [
        entry(1, created, { purged: false }),
        made[0] as Entry,
        entry(3, id(611), { purged: false, parent: file }, of("annotation")),
        entry(4, old, { comment: "Mine" }, { by: account, ...of("annotation") }),
      ],
      5,
    );
    expect([comments(), it.shown("comment", mark)]).toEqual([["Later", on(id(705))], "Later"]);
    it.page(second, 4, 5, [entry(5, id(706), { date: "2020" })]);
    expect([comments(), it.shown("comment", mark)]).toEqual([["Mine", on(old)], "Mine"]);
  });

  test("holds no tag of an old edit that only a page of the second copy names, also for the tags of the library", () => {
    const it = device();
    const ice = it.save(1, { type: "item.tag", item, tag: "ice", present: true, base: on(null) });
    it.sent();
    it.hear(applied(ice, 2));
    it.page(first, 1, 2, [entry(2, ice, { "tag:ice": true }, { by: account })]);
    it.page(first, 2, 3, [entry(3, id(704), { "tag:ice": false })]);
    it.reply(first, T + 90 * DAY);
    it.restore(second, { head: 3 });
    expect([it.sent(T + 90 * DAY), it.tags()]).toEqual([[], []]);
    it.page(
      second,
      0,
      2,
      [entry(1, created, { purged: false }), entry(2, ice, { "tag:ice": true }, { by: account })],
      3,
    );
    const items = () =>
      it.db.look((look) =>
        answer(look, { ask: "tagged", library: homeId, tag: "ice" }, new Map(), around),
      ).items;
    expect([it.tags(), items()]).toEqual([[], []]);
    it.restore(third, { head: 3 });
    expect([it.sent(T + 90 * DAY), it.tags(), items()]).toEqual([[], [], []]);
  });

  test("keeps the tag that the copy on screen holds when a third epoch begins over a second copy that names the same edit", () => {
    const it = device();
    const ice = it.save(1, { type: "item.tag", item, tag: "ice", present: true, base: on(null) });
    it.sent();
    it.hear(applied(ice, 2));
    it.page(first, 1, 2, [entry(2, ice, { "tag:ice": true }, { by: account })]);
    it.reply(first, T + 90 * DAY);
    it.restore(second, { head: 3 });
    it.page(
      second,
      0,
      2,
      [entry(1, created, { purged: false }), entry(2, ice, { "tag:ice": true }, { by: account })],
      3,
    );
    it.restore(third, { head: 2 });
    const { items } = it.db.look((look) =>
      answer(look, { ask: "tagged", library: homeId, tag: "ice" }, new Map(), around),
    );
    expect([it.sent(T + 90 * DAY), it.tags(), items.map(({ record }) => record)]).toEqual([
      [],
      ["ice"],
      [item],
    ]);
  });

  const renamed = (isMadeBefore: boolean) => {
    const it = device();
    const paper = recordId(3);
    const ofPaper = [
      entry(3, id(601), { purged: false, title: "Second" }, { record: paper }),
      entry(4, id(602), { "tag:snow": true }, { record: paper }),
    ];
    it.page(first, 1, 4, [entry(2, id(600), { "tag:ice": true }), ...ofPaper]);
    if (!isMadeBefore) {
      it.restore(second, { head: 6 });
    }
    const rename = it.save(1, {
      type: "item.retag",
      item,
      tag: "ice",
      to: "snow",
      base: on(id(600)),
      to_base: on(null),
    });
    if (isMadeBefore) {
      it.sent();
      it.hear(applied(rename, 5));
      it.restore(second, { head: 6 });
    }
    expect(it.sent()).toEqual([rename]);
    it.page(
      second,
      0,
      5,
      [
        entry(1, created, { purged: false, title: "Old" }),
        ...ofPaper,
        entry(5, rename, { "tag:ice": false, "tag:snow": true }, { by: account }),
      ],
      6,
    );
    expect([it.state(rename), it.tags()]).toEqual(["applied", ["snow"]]);
    const snowy = () =>
      it.db
        .look((look) =>
          answer(look, { ask: "tagged", library: homeId, tag: "snow" }, new Map(), around),
        )
        .items.map(({ record }) => record);
    return { it, paper, ofPaper, snowy };
  };

  const moments = [
    ["before the restore", true],
    ["while the second copy loads", false],
  ] as const;

  test.each(moments)(
    "shows a rename made %s that a page proves until the second copy is shown, and then the tag that another account took off",
    (_, isMadeBefore) => {
      const { it, paper, snowy } = renamed(isMadeBefore);
      it.page(
        second,
        5,
        7,
        [
          entry(6, id(603), { purged: false, title: "Third" }, { record: recordId(4) }),
          entry(7, id(604), { "tag:snow": false }),
        ],
        8,
      );
      expect([it.tags(), snowy()]).toEqual([["snow"], [item, paper]]);
      it.page(second, 7, 8, [entry(8, id(605), { date: "2020" }, { record: recordId(4) })]);
      const writes = it.db.look((look) => look.all("select 1 from write"));
      expect([it.tags(), snowy(), it.listed(), writes]).toEqual([[], [paper], ["tag:snow"], []]);
    },
  );

  test.each(moments)(
    "shows a rename made %s that a page proved until the copy of a third epoch is shown, also once the device holds it no more",
    (_, isMadeBefore) => {
      const { it, paper, ofPaper, snowy } = renamed(isMadeBefore);
      const dated = {
        epoch: second,
        after: 5,
        through: 6,
        head: 7,
        changes: [entry(6, id(603), { purged: false, title: "Third" }, { record: recordId(4) })],
      };
      it.answer("changes", dated, T + 90 * DAY);
      expect(it.held()).toEqual([]);
      it.restore(third, { head: 4 });
      expect([it.sent(T + 90 * DAY), it.tags(), snowy()]).toEqual([[], ["snow"], [item, paper]]);
      it.page(third, 0, 4, [
        entry(1, created, { purged: false, title: "Old" }),
        entry(2, id(600), { "tag:ice": true }),
        ...ofPaper,
      ]);
      expect([it.tags(), snowy()]).toEqual([["ice"], [paper]]);
    },
  );

  test("renames only the items that hold the tag on the screen while the second copy names an old edit of it, also after a third epoch begins", () => {
    const it = device();
    const paper = recordId(3);
    const theirs = [
      entry(2, id(601), { purged: false }, { record: paper }),
      entry(3, id(602), { "tag:snow": true }, { record: paper }),
    ];
    it.page(first, 1, 3, theirs);
    const snow = { type: "item.tag", item, tag: "snow" } as const;
    const add = it.save(1, { ...snow, present: true, base: on(null) });
    it.sent();
    it.hear(applied(add, 4));
    const remove = it.save(2, { ...snow, present: false, base: on(add) });
    it.sent();
    it.hear(applied(remove, 5));
    it.page(first, 3, 5, [entry(5, remove, { "tag:snow": false }, { by: account })]);
    it.restore(second, { head: 6 });
    expect(it.sent()).toEqual([remove]);
    it.hear(conflict(remove));
    it.page(
      second,
      0,
      4,
      [
        entry(1, created, { purged: false, title: "Old" }),
        ...theirs,
        entry(4, add, { "tag:snow": true }, { by: account }),
      ],
      6,
    );
    const tagged = () =>
      it.db
        .look((look) =>
          answer(look, { ask: "tagged", library: homeId, tag: "snow" }, new Map(), around),
        )
        .items.map(({ record }) => record);
    expect([it.tags(), tagged()]).toEqual([[], [paper]]);
    it.restore(third, { head: 5 });
    expect(it.sent()).toEqual([]);
    expect([it.tags(), tagged()]).toEqual([[], [paper]]);
  });

  test("copies a note as the copy on the screen holds it, and not its text from the second copy and its trash from the first", () => {
    const it = device();
    const text = (value: string, base: CommandId): Draft => ({
      type: "note.set_text",
      note,
      text: value,
      base: on(base),
    });
    const trash = (trashed: boolean, base: CommandId | null): Draft => ({
      type: "record.trash",
      record: note,
      trashed,
      base: on(base),
    });
    const mine = { by: account, record: note, kind: "note" };
    const made = { purged: false, parent: item };
    const ofNote = { record: note, kind: "note" };
    const papers = [
      entry(4, id(601), { purged: false }, { record: recordId(7) }),
      entry(5, id(602), { purged: false }, { record: recordId(8) }),
    ];
    it.page(first, 1, 2, [entry(2, id(600), { ...made, text: "<p>Old</p>" }, ofNote)]);
    const secret = it.save(1, text("<p>Private</p>", id(600)));
    it.sent();
    it.hear(applied(secret, 3));
    it.page(first, 2, 5, [entry(3, secret, { text: "<p>Private</p>" }, mine), ...papers]);
    const away = it.save(2, trash(true, null));
    it.sent();
    it.hear(applied(away, 6));
    it.page(first, 5, 6, [entry(6, away, { trashed: true }, mine)]);
    const back = it.save(3, trash(false, away));
    it.sent();
    it.hear(applied(back, 7));
    const open = it.save(4, text("<p>Public</p>", secret));
    it.sent();
    it.hear(applied(open, 8));
    it.page(first, 6, 8, [
      entry(7, back, { trashed: false }, mine),
      entry(8, open, { text: "<p>Public</p>" }, mine),
    ]);
    it.restore(second, { head: 6 });
    expect(it.sent()).toEqual([back, open]);
    it.hear(conflict(back), conflict(open));
    it.page(
      second,
      0,
      3,
      [
        entry(1, created, { purged: false, title: "Old" }),
        entry(2, id(600), made, ofNote),
        entry(3, secret, { text: "<p>Private</p>" }, mine),
      ],
      6,
    );
    const copied = () => {
      const found = it.db.look((look) =>
        answer(look, { ask: "branches", library: homeId, records: [item] }, new Map(), around),
      );
      return found === "part"
        ? found
        : found.picked[0]?.below.map(({ source }) =>
            source.kind === "note" && source.cells.text.text === "here"
              ? source.cells.text.value
              : null,
          );
    };
    expect(copied()).toEqual(["<p>Public</p>"]);
    it.page(second, 3, 6, [...papers, entry(6, away, { trashed: true }, mine)]);
    expect(copied()).toEqual([]);
  });

  test("answers the life of a record as the list shows it while the copy of a third epoch names its purge, which the second refused", () => {
    const it = device();
    const life = () =>
      it.db.look((look) =>
        answer(look, { ask: "life", library: homeId, records: [item] }, new Map(), around),
      );
    const theirs = id(600);
    it.page(first, 1, 2, [entry(2, theirs, { trashed: true })]);
    const purge = it.save(1, {
      type: "record.purge",
      record: item,
      seen: [
        ["purged", created],
        ["trashed", theirs],
      ] as unknown as Seen,
    });
    it.sent();
    it.hear(applied(purge, 3));
    it.page(first, 2, 3, [entry(3, purge, { purged: true }, { by: account })]);
    it.restore(second);
    expect(it.sent()).toEqual([purge]);
    it.hear(conflict(purge));
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect([life(), it.entryTitle()]).toEqual([["live"], "Old"]);
    it.restore(third, { head: 4 });
    expect(it.sent()).toEqual([]);
    it.page(third, 0, 3, [entry(3, purge, { purged: true }, { by: account })], 4);
    expect([life(), it.entryTitle()]).toEqual([["live"], "Old"]);
    it.page(third, 3, 4, [entry(4, id(601), { purged: false }, { record: recordId(7) })]);
    expect([life(), it.entryTitle()]).toEqual([["purged"], null]);
  });

  const resentTag = () => {
    const it = device();
    const paper = recordId(3);
    const theirs = [
      entry(2, id(600), { "tag:ice": true }),
      entry(3, id(601), { purged: false, title: "Second" }, { record: paper }),
    ];
    it.page(first, 1, 3, theirs);
    const ice = it.save(1, {
      type: "item.tag",
      item: paper,
      tag: "ice",
      present: true,
      base: on(null),
    });
    it.sent();
    it.hear(applied(ice, 4));
    it.restore(second, { head: 3 });
    it.page(second, 0, 3, [entry(1, created, { purged: false, title: "Old" }), ...theirs]);
    expect(it.sent()).toEqual([ice]);
    const ofIce = () =>
      it.db.look((look) => {
        const [count] = answer(
          look,
          { ask: "tags", library: homeId, scope: "all" },
          new Map(),
          around,
        );
        const order = {
          library: homeId,
          scope: "all",
          match: "",
          sort: "title",
          down: false,
        } as const;
        const list = answer(
          look,
          { ask: "list", ...order, tags: ["ice"], from: 0, to: 9 },
          new Map(),
          around,
        );
        const { items } = answer(
          look,
          { ask: "tagged", library: homeId, tag: "ice" },
          new Map(),
          around,
        );
        return {
          tags: it.tags(paper),
          count: count && [count.tag, count.items],
          listed: list.rows.map(({ record }) => record),
          renamed: items.map(({ record }) => record),
        };
      });
    return { it, ice, paper, ofIce };
  };
  const withoutIt = { tags: [], count: ["ice", 1], listed: [item], renamed: [item] };

  test("counts, lists and renames a tag without a resend of it that the user gave up", () => {
    const { it, ice, paper, ofIce } = resentTag();
    it.aside(ice);
    expect([it.state(ice), ofIce()]).toEqual([
      "aside 500",
      { tags: ["ice"], count: ["ice", 2], listed: [item, paper], renamed: [item, paper] },
    ]);
    it.db.change((tx) => dismiss(tx, [ice]));
    expect([it.state(ice), ofIce()]).toEqual(["dismissed 500", withoutIt]);
  });

  test.each<[string, Outcome["result"]]>([
    ["refused conflict", "conflict"],
    ["expired", "expired"],
  ])(
    "counts, lists and renames a tag without a resend of it that is %s, and after the user gave it up",
    (state, result) => {
      const { it, ice, ofIce } = resentTag();
      it.hear({ id: ice, result } as Outcome);
      expect([it.state(ice), ofIce()]).toEqual([state, withoutIt]);
      it.db.change((tx) => dismiss(tx, [ice]));
      expect(ofIce()).toEqual(withoutIt);
    },
  );

  test("lists a tag of the restored server when the device drops an old edit of it that does not go again", () => {
    const it = device();
    const ice = it.save(1, { type: "item.tag", item, tag: "ice", present: true, base: on(null) });
    it.sent();
    it.hear(applied(ice, 2));
    it.reply(first, T + 90 * DAY);
    it.restore(second, { head: 2 });
    expect(it.sent(T + 90 * DAY)).toEqual([]);
    it.page(second, 0, 2, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, id(600), { "tag:ice": true }),
    ]);
    const writes = it.db.look((look) => look.all("select 1 from write"));
    expect([writes, it.tags(), it.listed()]).toEqual([[], ["ice"], ["tag:ice"]]);
  });

  function titleOf(it: ReturnType<typeof device>): { readonly base: Base } {
    const found = it.db.look((look) =>
      answer(look, { ask: "record", library: homeId, record: item }, new Map(), around),
    );
    return known((found?.cells as Record<string, { base: Base }> | undefined)?.["title"]);
  }
});

describe("the screen while the second copy of a restore loads", () => {
  const paper = recordId(3);
  const ofPaper = (value: string, base: CommandId) =>
    ({ ...title(value, on(base)), item: paper }) as Draft;
  const read = (it: ReturnType<typeof device>, record = paper) => {
    const found = it.db.look((look) =>
      answer(look, { ask: "record", library: homeId, record }, new Map(), around),
    );
    const cell = (found?.cells as Record<string, Cell<string>> | undefined)?.["title"];
    return cell?.text === "here" ? cell : null;
  };
  const listed = (it: ReturnType<typeof device>, word = "") =>
    it.db.look((look) =>
      answer(
        look,
        {
          ask: "list",
          library: homeId,
          scope: "all",
          match: word,
          sort: "title",
          down: false,
          tags: [],
          from: 0,
          to: 9,
        },
        new Map(),
        around,
      ).rows.map((row) => row.title),
    );
  const written = (isCovered: boolean) => {
    const it = device();
    const secret = it.save(1, { type: "item.create", item: paper, values: { title: "Secret" } });
    it.sent();
    it.hear(applied(secret, 2));
    const four = it.save(2, ofPaper("Participant 4", secret));
    it.sent();
    it.hear(applied(four, 3));
    const last = it.save(3, ofPaper("Participant 04", four));
    it.sent();
    it.hear(applied(last, 4));
    const mine = { by: account, record: paper };
    if (isCovered) {
      it.page(first, 1, 4, [
        entry(2, secret, { purged: false }, mine),
        entry(4, last, { title: "Participant 04" }, mine),
      ]);
    }
    const before = [read(it)?.value, listed(it), listed(it, "secret")];
    expect(before).toEqual(["Participant 04", ["Old", "Participant 04"], []]);
    it.restore(second, { head: 4 });
    expect(it.sent()).toEqual([secret, last]);
    return {
      it,
      secret,
      four,
      last,
      look: () => [read(it)?.value, listed(it), listed(it, "secret")],
      before,
      show: () =>
        it.page(
          second,
          0,
          4,
          [
            entry(1, created, { purged: false, title: "Old" }),
            entry(2, secret, { purged: false }, mine),
            entry(3, four, { title: "Participant 4" }, mine),
          ],
          4,
        ),
    };
  };

  const fates: [string, (it: ReturnType<typeof device>, of: CommandId) => void][] = [
    ["refused conflict", (it, of) => it.hear(conflict(of))],
    ["expired", (it, of) => it.hear({ id: of, result: "expired" })],
    ["aside 500", (it, of) => it.aside(of)],
    [
      "dismissed conflict",
      (it, of) => {
        it.hear(conflict(of));
        it.db.change((tx) => dismiss(tx, [of]));
      },
    ],
  ];
  const cases = [true, false].flatMap((isCovered) =>
    fates.map(([state, end]) => [state, isCovered ? "holds" : "lacks", isCovered, end] as const),
  );

  test.each(cases)(
    "keeps the last text when it goes again and is %s, also over an older text whose resend is applied, when the first copy %s it",
    (state, _, isCovered, end) => {
      const { it, secret, last, look, before, show } = written(isCovered);
      end(it, last);
      expect([it.state(last), look()]).toEqual([state, before]);
      it.hear(applied(secret, 2));
      expect([it.state(secret), look()]).toEqual(["applied", before]);
      it.restore(second, { head: 4 });
      expect(look()).toEqual(before);
      show();
      const now = state.startsWith("aside") ? "Participant 04" : "Participant 4";
      expect(look()).toEqual([now, ["Old", now], []]);
    },
  );

  test("shows an edit of the user on such a text at once, and the last text again when the server refuses it", () => {
    const { it, secret, last } = written(true);
    expect(read(it)).toMatchObject({ base: on(last), from: "own" });
    it.hear(applied(secret, 2), applied(last, 4));
    expect(read(it)).toMatchObject({ base: on(last), from: "server" });
    const next = it.save(4, ofPaper("Participant five", last));
    expect([read(it)?.value, it.sent()]).toEqual(["Participant five", [next]]);
    it.restore(second, { head: 4 });
    expect(read(it)?.value).toBe("Participant five");
    it.hear(conflict(next));
    expect([it.state(next), read(it)?.value]).toEqual(["refused conflict", "Participant 04"]);
  });

  test("shows the text of another user again when the server refuses the two edits made on it, also beside a file that the device attached, whose edit does not go again", () => {
    const it = device();
    const set = it.save(1, attach);
    it.sent();
    it.hear(applied(set, 2));
    const theirs = id(700);
    it.page(first, 1, 3, [entry(3, theirs, { title: "Participant 04" })]);
    it.restore(second);
    const name = it.save(2, title("Participant 5, Ada Verrin", on(theirs)));
    expect(it.sent()).toEqual([name]);
    it.restore(second);
    const without = it.save(3, title("Participant 5", on(name)));
    expect([it.sent(), it.shown()]).toEqual([[name, without], "Participant 5"]);
    it.hear(conflict(name), conflict(without));
    expect([it.shown(), it.entryTitle()]).toEqual(["Participant 04", "Participant 04"]);
  });

  const ice = (present: boolean, base: CommandId): Draft => ({
    type: "item.tag",
    item,
    tag: "ice",
    present,
    base: on(base),
  });
  const addedByBoth = (isCovered: boolean) => {
    const it = device();
    const [off, theirs] = [id(600), id(700)];
    it.page(first, 1, 3, [entry(3, off, { "tag:ice": false })]);
    const mine = it.save(1, ice(true, off));
    it.sent();
    it.hear(applied(mine, 4, theirs));
    if (isCovered) {
      it.page(first, 3, 4, [entry(4, theirs, { "tag:ice": true })]);
    }
    it.restore(second, { head: 9 });
    expect([it.sent(), versionOf(it, "ice")]).toEqual([[mine], theirs]);
    return { it, mine, theirs };
  };
  const versionOf = (it: ReturnType<typeof device>, tag: string) => {
    const found = it.db.look((look) =>
      answer(look, { ask: "record", library: homeId, record: item }, new Map(), around),
    );
    const cell = (found?.tags as ReadonlyMap<string, Cell<boolean>> | undefined)?.get(tag);
    return cell?.text === "here" ? cell.base.version : null;
  };

  test.each([
    ["another user, and the copy on the screen holds the tag", 701, true],
    ["another user, and only the answer named the tag", 701, false],
    ["the edit itself, and the copy on the screen holds the tag", 1, true],
  ])(
    "takes a tag off that two users had added on the version of the last answer, which is that of %s",
    (_, n, isCovered) => {
      const { it, mine } = addedByBoth(isCovered);
      const now = id(n);
      it.hear(applied(mine, 2, now));
      expect([it.tags(), versionOf(it, "ice")]).toEqual([["ice"], now]);
      const gone = it.save(2, ice(false, now));
      expect(it.going()).toEqual([expect.objectContaining({ id: gone, base: now })]);
    },
  );

  test("names the version of the last answer also after a third epoch", () => {
    const { it, mine } = addedByBoth(true);
    it.hear(applied(mine, 2, id(701)));
    it.restore(third, { head: 9 });
    expect([it.sent(), versionOf(it, "ice")]).toEqual([[mine], id(701)]);
    it.hear(applied(mine, 3, id(702)));
    expect(versionOf(it, "ice")).toBe(id(702));
  });

  test("keeps the version of a later edit, and of a later rename by another user, on a tag whose addition goes again", () => {
    const later = addedByBoth(true);
    const off = later.it.save(2, ice(false, later.theirs));
    const again = later.it.save(3, ice(true, off));
    later.it.hear(applied(later.mine, 2, id(701)));
    expect(versionOf(later.it, "ice")).toBe(again);
    const it = device();
    const mine = it.save(1, ice(true, created));
    it.sent();
    it.hear(applied(mine, 4, id(700)));
    it.page(first, 1, 5, [entry(5, id(705), { "tag:ice": true, "tag:snow": false })]);
    it.restore(second, { head: 9 });
    it.sent();
    it.hear(applied(mine, 2, id(701)));
    expect(versionOf(it, "ice")).toBe(id(705));
  });

  test("changes no version of the second copy once it is shown", () => {
    const { it, mine, theirs } = addedByBoth(true);
    it.page(second, 0, 9, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(4, theirs, { "tag:ice": true }),
    ]);
    it.hear(applied(mine, 12, id(701)));
    expect(versionOf(it, "ice")).toBe(id(701));
    const stored = it.db.look((look) =>
      look.all<{ version: Uint8Array }>(
        "select c.version from library l cross join cell c on c.copy = l.shown where c.name = 'tag:ice'",
      ),
    );
    expect(stored.map(({ version }) => uuid(version))).toEqual([theirs]);
  });

  test("refuses on the device an edit of a note text that the server refused, and keeps that text on the screen", () => {
    const it = device();
    const written = (value: string, base: CommandId): Draft => ({
      type: "note.set_text",
      note,
      text: `<p>${value}</p>`,
      base: on(base),
    });
    const made = { record: note, kind: "note" };
    const theirs = id(600);
    it.page(first, 1, 2, [
      entry(2, theirs, { purged: false, parent: null, text: "<p>Participant 4</p>" }, made),
    ]);
    const last = it.save(1, written("Participant 04", theirs));
    it.sent();
    it.hear(applied(last, 3));
    it.restore(second, { head: 2 });
    it.sent();
    it.hear(conflict(last));
    expect(it.shown("text", note)).toBe("<p>Participant 04</p>");
    const next = id(2);
    const draft = { ...written("Participant five", last), id: next } as Drafted;
    const [fate] = it.db.change((tx) => add(tx, it.home, [draft], [])).value;
    expect([fate?.fate, it.state(next), it.sent()]).toEqual(["refused", "refused device", []]);
    expect(it.shown("text", note)).toBe("<p>Participant 04</p>");
    expect(it.kept().flatMap(({ id, before }) => [id, ...before.map((each) => each.id)])).toEqual([
      next,
      last,
    ]);
  });

  test("lets an edit wait behind the text that goes again and not behind an older one that the screen does not show", () => {
    const { it, secret, last } = written(true);
    const next = it.save(4, ofPaper("Participant five", last));
    it.aside(last);
    expect([it.state(secret), it.state(next)]).toEqual(["waiting", "aside behind"]);
    const other = device();
    const draft = other.save(1, title("Draft", on(created)));
    other.sent();
    other.hear(applied(draft, 2));
    const theirs = id(700);
    other.page(first, 1, 3, [entry(3, theirs, { title: "Theirs" })]);
    other.restore(second, { head: 3 });
    expect([other.sent(), other.shown()]).toEqual([[draft], "Theirs"]);
    const mine = other.save(2, title("Mine", on(theirs)));
    expect([other.state(mine), other.shown()]).toEqual(["waiting", "Mine"]);
  });

  test("takes the place of an unsent edit of before the restore whose text it shows", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.restore(second);
    const b = it.save(2, title("B", on(a)));
    expect([it.state(a), it.shown()]).toEqual(["replaced", "B"]);
    expect(it.going()).toEqual([expect.objectContaining({ id: b, base: created })]);
  });

  test("keeps who added an entry that two devices made under one id, and when", () => {
    const it = device();
    it.page(first, 1, 2, [entry(2, id(600), { purged: false, title: "A" }, { record: paper })]);
    it.save(1, { type: "item.create", item: paper, values: { title: "B" } });
    const added = () =>
      it.db.look((look) =>
        answer(look, { ask: "record", library: homeId, record: paper }, new Map(), around),
      )?.added;
    const before = added();
    expect(before).toMatchObject({ by: other, mine: false });
    it.restore(second);
    expect([added(), read(it)?.value]).toEqual([before, "B"]);
  });

  test("keeps the text of an edit that had no answer before the restore, and hides one that a later edit covered", () => {
    const it = device();
    const draft = it.save(1, title("Draft", on(created)));
    it.sent();
    const theirs = id(700);
    it.page(first, 1, 3, [entry(3, theirs, { title: "Theirs" })]);
    const final = it.save(2, title("Final", on(draft)));
    it.sent();
    it.restore(second, { head: 3 });
    expect([it.sent(), it.shown(), it.entryTitle()]).toEqual([[draft, final], "Final", "Final"]);
    it.hear(applied(draft, 2), conflict(final));
    expect([it.shown(), it.entryTitle()]).toEqual(["Final", "Final"]);
    it.page(second, 0, 3, [
      entry(1, created, { purged: false }),
      entry(3, theirs, { title: "Theirs" }),
    ]);
    expect([it.shown(), it.entryTitle()]).toEqual(["Theirs", "Theirs"]);
  });

  test("keeps what the user wrote between two restores when a third epoch refuses it", () => {
    const { it, secret, four, last } = written(true);
    it.hear(applied(secret, 2), applied(last, 4));
    const { base } = known(read(it) ?? undefined);
    const between = it.save(4, { ...title("Between", base), item: paper } as Draft);
    it.sent();
    it.hear(applied(between, 5));
    expect([read(it)?.value, it.entryTitle()]).toEqual(["Between", "Old"]);
    it.restore(third, { head: 3 });
    expect(it.sent()).toEqual([secret, between]);
    it.hear(applied(secret, 2), conflict(between));
    expect([read(it)?.value, listed(it)]).toEqual(["Between", ["Between", "Old"]]);
    const mine = { by: account, record: paper };
    it.page(third, 0, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, secret, { purged: false }, mine),
      entry(3, four, { title: "Participant 4" }, mine),
    ]);
    expect(read(it)?.value).toBe("Participant 4");
  });

  test("keeps the text of a resend that waits aside for 90 days until the second copy is shown", () => {
    const { it, last, show } = written(false);
    it.aside(last, "413");
    const page = { epoch: second, after: 0, through: 0, head: 4, changes: [] };
    it.answer("changes", page, T + 90 * DAY);
    expect([it.state(last), read(it)?.value]).toEqual(["expired", "Participant 04"]);
    show();
    expect(read(it)?.value).toBe("Participant 4");
  });

  test("shows both tags of a rename made meanwhile that only the answer of a later edit proves", () => {
    const it = device();
    it.page(first, 1, 2, [entry(2, id(600), { "tag:ice": true })]);
    it.restore(second, { head: 2 });
    const rename = it.save(1, {
      type: "item.retag",
      item,
      tag: "ice",
      to: "snow",
      base: on(id(600)),
      to_base: on(null),
    });
    const again = it.save(2, {
      type: "item.tag",
      item,
      tag: "snow",
      present: true,
      base: on(rename),
    });
    expect(it.sent()).toEqual([rename, again]);
    it.hear(applied(again, 4));
    expect([it.state(rename), it.tags(), it.listed()]).toEqual(["applied", ["snow"], ["tag:snow"]]);
  });

  const file = recordId(4);
  const made = { record: file, kind: "attachment" };
  const withFile = () => {
    const it = device();
    it.page(first, 1, 2, [entry(2, id(600), { purged: false, title: "File" }, made)]);
    const digest = bytes("a1".repeat(32));
    it.db.change((tx) => {
      tx.run("insert into file values(?, 3)", digest);
      tx.run(
        "insert into file_use select 1, id, ?, 1, 0 from record where uid = ?",
        digest,
        bytes(file),
      );
    });
    const seen = [
      ["purged", id(600)],
      ["title", id(600)],
    ] as unknown as Seen;
    const purge = it.save(1, { type: "record.purge", record: file, seen });
    const ask = () =>
      it.db.look((look) => [
        answer(look, { ask: "life", library: homeId, records: [file] }, new Map(), around)[0],
        answer(look, { ask: "record", library: homeId, record: file }, new Map(), around) !== null,
      ]);
    return { it, purge, ask };
  };
  const unneeded = (it: ReturnType<typeof device>) =>
    it.db.change((tx) => findUnneeded(tx)).value.length;

  test.each([
    ["applied", true],
    ["waiting", false],
  ])(
    "keeps a record away whose purge was %s when the restored server refuses the purge, and keeps its file on the device",
    (_, isAnswered) => {
      const { it, purge, ask } = withFile();
      if (isAnswered) {
        it.sent();
        it.hear(applied(purge, 3));
      }
      it.restore(second, { head: 2 });
      expect([it.sent(), ask()]).toEqual([[purge], ["purging", false]]);
      it.hear(conflict(purge));
      expect([ask(), unneeded(it)]).toEqual([["purged", false], 0]);
      it.page(second, 0, 2, [
        entry(1, created, { purged: false, title: "Old" }),
        entry(2, id(600), { purged: false, title: "File" }, made),
      ]);
      expect([ask(), unneeded(it)]).toEqual([["live", true], 0]);
    },
  );

  test("shows a record whose purge was put aside before the restore until the second copy is shown, also once the purge is applied", () => {
    const { it, purge, ask } = withFile();
    it.sent();
    it.aside(purge);
    it.restore(second, { head: 3 });
    it.hear(applied(purge, 3));
    expect([it.state(purge), ask(), unneeded(it)]).toEqual(["applied", ["live", true], 0]);
    it.page(second, 0, 3, [entry(3, purge, { purged: true }, { by: account, ...made })]);
    expect([ask(), unneeded(it)]).toEqual([["purged", false], 1]);
  });
});

describe("an edit that went again after 90 days", () => {
  test("is held no more when the restored server says expired, also when the next page proves it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.page(first, 1, 2, [entry(2, a, { title: "A" }, { by: account })]);
    const later = T + 92 * DAY;
    it.list(second, later, [home(2)]);
    it.answer("commands", { epoch: second, outcomes: [{ id: a, result: "expired" }] }, later);
    expect([it.state(a), it.held()]).toEqual(["expired", []]);
    const page = {
      epoch: second,
      after: 0,
      through: 2,
      head: 2,
      changes: [
        entry(1, created, { purged: false, title: "Old" }),
        entry(2, a, { title: "A" }, { by: account }),
      ],
    };
    it.answer("changes", page, later);
    expect([it.state(a), it.shown(), it.held()]).toEqual(["applied", "A", []]);
    it.list(third, later + DAY, [home(2)]);
    expect(it.sent(later + DAY)).toEqual([]);
  });

  test("is proved by the answer of a later edit that took the place of the one on it, before the page, and shows both its cells until the second copy is shown", () => {
    const it = device();
    const colours = { record: homeId as unknown as RecordId, kind: "library" };
    const red = id(600);
    it.page(first, 1, 2, [entry(2, red, { "color:ice": "#ff0000" }, colours)]);
    const move = it.save(1, {
      type: "tag.recolor",
      tag: "ice",
      to: "snow",
      color: "#ff0000",
      base: on(red),
      to_base: on(null),
    });
    it.sent();
    it.hear(applied(move, 3));
    const paint = (n: number, color: string, base: CommandId, at: number) => {
      const made = it.save(
        n,
        { type: "tag.color", tag: "snow", color, base: on(base) } as Draft,
        at,
      );
      it.sent(at);
      it.hear(applied(made, n + 2));
      return made;
    };
    const green = paint(2, "#00ff00", move, T + 30 * DAY);
    const yellow = paint(3, "#ffff00", green, T + 31 * DAY);
    expect(it.held()).toEqual([move, yellow]);
    const later = T + 100 * DAY;
    it.list(second, later, [home(3)]);
    const outcomes = [{ id: move, result: "expired" }, applied(yellow, 4)];
    it.answer("commands", { epoch: second, outcomes }, later);
    expect([it.state(move), it.kept(later).map(({ id }) => id)]).toEqual(["applied", []]);
    const { colors } = it.db.look((look) =>
      answer(look, { ask: "tagged", library: homeId, tag: "ice" }, new Map(), around),
    );
    const painted = Array.from(colors, ([tag, cell]) => [tag, cell.text === "here" && cell.value]);
    expect(new Map(painted as [string, unknown][])).toEqual(
      new Map([
        ["ice", null],
        ["snow", "#ffff00"],
      ]),
    );
  });
});

describe("an edit that went again and is put aside for 90 days", () => {
  test("expires at the first answer of its library dated 90 days after its id, and shows no more", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a, "413");
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    it.reply(second, T + 90 * DAY - 1000);
    expect([it.state(a), it.shown()]).toEqual(["aside 413", "A"]);
    it.reply(second, T + 90 * DAY);
    expect([it.state(a), it.shown()]).toEqual(["expired", "Old"]);
    expect(it.held()).toEqual([]);
    expect(it.kept(T + 90 * DAY).map(({ id, why }) => [id, why])).toEqual([[a, "expired"]]);
    it.restore(third);
    expect(it.sent(T + 90 * DAY)).toEqual([]);
  });

  test("is kept as expired once the device no longer sends it, before any answer dates it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a, "413");
    expect(it.kept(T + 90 * DAY - 1000).map(({ why }) => why)).toEqual(["413"]);
    expect(it.readyAside(T + 91 * DAY)).toBeNull();
    expect(it.kept(T + 91 * DAY).map(({ id, why }) => [id, why])).toEqual([[a, "expired"]]);
  });
});

describe("a change to decide after a restore", () => {
  test("says that the server lost it in a restore when the restored server refuses it", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    const b = it.save(2, date("B", on(null)));
    it.sent();
    it.hear(conflict(b));
    it.restore(second);
    it.sent();
    it.hear(conflict(a));
    expect(it.kept().map(({ id, wentAgain }) => [id, wentAgain])).toEqual([
      [a, true],
      [b, false],
    ]);
  });

  test("says so also when the user wrote on the text of a note that went again", () => {
    const it = device();
    it.page(first, 1, 2, [
      entry(
        2,
        id(600),
        { purged: false, parent: null, text: "<p>Old</p>" },
        { record: note, kind: "note" },
      ),
    ]);
    const a = it.save(1, { type: "note.set_text", note, text: "<p>A</p>", base: on(id(600)) });
    it.sent();
    it.hear(applied(a, 3));
    const b = it.save(2, { type: "note.set_text", note, text: "<p>B</p>", base: on(a) });
    it.restore(second);
    expect(it.sent()).toEqual([a, b]);
    it.hear(conflict(a), conflict(b));
    expect(
      it.kept().map(({ id, before, why, wentAgain }) => [id, before.length, why, wentAgain]),
    ).toEqual([[b, 1, "conflict", true]]);
  });

  test("shows the value of the restored server as the present one beside a resend put aside", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.shown()).toBe("A");
    const [edit] = it.kept();
    expect(edit?.id).toBe(a);
    expect(lineOf(known(edit), () => undefined)).toMatchObject({ mine: "A", now: "Old" });
  });

  test("shows the value of the restored server and marks another resend put aside on the cell", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    const b = id(2);
    const [fate] = it.db.change((tx) =>
      add(tx, it.home, [{ ...title("B", on(a)), id: b } as Drafted], []),
    ).value;
    expect(fate).toMatchObject({ fate: "refused" });
    const edit = it.kept().find(({ id: kept }) => kept === b);
    expect(lineOf(known(edit), () => undefined)).toMatchObject({
      mine: "B",
      now: "Old (your change that waits: A)",
    });
  });

  test("shows the text of the restored server as the present one beside a note put aside", () => {
    const it = device();
    it.page(first, 1, 2, [
      entry(
        2,
        id(600),
        { purged: false, parent: null, text: "<p>Old</p>" },
        { record: note, kind: "note" },
      ),
    ]);
    const a = it.save(1, { type: "note.set_text", note, text: "<p>A</p>", base: on(id(600)) });
    it.sent();
    it.hear(applied(a, 3));
    it.restore(second);
    expect(it.sent()).toEqual([a]);
    it.aside(a);
    it.page(second, 0, 2, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(
        2,
        id(600),
        { purged: false, parent: null, text: "<p>Old</p>" },
        { record: note, kind: "note" },
      ),
    ]);
    expect(it.shown("text", note)).toBe("<p>A</p>");
    const [edit] = it.kept();
    expect(lineOf(known(edit), () => undefined).note).toEqual({
      mine: "<p>A</p>",
      now: "<p>Old</p>",
      waits: null,
    });
  });

  test("shows a later text of the note that waits unsent beside the present one, and the new edit of my version would take its place", () => {
    const it = device();
    const old = entry(
      2,
      id(600),
      { purged: false, parent: null, text: "<p>Old</p>" },
      { record: note, kind: "note" },
    );
    it.page(first, 1, 2, [old]);
    const a = it.save(1, { type: "note.set_text", note, text: "<p>Rivers</p>", base: on(id(600)) });
    it.sent();
    it.hear(applied(a, 3));
    const b = it.save(2, { type: "note.set_text", note, text: "<p>Lakes</p>", base: on(a) });
    it.sent();
    it.hear(applied(b, 4));
    it.restore(second, { head: 3 });
    expect(it.sent()).toEqual([b]);
    it.hear(conflict(b));
    it.page(second, 0, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, id(600), { purged: false, parent: null }, { record: note, kind: "note" }),
      entry(3, a, { text: "<p>Rivers</p>" }, { by: account, record: note, kind: "note" }),
    ]);
    const c = it.save(3, {
      type: "note.set_text",
      note,
      text: "<p>Rivers</p><p>Ponds</p>",
      base: on(a),
    });
    expect(it.shown("text", note)).toBe("<p>Rivers</p><p>Ponds</p>");
    const edit = known(it.kept().find(({ id: kept }) => kept === b));
    expect(lineOf(edit, () => undefined).note).toEqual({
      mine: "<p>Lakes</p>",
      now: "<p>Rivers</p>",
      waits: "<p>Rivers</p><p>Ponds</p>",
    });
    expect(again(edit, true)).toMatchObject({ text: "<p>Lakes</p>", base: on(c) });
    expect(waitingOn(edit)).toBe(`${c} null`);
  });

  test("has no known present value while the second copy loads", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.sent();
    it.hear(applied(a, 2));
    it.restore(second);
    it.sent();
    it.hear(conflict(a));
    expect(it.kept().map(({ nowUnknown }) => nowUnknown)).toEqual([true]);
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })]);
    expect(it.kept().map(({ nowUnknown }) => nowUnknown)).toEqual([false]);
  });

  test("has no known present value in a library that stopped while the second copy loads", () => {
    const it = device();
    const a = it.save(1, title("A", on(created)));
    it.restore(second, { head: 3 });
    it.sent();
    it.hear(conflict(a));
    it.page(second, 0, 1, [entry(1, created, { purged: false, title: "Old" })], 3);
    expect(it.page(second, 1, 1, [], 0)).toBe("halted");
    expect(it.kept().map(({ nowUnknown, known: now }) => [nowUnknown, now])).toEqual([
      [true, [null, null]],
    ]);
  });

  test("has no known present value while the copy holds a large note without its text", () => {
    const it = device();
    const text = id(600);
    it.page(first, 1, 2, [
      entry(
        2,
        text,
        { purged: false, parent: null },
        { record: note, kind: "note", large: ["text"] },
      ),
    ]);
    const mine = it.save(1, { type: "note.set_text", note, text: "<p>mine</p>", base: on(text) });
    it.sent();
    it.hear(conflict(mine));
    expect(it.kept().map(({ nowUnknown }) => nowUnknown)).toEqual([true]);
    const taken = it.db.change((tx) =>
      takeText(tx, it.home, note, {
        epoch: first,
        version: text,
        number: 2 as ChangeNumber,
        text: "<p>theirs</p>",
      }),
    ).value;
    expect(taken).toBe(true);
    expect(it.kept().map(({ nowUnknown }) => nowUnknown)).toEqual([false]);
  });

  test("compares the restored text of a large note with a resend put aside while its purge waits behind it", () => {
    const it = device();
    const old = id(600);
    const cells = { purged: false, parent: null };
    const large = { record: note, kind: "note", large: ["text"] };
    it.page(first, 1, 2, [entry(2, old, cells, large)]);
    const a = it.save(1, { type: "note.set_text", note, text: "<p>A</p>", base: on(old) });
    it.sent();
    it.hear(applied(a, 3));
    const purge = it.save(2, {
      type: "record.purge",
      record: note,
      seen: [
        ["purged", old],
        ["parent", old],
        ["text", a],
      ] as unknown as Seen,
    });
    it.sent();
    it.hear(applied(purge, 4));
    it.restore(second, { head: 2 });
    expect(it.sent()).toEqual([a, purge]);
    it.aside(a);
    it.page(second, 0, 2, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, old, cells, large),
    ]);
    expect(it.state(purge)).toBe("aside behind");
    const present = () =>
      it.kept().map(({ id, known: [now], nowUnknown }) => [id, now, nowUnknown]);
    expect(present()).toEqual([
      [a, { text: "on its way" }, true],
      [purge, null, false],
    ]);
    const taken = it.db.change((tx) =>
      takeText(tx, it.home, note, {
        epoch: second,
        version: old,
        number: 2 as ChangeNumber,
        text: "<p>Old</p>",
      }),
    ).value;
    expect(taken).toBe(true);
    expect(present()).toEqual([
      [a, expect.objectContaining({ value: "<p>Old</p>" }), false],
      [purge, null, false],
    ]);
  });
});
