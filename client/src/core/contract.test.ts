import { expect, expectTypeOf, test } from "vitest";
import type { Commands, CommandType, Outcomes, Page, RecordId, Sha256 } from "../api/generated.ts";
import type { Cell } from "./cells.ts";
import type { Base, CellName, CommandRule, CommandRules, Draft, Many, Seen } from "./command.ts";
import type { StoredBytes } from "./file.ts";
import type { Outgoing } from "./log.ts";
import type { RecordAnswer } from "./read/record.ts";
import type { Answer } from "./read.ts";
import type { Exchange } from "./sync.ts";

const item = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;

function drafts(cell: Cell<string>, answer: RecordAnswer): Draft[] {
  if (cell.text !== "here") {
    // @ts-expect-error a text that is on its way has no base
    return [{ type: "note.set_text", note: item, text: "", base: cell.base }];
  }
  const { base } = cell;
  return [
    { type: "item.set", item, field: "title", value: "A title", base },
    { type: "item.set", item, field: "type", value: "book", base },
    { type: "item.tag", item, tag: "to read", present: true, base: answer.unset },
    { type: "item.create", item, values: { type: "article" } },
    { type: "record.purge", record: item, seen: answer.seen },
    // @ts-expect-error a base that no screen showed
    { type: "note.set_text", note: item, text: "", base: { version: null } },
    // @ts-expect-error an edit without its base
    { type: "note.set_text", note: item, text: "" },
    // @ts-expect-error the value of another field
    { type: "item.set", item, field: "creators", value: "A title", base },
    // @ts-expect-error a creation has no base
    { type: "item.create", item, values: {}, base },
    // @ts-expect-error a purge of versions that no screen showed
    { type: "record.purge", record: item, seen: [] },
    // @ts-expect-error a purge by its digest alone
    { type: "record.purge", record: item, base: "" },
  ];
}

test("a draft names what its user saw", () => {
  expectTypeOf(drafts).returns.toEqualTypeOf<Draft[]>();
  expectTypeOf<Base>().not.toEqualTypeOf<Seen>();
});

test("each command has its row in the rules", () => {
  expectTypeOf<keyof CommandRules>().toEqualTypeOf<CommandType>();
  expectTypeOf<CommandRule<"item.create">["cell"]>().toEqualTypeOf<null>();
  expectTypeOf<CommandRule<"record.purge">["cell"]>().toEqualTypeOf<null>();
  expectTypeOf<CommandRule<"item.tag">["cell"]>().toEqualTypeOf<
    (command: Commands["item.tag"]) => CellName
  >();
  // @ts-expect-error the other commands have no row
  const rules: CommandRules = { "item.create": null as never };
  expect(rules).toBeDefined();
});

test("a request holds at least one command", () => {
  expectTypeOf<Outgoing["commands"]>().not.toEqualTypeOf<Outgoing["commands"][number][]>();
  // @ts-expect-error no command
  const none: Many<number> = [];
  expect(none).toEqual([]);
});

test("a file is chosen from bytes that were stored", () => {
  // @ts-expect-error a digest and a size alone
  const loose: StoredBytes = { sha256: "" as Sha256, size: 1 };
  expect(loose.size).toBe(1);
});

test("a reply has the answer of its call", () => {
  const read = (exchange: Exchange): Outcomes | Page | null => {
    if (exchange.reply.kind !== "answer") {
      return null;
    }
    switch (exchange.to) {
      case "commands":
        expectTypeOf(exchange.reply.answer).toEqualTypeOf<Outcomes>();
        return exchange.reply.answer;
      case "changes":
        expectTypeOf(exchange.reply.answer).toEqualTypeOf<Page>();
        return exchange.reply.answer;
      default:
        return null;
    }
  };
  expectTypeOf(read).returns.toEqualTypeOf<Outcomes | Page | null>();
});

test("a question has its own answer", () => {
  expectTypeOf<Answer<{ ask: "tags"; library: never; scope: "all" }>>().toExtend<
    readonly { tag: string }[]
  >();
  expectTypeOf<Extract<RecordAnswer, { kind: "note" }>["cells"]>().toEqualTypeOf<{
    readonly text: Cell<string>;
  }>();
});
