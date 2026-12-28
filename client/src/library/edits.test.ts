import { describe, expect, test, vi } from "vitest";
import { homeId, recordId } from "../../test/rows.ts";
import { live } from "../../test/situations.ts";
import { type CommandId, type Kind, type RecordId, limits } from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base, Draft, Seen } from "../core/command.ts";
import type { CellOfRecord } from "../core/read/cell.ts";
import type { FamilyRow } from "../core/read/family.ts";
import type { Tagged, TaggedItem } from "../core/read/tagged.ts";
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
  removeTag,
  renamingOf,
  saveText,
  store,
  tagAll,
  told,
  trash,
  trashShelf,
  whyOf,
} from "./edits.ts";
import { SLICE } from "../ui/slices.ts";
import { texts } from "./texts.ts";

const none = { version: null } as Base;
const cell = (value: unknown, base = none): Cell<unknown> => ({
  text: "here",
  value,
  base,
  from: "server",
  kept: [],
});

function opened(
  cells: readonly (CellOfRecord & { readonly name?: string })[] = [],
  answers: Partial<Client> = {},
  below: Record<RecordId, readonly RecordId[]> = {},
  shelves: readonly CollectionRow[] = [],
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
          ? question.records.flatMap((asked) =>
              cells.filter(
                ({ record, name = question.cell }) => record === asked && name === question.cell,
              ),
            )
          : question.ask === "family"
            ? question.records.flatMap((record) =>
                [...(below[record] ?? []), record].map((record) => ({ record })),
              )
            : question.ask === "collections"
              ? [...shelves]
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
    expect(await trash(at, [1, 2, 3].map(recordId), true)).toEqual({
      count: 2,
      refused: 0,
      why: null,
    });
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
    expect(await trash(at, [1, 4].map(recordId), false)).toEqual({
      count: 1,
      refused: 0,
      why: null,
    });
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

  const chosen = (n: number, kind: Kind, members: [string, Base][] = [], held: string[] = []) => ({
    ...{ record: recordId(n), kind, isListed: true },
    ...{ members: new Map(members), held: new Set(held) },
  });

  test("puts only items into a collection", async () => {
    const kinds: Kind[] = ["item", "note", "attachment"];
    const { at, batches } = opened(
      kinds.map((kind, n) => ({ record: recordId(n + 1), kind, cell: cell(null) })),
    );
    const all = kinds.map((kind, n) => chosen(n + 1, kind));
    expect(await collect(at, all, recordId(9), true)).toEqual({
      count: 1,
      refused: 0,
      why: expect.stringContaining("cannot be in a collection"),
    });
    expect(await collect(at, [chosen(1, "item")], recordId(9), true)).toMatchObject({ why: null });
    expect(batches[0]).toMatchObject([{ item: recordId(1), collection: recordId(9) }]);
  });

  test("gives a tag to the items that lack it when it is stored, on the bases of the tags it began with", async () => {
    const [removed, other, held, newer] = ["r", "o", "h", "n"].map(
      (version) => ({ version }) as unknown as Base,
    ) as [Base, Base, Base, Base];
    const items = [
      chosen(1, "item", [["tag:snow", other]]),
      chosen(2, "item", [
        ["tag:snow", other],
        ["tag:ice", removed],
      ]),
      chosen(3, "item", [["tag:ice", held]], ["tag:ice"]),
      chosen(4, "note"),
      chosen(5, "attachment"),
      chosen(6, "item"),
    ];
    const now = (n: number, kind: Kind, name: string, value: unknown, base = none) => ({
      ...{ record: recordId(n), kind, name },
      cell: cell(value, base),
    });
    const { at, batches } = opened([
      ...[1, 2, 3, 6].map((n) => now(n, "item", "tag:snow", true, other)),
      now(1, "item", "tag:ice", null),
      now(2, "item", "tag:ice", false, newer),
      now(3, "item", "tag:ice", true, held),
      now(4, "note", "tag:ice", null),
      now(5, "attachment", "tag:ice", null),
      now(6, "item", "tag:ice", true, newer),
    ]);
    expect(await tagAll(at, items, "ice")).toEqual({
      count: 2,
      refused: 0,
      why: texts.act.onlyItemsTag,
      isUntaken: false,
    });
    expect(batches).toEqual([
      [
        { type: "item.tag", item: recordId(1), tag: "ice", present: true, base: none },
        { type: "item.tag", item: recordId(2), tag: "ice", present: true, base: removed },
      ],
    ]);
    expect(await tagAll(at, [chosen(1, "item")], "ice")).toMatchObject({ why: null });
  });

  test("says when the device took none of a tag", async () => {
    const one = chosen(1, "item");
    const edit = async (): Promise<Saved> => ({ saved: false, why: "disk full" });
    const { at } = opened([{ ...one, cell: cell(null) }], { edit });
    expect(await tagAll(at, [one], "ice")).toMatchObject({ count: 0, isUntaken: true });
    const { at: notes } = opened([], { edit });
    const note = { ...one, kind: "note" as const };
    expect(await tagAll(notes, [note], "ice")).toMatchObject({ count: 0, isUntaken: false });
  });

  test("files and unfiles items on the bases of their memberships when the action began", async () => {
    const [one, two, newer] = ["a", "b", "n"].map(
      (version) => ({ version }) as unknown as Base,
    ) as [Base, Base, Base];
    const name = `collection:${recordId(9)}`;
    const began = [
      chosen(1, "item", [[name, one]], [name]),
      chosen(2, "item", [[name, two]]),
      chosen(3, "item", [[name, two]], [name]),
      chosen(4, "note", [[name, one]], [name]),
    ];
    const now = (n: number, value: boolean) => ({
      ...{ record: recordId(n), kind: n === 4 ? ("note" as const) : ("item" as const) },
      cell: cell(value, newer),
    });
    const { at, batches } = opened([now(1, true), now(2, true), now(3, false), now(4, true)]);
    expect(await collect(at, began, recordId(9), false)).toEqual({
      count: 2,
      refused: 0,
      why: null,
    });
    const out = { type: "item.collect", collection: recordId(9), present: false } as const;
    expect(batches).toEqual([
      [
        { ...out, item: recordId(1), base: one },
        { ...out, item: recordId(2), base: two },
      ],
    ]);
    batches.length = 0;
    expect(await collect(at, began, recordId(9), true)).toMatchObject({ count: 1 });
    expect(batches).toEqual([[{ ...out, present: true, item: recordId(3), base: two }]]);
  });

  const shelf = (n: number, parent: number | null): CollectionRow => ({
    record: recordId(n),
    parent: parent === null ? null : recordId(parent),
    name: `${n}`,
  });

  test("puts a collection into the trash on the base that its question read", async () => {
    const [old, newer] = ["o", "n"].map((version) => ({ version }) as unknown as Base) as [
      Base,
      Base,
    ];
    const read = { record: recordId(1), kind: "collection" as const, cell: cell(null, old) };
    const shelves = [shelf(1, null), shelf(2, 1)];
    const gone = belowOf(shelves, recordId(1));
    const { at, batches } = opened([{ ...read, cell: cell(false, newer) }], {}, {}, shelves);
    const trashed = (changed: object) => ({ is: "trashed", changed });
    expect(await trashShelf(at, recordId(1), gone, [read])).toEqual(
      trashed({ count: 1, refused: 0, why: null }),
    );
    expect(await trashShelf(at, recordId(1), gone, [{ ...read, cell: cell(true, old) }])).toEqual(
      trashed({ count: 0, refused: 0, why: null }),
    );
    expect(await trashShelf(at, recordId(3), new Set([recordId(3)]), [read])).toEqual({
      is: "hidden",
    });
    expect(batches).toEqual([
      [{ type: "record.trash", record: recordId(1), trashed: true, base: old }],
    ]);
  });

  test("looks at the collections inside one again when the edits before it end", async () => {
    const read = { record: recordId(1), kind: "collection" as const, cell: cell(null) };
    const item = { record: recordId(5), kind: "item" as const, cell: cell(null) };
    const shelves = [shelf(1, null), shelf(2, 1), shelf(3, null)];
    const gone = belowOf(shelves, recordId(1));
    const gate = Promise.withResolvers<void>();
    const batches: Draft[][] = [];
    const edit = async (_: unknown, drafts: Draft[]): Promise<Saved> => {
      batches.push(drafts);
      await gate.promise;
      return { saved: true, fates: [] };
    };
    const { at } = opened([read, item], { edit }, {}, shelves);
    const before = trash(at, [recordId(5)], true);
    const shelved = trashShelf(at, recordId(1), gone, [read]);
    await new Promise((done) => setTimeout(done));
    shelves.splice(0, shelves.length, shelf(1, null), shelf(2, null), shelf(3, 1));
    gate.resolve();
    await before;
    expect(await shelved).toEqual({ is: "changed", row: shelf(1, null), rows: shelves });
    expect(batches.flat().map(({ type }) => type)).toEqual(["record.trash"]);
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

  test("deletes permanently only what is in the trash", async () => {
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

  test("deletes a record permanently with all below it in one command", async () => {
    const rows = [row(3, 2), row(2, 1), row(4, 1), row(1), row(6, 5), row(5)];
    const { at, batches } = opened();
    expect(await purge(at, [1, 5].map(recordId), rows)).toEqual({
      count: 2,
      refused: 0,
      why: null,
    });
    expect(batches).toEqual([[whole(5, 6), whole(1, 2, 4, 3)]]);
  });

  test("deletes a record alone when the user chose nothing above it", async () => {
    const { at, batches } = opened();
    expect(await purge(at, [recordId(3)], [row(3)])).toEqual({ count: 1, refused: 0, why: null });
    expect(batches).toEqual([[whole(3)]]);
  });

  test("counts each chosen record, also one that goes with a chosen record above it", async () => {
    const rows = [row(3, 2), row(2, 1), row(1)];
    const { at, batches } = opened();
    expect(await purge(at, [3, 1].map(recordId), rows)).toEqual({
      count: 2,
      refused: 0,
      why: null,
    });
    expect(batches).toEqual([[whole(1, 2, 3)]]);
  });

  test("deletes two records that the device has below each other in a circle with one command", async () => {
    const { at, batches } = opened();
    const circle = [row(1, 2), row(2, 1)];
    expect(await purge(at, [recordId(1)], circle)).toEqual({ count: 1, refused: 0, why: null });
    expect(batches).toEqual([[whole(1, 2)]]);
  });

  test("cuts a family above the 10,000 cells of one request into its records, the lowest first", async () => {
    const three = Array.from({ length: 3 }, (_, n) => [`f${n}`, "x"]) as unknown as Seen;
    const notes = Array.from({ length: 3_333 }, (_, n) => row(n + 10, 1, three));
    const fits = opened();
    const one = [recordId(1)];
    expect(await purge(fits.at, one, [...notes, row(1)])).toEqual({
      count: 1,
      refused: 0,
      why: null,
    });
    expect(fits.batches.flat()).toMatchObject([{ record: recordId(1) }]);
    expect(fits.batches.flat()[0]).toHaveProperty("below.length", 3_333);

    const { at, batches } = opened();
    const mark = row(9, 10);
    expect(goesInParts(one, [...notes, row(1)])).toBe(false);
    expect(goesInParts(one, [mark, ...notes, row(1)])).toBe(true);
    expect(goesInParts([1, 2].map(recordId), [...notes, row(1), mark, row(2)])).toBe(true);
    expect(goesInParts([1, 2].map(recordId), [...notes, row(1), row(2)])).toBe(false);
    expect(await purge(at, one, [mark, ...notes, row(1)])).toEqual({
      count: 1,
      refused: 0,
      why: null,
    });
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
    expect(await purge(at, tops, rows)).toEqual({ count: 3, refused: 0, why: null });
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

describe("a tag of the whole library", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((version) => ({ version }) as never as Base) as [
    Base,
    Base,
    Base,
    Base,
  ];
  const colour = (value: string | null, base = none) => cell(value, base) as Cell<string>;
  const colours = (of: Record<string, Cell<string>>) => new Map(Object.entries(of));
  const item = (
    n: number,
    tags: Record<string, Base> = { ice: a },
    held = Object.keys(tags),
  ): TaggedItem => ({
    record: recordId(n),
    tags: new Map(Object.entries(tags)),
    held: new Set(held),
  });
  const items = (many: number) => Array.from({ length: many }, (_, n) => item(n + 1));
  const found = (more: Partial<Tagged> = {}): Tagged => ({
    ...{ items: [], holders: new Map(), colors: new Map() },
    ...more,
  });
  const holding = (first: Tagged, answers: Partial<Client> = {}) => {
    const asked: Question[] = [];
    let now = first;
    const watch = (question: Question) => {
      asked.push(question);
      return live(question.ask === "holders" ? 0 : now);
    };
    const becomes = (next: Tagged) => {
      now = next;
    };
    return { ...opened([], { watch: watch as never, ...answers }), asked, becomes };
  };
  const on = (n: number, tag: string, present: boolean, base: Base) =>
    ({ type: "item.tag", item: recordId(n), tag, present, base }) as const;
  const retag = (n: number, base: Base, to_base: Base) =>
    ({ type: "item.retag", item: recordId(n), tag: "ice", to: "snow", base, to_base }) as const;

  test("gets its new name in place of the old one on each item that has it, in one edit", async () => {
    const { at, batches, asked } = holding(
      found({ items: [item(1), item(2, { ice: b, snow: c, rain: d })] }),
    );
    expect(await (await renamingOf(at, "ice")).save("snow")).toEqual({
      count: 2,
      refused: 0,
      why: null,
    });
    expect(asked).toEqual([
      { ask: "tagged", library: homeId, tag: "ice" },
      { ask: "holders", library: homeId, tag: "snow" },
    ]);
    expect(batches).toEqual([[retag(1, a, none), retag(2, b, c)]]);
  });

  test("counts the items that the device changed, and apart from them what it refused", async () => {
    const all = found({ items: items(3) });
    const answering = (...fates: ("saved" | "refused")[]) =>
      holding(all, {
        edit: async () => ({ saved: true, fates: fates.map((fate) => ({ fate })) }) as never,
      }).at;
    const renamed = answering("refused", "saved", "refused");
    expect(await (await renamingOf(renamed, "ice")).save("snow")).toEqual({
      count: 1,
      refused: 2,
      why: null,
    });
    const untagged = answering("refused", "saved", "refused");
    expect(await removeTag(untagged, "ice", all)).toEqual({ count: 1, refused: 2, why: null });
  });

  test("takes its colour along to the new name, and leaves a name without colour as it is", async () => {
    const both = colours({ ice: colour("#112233", a), snow: colour("#445566", b) });
    const coloured = holding(found({ colors: both }));
    expect(await (await renamingOf(coloured.at, "ice")).save("snow")).toEqual({
      count: 0,
      refused: 0,
      why: null,
    });
    expect(coloured.batches).toEqual([
      [{ type: "tag.recolor", tag: "ice", to: "snow", color: "#112233", base: a, to_base: b }],
    ]);
    const plain = holding(
      found({ items: items(1), colors: colours({ snow: colour("#445566", b) }) }),
    );
    await (await renamingOf(plain.at, "ice")).save("snow");
    expect(plain.batches.flat().map(({ type }) => type)).toEqual(["item.retag"]);
  });

  test("says before Save that the old name loses its colour, also when the new name has the same one and no item has either", async () => {
    const same = colours({ ice: colour("#d92d20", a), snow: colour("#d92d20", b) });
    const { at, batches } = holding(found({ colors: same }));
    const rename = await renamingOf(at, "ice");
    expect(rename.shows("snow")).toEqual([
      "When this dialog opened, no item had “ice”.",
      "When this dialog opened, no item had “snow”.",
      "“ice” loses the colour Red, and “snow” keeps it.",
    ]);
    expect(await rename.save("snow")).toEqual({ count: 0, refused: 0, why: null });
    expect(batches).toEqual([
      [{ type: "tag.recolor", tag: "ice", to: "snow", color: "#d92d20", base: a, to_base: b }],
    ]);
  });

  const libraryOf = (
    holders: Record<string, number>,
    edit?: (_: unknown, drafts: Draft[]) => Promise<Saved>,
  ) => {
    const watch = ({ ask, tag }: { ask: string; tag: string }) =>
      live(
        ask === "holders"
          ? (holders[tag] ?? 0)
          : found({ items: items(holders[tag] ?? 0), holders: new Map(Object.entries(holders)) }),
      );
    return opened([], { watch: watch as never, ...(edit && { edit }) });
  };
  const asks = (tag: string, many: string) => ({
    count: 0,
    refused: 0,
    why: expect.stringMatching(`“${tag}” is already a tag, on ${many}.*cannot be taken back`),
  });
  const full = { count: 0, refused: 0, why: expect.stringContaining("disk is full") };
  const noRoom = async (): Promise<Saved> => ({ saved: false, why: "disk full" });

  test("becomes one with a tag that exists only when the user confirms the same name again", async () => {
    const { at, batches } = libraryOf({ ice: 1, snow: 3, rain: 0, "x y": 2 });
    const rename = await renamingOf(at, "ice");
    expect(await rename.save("snow")).toEqual(asks("snow", "3 items"));
    expect(await rename.save(" x y ")).toEqual(asks("x y", "2 items"));
    expect(await rename.save("snow")).toEqual(asks("snow", "3 items"));
    expect(await rename.save(" ice")).toEqual({ count: 0, refused: 0, why: null });
    expect(await rename.save("snow")).toEqual(asks("snow", "3 items"));
    expect(batches).toEqual([]);
    expect(await rename.save("snow ")).toEqual({ count: 1, refused: 0, why: null });
    expect(batches).toMatchObject([[{ tag: "ice", to: "snow" }]]);
    expect(await (await renamingOf(at, "ice")).save("rain")).toEqual({
      count: 1,
      refused: 0,
      why: null,
    });
  });

  test("is named whole in the question, also when two names differ at the end", async () => {
    const [tag, next] = ["a".repeat(limits.nameBytes), `${"a".repeat(limits.nameBytes - 1)}b`];
    const { at } = libraryOf({ [tag]: 1, [next]: 3 });
    const { why } = await (await renamingOf(at, tag)).save(next);
    expect(why).toContain(`“${next}” is already a tag, on 3 items.`);
    expect(why).toContain(`“${tag}” becomes one with it.`);
  });

  test("names apart two tags that differ only in their spaces, in the question and under the name", async () => {
    const { at } = libraryOf({ "field  notes\u202e": 1, "field notes": 2 });
    const rename = await renamingOf(at, "field  notes\u202e");
    expect(rename.shows("field notes")).toEqual([
      "When this dialog opened, “field\u00a0\u00a0notes” was on 1 item, counting the trash.",
      "When this dialog opened, “field notes” was on 2 items, so the two tags become one.",
      "Save takes “field\u00a0\u00a0notes” off 1 item.",
      "1 of them gets “field notes”.",
    ]);
    expect((await rename.save("field notes")).why).toContain(
      "Now “field notes” is already a tag, on 2 items. Press Save again and “field\u00a0\u00a0notes” becomes one with it.",
    );
  });

  test("is asked about once for a name, also when it has more items by the next press", async () => {
    const holders = { ice: 1, snow: 3 };
    const rename = await renamingOf(libraryOf(holders, noRoom).at, "ice");
    expect(await rename.save("snow")).toEqual(asks("snow", "3 items"));
    holders.snow = 5;
    expect(await rename.save("snow")).toEqual(full);
    expect(await rename.save("snow")).toEqual(full);
    expect(await rename.save("rain")).toEqual(full);
    expect(await rename.save("snow")).toEqual(asks("snow", "5 items"));
  });

  test("is asked about when the name got its first items after a press that stored nothing", async () => {
    const holders = { ice: 1, snow: 0 };
    const rename = await renamingOf(libraryOf(holders, noRoom).at, "ice");
    expect(await rename.save("snow")).toEqual(full);
    holders.snow = 1;
    expect(await rename.save("snow")).toEqual(asks("snow", "1 item"));
    expect(await rename.save("snow")).toEqual(full);
  });

  test("is asked about once after a rename that ended in part, whoever gave the items the name", async () => {
    const holders = { ice: SLICE + 1, snow: 0 };
    let room = 1;
    const sent: Draft[][] = [];
    const { at } = libraryOf(holders, async (_: unknown, drafts: Draft[]) => {
      sent.push(drafts);
      room -= 1;
      return room < 0 ? noRoom() : { saved: true, fates: [] };
    });
    const rename = await renamingOf(at, "ice");
    expect(await rename.save("snow")).toEqual({ ...full, count: SLICE });
    Object.assign(holders, { ice: 1, snow: SLICE });
    expect(await rename.save("snow")).toEqual(asks("snow", `${SLICE} items`));
    holders.snow += 1;
    expect(await rename.save("snow")).toEqual(full);
    expect(await rename.save("snow")).toEqual(full);
    expect(sent.map(({ length }) => length)).toEqual([SLICE, 1, 1, 1]);
    expect(sent.slice(1).flat()).toEqual(
      Array.from({ length: 3 }, () => retag(SLICE + 1, a, none)),
    );
  });

  test("says after a rename that ended in part how many items are left, beside the counts of the opening", async () => {
    const holders = { ice: SLICE + 1, snow: 0, rain: 0 };
    let room = 1;
    const sent: Draft[][] = [];
    const { at } = libraryOf(holders, async (_: unknown, drafts: Draft[]) => {
      sent.push(drafts);
      room -= 1;
      return room < 0 ? noRoom() : { saved: true, fates: [] };
    });
    const rename = await renamingOf(at, "ice");
    const opening = `When this dialog opened, “ice” was on ${SLICE + 1} items, counting the trash.`;
    expect(rename.shows("snow")).toEqual([
      opening,
      "When this dialog opened, no item had “snow”.",
      `Save takes “ice” off ${SLICE + 1} items.`,
      `${SLICE + 1} of them get “snow”.`,
    ]);
    expect(await rename.save("snow")).toEqual({ ...full, count: SLICE });
    Object.assign(holders, { ice: 1, snow: SLICE });
    const left = `${SLICE} of them were changed by an earlier Save, and 1 is left.`;
    expect(rename.shows("")).toEqual([opening, left]);
    expect(rename.shows("rain")).toEqual([
      opening,
      left,
      "When this dialog opened, no item had “rain”.",
      "Save takes “ice” off 1 item.",
      "1 of them gets “rain”.",
    ]);
    room = 1;
    expect(await rename.save("rain")).toEqual({ count: 1, refused: 0, why: null });
    expect(sent.at(-1)).toEqual([{ ...retag(SLICE + 1, a, none), to: "rain" }]);
    expect(rename.shows("rain")).toEqual([
      opening,
      `${SLICE + 1} of them were changed by an earlier Save, and 0 are left.`,
      "When this dialog opened, no item had “rain”.",
    ]);
  });

  test("is renamed by the answer of the opening of its dialog, whatever comes later", async () => {
    const later = found({
      items: [item(1, { ice: b, snow: c }), item(2)],
      colors: colours({ ice: colour("#112233") }),
    });
    let asked = 0;
    const { at, batches } = opened([], {
      watch: (({ ask }: { ask: string }) => {
        const now = asked === 0 ? found({ items: [item(1)] }) : ask === "holders" ? 0 : later;
        asked += 1;
        return live(now);
      }) as never,
    });
    const rename = await renamingOf(at, "ice");
    expect(await rename.save("snow")).toEqual({ count: 1, refused: 0, why: null });
    expect(batches).toEqual([[retag(1, a, none)]]);
    expect(asked).toBe(2);
  });

  test("is taken off the items that the user confirmed, with its colour", async () => {
    const { at, batches, asked } = holding(found({ items: items(3) }));
    const confirmed = found({
      items: [item(1), item(2, { ice: b, snow: d })],
      colors: colours({ ice: colour("#112233", c), snow: colour("#445566", d) }),
    });
    expect(await removeTag(at, "ice", confirmed)).toEqual({ count: 2, refused: 0, why: null });
    expect(asked).toEqual([]);
    expect(batches).toEqual([
      [
        on(1, "ice", false, a),
        on(2, "ice", false, b),
        { type: "tag.color", tag: "ice", color: null, base: c },
      ],
    ]);
  });

  test("gets the name without the spaces around it", async () => {
    const { at, batches, asked } = holding(found({ items: items(1) }));
    expect(await (await renamingOf(at, "ice")).save("  snow ")).toEqual({
      count: 1,
      refused: 0,
      why: null,
    });
    expect(asked).toMatchObject([{ tag: "ice" }, { tag: "snow" }]);
    expect(batches).toMatchObject([[{ tag: "ice", to: "snow" }]]);
  });

  test("that keeps its name, or that nothing has, stores nothing", async () => {
    const same = holding(found({ items: items(2) }));
    for (const name of ["ice", " ice ", "  "]) {
      expect(await (await renamingOf(same.at, "ice")).save(name)).toEqual({
        count: 0,
        refused: 0,
        why: null,
      });
    }
    const unused = holding(found());
    expect(await (await renamingOf(unused.at, "ice")).save("snow")).toEqual({
      count: 0,
      refused: 0,
      why: null,
    });
    expect(await removeTag(unused.at, "ice", found())).toEqual({ count: 0, refused: 0, why: null });
    expect([same.batches, unused.batches]).toEqual([[], []]);
    expect(same.asked).toEqual(
      Array.from({ length: 3 }, () => ({ ask: "tagged", library: homeId, tag: "ice" })),
    );
  });

  test("works on the items and versions of the opening, whatever comes between two steps", async () => {
    const all = items(SLICE + 1);
    const batches: Draft[][] = [];
    const edit = async (_: unknown, drafts: Draft[]): Promise<Saved> => {
      batches.push(drafts);
      const later = all.map(({ record, held }) => ({ record, tags: new Map([["ice", d]]), held }));
      world.becomes(found({ items: [...later, item(SLICE + 2)] }));
      return { saved: true, fates: [] };
    };
    const world = holding(found({ items: all }), { edit: edit as never });
    expect((await (await renamingOf(world.at, "ice")).save("snow")).count).toBe(SLICE + 1);
    expect(batches).toHaveLength(2);
    expect(batches.flat().map((draft) => [Object(draft).item, Object(draft).base])).toEqual(
      all.map(({ record }) => [record, a]),
    );
  });

  test.each([
    [SLICE, false, [SLICE]],
    [SLICE, true, [SLICE - 1, 2]],
    [SLICE + 1, true, [SLICE, 2]],
    [1, true, [2]],
  ])(
    "of %i items, with a colour: %s, never has more than a slice in one edit, the colour with the last item",
    async (many, isColoured, lengths) => {
      const colors = colours({ ice: colour(isColoured ? "#112233" : null) });
      const { at, batches } = holding(found({ items: items(many), colors }));
      expect((await (await renamingOf(at, "ice")).save("snow")).count).toBe(many);
      expect(batches.map(({ length }) => length)).toEqual(lengths);
      expect(batches.at(-1)?.map(({ type }) => type)).toEqual([
        ...Array.from({ length: isColoured ? 1 : many }, () => "item.retag"),
        ...(isColoured ? ["tag.recolor"] : []),
      ]);
    },
  );

  test("says beside a full disk what the steps before it changed and what the device refused", async () => {
    const stopped = (drafts: number) => {
      const fates = Array.from({ length: drafts }, (_, n) => ({
        fate: n === 0 ? "refused" : "saved",
      }));
      const answers = [{ saved: true, fates } as unknown as Saved];
      const edit = async () => answers.shift() ?? noRoom();
      return holding(found({ items: items(SLICE + 1) }), { edit }).at;
    };
    const rest =
      "A change of yours was not taken. It is kept under “Changes to decide”. The disk is full, so this is not saved. Free some space on this device.";
    expect((await (await renamingOf(stopped(SLICE), "ice")).save("snow")).why).toBe(
      `${SLICE - 1} items now have the tag snow. ${rest}`,
    );
    const all = found({ items: items(SLICE + 1) });
    expect((await removeTag(stopped(SLICE), "ice", all)).why).toBe(
      `The tag ice is taken off ${SLICE - 1} items. ${rest}`,
    );
  });

  test("counts apart after a rename that ended in part the items it changed and those the device refused, and sends neither again", async () => {
    const fates = Array.from({ length: SLICE }, (_, n) => ({
      fate: n === 0 ? "refused" : "saved",
    }));
    const answers = [{ saved: true, fates } as unknown as Saved];
    const sent: Draft[][] = [];
    const edit = async (_: unknown, drafts: Draft[]) => {
      sent.push(drafts);
      return answers.shift() ?? noRoom();
    };
    const { at } = holding(found({ items: items(SLICE + 1) }), { edit: edit as never });
    const rename = await renamingOf(at, "ice");
    expect(await rename.save("snow")).toMatchObject({ count: SLICE - 1, refused: 1 });
    expect(rename.shows("rain")).toEqual([
      `When this dialog opened, “ice” was on ${SLICE + 1} items, counting the trash.`,
      `${SLICE - 1} of them were changed by an earlier Save, 1 was not taken and is under “Changes to decide”, and 1 is left.`,
      "When this dialog opened, no item had “rain”.",
      "Save takes “ice” off 1 item.",
      "1 of them gets “rain”.",
    ]);
    answers.push({ saved: true, fates: [] });
    expect(await rename.save("rain")).toEqual({ count: 1, refused: 0, why: null });
    expect(sent.at(-1)).toEqual([{ ...retag(SLICE + 1, a, none), to: "rain" }]);
  });

  test("says why when the device does not store it, and counts what it stored", async () => {
    let left = 1;
    const edit = vi.fn(async (): Promise<Saved> => {
      left -= 1;
      return left < 0 ? { saved: false, why: "disk full" } : { saved: true, fates: [] };
    });
    const { at } = holding(found(), { edit });
    expect(await removeTag(at, "ice", found({ items: items(SLICE + 1) }))).toEqual({
      count: SLICE,
      refused: 0,
      why: expect.stringContaining("disk is full"),
    });
    const long = holding(found({ items: items(1) }), {
      edit: async () => ({ saved: false, why: "broken", id: "" as never, rule: "limit" }),
    });
    expect(await (await renamingOf(long.at, "ice")).save("x".repeat(2000))).toEqual({
      count: 0,
      refused: 0,
      why: expect.stringContaining("too long"),
    });
  });
});

test.each([
  [2, 0, null, "2 entries moved to the trash"],
  [0, 1, null, "A change of yours was not taken. It is kept under “Changes to decide”."],
  [
    ...[1, 2, "The disk is full."],
    "1 entry moved to the trash. 2 changes of yours were not taken. They are kept under “Changes to decide”. The disk is full.",
  ],
  [0, 0, null, null],
] as [number, number, string | null, string | null][])(
  "a change of %i records, with %i refused by the device, tells both",
  (count, refused, why, words) => {
    expect(told({ count, refused, why }, texts.act.done.trash)).toBe(words);
  },
);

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
    expect(await stored).toEqual({ base: none });
    const draft = { type: "note.set_text", note: recordId(5), text: "<p>x</p>", base };
    expect(edit).toHaveBeenCalledWith(homeId, [draft], settles);
    expect(await save(fate({ id: "e2", fate: "refused" })).stored).toEqual({ away: ["e2"] });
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
