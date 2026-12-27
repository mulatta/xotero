import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { CommandId } from "../api/generated.ts";
import type { Client } from "../host/tab.ts";
import { Lost, lostIn } from "./sign-out.tsx";
import { texts } from "./texts.ts";

type Losses = Awaited<ReturnType<Client["losses"]>>;

const said = texts.signOut;
const edit = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as CommandId;
const losses = (more: Partial<Losses> = {}): Losses => ({
  edits: [],
  files: [],
  tab: "this tab",
  others: {},
  texts: {},
  ...more,
});
const held = (open: number) => ({ open, mark: 7 });
const shown = (asked: Losses, isStored = true) =>
  renderToStaticMarkup(<Lost lost={lostIn(asked)} isStored={isStored} />);
const lines = (html: string) =>
  [...html.matchAll(/<(?:li|p)[^>]*>(.*?)<\/(?:li|p)>/g)].map(([, line]) => line);

test("a sign-out that loses nothing says so", () => {
  expect(lostIn(losses())).toMatchObject({ isLoss: false, isUnsure: false });
  expect(lines(shown(losses()))).toEqual([said.clean]);
  expect(lines(shown(losses(), false))).toEqual([said.cleanOnline]);
});

test("the question counts the texts that this tab and the other tabs could not save", () => {
  const texts = { "this tab": held(1), another: held(2), "a third": held(0) };
  const asked = losses({ edits: [edit], texts });
  const lost = lostIn(asked);
  expect(lost).toMatchObject({ isLoss: true, isUnsure: false });
  expect(lost.all).toEqual({ changes: 4, files: 0 });
  expect(lines(shown(asked))).toEqual([
    said.changes(1),
    said.texts(1),
    said.textsElsewhere(2),
    said.final,
  ]);
});

test("texts in other tabs alone are a loss", () => {
  const asked = losses({ texts: { another: held(1) } });
  expect(lostIn(asked)).toMatchObject({ isLoss: true, all: { changes: 1, files: 0 } });
  expect(lines(shown(asked))).toEqual([said.textsElsewhere(1), said.final]);
});

test("a tab that did not answer is named, and nothing is called safe", () => {
  const asked = losses({ texts: { another: null, "a third": null } });
  expect(lostIn(asked)).toMatchObject({ isLoss: false, isUnsure: true });
  expect(lines(shown(asked))).toEqual([said.silent(2)]);
  const more = losses({ edits: [edit], texts: { another: null } });
  expect(lines(shown(more))).toEqual([said.changes(1), said.final, said.silent(1)]);
});
