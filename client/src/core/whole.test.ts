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
import { again } from "../frame/kept.ts";
import type { Cell } from "./cells.ts";
import type { Build } from "./aside.ts";
import type { Base, Draft, Drafted, Many } from "./command.ts";
import { begin } from "./copy.ts";
import { type Look, openDb } from "./db.ts";
import { type LocalLibrary, localLibrary, rankOf } from "./ids.ts";
import { add, dismiss, type Fate, serverBuild } from "./log.ts";
import { type Quote, quote } from "./quote.ts";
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
          listed: null,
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
      quote: (asked: Quote, id = idAt<CommandId>(server.clock)) =>
        db.change((tx) => quote(tx, groupId, id, made(), asked)).value,
      giveUp: (id: CommandId) => db.change((tx) => dismiss(tx, [id])),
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

  test("an edit that took the place of two before it is refused when the backup holds the first", () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    const paper = made();
    other.one(item(paper, "X"));
    other.sync();
    it.sync();
    const set = (value: string) => {
      it.one(title(paper, value, titleOf(it.record(paper)).base));
      it.sync();
      it.sync();
    };
    set("A");
    const restore = server.save();
    set("B");
    set("C");
    expect(titleOf(it.record(paper))).toMatchObject({ value: "C", from: "server" });
    restore();
    it.sync();
    it.sync();
    expect(it.whys()).toEqual(["item.set conflict"]);
    expect(titleOf(it.record(paper))).toMatchObject({ value: "A", from: "server" });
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

describe("a tag that is renamed in the whole library", () => {
  type Act = (it: Renamer) => void;
  type Renamer = ReturnType<typeof renamer>;
  const flag = (item: RecordId, tag: string, present: boolean, base: Base): Draft => ({
    ...{ type: "item.tag", item, tag },
    ...{ present, base },
  });

  function renamer() {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    const paper = made();
    it.save([item(paper, "A paper")]);
    it.sync();
    const bobs = (commands: readonly object[]) =>
      server.answer(bob, "commands", {
        params: { library: groupId },
        body: { epoch: server.epoch, commands },
      } as never);
    const tagged = (tag: string) => it.ask({ ask: "tagged", library: groupId, tag });
    const colourOf = (copy: ReturnType<typeof device>, tag: string) => {
      const cell = copy.ask({ ask: "tagged", library: groupId, tag }).colors.get(tag);
      return cell?.text === "here" ? cell : { value: null, base: none };
    };
    const sent: string[][] = [];
    const wrote = (command: object) => {
      const { type, tag, to, present, color } = command as Record<string, unknown>;
      if (type === "item.retag") {
        return `${tag}>${to}`;
      }
      if (type === "tag.recolor") {
        return `${tag}>${to} is ${color}`;
      }
      return type === "tag.color" ? `${tag} is ${color}` : `${present ? "+" : "-"}${tag}`;
    };
    const refuse = (tag: string, ...values: boolean[]) => {
      for (const present of values.length === 0 ? [false, true] : values) {
        const base = server.held(groupId, paper, `tag:${tag}`)?.version ?? null;
        bobs([{ ...flag(paper, tag, present, none), id: idAt<CommandId>(server.clock), base }]);
      }
    };
    const open = (tag: string, next: string) => {
      const drafts: Draft[] = tagged(tag).items.map(({ record, tags }) => ({
        ...{ type: "item.retag", item: record, tag, to: next },
        ...{ base: tags.get(tag) ?? none, to_base: tags.get(next) ?? none },
      }));
      const { value, base } = colourOf(it, tag);
      if (value !== null) {
        const to_base = colourOf(it, next).base;
        drafts.push({ type: "tag.recolor", tag, to: next, color: value as never, base, to_base });
      }
      return () => drafts.forEach((draft) => it.one(draft));
    };
    const usual = server.answer;
    const tooLarge = new Set<string>();
    server.answer = (account, route, request) => {
      const { commands = [] } = (request as { body?: { commands?: object[] } }).body ?? {};
      return commands.some((command) => tooLarge.has(wrote(command)))
        ? ({ kind: "refused", status: 413, problem: null, retryAfter: null } as never)
        : usual(account, route, request);
    };
    const offered = () => it.ask({ ask: "kept" }).edits;
    const press = (id = offered()[0]?.id) => {
      const edit = offered().find((each) => each.id === id);
      const draft = edit && again(edit, true);
      return () => {
        if (edit && draft) {
          it.save([draft], [edit.id]);
        }
      };
    };
    const flags = (copy: ReturnType<typeof device>) =>
      [...itemOf(copy.record(paper)).tags]
        .filter(([, cell]) => here(cell).value)
        .map(([tag]) => tag)
        .toSorted();
    const step = () => {
      const call = it.asks("commands");
      if (call !== null) {
        sent.push((call.request as { body: { commands: object[] } }).body.commands.map(wrote));
        it.hears(call, it.serve(call));
      }
      return call !== null;
    };
    let held: ReturnType<typeof it.asks> = null;
    return {
      ...{ server, paper, sent, bobs, lose: it.lose, load: it.load, turn: it.turn },
      add: (tag: string) => {
        const cell = itemOf(it.record(paper)).tags.get(tag);
        it.one(flag(paper, tag, true, cell === undefined ? none : here(cell).base));
      },
      paint: (tag: string, color: string) =>
        it.one({ type: "tag.color", tag, color: color as never, base: none }),
      refuse,
      tooLarge,
      open,
      rename: (tag: string, next: string) => open(tag, next)(),
      erase: (tag: string) => {
        for (const { record, tags } of tagged(tag).items) {
          it.one(flag(record, tag, false, tags.get(tag) ?? none));
        }
      },
      reach: (write: true | null) => {
        server.admit(groupId, alice, write);
        it.turn("libraries");
      },
      decisions: () => offered().map(({ command, why }) => `${wrote(command)} ${why}`),
      press,
      takeMine: () => offered().forEach(({ id }) => press(id)()),
      giveUpFirst: () => it.giveUp(known(offered()[0]).id),
      step,
      hold: () => {
        held = it.asks("commands");
      },
      deliver: () => {
        it.serve(known(held ?? undefined));
      },
      settle: (turns = 3) => {
        for (let steps = 0; step(); steps += 1) {
          expect(steps).toBeLessThan(20);
        }
        for (let turn = 0; turn < turns; turn += 1) {
          it.sync();
          other.sync();
        }
      },
      both: () => [flags(it), flags(other)],
      colours: () =>
        [it, other].map((copy) => ["ice", "snow"].map((tag) => colourOf(copy, tag).value)),
    };
  }

  const synced: Act = (it) => {
    it.add("ice");
    it.settle();
    it.sent.length = 0;
  };
  const unsent: Act = (it) => it.add("ice");
  const renames =
    (tag: string, next: string): Act =>
    (it) =>
      it.rename(tag, next);
  const once = renames("ice", "snow");
  const erases =
    (tag: string): Act =>
    (it) =>
      it.erase(tag);
  const passes =
    (days: number): Act =>
    (it) => {
      it.server.clock += days * DAY;
    };
  const tooLarge =
    (...commands: string[]): Act =>
    (it) =>
      commands.forEach((command) => it.tooLarge.add(command));
  const cured: Act = (it) => it.tooLarge.clear();
  const settled: Act = (it) => it.settle();
  const goes =
    (many: number): Act =>
    (it) => {
      for (let n = 0; n < many; n += 1) {
        expect(it.step()).toBe(true);
      }
    };
  const shows =
    (tags: string[]): Act =>
    (it) =>
      expect(it.both()[0]).toEqual(tags);
  const sent =
    (command: string): Act =>
    (it) =>
      expect(it.sent.flat()).toContain(command);
  const isUnheard: Act = (it) => it.lose();
  const takesMine: Act = (it) => it.takeMine();
  const pressedLate: Act = (it) => {
    const press = it.press();
    it.rename("ice", "rain");
    press();
  };

  test("is one edit for each item, which the server applies whole", () => {
    const it = renamer();
    [synced, once].forEach((act) => act(it));
    expect(it.both()).toEqual([["snow"], ["ice"]]);
    it.settle();
    expect(it.sent).toEqual([["ice>snow"]]);
    expect(it.both()).toEqual([["snow"], ["snow"]]);
  });

  test.each<[string, Act[], string[], string[]]>([
    [
      "fails until it is too old to be sent, while the user renames what the screen shows",
      [
        ...[tooLarge("ice>snow"), goes(1), shows(["snow"]), passes(91), cured],
        ...[renames("snow", "ice"), settled, sent("snow>ice")],
      ],
      ["ice>snow expired", "snow>ice conflict"],
      ["ice"],
    ],
    [
      "is applied without an answer, and the user renames it back before the page",
      [isUnheard, renames("snow", "ice"), settled],
      [],
      ["ice"],
    ],
    [
      "is applied without an answer for 91 days, and the user renames it back",
      [isUnheard, passes(91), renames("snow", "ice"), settled],
      ["ice>snow expired"],
      ["ice"],
    ],
    [
      "is applied without an answer for 91 days, the user renames back, and takes the first again",
      [isUnheard, passes(91), renames("snow", "ice"), settled, takesMine, settled],
      [],
      ["snow"],
    ],
    [
      "is refused without an answer, and the user deletes the new name that the screen shows",
      [(it) => it.refuse("ice"), isUnheard, erases("snow"), settled],
      ["ice>snow conflict", "-snow conflict"],
      ["ice"],
    ],
    [
      "is given up while the library is out of reach and arrives late, after the rename back",
      [
        (it) => it.hold(),
        renames("snow", "ice"),
        (it) => it.reach(null),
        (it) => it.giveUpFirst(),
        (it) => it.reach(true),
        settled,
        (it) => it.deliver(),
        settled,
      ],
      ["snow>ice conflict"],
      ["snow"],
    ],
    [
      "expired before it arrived, and a second tab takes it again after another rename",
      [passes(91), settled, pressedLate, settled],
      ["ice>snow device"],
      ["rain"],
    ],
    [
      "comes from a screen that another person changed, and the user takes it again",
      [(it) => it.refuse("ice"), settled, takesMine, settled],
      [],
      ["snow"],
    ],
  ])("keeps a name on the item when the rename %s", (_, acts, decisions, left) => {
    const it = renamer();
    [synced, once, ...acts].forEach((act) => act(it));
    it.settle(5);
    expect({ decisions: it.decisions(), tags: it.both() }).toEqual({
      decisions,
      tags: [left, left],
    });
  });

  test("from two tabs on one screen sends the first, and the second is a decision", () => {
    const it = renamer();
    synced(it);
    const stores = ["rain", "snow"].map((next) => it.open("ice", next));
    stores.forEach((store) => store());
    it.settle();
    expect(it.decisions()).toEqual(["ice>snow device"]);
    expect(it.both()).toEqual([["rain"], ["rain"]]);
    it.takeMine();
    it.settle();
    expect(it.both()).toEqual([
      ["rain", "snow"],
      ["rain", "snow"],
    ]);
  });

  test("is sent after the unsent edit that it builds on, and the edit after it waits for it", () => {
    const it = renamer();
    unsent(it);
    once(it);
    it.add("ice");
    it.settle();
    expect(it.sent).toEqual([["+ice", "ice>snow", "+ice"]]);
    expect(it.both()).toEqual([
      ["ice", "snow"],
      ["ice", "snow"],
    ]);
  });

  test("whose answer was lost is decided anew after a restore that lost it", () => {
    const it = renamer();
    synced(it);
    const restore = it.server.save();
    [once, isUnheard].forEach((act) => act(it));
    expect(it.server.held(groupId, it.paper, "tag:snow")?.value).toBe("true");
    restore();
    it.reach(true);
    it.settle(5);
    expect({ decisions: it.decisions(), tags: it.both() }).toEqual({
      decisions: [],
      tags: [["snow"], ["snow"]],
    });
  });

  test("keeps its colour when the server refuses the one of the new name", () => {
    const it = renamer();
    it.bobs([{ id: idAt(T), type: "tag.color", tag: "snow", color: "#112233", base: null }]);
    unsent(it);
    it.paint("ice", "#445566");
    once(it);
    it.settle();
    expect(it.sent).toEqual([["+ice", "ice is #445566", "ice>snow", "ice>snow is #445566"]]);
    expect(it.both()).toEqual([["snow"], ["snow"]]);
    expect(it.colours()).toEqual([
      ["#445566", "#112233"],
      ["#445566", "#112233"],
    ]);
    expect(it.decisions()).toEqual(["ice>snow is #445566 conflict"]);
  });

  test("stays on an item that has no room for the new one", { timeout: 60_000 }, () => {
    const it = renamer();
    const tags = Array.from({ length: limits.purgedCells - 4 }, (_, n) => `t${n}`);
    const cells = ["ice", ...tags].map((tag) => ({
      ...flag(it.paper, tag, false, none),
      id: idAt<CommandId>(it.server.clock),
      base: null,
    }));
    it.bobs([{ id: idAt(T), type: "record.trash", record: it.paper, trashed: false, base: null }]);
    for (let from = 0; from < cells.length; from += limits.commands) {
      it.bobs(cells.slice(from, from + limits.commands));
    }
    it.settle();
    unsent(it);
    once(it);
    it.settle(15);
    expect(it.decisions()).toEqual(["ice>snow invalid:cells"]);
    expect(it.both()).toEqual([["ice"], ["ice"]]);
  });
});

describe("a rename whose answer was lost", () => {
  const flag = (item: RecordId, tag: string, present: boolean, base: Base): Draft => ({
    ...{ type: "item.tag", item, tag },
    ...{ present, base },
  });

  function lost() {
    const { server, device } = world();
    const it = device(alice);
    server.admit(groupId, bob, true);
    const paper = made();
    it.save([item(paper, "A paper")]);
    it.sync();
    const on = it.one(flag(paper, "ice", true, none)).id;
    it.sync();
    const shown = (tag: string) => {
      const cell = itemOf(it.record(paper)).tags.get(tag);
      const isHere = cell?.text === "here" && cell.base.version !== null;
      return isHere ? [cell.base.version, cell.value] : undefined;
    };
    const baseOf = (tag: string) => ({ version: shown(tag)?.[0] ?? null }) as Base;
    const renamed = { type: "item.retag", item: paper, tag: "ice", to: "snow" } as const;
    const a1 = it.one({ ...renamed, base: baseOf("ice"), to_base: baseOf("snow") }).id;
    it.lose();
    const bobs = (commands: readonly object[]) =>
      server.answer(bob, "commands", {
        params: { library: groupId },
        body: { epoch: server.epoch, commands },
      } as never);
    const others = (requests: number) => {
      for (let request = 0; request < requests; request += 1) {
        const tags = Array.from({ length: limits.commands }, (_, n) => ({
          ...flag(paper, `other${request}-${n}`, true, none),
          id: idAt<CommandId>(server.clock),
          base: null,
        }));
        bobs(tags);
      }
    };
    const pull = (after: number, through: number) => {
      if (after === 2) {
        it.turn("libraries");
      }
      const call = known(it.asks("changes") ?? undefined);
      expect(Object(call.request).query.after).toBe(after);
      const reply = it.serve(call);
      expect(Object(reply).answer.through).toBe(through);
      it.hears(call, reply);
      return Object(reply).answer.changes as { command: CommandId; cells: object }[];
    };
    const own = (changes: { command: CommandId; cells: object }[], id: CommandId) =>
      changes.filter(({ command }) => command === id).map(({ cells }) => cells);
    return { server, it, paper, on, a1, bobs, others, pull, own, shown, baseOf };
  }

  test("and that a page of the new name proves shows the old name of the copy", () => {
    const { server, it, paper, on, a1, bobs, others, pull, own, shown, baseOf } = lost();
    others(20);
    const b1 = { ...flag(paper, "ice", true, none), id: idAt<CommandId>(server.clock), base: a1 };
    bobs([b1]);
    expect(server.library(groupId).head).toBe(2004);
    for (const [after, through] of [
      [2, 1002],
      [1002, 2002],
    ] as const) {
      const changes = pull(after, through);
      expect(own(changes, a1)).toEqual(after === 2 ? [{ "tag:snow": true }] : []);
      expect(it.ask({ ask: "state" }).waiting).toBe(0);
      expect([shown("ice"), shown("snow")]).toEqual([
        [on, true],
        [a1, true],
      ]);
    }
    it.one(flag(paper, "ice", false, baseOf("ice")));
    it.turn("commands");
    expect(it.whys()).toEqual(["item.tag conflict"]);
    pull(2002, 2004);
    expect([shown("ice"), shown("snow")]).toEqual([
      [b1.id, true],
      [a1, true],
    ]);
  });

  test("and that a page of the old name proves after it expired shows no new name", () => {
    const { server, it, paper, on, a1, bobs, others, pull, own, shown, baseOf } = lost();
    others(10);
    const b1 = { ...flag(paper, "snow", true, none), id: idAt<CommandId>(server.clock), base: a1 };
    bobs([b1]);
    server.clock += 60 * DAY;
    it.one(flag(paper, "snow", false, baseOf("snow")));
    server.clock += 31 * DAY;
    it.turn("commands");
    expect(it.whys()).toEqual(["item.retag expired", "item.tag conflict"]);
    expect([shown("ice"), shown("snow")]).toEqual([[on, true], undefined]);
    expect(server.library(groupId).head).toBe(1004);
    const first = pull(2, 1002);
    expect(own(first, a1)).toEqual([{ "tag:ice": false }]);
    expect(it.whys()).toEqual(["item.tag conflict"]);
    expect([shown("ice"), shown("snow")]).toEqual([[a1, false], undefined]);
    pull(1002, 1004);
    expect([shown("ice"), shown("snow")]).toEqual([
      [a1, false],
      [b1.id, true],
    ]);
  });

  test("and that a page of the old name proves lists the item under the tags it shows", () => {
    const { server, it, paper, a1, bobs, others, pull, shown } = lost();
    others(10);
    const b1 = { ...flag(paper, "snow", false, none), id: idAt<CommandId>(server.clock), base: a1 };
    bobs([b1]);
    const listed = () =>
      it
        .ask({ ask: "tags", library: groupId, scope: "all" })
        .map(({ tag }) => tag)
        .filter((tag) => tag === "ice" || tag === "snow");
    expect([listed(), shown("snow")]).toEqual([["snow"], [a1, true]]);
    pull(2, 1002);
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
    expect([shown("ice"), shown("snow")]).toEqual([[a1, false], undefined]);
    expect(listed()).toEqual([]);
    pull(1002, 1004);
    expect([shown("ice"), shown("snow")]).toEqual([
      [a1, false],
      [b1.id, false],
    ]);
    expect(listed()).toEqual([]);
  });

  test("and whose answer comes after a page that covers both cells shows the page", () => {
    const { server, it, paper, a1, bobs, pull, shown, baseOf } = lost();
    const b1 = { ...flag(paper, "ice", true, none), id: idAt<CommandId>(server.clock), base: a1 };
    bobs([b1]);
    server.clock += 60 * DAY;
    const a2 = it.one(flag(paper, "snow", false, baseOf("snow"))).id;
    server.clock += 31 * DAY;
    const call = known(it.asks("commands") ?? undefined);
    const reply = it.serve(call);
    expect(Object(reply).answer.outcomes).toEqual([
      { id: a1, result: "expired" },
      { id: a2, result: "applied", number: 5, version: a2 },
    ]);
    const b2 = { ...flag(paper, "snow", true, none), id: idAt<CommandId>(server.clock), base: a2 };
    bobs([b2]);
    const changes = pull(2, 6);
    expect(changes.map(({ command, cells }) => [command, cells])).toEqual([
      [b1.id, { "tag:ice": true }],
      [b2.id, { "tag:snow": true }],
    ]);
    it.hears(call, reply);
    expect([it.whys(), it.ask({ ask: "state" }).waiting]).toEqual([[], 0]);
    expect([shown("ice"), shown("snow")]).toEqual([
      [b1.id, true],
      [b2.id, true],
    ]);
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
  test("is proved by the page that names it, also when it is too old to be decided", () => {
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
    expect(it.whys()).toContain("item.create expired");
    it.turn("changes");
    expect(titleOf(it.record(paper)).value).toBe("My paper");
    expect(it.whys()).toEqual([]);
  });

  test("is proved by the page that names it after a later edit put an item into the collection", () => {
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
    expect(it.whys()).toContain("collection.create expired");
    it.turn("changes");
    expect(it.ask({ ask: "collections", library: groupId })).toMatchObject([{ name: "Rivers" }]);
    expect(here(itemOf(it.record(paper)).collections.get(rivers)).value).toBe(true);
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
    it.sync();
    const restore = server.save();
    const record = known(it.record(secret) ?? undefined);
    it.one({
      type: "record.trash",
      record: secret,
      trashed: true,
      base: here(record.trashed).base,
    });
    const { seen } = known(it.record(secret) ?? undefined);
    it.one({ type: "record.purge", record: secret, seen });
    it.one(item(made(), "Three"));
    restore();
    it.turn("libraries");
    const call = known(it.asks("commands") ?? undefined);
    const reply = it.serve(call);
    server.pageEntries = 3;
    it.turn("changes");
    const trash = () =>
      it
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
    const life = () => it.ask({ ask: "life", library: groupId, records: [secret] });
    expect([trash(), it.record(secret), life()]).toEqual([[], null, ["purged"]]);
    expect(it.ask({ ask: "state" }).waiting).toBe(3);
    it.hears(call, reply);
    expect([trash(), it.record(secret), life()]).toEqual([[], null, ["purged"]]);
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
  });

  test("does not come back after the purge of the record above it", () => {
    const { server, device } = world();
    const [it, other] = [device(alice), device(bob)];
    for (const text of ["One", "Two"]) {
      other.one(item(made(), text));
    }
    other.sync();
    it.sync();
    const [paper, memo] = [made(), made()];
    it.save([
      item(paper, "A paper"),
      { type: "note.create", note: memo, parent: paper, values: { text: "A memo" } },
    ]);
    it.sync();
    const restore = server.save();
    const rows = it.ask({ ask: "family", library: groupId, records: [paper] });
    const top = known(rows.at(-1));
    const below = rows.slice(0, -1).map(({ record, seen }) => [record, seen] as const);
    it.one({ type: "record.purge", record: paper, seen: top.seen, below });
    it.one(item(made(), "Three"));
    restore();
    it.turn("libraries");
    const call = known(it.asks("commands") ?? undefined);
    const reply = it.serve(call);
    server.pageEntries = 4;
    it.turn("changes");
    const shown = () => [
      it.record(paper),
      it.record(memo),
      it.ask({ ask: "life", library: groupId, records: [paper, memo] }),
    ];
    expect(shown()).toEqual([null, null, ["purged", "purged"]]);
    expect(it.ask({ ask: "state" }).waiting).toBe(3);
    it.hears(call, reply);
    expect(shown()).toEqual([null, null, ["purged", "purged"]]);
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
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

describe("a quotation into a note", () => {
  const begun = () => {
    const { device } = world();
    const [it, other] = [device(alice), device(bob)];
    const [paper, file, mine] = [made(), made(), made()];
    it.save([
      item(paper, "A paper"),
      { type: "attachment.create", attachment: file, parent: paper, values: { title: "A file" } },
      { type: "note.create", note: mine, parent: paper, values: { text: "<p>Mine</p>" } },
    ]);
    it.sync();
    other.sync();
    const into = (note: RecordId | null, html: string): Quote => ({
      attachment: file,
      item: paper,
      note,
      html,
    });
    const notesOf = (record: RecordId) =>
      (it.record(record)?.children ?? []).filter(({ kind }) => kind === "note");
    return { it, other, paper, file, mine, into, notesOf };
  };
  const baseOf = (record: RecordAnswer | null, cell: "parent" | "trashed") =>
    here<unknown>(record?.[cell]).base;

  test("goes after the stored text of the note, and the next one after it", () => {
    const { it, mine, into } = begun();
    expect(it.quote(into(mine, "<p>One</p>"))).toMatchObject({ fate: "saved" });
    expect(it.quote(into(mine, "<p>Two</p>"))).toMatchObject({ fate: "saved" });
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p><p>One</p><p>Two</p>");
    it.sync();
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p><p>One</p><p>Two</p>");
  });

  test("into a new note makes one under the item with the quotation alone", () => {
    const { it, paper, mine, into, notesOf } = begun();
    expect(it.quote(into(null, "<p>One</p>"))).toMatchObject({ fate: "saved" });
    const made = notesOf(paper).filter(({ record }) => record !== mine);
    expect(made).toHaveLength(1);
    expect(here(textOf(it.record((made[0] as { record: RecordId }).record))).value).toBe(
      "<p>One</p>",
    );
  });

  test("whose edit is stored already answers as it did, also after the file moved", () => {
    const { it, file, mine, into } = begun();
    const id = idAt<CommandId>(T);
    const first = it.quote(into(mine, "<p>One</p>"), id);
    it.one({
      type: "record.move",
      record: file,
      parent: null,
      base: baseOf(it.record(file), "parent"),
    });
    expect(it.quote(into(mine, "<p>One</p>"), id)).toEqual(first);
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p><p>One</p>");
  });

  test("writes nothing when the file left the item, also into a new note", () => {
    const { it, other, paper, file, mine, into, notesOf } = begun();
    const elsewhere = made();
    other.save([
      item(elsewhere, "Another paper"),
      {
        type: "record.move",
        record: file,
        parent: elsewhere,
        base: baseOf(other.record(file), "parent"),
      },
    ]);
    other.sync();
    it.sync();
    expect(it.quote(into(mine, "<p>One</p>"))).toBe("moved");
    expect(it.quote(into(null, "<p>One</p>"))).toBe("moved");
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p>");
    expect(notesOf(paper)).toHaveLength(1);
    expect(notesOf(elsewhere)).toHaveLength(0);
    expect(it.ask({ ask: "state" }).waiting).toBe(0);
  });

  test("writes nothing when the file has no item any more", () => {
    const { it, file, mine, into } = begun();
    it.one({
      type: "record.move",
      record: file,
      parent: null,
      base: baseOf(it.record(file), "parent"),
    });
    expect(it.quote(into(mine, "<p>One</p>"))).toBe("moved");
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p>");
  });

  test("writes nothing into a note in the trash or under another item", () => {
    const { it, other, paper, mine, into } = begun();
    const [moved, elsewhere] = [made(), made()];
    it.save([
      { type: "note.create", note: moved, parent: paper, values: { text: "<p>Moved</p>" } },
      item(elsewhere, "Another paper"),
    ]);
    it.sync();
    other.sync();
    other.save([
      {
        type: "record.trash",
        record: mine,
        trashed: true,
        base: baseOf(other.record(mine), "trashed"),
      },
      {
        type: "record.move",
        record: moved,
        parent: elsewhere,
        base: baseOf(other.record(moved), "parent"),
      },
    ]);
    other.sync();
    it.sync();
    expect(it.quote(into(mine, "<p>One</p>"))).toBe("gone");
    expect(it.quote(into(moved, "<p>One</p>"))).toBe("gone");
    expect(it.quote(into(paper, "<p>One</p>"))).toBe("gone");
    expect(here(textOf(it.record(mine))).value).toBe("<p>Mine</p>");
    expect(here(textOf(it.record(moved))).value).toBe("<p>Moved</p>");
  });

  test("writes nothing into a note whose text is not on the device yet", () => {
    const { it, other, paper, into } = begun();
    const long = made();
    other.one({ type: "note.create", note: long, parent: paper, values: { text: large } });
    other.sync();
    it.turn("libraries");
    it.turn("changes");
    expect(textOf(it.record(long))).toEqual({ text: "on its way" });
    expect(it.quote(into(long, "<p>One</p>"))).toBe("away");
  });
});
