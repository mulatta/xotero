import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { home, settings, skew } from "../../test/canned.ts";
import {
  account,
  air,
  disk,
  never,
  openTab,
  origin,
  pageWith,
  pass,
  refusal,
  reset,
  rowsOf,
  server,
  settled,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { GroupId, LibraryId, RecordId, Sha256 } from "../api/generated.ts";
import type { Draft, Many } from "../core/command.ts";
import type { ListQuestion } from "../core/read/list.ts";
import type { Question } from "../core/read.ts";
import type { Losses } from "../core/session.ts";
import type { Parting } from "./parting.ts";

vi.mock("../core/log.ts", async () => (await import("../../test/canned.ts")).log);
vi.mock("../core/quote.ts", async () => (await import("../../test/canned.ts")).quoting);
vi.mock("../core/sync.ts", async () => (await import("../../test/canned.ts")).sync);
vi.mock("../core/read.ts", async () => (await import("../../test/canned.ts")).read);
vi.mock("../core/copy.ts", async () => (await import("../../test/canned.ts")).copy);
vi.mock("../core/view.ts", async () => (await import("../../test/canned.ts")).view);
vi.mock("../core/time.ts", async () => (await import("../../test/canned.ts")).time);
vi.mock("../core/session.ts", async (original) => ({
  ...(await original<object>()),
  ...(await import("../../test/canned.ts")).outcome,
}));
vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const item = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;
const other = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c04" as RecordId;
const group = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;

const clean: Parting = { tab: "", edits: [], files: [], others: {}, texts: {} };

let tabs: Tab[] = [];
const tab = async (setup?: Parameters<typeof openTab>[0]) => {
  const opened = await openTab(setup);
  tabs.push(opened);
  return opened;
};
const title = (value: string, record = item) =>
  [{ type: "item.set", item: record, field: "title", value, base: null }] as unknown as Many<Draft>;
const edits = () =>
  rowsOf<{ state: string; sent: number }>("select state, sent from edit order by seq");
const values = () =>
  rowsOf<{ value: string }>("select value from write order by edit").map(({ value }) =>
    JSON.parse(value),
  );
const terms = () =>
  rowsOf<{ value: number }>("select value from meta where key = 'term'")[0]?.value;
const watching = ({ client }: Tab, question: Question) => {
  const live = client.watch(question);
  const seen: unknown[] = [];
  live.subscribe(() => seen.push(live.get()));
  return { get: live.get as () => never, seen };
};
const state = (of: Tab) => watching(of, { ask: "state" }) as { get(): Record<string, unknown> };
const quiet = () => {
  server.answers["commands"] = never;
};

beforeEach(reset);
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

const bearer = (n: number) => `Bearer ${tokens(n).accessToken}`;
const tabId = (of: Tab) => {
  const at = tabs.indexOf(of);
  const known = [...new Set(air.heard.map((message) => message.tab))];
  return known[at];
};

describe("a save", () => {
  test("is reported once it is in the database, and then it is sent", async () => {
    const one = await tab();
    await until(() => rowsOf("select id from library").length > 0);
    const saved = await one.client.edit(home, title("A title"));
    expect(saved).toMatchObject({ saved: true, fates: [{ fate: "saved" }] });
    expect(values()).toEqual(["A title"]);
    await until(() => edits()[0]?.state === "applied");
    expect(server.of("commands")).toHaveLength(1);
  }, 60_000);

  test("is not reported when the commit fails, and the state says why", async () => {
    const one = await tab();
    const shown = state(one);
    disk.full = true;
    expect(await one.client.edit(home, title("A title"))).toEqual({
      saved: false,
      why: "disk full",
    });
    await until(() => shown.get()?.["diskFull"] === true);
    disk.full = false;
    expect(values()).toEqual([]);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    await until(() => shown.get()?.["diskFull"] === false);
  });

  test("that the disk had no room for is not stored by a repeat of its request", async () => {
    const one = await tab();
    quiet();
    disk.full = true;
    expect(await one.client.edit(home, title("A title"))).toEqual({
      saved: false,
      why: "disk full",
    });
    disk.full = false;
    const request = air.heard.findLast(
      (message) => message.is === "asked" && message.ask.do === "edit",
    );
    const channel = new BroadcastChannel(`xotero:${account}`);
    channel.postMessage(request);
    await pass(1_000);
    channel.close();
    expect(values()).toEqual([]);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    expect(values()).toEqual(["A title"]);
  });

  test("names the rule that it breaks", async () => {
    const one = await tab();
    expect(await one.client.edit(home, title(""))).toMatchObject({
      saved: false,
      why: "broken",
      rule: "value",
    });
  });

  test("of an unknown library fails and leaves the tab at work", async () => {
    const one = await tab();
    const nowhere = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
    await expect(one.client.edit(nowhere, title("A title"))).rejects.toThrow(/library/);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
  });

  test("whose answer is lost is stored once", async () => {
    const one = await tab();
    quiet();
    let lost = 0;
    air.drops = ({ is }) => is === "answered" && ++lost < 3;
    const saving = one.client.edit(home, title("A title"));
    await pass(3_000);
    expect(await saving).toMatchObject({ saved: true });
    expect(lost).toBeGreaterThan(2);
    expect(values()).toEqual(["A title"]);
  });

  test("is not the only call that says what went wrong", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await until(() => rowsOf("select id from library").length > 0);
    disk.meets = () => {
      throw new Error("a read failed");
    };
    const { client } = one;
    const sha256 = "a".repeat(64) as Sha256;
    const calls = [
      [client.file({ library: home, attachment: item }), { file: null, why: "failed" }],
      [client.link(home, item, sha256), { url: null, why: "failed" }],
      [client.search(home, "river"), { attachments: null, why: "failed" }],
      [client.unpin(home, item), "failed"],
      [client.dismiss({ edits: [], files: [] }), "failed"],
      [client.group({ do: "delete", group, version: 1 }), { done: false, why: "unanswered" }],
      [client.members(group), null],
    ] as const;
    for (const [answer, expected] of calls) {
      expect(await answer).toEqual(expected);
    }
    expect(said.mock.calls.map(([failure]) => String(failure))).toEqual(
      calls.map(() => "Error: a read failed"),
    );
  });

  test("whose words cannot be read is named in the console", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const channel of air.channels) {
      channel.onmessageerror?.(new MessageEvent("messageerror"));
    }
    expect(said).toHaveBeenCalledTimes(2);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
  });

  test("made while nobody owns the database waits for the next owner", async () => {
    const one = await tab({ phone: true });
    quiet();
    one.show(false);
    await settled();
    const saving = one.client.edit(home, title("A title"));
    await pass(3_000);
    expect(values()).toEqual([]);
    disk.locked = 1;
    vi.spyOn(console, "error").mockImplementation(() => {});
    one.show(true);
    await pass(10_000);
    expect(await saving).toMatchObject({ saved: true });
    expect(values()).toEqual(["A title"]);
  });

  test("is not overtaken by a later one of its tab", async () => {
    const one = await tab();
    quiet();
    let asked = 0;
    air.drops = (message) => message.is === "asked" && message.ask.do === "edit" && ++asked === 1;
    const saves = [
      one.client.edit(home, title("First")),
      one.client.edit(home, title("Second", other)),
    ];
    await pass(3_000);
    expect(await Promise.all(saves)).toMatchObject([{ saved: true }, { saved: true }]);
    expect(values()).toEqual(["First", "Second"]);
  });

  test("is answered before its request takes another commit", async () => {
    const one = await tab();
    let sent: unknown;
    air.drops = (message) => {
      if (message.is === "answered" && message.reply !== null && Object(message.reply).saved) {
        sent = edits()[0]?.sent;
      }
      return false;
    };
    await one.client.edit(home, title("A title"));
    expect(sent).toBe(0);
  });

  test("gets its id from the time of the server", async () => {
    const one = await tab();
    await one.client.edit(home, title("A title"));
    const [row] = rowsOf<{ time: string }>(
      "select substr(lower(hex(id)), 1, 12) as time from edit",
    );
    const made = Number.parseInt(row?.time ?? "", 16) - skew;
    expect(Math.abs(made - Date.now())).toBeLessThan(2_000);
    expect(one.client.newRecord(home)).not.toBe(one.client.newRecord(home));
  });

  test("waits for the time of the server in a library that has not heard it", async () => {
    settings.timed = false;
    const one = await tab();
    const saves = [
      one.client.edit(home, title("First")),
      one.client.edit(home, title("Second", other)),
    ];
    await pass(2_000);
    expect(values()).toEqual([]);
    settings.timed = true;
    one.connect(false);
    await until(() => values().length === 2);
    expect(await Promise.all(saves)).toMatchObject([{ saved: true }, { saved: true }]);
    expect(values()).toEqual(["First", "Second"]);
    const made = rowsOf<{ time: string }>(
      "select substr(lower(hex(id)), 1, 12) as time from edit",
    ).map(({ time }) => Number.parseInt(time, 16) - skew);
    expect(made.every((time) => Math.abs(time - Date.now()) < 3_000)).toBe(true);
  });

  test("is the draft of the moment at which it was called", async () => {
    settings.timed = false;
    const one = await tab();
    const draft = { type: "item.set", item, field: "title", value: "Called", base: null };
    const saving = one.client.edit(home, [draft] as unknown as Many<Draft>);
    draft.value = "Typed later";
    settings.timed = true;
    one.connect(false);
    expect(await saving).toMatchObject({ saved: true });
    expect(values()).toEqual(["Called"]);
  });

  test("that waits for the time of the server fails when its tab closes", async () => {
    settings.timed = false;
    const one = await tab();
    const saving = one.client.edit(home, title("A title")).catch(String);
    await settled();
    one.client.close();
    expect(await saving).toMatch(/closed/);
  });
});

