import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { Client } from "../host/tab.ts";
import { texts as library } from "../library/texts.ts";
import { closes, Device, hidden, opens, told } from "./device.tsx";

const shown = (added: boolean, isFailed = false) =>
  renderToStaticMarkup(
    <Device
      client={{} as Client}
      saved={{ added, changes: 1 }}
      isFailed={isFailed}
      onTold={() => {}}
      onClose={() => {}}
    />,
  );
const box = (html: string) => /<label[^>]*><input([^>]*)\/>(.*?)<\/label>/.exec(html);

test("the setting of a device shows whether it keeps the files that are added on it", () => {
  const [, ticked, label] = box(shown(true)) ?? [];
  expect(label).toBe("Keep the files that I add on this device");
  expect(ticked).toContain('type="checkbox"');
  expect(ticked).toContain("checked");
  expect(box(shown(false))?.[1]).not.toContain("checked");
});

test("the setting says what becomes of a file, and how one is protected", () => {
  const [on, off] = [shown(true), shown(false)];
  expect(on).toContain("stays on this device and opens offline");
  expect(on).toContain("the files that were added or opened longest ago");
  expect(off).toContain("does not keep the files that you add here");
  for (const html of [on, off]) {
    expect(html).toContain(`“${library.file.pin}”`);
    expect(html).toContain("only for the files that you add after it");
  }
});

test("the setting says when a change of it was not saved", () => {
  expect(shown(false, true)).toContain("The setting is not saved. Try again.");
  expect(shown(false)).not.toContain("The setting is not saved");
});

test("a failure after the user closed the setting shows it again, whenever the page hears of the close", () => {
  const open = opens(hidden);
  const closedFirst = told(closes(open, open.opening), true);
  const failedFirst = closes(told(open, true), open.opening);
  for (const now of [closedFirst, failedFirst]) {
    expect(now).toMatchObject({ isShown: true, isFailed: true });
    expect(now.opening).not.toBe(open.opening);
    expect(closes(now, now.opening).isShown).toBe(false);
  }
});

test("a change that was saved after the user closed the setting does not open it", () => {
  const open = opens(hidden);
  expect(told(closes(open, open.opening), false).isShown).toBe(false);
  expect(told(told(open, true), false)).toMatchObject({ isShown: true, isFailed: false });
});
