import { describe, expect, test } from "vitest";
import type { GroupId, LibraryId, UserId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read.ts";
import { rightsOf, type Team } from "../core/rights.ts";
import type { GroupDone } from "../host/tab.ts";
import { aboutOf, changeOf, goneOf, nameOf, saidOf, unsaved, userOf, wrongIn } from "./groups.ts";
import { texts } from "./texts.ts";

const me = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const other = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const home = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const shared = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const said = texts.groups;

const rules = { libraryEditing: "members", fileEditing: "members" } as const;
const team = (more: Partial<Team> = {}): Team => ({
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library: shared,
  owner: me,
  version: 4,
  name: "Rivers",
  description: "What flows",
  ...rules,
  rulesOfFlags: { ...rules, ...more },
  ...more,
});

const row = (given: Team | null, more: Partial<LibraryRow> = {}, write = true): LibraryRow => {
  const listed = { kind: "group", state: "open", write, files: true, writeFiles: write } as const;
  return {
    library: shared,
    kind: "group",
    group: team().group,
    state: "open",
    team: given,
    rights: rightsOf({ ...listed, state: more.state ?? "open" }, me, given),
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

describe("what the list says about a library", () => {
  test("is the role in a group and what the user may not do", () => {
    expect(aboutOf(row(team()))).toBe("Owner");
    expect(aboutOf(row(team({ owner: other, libraryEditing: "admins" })))).toBe("Admin");
    const member = row(team({ owner: other, libraryEditing: "admins" }), {}, false);
    expect(aboutOf(member)).toBe("Member, read only");
    expect(aboutOf(row(team({ owner: other })))).toBeNull();
    expect(aboutOf(own)).toBeNull();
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
  test("holds only what differs from the group", () => {
    const same = { name: "Rivers", description: "What flows", libraryEditing: "members" } as const;
    expect(changeOf(team(), same)).toBeNull();
    expect(changeOf(team(), {})).toBeNull();
    expect(changeOf(team(), { ...same, name: " Lakes ", fileEditing: "none" })).toEqual({
      name: "Lakes",
      fileEditing: "none",
    });
    expect(changeOf(team(), { description: "" })).toEqual({ description: "" });
  });

  test("leaves what was typed after it was sent", () => {
    const sent = { name: "Lakes", description: "What flows" };
    expect(unsaved(sent, sent)).toEqual({});
    expect(unsaved({ ...sent, description: "", fileEditing: "none" }, sent)).toEqual({
      description: "",
      fileEditing: "none",
    });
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
    "invalid",
    "too large",
    "too old",
    "failed",
  ];
  const words = every.map((why) => saidOf({ done: false, why }));
  expect(new Set(words).size).toBe(every.length - 1);
  expect(saidOf({ done: false, why: "not reached" })).toBe(
    saidOf({ done: false, why: "unanswered" }),
  );
  expect(saidOf({ done: false, why: "too old" })).toContain("Update it first");
  expect(saidOf({ done: false, why: "another build" })).toBe(said.why.over);
  expect(saidOf({ done: true, made: null })).toBeNull();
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
