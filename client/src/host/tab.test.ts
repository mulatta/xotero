import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { home, settings, skew } from "../../test/canned.ts";
import {
  account,
  air,
  disk,
  never,
  openTab,
  origin,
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
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Draft, Many } from "../core/command.ts";
import type { Losses } from "../core/session.ts";
import type { ListQuestion, Question } from "../core/read.ts";

vi.mock("../core/log.ts", async () => (await import("../../test/canned.ts")).log);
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
  await settled();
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
    const saved = await one.client.edit(home, title("A title"));
    expect(saved).toMatchObject({ saved: true, fates: [{ fate: "saved" }] });
    expect(values()).toEqual(["A title"]);
    await until(() => edits()[0]?.state === "applied");
    expect(server.of("commands")).toHaveLength(1);
  });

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

  test("that waits for the time of the server fails when its tab closes", async () => {
    settings.timed = false;
    const one = await tab();
    const saving = one.client.edit(home, title("A title")).catch(String);
    await settled();
    one.client.close();
    expect(await saving).toMatch(/closed/);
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
    await pass(1_000);
    expect(terms()).toBe(1);
    await pass(5_000);
    expect(terms()).toBe(2);
    expect(await two.client.edit(home, title("A title"))).toMatchObject({ saved: true });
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
      await until(() => shown.get()?.["session"] === "none");
      expect(await two.client.edit(home, title("Late"))).toEqual({
        saved: false,
        why: "signing out",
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
    const leaving = one.client.signOut({ edits: [], files: [] });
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
