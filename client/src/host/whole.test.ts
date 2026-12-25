import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { groupId, homeId } from "../../test/rows.ts";
import { bobsHome, connect, online } from "../../test/online.ts";
import { alice, bob, idAt } from "../../test/server.ts";
import {
  account,
  air,
  disk,
  openTab,
  pass,
  reset,
  rowsOf,
  type Setup,
  storage,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { CommandId, LibraryId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Answer, Question } from "../core/read.ts";
import { DAY } from "../core/time.ts";
import { familyOf, inTrash, purge, trash } from "../library/edits.ts";
import type { Message } from "./owner.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

let tabs: Tab[] = [];

beforeEach(() => {
  reset();
  connect();
});

afterEach(async () => {
  for (const { client } of tabs) {
    client.close();
  }
  tabs = [];
  await pass(5_000);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("../core/schema.ts");
  vi.resetModules();
});

const tab = async (setup?: Setup) => {
  const opened = await openTab(setup);
  tabs.push(opened);
  return opened;
};
const watching = <Q extends Question>({ client }: Tab, question: Q) => {
  const live = client.watch(question);
  live.subscribe(() => {});
  return () => live.get() as Answer<Q> | undefined;
};
const create = (item: RecordId, title: string): Many<Draft> => [
  { type: "item.create", item, values: { title } },
];
const retitle = (item: RecordId, value: string, base: Base): Many<Draft> => [
  { type: "item.set", item, field: "title", value, base },
];
const states = () =>
  rowsOf<{ state: string }>("select state from edit order by seq").map(({ state }) => state);

async function titled(one: Tab, title: string) {
  await until(() => rowsOf("select id from library").length > 0);
  const item = one.client.newRecord(groupId);
  await one.client.edit(groupId, create(item, title));
  await until(() => states().every((state) => state === "applied"), 30_000);
  const record = watching(one, { ask: "record", library: groupId, record: item });
  const cell = () => {
    const now = record();
    const shown = now?.kind === "item" ? now.cells.title : undefined;
    return shown?.text === "here" ? shown : undefined;
  };
  await until(() => cell()?.from === "server", 90_000);
  return { item, cell };
}

function writeAsBob(item: RecordId, value: string): void {
  const base = online.server.held(groupId, item, "title")?.version ?? null;
  const command = { id: idAt<CommandId>(Date.now()), type: "item.set", item, field: "title" };
  online.server.answer(bob, "commands", {
    params: { library: groupId },
    body: { epoch: online.server.epoch, commands: [{ ...command, value, base }] },
  } as never);
}

async function conflict() {
  const one = await tab();
  const { item, cell } = await titled(one, "One");
  const base = cell()?.base as Base;
  writeAsBob(item, "From Bob");
  await one.client.edit(groupId, retitle(item, "Mine", base));
  const kept = watching(one, { ask: "kept" });
  await until(() => kept()?.edits.length === 1 && cell()?.value === "From Bob", 90_000);
  return { one, item, cell, kept };
}

test("a text that the user keeps settles the refused one", async () => {
  const { one, item, cell, kept } = await conflict();
  const { base, kept: refused } = cell() ?? { base: { version: null } as Base, kept: [] };
  await one.client.edit(groupId, retitle(item, "Mine", base), refused);
  await until(() => states().at(-1) === "applied", 30_000);
  expect(states()).toEqual(["applied", "dismissed", "applied"]);
  await until(() => kept()?.edits.length === 0);
}, 60_000);

test("a text that the user dismisses is gone", async () => {
  const { one, kept } = await conflict();
  await one.client.dismiss({ edits: kept()?.edits.map(({ id }) => id) ?? [], files: [] });
  await until(() => kept()?.edits.length === 0);
  expect(states()).toEqual(["applied", "dismissed"]);
}, 60_000);

test("the screens delete an item for good with what is below it, or leave all of it", async () => {
  const one = await tab();
  const { item } = await titled(one, "A paper");
  const at = { client: one.client, library: groupId };
  const note = one.client.newRecord(groupId);
  const memo: Draft = { type: "note.create", note, parent: item, values: { text: "A memo" } };
  await one.client.edit(groupId, [memo]);
  expect(await trash(at, [item], true)).toEqual({ count: 1, why: null });
  await until(() => states().every((state) => state === "applied"), 30_000);
  const held = (record: RecordId, cell: string) => online.server.held(groupId, record, cell);
  const text = () => held(note, "text")?.version ?? null;
  const family = async () => familyOf(at, await inTrash(at, [item]));
  const seenOf = async () => (await family()).find(({ record }) => record === note)?.seen;
  await until(() => held(item, "trashed")?.value === "true", 30_000);
  let shown = await seenOf();
  await until(() => {
    void seenOf().then((seen) => {
      shown = seen;
    });
    return JSON.stringify(shown).includes(text() ?? "none");
  }, 90_000);
  const stale = await family();
  expect(stale.map(({ record, above }) => [record, above])).toEqual([
    [note, item],
    [item, null],
  ]);
  online.server.answer(bob, "commands", {
    params: { library: groupId },
    body: {
      epoch: online.server.epoch,
      commands: [
        {
          id: idAt<CommandId>(Date.now()),
          type: "note.set_text",
          note,
          text: "A memo of Bob",
          base: text(),
        },
      ],
    },
  } as never);
  const theirs = text();
  const kept = watching(one, { ask: "kept" });
  expect(await purge(at, [item], stale)).toEqual({ count: 1, why: null });
  await until(() => kept()?.edits.length === 1, 90_000);
  expect(kept()?.edits).toMatchObject([{ command: { type: "record.purge" }, why: "conflict" }]);
  expect([item, note].map((record) => held(record, "purged")?.value)).toEqual(["false", "false"]);
  await one.client.dismiss({ edits: kept()?.edits.map(({ id }) => id) ?? [], files: [] });
  await until(() => {
    void seenOf().then((seen) => {
      shown = seen;
    });
    return JSON.stringify(shown).includes(theirs ?? "none");
  }, 90_000);
  expect(await purge(at, [item], await family())).toEqual({ count: 1, why: null });
  await until(() => held(item, "purged")?.value === "true", 90_000);
  expect(held(note, "purged")).toMatchObject({
    value: "true",
    number: held(item, "purged")?.number,
    version: held(item, "purged")?.version,
  });
  await until(() => states().at(-1) === "applied", 30_000);
  expect(kept()?.edits).toEqual([]);
}, 60_000);

test("two accounts on one device", async () => {
  const one = await tab({ who: { tokens: tokens(1) } });
  const two = await tab({ who: { tokens: tokens(2) } });
  expect([...disk.accounts.keys()].sort()).toEqual([bobsHome, homeId].sort());
  const { item } = await titled(one, "Of Alice");
  const seen = watching(two, { ask: "record", library: groupId, record: item });
  await until(() => seen() !== null && seen() !== undefined, 90_000);
  expect(online.server.held(groupId, item, "title")?.account).toBe(alice);
  const [ofAlice, ofBob] = [homeId, bobsHome].map((home) =>
    rowsOf("select 1 from edit", home as string as Parameters<typeof rowsOf>[1]),
  );
  expect([ofAlice?.length, ofBob?.length]).toEqual([1, 0]);
}, 60_000);

test.each([true, false])("the browser is asked to keep a stored copy only: %s", async (box) => {
  const asked = vi.spyOn(storage, "persist");
  vi.spyOn(storage, "persisted").mockResolvedValue(false);
  const one = await tab({ who: { tokens: tokens(1, box) } });
  expect(asked).toHaveBeenCalledTimes(box ? 1 : 0);
  const state = watching(one, { ask: "state" });
  await until(() => state() !== undefined);
  expect(state()).toMatchObject({ stored: box, persistent: false });
});

test("a list has each new item after several changes in a row", async () => {
  const one = await tab();
  const list = watching(one, {
    ask: "list",
    library: homeId,
    scope: "all",
    tags: [],
    match: "",
    sort: "title",
    down: false,
    from: 0,
    to: 9,
  });
  await until(() => list() !== undefined);
  online.isDown = () => true;
  for (const [round, total] of [4, 8].entries()) {
    for (const n of [1, 2, 3, 4]) {
      await one.client.edit(homeId, create(one.client.newRecord(homeId), `${round} ${n}`));
    }
    await pass(1_000);
    expect(list()?.total).toBe(total);
  }
});

test("a tab at rest shows what someone else changed", async () => {
  const one = await tab();
  const { item, cell } = await titled(one, "One");
  await pass(35_000);
  writeAsBob(item, "From Bob");
  await until(() => cell()?.value === "From Bob", 65_000);
}, 60_000);

test("a save waits for the time of its own library only", async () => {
  online.isDown = (path) => path.includes(groupId);
  const one = await tab();
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  const settled: string[] = [];
  const save = (library: LibraryId, name: string) =>
    one.client.edit(library, create(one.client.newRecord(library), name)).then((answer) => {
      settled.push(name);
      return answer;
    });
  const saves = [save(groupId, "group 1"), save(homeId, "home"), save(groupId, "group 2")];
  await pass(15_000);
  expect(settled).toEqual(["home"]);
  online.isDown = () => false;
  await until(() => settled.length === 3, 65_000);
  expect(settled).toEqual(["home", "group 1", "group 2"]);
  expect(await Promise.all(saves)).toMatchObject(saves.map(() => ({ saved: true })));
}, 60_000);

test("a screen that stays open warns before an edit expires", async () => {
  const one = await tab();
  const state = watching(one, { ask: "state" });
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  online.isDown = () => true;
  await one.client.edit(homeId, create(one.client.newRecord(homeId), "One"));
  await until(() => state()?.waiting === 1);
  vi.setSystemTime(Date.now() + 75 * DAY - 30_000);
  await pass(6_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 15, soon: false });
  await pass(30_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 14, soon: true });
});

