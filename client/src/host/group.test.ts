import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connect, online } from "../../test/online.ts";
import { groupId } from "../../test/rows.ts";
import { alice } from "../../test/server.ts";
import { account, disk, openTab, pass, refusal, reset, type Tab, until } from "../../test/tabs.ts";
import type { Group, GroupId, Member, UserId } from "../api/generated.ts";
import type { Creation } from "../core/copy.ts";
import type { GroupAsk, GroupDone } from "./owner.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const group = "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId;
const other = "c4d8e1f6-5a2b-4c97-8d30-1f6b9e7a2c54" as GroupId;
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
    answers = [created];
    const rules = { libraryEditing: "admins", fileEditing: "none" } as const;
    const all: GroupAsk[] = [
      { do: "create", group: other, name: "Rivers" },
      { do: "change", group, version: 3, change: { description: "What flows", ...rules } },
      { do: "member", group, version: 4, user, role: "admin" },
      { do: "remove", group, version: 5, user },
      { do: "hand over", group, version: 6, user },
      { do: "leave", group, version: 7, user },
      { do: "delete", group, version: 8 },
    ];
    const made = [];
    for (const each of all) {
      made.push(await ask(each));
    }
    expect(made).toEqual(
      [groupId, null, null, null, null, null, null].map((made) => ({ done: true, made })),
    );
    expect(sent()).toEqual([
      {
        method: "POST",
        path: "/v1/groups",
        match: null,
        body: { groupID: other, name: "Rivers" },
      },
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
      {
        method: "DELETE",
        path: `/v1/groups/${group}/members/${user}`,
        match: '"7"',
        body: null,
      },
      { method: "DELETE", path: `/v1/groups/${group}`, match: '"8"', body: null },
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

describe("a new group", () => {
  const create: GroupAsk = { do: "create", group: other, name: "Lakes" };
  const made = () => Response.json({ groupID: other, libraryID: groupId }, { status: 201 });
  const lost = () => {
    throw new TypeError("the connection broke after the request");
  };
  const keptIn = async (tab: Tab): Promise<Creation | null> => {
    const creation = tab.client.watch({ ask: "creation" });
    const stop = creation.subscribe(() => {});
    await until(() => creation.get() !== undefined);
    await pass(500);
    stop();
    return creation.get() ?? null;
  };

  test("is kept until the server answers, and a second try sends the same request", async () => {
    expect(await keptIn(one)).toBeNull();
    answers = [lost, () => refusal(503), made];
    expect(await ask(create)).toEqual({ done: false, why: "not reached" });
    expect(await keptIn(one)).toEqual({ group: other, name: "Lakes" });
    expect(await ask(create)).toEqual({ done: false, why: "failed" });
    expect(await keptIn(one)).toEqual({ group: other, name: "Lakes" });
    expect(await ask(create)).toEqual({ done: true, made: groupId });
    expect(await keptIn(one)).toBeNull();
    const body = { groupID: other, name: "Lakes" };
    expect(asked.map((each) => each.body)).toEqual([body, body, body]);
  });

  test("is known to a page that opens after the first one ended before the answer", async () => {
    answers = [() => new Promise<Response>(() => {})];
    void one.client.group(create);
    await until(() => asked.length === 1);
    one.client.close();
    await pass(5_000);
    one = await openTab({ who: { account } });
    expect(await keptIn(one)).toEqual({ group: other, name: "Lakes" });
  });

  test("whose id the server has used is told apart from other conflicts, and not kept", async () => {
    answers = [lost, () => refusal(409), () => refusal(409)];
    await ask(create);
    expect(await ask({ ...create, name: "Seas" })).toEqual({ done: false, why: "made before" });
    expect(await keptIn(one)).toBeNull();
    expect(await ask(rename)).toEqual({ done: false, why: "conflict" });
  });
});

describe("a new group on a full disk", () => {
  test("is made, and a second try still names the same group", async () => {
    const made = () => Response.json({ groupID: other, libraryID: groupId }, { status: 201 });
    const create: GroupAsk = { do: "create", group: other, name: "Lakes" };
    disk.full = true;
    answers = [() => refusal(503), made];
    expect(await ask(create)).toEqual({ done: false, why: "failed" });
    expect(await ask(create)).toEqual({ done: true, made: groupId });
    expect(asked.map(({ body }) => body)).toEqual([
      { groupID: other, name: "Lakes" },
      { groupID: other, name: "Lakes" },
    ]);
  });
});

describe("the people of a group", () => {
  const people: Member[] = [
    { userID: user, displayName: "Bob", role: "owner" },
    { userID: "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId, displayName: "Al", role: "member" },
  ];
  const listed = async (tab: Tab = one) => {
    let found: readonly Member[] | null | undefined;
    void tab.client.members(group).then((answer) => {
      found = answer;
    });
    await until(() => found !== undefined, 120_000);
    return found;
  };

  test("come from the server with their names and roles", async () => {
    answers = [() => Response.json(people)];
    expect(await listed()).toEqual(people);
    expect(sent()).toEqual([
      { method: "GET", path: `/v1/groups/${group}/members`, match: null, body: null },
    ]);
  });

  test("are not told when the server refuses, does not answer or knows no session", async () => {
    answers = [
      () => refusal(404),
      () => refusal(507),
      () => {
        throw new TypeError("no network");
      },
    ];
    expect([await listed(), await listed(), await listed()]).toEqual([null, null, null]);
    online.session(1).state = "ended";
    answers = [() => refusal(401), () => refusal(401)];
    expect(await listed()).toBeNull();
    expect(asked).toHaveLength(5);
  });
});

test("who leaves the only group gets the answer without a wait for a list of groups", async () => {
  answers = [
    () => {
      online.server.admit(groupId, alice, null);
      return done();
    },
  ];
  const from = performance.now();
  expect(await ask({ do: "leave", group, version: 3, user })).toEqual({ done: true, made: null });
  expect(performance.now() - from).toBeLessThan(2_000);
});
