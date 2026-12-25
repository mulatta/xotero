import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { late, type Part } from "./late.ts";

const page = (build: string) => `<meta name="build" content="${build}" />`;
let served: () => Promise<Response>;

beforeEach(() => {
  served = () => Promise.reject(new TypeError("no answer"));
  vi.stubGlobal("document", { querySelector: () => ({ content: "mine" }) });
  vi.stubGlobal("fetch", () => served());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function followed(...answers: (string | Error)[]) {
  let asked = 0;
  const part = late(async () => {
    const answer = answers[asked] ?? "no more";
    asked += 1;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  const seen: Part<string>[] = [];
  part.state.subscribe(() => seen.push(part.state.get() as Part<string>));
  return { part, seen, asked: () => asked };
}

test("a part is asked for once and then stays", async () => {
  const { part, seen, asked } = followed("the reader");
  expect(part.state.get()).toEqual({ at: "coming" });
  await Promise.all([part.load(), part.load()]);
  await part.load();
  expect(asked()).toBe(1);
  expect(part.state.get()).toEqual({ at: "here", part: "the reader" });
  expect(seen.at(-1)).toBe(part.state.get());
});

test("a part that did not come is asked for again, and the screen hears of both", async () => {
  const { part, seen, asked } = followed(new TypeError("cut"), "the reader");
  await part.load();
  expect(part.state.get()).toEqual({ at: "failed", why: "not reached" });
  seen.length = 0;
  await part.load();
  expect(asked()).toBe(2);
  expect(seen).toEqual([{ at: "coming" }, { at: "here", part: "the reader" }]);
});

test.each([
  ["the server has another build", async () => new Response(page("next")), "another build"],
  ["the server has this build", async () => new Response(page("mine")), "failed"],
  ["the server is broken", async () => new Response(page("next"), { status: 502 }), "not reached"],
  ["something else answers", async () => new Response("Sign in to this network"), "not reached"],
] as const)("a part did not come and %s", async (_, answer, why) => {
  served = answer;
  const { part } = followed(new TypeError("cut"));
  await part.load();
  expect(part.state.get()).toEqual({ at: "failed", why });
});
