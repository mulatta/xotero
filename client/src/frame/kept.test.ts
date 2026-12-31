import { describe, expect, test } from "vitest";
import {
  type Command,
  type CommandId,
  type LibraryId,
  limits,
  type RecordId,
} from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base } from "../core/command.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import type { ServerMs } from "../core/time.ts";
import { again, fileOf, lineOf, namedIn, retaken, whyOf } from "./kept.ts";
import { texts } from "./texts.ts";

const id = "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04" as CommandId;
const [item, other, shelf] = ["a", "b", "c"].map(
  (letter) => `01a28dc0-1f4b-7d63-9a27-${letter.repeat(12)}` as RecordId,
) as [RecordId, RecordId, RecordId];
const names = (record: RecordId) =>
  record === other ? "Other paper" : record === shelf ? "Shelf" : undefined;

const here = (value: unknown): Cell<unknown> => ({
  text: "here",
  value,
  base: { version: "now" } as unknown as Base,
  from: "server",
  kept: [id],
});

function kept(command: object, more: Partial<KeptEdit> = {}): KeptEdit {
  return {
    id,
    library: "l" as LibraryId,
    record: item,
    command: { id, base: null, ...command } as Command,
    why: "conflict",
    server: null,
    second: null,
    entry: { kind: "item", title: "A paper", parent: null },
    made: 0 as ServerMs,
    before: [],
    known: [more.server ?? null, more.second ?? null],
    wentAgain: false,
    nowUnknown: false,
    purging: false,
    ...more,
  };
}

const line = (command: object, more: Partial<KeptEdit> = {}) => {
  const { what, mine, now } = lineOf(kept(command, more), names);
  return [what, mine, now];
};

