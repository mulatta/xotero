import { describe, expect, test } from "vitest";
import type { Role } from "../api/generated.ts";
import { type Rights, type Rules, rightsOf } from "./rights.ts";

const everyRule: Rules[] = (["members", "admins"] as const).flatMap((libraryEditing) =>
  (["members", "admins", "none"] as const).map((fileEditing) => ({ libraryEditing, fileEditing })),
);

function sent(role: Role, rules: Rules): Rights {
  const isManager = role !== "member";
  const write = isManager || rules.libraryEditing === "members";
  const writeFiles =
    write && (rules.fileEditing === "members" || (isManager && rules.fileEditing === "admins"));
  return rightsOf({ kind: "group", state: "open", role, write, files: true, writeFiles });
}

describe("the table of ADR 1005", () => {
  test("the own library allows its records and files, and has nothing to manage", () => {
    const library = { kind: "personal", state: "open", role: "owner", write: true } as const;
    expect(rightsOf({ ...library, files: true, writeFiles: true })).toEqual({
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
    expect(sent("admin", rules)).toEqual({
      read: true,
      readFiles: true,
      records: true,
      files: rules.fileEditing !== "none",
      settings: true,
      members: false,
      remove: false,
      role: "admin",
    });
  });

  test.each(everyRule)("a member of a group with %o", (rules) => {
    const records = rules.libraryEditing === "members";
    expect(sent("member", rules)).toEqual({
      read: true,
      readFiles: true,
      records,
      files: records && rules.fileEditing === "members",
      settings: false,
      members: false,
      remove: false,
      role: "member",
    });
  });

  test.each(["lost", "hidden"] as const)("a library that is %s allows nothing", (state) => {
    const library = { kind: "group", state, role: "owner", write: true, files: true } as const;
    expect(rightsOf({ ...library, writeFiles: true })).toEqual({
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
    const library = { kind: "group", state: "halted", role: "admin", write: true } as const;
    expect(rightsOf({ ...library, files: true, writeFiles: true })).toMatchObject({
      read: true,
      readFiles: true,
      records: true,
      files: true,
      settings: true,
      role: "admin",
    });
  });
});

describe("the flags of the list", () => {
  test("no file is changed without the right to change records", () => {
    const library = { kind: "group", state: "open", role: "member", write: false } as const;
    expect(rightsOf({ ...library, files: true, writeFiles: true }).files).toBe(false);
  });

  test("no file is read without the right to files", () => {
    const library = { kind: "personal", state: "open", role: "owner", write: true } as const;
    expect(rightsOf({ ...library, files: false, writeFiles: true })).toMatchObject({
      readFiles: false,
      records: true,
    });
  });
});
