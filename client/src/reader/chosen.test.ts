import { describe, expect, test } from "vitest";
import type { CommandId, RecordId } from "../api/generated.ts";
import type { Seen } from "../core/command.ts";
import {
  afterRemoval,
  type Chosen,
  clicked,
  keyed,
  none,
  oneOf,
  sameTargets,
  settledOf,
  targetsOf,
} from "./chosen.ts";
import type { Mark } from "./marks.ts";

const mark = (record: string, isDeleted = false) => ({ record: record as RecordId, isDeleted });
const marks = [mark("a"), mark("b"), mark("x", true), mark("c"), mark("d"), mark("y", true)];
const plain = { isWide: false, isAway: false };
const wide = { isWide: true, isAway: false };
const away = { isWide: false, isAway: true };

const said = ({ part, selection: { records, active } }: Chosen) =>
  `${part}: ${[...records].join()} at ${active?.record ?? "nothing"}`;
const click = (from: Chosen, record: string, held = plain) =>
  clicked(from, marks, marks.find((one) => one.record === record) ?? mark(record), held);
const key = (from: Chosen, name: string, held = plain, part = from.part) =>
  keyed(from, marks, part, name, held, 2) ?? from;

describe("a click in the list", () => {
  test("selects one annotation, and with Shift all from the last one to this one", () => {
    const one = click(none, "b");
    expect(said(one)).toBe("alive: b at b");
    expect(said(click(one, "d", wide))).toBe("alive: b,c,d at d");
    expect(said(click(click(one, "d", wide), "a", wide))).toBe("alive: a,b at a");
  });

  test("adds an annotation with Ctrl or Cmd, and takes it out again", () => {
    const two = click(click(none, "a"), "d", away);
    expect(said(two)).toBe("alive: a,d at d");
    expect(said(click(two, "a", away))).toBe("alive: d at a");
  });

  test("in the trash begins a selection of the trash, whatever was selected before", () => {
    const alive = click(click(none, "a"), "b", wide);
    expect(said(click(alive, "y", away))).toBe("deleted: y at y");
    expect(said(click(alive, "y", wide))).toBe("deleted: x,y at y");
    expect(said(click(click(alive, "y"), "c", away))).toBe("alive: c at c");
  });
});

describe("a key in the list", () => {
  test("moves the selection as in the list of entries", () => {
    const from = click(none, "b");
    expect(said(key(from, "ArrowDown"))).toBe("alive: c at c");
    expect(said(key(from, "ArrowUp"))).toBe("alive: a at a");
    expect(said(key(from, "End"))).toBe("alive: d at d");
    expect(said(key(from, "Home"))).toBe("alive: a at a");
    expect(said(key(key(from, "ArrowUp"), "PageDown"))).toBe("alive: c at c");
    expect(said(key(key(from, "End"), "ArrowDown"))).toBe("alive: d at d");
  });

  test("reaches with Shift, and moves away without selecting with Ctrl", () => {
    const from = click(none, "b");
    expect(said(key(from, "ArrowDown", wide))).toBe("alive: b,c at c");
    expect(said(key(key(from, "ArrowDown", wide), "ArrowUp", wide))).toBe("alive: b at b");
    const moved = key(key(from, "ArrowDown", away), "ArrowDown", away);
    expect(said(moved)).toBe("alive: b at d");
    expect(said(key(moved, " ", away))).toBe("alive: b,d at d");
    expect(said(key(moved, " "))).toBe("alive: d at d");
  });

  test("selects every annotation of its part with Ctrl+A", () => {
    expect(said(key(click(none, "b"), "a", away))).toBe("alive: a,b,c,d at b");
    expect(said(key(click(none, "x"), "a", away))).toBe("deleted: x,y at x");
  });

  test("of the trash stays in the trash", () => {
    const from = click(none, "x");
    expect(said(key(from, "ArrowDown"))).toBe("deleted: y at y");
    expect(said(key(key(from, "ArrowDown"), "ArrowDown"))).toBe("deleted: y at y");
    expect(said(key(click(none, "a"), "ArrowDown", plain, "deleted"))).toBe("deleted: x at x");
  });

  test("that the list does not know changes nothing", () => {
    expect(keyed(click(none, "b"), marks, "alive", "x", plain, 2)).toBeNull();
    expect(keyed(click(none, "b"), marks, "alive", "a", plain, 2)).toBeNull();
    expect(keyed(none, marks, "alive", " ", plain, 2)).toBeNull();
  });
});