describe("a request whose answer is late", () => {
  const sha256 = "a".repeat(64) as Sha256;
  const lookup = { body: { identifier: "10.1234/a" } };

  test.each([
    ["search", "search", ({ client }: Tab) => client.search(home, "river")],
    ["link", item, ({ client }: Tab) => client.link(home, item, sha256)],
    ["lookup", "lookup", ({ client }: Tab) => client.translate("lookup", lookup)],
    ["login", "libraries", ({ client }: Tab) => client.login(tokens(7)).catch(String)],
  ])("is sent to the server once: %s", async (_, path, call) => {
    const one = await tab();
    server.answers[path] = () => refusal(503);
    await pass(1_000);
    server.asked = [];
    let late = 0;
    air.drops = ({ is }) => (is === "answered" || is === "failed") && ++late <= 30;
    let answer: unknown;
    void call(one).then((given) => {
      answer = given;
    });
    await until(() => answer !== undefined, 60_000);
    expect(late).toBeGreaterThan(30);
    const token = path === "libraries" ? bearer(7) : bearer(1);
    expect(server.of(path).filter((asked) => asked.token === token)).toHaveLength(1);
  });
});

describe("a screen", () => {
  test("shows an edit of another tab", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    const shown = watching(two, { ask: "record", library: home, record: item });
    await until(() => shown.get() === null);
    await one.client.edit(home, title("A title"));
    await until(() => shown.get() === "A title");
  });

  test("is not asked for again when a change does not concern it", async () => {
    const one = await tab();
    quiet();
    const shown = watching(one, { ask: "tags", library: home, scope: "all" });
    const records = watching(one, { ask: "record", library: home, record: item });
    await until(() => shown.seen.length === 1);
    await one.client.edit(home, title("A title"));
    await until(() => records.get() === "A title");
    const { length } = shown.seen;
    server.answers["commands"] = never;
    await one.client.edit(home, title("Another title"));
    await until(() => records.get() === "Another title");
    expect(shown.seen.length - length).toBeLessThanOrEqual(1);
  });

  test("that needs a current answer reads none while it is asked again, and hears each", async () => {
    const one = await tab();
    quiet();
    const tags = { ask: "tags", library: home, scope: "all" } as const;
    const current = one.client.watch(tags, true);
    const seen: unknown[] = [];
    current.subscribe(() => seen.push(current.get()));
    const shown = watching(one, tags);
    await until(() => seen.length === 1 && shown.seen.length === 1);
    air.drops = (message) =>
      message.is === "answered" && JSON.stringify(message.reply).startsWith('{"answer"');
    await one.client.edit(home, title("A title"));
    await pass(1_000);
    expect(current.get()).toBeUndefined();
    expect(shown.get()).toEqual(seen[0]);
    air.drops = () => false;
    await until(() => seen.length === 2);
    expect(seen[1]).toEqual(seen[0]);
  });

  test("finds out at the next heartbeat that it missed a change", async () => {
    const one = await tab();
    const shown = watching(one, { ask: "record", library: home, record: item });
    await until(() => shown.get() === null);
    await pass(1_000);
    air.drops = ({ is }) => is === "owner";
    await one.client.edit(home, title("A title"));
    await until(() => edits()[0]?.state === "applied");
    expect(shown.get()).toBe(null);
    air.drops = () => false;
    await pass(5_000);
    expect(shown.get()).toBe("A title");
  });

  test("asks again at the next heartbeat when its question failed", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    disk.meets = () => {
      throw new Error("a read failed");
    };
    const shown = watching(one, { ask: "record", library: home, record: item });
    await pass(12_000);
    expect(shown.get()).toBeUndefined();
    const named = said.mock.calls.filter(([failure]) => String(failure).includes("a read failed"));
    expect(named.length).toBeGreaterThan(0);
    disk.meets = () => {};
    await until(() => shown.get() !== undefined, 6_000);
  });

  test("asks again when its tab becomes visible", async () => {
    const one = await tab();
    quiet();
    const shown = watching(one, { ask: "record", library: home, record: item });
    await until(() => shown.get() === null);
    air.drops = ({ is }) => is === "owner";
    await one.client.edit(home, title("A title"));
    one.show(false);
    await settled();
    expect(shown.get()).toBe(null);
    one.show(true);
    await settled();
    expect(shown.get()).toBe("A title");
  });

  test("orders a list again at most twice a second, and keeps four orders", async () => {
    const one = await tab();
    quiet();
    const list = (match: string): ListQuestion => ({
      ask: "list",
      library: home,
      scope: "all",
      tags: [],
      match,
      sort: "title",
      down: false,
      from: 0,
      to: 60,
    });
    const shown = watching(one, list(""));
    await until(() => shown.seen.length > 0);
    await pass(1_000);
    settings.sorted = 0;
    for (const value of ["1", "2", "3", "4", "5", "6"]) {
      await one.client.edit(home, title(value, `${item.slice(0, -1)}${value}` as RecordId));
    }
    expect(settings.sorted).toBeLessThanOrEqual(1);
    await pass(1_000);
    expect(settings.sorted).toBeLessThanOrEqual(2);
    expect(shown.get()).toMatchObject({ total: 6 });
    settings.sorted = 0;
    for (const match of ["a", "b", "c", "d", "e"]) {
      watching(one, list(match));
      await settled();
    }
    expect(settings.sorted).toBe(5);
    watching(one, list("e"));
    await settled();
    expect(settings.sorted).toBe(5);
    watching(one, list("a"));
    await settled();
    expect(settings.sorted).toBe(6);
  });
});

