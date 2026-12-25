import { expect, test } from "vitest";
import type { StoredFile } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import { whereOf } from "./file.tsx";
import { addressOf, dayOf, plain, sizeOf, textOfHtml } from "./plain.ts";

test("a text from somebody else is one short line that turns nothing round", () => {
  expect(plain("invoice‮fdp.exe")).toBe("invoicefdp.exe");
  expect(plain("  a\n\tb ")).toBe("a b");
  expect(plain("x".repeat(5_000))).toHaveLength(500);
  expect(plain("서울 family 👩‍👩‍👧")).toBe("서울 family 👩‍👩‍👧");
});

test("only http and https are web addresses", () => {
  expect(addressOf(" https://example.org/a ")?.href).toBe("https://example.org/a");
  expect(addressOf("http://example.org")?.href).toBe("http://example.org/");
  for (const text of [
    "javascript:alert(1)",
    " \u0001javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,x",
    "blob:https://example.org/1",
    "file:///etc/passwd",
    "example.org",
    "",
  ]) {
    expect(addressOf(text), text).toBeNull();
  }
});

test("a note is shown as its text", () => {
  expect(textOfHtml("<p>One</p><p>Two &lt;b&gt; &amp;lt;</p>")).toBe("One\nTwo <b> &lt;");
  expect(textOfHtml('<img src=x onerror="a">text<script')).toBe("text");
});

test("a day and a size are short", () => {
  expect(dayOf("2026-03-04T12:00:00.000Z")).toBe("2026-03-04");
  expect(dayOf("not a day")).toBe("");
  expect([0, 7, 1_500, 482_113, 4_294_967_295].map(sizeOf)).toEqual([
    "0 B",
    "7 B",
    "1.5 kB",
    "482 kB",
    "4.3 GB",
  ]);
});

test("a file is on its way, on the device, only at the server or nowhere", () => {
  const stored = { filename: "a.pdf" } as StoredFile;
  const base = { version: null } as Base;
  const at = (value: StoredFile | null, device: Partial<Parameters<typeof whereOf>[0]["device"]>) =>
    whereOf({
      file: { text: "here", value, base, from: "server", kept: [] },
      device: { here: false, pinned: false, waiting: null, ...device },
    });
  expect(at(null, {})).toBe("none");
  expect(at(stored, {})).toBe("away");
  expect(at(stored, { here: true })).toBe("here");
  expect(at(stored, { here: true, pinned: true })).toBe("pinned");
  expect(at(stored, { pinned: true })).toBe("away");
  expect(at(null, { waiting: stored, here: true })).toBe("waits");
  expect(at(stored, { waiting: stored })).toBe("waits");
});
