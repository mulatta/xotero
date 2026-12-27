import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { Command, CommandId, Fields, LibraryId, RecordId, Sha256 } from "../api/generated.ts";
import type { AnnotationRow } from "../core/read/annotations.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { type Refused, Texts } from "../ui/typing.ts";
import { type Changes, List } from "./list.tsx";
import { marksOf, moveOf } from "./marks.ts";

const [home, elsewhere] = ["home", "elsewhere"] as [LibraryId, LibraryId];
const [paper, other] = ["paper", "other"] as [RecordId, RecordId];
const base = { version: "a" as CommandId };

const cell = (value: unknown) => ({ text: "here", value, base, kept: [], from: "server" });
const row = (record: string, values: Partial<Fields["annotation"]>, isDeleted = false) =>
  ({
    record,
    cells: new Proxy({}, { get: (_, field) => cell(values[field as "type"] ?? null) }),
    trashed: cell(isDeleted),
    seen: [],
    by: null,
    mine: true,
    waiting: false,
  }) as unknown as AnnotationRow;
const kept = (command: object, more: Partial<KeptEdit> = {}) =>
  ({
    id: JSON.stringify(command),
    library: home,
    record: (command as { annotation: RecordId }).annotation,
    command: command as Command,
    why: "gone",
    server: null,
    ...more,
  }) as KeptEdit;

const changes = {
  comments: new Texts(),
  comment: () => async () => ({ why: "" }),
} as unknown as Changes;
const shown = ({
  rows = [],
  edits = [],
  ...more
}: {
  rows?: readonly AnnotationRow[];
  edits?: readonly KeptEdit[];
  chosen?: RecordId;
  unsaved?: ReadonlyMap<string, Refused<string>>;
  canChange?: () => boolean;
  onDecide?: () => void;
}) => {
  const html = renderToStaticMarkup(
    <List
      marks={marksOf(rows)}
      kept={edits}
      library={home}
      attachment={paper}
      pages={1}
      chosen={null}
      fresh={null}
      canMark
      unsaved={new Map()}
      isOther={() => false}
      canChange={() => true}
      changes={changes}
      onChoose={() => {}}
      {...more}
    />,
  );
  return html
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .map((text) => text.trim())
    .filter((text) => text !== "");
};

test("the marks are in the order of the document, and in one order where they share a place", () => {
  const rows = [
    row("c", { order: "000002|000000|000000" }),
    row("d", { order: "000000|000009|000000" }),
    row("e", {}),
    row("b", { order: "000000|000009|000000" }),
    row("a", { order: "000001|000000|000000" }),
  ];
  expect(marksOf(rows).map(({ record }) => record)).toEqual(["b", "d", "a", "c", "e"]);
});

test("a mark that moves takes its place in the list along", () => {
  const [mark] = marksOf([row("a", { type: "note", order: "000001|000000|000000" })]);
  const place = { type: "note", page: 0, point: [1, 2] } as const;
  const order = "000000|000000|000000";
  expect(mark && moveOf(mark, place, "ab".repeat(32) as Sha256, order)).toMatchObject([
    { field: "position" },
    { field: "order", value: order },
  ]);
});

