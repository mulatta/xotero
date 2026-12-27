import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { holdKeys } from "./menu.tsx";

const pressed = (target: EventTarget, key: string) =>
  ["keydown", "keyup"].map((type) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { key });
    target.dispatchEvent(event);
    return !event.defaultPrevented;
  });
const presses = (target: EventTarget) => [pressed(target, "Enter"), pressed(target, " ")].flat();
const none = [false, false, false, false];
const all = [true, true, true, true];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("no key presses the button that opened a menu until the choice has run", async () => {
  const opener = new EventTarget();
  const choice = Promise.withResolvers<void>();
  const held = holdKeys(opener, choice.promise);
  expect(presses(opener)).toEqual(none);
  choice.resolve();
  await held;
  expect(presses(opener)).toEqual(all);
});

test("a key that presses no button goes on while the choice runs", () => {
  const opener = new EventTarget();
  void holdKeys(opener, new Promise(() => {}));
  for (const key of ["Tab", "Escape", "ArrowDown", "F10", "a"]) {
    expect(pressed(opener, key), key).toEqual([true, true]);
  }
});

test("the opener takes keys again when the focus has left it", () => {
  const opener = new EventTarget();
  void holdKeys(opener, new Promise(() => {}));
  opener.dispatchEvent(new Event("blur"));
  expect(presses(opener)).toEqual(all);
});

test("the opener takes keys again after 5 seconds, also when the choice never ends", async () => {
  const opener = new EventTarget();
  void holdKeys(opener, new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(4_999);
  expect(presses(opener)).toEqual(none);
  await vi.advanceTimersByTimeAsync(1);
  expect(presses(opener)).toEqual(all);
});

test("the opener takes keys again after a choice that failed", async () => {
  const opener = new EventTarget();
  const failure = new Error("the choice failed");
  await expect(holdKeys(opener, Promise.reject(failure))).rejects.toBe(failure);
  expect(presses(opener)).toEqual(all);
});

test("the opener keeps its keys after a choice that has run at once", async () => {
  const opener = new EventTarget();
  await holdKeys(opener, undefined);
  expect(presses(opener)).toEqual(all);
});

test("a held key reaches no handler that comes after the menu", () => {
  const opener = new EventTarget();
  const heard: string[] = [];
  opener.addEventListener("keydown", () => heard.push("before"), true);
  void holdKeys(opener, new Promise(() => {}));
  opener.addEventListener("keydown", () => heard.push("after"));
  pressed(opener, "Enter");
  expect(heard).toEqual(["before"]);
});
