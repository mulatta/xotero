import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { page } from "../../test/dom.ts";
import { live, stateWith } from "../../test/situations.ts";
import type { Client } from "../host/tab.ts";
import { texts as library } from "../library/texts.ts";
import { type Here, home } from "../ui/address.ts";
import { calmed, watchPresses } from "../ui/press.ts";
import { closes, Device, hidden, opens, told } from "./device.tsx";
import { Library } from "./library.tsx";
import type { Frame } from "./place.ts";
import { texts } from "./texts.ts";
import type { Updates } from "./update.ts";

const shown = (added: boolean, isFailed = false, isUnprotected = false) =>
  renderToStaticMarkup(
    <Device
      client={{} as Client}
      saved={{ added, changes: 1 }}
      isUnprotected={isUnprotected}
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

test("the setting says that the browser may delete the copy, and what helps", () => {
  const html = shown(true, false, true);
  expect(html).toContain("The browser may delete the copy on this device");
  expect(html).toContain("Allow this site to store data permanently");
  expect(shown(true)).not.toContain("The browser may delete");
});

test("the setting says when a change of it was not saved", () => {
  expect(shown(false, true)).toContain("The setting is not saved. Try again.");
  expect(shown(false)).not.toContain("The setting is not saved");
});

test("an open setting shows a failure and stays the same opening", () => {
  const open = opens(hidden);
  expect(open).toMatchObject({ isShown: true, isFailed: false });
  const failed = told(open, true, true);
  expect(failed).toMatchObject({ isShown: true, isFailed: true, opening: open.opening });
  expect(told(failed, false, true)).toMatchObject({ isFailed: false, opening: open.opening });
});

test("a failure after the user closed the setting shows it again, whenever the page hears of the close", () => {
  const open = opens(hidden);
  const closedFirst = told(closes(open, open.opening), true, false);
  const failedFirst = closes(told(open, true, false), open.opening);
  for (const now of [closedFirst, failedFirst]) {
    expect(now).toMatchObject({ isShown: true, isFailed: true });
    expect(now.opening).not.toBe(open.opening);
    expect(closes(now, now.opening).isShown).toBe(false);
  }
});

const turn = setTimeout;

function libraryPage() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const { window, root, find, dialog, press, hearCloses } = page();
  watchPresses(window);
  let fail = () => {};
  const client = calmed({
    ended: () => null,
    watch: () => live(),
    typed: () => () => {},
    keepAdded: () =>
      new Promise<null>((done) => {
        fail = () => done(null);
      }),
  }) as unknown as Client;
  const state = live(stateWith({ persistent: false }));
  const place = { at: "open", client, state, libraries: live([]) } as const;
  const updates = {
    stage: live("none"),
    hasFiles: live(true),
    store: async () => {},
  } as unknown as Updates;
  const settle = async () => {
    for (let times = 0; times < 9; times += 1) {
      await new Promise((done) => turn(done));
    }
  };
  const here = {
    ...live({ address: home(null), arrival: 1 }),
    lost: live(null),
  } as unknown as Here;
  createRoot(root as unknown as HTMLElement).render(
    <Library place={place} frame={{} as Frame} here={here} updates={updates} />,
  );
  const device = () => find("button", texts.device.title);
  const warns = () => dialog()?.includes(texts.notices.unprotected.title);
  const marks = () => device().textContent.includes("!");
  const toggle = () => {
    const box = find("label", texts.device.keep).childNodes[0] as never;
    Object.assign(box, { checked: !(box as { checked: boolean }).checked });
    press(box, "click");
  };
  const close = () => find("button", texts.device.close);
  const release = () => {
    press(close(), "pointerup");
    press(close(), "click");
    vi.advanceTimersByTime(0);
  };
  const persists = () => vi.advanceTimersByTime(10_000);
  return {
    state,
    device,
    dialog,
    warns,
    marks,
    toggle,
    close,
    release,
    press,
    persists,
    fail: () => fail(),
    settle,
    hearCloses,
  };
}

for (const isUnprotected of [true, false]) {
  test(`a failure under a held Close opens the setting again, and it says ${isUnprotected ? "that the browser may delete the copy" : "nothing about the copy"} as the side does then`, async () => {
    const {
      state,
      device,
      dialog,
      warns,
      marks,
      toggle,
      close,
      release,
      press,
      persists,
      fail,
      settle,
      hearCloses,
    } = libraryPage();
    await settle();
    if (!isUnprotected) {
      persists();
      await settle();
    }
    press(device(), "click");
    await settle();
    expect(warns()).toBe(!isUnprotected);
    toggle();
    press(close(), "pointerdown");
    if (isUnprotected) {
      persists();
    } else {
      state.set(stateWith({ persistent: true }));
    }
    fail();
    await settle();
    expect(warns()).toBe(!isUnprotected);
    release();
    await settle();
    expect(dialog()).toContain(texts.device.failed);
    expect([warns(), marks()]).toEqual([isUnprotected, isUnprotected]);
    hearCloses();
    await settle();
    expect(dialog()).toContain(texts.device.failed);
    expect(warns()).toBe(isUnprotected);
  });
}

test("an open setting keeps what it said about the copy when it opened, and shows a failure", async () => {
  const { dialog, device, warns, marks, toggle, persists, fail, settle, press } = libraryPage();
  await settle();
  press(device(), "click");
  await settle();
  toggle();
  persists();
  fail();
  await settle();
  expect(dialog()).toContain(texts.device.failed);
  expect([warns(), marks()]).toEqual([false, true]);
});

test("a change that was saved after the user closed the setting does not open it", () => {
  const open = opens(hidden);
  expect(told(closes(open, open.opening), false, false).isShown).toBe(false);
  expect(told(told(open, true, false), false, true)).toMatchObject({
    isShown: true,
    isFailed: false,
  });
});