describe("an update to another schema", () => {
  type Schema = typeof import("../core/schema.ts");

  const build = async (name: "older" | "newer", began: number, who: Setup["who"] = { account }) => {
    vi.doMock("./disk.ts", () => disk.module);
    if (name === "newer") {
      vi.doMock("../core/schema.ts", async (original) => {
        const { next } = await import("../../test/migrations/next.ts");
        const schema = await original<Schema>();
        const steps = [...schema.steps, next];
        const migrate: Schema["migrate"] = (driver) => schema.migrate(driver, steps);
        return { ...schema, steps, migrate, VERSION: steps.length };
      });
    } else {
      vi.doUnmock("../core/schema.ts");
    }
    vi.resetModules();
    return tab({ who, build: { name, began } });
  };
  const schema = () => rowsOf<{ user_version: number }>("pragma user_version")[0]?.user_version;
  const isSaved = (message: Message) =>
    message.is === "answered" && Object(message.reply).saved === true;

  test("takes the database from the older tab, and what waited goes out", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    const base = cell()?.base as Base;
    writeAsBob(item, "From Bob");
    await older.client.edit(groupId, retitle(item, "Refused", base));
    await until(() => states().at(-1) === "refused", 90_000);
    online.isDown = () => true;
    const date = { type: "item.set", item, field: "date", value: "2026", base: { version: null } };
    await older.client.edit(groupId, [date] as unknown as Many<Draft>);
    expect(schema()).toBe(1);
    const newer = await build("newer", 2);
    expect(schema()).toBe(2);
    expect(older.words).toContainEqual({ is: "old" });
    expect(await older.client.edit(groupId, retitle(item, "Late", base))).toEqual({
      saved: false,
      why: "another build",
    });
    expect(states()).toEqual(["applied", "refused", "waiting"]);
    const kept = watching(newer, { ask: "kept" });
    await until(() => kept()?.edits.length === 1);
    expect(kept()?.edits).toMatchObject([{ command: { value: "Refused" }, why: "conflict" }]);
    online.isDown = () => false;
    await until(() => states().at(-1) === "applied", 90_000);
    expect(online.server.held(groupId, item, "date")?.value).toBe('"2026"');
    const record = watching(newer, { ask: "record", library: groupId, record: item });
    await until(() => Object(record()).cells?.title.value === "From Bob", 90_000);
  }, 60_000);

  test("answers an edit that the older tab had sent with what became of it", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    const base = cell()?.base as Base;
    air.drops = isSaved;
    const stored = older.client.edit(groupId, retitle(item, "Stored", base));
    await until(() => states().length === 2);
    air.drops = (message) => message.is === "asked" && message.ask.do === "edit";
    const { length } = air.heard;
    const lost = older.client.edit(homeId, create(older.client.newRecord(homeId), "Lost"));
    const isAsked = (message: Message) => message.is === "asked" && message.ask.do === "edit";
    await until(() => air.heard.slice(length).some(isAsked));
    await build("newer", 2);
    expect(schema()).toBe(2);
    air.drops = () => false;
    await pass(2_000);
    expect(await stored).toMatchObject({ saved: true, fates: [{ fate: "saved" }] });
    expect(await lost).toEqual({ saved: false, why: "another build" });
    expect(states()).toHaveLength(2);
  }, 60_000);

  test("is not undone by a page of the older build that opens later", async () => {
    const newer = await build("newer", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(newer, "One");
    await expect(build("older", 2)).rejects.toMatchObject({ why: "another build" });
    await pass(6_000);
    expect(newer.words).not.toContainEqual({ is: "old" });
    const base = cell()?.base as Base;
    expect(await newer.client.edit(groupId, retitle(item, "Two", base))).toMatchObject({
      saved: true,
    });
  }, 60_000);

  test("on a full disk changes nothing, and says nothing about an edit of the older tab", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    air.drops = isSaved;
    let answer: unknown;
    const stored = older.client
      .edit(groupId, retitle(item, "Stored", cell()?.base as Base))
      .then((said) => {
        answer = said;
      });
    await until(() => states().length === 2);
    disk.full = true;
    const again = air.heard.findLast(
      (message) => message.is === "asked" && message.ask.do === "edit",
    );
    const channel = new BroadcastChannel(`xotero:${account}`);
    air.drops = (message) => {
      if (message.is === "failed" && again !== undefined) {
        channel.postMessage(again);
      }
      return isSaved(message);
    };
    await expect(build("newer", 2)).rejects.toThrow("disk full");
    channel.close();
    air.drops = () => false;
    await pass(3_000);
    expect(schema()).toBe(1);
    expect(answer).toBeUndefined();
    disk.full = false;
    await build("newer", 3);
    await pass(2_000);
    await stored;
    expect(answer).toMatchObject({ saved: true });
    expect(schema()).toBe(2);
  }, 60_000);
});
