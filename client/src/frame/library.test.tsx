import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { live, stateWith } from "../../test/situations.ts";
import type { GroupId, LibraryId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import { rightsOf, type Team } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { lateLibrary } from "./content.tsx";
import { type Here, home } from "../ui/address.ts";
import { Library } from "./library.tsx";
import { expectsList, isUnprotected, noticesOf, type Situation, summaryOf } from "./notices.ts";
import type { Frame } from "./place.ts";
import type { Updates } from "./update.ts";

const situation = (
  state: Partial<StateAnswer>,
  more: Partial<Omit<Situation, "state">> = {},
): Situation => ({
  state: stateWith(state),
  isReplaced: false,
  isKept: false,
  hadTimeToPersist: true,
  update: "none",
  ...more,
});
const titles = (...given: Parameters<typeof situation>) =>
  noticesOf(situation(...given)).map(({ title }) => title);
const only = (...given: Parameters<typeof situation>) => {
  const [notice, ...others] = noticesOf(situation(...given));
  expect(others).toEqual([]);
  return notice;
};
const oldest = (daysLeft: number) =>
  ({ edit: "", daysLeft, soon: daysLeft <= 14 }) as unknown as StateAnswer["oldest"];

describe("a notice", () => {
  test("is not there when all is well", () => {
    expect(titles({})).toEqual([]);
    expect(titles({ waiting: 3, files: 1, undecided: 2, oldest: oldest(80) })).toEqual([]);
  });

  test("says offline, and where the changes are", () => {
    expect(only({ online: false })).toMatchObject({
      title: "You are offline",
      text: expect.stringContaining("saved on this device"),
    });
    const [offline] = noticesOf(situation({ online: false, stored: false }));
    expect(offline).toMatchObject({
      tone: "warning",
      text: expect.stringContaining("Keep it open"),
    });
  });

  test("says signed out, and what waits", () => {
    expect(only({ session: "ended" })).toMatchObject({
      title: "You are signed out",
      action: "sign in",
    });
    expect(only({ session: "ended", waiting: 1 })?.title).toBe(
      "You are signed out, and 1 change waits",
    );
    expect(only({ session: "ended", waiting: 1_200, files: 2 })).toMatchObject({
      title: "You are signed out, and 1,200 changes and 2 files wait",
      text: expect.stringContaining("stay on this device"),
      action: "sign in",
    });
    const [ended] = noticesOf(situation({ session: "ended", files: 1, stored: false }));
    expect(ended).toMatchObject({
      title: "You are signed out, and 1 file waits",
      text: expect.stringContaining("lost"),
    });
  });

  test("offers the login also when the browser calls itself offline", () => {
    const [ended] = noticesOf(situation({ session: "ended", online: false }));
    expect(ended).toMatchObject({ title: "You are signed out", action: "sign in" });
  });

  test("says that nothing is stored", () => {
    expect(only({ stored: false, persistent: false })).toMatchObject({
      title: "This device is not remembered",
      canHide: true,
    });
  });

  test("says that the client is too old, and leads to the update", () => {
    const title = "This version is too old for the server";
    expect(only({ tooOld: true })).toMatchObject({ title, action: "look" });
    expect(only({ tooOld: true }, { update: "ready" })).toMatchObject({ title, action: "update" });
    const [guest] = noticesOf(situation({ tooOld: true, stored: false }));
    expect(guest).toMatchObject({ title, action: "reload", text: expect.stringContaining("lost") });
  });

  test("says that another tab took over, and nothing else about versions", () => {
    expect(only({ tooOld: true }, { isReplaced: true, update: "ready" })).toMatchObject({
      title: "A newer version runs in another tab",
      tone: "danger",
      action: "reload",
    });
  });

  test("offers an update", () => {
    expect(only({}, { update: "ready" })).toMatchObject({
      title: "An update is ready",
      action: "update",
    });
    expect(titles({}, { update: "looking" })).toEqual([]);
  });

  test("says what an update waits for", () => {
    const waits = only({}, { update: "taking" });
    expect(waits).toMatchObject({ title: "Updating" });
    expect(waits).not.toHaveProperty("action");
    expect(titles({ tooOld: true }, { update: "taking" })).toEqual(["Updating"]);
  });

  test("says what to do when an update does not start", () => {
    const late = { title: "The update has not started", tone: "warning", action: "reload" };
    expect(only({}, { update: "late" })).toMatchObject(late);
    expect(only({ tooOld: true }, { update: "late" })).toMatchObject(late);
  });

  test("says that the disk is full", () => {
    expect(only({ diskFull: true })).toMatchObject({ title: "The disk is full", tone: "danger" });
  });

  test("says that the tab stayed signed in when another tab signed out", () => {
    expect(only({ stayed: true })).toMatchObject({
      title: "This tab is still signed in",
      tone: "warning",
    });
  });

  test("does not call a tab signed in whose session has ended since", () => {
    expect(only({ stayed: true, session: "ended" })?.title).toBe("You are signed out");
  });

  test("says why the page is still there after a sign-out that took the copy, and nothing else", () => {
    const kept = { session: "ended", stayed: true, persistent: false } as const;
    expect(titles({ ...kept, stored: false }, { isKept: true })).toHaveLength(1);
    expect(only(kept, { isKept: true })).toMatchObject({
      title: "You signed out in another tab",
      text: expect.stringContaining("holds text that the question there did not count"),
      action: "reload",
    });
    expect(summaryOf(situation({ session: "ended" }, { isKept: true }), false)).toEqual({
      tone: "stopped",
      text: "Stopped in this tab",
    });
  });

  test("is not there for a copy that the browser may delete, because the side marks the device", () => {
    expect(titles({ persistent: false })).toEqual([]);
    expect(isUnprotected(situation({ persistent: false }))).toBe(true);
    expect(isUnprotected(situation({ persistent: false }, { hadTimeToPersist: false }))).toBe(
      false,
    );
    expect(isUnprotected(situation({ persistent: false }, { isKept: true }))).toBe(false);
    expect(isUnprotected(situation({ persistent: false, stored: false }))).toBe(false);
    expect(isUnprotected(situation({}))).toBe(false);
  });

  test("says when the oldest change expires", () => {
    expect(only({ oldest: oldest(14) })?.title).toBe("Your oldest change expires in 14 days");
    expect(only({ oldest: oldest(1) })?.title).toBe("Your oldest change expires in 1 day");
    expect(only({ oldest: oldest(0) })?.title).toBe("Your oldest change expires today");
    expect(titles({ oldest: oldest(15) })).toEqual([]);
  });

  test("says that the clock is wrong", () => {
    expect(titles({ clockWrong: true })).toEqual(["The clock of this device is wrong"]);
  });

  test("comes with the worst first", () => {
    const all = { tooOld: true, diskFull: true, session: "ended", online: false } as const;
    expect(noticesOf(situation(all)).map(({ tone }) => tone)).toEqual([
      "danger",
      "danger",
      "warning",
      "plain",
    ]);
  });
});

describe("the state of the sync", () => {
  const said = (state: Partial<StateAnswer>, isLoading = false) =>
    summaryOf(situation(state), isLoading).text;

  test("is one line", () => {
    expect(said({})).toBe("Nothing waits for the server");
    expect(said({ waiting: 2, files: 1 })).toBe("2 changes and 1 file wait for the server");
    expect(said({}, true)).toBe("Loading");
    expect(said({ online: false })).toBe("Offline");
    expect(said({ online: false, waiting: 1 })).toBe("Offline. 1 change waits for the server");
    expect(said({ session: "ended", online: false })).toBe("Signed out");
    expect(said({ diskFull: true })).toBe("Stopped, the disk is full");
    expect(said({ tooOld: true, diskFull: true })).toBe("Stopped until the update");
    const replaced = situation({ waiting: 1 }, { isReplaced: true });
    expect(summaryOf(replaced, false).text).toBe(
      "Stopped in this tab. 1 change waits for the server",
    );
  });
});

const headingOf = (html: string) => /<h1[^>]*><bdi>(.*?)<\/bdi>/.exec(html)?.[1];
const listed = {
  kind: "personal",
  role: "owner",
  write: true,
  files: true,
  writeFiles: true,
} as const;
const readOnly = rightsOf({ ...listed, state: "open", write: false });

const row = (more: Partial<LibraryRow>) =>
  ({
    library: "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId,
    kind: "personal",
    state: "open",
    team: null,
    rights: rightsOf({ ...listed, state: more.state ?? "open" }),
    shown: true,
    whole: true,
    loading: null,
    ...more,
  }) as LibraryRow;

function shown(
  state: Partial<StateAnswer>,
  rows: readonly LibraryRow[],
  update = "none",
  hasFiles: boolean | undefined = true,
): string {
  const place = {
    at: "open",
    client: { ended: () => null, watch: () => live() } as unknown as Client,
    state: live(stateWith(state)),
    libraries: live(rows),
  } as const;
  const updates = { stage: live(update), hasFiles: live(hasFiles) } as unknown as Updates;
  const shown = live({ address: home(null), arrival: 1, since: 0 });
  const here = { ...shown, lost: live(null) } as unknown as Here;
  return renderToStaticMarkup(
    <Library place={place} frame={{} as unknown as Frame} here={here} updates={updates} />,
  );
}
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, attributes = "", inner = ""]) => {
    const label = /aria-label="([^"]*)"/.exec(attributes)?.[1];
    return (
      label ??
      inner
        .replaceAll(/<[^>]*>/g, " ")
        .trim()
        .replaceAll(/ +/g, " ")
    );
  });

