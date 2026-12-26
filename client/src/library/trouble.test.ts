import { describe, expect, test, vi } from "vitest";
import { stateWith } from "../../test/situations.ts";
import type { Client, Trouble } from "../host/tab.ts";
import { blockedBy, stopsAll, translate, wordsOf } from "./trouble.ts";

const every: readonly Trouble[] = [
  { why: "offline" },
  { why: "not reached" },
  { why: "missing" },
  { why: "busy", seconds: 7 },
  { why: "slow" },
  { why: "signed out" },
  { why: "denied" },
  { why: "no library" },
  { why: "too old" },
  { why: "failed" },
  { why: "identifier" },
  { why: "too large" },
  { why: "another build" },
  { why: "unreadable" },
  { why: "refused", rule: "status" },
  { why: "refused", rule: "limit" },
  { why: "refused", rule: "field" },
];

describe("a trouble with the translation service", () => {
  test("has words of its own for each reason", () => {
    const said = every.map((trouble) => wordsOf(trouble, "convert"));
    expect(new Set(said).size).toBe(every.length);
    expect(wordsOf({ why: "busy", seconds: 7 }, "lookup")).toContain("7 seconds");
    expect(wordsOf({ why: "busy", seconds: 1 }, "lookup")).toContain("1 second.");
  });

  test("of a service that failed on a file says that the file may be the cause", () => {
    const said = (trouble: Trouble) => wordsOf(trouble, "convert");
    expect(said({ why: "unreadable" })).toContain("It is damaged");
    const failed = said({ why: "refused", rule: "status" });
    expect(failed).toBe(
      "The service failed on this file. The file may be damaged, or the service has a fault. Try again.",
    );
    expect(said({ why: "refused", rule: "broken" })).toBe(failed);
  });

  test("with the form of an identifier leaves a way to add the item", () => {
    expect(wordsOf({ why: "identifier" }, "lookup")).toContain("add the item by hand");
  });

  test("of one identifier does not stop the others", () => {
    const going = every.filter((trouble) => !stopsAll(trouble)).map(({ why }) => why);
    expect([...new Set(going)]).toEqual(["slow", "identifier", "too large", "refused"]);
  });

  test("is known before a question when the device knows it", () => {
    expect(blockedBy(stateWith({}))).toBeNull();
    expect(blockedBy(undefined)).toBeNull();
    expect(blockedBy(stateWith({ online: false }))).toEqual({ why: "offline" });
    expect(blockedBy(stateWith({ session: "ended" }))).toEqual({ why: "signed out" });
    expect(blockedBy(stateWith({ tooOld: true }))).toEqual({ why: "too old" });
  });

  test("is said also when the client itself fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = { translate: () => Promise.reject(new Error("disk full")) } as unknown as Client;
    expect(await translate(client, "convert", { body: "" })).toEqual({
      answer: null,
      trouble: { why: "failed" },
    });
    vi.restoreAllMocks();
  });
});
