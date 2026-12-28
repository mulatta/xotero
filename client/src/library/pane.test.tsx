import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Question } from "../core/read.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { Early } from "../note/early.tsx";
import { live } from "../../test/situations.ts";
import { Form } from "../ui/form.ts";
import { untilInput, watchInputs } from "../ui/inputs.ts";
import { field, type Here, type Kind, Texts, Typing } from "../ui/typing.ts";
import { people } from "./creators.tsx";
import { type Desk, DeskProvider } from "./desk.ts";
import { lateEditor } from "./note-part.tsx";
import { orderOf } from "./list.tsx";
import { grant, Pane } from "./pane.tsx";
import { only, opening } from "../ui/selection.ts";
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
        order={orderOf(library, "all")}
        collections={[]}
        canTag={false}
        wish={null}
        onWish={() => {}}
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

const nobody = { total: 0, rows: [] };
const partsOf = (html: string) =>
  /<nav[^>]*aria-label="Parts of this entry"[^>]*>(.*?)<\/nav>/
    .exec(html)?.[1]
    ?.split(/<\/button>/)
    .map((button) => button.replace(/<[^>]*>/g, "").trim())
    .filter(Boolean);

describe("the parts of an entry", () => {
  const child = (record: string, kind: string, trashed: boolean) => ({
    record,
    kind,
    title: record,
    trashed,
  });
  const full = {
    ...item,
    children: [
      child("01900000-0000-7000-8000-0000000000c1", "note", false),
      child("01900000-0000-7000-8000-0000000000c2", "link", false),
      child("01900000-0000-7000-8000-0000000000c3", "note", true),
    ],
    tags: new Map([
      ["shore", here(true)],
      ["tide", here(true)],
      ["gone", here(false)],
    ]),
  };

  test("are named above the fields with what each holds", () => {
    const html = paneWith(related, full, new Texts(), true);
    expect(partsOf(html)).toEqual(["Top", "Files and notes 2", "Tags 2", "Related 1"]);
    expect(html.indexOf("Parts of this entry")).toBeLessThan(html.indexOf('class="fields"'));
  });

  test("are named also when they are empty, while the entry can be changed", () => {
    const empty = { ...item, links: new Map() };
    expect(partsOf(paneWith(nobody, empty, new Texts(), true))).toEqual([
      "Top",
      "Files and notes 0",
      "Tags 0",
      "Related 0",
    ]);
  });

  test("leave out what an entry to read does not show, and are not there without parts", () => {
    expect(partsOf(paneWith(nobody, { ...full, links: new Map() }))).toEqual([
      "Top",
      "Files and notes 2",
      "Tags 2",
    ]);
    const trashed = { ...full, trashed: here(true), tags: new Map() };
    expect(partsOf(paneWith(related, trashed, new Texts(), true))).toEqual([
      "Top",
      "Files and notes 2",
      "Related 1",
    ]);
    const bare = paneWith(nobody, { ...item, links: new Map() });
    expect(bare).toContain('class="fields"');
    expect(bare).not.toContain("<nav");
  });

  test("count the related items that the entry lists, so not those in the trash", () => {
    expect(partsOf(paneWith(nobody, full, new Texts(), true))).toEqual([
      "Top",
      "Files and notes 2",
      "Tags 2",
      "Related 0",
    ]);
    const toRead = paneWith(nobody, full);
    expect(partsOf(toRead)).toEqual(["Top", "Files and notes 2", "Tags 2"]);
    expect(partOf(toRead, "Related items")).toBeUndefined();
  });

  test("count every relation while the list of related items loads", () => {
    const loading = paneWith(undefined, full);
    expect(partsOf(loading)).toEqual(["Top", "Files and notes 2", "Tags 2", "Related 1"]);
    expect(relatedOf(loading)).toContain('aria-busy="true"');
  });

  test("count the related items past the first page of their list", () => {
    const others = Array.from(
      { length: 501 },
      (_, at) => `01900000-0000-7000-8000-${String(at).padStart(12, "0")}` as RecordId,
    );
    const links = new Map(others.map((other) => [other, here(true)]));
    const rows = others
      .slice(0, 500)
      .map((record) => ({ record, title: "", creators: "", year: null }));
    const html = paneWith({ total: 501, rows }, { ...full, links });
    expect(partsOf(html)).toEqual(["Top", "Files and notes 2", "Tags 2", "Related 501"]);
  });
});