describe("the line of a kept change", () => {
  test("names the field of an item with both values", () => {
    expect(
      line({ type: "item.set", item, field: "title", value: "Mine" }, { server: here("Theirs") }),
    ).toEqual(["Title of “A paper”", "Mine", "Theirs"]);
    expect(
      line({ type: "item.set", item, field: "date", value: "" }, { server: here(null) }),
    ).toEqual(["Date of “A paper”", "empty", "empty"]);
    expect(line({ type: "item.set", item, field: "type", value: "book" })).toEqual([
      "Type of “A paper”",
      "Book",
      null,
    ]);
  });

  test("names the creators by their names", () => {
    const value = [
      { role: "author", family: "Okafor", given: "Mei" },
      { role: "editor", name: "The Institute" },
    ];
    expect(line({ type: "item.set", item, field: "creators", value })[1]).toBe(
      "Okafor, Mei; The Institute",
    );
  });

  test("names a tag, a collection and a link in words", () => {
    expect(
      line({ type: "item.tag", item, tag: "soil", present: false }, { server: here(true) }),
    ).toEqual(["Tag “soil” on “A paper”", "removed", "there"]);
    expect(line({ type: "item.collect", item, collection: shelf, present: true })).toEqual([
      "“A paper” in the collection “Shelf”",
      "added",
      null,
    ]);
    expect(
      line({ type: "item.link", item, other, present: true }, { server: here(false) }),
    ).toEqual(["Relation between “A paper” and “Other paper”", "added", "not there"]);
  });

  test("names the field of a file and a collection", () => {
    expect(line({ type: "attachment.set", attachment: item, field: "url", value: "x" })[0]).toBe(
      "URL of “A paper”",
    );
    expect(line({ type: "collection.set", collection: item, field: "name", value: "New" })[0]).toBe(
      "Name of “A paper”",
    );
  });

  describe("of an annotation", () => {
    const entry = { kind: "annotation", title: "The word is estuary", parent: other } as const;
    const comment = { type: "annotation.set", annotation: item, field: "comment", value: "Mine" };
    const set = (field: string, value: string) => ({ ...comment, field, value });

    test("names the annotation by its words and by its file", () => {
      expect(line(comment, { entry, server: here("Theirs") })).toEqual([
        "Comment of the annotation “The word is estuary” in “Other paper”",
        "Mine",
        "Theirs",
      ]);
      expect(line(comment, { entry: { ...entry, title: "" } })[0]).toBe(
        "Comment of an annotation in “Other paper”",
      );
      expect(line({ type: "record.trash", record: item, trashed: true }, { entry })[0]).toBe(
        "Trash state of the annotation “The word is estuary” in “Other paper”",
      );
    });

    test("says that an annotation is gone, and not an entry", () => {
      expect(line(comment, { entry: null })).toEqual([
        "Comment of an annotation that is no longer on this device",
        "Mine",
        null,
      ]);
    });

    test("says a colour by its name and a place in words", () => {
      expect(line(set("color", "#e5484d"), { entry, server: here("#f5c400") }).slice(1)).toEqual([
        "Red",
        "Yellow",
      ]);
      expect(line(set("color", "#123456"), { entry })[1]).toBe("#123456");
      const place = '{"type":"note","page":0,"point":[1,2]}';
      expect(line(set("position", place), { entry, server: here(place) })).toEqual([
        "Place of the annotation “The word is estuary” in “Other paper”",
        "the place that you gave it",
        "the place that it has on the server",
      ]);
      expect(line(set("order", "000001|000002|000003"), { entry })).toEqual([
        "Place in the list of the annotation “The word is estuary” in “Other paper”",
        "the place that you gave it",
        null,
      ]);
    });

    test("names a new one by its file and shows the words of the user only", () => {
      const values = {
        type: "highlight",
        color: "#f5c400",
        page: "1",
        order: "000000|000001|000002",
        position: "{}",
        text: "The word is estuary",
        comment: "A thought",
      };
      const create = { type: "annotation.create", annotation: item, parent: other, values };
      expect(line(create, { entry: null })).toEqual([
        "New annotation “The word is estuary” in “Other paper”",
        "Text: The word is estuary\nComment: A thought",
        null,
      ]);
      const { text: _, comment: __, ...bare } = values;
      expect(line({ ...create, values: bare }, { entry: null })).toEqual([
        "New annotation in “Other paper”",
        "empty",
        null,
      ]);
    });
  });

  test("names the trash, a move, a deletion and a colour", () => {
    expect(
      line({ type: "record.trash", record: item, trashed: true }, { server: here(false) }),
    ).toEqual(["Trash state of “A paper”", "in the trash", "not in the trash"]);
    expect(
      line({ type: "record.move", record: item, parent: other }, { server: here(null) }),
    ).toEqual(["Place of “A paper”", "below “Other paper”", "below nothing"]);
    expect(line({ type: "record.purge", record: item })).toEqual([
      "Permanent deletion of “A paper”",
      "deleted permanently",
      null,
    ]);
    expect(
      line({ type: "tag.color", tag: "soil", color: "#112233" }, { server: here(null) }),
    ).toEqual(["Colour of the tag “soil”", "#112233", "no colour"]);
    expect(
      line({ type: "tag.color", tag: "soil", color: null }, { server: here("#D92D20") }),
    ).toEqual(["Colour of the tag “soil”", "no colour", "Red"]);
  });

  test("names both tags of a rename, and what the server holds for each", () => {
    const retag = { type: "item.retag", item, tag: "ice", to: "snow", to_base: null };
    expect(line(retag, { server: here(true), second: here(true) })).toEqual([
      "Tags “ice” and “snow” on “A paper”",
      "“snow” in place of “ice”",
      "“ice” there, “snow” there",
    ]);
    expect(line(retag, { server: here(false), second: here(false) })).toMatchObject([
      expect.anything(),
      expect.anything(),
      "“ice” not there, “snow” not there",
    ]);
    expect(line(retag, { server: here(true) })).toMatchObject([
      expect.anything(),
      expect.anything(),
      null,
    ]);
  });

  test("names both tags of a colour that moves, and the colour of each on the server", () => {
    const recolor = {
      type: "tag.recolor",
      tag: "ice",
      to: "snow",
      color: "#D92D20",
      to_base: null,
    };
    expect(line(recolor, { server: here("#D92D20"), second: here(null) })).toEqual([
      "Colours of the tags “ice” and “snow”",
      "Red, moved from “ice” to “snow”",
      "“ice” Red, “snow” no colour",
    ]);
  });

  test("shows what the server has of a deleted tag and its colour, and marks the deletion that waits", () => {
    const at = (value: unknown, version: string): Cell<unknown> => ({
      text: "here",
      value,
      base: { version } as unknown as Base,
      from: "server",
      kept: [],
    });
    const untag = { type: "item.tag", item, tag: "ice", present: false };
    expect(line(untag, { server: at(false, "waits"), known: [at(true, "server"), null] })).toEqual([
      "Tag “ice” on “A paper”",
      "removed",
      "there (your change that waits: not there)",
    ]);
    expect(line(untag, { server: at(true, "server"), known: [at(true, "server"), null] })).toEqual([
      "Tag “ice” on “A paper”",
      "removed",
      "there",
    ]);
    const uncolour = { type: "tag.color", tag: "ice", color: null };
    const known = [at("#D92D20", "server"), null] as const;
    expect(line(uncolour, { server: at(null, "waits"), known })).toEqual([
      "Colour of the tag “ice”",
      "no colour",
      "Red (your change that waits: no colour)",
    ]);
  });

  test("shows what the server has of a field and of a note, and marks an edit of the field that waits", () => {
    const at = (value: unknown, version: string): Cell<unknown> => ({
      text: "here",
      value,
      base: { version } as unknown as Base,
      from: "server",
      kept: [],
    });
    const set = { type: "item.set", item, field: "title", value: "Mine" };
    expect(
      line(set, { server: at("Later", "waits"), known: [at("Theirs", "server"), null] }),
    ).toEqual(["Title of “A paper”", "Mine", "Theirs (your change that waits: Later)"]);
    const trash = { type: "record.trash", record: item, trashed: true };
    expect(line(trash, { server: at(true, "waits"), known: [at(false, "server"), null] })).toEqual([
      "Trash state of “A paper”",
      "in the trash",
      "not in the trash (your change that waits: in the trash)",
    ]);
    const text = { type: "note.set_text", note: item, text: "<p>mine</p>" };
    const { note } = lineOf(
      kept(text, {
        server: at("<p>later</p>", "waits"),
        known: [at("<p>theirs</p>", "server"), null],
      }),
      names,
    );
    expect(note).toEqual({ mine: "<p>mine</p>", now: "<p>theirs</p>", waits: "<p>later</p>" });
  });

  test("names both tags of a rename whole, also two long ones that differ at the end", () => {
    const [tag, to] = ["y", "z"].map((end) => `${"x".repeat(limits.nameBytes - 1)}${end}`) as [
      string,
      string,
    ];
    const retag = { type: "item.retag", item, tag, to, to_base: null };
    expect(line(retag, { server: here(true), second: here(false) })).toEqual([
      `Tags “${tag}” and “${to}” on “A paper”`,
      `“${to}” in place of “${tag}”`,
      `“${tag}” there, “${to}” not there`,
    ]);
    const recolor = { type: "tag.recolor", tag, to, color: "#D92D20", to_base: null };
    expect(line(recolor, { server: here("#D92D20"), second: here(null) })).toEqual([
      `Colours of the tags “${tag}” and “${to}”`,
      `Red, moved from “${tag}” to “${to}”`,
      `“${tag}” Red, “${to}” no colour`,
    ]);
  });

  test("names apart both tags of a rename that differ only in their spaces", () => {
    const [tag, to, shown] = ["field  notes‮", "field notes", "field  notes"];
    const retag = { type: "item.retag", item, tag, to, to_base: null };
    expect(line(retag, { server: here(true), second: here(false) })).toEqual([
      `Tags “${shown}” and “${to}” on “A paper”`,
      `“${to}” in place of “${shown}”`,
      `“${shown}” there, “${to}” not there`,
    ]);
    const recolor = { type: "tag.recolor", tag, to, color: "#D92D20", to_base: null };
    expect(line(recolor, { server: here("#D92D20"), second: here(null) })).toEqual([
      `Colours of the tags “${shown}” and “${to}”`,
      `Red, moved from “${shown}” to “${to}”`,
      `“${shown}” Red, “${to}” no colour`,
    ]);
  });

  test("names a new entry by what the user gave it", () => {
    expect(
      line(
        { type: "item.create", item, values: { type: "book", title: "Made here" } },
        { entry: null },
      ),
    ).toEqual(["New item “Made here”", "Type: Book\nTitle: Made here", null]);
    expect(
      line(
        {
          type: "note.create",
          note: item,
          parent: null,
          values: { text: "<h1>First</h1><p>x</p>" },
        },
        { entry: null },
      ),
    ).toEqual(["New note “First”", "Text: First", null]);
  });

  test("begins with a capital letter", () => {
    expect(
      line({ type: "item.collect", item, collection: shelf, present: false }, { entry: null })[0],
    ).toBe("An entry that is no longer on this device in the collection “Shelf”");
  });

  test("names an entry that the device no longer has", () => {
    expect(
      line({ type: "item.set", item, field: "title", value: "Mine" }, { entry: null })[0],
    ).toBe("Title of an entry that is no longer on this device");
  });

  test("has both texts of a note", () => {
    const made = lineOf(
      kept(
        { type: "note.set_text", note: item, text: "<p>mine</p>" },
        { server: here("<p>now</p>") },
      ),
      names,
    );
    expect(made.note).toEqual({ mine: "<p>mine</p>", now: "<p>now</p>", waits: null });
    const coming = { text: "on its way" } as const;
    expect(
      lineOf(kept({ type: "note.set_text", note: item, text: "x" }, { server: coming }), names)
        .note,
    ).toEqual({ mine: "x", now: null, waits: null });
  });

  test("takes the directions out of a name", () => {
    const entry = { kind: "item", title: "a\u202egnp.exe\nsecond", parent: null } as const;
    expect(line({ type: "item.set", item, field: "title", value: "x" }, { entry })[0]).toBe(
      "Title of “agnp.exe second”",
    );
    expect(line({ type: "item.tag", item, tag: "a\u202egat", present: true })[0]).toBe(
      "Tag “agat” on “A paper”",
    );
  });
});

