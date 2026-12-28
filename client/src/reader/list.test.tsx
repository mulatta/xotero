import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { Command, CommandId, Fields, LibraryId, RecordId, Sha256 } from "../api/generated.ts";
import type { AnnotationRow } from "../core/read/annotations.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import { type Refused, Texts } from "../ui/typing.ts";
import { type Chosen, clicked, none, oneOf } from "./chosen.ts";
import { type Changes, List } from "./list.tsx";
import { type Mark, marksOf, moveOf } from "./marks.ts";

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
interface Shown {
  rows?: readonly AnnotationRow[];
  edits?: readonly KeptEdit[];
  chosen?: RecordId | Chosen;
  unsaved?: ReadonlyMap<string, Refused<string>>;
  canMark?: boolean;
  canChange?: (mark: Mark) => boolean;
  onDecide?: () => void;
}

const markup = ({ rows = [], edits = [], chosen = none, ...more }: Shown) => {
  const marks = marksOf(rows);
  return renderToStaticMarkup(
    <List
      marks={marks}
      kept={edits}
      library={home}
      attachment={paper}
      pages={1}
      chosen={typeof chosen === "string" ? oneOf(chosen, marks) : chosen}
      fresh={null}
      canMark
      unsaved={new Map()}
      isOther={() => false}
      canChange={() => true}
      changes={changes}
      onSelect={() => {}}
      onFocused={() => {}}
      onShow={() => {}}
      onRemove={async () => false}
      toNote={null}
      onRest={() => {}}
      {...more}
    />,
  );
};

const shown = (given: Shown) => {
  const html = markup(given);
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
    expect(text.join()).not.toContain("deleted permanently");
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

  test("a change of an annotation that is deleted permanently", () => {
    const text = shown({
      edits: [
        kept(set("a", "A long thought")),
        kept(set("b", "Of another library"), { library: elsewhere }),
        kept({ type: "item.set", annotation: "c", field: "title", value: "No annotation" }),
      ],
    });
    expect(text).toContain(
      "An annotation of this library was deleted permanently before the server had your change of the comment:",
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

describe("the list works by selection", () => {
  const rows = [
    row("a", { type: "note", order: "1" }),
    row("b", { type: "note", order: "2" }),
    row("c", { type: "note", order: "3" }),
    row("x", { type: "note", order: "4" }, true),
    row("y", { type: "note", order: "5" }, true),
  ];
  const marks = marksOf(rows);
  const [a, b, , x] = marks as [Mark, Mark, Mark, Mark];
  const plain = { isWide: false, isAway: false };
  const two = clicked(clicked(none, marks, a, plain), marks, b, { isWide: true, isAway: false });
  const inTrash = clicked(none, marks, x, plain);
  const above = "Actions for the selection";
  const ofTrash = "Actions for the selection in the trash";

  const buttons = (html: string) =>
    [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].map(([, given = "", inside = ""]) => {
      const said = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(given)?.[1];
      const words = inside
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return {
        name: said("aria-label") ?? words,
        title: said("title"),
        isDisabled: / disabled=""/.test(given),
        isPressed: said("aria-pressed") === "true",
        takesTab: said("tabindex") === "0",
        isRow: said("class") === "mark-open",
      };
    });
  const bar = (html: string, name: string) => {
    const [, inside] =
      new RegExp(`role="toolbar" aria-label="${name}">(.*?)</div>`, "s").exec(html) ?? [];
    return inside === undefined
      ? null
      : buttons(inside).map(({ name, title, isDisabled }) => ({ name, title, isDisabled }));
  };
  const named = (html: string, name: string) =>
    buttons(html).filter((button) => button.name === name).length;
  const rowsOf = (html: string) => buttons(html).filter(({ isRow }) => isRow);

  test("one control above the list moves the selection to the trash", () => {
    const html = markup({ rows, chosen: two });
    expect(bar(html, above)).toEqual([
      { name: "Move to the trash", title: "Move to the trash", isDisabled: false },
    ]);
    expect(named(html, "Move to the trash")).toBe(1);
  });

  test("the trash has its controls above it, and none on an annotation", () => {
    const html = markup({ rows, chosen: inTrash });
    expect(bar(html, ofTrash)).toEqual([
      { name: "Restore", title: "Restore", isDisabled: false },
      { name: "Delete permanently", title: undefined, isDisabled: false },
    ]);
    expect([named(html, "Restore"), named(html, "Delete permanently")]).toEqual([1, 1]);
    expect(bar(html, above)).toEqual([
      { name: "Move to the trash", title: "Move to the trash", isDisabled: true },
    ]);
  });

  test("a control is disabled while nothing is selected that the user may change", () => {
    const isOff = (html: string, name: string) =>
      bar(html, name)?.map(({ isDisabled }) => isDisabled);
    expect(isOff(markup({ rows }), above)).toEqual([true]);
    expect(isOff(markup({ rows }), ofTrash)).toEqual([true, true]);
    expect(isOff(markup({ rows, chosen: two }), ofTrash)).toEqual([true, true]);
    const others = { canChange: ({ record }: Mark) => record === "c" };
    expect(isOff(markup({ rows, chosen: two, ...others }), above)).toEqual([true]);
    expect(isOff(markup({ rows, chosen: inTrash, ...others }), ofTrash)).toEqual([true, true]);
    const mixed = clicked(two, marks, marks[2] as Mark, { isWide: true, isAway: false });
    expect(isOff(markup({ rows, chosen: mixed, ...others }), above)).toEqual([false]);
  });

  test("a library that the user only reads has no such control", () => {
    const html = markup({ rows, chosen: two, canMark: false, canChange: () => false });
    expect([bar(html, above), bar(html, ofTrash)]).toEqual([null, null]);
    expect(rowsOf(html).map(({ isPressed }) => isPressed)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  test("each selected annotation is pressed, and no other", () => {
    const pressed = (chosen: Chosen) =>
      rowsOf(markup({ rows, chosen })).map(({ isPressed }) => isPressed);
    expect(pressed(none)).toEqual([false, false, false, false, false]);
    expect(pressed(two)).toEqual([true, true, false, false, false]);
    expect(pressed(inTrash)).toEqual([false, false, false, true, false]);
  });

  test("the Tab key reaches one annotation of each part: the active one, or the first", () => {
    const tabs = (chosen: Chosen) =>
      rowsOf(markup({ rows, chosen })).map(({ takesTab }) => takesTab);
    expect(tabs(none)).toEqual([true, false, false, true, false]);
    expect(tabs(two)).toEqual([false, true, false, true, false]);
    expect(tabs(clicked(none, marks, marks[4] as Mark, plain))).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
  });

  test("a comment is edited when one annotation is selected, and not when two are", () => {
    const fields = (chosen: Chosen) => markup({ rows, chosen }).split("<textarea").length - 1;
    expect([fields(none), fields(clicked(none, marks, a, plain)), fields(two)]).toEqual([0, 1, 0]);
    expect(fields(inTrash)).toBe(0);
  });
});