describe("the libraries at the side", () => {
  const group = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9c11" as LibraryId;

  test("name each library and what is special about it", () => {
    const html = shown({}, [
      row({ shown: false, loading: { cursor: 25, goal: 100 } }),
      row({ library: group, kind: "group", rights: readOnly }),
      row({ library: group, kind: "group", state: "halted" }),
      row({ library: group, kind: "group", state: "hidden" }),
      row({ library: group, kind: "group", state: "lost" }),
    ]);
    expect(buttons(html)).toEqual([
      "My library Loading, 25%",
      "Group 7d9c11 Read only",
      "Group 7d9c11 Stopped",
      "New group",
      "This device",
      "Switch account",
      "Sign out",
    ]);
  });

  test("begin with the library of the user, and it opens", () => {
    const html = shown({}, [row({ library: group, kind: "group", shown: false }), row({})]);
    expect(buttons(html).slice(0, 2)).toEqual(["My library", "Group 7d9c11"]);
    expect(headingOf(html)).toBe("My library");
    expect(buttons(html).join()).not.toContain("The group");
  });

  test("name a group as the server does, with the role of the user and a way to its settings", () => {
    const team: Team = {
      group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
      library: group,
      version: 1,
      name: "Rivers <b>",
      description: "",
      libraryEditing: "members",
      fileEditing: "members",
    };
    const rights = rightsOf({ ...listed, kind: "group", state: "open" });
    const html = shown({}, [row({ library: group, kind: "group", team, rights })]);
    expect(buttons(html).slice(0, 2)).toEqual(["Rivers &lt;b&gt; Owner", "New group"]);
    expect(buttons(html)).toContain("The group Rivers &lt;b&gt;");
    expect(headingOf(html)).toBe("Rivers &lt;b&gt;");
  });

  test("say how much waits for a decision", () => {
    expect(buttons(shown({ undecided: 3 }, [row({})]))).toContain("Changes to decide 3");
    expect(buttons(shown({}, [row({})])).join()).not.toContain("decide");
  });

  test("offer no other account and no setting of the device to a tab without a copy", () => {
    const offered = buttons(shown({ stored: false }, [row({})]));
    expect(offered).not.toContain("Switch account");
    expect(offered).not.toContain("This device");
    expect(offered).toContain("Sign out");
  });
});