describe("one owner among the tabs", () => {
  test("a visible tab takes the database from a hidden one, and the outbox goes out again", async () => {
    const one = await tab();
    quiet();
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length === 1);
    const [held] = server.of("commands");
    one.show(false);
    await settled();
    expect(terms()).toBe(1);
    const two = await tab({ who: { account } });
    await until(() => terms() === 2);
    expect(held?.signal?.aborted).toBe(true);
    await until(() => server.of("commands").length === 2);
    expect(server.of("commands")[1]?.body).toEqual(held?.body);
    const shown = watching(one, { ask: "record", library: home, record: item });
    await until(() => shown.get() === "A title");
    expect(await two.client.edit(home, title("Another title"))).toMatchObject({ saved: true });
  });

  test("a visible owner keeps the database", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    two.show(false);
    two.show(true);
    await pass(6_000);
    expect(terms()).toBe(1);
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    one.show(false);
    two.show(false);
    two.show(true);
    await until(() => terms() === 2);
  });

  test("a hidden tab on a computer goes on syncing", async () => {
    const one = await tab();
    one.show(false);
    await pass(1_000);
    await one.client.edit(home, title("A title"));
    await until(() => edits()[0]?.state === "applied");
    expect(terms()).toBe(1);
  });

  test("a tab on a phone gives the database up when it is hidden", async () => {
    const one = await tab({ phone: true });
    one.show(false);
    await settled();
    expect(disk.accounts.get(account)?.held).toBe(false);
    await pass(6_000);
    expect(terms()).toBe(1);
    one.show(true);
    await until(() => terms() === 2);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
  });

  test("a save that was called before a phone is put away is stored first", async () => {
    const one = await tab({ phone: true });
    quiet();
    const isHeld = () => disk.accounts.get(account)?.held;
    const comesLate = () => {
      let isFirst = true;
      air.drops = (message) => {
        const isLate = isFirst && message.is === "asked" && message.ask.do === "edit";
        isFirst &&= !isLate;
        return isLate;
      };
    };
    comesLate();
    const saving = one.client.edit(home, title("Typed on the way"));
    one.show(false);
    await pass(1_500);
    expect(values()).toEqual(["Typed on the way"]);
    expect(await saving).toMatchObject({ saved: true });
    expect(isHeld()).toBe(false);
    one.show(true);
    await until(() => terms() === 2);
    comesLate();
    const onHide = () => void one.client.edit(home, title("Typed at the end", other));
    one.document.addEventListener("visibilitychange", onHide, { once: true });
    one.show(false);
    await pass(1_500);
    expect(values()).toEqual(["Typed on the way", "Typed at the end"]);
    expect(isHeld()).toBe(false);
  });

  test("a save that cannot be stored holds a phone for five seconds", async () => {
    settings.timed = false;
    const one = await tab({ phone: true });
    void one.client.edit(home, title("A title")).catch(() => {});
    one.show(false);
    await pass(4_500);
    expect(disk.accounts.get(account)?.held).toBe(true);
    await pass(1_000);
    expect(disk.accounts.get(account)?.held).toBe(false);
  });

  test("the next tab takes over from one that closes", async () => {
    const one = await tab();
    const two = await tab({ who: { account }, visible: false });
    one.client.close();
    await until(() => terms() === 2);
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    await expect(one.client.edit(home, title("A title"))).rejects.toThrow(/closed/);
  });

  test("a database that does not open yet is tried again", async () => {
    const one = await tab();
    disk.locked = 1;
    const two = await tab({ who: { account }, visible: false });
    one.client.close();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await pass(1_000);
    expect(terms()).toBe(1);
    await pass(5_000);
    expect(terms()).toBe(2);
    expect(said.mock.calls.map(([failure]) => String(failure))).toEqual([
      "Error: a file is locked",
    ]);
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
  });
});

