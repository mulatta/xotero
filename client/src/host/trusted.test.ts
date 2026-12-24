import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("only an address of the client itself starts a worker", async () => {
  const createPolicy = vi.fn();
  vi.stubGlobal("trustedTypes", { createPolicy });
  vi.stubGlobal("location", new URL("https://client.example/"));
  await import("./trusted.ts");
  const [name, rules] = createPolicy.mock.calls[0] ?? [];
  expect(name).toBe("default");
  expect(rules.createScriptURL("/assets/owner.js")).toBe("/assets/owner.js");
  expect(rules.createScriptURL("https://client.example/sw.js")).toBe(
    "https://client.example/sw.js",
  );
  for (const foreign of ["https://bucket.example/x.js", "data:text/javascript,1", "blob:x"]) {
    expect(rules.createScriptURL(foreign)).toBeNull();
  }
  expect(Object.keys(rules)).toEqual(["createScriptURL"]);
});

test("a browser without trusted types starts too", async () => {
  await expect(import("./trusted.ts")).resolves.toBeDefined();
});
