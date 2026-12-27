import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import { groupId, homeId, known } from "../../test/rows.ts";
import { alice, bob, idAt, modelServer } from "../../test/server.ts";
import {
  type AccessToken,
  type CommandId,
  limits,
  type RecordId,
  type RefreshToken,
  type UserId,
} from "../api/generated.ts";
import type { Cell } from "./cells.ts";
import type { Build } from "./aside.ts";
import type { Base, Draft, Drafted, Many } from "./command.ts";
import { begin } from "./copy.ts";
import { type Look, openDb } from "./db.ts";
import { type LocalLibrary, localLibrary, rankOf } from "./ids.ts";
import { add, type Fate, serverBuild } from "./log.ts";
import type { RecordAnswer } from "./read/record.ts";
import { answer, concerns, type Question } from "./read.ts";
import { keepSession } from "./session.ts";
import {
  type Call,
  type Exchange,
  fresh,
  type Lane,
  lanes,
  learn,
  type Memory,
  next,
} from "./sync.ts";
import type { DeviceMs, SteadyMs } from "./time.ts";
import { project } from "./view.ts";

const T = 1_800_000_000_000;
const DAY = 86_400_000;
const large = "x".repeat(limits.largeTextBytes + 1);
const none = { version: null } as Base;

type Reply = Exchange["reply"];
type Asked = Extract<Call, { route: "libraries" | "commands" | "changes" | "noteText" }>;

const unanswered: Reply = { kind: "unanswered" };
const refused = (status: number): Reply => ({
  kind: "refused",
  status,
  problem: null,
  retryAfter: null,
});

function world() {
  const server = modelServer(T);
  server.open(groupId, "group");
  let steady = 0;

  const device = (account: UserId) => {
    server.admit(groupId, account, true);
    const db = openDb(testDriver(), project);
    db.change((tx) =>
      keepSession(tx, {
        state: "live",
        access: `xoa${"0".repeat(64)}` as AccessToken,
        refresh: `xor${"0".repeat(64)}` as RefreshToken,
        until: (2 * T) as DeviceMs,
      }),
    );
    const memories = new Map<Lane["of"], Memory>();
    const memoryOf = (of: Lane["of"]) => memories.get(of) ?? fresh;
    const now = () => ({
      device: server.clock as DeviceMs,
      steady: steady as SteadyMs,
      chance: 0,
      random: new Uint8Array(10),
    });
    const home = (look: Look): LocalLibrary => known(localLibrary(look, groupId));
    const ask = <Q extends Question>(question: Q) =>
      db.look((look) => ({
        is: answer(look, question, new Map(), {
          now: now().device,
          stored: true,
          persistent: true,
          online: true,
          tooOld: false,
          diskFull: false,
          stayed: false,
        }),
      })).is;
    const knew = new WeakMap<Asked, Build | null>();
    const asks = (of: Lane["of"]): Asked | null => {
      const lane = known(lanes(db).find((each) => each.of === of));
      steady = Math.max(steady, memoryOf(of).until);
      const step = next(db, lane, memoryOf(of), now()).value;
      if (!("call" in step)) {
        return null;
      }
      knew.set(step.call as Asked, db.look(serverBuild));
      return step.call as Asked;
    };
    const serve = ({ route, request }: Asked) =>
      server.answer(account, route, request as never) as Reply;
    const hears = (call: Asked, reply: Reply) => {
      const times = { sent: now().device, received: now().device, build: known(knew.get(call)) };
      const exchange = { ...times, to: call.route, call, reply } as Exchange;
      const { value, notice } = learn(db, exchange, memoryOf(call.lane.of), now());
      memories.set(call.lane.of, value.memory);
      return notice;
    };
    const turn = (of: Lane["of"], instead?: Reply) => {
      const call = known(asks(of) ?? undefined);
      return hears(call, instead ?? serve(call));
    };
    const lose = (reply: Reply = unanswered) => {
      const call = known(asks("commands") ?? undefined);
      serve(call);
      hears(call, reply);
    };
    const sync = () => {
      for (const of of ["libraries", "commands", "aside", "changes", "text"] as const) {
        const call = asks(of);
        if (call !== null) {
          hears(call, serve(call));
        }
      }
    };
    const save = (drafts: Many<Draft>, settles: readonly CommandId[] = []): Many<Fate> => {
      const named = drafts.map((draft) => ({ ...draft, id: idAt<CommandId>(server.clock) }));
      return db.change((tx) => add(tx, home(tx), named as unknown as Many<Drafted>, settles))
        .value as unknown as Many<Fate>;
    };
    const load = () => db.change((tx) => begin(tx, home(tx), rankOf(tx, server.epoch)));
    sync();
    sync();
    return {
      ask,
      asks,
      hears,
      serve,
      turn,
      lose,
      sync,
      save,
      load,
      one: (draft: Draft) => save([draft])[0],
      record: (record: RecordId) => ask({ ask: "record", library: groupId, record }),
      whys: () => ask({ ask: "kept" }).edits.map(({ command, why }) => `${command.type} ${why}`),
    };
  };
  return { server, device };
}

