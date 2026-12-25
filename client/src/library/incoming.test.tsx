import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { FoundItem } from "../api/generated.ts";
import { incomingOf } from "./adding.ts";
import { LeftOut } from "./incoming.tsx";

test("the preview names the fields and types that this client does not know", () => {
  const values = { type: "hologram", title: "Rivers", scale: "1:100" };
  const newer = incomingOf({ values, tags: [], notes: [] } as unknown as FoundItem);
  const known = incomingOf({ values: { type: "book" }, tags: [], notes: [] });
  const shown = (...items: Parameters<typeof LeftOut>[0]["items"]) =>
    renderToStaticMarkup(<LeftOut items={items} places={0} />);
  expect(shown(known, newer)).toContain("does not know: hologram, scale.");
  expect(shown(known)).not.toContain("does not know");
});