describe("a full disk", () => {
  const open = async () => {
    await tab();
    quiet();
    await tabs[0]?.client.edit(home, title("A title"));
    tabs[0]?.client.close();
    await settled();
    disk.full = true;
    return tab({ who: { account } });
  };
  const full = { saved: false, why: "disk full" };

  test("leaves a database that opens for reading", async () => {
    const one = await open();
    const shown = watching(one, { ask: "record", library: home, record: item });
    const about = state(one);
    await until(() => shown.get() === "A title" && about.get()?.["diskFull"] === true);
    expect(await one.client.edit(home, title("Another title"))).toEqual(full);
    const two = await tab({ who: { account } });
    expect(await two.client.edit(home, title("Another title"))).toEqual(full);
  });

  test("is written again when it has room", async () => {
    const one = await open();
    const about = state(one);
    const { length } = server.of("commands");
    await pass(6_000);
    expect(terms()).toBe(1);
    expect(server.of("commands")).toHaveLength(length);
    expect(settings.retried).toBe(1);
    delete server.answers["commands"];
    disk.full = false;
    await until(() => about.get()?.["diskFull"] === false, 6_000);
    expect(terms()).toBe(2);
    await until(() => edits()[0]?.state === "applied", 1_000);
  });

  test("lets no two owners announce the same", async () => {
    await open();
    tabs[1]?.client.close();
    await settled();
    await tab({ who: { account } });
    await pass(6_000);
    disk.full = false;
    await pass(6_000);
    const owners = air.heard.flatMap((message) =>
      message.is === "owner" ? [[message.tab, message.at.term] as const] : [],
    );
    const whose = new Map(owners.map(([from, term]) => [term, from]));
    expect(new Set(owners.map(([from]) => from)).size).toBe(3);
    expect(owners.every(([from, term]) => whose.get(term) === from)).toBe(true);
  });

  test("does not keep an owner with a lower term from being heard", async () => {
    await open();
    const two = await tab({ who: { account }, visible: false });
    const three = await tab({ who: { account }, visible: false });
    const about = state(three);
    const random = vi.spyOn(Math, "random").mockReturnValue(0.9);
    tabs[1]?.client.close();
    await settled();
    two.connect(false);
    await until(() => about.get()?.["online"] === false);
    random.mockReturnValue(0.1);
    two.client.close();
    await until(() => about.get()["online"] === true);
  });

  test("stays with an owner that has the database open", async () => {
    const one = await tab();
    disk.full = true;
    expect(await one.client.edit(home, title("A title"))).toEqual(full);
    disk.shut = true;
    one.show(false);
    const two = await tab({ who: { account } });
    const shown = watching(two, { ask: "record", library: home, record: item });
    await until(() => shown.get() === null);
    expect(await two.client.edit(home, title("A title"))).toEqual(full);
    expect(await one.client.edit(home, title("A title"))).toEqual(full);
    disk.shut = false;
  });

  test("that keeps the database shut is the answer to each save until it has room", async () => {
    const one = await tab();
    const two = await tab({ who: { account }, visible: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.shut = true;
    one.client.close();
    await settled();
    const saving = two.client.edit(home, title("A title"));
    await pass(2_000);
    expect(await saving).toEqual(full);
    await expect(tab({ who: { account } })).rejects.toThrow("disk full");
    disk.shut = false;
    await pass(6_000);
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    expect(terms()).toBe(2);
  });

  test("that keeps the database shut is said in every tab, and ends with it", async () => {
    const one = await tab();
    const two = await tab({ who: { account }, visible: false });
    const about = state(two);
    await until(() => about.get()?.["diskFull"] === false);
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.shut = true;
    one.client.close();
    await until(() => about.get()?.["diskFull"] === true, 6_000);
    await pass(12_000);
    expect(about.get()?.["diskFull"]).toBe(true);
    disk.shut = false;
    await until(() => about.get()?.["diskFull"] === false, 6_000);
  });

  test("does not keep a login from the records", async () => {
    await open();
    const three = await tab({ who: { tokens: tokens(3) } });
    const shown = watching(three, { ask: "record", library: home, record: item });
    await until(() => shown.get() === "A title");
    await pass(1_000);
    expect(await three.client.login(tokens(4))).toBe("disk full");
  });
});

describe("a session", () => {
  test("is refreshed once for all lanes, and the new token is stored before its use", async () => {
    server.answers["libraries"] = ({ token }) =>
      token === bearer(1) && server.of("libraries").length > 1
        ? refusal(401)
        : new Response(JSON.stringify({ libraries: [{ id: home, kind: "personal" }] }));
    const stored: unknown[] = [];
    server.answers["commands"] = () => {
      stored.push(...rowsOf("select value from meta where key = 'session'"));
      return refusal(503);
    };
    const one = await tab();
    await until(() => server.of("libraries").length === 3);
    expect(server.of("refresh").map(({ body }) => body)).toEqual([
      { refreshToken: tokens(1).refreshToken },
    ]);
    expect(server.of("libraries")[2]?.token).toBe(bearer(2));
    await until(() => rowsOf("select 1 from library").length === 1);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length === 1);
    expect(server.of("commands")[0]?.token).toBe(bearer(2));
    expect(JSON.stringify(stored)).toContain(tokens(2).accessToken);
  });

  test("is refreshed once when two lanes hear of its end", async () => {
    const one = await tab();
    const [first, second, answer] = [1, 2, 3].map(() => Promise.withResolvers<Response>());
    server.answers["libraries"] = ({ token }) =>
      token === bearer(1) ? (first?.promise ?? refusal(503)) : refusal(503);
    server.answers["commands"] = ({ token }) =>
      token === bearer(1) ? (second?.promise ?? refusal(503)) : refusal(503);
    server.answers["refresh"] = () => answer?.promise ?? refusal(503);
    const { length } = server.of("libraries");
    one.connect(false);
    one.connect(true);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length === 1 && server.of("libraries").length > length);
    first?.resolve(refusal(401));
    await until(() => server.of("refresh").length === 1);
    second?.resolve(refusal(401));
    await pass(2_000);
    expect(server.of("commands")).toHaveLength(1);
    expect(server.of("refresh")).toHaveLength(1);
    answer?.resolve(new Response(JSON.stringify(tokens(2))));
    await until(() => server.of("commands").length === 2);
    expect(server.of("commands")[1]?.token).toBe(bearer(2));
    expect(server.of("refresh")).toHaveLength(1);
  });

  test("that was refreshed since the request left is not refreshed again", async () => {
    const one = await tab();
    await until(() => rowsOf("select 1 from library").length === 1);
    const held = Promise.withResolvers<Response>();
    server.answers["commands"] = ({ token }) =>
      token === bearer(1) ? held.promise : never({} as never);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length === 1);
    server.answers["libraries"] = ({ token }) =>
      token === bearer(1) ? refusal(401) : refusal(503);
    one.connect(false);
    one.connect(true);
    await until(() => server.of("refresh").length === 1);
    await settled();
    held.resolve(refusal(401));
    await until(() => server.of("commands").length === 2);
    expect(server.of("commands").map(({ token }) => token)).toEqual([bearer(1), bearer(2)]);
    expect(server.of("refresh")).toHaveLength(1);
  });

  test.each([401, 409])(
    "ends when the refresh gets %d, and edits are still saved",
    async (status) => {
      server.answers["commands"] = () => refusal(401);
      server.answers["refresh"] = () => refusal(status);
      const one = await tab();
      const shown = state(one);
      await one.client.edit(home, title("A title"));
      await until(() => shown.get()?.["session"] === "ended");
      const { length } = server.asked;
      expect(await one.client.edit(home, title("Another title", other))).toMatchObject({
        saved: true,
      });
      await pass(120_000);
      expect(server.asked).toHaveLength(length);
      expect(values()).toHaveLength(2);
      delete server.answers["commands"];
      const two = await tab({ who: { tokens: tokens(7) } });
      await until(() => edits().every(({ state }) => state === "applied"));
      expect(server.of("commands").at(-1)?.token).toBe(bearer(7));
      expect(two.words).toContainEqual(expect.objectContaining({ is: "ready", stored: true }));
    },
  );

  test("survives a server that is down during the refresh", async () => {
    server.answers["commands"] = ({ token }) =>
      token === bearer(1) ? refusal(401) : never({} as never);
    let tries = 0;
    server.answers["refresh"] = () =>
      ++tries < 3 ? refusal(503) : new Response(JSON.stringify(tokens(2)));
    const one = await tab();
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").some(({ token }) => token === bearer(2)), 20_000);
    expect(server.of("refresh")).toHaveLength(3);
    expect(server.of("commands").filter(({ token }) => token === bearer(1))).toHaveLength(1);
  });

  test("of an older login does not take the place of a newer one", async () => {
    await tab({ who: { tokens: { ...tokens(5), accessTokenExpiresIn: 900 } } });
    await tab({ who: { tokens: tokens(4) } });
    const [row] = rowsOf<{ value: string }>("select value from meta where key = 'session'");
    expect(JSON.parse(row?.value ?? "").access).toBe(tokens(5).accessToken);
  });
});

