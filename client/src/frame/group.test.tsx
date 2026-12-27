import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { live, stateWith } from "../../test/situations.ts";
import type { GroupId, LibraryId, Role } from "../api/generated.ts";
import type { Creation } from "../core/copy.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import { rightsOf, type Team } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { GroupDialog, NewGroup } from "./group.tsx";
import { texts } from "./texts.ts";

const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const team: Team = {
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  library,
  version: 1,
  name: "Rivers",
  description: "",
  libraryEditing: "members",
  fileEditing: "members",
};
const listed = {
  kind: "group",
  state: "open",
  write: true,
  files: true,
  writeFiles: true,
} as const;
const rowOf = (role: Role) =>
  ({
    library,
    kind: "group",
    team,
    rights: rightsOf({ ...listed, role }),
  }) as LibraryRow;
const row = rowOf("owner");
const newClient = () => ({ watch: () => live() }) as unknown as Client;
const client = newClient();
const nothing = () => {};

describe.each([
  [
    "the dialog of a group",
    (state: StateAnswer) => <GroupDialog {...{ client, state, row }} onClose={nothing} />,
  ],
  [
    "the dialog for a new group",
    (state: StateAnswer) => (
      <NewGroup {...{ client, state }} rows={[]} kept={null} onMade={nothing} onClose={nothing} />
    ),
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

describe("the dialog of a group", () => {
  const said = texts.groups;
  const shown = (role: Role) =>
    renderToStaticMarkup(
      <GroupDialog {...{ client, state: stateWith({}), row: rowOf(role) }} onClose={nothing} />,
    );
  const has = (html: string) => ({
    role: /<dd>(.*?)<\/dd>/.exec(html)?.[1],
    save: html.includes(`>${said.save}<`),
    add: html.includes(`>${said.add}<`),
    leave: html.includes(`>${said.leave}</button>`),
    stays: html.includes(said.ownerStays),
    remove: html.includes(`>${said.delete}</button>`),
  });

  test("offers each role what the server lets it do", () => {
    const no = { save: false, add: false, leave: false, stays: false, remove: false };
    expect(has(shown("owner"))).toEqual({
      ...no,
      role: "Owner",
      save: true,
      add: true,
      stays: true,
      remove: true,
    });
    expect(has(shown("admin"))).toEqual({ ...no, role: "Admin", save: true, leave: true });
    expect(has(shown("member"))).toEqual({ ...no, role: "Member", leave: true });
  });
});

describe("the dialog for a new group", () => {
  const shown = (kept: Creation | null) =>
    renderToStaticMarkup(
      <NewGroup
        {...{ client: newClient(), state: stateWith({}), kept }}
        rows={[]}
        onMade={nothing}
        onClose={nothing}
      />,
    );

  test("begins with a press that got no answer, and says what another press does", () => {
    const html = shown({ group: team.group, name: "Lakes" });
    expect(html).toContain('value="Lakes"');
    expect(html).toContain(texts.groups.create.again);
    expect(shown(null)).not.toContain(texts.groups.create.again);
  });
});