const made = () => idAt<RecordId>(T);
const item = (record: RecordId, title: string): Draft => ({
  type: "item.create",
  item: record,
  values: { title },
});
const note = (record: RecordId, text: string): Draft => ({
  type: "note.create",
  note: record,
  parent: null,
  values: { text },
});
const title = (record: RecordId, value: string, base: Base): Draft => ({
  type: "item.set",
  item: record,
  field: "title",
  value,
  base,
});
const date = (record: RecordId, value: string): Draft => ({
  type: "item.set",
  item: record,
  field: "date",
  value,
  base: none,
});

function here<V>(cell: Cell<V> | undefined): Extract<Cell<V>, { text: "here" }> {
  if (cell?.text !== "here") {
    throw new Error("the value is not here");
  }
  return cell;
}
function itemOf(record: RecordAnswer | null): Extract<RecordAnswer, { kind: "item" }> {
  if (record?.kind !== "item") {
    throw new Error("no item is shown");
  }
  return record;
}
const titleOf = (record: RecordAnswer | null) => here(itemOf(record).cells.title);
const textOf = (record: RecordAnswer | null) => {
  if (record?.kind !== "note") {
    throw new Error("no note is shown");
  }
  return record.cells.text;
};

describe("a library out of reach", () => {
  test("shows nothing but the edits of its user, and shows all once it is listed again", () => {
    const { server, device } = world();
    const it = device(alice);
    const paper = made();
    it.save([item(paper, "Theirs"), date(paper, "2026")]);
    it.sync();
    const { base } = titleOf(it.record(paper));
    it.one(title(paper, "Mine", base));
    it.one(title(paper, "Mine too", base));
    server.admit(groupId, alice, null);
    const questions: Question[] = [
      {
        ask: "list",
        library: groupId,
        scope: "all",
        tags: [],
        match: "",
        sort: "title",
        down: false,
        from: 0,
        to: 9,
      },
      { ask: "record", library: groupId, record: paper },
      { ask: "collections", library: groupId },
      { ask: "tags", library: groupId, scope: "all" },
    ];
    const lost = it.turn("commands");
    expect(questions.map((question) => it.ask(question))).toEqual([
      { total: 0, rows: [] },
      null,
      [],
      [],
    ]);
    expect(questions.map((question) => concerns(question, lost))).toEqual([true, true, true, true]);
    expect(it.ask({ ask: "libraries" })).toMatchObject([{ state: "hidden" }]);
    expect(it.ask({ ask: "state" }).waiting).toBe(1);
    expect(it.ask({ ask: "kept" }).edits).toMatchObject([
      { command: { value: "Mine too" }, why: "device", server: null },
    ]);
    server.admit(groupId, alice, true);
    const found = it.turn("libraries");
    expect(questions.map((question) => concerns(question, found))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(titleOf(it.record(paper)).value).toBe("Mine");
    expect(it.turn("libraries").changes.size).toBe(0);
  });
});

describe("after a restore", () => {
  const restoredWorld = () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    const paper = made();
    const restore = server.save();
    other.one(item(paper, "A paper"));
    other.lose();
    it.sync();
    expect(titleOf(it.record(paper)).value).toBe("A paper");
    return { it, other, paper, restore };
  };

  test("a record stays on the screen when an edit of it is applied before its page arrives", () => {
    const { it, other, paper, restore } = restoredWorld();
    it.one(date(paper, "2026"));
    restore();
    it.turn("commands");
    it.turn("libraries");
    const late = known(it.asks("changes") ?? undefined);
    const page = it.serve(late);
    other.sync();
    other.sync();
    it.turn("commands");
    it.hears(late, page);
    expect(here(itemOf(it.record(paper)).cells.date).value).toBe("2026");
    expect(titleOf(it.record(paper)).value).toBe("A paper");
    it.sync();
    it.sync();
    expect(here(itemOf(it.record(paper)).cells.date)).toMatchObject({
      value: "2026",
      from: "server",
    });
    expect(titleOf(it.record(paper))).toMatchObject({ value: "A paper", from: "server" });
  });

  test("a record that the backup lacks is away until the device that made it sends it again", () => {
    const { it, other, paper, restore } = restoredWorld();
    it.one(date(paper, "2026"));
    restore();
    it.turn("commands");
    it.turn("libraries");
    it.turn("changes");
    expect(it.record(paper)).toBeNull();
    expect(it.ask({ ask: "state" }).waiting).toBe(1);
    other.sync();
    other.sync();
    it.turn("commands");
    it.sync();
    expect(here(itemOf(it.record(paper)).cells.date).value).toBe("2026");
    expect(titleOf(it.record(paper)).value).toBe("A paper");
  });
});