describe("a login in an open client", () => {
  test.each([true, false])("sends what waited, with the box %s", async (remember) => {
    server.answers["commands"] = ({ token }) =>
      token === bearer(7) ? fetch(`${origin}/applied`) : refusal(401);
    server.answers["applied"] = () => refusal(503);
    server.answers["refresh"] = () => refusal(401);
    const one = await tab({ who: { tokens: tokens(1, remember) } });
    const shown = state(one);
    await one.client.edit(home, title("A title"));
    await until(() => shown.get()?.["session"] === "ended");
    expect(shown.get()?.["waiting"]).toBe(1);
    expect(await one.client.login(tokens(7, remember))).toBe("done");
    await until(() => server.of("commands").at(-1)?.token === bearer(7));
    expect(shown.get()).toMatchObject({ session: "live", waiting: 1 });
    delete server.answers["commands"];
    await until(() => shown.get()?.["waiting"] === 0, 20_000);
    expect(shown.get()?.["saved"]).toBe(true);
  });

  test("of another account is refused", async () => {
    server.answers["refresh"] = () => refusal(401);
    server.answers["commands"] = () => refusal(401);
    const one = await tab();
    const shown = state(one);
    await one.client.edit(home, title("A title"));
    await until(() => shown.get()?.["session"] === "ended");
    server.answers["libraries"] = () =>
      Response.json({
        libraries: [{ id: "0d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b99", kind: "personal" }],
      });
    expect(await one.client.login(tokens(7))).toBe("another account");
    server.answers["libraries"] = () => refusal(503);
    await expect(one.client.login(tokens(7))).rejects.toThrow(/list/);
    await pass(2_000);
    expect(shown.get()).toMatchObject({ session: "ended", waiting: 1 });
    expect(server.of("commands").every(({ token }) => token === bearer(1))).toBe(true);
  });
});

describe("a refresh", () => {
  const refreshing = async (setup = {}) => {
    server.answers["commands"] = ({ token }) =>
      token === bearer(1) ? refusal(401) : never({} as never);
    const answer = Promise.withResolvers<Response>();
    server.answers["refresh"] = () => answer.promise;
    const one = await tab(setup);
    const two = await tab({ who: { account }, ...setup, visible: false });
    server.answers["libraries"] = never;
    one.connect(false);
    one.connect(true);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("refresh").length === 1);
    return { one, two, answer };
  };
  const held = () => disk.accounts.get(account)?.held;

  test.each([false, true])(
    "that is on its way when the database is given up is stored first, on a phone %s",
    async (phone) => {
      const { one, two, answer } = await refreshing({ phone });
      const { length } = server.asked;
      const [list] = server.of("libraries").slice(-1);
      expect(list?.signal?.aborted).toBe(false);
      one.show(false);
      if (!phone) {
        two.show(true);
      }
      await settled();
      expect(list?.signal?.aborted).toBe(true);
      one.connect(false);
      one.connect(true);
      await pass(4_000);
      expect(terms()).toBe(1);
      expect(held()).toBe(true);
      expect(server.asked).toHaveLength(length);
      answer.resolve(Response.json(tokens(2)));
      await settled();
      two.show(true);
      await until(() => terms() === 2);
      await until(() => server.of("commands").at(-1)?.token === bearer(2));
      expect(server.of("refresh")).toHaveLength(1);
    },
  );

  test("without an answer holds the database for five seconds", async () => {
    const { one, two } = await refreshing();
    one.show(false);
    two.show(true);
    await pass(4_500);
    expect(terms()).toBe(1);
    await pass(1_000);
    expect(terms()).toBe(2);
  });

  test("that fails while the database is given up is not repeated", async () => {
    const { one, two, answer } = await refreshing();
    one.show(false);
    two.show(true);
    answer.resolve(refusal(503));
    await until(() => terms() === 2, 1_000);
  });

  test("goes on after the database could not be read", async () => {
    const one = await tab();
    await until(() => rowsOf("select id from library").length > 0);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    server.answers["commands"] = () => refusal(401);
    server.answers["refresh"] = () => {
      delete server.answers["commands"];
      disk.meets = () => {
        throw new Error("a read failed");
      };
      return Response.json(tokens(2));
    };
    await one.client.edit(home, title("A title"));
    await until(() => server.of("refresh").length > 0);
    await pass(2_000);
    expect(said).toHaveBeenCalled();
    disk.meets = () => {};
    await until(() => edits()[0]?.state === "applied", 61_000);
    expect(server.of("commands").at(-1)?.token).toBe(bearer(2));
  });

  test("without an answer is repeated after 30 seconds", async () => {
    server.answers["commands"] = ({ token }) =>
      token === bearer(1) ? refusal(401) : never({} as never);
    server.answers["refresh"] = (asked) =>
      server.of("refresh").length === 1 ? never(asked) : Response.json(tokens(2));
    const one = await tab();
    await one.client.edit(home, title("A title"));
    await pass(29_000);
    expect(server.of("refresh")).toHaveLength(1);
    await until(() => server.of("commands").at(-1)?.token === bearer(2), 5_000);
  });

  test("and a login do not wait for a first list without an end", async () => {
    server.answers["libraries"] = never;
    const from = Date.now();
    await expect(
      (async () => {
        const opening = tab().catch((failure) => failure);
        await pass(31_000);
        throw await opening;
      })(),
    ).rejects.toThrow(/list/);
    expect(Date.now() - from).toBeLessThan(45_000);
  });
});

