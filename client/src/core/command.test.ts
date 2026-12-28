import { describe, expect, test } from "vitest";
import {
  type Command,
  type CommandId,
  type CommandType,
  type Creator,
  fields,
  type LibraryId,
  type RecordId,
  type Sha256,
  type Values,
} from "../api/generated.ts";
import {
  type Base,
  broken,
  cellOf,
  commandOf,
  type Draft,
  type Drafted,
  digest,
  namesAndCells,
  namesOf,
  recordOf,
  type Seen,
  writesOf,
} from "./command.ts";

const library = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const low = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;
const high = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c0a" as RecordId;
const id = "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35" as CommandId;
const version = "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70" as CommandId;
const base = { version } as Base;
const none = { version: null } as Base;
const seen = (...cells: [string, CommandId][]) => cells as unknown as Seen;
const sha256 = "9f".repeat(32) as Sha256;
const file = { sha256, size: 9, filename: "A file.pdf", content_type: "application/pdf" };
const author: Creator = { role: "author", family: "Doe", given: "Jane" };

interface Expected {
  readonly draft: Draft;
  readonly record: RecordId | LibraryId;
  readonly kind: string | null;
  readonly cell: string | null;
  readonly writes: Record<string, unknown>;
  readonly names?: RecordId[];
}

const table: Record<CommandType, Expected> = {
  "item.create": {
    draft: { type: "item.create", item: low, values: { type: "book", creators: [author] } },
    record: low,
    kind: "item",
    cell: null,
    writes: { purged: false, type: "book", creators: [author] },
  },
  "item.set": {
    draft: { type: "item.set", item: low, field: "title", value: "A title", base },
    record: low,
    kind: "item",
    cell: "title",
    writes: { title: "A title" },
  },
  "item.tag": {
    draft: { type: "item.tag", item: low, tag: "to read", present: true, base },
    record: low,
    kind: "item",
    cell: "tag:to read",
    writes: { "tag:to read": true },
  },
  "item.retag": {
    draft: { type: "item.retag", item: low, tag: "to read", to: "read", base, to_base: none },
    record: low,
    kind: "item",
    cell: "tag:to read",
    writes: { "tag:to read": false, "tag:read": true },
  },
  "item.collect": {
    draft: { type: "item.collect", item: low, collection: high, present: true, base },
    record: low,
    kind: "item",
    cell: `collection:${high}`,
    writes: { [`collection:${high}`]: true },
    names: [high],
  },
  "item.link": {
    draft: { type: "item.link", item: high, other: low, present: true, base },
    record: low,
    kind: "item",
    cell: `link:${high}`,
    writes: { [`link:${high}`]: true },
    names: [high],
  },
  "note.create": {
    draft: { type: "note.create", note: low, parent: high, values: { text: "A note" } },
    record: low,
    kind: "note",
    cell: null,
    writes: { purged: false, parent: high, text: "A note" },
    names: [high],
  },
  "note.set_text": {
    draft: { type: "note.set_text", note: low, text: "A note", base },
    record: low,
    kind: "note",
    cell: "text",
    writes: { text: "A note" },
  },
  "attachment.create": {
    draft: { type: "attachment.create", attachment: low, parent: null, values: {} },
    record: low,
    kind: "attachment",
    cell: null,
    writes: { purged: false, parent: null },
  },
  "attachment.set": {
    draft: { type: "attachment.set", attachment: low, field: "url", value: "", base },
    record: low,
    kind: "attachment",
    cell: "url",
    writes: { url: "" },
  },
  "attachment.set_file": {
    draft: { type: "attachment.set_file", attachment: low, ...file, base },
    record: low,
    kind: "attachment",
    cell: "file",
    writes: { file },
  },
  "annotation.create": {
    draft: { type: "annotation.create", annotation: low, parent: high, values: { page: "1" } },
    record: low,
    kind: "annotation",
    cell: null,
    writes: { purged: false, parent: high, page: "1" },
    names: [high],
  },
  "annotation.set": {
    draft: { type: "annotation.set", annotation: low, field: "comment", value: "Yes", base },
    record: low,
    kind: "annotation",
    cell: "comment",
    writes: { comment: "Yes" },
  },
  "collection.create": {
    draft: { type: "collection.create", collection: low, parent: null, values: { name: "One" } },
    record: low,
    kind: "collection",
    cell: null,
    writes: { purged: false, parent: null, name: "One" },
  },
  "collection.set": {
    draft: { type: "collection.set", collection: low, field: "name", value: "Two", base },
    record: low,
    kind: "collection",
    cell: "name",
    writes: { name: "Two" },
  },
  "record.trash": {
    draft: { type: "record.trash", record: low, trashed: true, base },
    record: low,
    kind: null,
    cell: "trashed",
    writes: { trashed: true },
  },
  "record.move": {
    draft: { type: "record.move", record: low, parent: high, base },
    record: low,
    kind: null,
    cell: "parent",
    writes: { parent: high },
    names: [high],
  },
  "record.purge": {
    draft: { type: "record.purge", record: low, seen: seen(["purged", version]) },
    record: low,
    kind: null,
    cell: null,
    writes: { purged: true },
  },
  "tag.color": {
    draft: { type: "tag.color", tag: "to read", color: "#ff8800", base },
    record: library,
    kind: "library",
    cell: "color:to read",
    writes: { "color:to read": "#ff8800" },
  },
  "tag.recolor": {
    draft: {
      type: "tag.recolor",
      tag: "to read",
      to: "read",
      color: "#ff8800",
      base,
      to_base: none,
    },
    record: library,
    kind: "library",
    cell: "color:to read",
    writes: { "color:to read": null, "color:read": "#ff8800" },
  },
};

