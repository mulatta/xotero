/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { play } from "../../test/partings.ts";
import {
  account,
  air,
  disk,
  never,
  openTab,
  pageWith,
  pass,
  reset,
  type Setup,
  server,
  settled,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { Message } from "./owner.ts";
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

let tabs: Tab[] = [];

const end = async () => {
  for (const { client } of tabs) {
    client.close();
  }
  tabs = [];
  await pass(6_000);
};

afterEach(async () => {
  if (tabs.length > 0) {
    await end();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a text that comes late in a sign-out", () => {
  const page = async (setup?: Setup) => {
    const tab = await openTab(setup);
    tabs.push(tab);
    const live = tab.client.watch({ ask: "state" });
    live.subscribe(() => {});
    const state = () => live.get();
    await until(() => state() !== undefined);
    const has = pageWith(tab);
    const isOut = () => ["none", "deleted"].includes(state()?.session ?? "");
    const others = () => tab.client.staying().get();
    return { tab, client: tab.client, state, has, isOut, others };
  };
  const stored = () => page(disk.accounts.has(account) ? { who: { account } } : {});
  const guest = () => page({ who: { tokens: tokens(tabs.length + 1, false) } });
  const heard = async <T>(asking: Promise<T>, ms = 10_000): Promise<T> => {
    let answer: { readonly value: T } | undefined;
    void asking.then((value) => {
      answer = { value };
    });
    await until(() => answer !== undefined, ms);
    return (answer as { readonly value: T }).value;
  };
  const slowMark = () => {
    const marked = Promise.withResolvers<void>();
    disk.marking = marked.promise;
    return marked.resolve;
  };
  const start = () => {
    reset();
    server.answers["commands"] = never;
  };
  beforeEach(start);

  test("in a tab without the box keeps it signed in, also when a third tab asks and cancels", async () => {
    const [one, two, three] = [await stored(), await guest(), await guest()];
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.type("pasted");
    await heard(three.client.losses());
    release();
    expect(await heard(leaving)).toBe("done");
    await pass(3_000);
    expect(two.isOut()).toBe(false);
    expect(two.state()).toMatchObject({ session: "live", stayed: true });
    expect([one.isOut(), three.isOut()]).toEqual([true, true]);
  });

  test("in the place of one that the user accepted keeps the tab signed in", async () => {
    const [one, two] = [await stored(), await guest()];
    two.has.type("a name in a dialog");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.drop("a name in a dialog");
    two.has.type("pasted");
    release();
    expect(await heard(leaving)).toBe("done");
    await pass(3_000);
    expect(two.isOut()).toBe(false);
    expect(two.state()).toMatchObject({ session: "live", stayed: true });
  });

  test("in the place of one that the user accepted is asked about in a tab of the copy", async () => {
    const [one, two] = [await stored(), await stored()];
    two.has.type("a name in a dialog");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.drop("a name in a dialog");
    two.has.type("pasted");
    await settled();
    release();
    expect(await heard(leaving)).not.toBe("done");
    expect([one.isOut(), two.isOut()]).toEqual([false, false]);
    expect(disk.erased).toEqual([]);
  });

  test("is asked about when another tab of the copy has not answered yet, at any moment", async () => {
    const ends = new Set<string>();
    for (let ms = 0; ms <= 3_000; ms += 250) {
      start();
      const [one, two, three] = [await stored(), await stored(), await stored()];
      const asked = await heard(one.client.losses());
      three.has.save = () => new Promise((resolve) => setTimeout(resolve, 1_000));
      const leaving = one.client.signOut(asked);
      await pass(ms);
      if (two.isOut()) {
        ends.add("left before the text");
      } else {
        two.has.type("pasted");
        const answer = await heard(leaving);
        await pass(3_000);
        expect(two.isOut(), `a text after ${ms} ms`).toBe(false);
        expect(answer, `a text after ${ms} ms`).not.toBe("done");
        ends.add("asked about");
      }
      await end();
    }
    expect([...ends].sort()).toEqual(["asked about", "left before the text"]);
  });

  test("while the owner ends the session leaves the page open with it", async () => {
    server.answers["logout"] = never;
    const [one, two, three] = [await stored(), await stored(), await stored()];
    const asked = await heard(one.client.losses());
    disk.meets = (sql) => {
      if (sql.includes("'erase'") && sql.startsWith("insert")) {
        two.has.type("in the last moment");
      }
    };
    expect(await heard(one.client.signOut(asked))).toBe("done");
    expect(two.has.texts.size).toBe(1);
    expect(two.isOut()).toBe(false);
    expect(two.client.ended()).toBe("signing out");
    expect(two.state()?.session).toBe("ended");
    expect([one.isOut(), three.isOut()]).toEqual([true, true]);
    expect([one.others(), three.others()]).toEqual([1, 1]);
    expect(disk.erased).toEqual([account]);
  });

  test("or that a tab without the box holds which falls silent keeps it signed in", async () => {
    const [one, two] = [await stored(), await guest()];
    two.has.type("too long");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.save = () => new Promise(() => {});
    release();
    expect(await heard(leaving)).toBe("done");
    await pass(3_000);
    expect(two.state()).toMatchObject({ session: "live", stayed: true });
  });

  test("and was saved since then does not keep a tab without the box signed in", async () => {
    const [one, two] = [await stored(), await guest()];
    two.has.type("too long");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.drop("too long");
    release();
    expect(await heard(leaving)).toBe("done");
    await until(two.isOut);
  });

  test("in the tab that signs out is asked about too", async () => {
    const one = await stored();
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const leaving = one.client.signOut(asked);
    await settled();
    one.has.type("typed after the dialog was closed");
    await settled();
    release();
    expect(await heard(leaving)).not.toBe("done");
    expect(one.isOut()).toBe(false);
  });

  test("or that a silent tab held all the time leaves its page open", async () => {
    const [one, two] = [await stored(), await stored()];
    two.has.type("nobody counted this");
    two.has.save = () => new Promise(() => {});
    const asked = await heard(one.client.losses());
    expect(await heard(one.client.signOut(asked))).toBe("done");
    await pass(3_000);
    expect(two.isOut()).toBe(false);
    expect(two.client.ended()).toBe("signing out");
  });

  test("or that a phone held in a hidden tab during a sign-out and the next login leaves its page open", async () => {
    const one = await stored();
    const two = await page({ who: { account }, phone: true });
    two.has.type("nobody counted this");
    two.has.save = () => new Promise(() => {});
    two.tab.show(false);
    const asked = await heard(one.client.losses());
    air.drops = ({ is }) => is === "leaving" || is === "gone" || is === "refused";
    void one.client.signOut(asked).catch(() => {});
    await until(() => disk.erased.length === 1);
    one.client.close();
    await settled();
    await page();
    air.drops = () => false;
    two.tab.show(true);
    await until(() => two.client.ended() !== null);
    expect(two.client.ended()).toBe("another copy");
    expect(two.isOut()).toBe(false);
    expect(two.state()?.session).toBe("ended");
  });

  test("is not in the way when the user accepted it, and nobody stays", async () => {
    const [one, two, three] = [await stored(), await stored(), await guest()];
    two.has.type("too long");
    three.has.type("too long");
    const asked = await heard(one.client.losses());
    const open = (asked: Parting) =>
      Object.values(asked.texts).reduce((sum, held) => sum + (held?.open ?? 0), 0);
    expect(open(asked)).toBe(2);
    expect(await heard(one.client.signOut(asked))).toBe("done");
    await until(() => [one, two, three].every(({ isOut }) => isOut()));
    await pass(3_000);
    expect([one, two, three].map(({ others }) => others())).toEqual([0, 0, 0]);
  });

  test("and was accepted stays when the user is asked again and another owner still has the press", async () => {
    const [one, two] = [await stored(), await stored()];
    one.has.type("too long");
    const asked = await heard(one.client.losses());
    two.has.type("typed since");
    const late: Message[] = [];
    air.drops = (message) => {
      const isAgain = message.is === "answered" && "texts" in Object(message.reply);
      if (isAgain) {
        late.push(message);
      }
      return isAgain;
    };
    const leaving = one.client.signOut(asked);
    await until(() => late.length > 0);
    two.has.drop("typed since");
    air.drops = () => false;
    const release = slowMark();
    two.tab.show(false);
    one.tab.show(false);
    two.tab.show(true);
    await pass(3_000);
    const channel = new BroadcastChannel(`xotero:${account}`);
    channel.postMessage(late[0]);
    expect(await heard(leaving)).not.toBe("done");
    release();
    await pass(3_000);
    channel.close();
    expect(one.isOut()).toBe(false);
    expect(disk.erased).toEqual([]);
    expect(disk.accounts.get(account)?.going).toBe(null);
  });

  test("and was accepted stays when the user cancels the sign-out before it is decided", async () => {
    const one = await stored();
    one.has.type("too long");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const stop = new AbortController();
    const leaving = one.client.signOut(asked, stop.signal).catch(() => "cancelled");
    await settled();
    stop.abort();
    await settled();
    release();
    expect(await heard(leaving)).toBe("cancelled");
    await pass(3_000);
    expect(one.isOut()).toBe(false);
    expect(disk.erased).toEqual([]);
    expect(disk.accounts.get(account)?.going).toBe(null);
  });

  test("and was accepted for a sign-out that was cancelled is asked about at another one", async () => {
    const [one, two] = [await stored(), await stored()];
    const early = await heard(two.client.losses());
    one.has.type("a name in a dialog");
    const asked = await heard(one.client.losses());
    const release = slowMark();
    const stop = new AbortController();
    const leaving = one.client.signOut(asked, stop.signal).catch(() => "cancelled");
    await settled();
    stop.abort();
    await settled();
    release();
    expect(await heard(leaving)).toBe("cancelled");
    await pass(3_000);
    expect(await heard(two.client.signOut(early))).not.toBe("done");
    expect([one.isOut(), two.isOut()]).toEqual([false, false]);
  });

  const slowly = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("in a tab without the box is told to every tab that left, however long the sign-out takes", async () => {
    const [one, two, three] = [await stored(), await guest(), await stored()];
    const asked = await heard(one.client.losses());
    const release = slowMark();
    server.answers["logout"] = () => slowly(5_000).then(() => new Response(null, { status: 204 }));
    const leaving = one.client.signOut(asked);
    await settled();
    two.has.type("pasted");
    disk.erasing = slowly(6_000);
    release();
    expect(await heard(leaving)).toBe("done");
    await until(() => disk.erased.length === 1);
    await pass(3_000);
    expect([one.others(), three.others()]).toEqual([1, 1]);
  });

  test("or that a tab without the box holds whose page answers nobody is told too", async () => {
    const [one, two] = [await stored(), await guest()];
    two.has.type("nobody counted this");
    two.has.save = () => new Promise(() => {});
    const asked = await heard(one.client.losses());
    expect(asked.texts[two.tab.id]).toBe(null);
    expect(await heard(one.client.signOut(asked))).toBe("done");
    await pass(5_000);
    expect(two.state()).toMatchObject({ session: "live", stayed: true });
    expect(one.others()).toBe(1);
  });

  test("in a tab that stayed at an earlier sign-out is not told again when that tab leaves", async () => {
    const [one, two, three] = [await stored(), await guest(), await guest()];
    const first = await heard(two.client.losses());
    three.has.save = async () => {
      three.has.save = async () => {};
      setTimeout(() => three.has.type("typed after the answer"));
    };
    expect(await heard(two.client.signOut(first))).toBe("done");
    await pass(3_000);
    expect([one.isOut(), three.isOut()]).toEqual([false, false]);
    expect([one.others(), two.others()]).toEqual([0, 1]);
    const again = await heard(one.client.losses());
    expect(await heard(one.client.signOut(again))).toBe("done");
    await until(three.isOut);
    await pass(3_000);
    expect(one.others()).toBe(0);
  });
});

const first = Number(import.meta.env["VITE_SEED"] ?? 1);
const count = Number(import.meta.env["VITE_SEEDS"] ?? 60);
const timeout = 300_000;
const steps = 80;
const met = new Set<string>();

const add = async (seed: number) => {
  for (const fate of await play(seed, steps)) {
    met.add(fate);
  }
};

test.each(Array.from({ length: count }, (_, n) => first + n))(
  "no text is lost without a word in order %i",
  { timeout },
  add,
);

test("the orders reach every end of a tab", { timeout }, async () => {
  const fates = [
    "a text",
    "a question that was cancelled",
    "a sign-out that was cancelled",
    "a question that came again",
    "a sign-out",
    "a silent tab",
    "a tab that never answers",
    "a tab that answered",
    "a tab that slept",
    "a tab that left with nothing",
    "a tab that left with an accepted text",
    "a tab that stayed signed in",
    "a tab that kept its page",
  ];
  const missing = () => fates.filter((fate) => !met.has(fate));
  for (let seed = first + count; missing().length > 0 && seed < first + count + 400; seed += 1) {
    await add(seed);
  }
  expect(missing()).toEqual([]);
});
