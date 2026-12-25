import { expect, test } from "vitest";
import { line, pdf } from "../../test/pdf.ts";

test("a worker counts bytes only once it reads a text, and never unpacks with the browser", async () => {
  const [bytes, map] = [globalThis.Uint8Array, globalThis.Map];
  const { textsOf } = await import("./pdf.ts");

  expect(globalThis.Uint8Array).toBe(bytes);
  expect(globalThis.Map).toBe(map);
  expect("DecompressionStream" in globalThis).toBe(false);

  for await (const _ of textsOf(new Blob([pdf([line("a page")])]))) {
    expect(globalThis.Uint8Array).not.toBe(bytes);
    expect(globalThis.Map).not.toBe(map);
  }
});