describe("an order to delete", () => {
  test.each(["commands", "refresh"])(
    "in the answer to %s deletes the copy in all tabs",
    async (route) => {
      server.answers["commands"] = () =>
        refusal(401, route === "commands" ? "delete_copy" : undefined);
      server.answers["refresh"] = () => refusal(401, "delete_copy");
      const one = await tab();
      const two = await tab({ who: { account } });
      const shown = state(two);
      await until(() => shown.get() !== undefined);
      await one.client.edit(home, title("A title"));
      await until(() => disk.erased.length === 1);
      await until(() => shown.get()?.["session"] === "deleted");
      expect(await two.client.edit(home, title("Late"))).toEqual({
        saved: false,
        why: "deleted by order",
      });
      await pass(6_000);
      expect(disk.accounts.size).toBe(0);
    },
  );
});

describe("a sign-out", () => {
  test("asks about an edit that the user did not accept, and deletes nothing", async () => {
    const one = await tab();
    quiet();
    const accepted = await one.client.losses();
    await one.client.edit(home, title("A title"));
    const { edits: left } = (await one.client.signOut(accepted)) as Losses;
    expect(left).toHaveLength(1);
    expect(disk.erased).toEqual([]);
    expect(await one.client.edit(home, title("Another title"))).toMatchObject({ saved: true });
  });

  test("ends the session at the server and deletes the copy in all tabs", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    quiet();
    const shown = state(one);
    await two.client.edit(home, title("A title"));
    const left = watching(two, { ask: "record", library: home, record: item });
    await until(() => left.get() === "A title");
    expect(await two.client.signOut(await two.client.losses())).toBe("done");
    expect(server.of("logout").map(({ body }) => body)).toEqual([
      { refreshToken: tokens(1).refreshToken },
    ]);
    expect(disk.erased).toEqual([account]);
    await until(() => shown.get()?.["session"] === "none");
    for (const each of [one, two]) {
      expect(await each.client.edit(home, title("Late"))).toEqual({
        saved: false,
        why: "signing out",
      });
    }
    await pass(6_000);
    expect(disk.accounts.size).toBe(0);
  });

  test("works without the server, and refuses edits while it goes on", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    const answer = Promise.withResolvers<Response>();
    server.answers["logout"] = () => answer.promise;
    const leaving = one.client.signOut(clean);
    await settled();
    expect(await one.client.edit(home, title("Late"))).toEqual({
      saved: false,
      why: "signing out",
    });
    expect(disk.erased).toEqual([]);
    one.show(false);
    two.show(false);
    two.show(true);
    await settled();
    expect(terms()).toBe(1);
    expect(disk.accounts.get(account)?.held).toBe(true);
    answer.reject(new Error("no network"));
    expect(await leaving).toBe("done");
    expect(disk.erased).toEqual([account]);
  });

  test("that was cut short goes on when the database opens again", async () => {
    await tab();
    disk.accounts.get(account)?.driver.exec("insert into meta(key, value) values('erase', 1)");
    tabs[0]?.client.close();
    await settled();
    expect(disk.accounts.size).toBe(1);
    await expect(tab({ who: { account } })).rejects.toThrow();
    expect(disk.erased).toEqual([account]);
    expect(disk.accounts.size).toBe(0);
  });

  test("that was cut short ends before a new login gets its database", async () => {
    await tab();
    quiet();
    await tabs[0]?.client.edit(home, title("Old"));
    disk.accounts.get(account)?.driver.exec("insert into meta(key, value) values('erase', 1)");
    tabs[0]?.client.close();
    await settled();
    const two = await tab({ who: { tokens: tokens(3) } });
    expect(disk.erased).toEqual([account]);
    expect(values()).toEqual([]);
    await until(() => rowsOf("select 1 from library").length === 1);
    expect(await two.client.edit(home, title("New"))).toMatchObject({ saved: true });
  });

  test("that cannot delete the copy tries again every five seconds", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    disk.stays = 3;
    const leaving = one.client.signOut(clean);
    await settled();
    await pass(9_000);
    expect(disk.erased).toEqual([]);
    expect(disk.stays).toBe(1);
    expect(said).toHaveBeenCalledTimes(2);
    await pass(6_000);
    expect(disk.erased).toEqual([account]);
    expect(await leaving).toBe("done");
  });

  test("deletes the copy when the tokens of its session cannot be read", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    let isBroken = false;
    disk.meets = (sql) => {
      if (isBroken) {
        throw new Error("a read failed");
      }
      isBroken = sql.startsWith("insert into meta") && sql.includes("'erase'");
    };
    const leaving = one.client.signOut(clean);
    await pass(1_000);
    expect(disk.erased).toEqual([account]);
    expect(await leaving).toBe("done");
    expect(said).toHaveBeenCalledTimes(1);
  });

  test("leaves nothing that a later start opens", async () => {
    await expect(tab({ who: { account } })).rejects.toThrow();
    expect(disk.accounts.size).toBe(0);
  });

  test("keeps an edit that is repeated after it out of the next database", async () => {
    const one = await tab();
    quiet();
    const from = tabId(one);
    air.drops = (message) =>
      (message.is === "asked" && message.ask.do === "edit") || message.is === "gone";
    const late = one.client.edit(home, title("Late"));
    await settled();
    await disk.module.erase(account).catch(() => {});
    one.send({ do: "close" });
    await settled();
    await disk.module.erase(account);
    const two = await tab({ who: { tokens: tokens(8) } });
    await until(() => rowsOf("select 1 from library").length === 1);
    air.drops = () => false;
    await pass(2_000);
    expect(await late).toEqual({ saved: false, why: "another copy" });
    expect(air.heard.some((message) => message.is === "asked" && message.tab === from)).toBe(true);
    expect(values()).toEqual([]);
    expect(await two.client.edit(home, title("New"))).toMatchObject({ saved: true });
  });
});

