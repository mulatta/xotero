import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { Here } from "../ui/address.ts";
import { App } from "./app.tsx";
import { NotSetUp, Shut, SignIn } from "./entry.tsx";
import type { Stage } from "./notices.ts";
import type { Frame } from "./place.ts";
import type { Updates } from "./update.ts";

const frame = {} as unknown as Frame;
const live = <T,>(now: T) => ({ get: () => now, subscribe: () => () => {} });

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

test("a copy that could not be deleted is not called deleted", () => {
  const said = (is: "signed out" | "refused", isLeft: boolean) =>
    renderToStaticMarkup(
      <SignIn place={{ at: "sign in", news: { is }, canStore: true, isLeft }} frame={frame} />,
    );
  expect(said("signed out", false)).toContain("is deleted");
  expect(said("signed out", true)).not.toContain("is deleted");
  expect(said("signed out", true)).toContain("still on this device");
  expect(said("refused", true)).toContain("The sign-in did not work");
  expect(said("refused", true)).toContain("still on this device");
});

test("the sign-in after a sign-out names the tabs that stayed", () => {
  const said = (staying: number) =>
    renderToStaticMarkup(
      <SignIn
        place={{
          at: "sign in",
          news: { is: "signed out" },
          canStore: true,
          staying: live(staying),
        }}
        frame={frame}
      />,
    );
  expect(said(0)).not.toContain("stayed open");
  expect(said(1)).toContain("1 other tab stayed open");
  expect(said(2)).toContain("2 other tabs stayed open");
});

test("a page before the libraries offers an update, and says when it does not start", () => {
  const said = (stage: Stage) =>
    renderToStaticMarkup(
      <App
        frame={{ place: live({ at: "starting" }) } as unknown as Frame}
        here={{} as Here}
        updates={{ stage: live(stage) } as unknown as Updates}
      />,
    );
  expect(said("none")).not.toContain("<button");
  expect(said("ready")).toMatch(/An update is ready.*Update now/s);
  expect(said("late")).toMatch(/The update has not started.*Reload the page.*Reload</s);
});
