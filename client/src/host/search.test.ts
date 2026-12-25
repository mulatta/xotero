import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connect, online } from "../../test/online.ts";
import { homeId } from "../../test/rows.ts";
import { openTab, pass, refusal, reset, type Tab, until } from "../../test/tabs.ts";
import type { RecordId } from "../api/generated.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const river = "01a28dbe-7900-7c1a-9e44-000000000001" as RecordId;
let one: Tab;
let asked: { words: string | null; token: string | null }[];
let answers: (() => Response | Promise<Response>)[];

beforeEach(async () => {
  reset();
  connect();
  asked = [];
  answers = [];
  const others = globalThis.fetch as (address: URL, init: RequestInit) => Promise<Response>;
  vi.stubGlobal("fetch", async (address: URL, init: RequestInit) => {
    const { pathname, searchParams } = new URL(address);
    if (pathname !== `/v1/libraries/${homeId}/search`) {
      return others(address, init);
    }
    const token = new Headers(init.headers).get("Authorization");
    asked.push({ words: searchParams.get("q"), token });
    return (answers.shift() ?? (() => Response.json({ attachments: [river], more: false })))();
  });
  one = await openTab();
  const libraries = one.client.watch({ ask: "libraries" });
  libraries.subscribe(() => {});
  await until(() => libraries.get()?.some(({ shown }) => shown) === true);
});
afterEach(async () => {
  one.client.close();
  await pass(5_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const search = async (words: string) => {
  let found: Awaited<ReturnType<typeof one.client.search>> | undefined;
  void one.client.search(homeId, words).then((answer) => {
    found = answer;
  });
  await until(() => found !== undefined, 60_000);
  return found;
};
const tokenOf = (n: number) => `Bearer ${online.session(n).current.accessToken}`;

describe("a search in the text of the files", () => {
  test("asks the server with the words of the user", async () => {
    expect(await search('"citation graph" -draft')).toEqual({ attachments: [river], more: false });
    expect(asked).toEqual([{ words: '"citation graph" -draft', token: tokenOf(1) }]);
  });

  test("tells an empty answer from a refused, a slow and a missing one", async () => {
    answers = [
      () => Response.json({ attachments: [], more: false }),
      () => refusal(403, "denied"),
      () => refusal(503),
      () => refusal(500),
      () => {
        throw new TypeError("no network");
      },
    ];
    expect(await search("a")).toEqual({ attachments: [], more: false });
    const why = [];
    for (const words of ["b", "c", "d", "e"]) {
      why.push(await search(words));
    }
    expect(why).toEqual(
      ["denied", "slow", "slow", "not reached"].map((why) => ({ attachments: null, why })),
    );
  });

  test("goes on after the session was refreshed", async () => {
    const before = tokenOf(1);
    answers = [() => refusal(401)];
    expect(await search("a")).toEqual({ attachments: [river], more: false });
    expect(asked.map(({ token }) => token)).toEqual([before, tokenOf(1)]);
    expect(tokenOf(1)).not.toBe(before);
  });

  test("says when the session has ended", async () => {
    online.session(1).state = "ended";
    answers = [() => refusal(401), () => refusal(401)];
    expect(await search("a")).toEqual({ attachments: null, why: "signed out" });
  });

  test("stops the client when the server finds it too old", async () => {
    const state = one.client.watch({ ask: "state" });
    state.subscribe(() => {});
    answers = [() => refusal(426, "client_too_old")];
    const found = await search("a");
    expect([found, state.get()?.tooOld]).toEqual([{ attachments: null, why: "too old" }, true]);
  });
});
