import { expect, test, vi } from "vitest";
import type { CommandId, LibraryId, RecordId } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import type { Client, Quoted, Saved } from "../host/tab.ts";
import { Queue } from "./queue.ts";
import type { Quotation } from "./quote.ts";
import { notingOf } from "./to-note.tsx";

const library = "l" as LibraryId;
const attachment = "a" as RecordId;
const item = "i" as RecordId;
const note = "n" as RecordId;
const saved: Saved = {
  saved: true,
  fates: [{ id: "c" as CommandId, fate: "saved", base: { version: "c" } as Base }],
};

function reader(answer: Quoted = saved) {
  const quote = vi.fn<Client["quote"]>(async () => answer);
  const queue = new Queue(async () => saved);
  let isOpen = true;
  const troubles: (string | null)[] = [];
  const noting = notingOf({
    client: { quote } as unknown as Client,
    library,
    attachment,
    item,
    queue,
    isOpen: () => isOpen,
    onTrouble: (why) => troubles.push(why),
  });
  const close = () => {
    isOpen = false;
  };
  return { quote, queue, noting, close, troubles };
}

const words: Quotation = { text: "Words", comment: "", page: "2" };

test("a quotation holds the reader's line from the choice, while the words of its pages are read", async () => {
  const { quote, queue, noting } = reader();
  const reading = Promise.withResolvers<Quotation | null>();
  const said = noting.put({ of: "a selection", quotation: () => reading.promise }, note, "A note");
  let isSettled = false;
  void queue.settled().then(() => {
    isSettled = true;
  });
  await new Promise((done) => setTimeout(done));
  expect(isSettled).toBe(false);
  reading.resolve(words);
  expect(await said).toBe("Added to “A note”.");
  await queue.settled();
  expect(quote).toHaveBeenCalledWith(library, {
    attachment,
    item,
    note,
    html: "<blockquote><p>Words</p></blockquote><p>Page 2</p>",
  });
});

test("a choice made again while it waits asks once, and a choice after it settled asks again", async () => {
  const { quote, queue, noting } = reader();
  const before = Promise.withResolvers<void>();
  void queue.turn(() => before.promise);
  const asked = { of: "a selection", quotation: async () => words };
  const first = noting.put(asked, note, "A note");
  const again = noting.put({ ...asked }, note, "A note");
  const elsewhere = noting.put(asked, null, "New note");
  expect(again).toBe(first);
  before.resolve();
  expect(await Promise.all([first, again, elsewhere])).toEqual([
    "Added to “A note”.",
    "Added to “A note”.",
    "Added to a new note.",
  ]);
  expect(quote.mock.calls.map(([, { note }]) => note)).toEqual([note, null]);
  expect(await noting.put(asked, note, "A note")).toBe("Added to “A note”.");
  expect(quote).toHaveBeenCalledTimes(3);
});

test("a choice made again after the file went to another item and came back asks once, while the same choice under the other item is its own", async () => {
  const quote = vi.fn<Client["quote"]>(async () => saved);
  const queue = new Queue(async () => saved);
  const under = (item: RecordId) =>
    notingOf({
      client: { quote } as unknown as Client,
      library,
      attachment,
      item,
      queue,
      isOpen: () => true,
      onTrouble: () => {},
    });
  const before = Promise.withResolvers<void>();
  void queue.turn(() => before.promise);
  const asked = { of: "an annotation", quotation: async () => words };
  const first = under(item);
  const chosen = [first.put(asked, note, "A note"), first.put(asked, null, "New note")];
  const other = "o" as RecordId;
  const elsewhere = under(other).put(asked, null, "New note");
  const back = under(item);
  const again = [back.put({ ...asked }, note, "A note"), back.put({ ...asked }, null, "New note")];
  before.resolve();
  await Promise.all([...chosen, elsewhere, ...again]);
  expect(quote.mock.calls.map(([, { item, note }]) => [item, note])).toEqual([
    [item, note],
    [item, null],
    [other, null],
  ]);
});

test("a quotation whose reader closed before its turn hands nothing on", async () => {
  const { quote, queue, noting, close } = reader();
  const before = Promise.withResolvers<void>();
  void queue.turn(() => before.promise);
  const said = noting.put({ of: "a selection", quotation: async () => words }, null, "New note");
  close();
  before.resolve();
  expect(await said).toBeNull();
  expect(quote).not.toHaveBeenCalled();
});

test("a quotation that the store refuses says why, and one kept for a decision names its note", async () => {
  const asked = { of: "an annotation", quotation: async () => words };
  const moved = reader({ saved: false, why: "moved" });
  expect(await moved.noting.put(asked, note, "A note")).toBe(
    "This file is no longer under the same item. Nothing was added.",
  );
  const away = reader({ saved: false, why: "away" });
  expect(await away.noting.put(asked, note, "A note")).toBeNull();
  expect(away.troubles).toEqual(["This note is not on this device yet. Try again in a moment."]);
  const kept = reader({ saved: true, fates: [{ id: "c" as CommandId, fate: "refused" }] });
  expect(await kept.noting.put(asked, note, "A note")).toBe(
    "“A note” changed in the meantime, so the quotation waits for your decision.",
  );
});