describe("the text of a large note that two devices wrote alike", () => {
  const race = () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    const long = made();
    other.one(note(long, "short"));
    other.sync();
    it.sync();
    const write = (from: typeof it) => {
      const { base } = here(textOf(from.record(long)));
      return from.one({ type: "note.set_text", note: long, text: large, base });
    };
    write(it);
    write(other);
    other.sync();
    const isHere = () => {
      expect(textOf(it.record(long))).toMatchObject({ text: "here", value: large });
      expect(it.asks("text")).toBeNull();
    };
    return { server, it, isHere };
  };

  test("stays on the device when the answer comes before the page", () => {
    const { it, isHere } = race();
    it.turn("commands");
    isHere();
    it.turn("changes");
    isHere();
  });

  test("stays on the device when the page comes before the answer", () => {
    const { it, isHere } = race();
    it.turn("libraries");
    it.turn("changes");
    it.turn("commands");
    isHere();
  });

  test("stays on the screen while another copy loads", () => {
    const { it, isHere } = race();
    it.turn("libraries");
    it.turn("changes");
    it.load();
    it.turn("commands");
    isHere();
    it.turn("changes");
    isHere();
  });
});

test("an own large text stays until the copy has a text for the cell", () => {
  const { server, device } = world();
  const [it, other] = [device(alice), device(bob)];
  const long = made();
  it.one(note(long, large));
  it.turn("commands");
  const restore = server.save();
  other.sync();
  other.sync();
  const { base } = here(textOf(other.record(long)));
  other.one({ type: "note.set_text", note: long, text: `${large}y`, base });
  other.sync();
  it.turn("changes");
  expect(textOf(it.record(long))).toEqual({ text: "on its way" });
  restore();
  it.turn("libraries");
  it.turn("changes");
  expect(textOf(it.record(long))).toMatchObject({ text: "here", value: large });
  expect(it.asks("text")).toBeNull();
});

test("three failures with 500 count for one request and not for the lane", () => {
  const { device } = world();
  const it = device(alice);
  const [first, second] = [made(), made()];
  it.save([item(first, "First"), item(second, "Second")]);
  for (let round = 0; round < 4; round += 1) {
    it.turn("commands", refused(500));
  }
  it.lose(refused(500));
  it.turn("libraries");
  it.turn("changes");
  expect(it.ask({ ask: "state" }).waiting).toBe(1);
  const kept = [1, 2, 3].map(() => {
    it.turn("commands", refused(500));
    return it.whys();
  });
  expect(kept).toEqual([[], [], ["item.create 500"]]);
});

