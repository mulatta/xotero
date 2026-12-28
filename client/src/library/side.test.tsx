import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { live } from "../../test/situations.ts";
import type { LibraryId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { type Desk, DeskProvider } from "./desk.ts";
import { Side } from "./side.tsx";

const library = "01900000-0000-7000-8000-000000000001" as LibraryId;
const colour = { text: "here", value: null, base: { version: null }, from: "server", kept: [] };

function sideOf(write: boolean, tags = [{ tag: "ice", items: 2, color: colour }]): string {
  const answers = (question: Question) => (question.ask === "tags" ? tags : undefined);
  const client = { watch: (question: Question) => live(answers(question)) } as unknown as Client;
  const listed = { kind: "personal", state: "open", role: "owner", write } as const;
  const rights = rightsOf({ ...listed, files: true, writeFiles: false });
  const desk = { client, row: { library, rights } } as Desk;
  const nothing = () => {};
  return renderToStaticMarkup(
    <DeskProvider value={desk}>
      <Side
        collections={[]}
        scope="all"
        tags={[]}
        onScope={nothing}
        onTags={nothing}
        onCollect={nothing}
      />
    </DeskProvider>,
  );
}

test("a tag offers its actions in a library that the user may change, and none in one to read", () => {
  const mine = sideOf(true);
  expect(mine).toContain('aria-label="ice, 2 items"');
  expect(mine).toContain('aria-label="Actions for ice"');
  expect(mine).not.toContain("Colour of ice");
  const theirs = sideOf(false);
  expect(theirs).toContain('aria-label="ice, 2 items"');
  expect(theirs).not.toContain("Actions for ice");
});

test("two tags that differ only in their spaces look different, and nothing turns them round", () => {
  const names = ["field notes", "field  notes", " field notes\u202e"];
  const shown = sideOf(
    true,
    names.map((tag) => ({ tag, items: 1, color: colour })),
  );
  expect(shown).toContain('aria-label="field notes, 1 item"');
  expect(shown).toContain('aria-label="field\u00a0\u00a0notes, 1 item"');
  expect(shown).toContain('aria-label="\u00a0field notes, 1 item"');
  expect(shown).toContain('title="field\u00a0\u00a0notes"');
  expect(shown).toContain('aria-label="Actions for field\u00a0\u00a0notes"');
  expect(shown).toContain(">field\u00a0\u00a0notes</bdi>");
  expect(shown.replaceAll(/data-stop="[^"]*"/g, "")).not.toContain("\u202e");
});
