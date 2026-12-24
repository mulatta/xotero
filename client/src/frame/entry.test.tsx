import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { NotSetUp, Shut, SignIn } from "./entry.tsx";
import type { Frame } from "./place.ts";

const frame = {} as unknown as Frame;

test("a client that is not set up says what is missing", () => {
  const said = (why: "missing" | "not reached") =>
    renderToStaticMarkup(<NotSetUp place={{ at: "not set up", why }} frame={frame} />);
  expect(said("missing")).toContain("This client is not set up");
  expect(said("missing")).toContain("config.json");
  expect(said("not reached")).toContain("Check the connection");
});

test("the sign-in tells what the box does, and when it does nothing", () => {
  const said = (canStore: boolean) =>
    renderToStaticMarkup(<SignIn place={{ at: "sign in", news: null, canStore }} frame={frame} />);
  expect(said(true)).toContain("keeps a copy of your libraries");
  expect(said(true)).toContain("xotero does not encrypt it");
  expect(said(true)).not.toContain("This window cannot store a copy");
  expect(said(false)).toContain("This window cannot store a copy");
  expect(said(false)).not.toContain("keeps a copy of your libraries");
});

test("libraries that did not open give the reason, or lead to the newer version", () => {
  const said = (isReplaced: boolean) =>
    renderToStaticMarkup(<Shut place={{ at: "shut", isReplaced, reason: "TypeMismatchError" }} />);
  expect(said(false)).toContain("TypeMismatchError");
  expect(said(true)).toContain("A newer version of xotero is open in another tab");
});