describe("a link that was taken away", () => {
  const linked = () => {
    const { device } = world();
    const it = device(alice);
    const [low, high] = [made(), made()];
    const set = (present: boolean) => {
      const base = itemOf(it.record(high)).links.get(low);
      return it.one({
        type: "item.link",
        item: high,
        other: low,
        present,
        base: base === undefined ? none : here(base).base,
      });
    };
    it.save([item(low, "Low"), item(high, "High")]);
    set(true);
    it.sync();
    return { it, low, high, set };
  };

  test.each(["sent", "not sent"])("has its version on both items while it is %s", (when) => {
    const { it, low, high, set } = linked();
    const { base } = set(false) as Extract<Fate, { fate: "saved" }>;
    if (when === "sent") {
      it.sync();
    }
    const [left, right] = [itemOf(it.record(low)), itemOf(it.record(high))];
    expect(here(left.links.get(high))).toMatchObject({ value: false, base });
    expect(here(right.links.get(low))).toMatchObject({ value: false, base });
  });

  test("is made again from the item with the higher id", () => {
    const { it, low, high, set } = linked();
    set(false);
    it.sync();
    set(true);
    it.sync();
    expect(it.whys()).toEqual([]);
    expect(here(itemOf(it.record(low)).links.get(high)).value).toBe(true);
  });

  test("goes with a purge of the item that holds it", () => {
    const { it, low, high, set } = linked();
    set(false);
    it.sync();
    it.one({ type: "record.purge", record: low, seen: itemOf(it.record(low)).seen });
    it.sync();
    expect(itemOf(it.record(high)).links.size).toBe(0);
  });
});

describe("a permanent deletion of a record with records below it", () => {
  const family = () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    const [paper, memo, file] = [made(), made(), made()];
    other.save([
      item(paper, "A paper"),
      { type: "note.create", note: memo, parent: paper, values: { text: "A memo" } },
      { type: "attachment.create", attachment: file, parent: paper, values: { title: "A file" } },
      { type: "record.trash", record: memo, trashed: true, base: none },
      { type: "record.trash", record: paper, trashed: true, base: none },
    ]);
    other.sync();
    it.sync();
    const trash = (of = it) =>
      of
        .ask({
          ask: "list",
          library: groupId,
          scope: "trash",
          tags: [],
          match: "",
          sort: "title",
          down: false,
          from: 0,
          to: 9,
        })
        .rows.map(({ title }) => title);
    const rows = it.ask({ ask: "family", library: groupId, records: [paper] });
    const top = known(rows.at(-1));
    const below = rows.slice(0, -1).map(({ record, seen }) => [record, seen] as const);
    const gone: Draft = { type: "record.purge", record: paper, seen: top.seen, below };
    const lives = () => [paper, memo, file].map((record) => server.held(groupId, record, "purged"));
    expect(trash()).toEqual(["A memo", "A paper"]);
    return { server, it, other, paper, memo, file, trash, gone, lives };
  };

  test("hides all of them at once, and the server takes them under one number", () => {
    const { it, other, memo, file, trash, gone, lives } = family();
    it.one(gone);
    expect(trash()).toEqual([]);
    expect([memo, file].map((record) => it.record(record))).toEqual([null, null]);
    it.sync();
    it.sync();
    const [first] = lives();
    expect(lives()).toMatchObject(Array(3).fill({ value: "true", number: first?.number }));
    expect([it.whys(), it.ask({ ask: "state" }).waiting]).toEqual([[], 0]);
    other.sync();
    expect([trash(), trash(other)]).toEqual([[], []]);
  });

  test("shows all of them again when another device changed one of them first", () => {
    const { it, other, paper, memo, file, trash, gone, lives } = family();
    const { base } = here(textOf(other.record(memo)));
    other.one({ type: "note.set_text", note: memo, text: "A changed memo", base });
    other.sync();
    it.one(gone);
    expect(trash()).toEqual([]);
    it.sync();
    it.sync();
    expect(it.whys()).toEqual(["record.purge conflict"]);
    expect(trash()).toEqual(["A changed memo", "A paper"]);
    expect(lives()).toMatchObject(Array(3).fill({ value: "false" }));
    const again = it.ask({ ask: "family", library: groupId, records: [paper] });
    expect(again.map(({ record }) => record).toSorted()).toEqual([paper, memo, file].toSorted());
  });

  test("shows all of them again while it is put aside, and until the user gives it up", () => {
    const { it, memo, file, trash, gone } = family();
    const { id } = it.one(gone);
    it.lose(refused(400));
    it.lose(refused(400));
    expect(it.whys()).toEqual(["record.purge 400"]);
    expect(trash()).toEqual(["A memo", "A paper"]);
    expect(it.record(file)?.record).toBe(file);
    it.save([{ type: "record.trash", record: memo, trashed: false, base: none }], [id]);
    expect(trash()).toEqual(["A paper"]);
    expect(it.whys()).toEqual([]);
  });

  test("takes the answer to a change of a record below from the server, when it came later", () => {
    const { it, other, memo, trash, gone, lives } = family();
    const { base } = here(textOf(other.record(memo)));
    it.one(gone);
    other.one({ type: "note.set_text", note: memo, text: "A changed memo", base });
    it.sync();
    other.sync();
    other.sync();
    expect(other.whys()).toEqual(["note.set_text gone"]);
    expect(lives()).toMatchObject(Array(3).fill({ value: "true" }));
    expect([trash(), trash(other)]).toEqual([[], []]);
  });
});

