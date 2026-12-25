import { describe, expect, test, vi } from "vitest";
import { homeId, recordId } from "../../test/rows.ts";
import { type FoundItem, fields, type ItemType, itemTypes } from "../api/generated.ts";
import { broken, type Draft } from "../core/command.ts";
import type { Client, Saved } from "../host/tab.ts";
import {
  addFound,
  fileNamesIn,
  identifiersOf,
  incomingOf,
  linesWithout,
  mayAdd,
  readReferences,
} from "./adding.ts";
import { partsOf } from "./note.tsx";

const none = { version: null };
const found = (more: Partial<FoundItem> = {}): FoundItem => ({
  values: { type: "article", title: "Rivers" },
  tags: [],
  notes: [],
  ...more,
});

function opened(edit?: (drafts: Draft[]) => Promise<Saved>) {
  const batches: Draft[][] = [];
  let made = 0;
  const client = {
    newRecord: () => {
      made += 1;
      return recordId(900 + made);
    },
    edit: async (_: unknown, drafts: Draft[]): Promise<Saved> => {
      batches.push(drafts);
      return (await edit?.(drafts)) ?? { saved: true, fates: [] };
    },
  } as unknown as Client;
  return { at: { client, library: homeId }, batches };
}

async function draftsOf(given: FoundItem, collection = null as ReturnType<typeof recordId> | null) {
  const { at, batches } = opened();
  await addFound(at, [incomingOf(given)], collection);
  expect(batches.flat().map(broken)).toEqual(batches.flat().map(() => null));
  return batches.flat();
}

describe("the identifiers of a text", () => {
  test("are one for each line, without the prefix and the hyphens that the server refuses", () => {
    for (const [line, wanted] of [
      ["10.1234/example.5678", "10.1234/example.5678"],
      ["  doi:10.1234/abc ", "10.1234/abc"],
      ["DOI: 10.1234/abc.", "10.1234/abc"],
      ["https://doi.org/10.1234/abc", "10.1234/abc"],
      ["http://dx.doi.org/10.1002/%28SICI%291097%3C1%3E", "10.1002/(SICI)1097<1>"],
      ["https://doi.org/10.1234/%zz", "10.1234/%zz"],
      ["978-0-306-40615-7", "9780306406157"],
      ["ISBN 978 0 306 40615 7", "9780306406157"],
      ["ISBN-13: 978\u20110\u2011306\u201140615\u20117", "9780306406157"],
      ["isbn-10 0-8044-2957-x", "080442957X"],
      ["PMID: 123456", "123456"],
      ["https://pubmed.ncbi.nlm.nih.gov/123456/", "123456"],
      ["arXiv:2301.12345v2 [cs.LG]", "2301.12345v2"],
      ["https://arxiv.org/abs/2301.12345", "2301.12345"],
      ["https://arxiv.org/pdf/2301.12345v1.pdf", "2301.12345v1"],
    ]) {
      expect(identifiersOf(line as string), line).toEqual([wanted]);
    }
  });

  test("leave a line that has none of the forms as it is, so that the answer names it", () => {
    expect(identifiersOf("rivers of the north")).toEqual(["rivers of the north"]);
    expect(identifiersOf("https://example.org/a-b")).toEqual(["https://example.org/a-b"]);
  });

  test("leave out empty lines and lines that name the same", () => {
    expect(identifiersOf("\r\n10.1234/a\r\n\n doi:10.1234/a\r1234\n")).toEqual([
      "10.1234/a",
      "1234",
    ]);
    expect(identifiersOf(" \n ")).toEqual([]);
  });
});

test("a text loses the lines that are done, and keeps the others as they were typed", () => {
  const text = "doi:10.1234/a\r\n\n PMID: 12 \nno identifier\n978-0-306-40615-7";
  const without = (...done: string[]) => linesWithout(text, (one) => done.includes(one));
  expect(without("10.1234/a", "9780306406157")).toBe(" PMID: 12 \nno identifier");
  expect(without("10.1234/a", "12", "no identifier", "9780306406157")).toBe("");
});