describe("the other entries that a line names", () => {
  test("are the collection, both ends of a link and the new place", () => {
    expect(namedIn(kept({ type: "item.collect", item, collection: shelf }))).toEqual([shelf]);
    expect(namedIn(kept({ type: "item.link", item, other }))).toEqual([item, other]);
    expect(namedIn(kept({ type: "record.move", record: item, parent: other }))).toEqual([other]);
    expect(namedIn(kept({ type: "record.move", record: item, parent: null }))).toEqual([]);
    expect(namedIn(kept({ type: "item.set", item, field: "title", value: "x" }))).toEqual([]);
  });

  test("are the file of an annotation, also of a new one", () => {
    const entry = { kind: "annotation", title: "", parent: other } as const;
    const set = { type: "annotation.set", annotation: item, field: "comment", value: "x" };
    expect(namedIn(kept(set, { entry }))).toEqual([other]);
    expect(namedIn(kept({ type: "record.trash", record: item, trashed: true }, { entry }))).toEqual(
      [other],
    );
    expect(namedIn(kept(set, { entry: null }))).toEqual([]);
    const create = { type: "annotation.create", annotation: item, parent: shelf, values: {} };
    expect(namedIn(kept(create, { entry: null }))).toEqual([shelf]);
  });
});

describe("the file of a kept change", () => {
  test("is the file of its annotation, also of a new one, and of nothing else", () => {
    const entry = { kind: "annotation", title: "", parent: other } as const;
    const set = { type: "annotation.set", annotation: item, field: "comment", value: "x" };
    expect(fileOf(kept(set, { entry }))).toBe(other);
    expect(fileOf(kept({ type: "record.trash", record: item, trashed: true }, { entry }))).toBe(
      other,
    );
    const create = { type: "annotation.create", annotation: item, parent: shelf, values: {} };
    expect(fileOf(kept(create, { entry: null }))).toBe(shelf);
    expect(fileOf(kept(set, { entry: null }))).toBeNull();
    expect(fileOf(kept({ type: "item.set", item, field: "title", value: "x" }))).toBeNull();
  });
});

