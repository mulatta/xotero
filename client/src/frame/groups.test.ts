import { describe, expect, test } from "vitest";
import type { GroupId, LibraryId, Role, UserId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import { rightsOf, type Team } from "../core/rights.ts";
import type { GroupDone } from "../host/tab.ts";
import {
  aboutOf,
  changeOf,
  comparedWith,
  type Draft,
  goneOf,
  isBehind,
  nameOf,
  personOf,
  type Settings,
  saidOf,
  targetsOf,
  theirs,
  typedIn,
  userOf,
  wrongIn,
} from "./groups.ts";
import { texts } from "./texts.ts";

const other = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const shared = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const said = texts.groups;

const team = (more: Partial<Team> = {}): Team => ({
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library: shared,
  version: 4,
  name: "Rivers",
  description: "What flows",
  libraryEditing: "members",
  fileEditing: "members",
  ...more,
});

const row = (
  given: Team | null,
  more: Partial<LibraryRow> = {},
  { role = "owner", write = true }: { role?: Role; write?: boolean } = {},
): LibraryRow => {
  const listed = { kind: "group", role, write, files: true, writeFiles: write } as const;
  return {
    library: shared,
    kind: "group",
    group: team().group,
    state: "open",
    team: given,
    rights: rightsOf({ ...listed, state: more.state ?? "open" }),
    skew: 0,
    shown: true,
    loading: null,
    ...more,
  } as LibraryRow;
};
const own = { ...row(null), library: home, kind: "personal", group: null } as LibraryRow;

describe("the name of a library", () => {
  test("is the name of its group, without what turns or breaks a line", () => {
    expect(nameOf(row(team()))).toBe("Rivers");
    expect(nameOf(row(team({ name: "Riv‮ers\nand lakes" })))).toBe("Rivers and lakes");
  });

  test("is the end of its id until the group has arrived, or when its name is blank", () => {
    expect(nameOf(row(null))).toBe("Group b2d4c6");
    expect(nameOf(row(team({ name: " ‮ " })))).toBe("Group b2d4c6");
    expect(nameOf(own)).toBe("My library");
  });
});

describe("the libraries that a copy can go to", () => {
  const named = (library: string, name: string, more: Partial<LibraryRow> = {}) =>
    row(team({ name, library: library as LibraryId }), { library: library as LibraryId, ...more });
  const twin = named("0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5", "My library");
  const rivers = named("1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7a81", "Rivers");
  const others = named("2c3d4e5f-6071-4829-ab3c-4d5e6f7a8b92", "Rivers");
  const lakes = named("3d4e5f60-7182-493a-bc4d-5e6f7a8b9ca3", "Lakes");

  test("are the open libraries that the user may change, besides the one on the screen", () => {
    const library = "4e5f6071-8293-4a4b-8d5e-6f7a8b9cadb4" as LibraryId;
    const reader = row(team({ name: "Read", library }), { library }, { write: false });
    const lost = named("5f607182-93a4-4b5c-9e6f-7a8b9cadbec5", "Shut", { state: "lost" });
    const loading = named("60718293-a4b5-4c6d-af70-8b9cadbecfd6", "Slow", { shown: false });
    const libraries = targetsOf([own, lakes, reader, lost, loading], lakes);
    expect(libraries.map(({ library }) => library)).toEqual([home]);
  });

  test("tell the own library from a group of the same name, and groups of one name apart", () => {
    expect(targetsOf([own, twin, rivers, others, lakes], lakes)).toEqual([
      { library: home, name: "My library", about: "Your own library" },
      { library: twin.library, name: "My library", about: "Group" },
      { library: rivers.library, name: "Rivers", about: "Group 6f7a81" },
      { library: others.library, name: "Rivers", about: "Group 7a8b92" },
    ]);
  });
});

describe("what the list says about a library", () => {
  test("is the role in a group and what the user may not do", () => {
    expect(aboutOf(row(team()))).toBe("Owner");
    expect(aboutOf(row(team(), {}, { role: "admin" }))).toBe("Admin");
    expect(aboutOf(row(team(), {}, { role: "member" }))).toBe("Member");
    const reader = row(team(), {}, { role: "member", write: false });
    expect(aboutOf(reader)).toBe("Member, read only");
    expect(aboutOf(own)).toBeNull();
  });

  test("tells groups of one name apart where a copy can go, as the dialog does", () => {
    const named = (library: string, name: string) =>
      row(team({ name, library: library as LibraryId }), { library: library as LibraryId });
    const rivers = named("1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7a81", "Rivers");
    const others = named("2c3d4e5f-6071-4829-ab3c-4d5e6f7a8b92", "Rivers");
    const lakes = named("3d4e5f60-7182-493a-bc4d-5e6f7a8b9ca3", "Lakes");
    const rows = [own, rivers, others, lakes];
    expect(aboutOf(rivers, rows, lakes)).toBe("Owner, group 6f7a81");
    expect(aboutOf(others, rows, lakes)).toBe("Owner, group 7a8b92");
    expect(aboutOf(lakes, rows, lakes)).toBe("Owner");
    expect(aboutOf(rivers, rows, others)).toBe("Owner");
    expect(aboutOf(own, rows, lakes)).toBeNull();
  });

  test("is the state of a library that is stopped or loads", () => {
    expect(aboutOf(row(team(), { state: "halted" }))).toBe("Stopped");
    const loading = { shown: false, loading: { cursor: 25, goal: 100 } };
    expect(aboutOf(row(team(), loading))).toBe("Loading, 25%");
    expect(aboutOf(row(team(), { shown: false, loading: { cursor: 0, goal: null } }))).toBe(
      "Loading",
    );
  });
});

describe("a change of the settings", () => {
  const typed = (more: Settings, on = team()) => typedIn(null, on, more) as Draft;
  const sent = (draft: Draft | null) => ({ ...draft, at: "sent" }) as Draft;
  const sentIn = (draft: Draft | null) => draft && changeOf(draft);

  test("holds only what differs from the group", () => {
    const change = (more: Settings) => sentIn(typed(more));
    expect(change({})).toBeNull();
    expect(change({ name: "Rivers", description: "What flows" })).toBeNull();
    expect(change({ name: " Lakes ", description: "What flows" })).toEqual({ name: "Lakes" });
    expect(change({ description: "" })).toEqual({ description: "" });
    expect(change({ libraryEditing: "members", fileEditing: "none" })).toEqual({
      fileEditing: "none",
    });
  });

  test("is typed only while a field differs from what the user saw", () => {
    const lakes = typed({ name: "Lakes" });
    expect(lakes).toMatchObject({ now: { name: "Lakes" } });
    expect(typedIn(lakes, team(), { name: "Rivers" })).toBeNull();
    expect(typed({ name: "Rivers " })).not.toBeNull();
  });

  test("stands on the group that the user saw at the first key, whatever arrives", () => {
    const newer = team({ version: 5, description: "Theirs" });
    const mine = typedIn(typed({ description: "Mi" }), newer, { description: "Mine" });
    expect(mine).toMatchObject({ version: 4, now: { description: "Mine" } });
    expect(isBehind(mine, newer)).toBe(false);
    expect(theirs(mine)).toEqual({});
  });

  test("begins again on the newest group after the field was typed back", () => {
    const back = typedIn(typed({ name: "Lakes" }), team(), { name: "Rivers" });
    const again = typedIn(back, team({ version: 5 }), { name: "Ponds" });
    expect(again).toMatchObject({ version: 5, now: { name: "Ponds" }, at: "typed" });
  });

  test("keeps a field that the user cleared after somebody else had filled it", () => {
    const empty = team({ description: "" });
    const newer = team({ version: 5, description: "Theirs" });
    const cleared = typedIn(typed({ name: "Lakes" }, empty), newer, { description: "" });
    expect(sentIn(cleared)).toEqual({ name: "Lakes", description: "" });
    const both = comparedWith(sent(cleared), newer);
    expect(sentIn(both)).toEqual({ name: "Lakes", description: "" });
    expect(theirs(both)).toEqual({ name: "Rivers", description: "Theirs" });
  });

  test("leaves out a field that the user filled again with what somebody else had put there", () => {
    const newer = team({ version: 5, description: "Theirs" });
    const cleared = typedIn(typed({ name: "Lakes" }), newer, { description: "" });
    const back = typedIn(cleared, newer, { description: "Theirs" });
    expect(sentIn(back)).toEqual({ name: "Lakes" });
  });

  test("goes onto a newer version only after a press of Save that the server did not take", () => {
    const newer = team({ version: 5, description: "Theirs", name: "Streams" });
    const mine = sent(typed({ description: "Mine", libraryEditing: "admins" }));
    expect(isBehind(mine, team())).toBe(false);
    expect(isBehind(mine, newer)).toBe(true);
    const both = comparedWith(mine, newer);
    expect(both).toMatchObject({ version: 5 });
    expect(sentIn(both)).toEqual({ description: "Mine", libraryEditing: "admins" });
    expect(theirs(both)).toEqual({ description: "Theirs", libraryEditing: "members" });
    expect(isBehind(both, newer)).toBe(false);
  });

  test("goes onto each version that comes after a comparison together with what is shown", () => {
    const [newer, newest] = [
      team({ version: 5, description: "Theirs" }),
      team({ version: 6, description: "Theirs again" }),
    ];
    const both = comparedWith(sent(typed({ description: "Mine" })), newer);
    expect(isBehind(both, newest)).toBe(true);
    const again = both && comparedWith(both, newest);
    expect(again).toMatchObject({ version: 6, at: "compared" });
    expect(theirs(again)).toEqual({ description: "Theirs again" });
    expect(sentIn(again)).toEqual({ description: "Mine" });
  });

  test("leaves alone what somebody else changed and the user typed back", () => {
    const newer = team({ version: 5, name: "Streams" });
    const back = typedIn(typed({ name: "Lakes", description: "Mine" }), newer, { name: "Rivers" });
    const both = comparedWith(sent(back), newer);
    expect(sentIn(both)).toEqual({ description: "Mine" });
  });

  test("is over when the newer group has the same text", () => {
    const newer = team({ version: 5, description: "Mine" });
    const both = comparedWith(sent(typed({ description: "Mine" })), newer);
    expect(both).toBeNull();
    expect(theirs(both)).toEqual({});
  });

  test("is refused on the device when the server would not take it", () => {
    expect(wrongIn({ name: "Lakes", description: "x".repeat(1024) })).toBeNull();
    expect(wrongIn({ name: "  " })).toBe(said.wrong.name);
    expect(wrongIn({ name: "é".repeat(128) })).toBe(said.wrong.nameLong);
    expect(wrongIn({ name: "é".repeat(127) })).toBeNull();
    expect(wrongIn({ description: "é".repeat(1025) })).toBe(said.wrong.descriptionLong);
    expect(wrongIn({ name: "a\0b" })).toBe(said.wrong.name);
  });
});

test("an account id is a whole id and nothing else", () => {
  expect(userOf(` ${other.toUpperCase()} `)).toBe(other);
  for (const text of ["", "b7d4c6", `${other}0`, other.slice(1), `${other} ${other}`]) {
    expect(userOf(text)).toBeNull();
  }
});

test("each answer to a change has words of its own", () => {
  const every: Extract<GroupDone, { done: false }>["why"][] = [
    "signed out",
    "not reached",
    "unanswered",
    "denied",
    "changed",
    "unknown",
    "conflict",
    "made before",
    "invalid",
    "too large",
    "too old",
    "failed",
  ];
  const saidOfChange = (done: GroupDone) => saidOf(done, "change");
  const words = every.map((why) => saidOfChange({ done: false, why }));
  expect(new Set(words).size).toBe(every.length - 1);
  expect(saidOfChange({ done: false, why: "not reached" })).toBe(
    saidOfChange({ done: false, why: "unanswered" }),
  );
  expect(saidOfChange({ done: false, why: "too old" })).toContain("Update it first");
  expect(saidOfChange({ done: false, why: "another build" })).toBe(said.why.over);
  expect(saidOfChange({ done: true, made: null })).toBeNull();
});

test("a new group without an answer may be asked for again, and only that", () => {
  for (const why of ["not reached", "unanswered"] as const) {
    expect(saidOf({ done: false, why }, "create")).toBe(said.create.again);
    expect(saidOf({ done: false, why }, "delete")).toBe(said.why.unanswered);
  }
  expect(saidOf({ done: false, why: "denied" }, "create")).toBe(said.why.denied);
});

test("a group that is too large to delete says the limit of the server", () => {
  const { why } = { why: "too large" } as const;
  expect(saidOf({ done: false, why }, "delete")).toContain("more than 5,000 different files");
});

describe("the name of a person", () => {
  test("is short, and has nothing that turns or breaks the line", () => {
    expect(personOf("Ada‮ \n King")).toBe("Ada King");
    expect(personOf("a".repeat(5_000))).toHaveLength(100);
  });

  test("is said to be missing when nothing of it can be seen", () => {
    expect(personOf(" ‮ ")).toBe(said.nameless);
  });
});

describe("a library that the user no longer reaches", () => {
  test("is named once, with the name that it had", () => {
    const before = [own, row(team())];
    const gone = [{ library: shared, name: "Rivers" }];
    expect(goneOf([], before, [own, row(null, { state: "lost" })])).toEqual(gone);
    expect(goneOf([], before, [own])).toEqual(gone);
    expect(goneOf([], before, before)).toEqual([]);
    expect(goneOf([], [own, row(null, { state: "lost" })], [own])).toEqual([]);
  });

  test("is named until the user is back in it", () => {
    const gone = [{ library: shared, name: "Rivers" }];
    expect(goneOf(gone, [own], [own])).toEqual(gone);
    expect(goneOf(gone, [own], [own, row(null)])).toEqual([]);
  });

  test("is not one that only waits for the list", () => {
    expect(goneOf([], [own, row(team())], [own, row(team(), { state: "hidden" })])).toEqual([]);
  });
});