describe("the texts of the tabs at a sign-out", () => {
  const guest = (n: number) => ({ who: { tokens: tokens(n, false) } });
  const texts = (tab: Tab, n: number) => {
    const page = pageWith(tab);
    for (let text = 1; text <= n; text += 1) {
      page.type(`too long ${text}`);
    }
    return page;
  };
  const unanswered = () => new Promise<void>(() => {});
  const openIn = ({ texts }: Parting) =>
    Object.fromEntries(Object.entries(texts).map(([tab, held]) => [tab, held?.open ?? "silent"]));
  const heard = async <T>(asking: Promise<T>, ms = 0): Promise<T> => {
    let answer: { readonly value: T } | undefined;
    void asking.then((value) => {
      answer = { value };
    });
    await until(() => answer !== undefined, ms);
    return (answer as { readonly value: T }).value;
  };
  const isAsking = async (asking: Promise<unknown>, ms: number) => {
    let isOver = false;
    void asking.then(() => {
      isOver = true;
    });
    await pass(ms);
    return !isOver;
  };

  test("are counted after each tab has saved what it can, and nobody waits", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    const three = await tab({ who: { account } });
    quiet();
    texts(one, 4);
    texts(two, 1).save = async () => {
      await two.client.edit(home, title("Typed in another tab"));
    };
    texts(three, 2);
    const losses = await heard(one.client.losses());
    expect(losses.tab).toBe(one.id);
    expect(openIn(losses)).toEqual({ [one.id]: 4, [two.id]: 1, [three.id]: 2 });
    expect(losses.edits).toHaveLength(1);
  });

  test("a tab that does not answer in two seconds may hold text", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    texts(two, 0).save = unanswered;
    const asking = one.client.losses();
    expect(await isAsking(asking, 1_500)).toBe(true);
    expect(openIn(await heard(asking, 1_000))).toEqual({ [one.id]: 0, [two.id]: "silent" });
  });

  test("a tab that was closed is not waited for", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    texts(two, 1);
    two.client.close();
    await settled();
    expect(openIn(await heard(one.client.losses()))).toEqual({ [one.id]: 0 });
  });

  test.each([
    ["with", { who: { account } }],
    ["without", { who: { tokens: tokens(2, false) } }],
  ])("a tab %s the box that is closed during the question holds nothing", async (_, setup) => {
    const one = await tab();
    const two = await tab(setup);
    texts(two, 1).save = unanswered;
    const asking = one.client.losses();
    expect(await isAsking(asking, 500)).toBe(true);
    two.client.close();
    expect(openIn(await heard(asking, 2_000))).toEqual({ [one.id]: 0 });
  });

  test("a tab that opens during the count does not answer for a silent one", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    texts(two, 0).save = unanswered;
    const request = navigator.locks.request.bind(navigator.locks) as (
      ...given: unknown[]
    ) => Promise<unknown>;
    const counted = Promise.withResolvers<void>();
    vi.spyOn(navigator.locks, "request").mockImplementation((async (...given: unknown[]) => {
      if (String(given[0]).startsWith("page ")) {
        await counted.promise;
      }
      return request(...given);
    }) as typeof navigator.locks.request);
    const three = await tab({ who: { account } });
    texts(three, 0);
    const asking = one.client.losses();
    expect(await isAsking(asking, 1_500)).toBe(true);
    expect(openIn(await heard(asking, 1_000))).toMatchObject({ [two.id]: "silent" });
    counted.resolve();
  });

  test("a text that came after the question is asked about, and nothing is deleted", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    const first = await heard(one.client.losses());
    texts(two, 1);
    const again = (await heard(one.client.signOut(first))) as Parting;
    expect(openIn(again)).toEqual({ [one.id]: 0, [two.id]: 1 });
    expect(disk.erased).toEqual([]);
    expect(await heard(one.client.signOut(again))).toBe("done");
    expect(disk.erased).toEqual([account]);
  });

  test("a tab that falls silent after the question is asked about", async () => {
    const one = await tab();
    const two = await tab({ who: { account } });
    const page = texts(two, 0);
    const first = await heard(one.client.losses());
    page.save = unanswered;
    const again = (await heard(one.client.signOut(first), 3_000)) as Parting;
    expect(openIn(again)).toMatchObject({ [two.id]: "silent" });
    expect(disk.erased).toEqual([]);
  });

  test("are counted in the tabs without the box, which share no owner", async () => {
    const one = await tab(guest(1));
    const two = await tab(guest(2));
    quiet();
    texts(one, 4);
    texts(two, 2).save = async () => {
      await two.client.edit(home, title("Typed without the box"));
    };
    const losses = await heard(one.client.losses());
    expect(openIn(losses)).toEqual({ [one.id]: 4, [two.id]: 2 });
    expect(Object.values(losses.others)).toMatchObject([{ edits: [expect.any(String)] }]);
  });

  test("a tab without the box whose page does not answer may hold text", async () => {
    const one = await tab(guest(1));
    const two = await tab(guest(2));
    texts(two, 0).save = unanswered;
    const asking = one.client.losses();
    expect(await isAsking(asking, 500)).toBe(true);
    expect(openIn(await heard(asking, 2_000))).toMatchObject({ [two.id]: "silent" });
  });

  test("a tab without the box that does not answer at all may hold text", async () => {
    const one = await tab(guest(1));
    const asleep = Promise.withResolvers<void>();
    void navigator.locks.request(`xotero:${account}:asleep`, () => asleep.promise);
    await settled();
    const losses = await heard(one.client.losses(), 3_000);
    asleep.resolve();
    expect(openIn(losses)).toMatchObject({ asleep: "silent" });
  });
});

describe("without the box", () => {
  const who = { tokens: tokens(1, false) };

  test("nothing is stored, and a save waits for the server", async () => {
    const one = await tab({ who });
    const shown = state(one);
    const held = Promise.withResolvers<void>();
    server.answers["commands"] = async (asked) => {
      await held.promise;
      delete server.answers["commands"];
      return fetch(`${origin}/commands`, { body: JSON.stringify(asked.body) });
    };
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    await until(() => shown.get()?.["waiting"] === 1);
    expect(shown.get()).toMatchObject({ stored: false, saved: false });
    held.resolve();
    await until(() => shown.get()?.["saved"] === true);
    expect(disk.accounts.size).toBe(0);
    expect(disk.inMemory).toBe(1);
  });

  test("the state is not saved from the call of a save on", async () => {
    const one = await tab({ who });
    quiet();
    const shown = watching(one, { ask: "state" }) as {
      get(): Record<string, unknown>;
      seen: unknown[];
    };
    await until(() => shown.get()?.["saved"] === true);
    const saving = one.client.edit(home, title("A title"));
    expect(shown.get()["saved"]).toBe(false);
    await saving;
    expect(shown.get()["saved"]).toBe(false);
    await settled();
    expect(shown.get()).toMatchObject({ saved: false, waiting: 1 });
    const { length } = shown.seen;
    delete server.answers["commands"];
    one.connect(false);
    one.connect(true);
    await pass(2_000);
    expect(shown.seen.length).toBeGreaterThan(length);
  });

  test("the state is saved again after a save that the owner refused", async () => {
    const one = await tab({ who });
    const shown = state(one);
    await until(() => shown.get()?.["saved"] === true);
    const saving = one.client.edit(home, title(""));
    expect(shown.get()["saved"]).toBe(false);
    expect(await saving).toMatchObject({ saved: false, why: "broken" });
    await until(() => shown.get()["saved"] === true, 500);
    const attaching = one.client.attach(home, item, { version: null } as never, new File([], "a"));
    expect(shown.get()["saved"]).toBe(false);
    expect(await attaching).toEqual({ saved: false, why: "empty" });
    await until(() => shown.get()["saved"] === true, 500);
  });

  test("a hidden tab on a phone keeps its database", async () => {
    const one = await tab({ who, phone: true });
    quiet();
    await one.client.edit(home, title("A title"));
    one.show(false);
    await pass(6_000);
    one.show(true);
    const shown = watching(one, { ask: "record", library: home, record: item });
    await until(() => shown.get() === "A title");
    expect(disk.inMemory).toBe(1);
  });

  test("each tab has its own database, and a sign-out reaches them all", async () => {
    const one = await tab({ who });
    const two = await tab({ who: { tokens: tokens(2, false) } });
    quiet();
    expect(disk.inMemory).toBe(2);
    await one.client.edit(home, title("A title"));
    const shown = watching(two, { ask: "record", library: home, record: item });
    const session = state(two);
    await pass(6_000);
    expect(shown.get()).toBe(null);
    expect(await one.client.signOut(await one.client.losses())).toBe("done");
    await until(() => session.get()?.["session"] === "none");
    expect(server.of("logout")).toHaveLength(2);
    expect(await two.client.edit(home, title("Late"))).toEqual({
      saved: false,
      why: "signing out",
    });
  });
});