describe("a selection holds only annotations that its part of the list shows", () => {
  const all = key(click(none, "b"), "a", away);
  const without = marks.map((one) => (one.record === "b" ? mark("b", true) : one));

  test("so one that went to the trash leaves it", () => {
    expect(said(settledOf(all, without))).toBe("alive: a,c,d at nothing");
    expect(said(settledOf(click(none, "x"), [mark("x")]))).toBe("deleted:  at nothing");
  });

  test("and one that comes back is not selected again", () => {
    expect(said(settledOf(settledOf(all, without), marks))).toBe("alive: a,c,d at nothing");
  });

  test("and it is the same selection while nothing left", () => {
    expect(settledOf(all, marks)).toBe(all);
    expect(settledOf(none, marks)).toBe(none);
  });

  test("and Shift reaches from where its annotation is now", () => {
    const one = click(none, "c");
    const fewer = marks.filter(({ record }) => record !== "a");
    const moved = settledOf(one, fewer);
    expect(said(clicked(moved, fewer, mark("d"), wide))).toBe("alive: c,d at d");
  });

  test("and a range reaches from the annotation where it began, when one comes back above it", () => {
    const fewer = marks.filter(({ record }) => record !== "a");
    const range = clicked(clicked(none, fewer, mark("c"), plain), fewer, mark("d"), wide);
    const back = settledOf(range, marks);
    expect(said(back)).toBe("alive: c,d at d");
    expect(said(clicked(back, marks, mark("d"), wide))).toBe("alive: c,d at d");
    expect(said(key(back, "ArrowUp", wide))).toBe("alive: c at c");
    expect(said(key(key(back, "ArrowUp", wide), "ArrowDown", wide))).toBe("alive: c,d at d");
  });

  test("and a range whose first annotation left reaches from the active one", () => {
    const range = click(click(none, "b"), "d", wide);
    const without = marks.map((one) => (one.record === "b" ? mark("b", true) : one));
    const left = settledOf(range, without);
    expect(said(left)).toBe("alive: c,d at d");
    expect(said(keyed(left, without, "alive", "ArrowUp", wide, 2) ?? left)).toBe("alive: c,d at c");
  });

  test("and from the first annotation when the active one left too", () => {
    const range = click(click(none, "b"), "c", wide);
    const without = marks.map((one) =>
      one.record === "b" || one.record === "c" ? mark(one.record, true) : one,
    );
    const left = settledOf(range, without);
    expect(said(left)).toBe("alive:  at nothing");
    expect(said(clicked(left, without, mark("d"), wide))).toBe("alive: a,d at d");
  });

  test("and a range does not reach from an annotation that left and came back", () => {
    const without = marks.map((one) => (one.record === "d" ? mark("d", true) : one));
    const left = settledOf(click(none, "d"), without);
    expect(said(left)).toBe("alive:  at nothing");
    const back = settledOf(left, marks);
    expect(said(back)).toBe("alive:  at nothing");
    expect(said(key(back, "ArrowDown", wide))).toBe("alive: a at a");
    expect(said(clicked(back, marks, mark("b"), wide))).toBe("alive: a,b at b");
  });

  test("and a range does not reach from where a selection that the user emptied began", () => {
    const emptied = key(click(click(none, "b"), "b", away), "ArrowDown", away);
    expect(said(emptied)).toBe("alive:  at c");
    expect(said(key(settledOf(emptied, marks), "ArrowDown", wide))).toBe("alive: c,d at d");
  });

  test("and a range does not reach from where a key that only moves the focus left it", () => {
    const range = key(click(click(none, "a"), "b", wide), "End", away);
    expect(said(range)).toBe("alive: a,b at d");
    const without = marks.map((one) => (one.record === "a" ? mark("a", true) : one));
    const left = settledOf(range, without);
    expect(said(left)).toBe("alive: b at d");
    const home = keyed(left, without, "alive", "Home", away, 2) ?? left;
    expect(said(home)).toBe("alive: b at b");
    expect(said(keyed(home, without, "alive", "ArrowDown", wide, 2) ?? home)).toBe(
      "alive: b,c at c",
    );
  });
});

