import { describe, expect, test } from "vitest";
import { type Act, actOf, type Box } from "./keys.ts";

const pressed = (key: string, shiftKey = false, isComposing = false) => ({
  key,
  shiftKey,
  nativeEvent: { isComposing },
});

describe("a key in a field of the pane", () => {
  test("Escape throws a typed text away and is left alone when nothing is typed", () => {
    for (const box of ["short", "long", "lined"] as const) {
      expect(actOf(box, pressed("Escape"), true), box).toBe("cancel");
      expect(actOf(box, pressed("Escape"), false), box).toBeNull();
    }
  });

  test("Enter saves or begins a line by the kind of the field", () => {
    const wanted: Record<Box, [Act | null, Act | null]> = {
      short: ["save", "save"],
      long: ["save", null],
      lined: [null, "save"],
    };
    for (const [box, acts] of Object.entries(wanted) as [Box, [Act | null, Act | null]][]) {
      const found = [false, true].map((shift) => actOf(box, pressed("Enter", shift), true));
      expect(found, box).toEqual(acts);
    }
  });

  test("a key that belongs to a composition does nothing", () => {
    for (const key of ["Enter", "Escape"]) {
      expect(actOf("short", pressed(key, false, true), true), key).toBeNull();
      expect(actOf("lined", pressed(key, true, true), true), key).toBeNull();
    }
  });

  test("any other key is left to the field", () => {
    expect(actOf("lined", pressed("a"), true)).toBeNull();
    expect(actOf("long", pressed("Tab", true), true)).toBeNull();
  });
});
