import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { Early } from "../note/early.tsx";
import { live } from "../../test/situations.ts";
import { Form } from "../ui/form.ts";
import { field, type Here, type Kind, Texts, Typing } from "../ui/typing.ts";
import { people } from "./creators.tsx";
import { type Desk, DeskProvider } from "./desk.ts";
import { lateEditor } from "./note-part.tsx";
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

function paneWith(
  list: typeof related | undefined,
  shown: object = item,
  typed = new Texts(),
  write = false,
): string {
  const answers = (question: Question) =>
    question.ask === "record" ? shown : question.ask === "list" ? list : undefined;
  const client = { watch: (question: Question) => live(answers(question)) } as unknown as Client;
  const listed = { kind: "personal", state: "open", role: "owner", write } as const;
  const rights = rightsOf({ ...listed, files: true, writeFiles: false });
  const desk = { client, typed, row: { library, rights } } as Desk;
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
  const html = paneWith(related, {
    ...trashed,
    links: new Map([[alpha, notTaken]]),
    tags: new Map([["one more", notTaken]]),
  });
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

describe("a text that was not saved, in a library that the user may only read", () => {
  const nobody = { total: 0, rows: [] };
  const refused = async <V, C>(key: string, kind: Kind<V, C>, before: C, value: V) => {
    const typed = new Texts();
    const cell = here(before) as unknown as Here<C>;
    const make = () => new Typing(kind, cell, async () => ({ why: "It is too long." }));
    typed.of(`${beta} ${key}`, make).change(value);
    await typed.save();
    return typed;
  };

  test("stays in its field, which takes no input, until it is discarded", async () => {
    expect(paneWith(nobody)).not.toContain("Extra");
    const typed = await refused("extra", field, null, "A long text");
    const html = paneWith(nobody, item, typed);
    expect(html).toMatch(/<textarea[^>]* readOnly=""[^>]*>A long text<\/textarea>/);
    expect(html).toContain("It is too long.");
    typed.cancel();
    expect(paneWith(nobody, item, typed)).not.toContain("Extra");
  });

  test("stays in the names of the creators", async () => {
    expect(partOf(paneWith(nobody), "Creators")).toBeUndefined();
    const typed = await refused("creators", people, null, [{ role: "author", family: "Reyes" }]);
    const part = partOf(paneWith(nobody, item, typed), "Creators");
    expect(part).toMatch(/<select[^>]* disabled=""/);
    expect(part).toMatch(/<input[^>]* readOnly=""[^>]* value="Reyes"/);
    expect(part).toContain("It is too long.");
    expect(part).not.toMatch(/Add a creator|Actions/);
  });

  test("can be reached with a key when it took the last creator off", async () => {
    const stored = [{ role: "author" as const, family: "Reyes" }];
    const typed = await refused("creators", people, stored, []);
    const shown = { ...item, cells: { ...item.cells, creators: here(stored) } };
    expect(partOf(paneWith(nobody, shown, typed), "Creators")).toMatch(
      /<fieldset[^>]* tabindex="0"/i,
    );
  });

  test("stays in the field for a tag", async () => {
    expect(partOf(paneWith(nobody), "Tags")).toBeUndefined();
    const typed = await refused("tag", field, "", "A long tag");
    const part = partOf(paneWith(nobody, item, typed), "Tags");
    expect(part).toMatch(/<input[^>]* readOnly=""[^>]* value="A long tag"/);
    expect(part).toContain("It is too long.");
  });

  const note = {
    ...item,
    kind: "note",
    cells: { text: here("<p>The stored text</p>"), parent: here(null) },
  };

  const paragraph = async (typed: Texts) => {
    const early = typed.of(`${beta} early`, () => new Early());
    early.put({ text: "Typed early" });
    await early.send(async () => "It is too long.");
  };
  const address = async (typed: Texts) =>
    typed
      .of(`${beta} link`, () => new Form<object | null>(null))
      .change({ first: "", href: "https://example.org/typed" });

  test("leaves nothing behind when a note is only read", () => {
    const typed = new Texts();
    expect(paneWith(nobody, note, typed)).toContain("The stored text");
    const made = new Early();
    expect(typed.of(`${beta} early`, () => made)).toBe(made);
  });

  const text = async (typed: Texts) => {
    const [{ noteText }, { docOf }] = await Promise.all([
      import("./note.tsx"),
      import("../note/doc.ts"),
    ]);
    const { doc } = docOf([{ tag: "p", attrs: {}, children: ["The typed text"] }]);
    const cell = here("<p>The stored text</p>") as unknown as Here<string>;
    const make = () => new Typing(noteText, cell, async () => ({ why: "It is over." }));
    typed.of(`${beta} text`, make).change(doc);
    await typed.save();
  };
  const lossy = "<p>The stored text</p><table><tr><td>12</td></tr></table>";
  const asked = { ...note, cells: { ...note.cells, text: here(lossy) } };
  const kinds = {
    text: [text, "<p>The typed text</p>", "It is over."],
    paragraph: [paragraph, ' readOnly="">Typed early</textarea>', "It is too long."],
    address: [address, ' readOnly="" aria-invalid="false" value="https://example.org/typed"'],
  } as const;
  const each = [
    ["paragraph"],
    ["address"],
    ["paragraph", "address"],
    ["text"],
    ["text", "paragraph"],
    ["text", "address"],
    ["text", "paragraph", "address"],
  ] as const;

  test.each([
    ...each.map((held) => ["to read", held] as const),
    ...each.slice(0, 3).map((held) => ["that asks about its parts", held] as const),
  ])("is on the screen in a note %s with the %s", async (pane, held) => {
    await lateEditor.load();
    const typed = new Texts();
    for (const kind of held) {
      await kinds[kind][0](typed);
    }
    expect(typed.open).toBe(held.length);
    const isAsked = pane !== "to read";
    const html = paneWith(nobody, isAsked ? asked : note, typed, isAsked);
    expect(html.includes("Edit without these parts")).toBe(isAsked);
    for (const [kind, [, ...shown]] of Object.entries(kinds)) {
      const isHeld = held.some((one) => one === kind);
      expect([kind, ...shown.map((part) => html.includes(part))]).toEqual([
        kind,
        ...shown.map(() => isHeld),
      ]);
    }
    expect(html.includes("The stored text")).toBe(!held.some((kind) => kind === "text"));
    expect(html).not.toMatch(/Set the link|toolbar|You can type/);
  });
});
