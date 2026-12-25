import { describe, expect, test, vi } from "vitest";
import { homeId, recordId } from "../../test/rows.ts";
import { live } from "../../test/situations.ts";
import type { CommandId, Kind, RecordId } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base, Draft, Seen } from "../core/command.ts";
import type { CellOfRecord } from "../core/read/cell.ts";
import type { FamilyRow } from "../core/read/family.ts";
import type { Question } from "../core/read.ts";
import type { CollectionRow } from "../core/scope.ts";
import type { Attached, Client, Saved } from "../host/tab.ts";
import {
  addFiles,
  addImage,
  belowOf,
  belowRestored,
  cleanedCreators,
  collect,
  countOf,
  createItem,
  createLink,
  goesInParts,
  inTrash,
  purge,
  saveText,
  store,
  trash,
  whyOf,
} from "./edits.ts";

const none = { version: null } as Base;
const cell = (value: unknown, base = none): Cell<unknown> => ({
  text: "here",
  value,
  base,
  from: "server",
  kept: [],
});

function opened(
  cells: readonly CellOfRecord[] = [],
  answers: Partial<Client> = {},
  below: Record<RecordId, readonly RecordId[]> = {},
) {
  const batches: Draft[][] = [];
  const attached: string[] = [];
  let made = 0;
  const client = {
    newRecord: () => {
      made += 1;
      return recordId(900 + made);
    },
    watch: (question: Question) =>
      live(
        question.ask === "cell"
          ? question.records.flatMap((asked) => cells.filter(({ record }) => record === asked))
          : question.ask === "family"
            ? question.records.flatMap((record) =>
                [...(below[record] ?? []), record].map((record) => ({ record })),
              )
            : undefined,
      ),
    edit: async (_: unknown, drafts: Draft[]): Promise<Saved> => {
      batches.push(drafts);
      return { saved: true, fates: [{ id: "x", fate: "saved", base: none }] as never };
    },
    attach: async (
      _: unknown,
      attachment: RecordId,
      __: unknown,
      file: File,
    ): Promise<Attached> => {
      attached.push(`${attachment.slice(-3)} ${file.name}`);
      return { saved: true };
    },
    ...answers,
  } as unknown as Client;
  return { at: { client, library: homeId }, batches, attached };
}
const file = (name: string, text = "text") => new File([text], name);

