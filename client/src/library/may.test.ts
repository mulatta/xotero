import { expect, test } from "vitest";
import type { GroupId, LibraryId, UserId } from "../api/generated.ts";
import { rightsOf, type Team } from "../core/rights.ts";
import { texts } from "../frame/texts.ts";
import { whyNot } from "./may.ts";

const me = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const other = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const said = texts.rights;

const team = (libraryEditing: Team["libraryEditing"], fileEditing: Team["fileEditing"]): Team => ({
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library: "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId,
  owner: other,
  version: 1,
  name: "Rivers",
  description: "",
  rulesOfFlags: { libraryEditing, fileEditing },
  libraryEditing,
  fileEditing,
});

const row = (write: boolean, writeFiles: boolean, team: Team | null) => {
  const listed = { kind: "group", state: "open", write, files: true, writeFiles } as const;
  return { team, rights: rightsOf(listed, me, team) };
};

test("a library that the user may change has no line", () => {
  expect(whyNot(row(true, true, team("members", "members")))).toBeNull();
  expect(whyNot(row(true, true, null))).toBeNull();
});

test("a library that the user may only read says so, with the rule of the group", () => {
  expect(whyNot(row(false, false, team("admins", "members")))).toBe(said.recordsAdmins);
  expect(whyNot(row(false, false, null))).toBe(said.records);
  expect(whyNot(row(false, false, team("members", "members")))).toBe(said.records);
});

test("a library whose files the user may not change says so, with the rule of the group", () => {
  expect(whyNot(row(true, false, team("members", "none")))).toBe(said.filesOff);
  expect(whyNot(row(true, false, team("members", "admins")))).toBe(said.filesAdmins);
  expect(whyNot(row(true, false, null))).toBe(said.files);
  expect(whyNot(row(true, false, team("members", "members")))).toBe(said.files);
});

test("each line is another one", () => {
  expect(new Set(Object.values(said)).size).toBe(Object.values(said).length);
});