describe("a found item becomes commands", () => {
  const texts = Object.entries(fields.item).flatMap(([name, form]) =>
    form === "text" ? [name] : [],
  );
  test.each(texts)("with its field %s", async (name) => {
    const values = { type: "report", [name]: "A <b>value</b>\nof two lines" } as const;
    expect(await draftsOf(found({ values }))).toEqual([
      { type: "item.create", item: recordId(901), values },
    ]);
  });

  test.each([...itemTypes])("of the type %s", async (type) => {
    expect(await draftsOf(found({ values: { type } }))).toEqual([
      { type: "item.create", item: recordId(901), values: { type } },
    ]);
  });

  test("with its creators in their order and each of their forms", async () => {
    const creators = [
      { role: "author", family: "Doe", given: "Jane" },
      { role: "editor", family: "Kim" },
      { role: "translator", name: "Example Consortium" },
      { role: "contributor", name: "Ada" },
    ] as const;
    const values = { type: "book" as const, creators: [...creators] };
    expect(await draftsOf(found({ values }))).toMatchObject([{ values: { creators } }]);
  });

  test("with one command for each tag", async () => {
    expect((await draftsOf(found({ tags: ["first tag", "한국어"] }))).slice(1)).toEqual([
      { type: "item.tag", item: recordId(901), tag: "first tag", present: true, base: none },
      { type: "item.tag", item: recordId(901), tag: "한국어", present: true, base: none },
    ]);
  });

  test("with one note below it for each text", async () => {
    const notes = ["<p>One</p>", "Two & <em>three</em>"];
    expect((await draftsOf(found({ notes }))).slice(1)).toEqual([
      {
        type: "note.create",
        note: recordId(902),
        parent: recordId(901),
        values: { text: "<p>One</p>" },
      },
      {
        type: "note.create",
        note: recordId(903),
        parent: recordId(901),
        values: { text: "Two &amp; <em>three</em>" },
      },
    ]);
  });

  test("in the collection that is open", async () => {
    expect((await draftsOf(found(), recordId(9))).at(-1)).toEqual({
      type: "item.collect",
      item: recordId(901),
      collection: recordId(9),
      present: true,
      base: none,
    });
  });

  test("without the hostile parts of a note, which it names", async () => {
    const notes = [
      '<p onclick="steal()">Words <script>steal()</script></p>',
      '<a href="javascript:steal()">link</a>',
      "<style>p { color: red }</style>",
    ];
    const { removed } = incomingOf(found({ notes }));
    expect(partsOf(removed)).toBe(
      "the attribute onclick, the element script, links that are no web address, the element style",
    );
    const stored = JSON.stringify(await draftsOf(found({ notes })));
    expect(stored).toContain("Words");
    expect(stored).not.toMatch(/steal|script|onclick|style/);
    expect(await draftsOf(found({ notes }))).toHaveLength(3);
    expect(incomingOf(found({ notes: ["<p>Words</p>"] })).removed.size).toBe(0);
  });

  test("without a field or a type that this client does not know, which it names", async () => {
    const newer = found({
      values: { type: "hologram" as ItemType, title: "Rivers", scale: "1:100" } as never,
    });
    expect(incomingOf(newer).unknown).toEqual(["hologram", "scale"]);
    expect(await draftsOf(newer)).toEqual([
      { type: "item.create", item: recordId(901), values: { type: "document", title: "Rivers" } },
    ]);
    expect(incomingOf(found()).unknown).toEqual([]);
  });
});

describe("many found items", () => {
  test("go out in edits of 200 commands, and no item is split", async () => {
    const { at, batches } = opened();
    const items = Array.from({ length: 150 }, () => incomingOf(found({ tags: ["a", "b"] })));
    const large = incomingOf(found({ tags: Array.from({ length: 300 }, (_, n) => `tag ${n}`) }));
    const { count, last, why } = await addFound(at, [...items, large, ...items], null);
    expect([count, last, why]).toEqual([301, recordId(900 + 301), null]);
    const sizes = batches.map(({ length }) => length);
    expect(sizes).toEqual([198, 198, 54, 301, 198, 198, 54]);
    for (const batch of batches) {
      const made = new Set(batch.flatMap((one) => (one.type === "item.create" ? [one.item] : [])));
      expect(batch.every((one) => "item" in one && made.has(one.item))).toBe(true);
    }
  });

  test("stop at a full disk, and say how many are stored", async () => {
    let left = 2;
    const { at } = opened(async () => {
      left -= 1;
      return left < 0 ? { saved: false, why: "disk full" } : { saved: true, fates: [] };
    });
    const items = Array.from({ length: 500 }, () => incomingOf(found()));
    const { count, last, why } = await addFound(at, items, null);
    expect([count, last]).toEqual([400, recordId(900 + 400)]);
    expect(why).toContain("disk is full");
  });
});

