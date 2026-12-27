import { expect, test } from "vitest";
import { untilInput, watchInputs } from "./inputs.ts";

const page = new EventTarget();
watchInputs(page);
const input = (type: string, key?: string) =>
  page.dispatchEvent(Object.assign(new Event(type), { key }));

test("work that began at an input of the user is the latest until the next input", () => {
  input("keydown", "End");
  const isStill = untilInput();
  expect(isStill()).toBe(true);
  input("pointerdown");
  expect(isStill()).toBe(false);
  expect(untilInput()()).toBe(true);
});

test.each([
  ["pointerdown", undefined],
  ["keydown", "Enter"],
  ["keydown", "Tab"],
  ["click", undefined],
  ["drop", undefined],
])("%s %s is an input of the user", (type, key) => {
  const isStill = untilInput();
  input(type, key);
  expect(isStill()).toBe(false);
});

test.each([
  ["keydown", "Shift"],
  ["keydown", "Control"],
  ["keydown", "Alt"],
  ["keydown", "Meta"],
  ["keyup", "Enter"],
  ["pointerup", undefined],
  ["pointermove", undefined],
  ["dblclick", undefined],
  ["focusin", undefined],
])("%s %s is no input of its own", (type, key) => {
  const isStill = untilInput();
  input(type, key);
  expect(isStill()).toBe(true);
});
