import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { live } from "../../test/situations.ts";
import { type LibraryId, limits } from "../api/generated.ts";
import type { Client } from "../host/tab.ts";
import { type Desk, DeskProvider } from "./desk.ts";
import { DeleteTagDialog, NameDialog, RenameTagDialog } from "./dialogs.tsx";

const library = "01900000-0000-7000-8000-000000000001" as LibraryId;

function asked(tag: string, items: number | null): string {
  const found = items === null ? undefined : { items: Array.from({ length: items }) };
  const client = { watch: () => live(found) } as unknown as Client;
  const desk = { client, row: { library } } as Desk;
  return renderToStaticMarkup(
    <DeskProvider value={desk}>
      <DeleteTagDialog tag={tag} onDelete={async () => null} />
    </DeskProvider>,
  );
}

test("the question before a tag is deleted has the whole name, and nothing that turns it round", () => {
  const longest = "a".repeat(limits.nameBytes);
  expect(asked(longest, 2)).toContain(`“${longest}” is taken off 2 items`);
  expect(asked(longest, null)).toContain(`“${longest}”`);
  expect(asked("invoice‮fdp  x", 1)).toContain("“invoicefdp\u00a0\u00a0x” is taken off 1 item,");
});

test("the questions before two tags that differ only in their spaces are deleted differ", () => {
  expect(asked("field notes", 1)).toContain("“field notes” is taken off 1 item,");
  expect(asked("field  notes", 1)).toContain("“field\u00a0\u00a0notes” is taken off 1 item,");
  expect(asked(" field notes ", 1)).toContain("“\u00a0field notes\u00a0” is taken off 1 item,");
});

test("the rename of a tag can be neither typed in nor saved before it knows the items", () => {
  const client = { watch: () => live(undefined) } as unknown as Client;
  const desk = { client, row: { library } } as Desk;
  const shown = renderToStaticMarkup(
    <DeskProvider value={desk}>
      <RenameTagDialog tag="ice" onName={async () => null} />
    </DeskProvider>,
  );
  expect(shown).toContain("Looking for the items that have “ice”");
  expect(shown).toMatch(
    /<input[^>]* readOnly=""[^>]* value="ice"|<input[^>]* value="ice"[^>]* readOnly=""/,
  );
  expect(shown).toMatch(/<button type="submit"[^>]* disabled=""[^>]*>Save</);
});

test("the rename of a tag says under the name what Save does with the name typed", () => {
  const client = { watch: () => live(undefined) } as unknown as Client;
  const desk = { client, row: { library } } as Desk;
  const shown = renderToStaticMarkup(
    <DeskProvider value={desk}>
      <NameDialog
        title="Rename"
        confirm="Save"
        name="snow"
        about={(name) => ["“ice” is on 1 item, counting the trash.", `No item has “${name}” yet.`]}
        onName={async () => null}
      />
    </DeskProvider>,
  );
  const [, told] = /<input[^>]* aria-describedby="([^"]+)"/.exec(shown) ?? [];
  expect(told).toBeDefined();
  expect(shown).toContain(
    `<div id="${told}"><p>“ice” is on 1 item, counting the trash.</p><p>No item has “snow” yet.</p></div>`,
  );
});