describe("why a change was not taken", () => {
  test.each([
    ["conflict", /Another device/],
    ["gone", /deleted/],
    ["denied", /may not/],
    ["invalid:limit", /too long/],
    ["invalid:cells", /at most 10,000 fields, tags, collections and relations together/],
    ["invalid:value", /does not take/],
    ["device", /earlier change/],
    ["behind", /builds on/],
    ["500", /tries it again/],
    ["expired", /90 days/],
    ["lost", /no longer reach/],
  ] as const)("%s", (why, text) => {
    expect(whyOf(why)).toMatch(text);
  });
});

describe("why a file was not taken", () => {
  test("names the rule of a note for a file that is no image", () => {
    const { fileWhy } = texts.decide;
    expect(fileWhy("invalid:parent")).toMatch(/note takes only images/);
    expect(fileWhy("invalid:value")).toMatch(/did not take the file \(invalid:value\)/);
  });
});

describe("the version of the user is sent again", () => {
  const set = { type: "item.set", item, field: "title", value: "Mine" };

  test("on the base of the present value", () => {
    expect(again(kept(set, { server: here("Theirs") }), true)).toEqual({
      ...set,
      base: { version: "now" },
    });
  });

  test.each(["gone", "denied", "invalid:value", "500", "400", "behind", "lost"] as const)(
    "but not after %s",
    (why) => {
      expect(again(kept(set, { server: here("Theirs"), why }), true)).toBeNull();
    },
  );

  test("but not without the right to write, a present value, or a cell", () => {
    expect(again(kept(set, { server: here("Theirs") }), false)).toBeNull();
    expect(again(kept(set), true)).toBeNull();
    expect(again(kept(set, { server: { text: "on its way" } }), true)).toBeNull();
    const made = { type: "item.create", item, values: {} };
    expect(again(kept(made, { server: here(null) }), true)).toBeNull();
  });

  test("as a new rename on both versions that are shown", () => {
    const retag = { type: "item.retag", item, tag: "ice", to: "snow", to_base: null };
    const both = { server: here(true), second: { ...here(false), base: { version: "then" } } };
    expect(again(kept(retag, both as Partial<KeptEdit>), true)).toEqual({
      ...retag,
      base: { version: "now" },
      to_base: { version: "then" },
    });
    expect(again(kept(retag, { server: here(true) }), true)).toBeNull();
    const recolor = {
      type: "tag.recolor",
      tag: "ice",
      to: "snow",
      color: "#112233",
      to_base: null,
    };
    expect(again(kept(recolor, { server: here(null), second: here(null) }), true)).toEqual({
      ...recolor,
      base: { version: "now" },
      to_base: { version: "now" },
    });
  });

  test("but not a file, which the place saves to the disk", () => {
    const file = { type: "attachment.set_file", attachment: item, filename: "a.pdf" };
    expect(again(kept(file, { server: here("b.pdf") }), true)).toBeNull();
  });
});

describe("a change that the user takes again", () => {
  const below = async (record: RecordId) => [
    { type: "record.trash" as const, record: other, trashed: true, base: { version: record } },
  ];

  test("restores with a new version of all below, as a restore in the list does", async () => {
    const restore = { type: "record.trash", record: item, trashed: false, base: "now" };
    expect(await retaken(restore as never, below as never)).toEqual([
      { type: "record.trash", record: other, trashed: true, base: { version: item } },
      restore,
    ]);
  });

  test("is alone when it restores nothing", async () => {
    for (const draft of [
      { type: "record.trash", record: item, trashed: true, base: "now" },
      { type: "item.set", item, field: "title", value: "Mine", base: "now" },
    ]) {
      expect(await retaken(draft as never, below as never)).toEqual([draft]);
    }
  });
});