describe("an annotation that the user just made", () => {
  const fresh = oneOf("new" as RecordId, marks);
  const later = [...marks, mark("new")];

  test("is selected at once by its id, before the list has it", () => {
    expect(said(fresh)).toBe("alive: new at new");
    expect(settledOf(fresh, marks)).toBe(fresh);
  });

  test("gets its place when the list has it", () => {
    expect(said(settledOf(fresh, later))).toBe("alive: new at new");
    expect(said(clicked(settledOf(fresh, later), later, mark("c"), wide))).toBe(
      "alive: c,d,new at c",
    );
  });

  test("is selected at once when the list has it already", () => {
    expect(said(oneOf("c" as RecordId, marks))).toBe("alive: c at c");
    expect(said(clicked(oneOf("c" as RecordId, marks), marks, mark("d"), wide))).toBe(
      "alive: c,d at d",
    );
  });

  test("is not selected when the user selected something else before the list had it", () => {
    expect(said(settledOf(click(fresh, "c"), later))).toBe("alive: c at c");
    expect(said(settledOf(key(fresh, "End"), later))).toBe("alive: d at d");
    expect(said(settledOf(click(fresh, "b", wide), later))).toBe("alive: a,b at b");
    expect(said(settledOf(click(fresh, "b", away), later))).toBe("alive: b at b");
    expect(said(settledOf(key(fresh, "a", away), later))).toBe("alive: a,b,c,d at nothing");
    expect(said(settledOf(key(fresh, "ArrowDown", wide), later))).toBe("alive: a at a");
  });

  test("is not selected again after it left", () => {
    const gone = settledOf(settledOf(fresh, later), marks);
    expect(said(settledOf(gone, later))).toBe("alive:  at nothing");
  });

  test("is not selected when the list first has it in the trash, nor when it comes back", () => {
    const gone = settledOf(fresh, [...marks, mark("new", true)]);
    expect(said(gone)).toBe("alive:  at nothing");
    expect(said(settledOf(gone, later))).toBe("alive:  at nothing");
    expect(said(clicked(gone, later, mark("b"), wide))).toBe("alive: a,b at b");
  });
});