describe("a device that cannot start offline yet", () => {
  const says = (...given: Parameters<typeof shown>) =>
    shown(...given).includes("This device cannot start offline yet.");
  const group = { library: "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9c11" as LibraryId, kind: "group" };
  const loading = row({ ...(group as Partial<LibraryRow>), whole: false });

  test("says so until it has the files of the client and every library", () => {
    expect(says({}, [row({})], "none", false)).toBe(true);
    expect(says({}, [])).toBe(true);
    expect(says({}, [row({}), loading])).toBe(true);
    expect(says({}, [row({ shown: false, whole: false })])).toBe(true);
    expect(says({}, [row({}), row({ ...loading, whole: true })])).toBe(false);
  });

  test("does not wait for a library that has stopped or is gone", () => {
    const rows = (["halted", "hidden", "lost"] as const).map((state) => row({ ...loading, state }));
    expect(says({}, [row({}), ...rows])).toBe(false);
  });

  test("says nothing before it knows, and nothing without a copy", () => {
    expect(says({}, [row({})], "none", undefined)).toBe(false);
    expect(says({ stored: false }, [], "none", false)).toBe(false);
  });
});

test("the content says what became of the library", async () => {
  expect(shown({}, [row({})])).toContain("when the library is loaded");
  await lateLibrary.load();
  expect(shown({}, [row({})])).toContain("All entries");
  expect(shown({}, [row({ shown: false })])).toContain("when the library is loaded");
  expect(shown({}, [row({ shown: false })])).not.toContain("All entries");
  expect(shown({}, [row({ state: "halted" })])).toContain("Ask the operator of the server");
});

describe("the first list", () => {
  const loading = row({ shown: false, whole: false, loading: { cursor: 25, goal: 100 } });
  const expects = (state: Partial<StateAnswer>, onScreen?: LibraryRow, known = [loading]) =>
    expectsList(stateWith(state), known, onScreen);

  test("is expected before the libraries are known, and while the one on the screen loads", () => {
    expect(expects({}, undefined, [])).toBe(true);
    expect(expects({}, loading)).toBe(true);
    expect(expects({ online: false, diskFull: true }, loading)).toBe(true);
  });

  test("does not come to a client that is too old for the server", () => {
    expect(expects({ tooOld: true }, undefined, [])).toBe(false);
    expect(expects({ tooOld: true }, loading)).toBe(false);
  });

  test("does not come after the session has ended", () => {
    expect(expects({ session: "ended" }, undefined, [])).toBe(false);
    expect(expects({ session: "ended" }, loading)).toBe(false);
  });

  test("does not come for a library that has stopped", () => {
    expect(expects({}, row({ ...loading, state: "halted" }))).toBe(false);
  });

  test("does not come when the server gives the device no library", () => {
    const refused = (["hidden", "lost"] as const).map((state) => row({ ...loading, state }));
    expect(expects({}, undefined, refused)).toBe(false);
  });
});

test("a notice is on the page with the button that helps", () => {
  const html = shown({ session: "ended", waiting: 2 }, [row({})], "ready");
  expect(html).toContain("You are signed out, and 2 changes wait");
  expect(buttons(html)).toEqual(
    expect.arrayContaining(["Sign in", "Update now", "Hide: An update is ready"]),
  );
});