const drafted = (draft: Draft): Drafted => ({ ...draft, id });
const command = (draft: Draft): Command => commandOf(drafted(draft));

describe.each(Object.entries(table))("%s", (_, { draft, record, kind, cell, writes, names }) => {
  test("writes its cells of its record", () => {
    const sent = command(draft);
    expect(recordOf(sent, library)).toEqual({ record, kind });
    expect(cellOf(sent)).toBe(cell);
    expect(writesOf(sent, library)).toEqual(
      Object.entries(writes).map(([name, value]) => ({ record, cell: name, value })),
    );
  });

  test("names the other records that have to live", () => {
    expect(namesOf(command(draft))).toEqual(names ?? []);
  });

  test("keeps the rules of the server", () => {
    expect(broken(draft)).toBeNull();
  });
});

test("a removed membership and a place at the top need no other record", () => {
  for (const draft of [
    { type: "item.collect", item: low, collection: high, present: false, base },
    { type: "item.link", item: low, other: high, present: false, base },
    { type: "record.move", record: low, parent: null, base },
  ] satisfies Draft[]) {
    expect(namesOf(command(draft))).toEqual([]);
  }
});

test("a command carries the version that its user saw", () => {
  expect(command(table["item.tag"].draft)).toEqual({
    id,
    type: "item.tag",
    item: low,
    tag: "to read",
    present: true,
    base: version,
  });
  expect(
    command({ type: "note.set_text", note: low, text: "", base: { version: null } as Base }),
  ).toHaveProperty("base", null);
  expect(command(table["item.create"].draft)).not.toHaveProperty("base");
  expect(command(table["item.retag"].draft)).toMatchObject({ base: version, to_base: null });
  expect(command({ ...table["tag.recolor"].draft, to_base: base } as Draft)).toMatchObject({
    base: version,
    to_base: version,
  });
});