describe("the targets of a press", () => {
  const base = (version: string) => ({ version: version as CommandId });
  const seen = (version: string) => [["comment", version]] as unknown as Seen;
  const row = (record: string, isDeleted: boolean, version = "v1", more: object = {}) =>
    ({
      record,
      isDeleted,
      row: {
        seen: seen(version),
        trashed: { text: "here", value: isDeleted, base: base(version) },
        mine: !record.startsWith("of another"),
        ...more,
      },
    }) as unknown as Mark;
  const listed = [row("a", false), row("of another", false), row("b", false), row("x", true)];
  const mine = ({ row: { mine } }: Mark) => mine;
  const chosen = (marks: readonly Mark[], ...records: string[]) =>
    records.reduce<Chosen>(
      (from, record) =>
        clicked(from, marks, marks.find((one) => one.record === record) as Mark, away),
      none,
    );
  const all = chosen(listed, "a", "of another", "b");

  test("are the selected annotations that the user may change, each with what the list knew of it", () => {
    expect(targetsOf("trash", all, listed, mine)).toEqual({
      how: "trash",
      drafts: [
        { type: "record.trash", record: "a", trashed: true, base: base("v1") },
        { type: "record.trash", record: "b", trashed: true, base: base("v1") },
      ],
    });
    expect(targetsOf("restore", chosen(listed, "x"), listed, mine).drafts).toEqual([
      { type: "record.trash", record: "x", trashed: false, base: base("v1") },
    ]);
    expect(targetsOf("purge", chosen(listed, "x"), listed, mine).drafts).toEqual([
      { type: "record.purge", record: "x", seen: seen("v1") },
    ]);
  });

  test("are none when the press is for the other part of the list", () => {
    expect(targetsOf("restore", all, listed, mine).drafts).toEqual([]);
    expect(targetsOf("purge", all, listed, mine).drafts).toEqual([]);
    expect(targetsOf("trash", chosen(listed, "x"), listed, mine).drafts).toEqual([]);
  });

  test("are none when nothing is selected", () => {
    expect(targetsOf("trash", none, listed, mine).drafts).toEqual([]);
  });

  describe("of a question", () => {
    const trash = [row("x", true), row("y", true)];
    const asked = targetsOf("purge", chosen(trash, "x"), trash, mine);
    const now = (marks: readonly Mark[], ...records: string[]) =>
      targetsOf("purge", chosen(marks, ...records), marks, mine);

    test("are the same while the selection and its annotations are", () => {
      expect(sameTargets(asked, now(trash, "x"))).toBe(true);
      const sent = [row("x", true, "v1", { waiting: true }), row("y", true)];
      expect(sameTargets(asked, now(sent, "x"))).toBe(true);
    });

    test("are the same when the list names what it knew in another order", () => {
      const known = (...cells: string[]) => cells.map((cell) => [cell, `of ${cell}`]);
      const one = [row("x", true, "v1", { seen: known("type", "trashed") }), row("y", true)];
      const other = [row("x", true, "v1", { seen: known("trashed", "type") }), row("y", true)];
      expect(sameTargets(now(one, "x"), now(other, "x"))).toBe(true);
      const changed = [row("x", true, "v1", { seen: known("trashed", "color") }), row("y", true)];
      expect(sameTargets(now(one, "x"), now(changed, "x"))).toBe(false);
    });

    test("are others when another annotation is selected", () => {
      expect(sameTargets(asked, now(trash, "y"))).toBe(false);
      expect(sameTargets(asked, now(trash, "x", "y"))).toBe(false);
      expect(sameTargets(asked, now(trash))).toBe(false);
    });

    test("are others when somebody changed the annotation", () => {
      const changed = [row("x", true, "v2"), row("y", true)];
      expect(sameTargets(asked, now(changed, "x"))).toBe(false);
    });

    test("are others when the annotation left the trash", () => {
      const restored = [row("x", false), row("y", true)];
      expect(
        sameTargets(
          asked,
          targetsOf("purge", settledOf(chosen(trash, "x"), restored), restored, mine),
        ),
      ).toBe(false);
    });
  });
});

describe("after a removal", () => {
  const rows = ["a", "b", "c", "d"] as RecordId[];
  const stay =
    (...records: string[]) =>
    (record: RecordId) =>
      !records.includes(record);
  const next = (from: Chosen, ...records: string[]) =>
    said(afterRemoval(rows, from, stay(...records)));

  test("the next annotation is selected", () => {
    expect(next(click(none, "b"), "b")).toBe("alive: c at c");
    expect(next(click(click(none, "a"), "b", wide), "a", "b")).toBe("alive: c at c");
  });

  test("the one before it when it was the last", () => {
    expect(next(click(none, "d"), "d")).toBe("alive: c at c");
    expect(next(click(click(none, "c"), "d", wide), "c", "d")).toBe("alive: b at b");
  });

  test("an annotation of somebody else that stays, when it comes next", () => {
    expect(next(key(click(none, "a"), "a", away), "a", "c", "d")).toBe("alive: b at b");
  });

  test("the next one that is still in its part of the list", () => {
    expect(next(click(none, "a"), "a", "b")).toBe("alive: c at c");
    expect(next(click(none, "c"), "c", "d")).toBe("alive: b at b");
  });

  test("nothing when none is left", () => {
    expect(next(key(click(none, "a"), "a", away), "a", "b", "c", "d")).toBe("alive:  at nothing");
  });

  test("and Shift reaches from its new place", () => {
    const after = afterRemoval(rows, click(none, "b"), stay("a", "b"));
    expect(after).toMatchObject({ selection: { active: { record: "c", index: 0 } }, anchor: "c" });
    expect(said(key(settledOf(after, marks), "ArrowDown", wide))).toBe("alive: c,d at d");
  });
});
