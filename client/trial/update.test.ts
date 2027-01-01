import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { next, nextEdits } from "../test/migrations/next.ts";
import { update } from "./update.ts";

const schema = join(import.meta.dirname, "../src/core/schema.ts");

test("the next build adds a step to the schema of this one and says when it begins", () => {
  for (const step of [next, nextEdits]) {
    const [plugin] = update(step)();
    const transform = plugin?.transform as (code: string, id: string) => string;
    const changed = transform(readFileSync(schema, "utf8"), schema);
    expect(changed).toContain("create temp table slow as");
    expect(changed).toContain('new BroadcastChannel("migration").postMessage("begins");');
  }
});