describe("the digest of a purge", () => {
  const title = "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35" as CommandId;
  const tag = "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92" as CommandId;
  const cells = seen(
    ["type", version],
    ["title", title],
    ["tag:to read", tag],
    ["purged", version],
  );
  const known = "54e51999ee2ed2e4b58e7e025595771f402bc166946d38b8e56df84521621457";

  test("is the one of the example of the API, and the base of the command", () => {
    expect(digest(cells)).toBe(known);
    expect(command({ type: "record.purge", record: low, seen: cells })).toEqual({
      id,
      type: "record.purge",
      record: low,
      base: known,
    });
  });

  test("changes with a cell that came later and with another version", () => {
    expect(
      digest(seen(...cells.map(([n, v]) => [n, v] as [string, CommandId]), ["DOI", tag])),
    ).not.toBe(known);
    expect(
      digest(seen(["type", version], ["title", tag], ["tag:to read", tag], ["purged", version])),
    ).not.toBe(known);
  });

  test("names the records below, each after its ID, in the order of the IDs", () => {
    const paper = "01a28dbf-9c2d-7b15-a8f4-3e6d1c9b5a72" as RecordId;
    const note = "01a28dc0-1f4e-7c3a-9d52-6b8e0a7f4c19" as RecordId;
    const filed = "01a28dbf-9c2e-7d40-b7a5-4f8e2d0c6b93" as CommandId;
    const written = "01a28dc0-1f4f-7a81-8e63-2c9d5b7a1f04" as CommandId;
    const below = [
      [note, seen(["purged", written], ["parent", written], ["text", written])],
      [paper, seen(["purged", filed], ["parent", filed])],
    ] as const;
    const family = "94db7f048a0c1524e2ade354ff1abc3deca554c9d2f84c379c35ebb3e2ae960a";
    expect(digest(cells, below)).toBe(family);
    expect(digest(cells, below.toReversed())).toBe(family);
    expect(command({ type: "record.purge", record: low, seen: cells, below })).toHaveProperty(
      "base",
      family,
    );
    expect(digest(cells, below.slice(1))).not.toBe(family);
    expect(digest(cells, [])).toBe(known);
  });

  test("orders the names by their bytes in UTF-8", () => {
    expect(digest(seen(["tag:\u{1f4d5}", title], ["tag:！", tag]))).toBe(
      "a9833ac7e9ca4d2a8e030a04e9106773f9e3cdf4603f3e8b1c45898ff39f48e8",
    );
  });
});

const set = (value: string): Draft => ({
  type: "item.set",
  item: low,
  field: "title",
  value,
  base,
});
const tag = (name: string): Draft => ({
  type: "item.tag",
  item: low,
  tag: name,
  present: true,
  base,
});
const retag = (from: string, to: string): Draft => ({
  type: "item.retag",
  item: low,
  tag: from,
  to,
  base,
  to_base: none,
});
const recolor = (from: string, to: string, color: string): Draft =>
  ({ type: "tag.recolor", tag: from, to, color, base, to_base: none }) as Draft;
const creators = (value: Creator[]): Draft => ({
  type: "item.set",
  item: low,
  field: "creators",
  value,
  base,
});
const note = (text: string): Draft => ({ type: "note.set_text", note: low, text, base });
const attach = (part: Partial<typeof file>): Draft => ({
  type: "attachment.set_file",
  attachment: low,
  ...file,
  ...part,
  base,
});
const many = (count: number, creator: Creator): Creator[] => Array(count).fill(creator);
const loose = (draft: object) => draft as Draft;

