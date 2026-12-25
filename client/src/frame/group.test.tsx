import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { live, stateWith } from "../../test/situations.ts";
import type { GroupId, LibraryId, UserId } from "../api/generated.ts";
import type { LibraryRow, StateAnswer } from "../core/read.ts";
import { rightsOf } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { GroupDialog, NewGroup } from "./group.tsx";
import { texts } from "./texts.ts";

const me = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const rules = { libraryEditing: "members", fileEditing: "members" } as const;
const team = {
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library,
  owner: me,
  version: 1,
  name: "Rivers",
  description: "",
  rulesOfFlags: rules,
  ...rules,
};
const listed = {
  kind: "group",
  state: "open",
  write: true,
  files: true,
  writeFiles: true,
} as const;
const row = { library, kind: "group", team, rights: rightsOf(listed, me, team) } as LibraryRow;
const client = { watch: () => live() } as unknown as Client;
const nothing = () => {};

describe.each([
  [
    "the dialog of a group",
    (state: StateAnswer) => <GroupDialog {...{ client, state, row }} onClose={nothing} />,
  ],
  [
    "the dialog for a new group",
    (state: StateAnswer) => <NewGroup {...{ client, state }} onMade={nothing} onClose={nothing} />,
  ],
])("%s", (_, dialog) => {
  test("says why a change cannot reach the server", () => {
    const { signedOut, offline } = texts.groups;
    const said = (state: Partial<StateAnswer>) => {
      const html = renderToStaticMarkup(dialog(stateWith(state)));
      return [signedOut, offline].filter((line) => html.includes(line));
    };
    expect(said({})).toEqual([]);
    expect(said({ online: false })).toEqual([offline]);
    expect(said({ session: "ended" })).toEqual([signedOut]);
    expect(said({ session: "ended", online: false })).toEqual([signedOut]);
  });
});
