import { describe, expect, test } from "vitest";
import { recordId } from "../../test/rows.ts";
import {
  extended,
  found,
  isAmong,
  moved,
  nothing,
  only,
  opening,
  soleOf,
  spanOf,
  stepOf,
  toggled,
} from "./selection.ts";

const row = (index: number) => ({ record: recordId(index), index });

describe("a selection", () => {
  test("has one row after a click, and more after a click with the control key", () => {
    const one = only(row(3));
    expect([...one.records]).toEqual([recordId(3)]);
    const two = toggled(one, row(5));
    expect([...two.records]).toEqual([recordId(3), recordId(5)]);
    expect([...toggled(two, row(3)).records]).toEqual([recordId(5)]);
    expect(two.active).toEqual(row(5));
  });

  test("has no row after the control key takes off the last row that the list shows", () => {
    const hidden = new Set([recordId(3)]);
    const two = toggled(only(row(3)), row(5));
    expect(toggled(two, row(5), hidden)).toEqual({ records: new Set(), active: row(5), anchor: 5 });
    const three = toggled(two, row(7));
    expect([...toggled(three, row(7), hidden).records]).toEqual([recordId(3), recordId(5)]);
    expect([...toggled(two, row(7), new Set([recordId(3), recordId(5)])).records]).toEqual([
      recordId(3),
      recordId(5),
      recordId(7),
    ]);
  });

  test("reaches from the last clicked row to the present one, in both directions", () => {
    const from = only(row(5));
    expect(spanOf(from, 8)).toEqual([5, 9]);
    expect(spanOf(from, 2)).toEqual([2, 6]);
    const wide = extended(from, row(8), [5, 6, 7, 8].map(recordId));
    expect(spanOf(wide, 4)).toEqual([4, 6]);
    expect(wide.active).toEqual(row(8));
    expect(spanOf(nothing, 1)).toEqual([0, 2]);
  });

  test("stays as it is while the active row moves away from it", () => {
    const from = only(row(5));
    const away = moved(from, row(7));
    expect([...away.records]).toEqual([recordId(5)]);
    expect(away.active).toEqual(row(7));
    expect(spanOf(away, 8)).toEqual([5, 9]);
    expect(found(away, { record: recordId(7), index: 9 })).toMatchObject({ anchor: 5 });
    expect([...toggled(away, row(7)).records]).toEqual([recordId(5), recordId(7)]);
  });

  test("follows its active row to another place, and no other row", () => {
    const from = only(row(5));
    const moved = found(from, { record: recordId(5), index: 9 });
    expect(moved.active?.index).toBe(9);
    expect(spanOf(moved, 10)).toEqual([9, 11]);
    expect(found(from, row(7))).toBe(from);
    expect(found(from, row(5))).toBe(from);
    const wide = extended(from, row(8), [5, 6, 7, 8].map(recordId));
    expect(found(wide, { record: recordId(8), index: 2 })).toMatchObject({ anchor: 5 });
  });
});

test("a row is among the selected rows when it is one of several", () => {
  const two = toggled(only(row(3)), row(5));
  expect([isAmong(two, recordId(3)), isAmong(two, recordId(5))]).toEqual([true, true]);
  expect(isAmong(two, recordId(7))).toBe(false);
  expect(isAmong(only(row(3)), recordId(3))).toBe(false);
  expect(isAmong(nothing, recordId(3))).toBe(false);
});

describe("a wish to open a row", () => {
  const made = () => {
    const at: { place: number | null | undefined; isLatest: boolean } = {
      place: undefined,
      isLatest: true,
    };
    const { wish, hear } = opening(
      recordId(3),
      () => at.isLatest,
      () => at.place,
    );
    const said: string[] = [];
    const told = (place: number | null | undefined) => {
      at.place = place;
      hear();
      said.push(wish.standing());
    };
    return { at, wish, told, said };
  };

  test("waits while the list has not said where its row is, also when it asks again", () => {
    const { wish, told, said } = made();
    expect(wish.standing()).toBe("waiting");
    for (const place of [3, undefined, 4, undefined]) {
      told(place);
    }
    expect(said).toEqual(["allowed", "waiting", "allowed", "waiting"]);
  });

  test("is gone for good once its row left the list or another input came", () => {
    const left = made();
    for (const place of [3, null, 3]) {
      left.told(place);
    }
    expect(left.said).toEqual(["allowed", "gone", "gone"]);
    const later = made();
    later.told(3);
    later.at.isLatest = false;
    expect(later.wish.standing()).toBe("gone");
    later.at.isLatest = true;
    expect(later.wish.standing()).toBe("gone");
  });

  test("tells who waits for it at each answer, until they stop", () => {
    const { wish, told } = made();
    let times = 0;
    const stop = wish.heard(() => {
      times += 1;
    });
    told(undefined);
    told(3);
    stop();
    told(4);
    expect(times).toBe(2);
  });
});

test("the key Enter has a row to open when one row alone is selected", () => {
  const one = only(row(3));
  expect(soleOf(one)).toBe(recordId(3));
  expect(soleOf(moved(one, row(7)))).toBe(recordId(3));
  expect(soleOf(toggled(one, row(5)))).toBeNull();
  expect(soleOf(nothing)).toBeNull();
});

test("a key leads to a row that is there", () => {
  const from = (key: string, index: number, total = 100) => stepOf(key, index, total, 20);
  expect(["ArrowUp", "ArrowDown", "Home", "End"].map((key) => from(key, 5))).toEqual([4, 6, 0, 99]);
  expect([from("PageUp", 5), from("PageUp", 45), from("PageDown", 45)]).toEqual([0, 25, 65]);
  expect([from("ArrowUp", 0), from("ArrowDown", 99), from("ArrowDown", -1)]).toEqual([0, 99, 0]);
  expect(from("ArrowDown", 0, 0)).toBeNull();
  expect(from("x", 5)).toBeNull();
});