test.each<[string, Draft, Draft, string]>([
  ["a text", set("é".repeat(32_768)), set(`${"é".repeat(32_768)}a`), "limit"],
  ["a note", note("a".repeat(2_097_152)), note("a".repeat(2_097_153)), "limit"],
  ["the name of a tag", tag("a".repeat(1024)), tag("a".repeat(1025)), "limit"],
  ["an empty tag", tag(" "), tag(""), "field"],
  ["a control character in a tag", tag("a b"), tag("a\u0085b"), "field"],
  ["the number of creators", creators(many(5000, author)), creators(many(5001, author)), "limit"],
  [
    "the bytes of creators",
    creators(many(8, { role: "author", name: "a".repeat(65_530) })),
    creators([
      ...many(7, { role: "author", name: "a".repeat(65_530) }),
      { role: "author", name: "a".repeat(65_531) },
    ]),
    "limit",
  ],
  [
    "the name of a creator",
    creators([{ role: "editor", name: "A" }]),
    creators([{ role: "editor", name: "" }]),
    "value",
  ],
  [
    "the family of a creator",
    creators([{ role: "editor", family: "A", given: "" }]),
    creators([{ role: "editor", family: "", given: "A" }]),
    "value",
  ],
  [
    "the role of a creator",
    creators([{ role: "translator", name: "A" }]),
    creators([{ role: "singer", name: "A" } as unknown as Creator]),
    "value",
  ],
  [
    "one form of a name",
    creators([{ role: "author", name: "A" }]),
    creators([{ role: "author", name: "A", given: "B" } as unknown as Creator]),
    "value",
  ],
  [
    "the type of an item",
    { type: "item.set", item: low, field: "type", value: "thesis", base },
    loose({ type: "item.set", item: low, field: "type", value: "scroll", base }),
    "value",
  ],
  [
    "the field of a kind",
    { type: "attachment.set", attachment: low, field: "title", value: "", base },
    loose({ type: "attachment.set", attachment: low, field: "DOI", value: "", base }),
    "field",
  ],
  [
    "the values of a creation",
    { type: "item.create", item: low, values: { title: "" } },
    loose({ type: "item.create", item: low, values: { name: "" } }),
    "field",
  ],
  [
    "the bytes of a creation",
    { type: "item.create", item: low, values: filled(0) },
    { type: "item.create", item: low, values: filled(1) },
    "limit",
  ],
  [
    "the form of a color",
    { type: "tag.color", tag: "a", color: null, base },
    { type: "tag.color", tag: "a", color: "#FF8800", base },
    "value",
  ],
  [
    "a link to the same item",
    { type: "item.link", item: low, other: high, present: true, base },
    { type: "item.link", item: low, other: low, present: true, base },
    "record",
  ],
  ["the size of a file", attach({ size: 4_294_967_295 }), attach({ size: 4_294_967_296 }), "limit"],
  ["an empty file", attach({ size: 1 }), attach({ size: 0 }), "limit"],
  ["an empty name of a file", attach({ filename: "a" }), attach({ filename: "" }), "value"],
  [
    "a line in the name of a file",
    attach({ filename: "a b" }),
    attach({ filename: "a\nb" }),
    "value",
  ],
  [
    "the name of a file",
    attach({ filename: "a".repeat(1024) }),
    attach({ filename: "a".repeat(1025) }),
    "limit",
  ],
  [
    "the type of a file",
    attach({ content_type: "a".repeat(255) }),
    attach({ content_type: "a".repeat(256) }),
    "limit",
  ],
  [
    "a space in the type of a file",
    attach({ content_type: "text/plain;charset=utf-8" }),
    attach({ content_type: "text/plain; charset=utf-8" }),
    "value",
  ],
  ["half of a character in a text", set("\u{1f4d5}"), set("\ud83d"), "value"],
  ["half of a character in a note", note("\u{1f4d5}"), note("\udcd5"), "value"],
  ["half of a character in a tag", tag("\u{1f4d5}"), tag("\ud83d"), "value"],
  ["the old name of a rename", retag("a", "b"), retag("a".repeat(1025), "b"), "limit"],
  ["the new name of a rename", retag("a", "b"), retag("a", "b".repeat(1025)), "limit"],
  ["an empty new name of a rename", retag("a", "b"), retag("a", ""), "field"],
  ["a rename into the same name", retag("a", "b"), retag("a", "a"), "field"],
  [
    "the new name of a colour that moves",
    recolor("a", "b", "#ff8800"),
    recolor("a", "b".repeat(1025), "#ff8800"),
    "limit",
  ],
  [
    "the form of a colour that moves",
    recolor("a", "b", "#ff8800"),
    recolor("a", "b", "#FF8800"),
    "value",
  ],
  [
    "a colour that moves into the same name",
    recolor("a", "b", "#ff8800"),
    recolor("a", "a", "#ff8800"),
    "field",
  ],
])("%s has its rule", (_, good, bad, rule) => {
  expect(broken(good)).toBeNull();
  expect(broken(bad)).toBe(rule);
});

function filled(over: number): Values<"item"> {
  const texts = Object.entries(fields.item).filter(([, form]) => form === "text");
  const values = Object.fromEntries(texts.map(([name]) => [name, "a".repeat(65_536)]));
  const left = 2_097_152 - 65_536 * texts.length + over;
  const last = { role: "author", name: "a".repeat((left % 65_536) + 65_530) } as const;
  const rest = many(Math.floor(left / 65_536) - 1, { role: "author", name: "a".repeat(65_530) });
  return { ...values, creators: [...rest, last] };
}

test("a request counts commands, values and creators", () => {
  const of = (draft: Draft) => namesAndCells(command(draft));
  expect(of(tag("a"))).toBe(1);
  expect(of(table["item.retag"].draft)).toBe(2);
  expect(of(table["tag.recolor"].draft)).toBe(2);
  expect(of(set("A title"))).toBe(1);
  expect(of(creators(many(3, author)))).toBe(4);
  expect(of({ type: "item.create", item: low, values: { title: "", creators: [author] } })).toBe(4);
});
