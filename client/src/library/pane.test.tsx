import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { live } from "../../test/situations.ts";
import { type Desk, DeskProvider } from "./desk.ts";
import { Pane } from "./pane.tsx";
import { only } from "./selection.ts";
import { fieldsOf } from "./types.ts";

const library = "01900000-0000-7000-8000-000000000001" as LibraryId;
const [beta, alpha] = [
  "01900000-0000-7000-8000-00000000000b",
  "01900000-0000-7000-8000-00000000000a",
] as [RecordId, RecordId];

const here = (value: unknown) => ({
  text: "here",
  value,
  base: { version: null },
  from: "server",
  kept: [],
});

const item = {
  kind: "item",
  record: beta,
  cells: Object.fromEntries(
    ["type", "creators", ...fieldsOf.document].map((field) => [field, here(null)]),
  ),
  trashed: here(null),
  tags: new Map(),
  collections: new Map(),
  links: new Map([[alpha, here(true)]]),
  unset: { version: null },
  children: [],
  added: { by: null, mine: true, at: null },
};

const related = {
  total: 1,
  rows: [{ record: alpha, title: "Alpha deltas", creators: "", year: null }],
};

function paneWith(list: typeof related | undefined, shown: object = item): string {
  const answers = (question: Question) =>
    question.ask === "record" ? shown : question.ask === "list" ? list : undefined;
  const client = { watch: (question: Question) => live(answers(question)) } as unknown as Client;
  const listed = { kind: "personal", state: "open", role: "owner", write: false } as const;
  const rights = rightsOf({ ...listed, files: true, writeFiles: false });
  const desk = { client, row: { library, rights } } as Desk;
  return renderToStaticMarkup(
    <DeskProvider value={desk}>
      <Pane
        pane={{ current: null }}
        selection={only({ record: beta, index: 0 })}
        collections={[]}
        toTitle={{ current: null }}
      />
    </DeskProvider>,
  );
}

const relatedOf = (html: string) => /Related items<\/h3>.*?(<ul[^>]*>.*?<\/ul>)/.exec(html)?.[1];

test("the related items say that they load until their titles are here", () => {
  const loading = relatedOf(paneWith(undefined));
  expect(loading).toContain('aria-busy="true"');
  expect(loading).not.toContain("Alpha deltas");
  const loaded = relatedOf(paneWith(related));
  expect(loaded).toContain('aria-busy="false"');
  expect(loaded).toContain("Alpha deltas");
});

const partOf = (html: string, title: string) =>
  new RegExp(`<section[^>]*><h3[^>]*>${title}</h3>.*?</section>`).exec(html)?.[0];

test("an entry in the trash keeps the notice of a relation and of a tag that were not taken", () => {
  const notTaken = { ...here(null), kept: ["01900000-0000-7000-8000-00000000000c"] };
  const trashed = { ...item, trashed: here(true) };
  const html = paneWith(
    { total: 0, rows: [] },
    { ...trashed, links: new Map([[alpha, notTaken]]), tags: new Map([["one more", notTaken]]) },
  );
  for (const title of ["Related items", "Tags"]) {
    const part = partOf(html, title);
    expect(part, title).toContain("A change of yours was not taken");
    expect(part, title).toContain("Decide");
    expect(part, title).not.toContain("Alpha deltas");
    expect(part, title).not.toContain("one more");
  }
  const quiet = paneWith({ total: 0, rows: [] }, { ...trashed, links: new Map() });
  expect(partOf(quiet, "Related items")).toBeUndefined();
  expect(partOf(quiet, "Tags")).toBeUndefined();
});