describe("a file of references", () => {
  const file = (content: string | Uint8Array<ArrayBuffer>, name = "refs.ris") =>
    new File([content], name);

  test("is read as text, with or without a mark at its start", async () => {
    const ris = "TY  - JOUR\r\nTI  - 강\r\nER  - \r\n";
    expect(await readReferences(file(ris))).toEqual({ text: ris });
    expect(await readReferences(file(`\ufeff${ris}`))).toEqual({ text: ris });
    const bibtex = "% made by hand\n@Article{doe,\n title = {A}\n}";
    expect(await readReferences(file(bibtex))).toEqual({ text: bibtex });
  });

  test("is refused on the device with the reason, before anything is sent", async () => {
    const large = file("TY  - JOUR\n");
    Object.defineProperty(large, "size", { value: 1_048_577 });
    const read = vi.spyOn(large, "arrayBuffer");
    expect(await readReferences(large)).toEqual({ why: "too large" });
    expect(read).not.toHaveBeenCalled();
    expect(await readReferences(file(""))).toEqual({ why: "empty" });
    expect(await readReferences(file(new Uint8Array([0x54, 0x59, 0xe9])))).toEqual({
      why: "encoding",
    });
    expect(await readReferences(file("Dear reader,\nthis is a letter."))).toEqual({
      why: "format",
    });
    const gone = file("TY  - JOUR\n");
    vi.spyOn(gone, "arrayBuffer").mockRejectedValue(new Error("a folder"));
    expect(await readReferences(gone)).toEqual({ why: "unread" });
  });

  test("of the largest size is taken", async () => {
    const start = "TY  - JOUR\n";
    const whole = start + " ".repeat(1_048_576 - start.length);
    expect(await readReferences(file(whole))).toEqual({ text: whole });
  });

  test("names the places that point to a file, which no answer brings", () => {
    const ris = "TY  - JOUR\nL1  - file:///a.pdf\nL2  - \nL4  - b.png\nUR  - https://a.example\n";
    expect(fileNamesIn(ris)).toBe(2);
    const bibtex = "@book{a,\n file = {A:/a.pdf:application/pdf},\n title = {file = {x}}\n}";
    expect(fileNamesIn(bibtex)).toBe(1);
    expect(fileNamesIn('@book{a, title = {A},\nFile="a.pdf"}')).toBe(1);
    expect(fileNamesIn("@book{a,\n title = {A}\n}")).toBe(0);
  });

  test.each([
    [
      "an entry on one line",
      "@article{a, title={A}, year={2020}, file={Full:/a.pdf:application/pdf}}",
      1,
    ],
    ["the comma first", "@article{a\n , title = {A}\n , file = {/a.pdf}\n}", 1],
    ["no space at all", "@book{a,title={A},file={/a.pdf}}", 1],
    ["the field pdf", "@article{a,\n pdf = {/a.pdf}\n}", 1],
    ["the field path", "@article{a,\n path = {/a.pdf}\n}", 1],
    [
      "the field sentelink, twice",
      "@book{a, Sentelink = {a.pdf,Sente}, Sentelink = {b.pdf,Sente}}",
      2,
    ],
    ["round brackets", '@book(a, title = "A (1)", file = "/a.pdf")', 1],
    ["a name for the text", "@string{path = {/a}}\n@book{a, file = path}", 1],
    [
      "several entries",
      "@book{a, file = {/a.pdf}}\nwords\n@book{b, title = {B}}\n@book{c, pdf = {/c.pdf}}",
      2,
    ],
    ["an escaped bracket before it", "@book{a, title = {A \\} b}, file = {/a.pdf}}", 1],
    ["empty fields", '@book{a, file = {}, pdf = "", path = { }}', 0],
    [
      "the words inside of a value",
      '@book{a, title = {A, file = {x}}, note = "b, pdf = c", url = {b?file=c}}',
      0,
    ],
    ["a longer name", "@book{a, profile = {x}, file-type = {y}}", 0],
    ["an address inside of a value", "@book{a, note = {doe@example (x)}, file = {/a.pdf}}", 1],
  ])("of BibTeX names a file in each layout: %s", (_, text, places) => {
    expect(fileNamesIn(text)).toBe(places);
  });
});

test("only an account that may change the records may add", () => {
  expect([true, false].map((write) => mayAdd({ write }))).toEqual([true, false]);
});
