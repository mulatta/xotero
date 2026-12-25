import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connect, online } from "../../test/online.ts";
import { homeId, recordId } from "../../test/rows.ts";
import { openTab, pass, refusal, reset, type Tab, until } from "../../test/tabs.ts";
import type { Calls } from "../api/generated.ts";
import type { Translated, Translation } from "./translation.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

const paths = {
  "/v1/lookup": "lookup",
  "/v1/convert": "convert",
  [`/v1/libraries/${homeId}/export`]: "export",
} as const;
const found = {
  items: [{ values: { type: "book", title: "Rivers" }, tags: [], notes: [] }],
  dropped: { fields: [], files: 0 },
};
let one: Tab;
let asked: { route: string; body: unknown; token: string | null }[];
let answers: (() => Response | Promise<Response>)[];

beforeEach(async () => {
  reset();
  connect();
  asked = [];
  answers = [];
  const others = globalThis.fetch as (address: URL, init: RequestInit) => Promise<Response>;
  vi.stubGlobal("fetch", async (address: URL, init: RequestInit) => {
    const route = paths[new URL(address).pathname as keyof typeof paths];
    if (route === undefined) {
      return others(address, init);
    }
    asked.push({ route, body: init.body, token: new Headers(init.headers).get("Authorization") });
    const answer = (answers.shift() ?? (() => Response.json(found)))();
    const given = Promise.withResolvers<Response>();
    init.signal?.addEventListener("abort", () => given.reject(new Error("aborted")));
    void Promise.resolve(answer).then(given.resolve, given.reject);
    return given.promise;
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

async function translate<R extends Translation>(
  route: R,
  request: Calls[R]["request"],
): Promise<Translated<R> | undefined> {
  let answer: Translated<R> | undefined;
  void one.client.translate(route, request).then((given) => {
    answer = given;
  });
  await until(() => answer !== undefined, 400_000);
  return answer;
}
const lookup = () => translate("lookup", { body: { identifier: "10.1234/a" } });
const tokenOf = (n: number) => `Bearer ${online.session(n).current.accessToken}`;
const troubled = (trouble: object) => ({ answer: null, trouble });

describe("a question to the translation service", () => {
  test("goes to the server with what the user gave, and brings its answer", async () => {
    answers = [
      () => Response.json(found),
      () => Response.json(found),
      () => new Response("TY  - BOOK\n", { headers: { "Content-Type": "text/plain" } }),
    ];
    const body = { records: [recordId(1)], format: "ris" as const };
    expect(await lookup()).toEqual({ answer: found });
    expect(await translate("convert", { body: "TY  - BOOK" })).toEqual({ answer: found });
    expect(await translate("export", { params: { library: homeId }, body })).toEqual({
      answer: "TY  - BOOK\n",
    });
    const token = tokenOf(1);
    expect(asked).toEqual([
      { route: "lookup", body: '{"identifier":"10.1234/a"}', token },
      { route: "convert", body: "TY  - BOOK", token },
      { route: "export", body: JSON.stringify(body), token },
    ]);
  });

  test("tells each reason of a refusal from the others", async () => {
    const again = (seconds: string, code?: string) =>
      new Response(code === undefined ? null : JSON.stringify({ code }), {
        status: 503,
        headers: { "Retry-After": seconds },
      });
    const cases: [() => Response, object][] = [
      [() => again("3", "translation_busy"), { why: "busy", seconds: 3 }],
      [() => refusal(503, "translation_busy"), { why: "busy", seconds: 1 }],
      [() => again("2"), { why: "busy", seconds: 2 }],
      [() => refusal(503, "translation_missing"), { why: "missing" }],
      [() => refusal(504, "translation_slow"), { why: "slow" }],
      [() => refusal(504), { why: "slow" }],
      [() => refusal(400, "identifier"), { why: "identifier" }],
      [() => refusal(413), { why: "too large" }],
      [() => refusal(422, "file_unreadable"), { why: "unreadable" }],
      [() => refusal(403, "denied"), { why: "denied" }],
      [() => refusal(404), { why: "no library" }],
      [() => refusal(503), { why: "failed" }],
      [() => refusal(500), { why: "failed" }],
      [
        () => Response.json({ code: "translation_refused", rule: "field" }, { status: 502 }),
        { why: "refused", rule: "field" },
      ],
      [() => new Response("<html>sign in to the network</html>"), { why: "not reached" }],
      [
        () => {
          throw new TypeError("no network");
        },
        { why: "not reached" },
      ],
    ];
    for (const [answer, trouble] of cases) {
      answers = [answer];
      expect(await lookup()).toEqual(troubled(trouble));
    }
    expect(asked).toHaveLength(cases.length);
  });

  test("goes on after the session was refreshed, and says when it has ended", async () => {
    const before = tokenOf(1);
    answers = [() => refusal(401)];
    expect(await lookup()).toEqual({ answer: found });
    expect(asked.map(({ token }) => token)).toEqual([before, tokenOf(1)]);
    online.session(1).state = "ended";
    answers = [() => refusal(401), () => refusal(401)];
    expect(await lookup()).toEqual(troubled({ why: "signed out" }));
    asked = [];
    expect(await lookup()).toEqual(troubled({ why: "signed out" }));
    expect(asked).toEqual([]);
  });

  test("is not sent without a connection, and not sent later", async () => {
    one.connect(false);
    await pass(250);
    expect(await lookup()).toEqual(troubled({ why: "offline" }));
    one.connect(true);
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(await lookup()).toEqual({ answer: found });
  });

  test("waits longer than the server lets a request wait and work", async () => {
    answers = [
      () =>
        new Promise((resolve) => setTimeout(() => resolve(Response.json(found) as never), 65_000)),
    ];
    expect(await lookup()).toEqual({ answer: found });
  });

  test("stops the client when the server finds it too old", async () => {
    const state = one.client.watch({ ask: "state" });
    state.subscribe(() => {});
    answers = [() => refusal(426, "client_too_old")];
    expect(await lookup()).toEqual(troubled({ why: "too old" }));
    await until(() => state.get()?.tooOld === true);
  });
});
