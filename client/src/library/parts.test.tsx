import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { page } from "../../test/dom.ts";
import { live } from "../../test/situations.ts";
import { only } from "../ui/selection.ts";
import { Texts } from "../ui/typing.ts";
import { type Desk, DeskProvider } from "./desk.ts";
import { orderOf } from "./list.tsx";
import { Pane } from "./pane.tsx";
import { texts } from "./texts.ts";
import { fieldsOf } from "./types.ts";

const library = "01900000-0000-7000-8000-000000000001" as LibraryId;
const [item, other] = [
  "01900000-0000-7000-8000-00000000000b",
  "01900000-0000-7000-8000-00000000000a",
] as [RecordId, RecordId];
const here = (value: unknown) => ({ text: "here", value, base: { version: null }, kept: [] });

const toRead = {
  kind: "item",
  record: item,
  cells: {
    ...Object.fromEntries(["creators", ...fieldsOf.book].map((field) => [field, here(null)])),
    type: here("book"),
  },
  trashed: here(true),
  tags: new Map(),
  collections: new Map(),
  links: new Map(),
  children: [],
  added: { mine: true, at: null },
};

test("the bar counts a new relation while its list waits, also after an empty list", async () => {
  const { root, find } = page();
  const record = live<object>(toRead);
  const client = {
    watch: (question: Question) =>
      question.ask === "record"
        ? record
        : live(
            JSON.stringify(question).includes('"records":[]') ? { total: 0, rows: [] } : undefined,
          ),
  } as unknown as Client;
  const rights = rightsOf({
    kind: "personal",
    state: "open",
    role: "owner",
    write: true,
    files: true,
    writeFiles: false,
  });
  const desk = { client, typed: new Texts(), row: { library, rights } } as Desk;
  const shown = createRoot(root as unknown as HTMLElement);
  onTestFinished(() => shown.unmount());
  shown.render(
    <DeskProvider value={desk}>
      <Pane
        pane={{ current: null }}
        selection={only({ record: item, index: 0 })}
        order={orderOf(library, "all")}
        collections={[]}
        canTag={false}
        wish={null}
        onWish={() => {}}
      />
    </DeskProvider>,
  );
  const bar = () => {
    try {
      return find("nav", texts.parts.top).textContent;
    } catch {
      return null;
    }
  };
  await expect.poll(() => find("aside", "Book").textContent).toContain(texts.item.type);
  expect(bar()).toBeNull();
  record.set({ ...toRead, links: new Map([[other, here(true)]]) });
  await expect.poll(bar).toBe(`${texts.parts.top}${texts.parts.related} 1`);
});
