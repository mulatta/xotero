import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bobsHome, connect, online } from "../../test/online.ts";
import { testDriver } from "../../test/driver.ts";
import { groupId, homeId, known } from "../../test/rows.ts";
import { alice, bob } from "../../test/server.ts";
import {
  account,
  disk,
  openTab,
  pageWith,
  pass,
  reset,
  rowsOf,
  type Setup,
  settled,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Answer, Question } from "../core/read.ts";
import type { AccountDir } from "./disk.ts";
import type { Parting } from "./parting.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);
vi.mock("./text.ts", () => ({ textOf: (file: Blob) => file.text() }));

const none = { version: null } as Base;
const paper = () => new File(["river"], "Paper.txt", { type: "text/plain" });
const late = { saved: false, why: "deleted by order" };
const clean: Parting = { tab: "", edits: [], files: [], others: {}, texts: {} };
let tabs: Tab[] = [];

beforeEach(() => {
  reset();
  connect();
});
afterEach(async () => {
  closeAll();
  await pass(5_000);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function closeAll(): void {
  for (const { client } of tabs) {
    client.close();
  }
  tabs = [];
}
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
const stateOf = (one: Tab) => watching(one, { ask: "state" });
const create = (item: RecordId, title: string): Many<Draft> => [
  { type: "item.create", item, values: { title } },
];
const down = (path = /commands|uploads/) => {
  online.isDown = (asked) => path.test(asked);
};
const titlesAt = (library: LibraryId) =>
  [...online.server.library(library).cells.values()].flatMap((cells) => {
    const title = cells.get("title");
    return title === undefined ? [] : [JSON.parse(title.value) as string];
  });
const isShown = (one: Tab, library: LibraryId) => {
  const libraries = watching(one, { ask: "libraries" });
  return () => libraries()?.find((row) => row.library === library)?.shown === true;
};

async function ready(setup?: Setup, library = homeId): Promise<Tab> {
  const one = await tab(setup);
  await until(isShown(one, library), 90_000);
  return one;
}

async function restarted(who: Setup["who"] = { account }): Promise<Tab> {
  closeAll();
  await settled();
  return tab({ who });
}

async function unsent({ client }: Tab, library = homeId): Promise<RecordId> {
  const attachment = client.newRecord(library);
  const values = { title: "A paper" };
  await client.edit(library, [{ type: "attachment.create", attachment, parent: null, values }]);
  await until(() => titlesAt(library).includes("A paper"), 60_000);
  down();
  expect(await client.edit(library, create(client.newRecord(library), "Unsent"))).toMatchObject({
    saved: true,
  });
  expect(await client.attach(library, attachment, none, paper())).toEqual({ saved: true });
  return attachment;
}

describe("a session that has ended", () => {
  test("keeps the edit and the file, and a login sends them", async () => {
    const one = await ready();
    const two = await tab({ who: { account } });
    const states = [stateOf(one), stateOf(two)];
    const attachment = await unsent(one);
    online.session(1).state = "ended";
    const work = { session: "ended", stored: true, waiting: 1, files: 1 };
    await until(() => states.every((state) => state()?.session === "ended"), 60_000);
    expect(states.map((state) => state())).toMatchObject([work, work]);

    online.isDown = () => true;
    const three = await restarted();
    const state = stateOf(three);
    await until(() => state() !== undefined);
    expect(state()).toMatchObject(work);
    expect(
      await three.client.edit(homeId, create(three.client.newRecord(homeId), "Signed out")),
    ).toMatchObject({ saved: true });

    online.isDown = () => false;
    await pass(60_000);
    expect(state()).toMatchObject({ ...work, waiting: 2 });
    expect(titlesAt(homeId)).toEqual(["A paper"]);

    expect(await three.client.login(online.login(alice))).toBe("done");
    await until(() => state()?.waiting === 0 && state()?.files === 0, 60_000);
    expect(titlesAt(homeId)).toEqual(["A paper", "Unsent", "Signed out"]);
    expect(online.server.held(homeId, attachment, "file")).toBeDefined();
  }, 60_000);

  describe("and then gets an order to delete", () => {
    const orderedAfterTheEnd = async () => {
      const one = await ready();
      const state = stateOf(one);
      await unsent(one);
      online.session(1).state = "ended";
      await until(() => state()?.session === "ended", 60_000);
      return { one, state };
    };

    test("deletes the copy at the next start", async () => {
      await orderedAfterTheEnd();
      closeAll();
      await settled();
      online.session(1).state = "ordered";
      await expect(ready({ who: { account } })).rejects.toThrow();
      expect(disk.accounts.size).toBe(0);
    }, 60_000);

    test("deletes the copy when the device is online again", async () => {
      const { one, state } = await orderedAfterTheEnd();
      one.connect(false);
      online.session(1).state = "ordered";
      one.connect(true);
      await until(() => state()?.session === "deleted" && disk.accounts.size === 0);
    }, 60_000);

    test("deletes the copy within an hour while a tab is open", async () => {
      const { state } = await orderedAfterTheEnd();
      online.session(1).state = "ordered";
      const { length } = online.asked;
      await until(() => state()?.session === "deleted", 3_700_000);
      expect(online.asked.length - length).toBeLessThan(3);
    }, 60_000);

    test("hears it a minute after a server that did not answer", async () => {
      await orderedAfterTheEnd();
      online.isDown = () => true;
      const state = stateOf(await restarted());
      await pass(2_000);
      expect(state()?.session).toBe("ended");
      online.session(1).state = "ordered";
      online.isDown = () => false;
      await until(() => state()?.session === "deleted", 61_000);
    }, 60_000);

    test.each([
      ["another tab", restarted],
      ["no other tab", async () => closeAll()],
    ])(
      "deletes the old copy before a login takes its place, with %s",
      async (_, other) => {
        await orderedAfterTheEnd();
        online.isDown = () => true;
        await other();
        await settled();
        online.session(1).state = "ordered";
        down();
        const two = await tab({ who: { tokens: online.login(alice) } });
        expect(disk.erased).toEqual([account]);
        const state = stateOf(two);
        await until(() => state()?.session === "live");
        expect(state()).toMatchObject({ waiting: 0, files: 0 });
        expect(rowsOf("select 1 from edit")).toEqual([]);
      },
      60_000,
    );
  });

  test("shows that the client is too old when the question about an order says so", async () => {
    const one = await ready();
    const state = stateOf(one);
    online.session(1).state = "ended";
    await until(() => state()?.session === "ended", 60_000);
    online.isOld = true;
    one.connect(false);
    one.connect(true);
    await until(() => state()?.tooOld === true);
  }, 60_000);

  test("goes on without a login when the server takes its token again", async () => {
    const one = await ready();
    const state = stateOf(one);
    await unsent(one);
    online.session(1).state = "ended";
    await until(() => state()?.session === "ended", 60_000);
    online.session(1).state = "live";
    online.isDown = () => false;
    const two = stateOf(await restarted());
    await until(() => two()?.session === "live" && two()?.waiting === 0, 60_000);
    expect(titlesAt(homeId)).toContain("Unsent");
  }, 60_000);
});

describe("an order to delete the copy", () => {
  test("deletes the edit and the file at once in all tabs, and says so", async () => {
    const one = await ready();
    const two = await tab({ who: { account } });
    const states = [stateOf(one), stateOf(two)];
    await unsent(one);
    online.session(1).state = "ordered";
    await until(() => states.every((state) => state()?.session === "deleted"), 60_000);
    expect(states.map((state) => state()?.waiting)).toEqual([1, 1]);
    await until(() => disk.accounts.size === 0);
    const asksLate = [stateOf(one), stateOf(two)];
    await settled();
    expect(asksLate.map((state) => state())).toMatchObject([
      { session: "deleted", stored: true, waiting: 0 },
      { session: "deleted", stored: true, waiting: 0 },
    ]);
    expect(online.asked.filter((path) => path.endsWith("logout"))).toEqual([]);
    for (const { client } of [one, two]) {
      expect(await client.edit(homeId, create(client.newRecord(homeId), "Late"))).toEqual(late);
      expect(await client.attach(homeId, client.newRecord(homeId), none, paper())).toEqual(late);
    }
    await pass(6_000);
    expect(disk.accounts.size).toBe(0);
  }, 60_000);

  test("is carried out on a full disk", async () => {
    const state = stateOf(await ready());
    disk.full = true;
    online.session(1).state = "ordered";
    await until(() => state()?.session === "deleted" && disk.accounts.size === 0, 90_000);
  }, 60_000);

  test("is said to a tab that opens while it is carried out", async () => {
    const state = stateOf(await ready());
    const go = Promise.withResolvers<void>();
    disk.erasing = go.promise;
    online.session(1).state = "ordered";
    await until(() => state()?.session === "deleted", 60_000);
    expect(disk.accounts.get(account)?.going).toBe("deleted by order");
    await expect(tab({ who: { account } })).rejects.toMatchObject({ why: "deleted by order" });
    go.resolve();
    await until(() => disk.accounts.size === 0);
  }, 60_000);

  test("that was cut short is said when the client starts again", async () => {
    await ready();
    closeAll();
    await settled();
    disk.accounts
      .get(account)
      ?.driver.exec("insert into meta(key, value) values('erase', 'deleted by order')");
    await expect(tab({ who: { account } })).rejects.toMatchObject({ why: "deleted by order" });
    expect(disk.accounts.size).toBe(0);
  });

  test("that was cut short after its database had gone is said too", async () => {
    await ready();
    closeAll();
    await settled();
    disk.accounts.set(account, {
      ...known(disk.accounts.get(account)),
      driver: testDriver(),
      going: "deleted by order",
    });
    await expect(tab({ who: { account } })).rejects.toMatchObject({ why: "deleted by order" });
    expect(disk.accounts.size).toBe(0);
  });
});

describe("an account that the administrator disables", () => {
  test("leaves no copy on a device, and its tabs without the box end", async () => {
    const guest = stateOf(await ready({ who: { tokens: online.login(alice, false) } }));
    const one = await ready();
    const state = stateOf(one);
    await unsent(one);
    online.disable(alice);
    await until(() => state()?.session === "deleted" && disk.accounts.size === 0, 60_000);
    await until(() => guest()?.session === "ended", 60_000);
  }, 60_000);

  test("loses what waits on a device that was away, also when it is enabled again", async () => {
    const one = await ready();
    await unsent(one);
    closeAll();
    await settled();
    online.disable(alice);
    online.isDown = () => false;
    const state = stateOf(await tab({ who: { tokens: online.login(alice) } }));
    await until(() => state()?.session === "live");
    expect(disk.erased).toEqual([account]);
    expect(state()).toMatchObject({ waiting: 0, files: 0 });
    await pass(60_000);
    expect(titlesAt(homeId)).toEqual(["A paper"]);
  }, 60_000);
});

describe("a session whose place a login took", () => {
  const relogin = () => tab({ who: { tokens: online.login(alice) } });
  const isDeleted = () => disk.erased.length === 1 && titlesAt(homeId).join() === "A paper";

  test("has its order carried out before the login, also when no tab knew that it had ended", async () => {
    const one = await ready();
    await unsent(one);
    await pass(3_000);
    online.session(1).state = "ordered";
    online.isDown = () => false;
    const state = stateOf(await relogin());
    await until(() => state()?.session === "live");
    expect(state()).toMatchObject({ waiting: 0, files: 0 });
    expect(isDeleted()).toBe(true);
  }, 60_000);

  test.each(["live", "ended"] as const)(
    "sends nothing and is asked again when it was %s and gave no answer",
    async (known) => {
      const one = await ready();
      const state = stateOf(one);
      await unsent(one);
      if (known === "ended") {
        online.session(1).state = "ended";
        await until(() => state()?.session === "ended", 60_000);
      }
      await pass(1_000);
      online.session(1).state = "ordered";
      down(/refresh|logout/);
      await relogin();
      await pass(10_000);
      expect(state()).toMatchObject({ session: "live", waiting: 1, files: 1 });
      const again = stateOf(await restarted());
      await pass(10_000);
      expect(again()).toMatchObject({ session: "live", waiting: 1, files: 1 });
      expect(titlesAt(homeId)).toEqual(["A paper"]);
      online.isDown = () => false;
      await until(() => again()?.session === "deleted", 60_000);
      expect(isDeleted()).toBe(true);
    },
    60_000,
  );

  test("still gets an order within an hour", async () => {
    const one = await ready();
    const state = stateOf(one);
    await pass(1_000);
    expect(await one.client.login(online.login(alice))).toBe("done");
    await pass(60_000);
    online.session(1).state = "ordered";
    await until(() => state()?.session === "deleted" && disk.accounts.size === 0, 3_700_000);
  }, 60_000);

  test("is ended at the server, and the edits go out", async () => {
    const one = await ready();
    const state = stateOf(one);
    await unsent(one);
    await pass(1_000);
    online.isDown = () => false;
    expect(await one.client.login(online.login(alice))).toBe("done");
    expect(online.session(1).state).toBe("ended");
    await until(() => state()?.waiting === 0 && state()?.files === 0, 60_000);
    expect(titlesAt(homeId)).toContain("Unsent");
  }, 60_000);

  test("is ended by a sign-out when the login could not end it", async () => {
    const one = await ready();
    await pass(1_000);
    down(/logout/);
    expect(await one.client.login(online.login(alice))).toBe("done");
    expect(online.session(1).state).toBe("live");
    online.isDown = () => false;
    expect(await one.client.signOut(await one.client.losses())).toBe("done");
    expect(online.sessions.map(({ state }) => state)).toEqual(["ended", "live", "ended"]);
  }, 60_000);
});

describe("two tabs that both logged in", () => {
  test.each(["signed out", "ordered"])(
    "leave nothing when the account is %s",
    async (how) => {
      const one = await ready();
      await pass(1_000);
      const two = await ready({ who: { tokens: online.login(alice) } });
      const states = [stateOf(one), stateOf(two)];
      if (how === "signed out") {
        expect(await one.client.signOut(await one.client.losses())).toBe("done");
      } else {
        online.session(3).state = "ordered";
      }
      const session = how === "ordered" ? "deleted" : "none";
      await until(() => states.every((state) => state()?.session === session), 60_000);
      await pass(10_000);
      expect(disk.accounts.size).toBe(0);
    },
    60_000,
  );
});

describe("lost access to a group", () => {
  const kept = async (one: Tab) => {
    const left = watching(one, { ask: "kept" });
    await until(() => left()?.edits.length === 1 && left()?.files.length === 1, 90_000);
    return left;
  };

  test("deletes its copy and keeps the edit and the file until they are dismissed", async () => {
    const one = await ready();
    await until(isShown(one, groupId), 90_000);
    const { client } = one;
    await client.edit(homeId, create(client.newRecord(homeId), "At home"));
    const attachment = await unsent(one, groupId);
    const state = stateOf(one);
    online.server.admit(groupId, alice, null);
    const left = await kept(one);
    expect(state()).toMatchObject({ session: "live", undecided: 2, waiting: 0, files: 0 });
    expect(left()).toMatchObject({
      edits: [{ library: groupId, why: "lost", command: { values: { title: "Unsent" } } }],
      files: [{ library: groupId, attachment, filename: "Paper.txt", why: "lost" }],
    });
    await until(
      () =>
        rowsOf(
          "select 1 from cell c, copy p where p.id = c.copy and p.library = (select id from library where state = 'lost')",
        ).length === 0,
    );
    expect(rowsOf("select 1 from library where shown is not null")).toHaveLength(1);
    const files = () => disk.accounts.get(account)?.bytes.names();
    expect(await files()).toHaveLength(1);

    const { edits, files: uploads } = left() ?? { edits: [], files: [] };
    await client.dismiss({
      edits: edits.map(({ id }) => id),
      files: uploads.map(({ upload }) => upload),
    });
    await until(() => state()?.undecided === 0);
    await pass(6_000);
    expect(await files()).toEqual([]);
    expect(rowsOf("select 1 from edit where command like '%Unsent%'")).toEqual([]);
  }, 60_000);

  test("takes the bytes of a file of the group that the server already has", async () => {
    const one = await ready();
    await until(isShown(one, groupId), 90_000);
    const { client } = one;
    const attachment = client.newRecord(groupId);
    const values = { title: "A paper" };
    await client.edit(groupId, [{ type: "attachment.create", attachment, parent: null, values }]);
    expect(await client.attach(groupId, attachment, none, paper())).toEqual({ saved: true });
    await until(() => online.server.held(groupId, attachment, "file") !== undefined, 120_000);
    const state = stateOf(one);
    await until(() => state()?.files === 0 && state()?.waiting === 0, 60_000);
    const files = () => disk.accounts.get(account)?.bytes.names();
    expect(await client.file({ library: groupId, attachment }, true)).toMatchObject({
      file: { name: "Paper.txt" },
    });
    await pass(6_000);
    expect(await files()).toHaveLength(1);

    online.server.admit(groupId, alice, null);
    await until(() => rowsOf("select 1 from library where state = 'lost'").length === 1, 90_000);
    await pass(6_000);
    expect(await files()).toEqual([]);
    expect(state()).toMatchObject({ session: "live", undecided: 0 });
  }, 60_000);

  test("and given back lets the edit and the file go out", async () => {
    const one = await ready();
    await until(isShown(one, groupId), 90_000);
    const attachment = await unsent(one, groupId);
    online.server.admit(groupId, alice, null);
    await kept(one);
    online.server.admit(groupId, alice, true);
    online.isDown = () => false;
    const state = stateOf(one);
    await until(() => state()?.undecided === 0 && state()?.files === 0, 120_000);
    await until(isShown(one, groupId), 60_000);
    expect(titlesAt(groupId)).toEqual(["A paper", "Unsent"]);
    expect(online.server.held(groupId, attachment, "file")).toBeDefined();
  }, 60_000);
});

describe("a sign-out", () => {
  test("names the edit, the refused text and the file, and asks again about what came after", async () => {
    const one = await ready();
    const two = await tab({ who: { account } });
    await until(isShown(one, groupId), 90_000);
    online.server.admit(groupId, alice, false);
    await one.client.edit(groupId, create(one.client.newRecord(groupId), "Refused"));
    const state = stateOf(one);
    await until(() => state()?.undecided === 1, 60_000);
    await unsent(one);
    const asked = await one.client.losses();
    expect(asked).toMatchObject({
      edits: [expect.any(String), expect.any(String)],
      files: [expect.any(String)],
    });

    await two.client.edit(homeId, create(two.client.newRecord(homeId), "After the question"));
    const again = (await one.client.signOut(asked)) as Parting;
    expect(again.edits).toHaveLength(3);
    expect(state()).toMatchObject({ session: "live", waiting: 2 });

    const other = stateOf(two);
    await until(() => other() !== undefined);
    expect(await one.client.signOut(again)).toBe("done");
    await until(() => state()?.session === "none" && other()?.session === "none");
    expect(online.session(1).state).toBe("ended");
    expect(disk.accounts.size).toBe(0);
  }, 60_000);

  describe("while a file is being stored", () => {
    const storing = async (setup?: Setup) => {
      const one = await ready();
      const from = setup === undefined ? one : await ready(setup);
      const attachment = from.client.newRecord(homeId);
      const values = { title: "A paper" };
      const draft = { type: "attachment.create", attachment, parent: null, values } as const;
      await from.client.edit(homeId, [draft]);
      await until(() => titlesAt(homeId).includes("A paper"), 60_000);
      down();
      const slow = Promise.withResolvers<void>();
      disk.writing = slow.promise;
      const attaching = from.client.attach(homeId, attachment, none, paper());
      const ask = async <T>(asking: Promise<T>) => {
        let answer: T | undefined;
        void asking.then((said) => {
          answer = said;
        });
        await until(() => answer !== undefined, 20_000);
        return answer as T;
      };
      return { one, from, attaching, store: slow.resolve, ask };
    };
    const theFile = { edits: [], files: [expect.any(String)] };

    test.each([
      ["its own tab", undefined],
      ["another tab", { who: { account } }],
    ])(
      "asks about the file of %s, and once",
      async (_, setup) => {
        const { one, attaching, store, ask } = await storing(setup);
        const asked = await ask(one.client.losses());
        expect(asked).toMatchObject({ ...theFile, others: {} });
        store();
        expect(await attaching).toEqual({ saved: true });
        expect(await ask(one.client.losses())).toEqual(asked);
        expect(await ask(one.client.signOut(asked))).toBe("done");
        expect(disk.accounts.size).toBe(0);
      },
      60_000,
    );

    test("asks about the file of a tab without the box", async () => {
      const { one, ask } = await storing({ who: { tokens: online.login(alice, false) } });
      const { files, others } = await ask(one.client.losses());
      expect(files).toEqual([]);
      expect(Object.values(others)).toEqual([theFile]);
    }, 60_000);

    test("asks again when the file came after the question", async () => {
      const { one, attaching, store, ask } = await storing();
      const again = await ask(one.client.signOut(clean));
      expect(again).toMatchObject({ ...theFile, others: {} });
      expect(disk.erased).toEqual([]);
      expect(await ask(one.client.signOut(again as Parting))).toBe("done");
      store();
      expect(await attaching).toEqual({ saved: false, why: "signing out" });
    }, 60_000);

    test("asks about a file that came while the copy was marked", async () => {
      const { one, attaching, store, ask } = await storing();
      store();
      expect(await attaching).toEqual({ saved: true });
      const asked = await ask(one.client.losses());
      const marked = Promise.withResolvers<void>();
      disk.marking = marked.promise;
      const leaving = one.client.signOut(asked);
      await settled();
      const slow = Promise.withResolvers<void>();
      disk.writing = slow.promise;
      const next = one.client.newRecord(homeId);
      void one.client.attach(homeId, next, none, paper());
      await settled();
      marked.resolve();
      expect(await ask(leaving)).toMatchObject({ files: [asked.files[0], expect.any(String)] });
      expect(disk.accounts.get(account)?.going).toBe(null);
      slow.resolve();
    }, 60_000);

    test("does not ask about a file that found no room", async () => {
      const { one, attaching, store, ask } = await storing();
      disk.fits = 0;
      store();
      expect(await attaching).toEqual({ saved: false, why: "disk full" });
      expect((await ask(one.client.losses())).files).toEqual([]);
    }, 60_000);
  });

  test("asks about an edit of its tab that is not stored yet", async () => {
    const one = await ready();
    down();
    const { client } = one;
    const asked = await client.losses();
    const saving = client.edit(homeId, create(client.newRecord(homeId), "Just typed"));
    const again = await client.signOut(asked);
    expect(again).toMatchObject({ edits: [expect.any(String)] });
    expect(await saving).toMatchObject({ saved: true });
    const next = client.edit(homeId, create(client.newRecord(homeId), "Typed since"));
    expect((await client.losses()).edits).toHaveLength(2);
    await next;
  });

  test.each([
    ["with room on the disk", false],
    ["when no write begins", true],
  ])("asks about an edit that came while the copy was marked, %s", async (_, stuck) => {
    const one = await ready();
    const two = await ready({ who: { tokens: online.login(alice, false) } });
    const guest = stateOf(two);
    down();
    await two.client.edit(homeId, create(two.client.newRecord(homeId), "In another tab"));
    const asked = await one.client.losses();
    expect(Object.keys(asked.others)).toHaveLength(1);
    const marked = Promise.withResolvers<void>();
    disk.marking = marked.promise;
    const leaving = one.client.signOut(asked);
    await settled();
    expect(
      await one.client.edit(homeId, create(one.client.newRecord(homeId), "Meanwhile")),
    ).toMatchObject({
      saved: true,
    });
    disk.stuck = stuck;
    marked.resolve();
    expect(await leaving).toMatchObject({ edits: [expect.any(String)], others: asked.others });
    expect(disk.accounts.get(account)?.going).toBe(null);
    expect(guest()).toMatchObject({ session: "live", waiting: 1 });
  });

  test("asks about a text that another tab of the copy got while the copy was marked", async () => {
    const one = await ready();
    const two = await ready({ who: { account } });
    const asked = await one.client.losses();
    const marked = Promise.withResolvers<void>();
    disk.marking = marked.promise;
    const leaving = one.client.signOut(asked);
    await settled();
    pageWith(two).type("too long");
    await settled();
    marked.resolve();
    const again = (await leaving) as Parting;
    expect(again.texts[two.id]).toMatchObject({ open: 1 });
    expect(disk.accounts.get(account)?.going).toBe(null);
    expect(disk.erased).toEqual([]);
  }, 60_000);

  test.each(["signing out", "deleted by order"] as const)(
    "that was cut short before it was decided leaves the account whole: %s",
    async (going) => {
      const one = await ready();
      await unsent(one);
      closeAll();
      await settled();
      disk.accounts.set(account, { ...known(disk.accounts.get(account)), going });
      const state = stateOf(await tab({ who: { account } }));
      await until(() => state()?.waiting === 1);
      expect(state()).toMatchObject({ session: "live", files: 1 });
      expect(disk.accounts.get(account)?.going).toBe(null);
      expect(disk.erased).toEqual([]);
    },
  );

  test("is carried out on a full disk, and asks there too", async () => {
    const one = await ready();
    down();
    const asked = await one.client.losses();
    await one.client.edit(homeId, create(one.client.newRecord(homeId), "Unsent"));
    disk.full = true;
    const again = (await one.client.signOut(asked)) as Parting;
    expect(again.edits).toHaveLength(1);
    expect(await one.client.signOut(again)).toBe("done");
    expect(disk.accounts.size).toBe(0);
  });

  test("asks about an edit that came while it waited for another tab, when no write begins", async () => {
    const one = await ready();
    down();
    const asleep = Promise.withResolvers<void>();
    void navigator.locks.request(`xotero:${account}:asleep`, () => asleep.promise);
    let answer: unknown;
    void one.client.signOut(clean).then((said) => {
      answer = said;
    });
    await settled();
    await one.client.edit(homeId, create(one.client.newRecord(homeId), "Meanwhile"));
    disk.stuck = true;
    await until(() => answer !== undefined, 5_000);
    asleep.resolve();
    expect(answer).toMatchObject({ edits: [expect.any(String)] });
    expect(disk.erased).toEqual([]);
  });
});

describe("two accounts on one device", () => {
  const bobs = bobsHome as string as AccountDir;

  test("have a database each, and neither sends the edits of the other", async () => {
    const one = await ready();
    down();
    await one.client.edit(homeId, create(one.client.newRecord(homeId), "From Alice"));
    online.session(1).state = "ended";
    const state = stateOf(one);
    await until(() => state()?.session === "ended", 60_000);
    online.isDown = () => false;
    const two = await ready({ who: { tokens: tokens(2) } }, bobsHome);
    expect(await one.client.login(online.login(bob))).toBe("another account");
    await two.client.edit(bobsHome, create(two.client.newRecord(bobsHome), "From Bob"));
    await until(() => titlesAt(bobsHome).includes("From Bob"));
    await pass(60_000);
    expect(online.server.decisions).toHaveLength(1);
    expect(state()).toMatchObject({ session: "ended", waiting: 1 });

    expect(await two.client.signOut(await two.client.losses())).toBe("done");
    expect([...disk.accounts.keys()]).toEqual([account]);
    expect(disk.erased).toEqual([bobs]);
    expect(await one.client.login(online.login(alice))).toBe("done");
    await until(() => titlesAt(homeId).includes("From Alice"), 60_000);
  }, 60_000);
});

describe("without the box", () => {
  const who = { tokens: tokens(1, false) };
  const other = () => ({ tokens: online.login(alice, false) });
  const warns = ({ window }: Tab) =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

  test("a tab warns before it closes until the server has the edit and the file", async () => {
    const one = await ready({ who });
    const state = stateOf(one);
    await until(() => state()?.saved === true);
    expect(warns(one)).toBe(false);
    const saving = one.client.edit(homeId, create(one.client.newRecord(homeId), "Typed"));
    expect(warns(one)).toBe(true);
    await saving;
    await until(() => state()?.saved === true);
    expect(warns(one)).toBe(false);
    await unsent(one);
    await pass(60_000);
    expect(state()).toMatchObject({ saved: false, waiting: 1, files: 1 });
    expect(warns(one)).toBe(true);
    online.isDown = () => false;
    await until(() => state()?.saved === true, 90_000);
    expect(warns(one)).toBe(false);
  }, 60_000);

  test("a tab whose user signed out does not warn", async () => {
    const one = await ready({ who });
    await unsent(one);
    await settled();
    expect(warns(one)).toBe(true);
    expect(await one.client.signOut(await one.client.losses())).toBe("done");
    expect(warns(one)).toBe(false);
  });

  test("a tab with a stored copy warns only about a save that is not stored yet", async () => {
    const one = await ready();
    await unsent(one);
    expect(warns(one)).toBe(false);
    const saving = one.client.edit(homeId, create(one.client.newRecord(homeId), "Typed"));
    expect(warns(one)).toBe(true);
    await saving;
    expect(warns(one)).toBe(false);
  });

  test("an ended session keeps the edit and the file while the tab is open", async () => {
    const one = await ready({ who });
    const state = stateOf(one);
    await unsent(one);
    online.session(1).state = "ended";
    await until(() => state()?.session === "ended", 60_000);
    expect(state()).toMatchObject({ stored: false, saved: false, waiting: 1, files: 1 });
    expect(warns(one)).toBe(true);
    online.isDown = () => false;
    expect(await one.client.login(other().tokens)).toBe("done");
    await until(() => state()?.saved === true, 90_000);
    expect(titlesAt(homeId)).toContain("Unsent");
  }, 60_000);

  test.each([false, true])(
    "a sign-out asks about the work of the other tabs, also from a tab with a copy: %s",
    async (stored) => {
      const one = await ready({ who: { tokens: tokens(1, stored) } });
      const two = await ready({ who: other() });
      const three = await ready({ who: other() });
      const states = [one, two, three].map(stateOf);
      const ended = () => online.sessions.map(({ state }) => state);
      await unsent(two);
      const asked = await one.client.losses();
      expect(asked).toMatchObject({ edits: [], files: [] });
      expect(Object.values(asked.others)).toEqual(
        [await two.client.losses()].map(({ edits, files }) => ({ edits, files })),
      );

      await two.client.edit(homeId, create(two.client.newRecord(homeId), "After the question"));
      await three.client.edit(homeId, create(three.client.newRecord(homeId), "And here"));
      const again = (await one.client.signOut(asked)) as Parting;
      const counts = Object.values(again.others).map(({ edits }) => edits.length);
      expect(counts.sort()).toEqual([1, 2]);
      expect(states[1]?.()).toMatchObject({ session: "live", waiting: 2, files: 1 });

      await one.client.edit(homeId, create(one.client.newRecord(homeId), "And in this tab"));
      const last = (await one.client.signOut(again)) as Parting;
      expect(last.edits).toHaveLength(1);
      expect(Object.keys(last.others)).toHaveLength(2);

      expect(await one.client.signOut(last)).toBe("done");
      await until(() => states.every((state) => state()?.session === "none"));
      expect(ended()).toEqual(["ended", "live", "ended", "ended"]);
      expect(disk.accounts.size).toBe(0);
    },
    60_000,
  );

  test("a sign-out that asks again has closed no other tab", async () => {
    const one = await ready({ who });
    const two = await ready({ who: other() });
    const three = await ready({ who: other() });
    const states = [one, two, three].map(stateOf);
    await unsent(two);
    const asked = await one.client.losses();
    await three.client.edit(homeId, create(three.client.newRecord(homeId), "Since then"));
    const again = (await one.client.signOut(asked)) as Parting;
    await pass(3_000);
    expect(states.map((state) => state())).toMatchObject([
      { session: "live", stayed: false },
      { session: "live", waiting: 1, files: 1, stayed: false },
      { session: "live", waiting: 1, stayed: false },
    ]);
    expect(Object.keys(again.others)).toHaveLength(2);
    expect(await one.client.signOut(again)).toBe("done");
    await until(() => states.every((state) => state()?.session === "none"));
  }, 60_000);

  test("a tab that gets an edit after the last question stays open with it", async () => {
    const one = await ready();
    const two = await ready({ who: other() });
    const three = await ready({ who: other() });
    const states = [two, three].map(stateOf);
    await unsent(three);
    const marked = Promise.withResolvers<void>();
    disk.marking = marked.promise;
    const leaving = one.client.losses().then((losses) => one.client.signOut(losses));
    await settled();
    await two.client.edit(homeId, create(two.client.newRecord(homeId), "At the last moment"));
    marked.resolve();
    expect(await leaving).toBe("done");
    await until(() => states[1]?.()?.session === "none");
    await pass(3_000);
    expect(states[0]?.()).toMatchObject({ session: "live", waiting: 1, stayed: true });
  }, 60_000);

  test("a tab that gets a text after the last question stays open with it and says so", async () => {
    const one = await ready();
    const two = await ready({ who: other() });
    const three = await ready({ who: other() });
    const states = [one, two, three].map(stateOf);
    await until(() => states.every((state) => state() !== undefined));
    const marked = Promise.withResolvers<void>();
    disk.marking = marked.promise;
    const leaving = one.client.losses().then((losses) => one.client.signOut(losses));
    await settled();
    pageWith(two).type("too long");
    marked.resolve();
    expect(await leaving).toBe("done");
    await until(() => states[2]?.()?.session === "none");
    await pass(3_000);
    expect(states[1]?.()).toMatchObject({ session: "live", stayed: true });
    expect(states[0]?.()).toMatchObject({ session: "none" });
    expect(disk.erased).toEqual([account]);
  }, 60_000);

  test("a tab whose text the user accepted leaves with the others", async () => {
    const one = await ready();
    const two = await ready({ who: other() });
    const guest = stateOf(two);
    await until(() => guest() !== undefined);
    pageWith(two).type("too long");
    const asked = await one.client.losses();
    expect(asked.texts[two.id]).toMatchObject({ open: 1 });
    expect(await one.client.signOut(asked)).toBe("done");
    await until(() => guest()?.session === "none");
  }, 60_000);

  test("a sign-out leaves the stored copy of the account and its session", async () => {
    const stored = await ready();
    const state = stateOf(stored);
    const guests = [await ready({ who: other() }), await ready({ who: other() })] as const;
    const guest = stateOf(guests[1]);
    expect(await guests[0].client.signOut(await guests[0].client.losses())).toBe("done");
    await until(() => guest()?.session === "none");
    await pass(3_000);
    expect(state()).toMatchObject({ session: "live", stored: true });
    expect([...disk.accounts.keys()]).toEqual([account]);
  }, 60_000);

  test("an order to delete the copy closes the tab and says so", async () => {
    const one = await ready({ who });
    const state = stateOf(one);
    await unsent(one);
    online.session(1).state = "ordered";
    await until(() => state()?.session === "deleted", 60_000);
    expect(state()).toMatchObject({ stored: false });
  }, 60_000);

  test("a sign-out does not wait long for a tab that does not answer", async () => {
    const one = await ready({ who });
    const asleep = Promise.withResolvers<void>();
    void navigator.locks.request(`xotero:${account}:asleep`, () => asleep.promise);
    let answer: unknown;
    void one.client
      .losses()
      .then((losses) => one.client.signOut(losses))
      .then((said) => {
        answer = said;
      });
    await until(() => answer === "done", 5_000);
    asleep.resolve();
  });

  test("a sign-out leaves the tabs of another account alone", async () => {
    const one = await ready({ who });
    const two = await ready({ who: { tokens: tokens(2, false) } }, bobsHome);
    const state = stateOf(two);
    down();
    await two.client.edit(bobsHome, create(two.client.newRecord(bobsHome), "From Bob"));
    expect(await one.client.signOut(await one.client.losses())).toBe("done");
    await pass(3_000);
    expect(state()).toMatchObject({ session: "live", waiting: 1 });
  });
});
