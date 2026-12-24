import { afterEach, expect, test, vi } from "vitest";
import { settings, settingsFrom } from "./settings.ts";

afterEach(() => vi.unstubAllGlobals());

test("the address of the server is an origin", () => {
  expect(settingsFrom({ api: "https://api.example/" })).toEqual({ api: "https://api.example" });
  expect(settingsFrom({ api: "https://api.example/v1?x=1" })).toEqual({
    api: "https://api.example",
  });
});

test.each([
  null,
  "https://api.example",
  {},
  { api: 1 },
  { api: "" },
  { api: "api.example" },
  { api: "javascript:alert(1)" },
])("%j names no server", (given) => {
  expect(settingsFrom(given)).toBeNull();
});

const answering = (answer: () => Response | Promise<Response>) =>
  vi.stubGlobal("fetch", async () => answer());

test("a missing or broken file is told apart from a site that is away", async () => {
  answering(() => new Response("", { status: 404 }));
  expect(await settings()).toBe("missing");
  answering(() => new Response("<!doctype html>"));
  expect(await settings()).toBe("missing");
  answering(() => Promise.reject(new TypeError("no network")));
  expect(await settings()).toBe("not reached");
  answering(() => Response.json({ api: "https://api.example" }));
  expect(await settings()).toEqual({ api: "https://api.example" });
});
