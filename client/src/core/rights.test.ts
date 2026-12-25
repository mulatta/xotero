import { describe, expect, test } from "vitest";
import type { GroupId, LibraryId, UserId } from "../api/generated.ts";
import { type Rights, type Role, type Rules, rightsOf, type Team } from "./rights.ts";

const me = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const other = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;

const everyRule: Rules[] = (["members", "admins"] as const).flatMap((libraryEditing) =>
  (["members", "admins", "none"] as const).map((fileEditing) => ({ libraryEditing, fileEditing })),
);

const team = (owner: UserId, rules: Rules): Team => ({
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library: "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId,
  owner,
  version: 1,
  name: "Rivers",
  description: "",
  rulesOfFlags: rules,
  ...rules,
});

function sent(role: Role, rules: Rules) {
  const isManager = role !== "member";
  const write = isManager || rules.libraryEditing === "members";
  const writeFiles =
    write && (rules.fileEditing === "members" || (isManager && rules.fileEditing === "admins"));
  const library = { kind: "group", state: "open", write, files: true, writeFiles } as const;
  return rightsOf(library, me, team(role === "owner" ? me : other, rules));
}

const isTold = (role: Role, { libraryEditing, fileEditing }: Rules) =>
  role === "owner" || libraryEditing === "admins" || fileEditing === "admins";

const cells = ({ role: _, ...cells }: Rights) => cells;

describe("the table of ADR 1005", () => {
  test("the own library allows its records and files, and has nothing to manage", () => {
    const library = { kind: "personal", state: "open", write: true, files: true } as const;
    expect(rightsOf({ ...library, writeFiles: true }, me, null)).toEqual({
      read: true,
      readFiles: true,
      records: true,
      files: true,
      settings: false,
      members: false,
      remove: false,
      role: null,
    });
  });

  test.each(everyRule)("the owner of a group with %o", (rules) => {
    expect(sent("owner", rules)).toEqual({
      read: true,
      readFiles: true,
      records: true,
      files: rules.fileEditing !== "none",
      settings: true,
      members: true,
      remove: true,
      role: "owner",
    });
  });

  test.each(everyRule)("an admin of a group with %o", (rules) => {
    expect(cells(sent("admin", rules))).toEqual({
      read: true,
      readFiles: true,
      records: true,
      files: rules.fileEditing !== "none",
      settings: isTold("admin", rules),
      members: false,
      remove: false,
    });
  });

  test.each(everyRule)("a member of a group with %o", (rules) => {
    const records = rules.libraryEditing === "members";
    expect(cells(sent("member", rules))).toEqual({
      read: true,
      readFiles: true,
      records,
      files: records && rules.fileEditing === "members",
      settings: false,
      members: false,
      remove: false,
    });
  });

  test.each(["lost", "hidden"] as const)("a library that is %s allows nothing", (state) => {
    const library = { kind: "group", state, write: true, files: true, writeFiles: true } as const;
    expect(rightsOf(library, me, team(me, everyRule[0] as Rules))).toEqual({
      read: false,
      readFiles: false,
      records: false,
      files: false,
      settings: false,
      members: false,
      remove: false,
      role: null,
    });
  });

  test("a library that is halted keeps the rights of the account", () => {
    const library = { kind: "personal", state: "halted", write: true, files: true } as const;
    expect(rightsOf({ ...library, writeFiles: true }, me, null)).toMatchObject({
      read: true,
      readFiles: true,
      records: true,
      files: true,
    });
  });
});

describe("the role", () => {
  test.each(
    (["owner", "admin", "member"] as const).flatMap((role) =>
      everyRule.map((rules) => [role, rules] as const),
    ),
  )("of the %s is told when the flags and the rules tell it: %o", (role, rules) => {
    expect(sent(role, rules).role).toBe(isTold(role, rules) ? role : null);
  });

  test("is not the owner's for another account, and not told without the account", () => {
    const library = { kind: "group", state: "open", write: true, files: true } as const;
    const rules: Rules = { libraryEditing: "members", fileEditing: "members" };
    const row = { ...library, writeFiles: true };
    expect(rightsOf(row, null, team(me, rules))).toMatchObject({ role: null, members: false });
    expect(rightsOf(row, me, null)).toMatchObject({ role: null, settings: false, records: true });
  });

  test("is told only when the rules before and after the flags tell the same", () => {
    const library = { kind: "group", state: "open", files: true } as const;
    const row = { ...library, write: true, writeFiles: true };
    const roleOf = (rulesOfFlags: Rules | null, now: Rules) =>
      rightsOf(row, me, { ...team(other, now), rulesOfFlags }).role;
    const byAdmins: Rules = { libraryEditing: "admins", fileEditing: "members" };
    const byMembers: Rules = { libraryEditing: "members", fileEditing: "members" };
    expect(roleOf(byAdmins, byAdmins)).toBe("admin");
    expect(roleOf({ ...byAdmins, fileEditing: "admins" }, byAdmins)).toBe("admin");
    expect(roleOf(null, byAdmins)).toBeNull();
    expect(roleOf(byMembers, byAdmins)).toBeNull();
    expect(roleOf(byAdmins, byMembers)).toBeNull();
  });

  test("is not told when the flags are older than the rules", () => {
    const library = { kind: "group", state: "open", files: true } as const;
    const rules: Rules = { libraryEditing: "members", fileEditing: "members" };
    const row = { ...library, write: false, writeFiles: false };
    expect(rightsOf(row, me, team(other, rules))).toMatchObject({ role: null, records: false });
  });
});

describe("the flags of the list", () => {
  test("no file is changed without the right to change records", () => {
    const library = { kind: "group", state: "open", write: false, files: true } as const;
    expect(rightsOf({ ...library, writeFiles: true }, me, null).files).toBe(false);
  });

  test("no file is read without the right to files", () => {
    const library = { kind: "personal", state: "open", write: true, writeFiles: true } as const;
    expect(rightsOf({ ...library, files: false }, me, null)).toMatchObject({
      readFiles: false,
      records: true,
    });
  });
});