describe("a creation whose answer was lost", () => {
  test("is proved by a later edit of its record, also when it is too old to be decided", () => {
    const { server, device } = world();
    const it = device(alice);
    const paper = made();
    it.one(item(paper, "My paper"));
    const conflict = it.one(title(paper, "Mine", none));
    it.lose();
    server.clock += 60 * DAY;
    it.save([date(paper, "2026")], [conflict.id]);
    server.clock += 35 * DAY;
    it.turn("commands");
    expect(titleOf(it.record(paper)).value).toBe("My paper");
    expect(it.whys()).toEqual([]);
  });

  test("is proved by a later edit that puts an item into the collection", () => {
    const { server, device } = world();
    const it = device(alice);
    const [paper, rivers] = [made(), made()];
    it.one(item(paper, "My paper"));
    it.sync();
    it.one({
      type: "collection.create",
      collection: rivers,
      parent: null,
      values: { name: "Rivers" },
    });
    it.lose();
    server.clock += 60 * DAY;
    it.one({ type: "item.collect", item: paper, collection: rivers, present: true, base: none });
    server.clock += 35 * DAY;
    it.turn("commands");
    expect(it.ask({ ask: "collections", library: groupId })).toMatchObject([{ name: "Rivers" }]);
    expect(it.whys()).toEqual([]);
  });

  test("does not come back after the purge of its record", () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    for (const text of ["One", "Two"]) {
      other.one(item(made(), text));
    }
    other.sync();
    it.sync();
    const secret = made();
    it.one(note(secret, "secret"));
    const { seen } = known(it.record(secret) ?? undefined);
    it.one({ type: "record.purge", record: secret, seen });
    it.lose();
    server.save()();
    it.turn("libraries");
    server.pageEntries = 3;
    it.turn("changes");
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
    expect(it.record(secret)).toBeNull();
  });

  test("proves nothing about a second creation of the same record", () => {
    const { device } = world();
    const it = device(alice);
    const paper = made();
    const first = it.one(item(paper, "First"));
    it.lose(refused(400));
    it.lose(refused(400));
    expect(it.whys()).toEqual(["item.create 400"]);
    it.save([item(paper, "Second"), date(paper, "2026")], [first.id]);
    it.lose();
    it.turn("libraries");
    it.turn("changes");
    it.turn("commands");
    expect(it.whys()).toEqual(["item.create conflict"]);
    expect(titleOf(it.record(paper)).value).toBe("First");
  });
});

describe("the account of the user", () => {
  test("a new device knows its user's annotations in a group before the user wrote anything on it", () => {
    const { server, device } = world();
    server.open(homeId, "personal");
    server.admit(homeId, bob, true);
    const [owner, first] = [device(alice), device(bob)];
    const [file, hers, his] = [made(), made(), made()];
    const mark = (annotation: RecordId): Draft => ({
      type: "annotation.create",
      annotation,
      parent: file,
      values: { type: "highlight", page: "1" },
    });
    owner.save([
      { type: "attachment.create", attachment: file, parent: null, values: { title: "A file" } },
      mark(hers),
    ]);
    owner.sync();
    first.sync();
    first.one(mark(his));
    first.sync();

    const second = device(bob);
    expect(server.library(homeId).head).toBe(0);
    expect(second.ask({ ask: "state" }).waiting).toBe(0);
    const rows = second.ask({ ask: "annotations", library: groupId, attachment: file });
    expect(new Map(rows.map(({ record, by, mine }) => [record, { by, mine }]))).toEqual(
      new Map([
        [hers, { by: alice, mine: false }],
        [his, { by: bob, mine: true }],
      ]),
    );
  });
});
