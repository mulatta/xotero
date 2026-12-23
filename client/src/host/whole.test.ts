import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { groupId, homeId } from "../../test/rows.ts";
import { alice, bob, idAt, type ModelServer, modelServer } from "../../test/server.ts";
import {
  disk,
  openTab,
  origin,
  pass,
  refusal,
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

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const bobsHome = "0d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b99" as LibraryId;
const accounts = new Map([
  [`Bearer ${tokens(1).accessToken}`, alice],
  [`Bearer ${tokens(2).accessToken}`, bob],
]);

let server: ModelServer;
let isDown: (path: string) => boolean;
let tabs: Tab[] = [];

beforeEach(() => {
  reset();
  server = modelServer(Date.now());
  server.open(groupId, "group");
  server.open(homeId, "personal");
  server.open(bobsHome, "personal");
  server.admit(homeId, alice, true);
  server.admit(bobsHome, bob, true);
  server.admit(groupId, alice, true);
  server.admit(groupId, bob, true);
  isDown = () => false;
  vi.stubGlobal("fetch", async (address: string, { headers, body }: RequestInit) => {
    const { pathname, searchParams } = new URL(address, origin);
    const account = accounts.get(new Headers(headers).get("Authorization") ?? "");
    if (account === undefined || isDown(pathname)) {
      return refusal(503);
    }
    const [, , , library, route = "libraries", note] = pathname.split("/");
    server.clock = Date.now();
    const request = {
      params: { library, note },
      query: { epoch: searchParams.get("epoch"), after: Number(searchParams.get("after")) },
      body: typeof body === "string" ? JSON.parse(body) : null,
    };
    const asked = (note === undefined ? route : "noteText") as "commands";
    const reply = server.answer(account, asked, request as never);
    return reply.kind === "answer"
      ? Response.json(reply.answer, { headers: { Date: String(reply.date) } })
      : refusal(reply.kind === "refused" ? reply.status : 503);
  });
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
  const base = server.held(groupId, item, "title")?.version ?? null;
  const command = { id: idAt<CommandId>(Date.now()), type: "item.set", item, field: "title" };
  server.answer(bob, "commands", {
    params: { library: groupId },
    body: { epoch: server.epoch, commands: [{ ...command, value, base }] },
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

test("two accounts on one device", async () => {
  const one = await tab({ who: { tokens: tokens(1) } });
  const two = await tab({ who: { tokens: tokens(2) } });
  expect([...disk.accounts.keys()].sort()).toEqual([bobsHome, homeId].sort());
  const { item } = await titled(one, "Of Alice");
  const seen = watching(two, { ask: "record", library: groupId, record: item });
  await until(() => seen() !== null && seen() !== undefined, 90_000);
  expect(server.held(groupId, item, "title")?.account).toBe(alice);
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
  isDown = () => true;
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
  isDown = (path) => path.includes(groupId);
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
  isDown = () => false;
  await until(() => settled.length === 3, 65_000);
  expect(settled).toEqual(["home", "group 1", "group 2"]);
  expect(await Promise.all(saves)).toMatchObject(saves.map(() => ({ saved: true })));
}, 60_000);

test("a screen that stays open warns before an edit expires", async () => {
  const one = await tab();
  const state = watching(one, { ask: "state" });
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  isDown = () => true;
  await one.client.edit(homeId, create(one.client.newRecord(homeId), "One"));
  await until(() => state()?.waiting === 1);
  vi.setSystemTime(Date.now() + 75 * DAY - 30_000);
  await pass(6_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 15, soon: false });
  await pass(30_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 14, soon: true });
});