describe("a wish to open an entry", () => {
  const paper = {
    kind: "attachment",
    record: alpha,
    parent: here(beta),
    trashed: here(false),
    file: here({ content_type: "application/pdf" }),
    device: { waiting: null },
  };
  const book = { kind: "item", record: beta, children: [{ kind: "attachment", record: alpha }] };
  const bare = { ...book, children: [] };
  const noteWith = (text: object) => ({ kind: "note", record: beta, cells: { text } });
  const settled = () => new Promise((done) => setTimeout(done));
  const page = new EventTarget();
  watchInputs(page);
  const press = () => page.dispatchEvent(new Event("keydown"));

  function wished(
    answer: object,
    {
      isReadOnly = false,
      hasField = true,
      isStill = untilInput(),
      place = live<number | null>(0),
    } = {},
  ) {
    const seen: string[] = [];
    const file = live<object>();
    const field = { focus: () => seen.push("a field") };
    const pane = {
      querySelector: () => (hasField ? field : null),
      focus: () => seen.push("the entry"),
    } as unknown as HTMLElement;
    const opened = (node: ReactNode) => (node as ReactElement<{ attachment: string }>).props;
    const desk = {
      client: { watch: () => file },
      row: { library, rights: { readFiles: true } },
      dialog: (node: ReactNode) => seen.push(`the file ${opened(node).attachment}`),
    } as unknown as Desk;
    const end = () => seen.push("the end");
    const { wish, hear } = opening(beta, isStill, place.get);
    place.subscribe(hear);
    const drop = grant(desk, pane, wish, answer as RecordAnswer, isReadOnly, end);
    return { seen, file, drop };
  }

  test("opens the PDF of its item when the files have answered, and ends then", async () => {
    const { seen, file } = wished(book);
    await settled();
    expect(seen).toEqual([]);
    file.set(paper);
    await expect.poll(() => seen).toEqual([`the file ${alpha}`, "the end"]);
  });

  test("opens the PDF once the list says that its row is there, after the file", async () => {
    const place = live<number | null>();
    const { seen, file } = wished(book, { place });
    file.set(paper);
    await settled();
    expect(seen).toEqual([]);
    place.set(3);
    expect(seen).toEqual([`the file ${alpha}`, "the end"]);
  });

  test("ends without opening when its row left the list, also when the row comes back", async () => {
    const place = live<number | null>();
    const { seen, file } = wished(book, { place });
    place.set(null);
    place.set(3);
    file.set(paper);
    await expect.poll(() => seen).toEqual(["the end"]);
  });

  test("takes no answer that comes after it was dropped", async () => {
    const { seen, file, drop } = wished(book);
    drop();
    file.set(paper);
    await settled();
    expect(seen).toEqual([]);
  });

  test("takes no answer that comes after a later input, also in the same turn", async () => {
    const { seen, file } = wished(book);
    press();
    file.set(paper);
    await settled();
    expect(seen).toEqual(["the end"]);
  });

  test("only ends when an input came between its making and its entry", async () => {
    const isStill = untilInput();
    press();
    const note = wished(noteWith(here("<p>Words</p>")), { isStill });
    const empty = wished(bare, { isReadOnly: true, hasField: false, isStill });
    await settled();
    expect([note.seen, empty.seen]).toEqual([["the end"], ["the end"]]);
  });

  test("goes into the editor of a note only when its text is here", () => {
    expect(wished(noteWith({ text: "on its way" })).seen).toEqual([]);
    expect(wished(noteWith(here("<p>Words</p>"))).seen).toEqual(["a field", "the end"]);
  });

  test("ends on the entry itself when nothing in it takes the focus", async () => {
    const read = { isReadOnly: true, hasField: false };
    for (const text of [{ text: "on its way" }, here("<p>Words</p>")]) {
      expect(wished(noteWith(text), read).seen).toEqual(["the entry", "the end"]);
    }
    const withoutField = wished(bare, read);
    await expect.poll(() => withoutField.seen).toEqual(["the entry", "the end"]);
    const withField = wished(bare);
    await expect.poll(() => withField.seen).toEqual(["a field", "the end"]);
  });
});

describe("a text that was not saved, in a library that the user may only read", () => {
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