describe("two builds", () => {
  test("a newer tab takes the database from a visible older one, which then cannot write", async () => {
    const one = await tab({ build: { name: "old", began: 1 } });
    const two = await tab({ who: { account } });
    expect(terms()).toBe(2);
    expect(one.words).toContainEqual({ is: "old" });
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
    expect(await one.client.edit(home, title("Late"))).toEqual({
      saved: false,
      why: "another build",
    });
  });

  test("a save that the older one stored is never answered as not saved", async () => {
    const one = await tab({ build: { name: "old", began: 1 } });
    quiet();
    air.drops = (message) => message.is === "answered" && Object(message.reply).saved === true;
    const stored = one.client.edit(home, title("A title"));
    await until(() => values().length === 1);
    await tab({ who: { account } });
    expect(one.words).toContainEqual({ is: "old" });
    air.drops = () => false;
    await pass(2_000);
    expect(await stored).toMatchObject({ saved: true, fates: [{ fate: "saved" }] });
    expect(await one.client.edit(home, title("Late"))).toEqual({
      saved: false,
      why: "another build",
    });
    expect(values()).toEqual(["A title"]);
  });

  test("a save of the older one that nobody stored is answered as not saved", async () => {
    const one = await tab({ build: { name: "old", began: 1 } });
    air.drops = (message) => message.is === "asked" && message.ask.do === "edit";
    const lost = one.client.edit(home, title("A title"));
    await settled();
    await tab({ who: { account } });
    air.drops = () => false;
    await pass(2_000);
    expect(await lost).toEqual({ saved: false, why: "another build" });
    expect(values()).toEqual([]);
    const { length } = air.heard;
    await expect(one.client.losses()).rejects.toThrow("another build");
    await pass(2_000);
    expect(air.heard.slice(length).filter(({ is }) => is === "asked")).toEqual([]);
  });

  test("an older tab gets no answer from a newer owner, and does not take over", async () => {
    const one = await tab();
    await expect(tab({ who: { account }, build: { name: "old", began: 1 } })).rejects.toMatchObject(
      { why: "another build" },
    );
    await pass(6_000);
    expect(terms()).toBe(1);
    expect(await one.client.edit(home, title("A title"))).toMatchObject({ saved: true });
  });

  test("a database of a newer schema is left alone", async () => {
    await tab();
    tabs[0]?.client.close();
    await settled();
    disk.newer = true;
    await expect(tab({ who: { account } })).rejects.toMatchObject({ why: "another build" });
    expect(disk.accounts.get(account)?.held).toBe(false);
  });

  test("what was put aside is tried again by a new build only", async () => {
    await tab();
    expect(settings.retried).toBe(1);
    tabs[0]?.client.close();
    await settled();
    await tab({ who: { account } });
    expect(settings.retried).toBe(1);
    expect(terms()).toBe(2);
  });
});

describe("the lanes", () => {
  test("stop at a client that is too old", async () => {
    const one = await tab();
    const shown = state(one);
    server.answers["commands"] = () => refusal(426, "client_too_old");
    await one.client.edit(home, title("A title"));
    await until(() => shown.get()?.["tooOld"] === true);
    const { length } = server.asked;
    await pass(120_000);
    expect(server.asked).toHaveLength(length);
    expect(edits()).toMatchObject([{ state: "waiting" }]);
  });

  test("ask for the libraries when an answer calls for it", async () => {
    const one = await tab();
    const { length } = server.of("libraries");
    server.answers["commands"] = () => refusal(409, "epoch_changed");
    await one.client.edit(home, title("A title"));
    await until(() => server.of("libraries").length > length);
  });

  test("wait after a failure, and not after the network is back", async () => {
    const one = await tab();
    const shown = state(one);
    await until(() => shown.get() !== undefined);
    server.answers["commands"] = () => refusal(503);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length === 1);
    await pass(500);
    expect(server.of("commands")).toHaveLength(1);
    one.connect(false);
    await until(() => shown.get()?.["online"] === false, 500);
    delete server.answers["commands"];
    one.connect(true);
    await settled();
    expect(server.of("commands")).toHaveLength(2);
    expect(edits()).toMatchObject([{ state: "applied" }]);
  });

  test("go on after a lane throws", async () => {
    const one = await tab();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    server.answers["commands"] = () =>
      new Response(JSON.stringify({ outcomes: null }), { status: 200 });
    await one.client.edit(home, title("A title"));
    await until(() => said.mock.calls.length > 0);
    delete server.answers["commands"];
    await until(() => edits()[0]?.state === "applied", 70_000);
  });

  test("go on after the database could not be read", async () => {
    const one = await tab();
    await until(() => rowsOf("select id from library").length > 0);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    server.answers["commands"] = () => refusal(503);
    await one.client.edit(home, title("A title"));
    await until(() => server.of("commands").length > 0);
    disk.meets = () => {
      throw new Error("a read failed");
    };
    await pass(3_000);
    expect(said).toHaveBeenCalled();
    disk.meets = () => {};
    delete server.answers["commands"];
    await until(() => edits()[0]?.state === "applied", 61_000);
  });

  test("leave the database free while a dead copy goes in slices", async () => {
    let more = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + more);
    settings.slow = (records) => {
      more += records * 3;
    };
    settings.sweeps = 5;
    const one = await tab();
    const saving = one.client.edit(home, title("A title"));
    await pass(2_000);
    expect(await saving).toMatchObject({ saved: true });
    expect(settings.slices).toEqual([100, 50, 25, 25, 25]);
  });
});
