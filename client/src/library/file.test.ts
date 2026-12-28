import { expect, test } from "vitest";
import type { LibraryId, RecordId } from "../api/generated.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import type { Client } from "../host/tab.ts";
import { live } from "../../test/situations.ts";
import type { Desk } from "./desk.ts";
import { paperOf, reading } from "./file.tsx";

const library = "home" as LibraryId;
const pdf = { content_type: "application/pdf" };

const file = (record: string, stored: object | null, waiting: object | null = null) => ({
  kind: "attachment",
  record,
  parent: { text: "here", value: "item" },
  file: { text: "here", value: stored },
  device: { waiting },
});
const trashed = { text: "here", value: true };
const files = [
  file("text", { content_type: "text/plain" }),
  { ...file("old", pdf), trashed },
  { ...file("moved", pdf), parent: { text: "here", value: "another item" } },
  { ...file("loose", pdf), parent: { text: "here", value: null } },
  { ...file("moving", pdf), parent: { text: "on its way" } },
  file("paper", pdf),
  file("second", pdf),
  file("link", null),
  file("waits", null, pdf),
];
const below = (record: string, more: object = {}) => ({ record, kind: "attachment", ...more });
const item = (...children: object[]) => ({ kind: "item", record: "item", children });

function opened(answer: object, readFiles = true) {
  const watch = ({ record }: { record: string }) =>
    live(files.find((each) => each.record === record) ?? null);
  const desk = { client: { watch } as unknown as Client, row: { library, rights: { readFiles } } };
  return paperOf(desk as Desk, answer as RecordAnswer);
}

test("an item opens its first PDF that is not in the trash", async () => {
  const children = [
    below("note", { kind: "note" }),
    below("text"),
    below("link"),
    below("old"),
    below("paper"),
    below("second"),
  ];
  expect(await opened(item(...children))).toBe("paper");
  expect(await opened(item(below("text"), below("waits")))).toBe("waits");
});

test("an item without a PDF opens no file", async () => {
  expect(await opened(item())).toBeNull();
  expect(await opened(item(below("text"), below("link"), below("gone")))).toBeNull();
  expect(await opened(item(below("old")))).toBeNull();
});

test("a file opens itself when it is a PDF", async () => {
  expect(await opened(file("paper", pdf))).toBe("paper");
  expect(await opened(file("text", { content_type: "text/plain" }))).toBeNull();
  expect(await opened(file("link", null))).toBeNull();
  expect(await opened({ ...file("old", pdf), trashed })).toBe("old");
});

test("an item passes over a PDF that went into the trash after the item was read", async () => {
  const read = item(below("old", { trashed: false }), below("paper", { trashed: true }));
  expect(await opened(read)).toBe("paper");
});

test("an item passes over a PDF that is no longer below it", async () => {
  const read = item(below("moved"), below("loose"), below("moving"), below("paper"));
  expect(await opened(read)).toBe("paper");
  expect(await opened(item(below("moved"), below("loose"), below("moving")))).toBeNull();
  expect(await opened(file("moved", pdf))).toBe("moved");
});

test("the reader of another file is another reader", () => {
  const [one, other] = ["paper" as RecordId, "second" as RecordId];
  const close = () => {};
  expect(reading(one, null, close).key).not.toBe(reading(other, null, close).key);
  expect(reading(one, null, close).key).toBe(reading(one, {} as HTMLElement, close).key);
});

test("a note opens no file", async () => {
  expect(await opened({ kind: "note", record: "note", children: [] })).toBeNull();
});

test("nothing opens without the right to read files", async () => {
  expect(await opened(item(below("paper")), false)).toBeNull();
  expect(await opened(file("paper", pdf), false)).toBeNull();
});