describe("a change of many records", () => {
  test("puts each into the trash on the base that its cell has, and skips what is there", async () => {
    const base = { version: "x" } as unknown as Base;
    const cells = [
      { record: recordId(1), kind: "item" as const, cell: cell(null) },
      { record: recordId(2), kind: "note" as const, cell: cell(true) },
      { record: recordId(3), kind: "note" as const, cell: cell(false, base) },
    ];
    const { at, batches } = opened(cells);
    expect(await trash(at, [1, 2, 3].map(recordId), true)).toEqual({ count: 2, why: null });
    expect(batches).toEqual([
      [
        { type: "record.trash", record: recordId(1), trashed: true, base: none },
        { type: "record.trash", record: recordId(3), trashed: true, base },
      ],
    ]);
  });

  test("restores a record with a new version of all below it, so that no old deletion fits", async () => {
    const base = { version: "x" } as unknown as Base;
    const cells = [cell(true, base), cell(null), cell(true, base), cell(false), cell(null)].map(
      (cell, n) => ({ ...{ record: recordId(n + 1), kind: "item" as const }, cell }),
    );
    const below = { [recordId(1)]: [2, 3].map(recordId), [recordId(4)]: [recordId(5)] };
    const { at, batches } = opened(cells, {}, below);
    expect(await trash(at, [1, 4].map(recordId), false)).toEqual({ count: 1, why: null });
    expect(batches).toEqual([
      [
        { type: "record.trash", record: recordId(2), trashed: false, base: none },
        { type: "record.trash", record: recordId(3), trashed: true, base },
        { type: "record.trash", record: recordId(1), trashed: false, base },
      ],
    ]);
  });

  test("names the changes below a record that a decision restores, and not the record", async () => {
    const base = { version: "x" } as unknown as Base;
    const cells = [cell(true, base), cell(null), cell(true, base), cell(false)].map((cell, n) => ({
      ...{ record: recordId(n + 1), kind: "item" as const },
      cell,
    }));
    const below = { [recordId(1)]: [2, 3].map(recordId), [recordId(4)]: [] };
    const { at, batches } = opened(cells, {}, below);
    expect(await belowRestored(at, recordId(1))).toEqual([
      { type: "record.trash", record: recordId(2), trashed: false, base: none },
      { type: "record.trash", record: recordId(3), trashed: true, base },
    ]);
    expect(await belowRestored(at, recordId(4))).toEqual([]);
    expect(batches).toEqual([]);
  });

  test("waits for the change before it, so that a second click changes nothing", async () => {
    const cells = [{ record: recordId(1), kind: "item" as const, cell: cell(null) }];
    const edit = vi.fn(async (): Promise<Saved> => {
      await Promise.resolve();
      cells[0] = { ...cells[0], cell: cell(true) } as (typeof cells)[number];
      return { saved: true, fates: [] };
    });
    const { at } = opened(cells, { edit });
    const both = [trash(at, [recordId(1)], true), trash(at, [recordId(1)], true)];
    expect((await Promise.all(both)).map(({ count }) => count)).toEqual([1, 0]);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  test("puts only items into a collection", async () => {
    const kinds: Kind[] = ["item", "note", "attachment"];
    const { at, batches } = opened(
      kinds.map((kind, n) => ({ record: recordId(n + 1), kind, cell: cell(null) })),
    );
    expect(await collect(at, [1, 2, 3].map(recordId), recordId(9), true)).toEqual({
      count: 1,
      why: expect.stringContaining("cannot be in a collection"),
    });
    expect(await collect(at, [recordId(1)], recordId(9), true)).toMatchObject({ why: null });
    expect(batches[0]).toMatchObject([{ item: recordId(1), collection: recordId(9) }]);
  });

  test("goes out in parts, so that other edits come between, and stops at a full disk", async () => {
    const all = Array.from({ length: 450 }, (_, n) => recordId(n + 1));
    const cells = all.map((record) => ({ record, kind: "item" as const, cell: cell(null) }));
    const { at, batches } = opened(cells);
    expect((await trash(at, all, true)).count).toBe(450);
    expect(batches.map(({ length }) => length)).toEqual([200, 200, 50]);

    let left = 1;
    const edit = vi.fn(async (): Promise<Saved> => {
      left -= 1;
      return left < 0 ? { saved: false, why: "disk full" } : { saved: true, fates: [] };
    });
    const full = opened(cells, { edit });
    const { count, why } = await trash(full.at, all, true);
    expect([count, why, edit.mock.calls.length]).toEqual([200, expect.stringContaining("disk"), 2]);
  });

  test("deletes for good only what is in the trash", async () => {
    const cells = [cell(true), cell(false), cell(null)].map((cell, n) => ({
      ...{ record: recordId(n + 1), kind: "item" as const },
      cell,
    }));
    const { at } = opened(cells);
    expect(await inTrash(at, [1, 2, 3].map(recordId))).toEqual([recordId(1)]);
  });

  const seen = [["purged", "x"]] as unknown as Seen;
  const row = (n: number, above: number | null = null, cells = seen): FamilyRow => ({
    record: recordId(n),
    above: above === null ? null : recordId(above),
    kind: "item",
    title: "",
    seen: cells,
  });
  const whole = (n: number, ...below: number[]) => ({
    type: "record.purge",
    record: recordId(n),
    seen,
    below: below.map((n) => [recordId(n), seen]),
  });

  test("deletes a record for good with all below it in one command", async () => {
    const rows = [row(3, 2), row(2, 1), row(4, 1), row(1), row(6, 5), row(5)];
    const { at, batches } = opened();
    expect(await purge(at, [1, 5].map(recordId), rows)).toEqual({ count: 2, why: null });
    expect(batches).toEqual([[whole(5, 6), whole(1, 2, 4, 3)]]);
  });

  test("deletes a record alone when the user chose nothing above it", async () => {
    const { at, batches } = opened();
    expect(await purge(at, [recordId(3)], [row(3)])).toEqual({ count: 1, why: null });
    expect(batches).toEqual([[whole(3)]]);
  });

  test("counts each chosen record, also one that goes with a chosen record above it", async () => {
    const rows = [row(3, 2), row(2, 1), row(1)];
    const { at, batches } = opened();
    expect(await purge(at, [3, 1].map(recordId), rows)).toEqual({ count: 2, why: null });
    expect(batches).toEqual([[whole(1, 2, 3)]]);
  });

  test("deletes two records that the device has below each other in a circle with one command", async () => {
    const { at, batches } = opened();
    const circle = [row(1, 2), row(2, 1)];
    expect(await purge(at, [recordId(1)], circle)).toEqual({ count: 1, why: null });
    expect(batches).toEqual([[whole(1, 2)]]);
  });

  test("cuts a family above the 10,000 cells of one request into its records, the lowest first", async () => {
    const three = Array.from({ length: 3 }, (_, n) => [`f${n}`, "x"]) as unknown as Seen;
    const notes = Array.from({ length: 3_333 }, (_, n) => row(n + 10, 1, three));
    const fits = opened();
    const one = [recordId(1)];
    expect(await purge(fits.at, one, [...notes, row(1)])).toEqual({ count: 1, why: null });
    expect(fits.batches.flat()).toMatchObject([{ record: recordId(1) }]);
    expect(fits.batches.flat()[0]).toHaveProperty("below.length", 3_333);

    const { at, batches } = opened();
    const mark = row(9, 10);
    expect(goesInParts(one, [...notes, row(1)])).toBe(false);
    expect(goesInParts(one, [mark, ...notes, row(1)])).toBe(true);
    expect(goesInParts([1, 2].map(recordId), [...notes, row(1), mark, row(2)])).toBe(true);
    expect(goesInParts([1, 2].map(recordId), [...notes, row(1), row(2)])).toBe(false);
    expect(await purge(at, one, [mark, ...notes, row(1)])).toEqual({ count: 1, why: null });
    expect(batches.map(({ length }) => length)).toEqual([...Array(16).fill(200), 135]);
    expect(batches.flat()).toEqual(
      [mark, ...notes.toReversed(), row(1)].map(({ record, seen }) => ({
        type: "record.purge",
        record,
        seen,
      })),
    );
  });

  test("goes out in parts by the records that it takes, and counts what was stored", async () => {
    const family = (top: number) => [
      ...Array.from({ length: 150 }, (_, n) => row(top + n + 1, top)),
      row(top),
    ];
    const rows = [1_000, 2_000, 3_000].flatMap(family);
    const tops = [1_000, 2_000, 3_000].map(recordId);
    const { at, batches } = opened();
    expect(await purge(at, tops, rows)).toEqual({ count: 3, why: null });
    expect(batches.map(({ length }) => length)).toEqual([1, 1, 1]);

    const singles = Array.from({ length: 450 }, (_, n) => row(n + 1));
    const many = opened();
    const chosen = singles.map(({ record }) => record);
    expect((await purge(many.at, chosen, singles)).count).toBe(450);
    expect(many.batches.map(({ length }) => length)).toEqual([200, 200, 50]);

    let left = 1;
    const edit = vi.fn(async (): Promise<Saved> => {
      left -= 1;
      return left < 0 ? { saved: false, why: "disk full" } : { saved: true, fates: [] };
    });
    const full = opened([], { edit });
    const { count, why } = await purge(full.at, tops, rows);
    expect([count, why]).toEqual([1, expect.stringContaining("disk")]);
  });
});

test("an edit that is not stored says why in words", async () => {
  const why = async (answer: Saved) => {
    const { at } = opened([], { edit: async () => answer });
    return whyOf(
      await store(at, { type: "record.trash", record: recordId(1), trashed: true, base: none }),
    );
  };
  const broken = { saved: false, why: "broken", id: "" as never } as const;
  expect(await why({ ...broken, rule: "limit" })).toContain("too long");
  expect(await why({ ...broken, rule: "value" })).toContain("does not take");
  expect(await why({ saved: false, why: "disk full" })).toContain("disk is full");
  expect(await why({ saved: false, why: "another build" })).toContain("no longer save");
  expect(await why({ saved: true, fates: [] })).toBeNull();
  const { at } = opened([], { edit: () => Promise.reject(new Error("closed")) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const failed = await store(at, {
    type: "record.trash",
    record: recordId(1),
    trashed: true,
    base: none,
  });
  expect(whyOf(failed)).toContain("went wrong");
  vi.restoreAllMocks();
});

test("a new item is in the open collection from its first edit on", async () => {
  const { at, batches } = opened();
  const { item } = await createItem(at, "book", recordId(9));
  await createItem(at, "book", null);
  expect(batches[0]).toEqual([
    { type: "item.create", item, values: { type: "book" } },
    { type: "item.collect", item, collection: recordId(9), present: true, base: none },
  ]);
  expect(batches[1]).toHaveLength(1);
});

test("a web address without a title has the name of its server", async () => {
  const { at, batches } = opened();
  await createLink(at, recordId(1), { url: "https://example.org/a", title: "" });
  expect(batches[0]).toMatchObject([{ parent: recordId(1), values: { title: "example.org" } }]);
});

test("files are added one by one, and one that cannot be read leaves no entry", async () => {
  const { at, batches, attached } = opened();
  const folder = file("folder");
  vi.spyOn(folder, "slice").mockImplementation(() => {
    return { arrayBuffer: () => Promise.reject(new Error("a folder")) } as unknown as Blob;
  });
  const large = file("large.pdf");
  Object.defineProperty(large, "size", { value: 4_294_967_296 });
  const files = [file("a.pdf"), folder, file("empty.pdf", ""), large, file("b.pdf")];
  const { count, last, why } = await addFiles(at, recordId(1), files);
  expect([count, last]).toEqual([2, recordId(902)]);
  expect(why).toMatch(/folder is empty or a folder.*empty\.pdf.*large\.pdf is larger than 4\.3 GB/);
  expect(attached).toEqual(["901 a.pdf", "902 b.pdf"]);
  expect(batches.flat()).toMatchObject([
    { type: "attachment.create", parent: recordId(1), values: { title: "a.pdf" } },
    { type: "attachment.create", parent: recordId(1), values: { title: "b.pdf" } },
  ]);
});

describe("an image of a note", () => {
  const image = file("a.png");
  const asked: unknown[] = [];
  const client = {
    file: async (given: unknown) => {
      asked.push(given);
      return { file: image };
    },
  } as unknown as Partial<Client>;

  test("is an attachment below the note, and its bytes stay on the device", async () => {
    const { at, batches, attached } = opened([], client);
    expect(await addImage(at, recordId(5), recordId(7), image)).toBeNull();
    expect(batches).toEqual([
      [
        {
          type: "attachment.create",
          attachment: recordId(7),
          parent: recordId(5),
          values: { title: "a.png" },
        },
      ],
    ]);
    expect(attached).toEqual(["007 a.png"]);
    expect(asked).toEqual([{ library: homeId, attachment: recordId(7) }]);
  });

  test("that is not stored says why, and no file is opened", async () => {
    asked.length = 0;
    const edit = async (): Promise<Saved> => ({ saved: false, why: "disk full" });
    const { at, attached } = opened([], { ...client, edit });
    expect(await addImage(at, recordId(5), recordId(7), image)).toMatch(/disk is full/);
    expect([attached, asked]).toEqual([[], []]);
  });
});

describe("the text of a note", () => {
  const save = (answer: Saved | Error) => {
    const edit = vi.fn(async () => {
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    });
    const { at } = opened([], { edit });
    const base = { version: "b" } as unknown as Base;
    const settles = ["e1"] as unknown as CommandId[];
    return { edit, base, settles, stored: saveText(at, recordId(5), "<p>x</p>", base, settles) };
  };
  const fate = (fate: object) => ({ saved: true, fates: [fate] }) as unknown as Saved;

  test("is stored with the refused save that it takes the place of", async () => {
    const { edit, base, settles, stored } = save(fate({ id: "e2", fate: "saved", base: none }));
    expect(await stored).toEqual({ id: "e2", base: none });
    const draft = { type: "note.set_text", note: recordId(5), text: "<p>x</p>", base };
    expect(edit).toHaveBeenCalledWith(homeId, [draft], settles);
    expect(await save(fate({ id: "e2", fate: "refused" })).stored).toEqual({
      id: "e2",
      base: null,
    });
  });

  test("that is not stored says why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tooLong = save({ saved: false, why: "broken", rule: "limit" } as unknown as Saved);
    expect(await tooLong.stored).toEqual({ why: expect.stringContaining("too long") });
    const full = save({ saved: false, why: "disk full" });
    expect(await full.stored).toEqual({ why: expect.stringContaining("disk is full") });
    expect(await save(new Error("x")).stored).toEqual({
      why: expect.stringContaining("not saved"),
    });
    vi.restoreAllMocks();
  });
});

test("creators are cleaned, and one without a family name is not stored", () => {
  const role = "author" as const;
  expect(
    cleanedCreators([
      { role, family: " Kim ", given: " Ada " },
      { role, family: "Lee", given: " " },
      { role, name: " A group " },
      { role, family: " " },
      { role, name: "" },
    ]),
  ).toEqual([
    { role, family: "Kim", given: "Ada" },
    { role, family: "Lee" },
    { role, name: "A group" },
  ]);
  expect(cleanedCreators([{ role, family: "", given: "Ada" }])).toBeNull();
});

test("a collection cannot go below itself", () => {
  const row = (n: number, parent: number | null): CollectionRow => ({
    record: recordId(n),
    parent: parent === null ? null : recordId(parent),
    name: "",
  });
  const rows = [row(3, 2), row(2, 1), row(1, null), row(4, null)];
  expect([...belowOf(rows, recordId(1))].sort()).toEqual([1, 2, 3].map(recordId));
  expect([...belowOf(rows, recordId(4))]).toEqual([recordId(4)]);
});

test("a family is counted by kind", () => {
  const rows = (["note", "attachment", "note"] as const).map((kind) => ({ kind }) as FamilyRow);
  expect(countOf(rows)).toEqual([
    ["note", 2],
    ["attachment", 1],
  ]);
});