describe("the list names what the server did not take", () => {
  const set = (annotation: string, value: string) => ({
    type: "annotation.set",
    annotation,
    field: "comment",
    value,
  });

  test("beside the value of the server", () => {
    const text = shown({
      rows: [row("a", { type: "note", comment: "Theirs" })],
      edits: [kept(set("a", "Mine"), { server: cell("Theirs") as KeptEdit["server"] })],
    });
    expect(text).toContain("Theirs");
    expect(text).toContain("The server did not take your change of the comment:");
    expect(text).toContain("Mine");
    expect(text.join()).not.toContain("deleted for good");
  });

  test("a new annotation, with what the user wrote to it later", () => {
    const create = (parent: RecordId, text: string) => ({
      type: "annotation.create",
      annotation: `of ${parent}`,
      parent,
      values: { text },
    });
    const text = shown({
      edits: [
        kept(create(paper, "The text under it"), { why: "denied" }),
        kept(set(`of ${paper}`, "Written later"), { why: "behind" }),
        kept(create(other, "On another file"), { why: "denied" }),
        kept(set(`of ${other}`, "Later on another file"), { why: "behind" }),
      ],
    });
    expect(text).toContain(
      "The server did not take this annotation. Its text is kept on this device.",
    );
    expect(text).toContain("The text under it");
    expect(text).toContain("Written later");
    expect(text.join()).not.toContain("another file");
  });

  test("each change once, so that the list has as many as wait for a decision", () => {
    const create = { type: "annotation.create", annotation: "new", parent: paper, values: {} };
    const edits = [
      kept(create, { why: "denied" }),
      kept(set("new", "Written later"), { why: "behind" }),
      kept(set("new", "And once more"), { why: "behind" }),
      kept(set("a", "Under a mark"), { server: cell("Theirs") as KeptEdit["server"] }),
      kept(set("gone", "Of a mark that is gone")),
    ];
    const text = shown({ rows: [row("a", { type: "note" })], edits });
    const told = text.filter((line) =>
      /^(The server did not take|An annotation of this)/.test(line),
    );
    expect(told).toHaveLength(edits.length);
  });

  test("a change of an annotation that is gone for good", () => {
    const text = shown({
      edits: [
        kept(set("a", "A long thought")),
        kept(set("b", "Of another library"), { library: elsewhere }),
        kept({ type: "item.set", annotation: "c", field: "title", value: "No annotation" }),
      ],
    });
    expect(text).toContain(
      "An annotation of this library was deleted for good before the server had your change of the comment:",
    );
    expect(text).toContain("A long thought");
    expect(text.join()).not.toMatch(/another library|No annotation/);
  });
});

describe("the way to the place where the user decides", () => {
  const edits = [
    kept({ type: "annotation.create", annotation: "new", parent: paper, values: {} }),
    kept({ type: "annotation.set", annotation: "new", field: "comment", value: "Later" }),
    kept(
      { type: "annotation.set", annotation: "a", field: "comment", value: "Mine" },
      { server: cell("Theirs") as KeptEdit["server"] },
    ),
    kept({ type: "annotation.set", annotation: "gone", field: "comment", value: "Late" }),
    kept({ type: "annotation.create", annotation: "far", parent: other, values: {} }),
  ];
  const rows = [row("a", { type: "note" })];
  const way = { onDecide: () => {} };

  test("is a button beside the number of changes that the list names", () => {
    const text = shown({ rows, edits, ...way });
    expect(text).toContain("4 changes need your decision.");
    expect(text).toContain("Decide these changes");
    expect(shown({ rows, edits: edits.slice(2, 3), ...way })).toContain(
      "1 change needs your decision.",
    );
  });

  test("is not there when nothing waits", () => {
    expect(shown({ rows, edits: edits.slice(4), ...way }).join()).not.toMatch(/Decide|wait/);
  });

  test("is not there when the reader has no such place behind it", () => {
    expect(shown({ rows, edits }).join()).not.toMatch(/Decide|wait for/);
  });
});

describe("a text that was not saved", () => {
  const unsaved = new Map([["a", { value: "A long text", why: "It is too long." }]]);

  test("is named at its annotation, which has the text in its field", () => {
    const rows = [row("a", { type: "note" }), row("b", { type: "note" })];
    const text = shown({ rows, unsaved });
    expect(text.join(" ")).toContain("It is too long. The text is still in the field");
    expect(shown({ rows, unsaved, chosen: "a" as RecordId })).toContain("It is too long.");
  });

  test("is there as a whole when its annotation is not", () => {
    for (const rows of [[], [row("a", { type: "note" }, true)]]) {
      const text = shown({ rows, unsaved });
      expect(text).toContain("It is too long.");
      expect(text).toContain("A long text");
    }
  });

  test("is there as a whole when the user may no longer change its annotation", () => {
    const rows = [row("a", { type: "note" })];
    const text = shown({ rows, unsaved, chosen: "a" as RecordId, canChange: () => false });
    expect(text.filter((line) => line === "It is too long.")).toHaveLength(1);
    expect(text).toContain("A long text");
    expect(text.join()).not.toContain("still in the field");
  });
});
