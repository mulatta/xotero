import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connect, online } from "../../test/online.ts";
import { groupId } from "../../test/rows.ts";
import { account, openTab, pass, refusal, reset, type Tab, until } from "../../test/tabs.ts";
import type { Group, GroupId, UserId } from "../api/generated.ts";
import type { GroupAsk, GroupDone } from "./owner.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const group = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;
const user = "9c4e7a02-6d1b-4f58-a3e9-0b7d5c2f8e14" as UserId;
const done = () => new Response(null, { status: 204 });
let one: Tab;
let asked: { method: string; path: string; match: string | null; body: unknown; token: string }[];
let answers: (() => Response | Promise<Response>)[];
let version: number;
let slow: number;

beforeEach(async () => {
  reset();
  connect();
  asked = [];
  answers = [];
  version = 3;
  slow = 0;
  const others = globalThis.fetch as (address: URL, init: RequestInit) => Promise<Response>;
  vi.stubGlobal("fetch", async (address: URL, init: RequestInit) => {
    const { pathname } = new URL(address);
    const { method = "GET", body } = init;
    if (pathname === "/v1/groups" && method === "GET") {
      const listed: Group[] = await (await others(address, init)).json();
      await new Promise((resolve) => setTimeout(resolve, slow));
      return Response.json(listed.map((each) => ({ ...each, version })));
    }
    if (!pathname.startsWith("/v1/groups")) {
      return others(address, init);
    }
    const headers = new Headers(init.headers);
    asked.push({
      method,
      path: pathname,
      match: headers.get("If-Match"),
      body: typeof body === "string" ? JSON.parse(body) : null,
      token: headers.get("Authorization") ?? "",
    });
    return (answers.shift() ?? done)();
  });
  one = await openTab();
  const libraries = one.client.watch({ ask: "libraries" });
  libraries.subscribe(() => {});
  await until(() => libraries.get()?.some(({ team }) => team !== null) === true);
});
afterEach(async () => {
  one.client.close();
  await pass(5_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ask = async (change: GroupAsk, tab: Tab = one): Promise<GroupDone> => {
  let found: GroupDone | undefined;
  void tab.client.group(change).then((answer) => {
    found = answer;
  });
  await until(() => found !== undefined, 120_000);
  return found as GroupDone;
};
const rename: GroupAsk = { do: "change", group, version: 3, change: { name: "Rivers" } };
const sent = () => asked.map(({ token: _, ...rest }) => rest);

describe("a change of a group", () => {
  test("goes to its route with the version that the user saw", async () => {
    const created = () => Response.json({ groupID: group, libraryID: groupId }, { status: 201 });
    answers = [created, created];
    const rules = { libraryEditing: "admins", fileEditing: "none" } as const;
    const all: GroupAsk[] = [
      { do: "create", name: "Rivers" },
      { do: "create", name: "Rivers" },
      { do: "change", group, version: 3, change: { description: "What flows", ...rules } },
      { do: "member", group, version: 4, user, role: "admin" },
      { do: "remove", group, version: 5, user },
      { do: "hand over", group, version: 6, user },
      { do: "delete", group, version: 7 },
    ];
    const made = [];
    for (const each of all) {
      made.push(await ask(each));
    }
    expect(made).toEqual(
      [groupId, groupId, null, null, null, null, null].map((made) => ({ done: true, made })),
    );
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    const body = { groupID: expect.stringMatching(uuid), name: "Rivers" };
    const [first, second] = asked
      .slice(0, 2)
      .map((each) => (each.body as { groupID?: string }).groupID);
    expect(first).not.toBe(second);
    expect(sent()).toEqual([
      { method: "POST", path: "/v1/groups", match: null, body },
      { method: "POST", path: "/v1/groups", match: null, body },
      {
        method: "PATCH",
        path: `/v1/groups/${group}`,
        match: '"3"',
        body: { description: "What flows", ...rules },
      },
      {
        method: "PUT",
        path: `/v1/groups/${group}/members/${user}`,
        match: '"4"',
        body: { role: "admin" },
      },
      {
        method: "DELETE",
        path: `/v1/groups/${group}/members/${user}`,
        match: '"5"',
        body: null,
      },
      {
        method: "POST",
        path: `/v1/groups/${group}/owner`,
        match: '"6"',
        body: { ownerUserID: user },
      },
      { method: "DELETE", path: `/v1/groups/${group}`, match: '"7"', body: null },
    ]);
  });

  test("tells each refusal of the server from the others", async () => {
    const refusals: [number, string][] = [
      [403, "denied"],
      [412, "changed"],
      [404, "unknown"],
      [409, "conflict"],
      [400, "invalid"],
      [413, "invalid"],
      [428, "invalid"],
      [507, "too large"],
      [500, "failed"],
      [503, "failed"],
    ];
    answers = refusals.map(
      ([status]) =>
        () =>
          refusal(status, status === 403 ? "denied" : undefined),
    );
    const why = [];
    for (const _ of refusals) {
      why.push(await ask(rename));
    }
    expect(why).toEqual(refusals.map(([, why]) => ({ done: false, why })));
  });

  test("stops the client when the server finds it too old", async () => {
    const state = one.client.watch({ ask: "state" });
    state.subscribe(() => {});
    answers = [() => refusal(426, "client_too_old")];
    const done = await ask(rename);
    expect([done, state.get()?.tooOld]).toEqual([{ done: false, why: "too old" }, true]);
  });

  test("says when the server was not reached, and sends nothing later", async () => {
    answers = [
      () => {
        throw new TypeError("no network");
      },
    ];
    expect(await ask(rename)).toEqual({ done: false, why: "not reached" });
    await pass(120_000);
    expect(asked).toHaveLength(1);
  });

  test("goes on after the session was refreshed, and says when it has ended", async () => {
    const before = `Bearer ${online.session(1).current.accessToken}`;
    answers = [() => refusal(401)];
    expect(await ask(rename)).toEqual({ done: true, made: null });
    expect(asked.map(({ token }) => token === before)).toEqual([true, false]);
    online.session(1).state = "ended";
    answers = [() => refusal(401), () => refusal(401)];
    expect(await ask(rename)).toEqual({ done: false, why: "signed out" });
  });

  test("asks for the list of the libraries after an answer, a refusal and no answer", async () => {
    const lost = () => {
      throw new TypeError("the connection broke");
    };
    for (const answer of [done, () => refusal(403, "denied"), lost]) {
      await pass(2_000);
      const before = online.asked.filter((path) => path === "/v1/libraries").length;
      answers = [answer];
      await ask(rename);
      await pass(2_000);
      const after = online.asked.filter((path) => path === "/v1/libraries").length;
      expect(after).toBe(before + 1);
    }
  });

  test("answers when this device has the group as the change left it", async () => {
    const libraries = one.client.watch({ ask: "libraries" });
    libraries.subscribe(() => {});
    const shown = () => libraries.get()?.find(({ team }) => team !== null)?.team?.version;
    await until(() => shown() === 3);
    const after = (next: number, status?: number) => () => {
      version = next;
      return status === undefined ? done() : refusal(status);
    };
    answers = [after(4), after(5, 412)];
    slow = 1_000;
    expect(await ask(rename)).toEqual({ done: true, made: null });
    await pass(100);
    expect(shown()).toBe(4);
    expect(await ask(rename)).toEqual({ done: false, why: "changed" });
    await pass(100);
    expect(shown()).toBe(5);
  });

  test("answers after a while when the list does not come", async () => {
    answers = [
      () => {
        online.isDown = (path) => path === "/v1/libraries";
        return done();
      },
    ];
    expect(await ask(rename)).toEqual({ done: true, made: null });
  });

  test("is sent once, also when another tab takes the database before the answer", async () => {
    const answer = Promise.withResolvers<Response>();
    answers = [() => answer.promise];
    let found: GroupDone | undefined;
    void one.client.group(rename).then((given) => {
      found = given;
    });
    await until(() => asked.length === 1);
    await pass(5_000);
    expect(asked).toHaveLength(1);
    one.show(false);
    const two = await openTab({ who: { account } });
    await until(() => found !== undefined, 60_000);
    expect(found).toEqual({ done: false, why: "unanswered" });
    answer.resolve(done());
    await pass(5_000);
    expect(asked).toHaveLength(1);
    two.client.close();
  });
});
