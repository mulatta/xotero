import { describe, expect, test } from "vitest";
import type { RecordId } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import { home, type InLibrary } from "../ui/address.ts";
import { lostIn, nearest } from "./arrival.ts";

const [shelf, item, paper, other, notes] = ["shelf", "item", "paper", "other", "notes"].map(
  (name) => name as RecordId,
) as [RecordId, RecordId, RecordId, RecordId, RecordId];
const here = (value: unknown) => ({ text: "here", value });
const pdf = { content_type: "application/pdf" };
const file = (record: RecordId, parent: RecordId | null, stored: object, trashed = false) => ({
  kind: "attachment",
  record,
  parent: here(parent),
  trashed: here(trashed),
  file: here(stored),
  device: { waiting: null },
});
const records: Record<string, object> = {
  item: { kind: "item", record: item, trashed: here(false) },
  gone: { kind: "item", record: "gone", trashed: here(true) },
  paper: file(paper, item, pdf),
  old: file("old" as RecordId, item, pdf, true),
  loose: file("loose" as RecordId, null, pdf),
  other: file(other, "elsewhere" as RecordId, pdf),
  notes: file(notes, item, { content_type: "text/plain" }),
};
const at = (more: Partial<InLibrary>): InLibrary => ({ ...home(null), ...more });
const lost = (place: InLibrary, canRead = true, isListed = async (_: RecordId) => true) =>
  lostIn(
    place,
    Promise.resolve([{ record: shelf, parent: null, name: "Shelf" }]),
    async (record) => (records[record] ?? null) as RecordAnswer | null,
    canRead,
    isListed,
  );

describe("a place that the tab arrives at", () => {
  test("is there when its collection, entry and file are", async () => {
    expect(await lost(at({ spot: { collection: shelf }, entry: item, reading: paper }))).toBeNull();
    expect(await lost(at({ entry: paper, reading: paper }))).toBeNull();
    expect(await lost(at({ spot: "trash", entry: "gone" as RecordId }))).toBeNull();
    expect(
      await lost(at({ spot: "trash", entry: "old" as RecordId, reading: "old" as RecordId })),
    ).toBeNull();
    expect(await lost(at({ reading: "loose" as RecordId }))).toBeNull();
  });

  test("has lost a collection that is not listed", async () => {
    expect(await lost(at({ spot: { collection: "trashed" as RecordId }, entry: item }))).toBe(
      "collection",
    );
  });

  test("has lost an entry that is deleted, or in the trash outside the trash", async () => {
    expect(await lost(at({ entry: "deleted" as RecordId }))).toBe("entry");
    expect(await lost(at({ entry: "gone" as RecordId, reading: paper }))).toBe("entry");
  });

  test("in the trash has lost an entry that left the trash", async () => {
    expect(await lost(at({ spot: "trash", entry: item }))).toBe("restored");
    expect(await lost(at({ spot: "trash", entry: "deleted" as RecordId }))).toBe("entry");
  });

  test("in the results of a search in files begun in the trash keeps an entry that is not in the trash", async () => {
    const found = at({ spot: "trash", files: "estuary", entry: item, reading: paper });
    expect(await lost(found, true, async () => true)).toBeNull();
    expect(await lost(found, true, async () => false)).toBe("outside");
  });

  test("in the results of a search in files begun in the trash has lost an entry in the trash", async () => {
    const old = "old" as RecordId;
    const inFiles = { spot: "trash", files: "estuary" } as const;
    expect(await lost(at({ ...inFiles, entry: old, reading: old }))).toBe("entry");
    expect(await lost(at({ ...inFiles, entry: "gone" as RecordId }))).toBe("entry");
  });

  test("has lost an entry that its list does not show", async () => {
    const asked: RecordId[] = [];
    const notListed = async (record: RecordId) => {
      asked.push(record);
      return false;
    };
    const place = at({ spot: { collection: shelf }, entry: item, reading: paper });
    expect(await lost(place, true, notListed)).toBe("outside");
    expect(asked).toEqual([item]);
    expect(await lost(place, true, async () => true)).toBeNull();
    expect(await lost(at({ entry: "deleted" as RecordId }), true, notListed)).toBe("entry");
    expect(await lost(at({ spot: "trash", entry: item }), true, notListed)).toBe("restored");
  });

  test("has lost a file that the reader cannot show for its entry", async () => {
    expect(await lost(at({ entry: item, reading: "old" as RecordId }))).toBe("file");
    expect(await lost(at({ entry: item, reading: other }))).toBe("file");
    expect(await lost(at({ entry: item, reading: notes }))).toBe("file");
    expect(await lost(at({ entry: item, reading: "deleted" as RecordId }))).toBe("file");
    expect(await lost(at({ entry: item, reading: item }))).toBe("file");
    expect(await lost(at({ entry: item, reading: paper }), false)).toBe("file");
  });
});

describe("the nearest place", () => {
  const full = at({ spot: { collection: shelf }, entry: item, reading: paper });

  test("of a lost collection is the whole library", () => {
    expect(nearest(full, "collection", full)).toEqual(home(null));
  });

  test("of a lost entry is its collection", () => {
    expect(nearest(full, "entry", full)).toEqual(at({ spot: { collection: shelf } }));
  });

  test("of an entry that its list does not show is its collection", () => {
    expect(nearest(full, "outside", full)).toEqual(at({ spot: { collection: shelf } }));
  });

  test("of an entry that left the trash is the trash", () => {
    const inTrash = at({ spot: "trash", entry: item });
    expect(nearest(inTrash, "restored", inTrash)).toEqual(at({ spot: "trash" }));
  });

  test("of a lost file is its entry", () => {
    expect(nearest(full, "file", full)).toEqual(at({ spot: { collection: shelf }, entry: item }));
  });

  test("is none when the user went on before the tab knew", () => {
    const moved = at({ spot: "trash", entry: other });
    expect(nearest(moved, "collection", full)).toBeNull();
    expect(nearest(moved, "entry", full)).toBeNull();
    expect(nearest(at({ ...full, reading: null }), "file", full)).toBeNull();
    expect(nearest(at({ ...full, entry: other }), "collection", full)).toEqual(home(null));
  });
});
