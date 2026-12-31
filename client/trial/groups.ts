import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { call, type Result, type Server } from "../src/api/call.ts";
import type {
  ChangeNumber,
  Command,
  CommandId,
  Epoch,
  FileEditing,
  Group,
  GroupId,
  LibraryEditing,
  LibraryId,
  MemberRole,
  RecordId,
  Sha256,
  UserId,
} from "../src/api/generated.ts";
import { limits as atMost } from "../src/api/generated.ts";
import type { Locator, Tab } from "./browser.ts";
import {
  type ScreenDevice as Device,
  gridOf,
  isOpen,
  lineOf,
  mayHoldSaves,
  newId,
  onScreen,
  paneOf,
  press,
  ScreenTrial as Trial,
} from "./devices.ts";
import { line, pdf } from "../test/pdf.ts";
import { limits, until } from "./limits.ts";
import { askLibraries, options, report, Stage, synced } from "./stage.ts";

const { values: given } = parseArgs({ options });

const names = [
  "the table",
  "a group by keyboard",
  "a rule and a role that change",
  "a rule that opens the library",
  "typing while a change is under way",
  "a dialog that is closed with a text",
  "a question that is cancelled",
  "a field that somebody else filled",
  "the people of a group",
  "a member who leaves",
  "a new group without an answer",
  "a group with too many files",
  "an owner no more",
  "a text without the right to save it",
  "two texts of a note without the right",
  "a removed member",
  "a deleted group",
  "without a connection",
  "a copy into another library",
] as const;
type Name = (typeof names)[number];
const stage = await Stage.open(given, { name: "groups", names, sites: 4, isOpen });
const { server, programOf } = stage;

type Role = "owner" | "admin" | "member";
interface Rules {
  readonly libraryEditing: LibraryEditing;
  readonly fileEditing: FileEditing;
}
interface Cells {
  readonly records: boolean;
  readonly files: boolean;
  readonly settings: boolean;
  readonly members: boolean;
  readonly remove: boolean;
}

const everyRule: Rules[] = (["members", "admins"] as const).flatMap((libraryEditing) =>
  (["members", "admins", "none"] as const).map((fileEditing) => ({ libraryEditing, fileEditing })),
);

function adr(role: Role, { libraryEditing, fileEditing }: Rules): Cells {
  const isManager = role !== "member";
  const records = isManager || libraryEditing === "members";
  return {
    records,
    files: records && (isManager ? fileEditing !== "none" : fileEditing === "members"),
    settings: isManager,
    members: role === "owner",
    remove: role === "owner",
  };
}

const roleNames: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member" };

const lineFor = (role: Role, rules: Rules, { records, files }: Cells): string => {
  if (!records) {
    return "You may read this library and not change it. In this group only the owner and the admins change entries.";
  }
  if (files) {
    return "";
  }
  return rules.fileEditing === "none"
    ? "Nobody adds or changes files in this library. The rules of the group turn that off."
    : role === "member"
      ? "You may not add or change files in this library. In this group only the owner and the admins do."
      : "";
};

const idOf = async (user: string) =>
  (await server.sql(`select id from users where username = '${user}'`)) as UserId;
const versionOf = async (group: GroupId) =>
  Number(await server.sql(`select version from groups where id = '${group}'`));
const stale = 999_999;

interface Made {
  readonly group: GroupId;
  readonly library: LibraryId;
  readonly name: string;
  readonly owner: Server;
}

async function settled<T>(asked: Promise<Result<T>>): Promise<T> {
  const result = await asked;
  if (!result.ok) {
    throw new Error(`the trial was refused: ${JSON.stringify(result.failure)}`);
  }
  return result.answer;
}

const statusOf = (result: Result<unknown>): number =>
  result.ok ? 200 : result.failure.kind === "refused" ? result.failure.status : 0;

const epochOf = async (to: Server): Promise<Epoch> =>
  (await settled(call(to, "libraries", {}))).epoch;

async function makeGroup(owner: string, name: string, rules: Rules): Promise<Made> {
  const to = await programOf(owner);
  const groupID = crypto.randomUUID() as string as GroupId;
  const made = await call(to, "createGroup", { body: { groupID, name, ...rules } });
  if (!made.ok) {
    throw new Error(`no group was made: ${JSON.stringify(made.failure)}`);
  }
  return { group: made.answer.groupID, library: made.answer.libraryID, name, owner: to };
}

async function admit(made: Made, user: string, role: MemberRole): Promise<void> {
  const params = { id: made.group, userId: await idOf(user) };
  const version = await versionOf(made.group);
  await settled(call(made.owner, "setMember", { params, version, body: { role } }));
}

async function expel(made: Made, user: string): Promise<void> {
  const params = { id: made.group, userId: await idOf(user) };
  await settled(call(made.owner, "removeMember", { params, version: await versionOf(made.group) }));
}

async function rule(made: Made, rules: Partial<Rules>): Promise<void> {
  const params = { id: made.group };
  const version = await versionOf(made.group);
  await settled(call(made.owner, "changeGroup", { params, version, body: rules }));
}

async function write(made: Made, title: string): Promise<RecordId> {
  const item = newId<RecordId>();
  const command = { id: newId<CommandId>(), type: "item.create", item, values: { title } } as const;
  const body = { epoch: await epochOf(made.owner), commands: [command] };
  await settled(call(made.owner, "commands", { params: { library: made.library }, body }));
  return item;
}

const entryOf = (tab: Tab, name: string | RegExp) =>
  tab
    .getByRole("navigation", { name: "Libraries" })
    .getByRole("button", { name: typeof name === "string" ? new RegExp(`^${name}`) : name });
const librariesOf = (tab: Tab) => tab.locator("nav > ul > li > .entry-button").allInnerTexts();
const dialogOf = (tab: Tab) => tab.getByRole("dialog");
const count = async (locator: Locator) => (await locator.count()) > 0;
const toldOf = (tab: Tab) => dialogOf(tab).locator(".group-told");
const decideOf = (tab: Tab) => tab.getByRole("button", { name: /^Changes to decide/ });
const waitingOf = async (tab: Tab): Promise<number> =>
  (await decideOf(tab).count()) === 0
    ? 0
    : Number(await decideOf(tab).locator(".badge").innerText());

async function openGroup(tab: Tab, name: string): Promise<Locator> {
  await tab.getByRole("button", { name: `The group ${name}`, exact: true }).click();
  const dialog = dialogOf(tab);
  await dialog.getByText("Your role", { exact: true }).waitFor();
  return dialog;
}

const closeGroup = (tab: Tab) =>
  dialogOf(tab).getByRole("button", { name: "Close", exact: true }).click();

async function again(device: Device, tab: Tab): Promise<void> {
  await device.connect(tab, false);
  await sleep(300);
  await device.connect(tab, true);
}

async function asksForGroups(device: Device, tab: Tab): Promise<void> {
  const { asked, answers } = device.way;
  const list = /^GET \/v1\/groups( 200)?$/;
  const count = (all: readonly string[]) => all.filter((what) => list.test(what)).length;
  const before = count(asked);
  await askLibraries(tab);
  await until("the list of the groups", async () => count(answers) > before);
  await synced(tab);
}

const personIn = (dialog: Locator, name: string) =>
  dialog.getByRole("radio", { name: new RegExp(`^${name}(Admin|Member| )`) });

async function peopleIn(dialog: Locator): Promise<string[]> {
  const people = dialog.locator(".person");
  await people.first().waitFor();
  const names = await people.locator("bdi").allInnerTexts();
  const roles = await people.locator(".about").allInnerTexts();
  return names.map((name, n) => `${name}: ${roles[n]}`);
}

interface Offered extends Cells {
  readonly leave: boolean;
  readonly people: readonly string[];
  readonly role: string;
  readonly line: string;
  readonly about: string;
}

async function offered(tab: Tab, name: string): Promise<Offered> {
  const entry = entryOf(tab, name);
  await entry.click();
  await gridOf(tab).waitFor();
  const about = (await entry.locator(".about").allInnerTexts()).join();
  const records = await count(tab.getByRole("button", { name: "New item or file", exact: true }));
  const files = await count(tab.locator(".library > input[type=file]"));
  const line = (await tab.locator(".limit").allInnerTexts()).join();
  const dialog = await openGroup(tab, name);
  const button = (name: string) => count(dialog.getByRole("button", { name, exact: true }));
  const found = {
    records,
    files,
    settings: await button("Save"),
    members: await button("Add to the group"),
    remove: await button("Delete the group"),
    leave: await button("Leave the group"),
    people: await peopleIn(dialog),
    role: await dialog.locator(".group-about dd").first().innerText(),
    line,
    about,
  };
  await closeGroup(tab);
  return found;
}

async function allowed(user: string, made: Made, outsider: UserId): Promise<Cells> {
  const to = await programOf(user);
  const params = { library: made.library };
  const epoch = await epochOf(to);
  const command = {
    id: newId<CommandId>(),
    type: "item.create",
    item: newId<RecordId>(),
    values: { title: `Sent by ${user}` },
  } as const;
  const sent = await call(to, "commands", { params, body: { epoch, commands: [command] } });
  const sha256 = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("") as Sha256;
  const upload = await call(to, "askUpload", { params, body: { sha256, size: 1 } });
  const version = await versionOf(made.group);
  const group = { id: made.group };
  const settings = await call(to, "changeGroup", {
    params: group,
    version,
    body: { url: "" },
  });
  const member = await call(to, "setMember", {
    params: { ...group, userId: outsider },
    version: stale,
    body: { role: "member" },
  });
  const remove = await call(to, "deleteGroup", { params: group, version: stale });
  const passes = (status: number, wanted: number, what: string) => {
    if (status !== wanted && status !== 403) {
      throw new Error(`${what} of ${user} got ${status}`);
    }
    return status === wanted;
  };
  const outcome = sent.ok ? sent.answer.outcomes[0]?.result : `status ${statusOf(sent)}`;
  if (outcome !== "applied" && outcome !== "denied") {
    throw new Error(`the command of ${user} got ${outcome}`);
  }
  return {
    records: outcome === "applied",
    files: passes(statusOf(upload), 200, "the upload"),
    settings: passes(statusOf(settings), 200, "the change of the settings"),
    members: passes(statusOf(member), 412, "the new member"),
    remove: passes(statusOf(remove), 412, "the deletion"),
  };
}

async function table(at: Trial): Promise<void> {
  const users = {
    owner: at.user,
    admin: `${at.user}admin`,
    member: `${at.user}member`,
  } as const;
  const outside = `${at.user}outside`;
  for (const user of [users.admin, users.member, outside]) {
    await server.addUser(user);
  }
  const first = everyRule[0] as Rules;
  const made = await makeGroup(users.owner, "Rivers", first);
  await admit(made, users.admin, "admin");
  await admit(made, users.member, "member");
  const outsider = await idOf(outside);
  const roles = ["owner", "admin", "member"] as const;
  const tabs = {
    owner: await at.device(0).open(users.owner),
    admin: await at.device(1).open(users.admin),
    member: await at.device(2).open(users.member),
  };
  const [record]: Group[] = await settled(call(made.owner, "groups", {}));
  at.equal(
    Object.keys(record ?? {}).sort(),
    [
      ...["description", "fileEditing", "groupID", "libraryEditing", "libraryID"],
      ...["name", "ownerUserID", "url", "version"],
    ],
    "the record of a group has the keys of the types",
  );

  for (const [n, rules] of everyRule.entries()) {
    const said = `${rules.libraryEditing}/${rules.fileEditing}`;
    if (n > 0) {
      const dialog = await openGroup(tabs.owner, made.name);
      await dialog.getByLabel("Who changes entries").selectOption(rules.libraryEditing);
      await dialog.getByLabel("Who changes files").selectOption(rules.fileEditing);
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await dialog.getByText("The server took the change.").waitFor();
      await closeGroup(tabs.owner);
      at.equal(
        await server.sql(
          `select library_editing || '/' || file_editing from groups where id = '${made.group}'`,
        ),
        said,
        "the server has the rules that the owner chose on the screen",
      );
      await again(at.device(1), tabs.admin);
      await again(at.device(2), tabs.member);
    }
    for (const role of roles) {
      const cells = adr(role, rules);
      const wanted: Offered = {
        ...cells,
        leave: role !== "owner",
        people: roles.map(
          (each) => `${users[each]}: ${roleNames[each]}${each === role ? ", you" : ""}`,
        ),
        role: roleNames[role],
        line: lineFor(role, rules, cells),
        about: cells.records ? roleNames[role] : `${roleNames[role]}, read only`,
      };
      await at.becomesEqual(
        () => offered(tabs[role], made.name),
        wanted,
        `the screen of the ${role} under ${said} offers what the table allows`,
        "sync",
      );
      at.equal(
        await allowed(users[role], made, outsider),
        cells,
        `the server allows the ${role} under ${said} what the table says`,
      );
      await at.named(tabs[role], `${role} under ${said}`);
    }
  }

  const tab = await at.device(3).open(outside);
  await synced(tab);
  await at.becomesEqual(
    () => librariesOf(tab),
    ["My library"],
    "a person outside sees no library of the group",
  );
  const to = await programOf(outside);
  const epoch = await epochOf(to);
  const params = { library: made.library };
  const query = { epoch, after: 0 as ChangeNumber };
  const body = { epoch, commands: [] };
  at.equal(
    [
      statusOf(await call(to, "changes", { params, query })),
      statusOf(await call(to, "commands", { params, body })),
      statusOf(
        await call(to, "changeGroup", {
          params: { id: made.group },
          version: await versionOf(made.group),
          body: { name: "Taken" },
        }),
      ),
      statusOf(await call(to, "deleteGroup", { params: { id: made.group }, version: stale })),
    ],
    [404, 404, 403, 403],
    "the server refuses a person outside",
  );
  at.equal(
    await server.sql(`select name from groups where id = '${made.group}'`),
    "Rivers",
    "the group keeps its name",
  );
}

const focusedName = (tab: Tab) =>
  tab.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (element === null) {
      return "";
    }
    const labels = "labels" in element ? [...((element as HTMLInputElement).labels ?? [])] : [];
    return (
      element.getAttribute("aria-label") ??
      labels[0]?.textContent ??
      element.textContent ??
      ""
    ).trim();
  });

async function tabTo(tab: Tab, name: string, back = false): Promise<void> {
  for (let step = 0; step < 80; step += 1) {
    if ((await focusedName(tab)) === name) {
      return;
    }
    await tab.keyboard.press(back ? "Shift+Tab" : "Tab");
  }
  throw new Error(`the keyboard does not reach ${name}`);
}

async function byKeyboard(at: Trial): Promise<void> {
  const [admin, member] = [`${at.user}admin`, `${at.user}member`];
  await server.addUser(admin);
  await server.addUser(member);
  const [adminId, memberId] = [await idOf(admin), await idOf(member)];
  const tab = await at.device(0).open(at.user);
  const other = await at.device(1).open(member);
  await synced(tab);

  await entryOf(tab, "My library").focus();
  await tabTo(tab, "New group");
  await tab.keyboard.press("Enter");
  await dialogOf(tab).getByLabel("Name").waitFor();
  await at.becomesEqual(
    () => focusedName(tab),
    "Name",
    "the dialog for a new group opens with the focus inside",
  );
  await at.named(tab, "a new group");
  await tabTo(tab, "Create");
  await tab.keyboard.press("Enter");
  await dialogOf(tab).getByText("A group needs a name.").waitFor();
  await tabTo(tab, "Name", true);
  await tab.keyboard.type("Lakes");
  await tab.keyboard.press("Enter");
  await tab.getByRole("heading", { name: "Lakes", exact: true }).waitFor();
  const group = (await server.sql("select id from groups where name = 'Lakes'")) as GroupId;
  at.holds(group.length === 36, "the server has the new group", group);
  await entryOf(tab, /^Lakes Owner$/).waitFor();
  await gridOf(tab).waitFor();
  await at.focused(tab, "after a new group");

  await tabTo(tab, "The group Lakes");
  await tab.keyboard.press("Enter");
  const dialog = dialogOf(tab);
  await dialog.getByText("Your role", { exact: true }).waitFor();
  await at.named(tab, "the dialog of a group");
  await at.picture(tab, "group-of-the-owner");
  await at.becomesEqual(
    () => focusedName(tab),
    "Your account id",
    "the dialog of a group opens with the focus on its first control",
  );
  const reached = new Set<string>();
  for (let step = 0; step < 40; step += 1) {
    const on = await tab.evaluate(() => {
      const element = document.activeElement;
      return element?.closest("dialog") == null
        ? "outside"
        : element.matches("button, input, select, textarea")
          ? "a control"
          : "the dialog";
    });
    if (on === "outside") {
      break;
    }
    if (on === "a control") {
      reached.add(await focusedName(tab));
    }
    await tab.keyboard.press("Tab");
  }
  const controls = await dialog.locator("button, input, select, textarea").count();
  at.equal(
    [...reached].sort(),
    [
      ...["Account id of the person", "Add to the group", "Close", "Delete the group"],
      ...["Description", "Name", "Role", "Save"],
      ...["Who changes entries", "Who changes files", "Your account id"],
    ],
    "the keyboard reaches every control of the dialog",
  );
  at.equal(controls, reached.size, "the dialog has no other control");
  await at.becomesEqual<string>(
    () => dialog.getByLabel("Your account id").inputValue(),
    await idOf(at.user),
    "the dialog shows the account id of the user",
  );

  await dialog.getByLabel("Your account id").focus();
  await tabTo(tab, "Name");
  await tab.keyboard.press("End");
  await tab.keyboard.type(" and seas");
  await tabTo(tab, "Who changes files");
  await tab.keyboard.press("ArrowDown");
  await tabTo(tab, "Save");
  await tab.keyboard.press("Enter");
  await dialog.getByText("The server took the change.").waitFor();
  await at.becomesEqual(
    () => server.sql(`select name || '/' || file_editing from groups where id = '${group}'`),
    "Lakes and seas/admins",
    "the server has the name and the rule that the keyboard chose",
  );
  await entryOf(tab, /^Lakes and seas Owner$/).waitFor();

  const roleOf = (user: UserId) =>
    server.sql(
      `select role from group_memberships where group_id = '${group}' and user_id = '${user}'`,
    );
  const person = dialog.getByLabel("Account id of the person");
  await press(other, "New group");
  await at.becomesEqual<string>(
    () => dialogOf(other).getByLabel("Your account id").inputValue(),
    memberId,
    "a person without a group finds the account id that the owner needs",
  );
  await press(other, "Cancel");
  const done = async (what: string, user: UserId, role: string) => {
    await dialog.getByText("The server took the change.").waitFor();
    await at.becomesEqual(() => roleOf(user), role, what);
  };
  await tabTo(tab, "Account id of the person");
  await tab.keyboard.type("not an id");
  await tab.keyboard.press("Enter");
  await dialog.getByText(/^An account id has 36 characters/).waitFor();
  await person.fill(memberId);
  await person.focus();
  await tab.keyboard.press("Enter");
  await done("the server has the new member", memberId, "member");
  await at.becomesEqual(() => person.inputValue(), "", "the field is empty after the change");
  await askLibraries(other);
  await entryOf(other, /^Lakes and seas/).waitFor({ timeout: limits.sync });

  const picks = personIn(dialog, member);
  await picks.waitFor();
  await at.becomesEqual(
    () => peopleIn(dialog),
    [`${at.user}: Owner, you`, `${member}: Member`],
    "the dialog names the people of the group",
  );
  at.equal(
    await dialog.getByRole("radio").count(),
    1,
    "the owner cannot be picked, so nobody asks to remove them",
  );
  const label = await picks.evaluate(
    (radio) => (radio as HTMLInputElement).labels?.[0]?.textContent ?? "",
  );
  await dialog.getByLabel("Your account id").focus();
  await tabTo(tab, label);
  await tab.keyboard.press("Space");
  await tabTo(tab, `Role of ${member}`);
  await tabTo(tab, "Change the role");
  await tab.keyboard.press("Enter");
  await dialog.getByText("Nothing differs from what the group has.").waitFor();
  await tabTo(tab, `Role of ${member}`, true);
  await tab.keyboard.press("ArrowDown");
  await tabTo(tab, "Change the role");
  await tab.keyboard.press("Enter");
  await done("the server has the new role", memberId, "admin");
  at.equal(
    await toldOf(tab).evaluate((line) => {
      const box = line.closest("dialog")?.getBoundingClientRect();
      const { top, bottom } = line.getBoundingClientRect();
      return box !== undefined && top >= box.top && bottom <= box.bottom + 1;
    }),
    true,
    "the answer is in view beside the control that was pressed",
  );
  await at.becomesEqual(
    () => peopleIn(dialog),
    [`${at.user}: Owner, you`, `${member}: Admin`],
    "the list has the new role",
  );
  await at.picture(tab, "group-with-a-person-picked");

  await person.fill(adminId);
  await tabTo(tab, "Account id of the person");
  await tabTo(tab, "Role");
  await tab.keyboard.press("ArrowDown");
  await tabTo(tab, "Add to the group");
  await tab.keyboard.press("Enter");
  await done("the server has the second member", adminId, "admin");

  await person.fill("0f000000-0000-4000-8000-000000000000");
  await tabTo(tab, "Add to the group");
  await tab.keyboard.press("Enter");
  await dialog.getByText("The server knows no such account, or the group is gone.").waitFor();

  await personIn(dialog, admin).waitFor();
  await picks.focus();
  await tab.keyboard.press("ArrowDown");
  await tabTo(tab, "Remove from the group");
  await tab.keyboard.press("Enter");
  await dialog.getByText(new RegExp(`^Remove ${admin} with the account ${adminId}\\?`)).waitFor();
  await at.becomesEqual(
    () => focusedName(tab),
    "Cancel",
    "the question before a removal has the focus on Cancel",
  );
  await tab.keyboard.press("Enter");
  await at.becomesEqual(
    () => focusedName(tab),
    "Remove from the group",
    "Cancel gives the focus back to the button that asked",
  );
  at.equal(await roleOf(adminId), "admin", "Cancel removes nobody");
  await tab.keyboard.press("Enter");
  await tabTo(tab, "Yes");
  await tab.keyboard.press("Enter");
  await done("the server no longer has the member", adminId, "");
  await personIn(dialog, admin).waitFor({ state: "detached" });
  await at.focused(tab, "after the picked person was removed");

  await picks.focus();
  await tab.keyboard.press("Space");
  await tabTo(tab, "Make the owner");
  await tab.keyboard.press("Enter");
  await dialog
    .getByText(new RegExp(`^Make ${member} with the account ${memberId} the owner\\?`))
    .waitFor();
  await tabTo(tab, "Yes");
  await tab.keyboard.press("Enter");
  await until("the group has its new owner", async () => {
    return (
      (await server.sql(`select owner_user_id from groups where id = '${group}'`)) === memberId
    );
  });
  await askLibraries(other);
  await dialog.getByText(/^Only the owner adds, removes and promotes members/).waitFor({
    timeout: limits.sync,
  });
  await at.becomesEqual(
    () => count(dialog.getByRole("button", { name: "Delete the group" })),
    false,
    "the earlier owner is no longer offered the deletion",
  );
  at.equal(await roleOf(await idOf(at.user)), "admin", "the earlier owner is an admin");
  await dialog.getByRole("button", { name: "Leave the group" }).waitFor();
  await at.focused(tab, "after the handover");
  await tab.keyboard.press("Escape");
  await entryOf(other, /^Lakes and seas Owner$/).waitFor({ timeout: limits.sync });

  await entryOf(other, "Lakes and seas").click();
  await gridOf(other).waitFor();
  await entryOf(other, "Lakes and seas").focus();
  await tabTo(other, "The group Lakes and seas");
  await other.keyboard.press("Enter");
  await dialogOf(other).getByText("Your role", { exact: true }).waitFor();
  await tabTo(other, "Delete the group");
  await other.keyboard.press("Enter");
  await dialogOf(other)
    .getByText(/^This deletes the group Lakes and seas with every item/)
    .waitFor();
  await at.becomesEqual(
    () => focusedName(other),
    "Cancel",
    "the question before a deletion has the focus on Cancel",
  );
  at.equal(
    await dialogOf(other)
      .getByRole("button", { name: "Delete permanently" })
      .evaluate((button) => (button as HTMLButtonElement).disabled),
    true,
    "nothing can be deleted before the box is ticked",
  );
  await tabTo(other, "I want to delete this group and its library", true);
  await other.keyboard.press("Space");
  await tabTo(other, "Delete permanently");
  await other.keyboard.press("Enter");
  await until("the group is deleted", async () => {
    return (await server.sql(`select count(*) from groups where id = '${group}'`)) === "0";
  });
  await askLibraries(tab);
  await dialogOf(other).waitFor({ state: "detached" });
  await entryOf(other, "Lakes and seas").waitFor({ state: "detached", timeout: limits.sync });
  await at.focused(other, "after the deletion");
  await entryOf(tab, "Lakes and seas").waitFor({ state: "detached", timeout: limits.sync });
  await tab.getByRole("heading", { name: "You no longer reach Lakes and seas" }).waitFor();
  await at.named(tab, "after a group was deleted");
  await tab.getByRole("button", { name: "Hide: You no longer reach Lakes and seas" }).click();
  await at.focused(tab, "after the notice was hidden");
}

async function withItem(
  at: Trial,
  rules: Rules,
): Promise<{ made: Made; member: string; tab: Tab; device: Device; item: RecordId }> {
  const member = `${at.user}member`;
  await server.addUser(member);
  const made = await makeGroup(at.user, "Shores", rules);
  await admit(made, member, "member");
  const item = await write(made, "A shared title");
  const device = at.device(1);
  const tab = await device.open(member);
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "A shared title").click();
  await paneOf(tab).getByLabel("Title", { exact: true }).waitFor();
  return { made, member, tab, device, item };
}

async function copied(at: Trial): Promise<void> {
  const made = await makeGroup(at.user, "Shores", {
    libraryEditing: "members",
    fileEditing: "members",
  });
  const item = await write(made, "Slow tides");
  const commands: Command[] = [
    { id: newId<CommandId>(), type: "item.tag", item, tag: "river", present: true, base: null },
    {
      id: newId<CommandId>(),
      type: "note.create",
      note: newId<RecordId>(),
      parent: item,
      values: { text: "<p>Below the tide</p>" },
    },
  ];
  const body = { epoch: await epochOf(made.owner), commands };
  await settled(call(made.owner, "commands", { params: { library: made.library }, body }));
  const tab = await at.device(0).open(at.user);
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "Slow tides").waitFor();
  const paper = Buffer.from(pdf([line("A river")]));
  await tab
    .locator(".library > input[type=file]")
    .setInputFiles([{ name: "Rivers.pdf", mimeType: "application/pdf", buffer: paper }]);
  await lineOf(tab, "Rivers.pdf").waitFor();
  await synced(tab);

  await lineOf(tab, "Slow tides").click();
  await lineOf(tab, "Rivers.pdf").click({ modifiers: ["Shift"] });
  await lineOf(tab, "Rivers.pdf").click({ button: "right" });
  await tab.getByRole("menuitem", { name: "Copy to library", exact: true }).click();
  const dialog = dialogOf(tab);
  at.equal(
    await dialog.getByRole("option").allInnerTexts(),
    ["My library\nYour own library"],
    "the copy offers each other library that the user may change, and says which is the own one",
  );
  await at.picture(tab, "copy-dialog");
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await tab.getByText("2 entries copied to My library.").waitFor();
  await at.picture(tab, "copy-done");
  await synced(tab);
  await lineOf(tab, "Slow tides").click({ button: "right" });
  await tab.getByRole("menuitem", { name: "Copy to library", exact: true }).click();
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await tab.getByText("2 entries were there already.").waitFor();
  await lineOf(tab, "Rivers.pdf").click();
  await lineOf(tab, "Rivers.pdf").dragTo(entryOf(tab, "My library"));
  await tab.getByText("1 entry was there already.").waitFor();

  await entryOf(tab, "My library").click();
  await lineOf(tab, "Rivers.pdf").waitFor();
  await lineOf(tab, "Slow tides").click();
  const pane = paneOf(tab);
  await pane.getByText("Below the tide").waitFor();
  await pane.getByRole("button", { name: "Remove the tag river" }).waitFor();
  await synced(tab);
  const home = await server.sql(
    `select library_id from cells where field = 'title' and value = '"Slow tides"'
     and library_id <> '${made.library}'`,
  );
  at.equal(
    await server.sql(
      `select count(distinct sha256) || ' ' || count(*) from files
       where library_id in ('${home}', '${made.library}')`,
    ),
    "1 2",
    "the copy has a file of its own, with the bytes of the original",
  );
  await until("the text of the copied PDF in My library", async () => {
    const texts = `select count(*) from file_text where library_id = '${home}'`;
    return (await server.sql(texts)) === "1";
  });

  await entryOf(tab, "Shores").click();
  await lineOf(tab, "Slow tides").click();
  await lineOf(tab, "Slow tides").dragTo(entryOf(tab, "My library"));
  await tab.getByText("1 entry was there already.").waitFor();
  await at.named(tab, "the dialog and the message of a copy");

  const params = { id: made.group };
  await settled(call(made.owner, "deleteGroup", { params, version: await versionOf(made.group) }));
  const copied = await server.sql(`select attachment_id from files where library_id = '${home}'`);
  const download = await call(made.owner, "download", {
    params: { library: home as LibraryId, attachment: copied as RecordId },
  });
  const bytes = download.ok
    ? Buffer.from(await (await fetch(download.answer.url)).arrayBuffer())
    : null;
  at.equal(
    bytes?.equals(paper),
    true,
    "the copy keeps its file after the group of the original is deleted",
  );
}

const valueOf = (item: RecordId, field: string) =>
  server.sql(`select value from cells where record_id = '${item}' and field = '${field}'`);

async function decisions(tab: Tab): Promise<string> {
  await decideOf(tab).click();
  await until("every change to decide", async () => {
    const many = await tab.locator(".decide-entry").count();
    return many > 0 && many === (await waitingOf(tab));
  });
  return (await tab.locator(".decide-entry").allInnerTexts()).join("\n");
}

async function changing(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, member, tab, device, item } = await withItem(at, every);
  const title = paneOf(tab).getByLabel("Title", { exact: true });
  await title.fill("Typed before the rule");
  await rule(made, { libraryEditing: "admins" });
  await askLibraries(tab);
  const line =
    "You may read this library and not change it. In this group only the owner and the admins change entries.";
  await until(
    "a rule that changes on the server reaches an open tab without a reload",
    async () => (await tab.locator(".limit").allInnerTexts()).join() === line,
    "sync",
  );
  await entryOf(tab, /^Shores Member, read only$/).waitFor();
  await at.picture(tab, "group-to-read");
  await openGroup(tab, "Shores");
  await at.picture(tab, "group-of-a-member");
  await closeGroup(tab);
  await at.becomesEqual(() => count(title), false, "a field goes when the right to change it goes");
  await at.becomesEqual(
    () => count(tab.getByRole("button", { name: "New item or file", exact: true })),
    false,
    "the library offers no new item any more",
  );
  await until(
    "the typed text waits for a decision",
    async () => (await waitingOf(tab)) === 1,
    "sync",
  );
  at.equal(await valueOf(item, "title"), '"A shared title"', "the server refused the typed text");
  const kept = await decisions(tab);
  at.holds(kept.includes("Typed before the rule"), "the typed text is kept", kept);
  at.holds(kept.includes("You may not change this library."), "the place says why", kept);
  at.equal(
    await count(tab.getByRole("button", { name: "Use my version" })),
    false,
    "a change that was denied is not offered again without the right",
  );
  await at.named(tab, "a denied change");

  await rule(made, { libraryEditing: "members" });
  await askLibraries(tab);
  await entryOf(tab, /^Shores Member$/).waitFor({ timeout: limits.sync });
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "A shared title").click();
  const date = paneOf(tab).getByLabel("Date", { exact: true });
  await date.waitFor();
  await device.connect(tab, false);
  await date.fill("1999");
  await date.press("Tab");
  await rule(made, { libraryEditing: "admins" });
  await device.connect(tab, true);
  await until(
    "the edit from offline waits for a decision",
    async () => (await waitingOf(tab)) === 2,
    "sync",
  );
  at.equal(await valueOf(item, "date"), "", "the server refused the edit that was made offline");
  const both = await decisions(tab);
  at.holds(both.includes("1999") && both.includes("Typed before the rule"), "both are kept", both);

  await admit(made, member, "admin");
  await askLibraries(tab);
  await entryOf(tab, /^Shores Admin$/).waitFor({ timeout: limits.sync });
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "A shared title").click();
  const again = paneOf(tab).getByLabel("Title", { exact: true });
  await again.waitFor();
  await again.fill("Written as an admin");
  await again.press("Tab");
  await until(
    "the title of the admin at the server",
    async () => {
      return (await valueOf(item, "title")) === '"Written as an admin"';
    },
    "sync",
  );
  const dialog = await openGroup(tab, "Shores");
  await at.becomesEqual(
    () => count(dialog.getByRole("button", { name: "Save", exact: true })),
    true,
    "a new admin is offered the settings",
  );
  await closeGroup(tab);
  at.equal(await waitingOf(tab), 2, "the kept texts stay until the user decides");
}

async function opening(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member);
  const closed = { libraryEditing: "admins", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Shores", closed);
  await admit(made, member, "member");
  const device = at.device(1);
  const tab = await device.open(member);
  await entryOf(tab, /^Shores Member, read only$/).waitFor();
  await entryOf(tab, "Shores").click();
  const dialog = await openGroup(tab, "Shores");
  await tab.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen });
    const look = () => {
      const role = document.querySelector("dialog .group-about dd")?.textContent ?? "";
      const hasSave = [...document.querySelectorAll("dialog button")].some(
        ({ textContent }) => textContent === "Save",
      );
      seen.add(`${role.split(".")[0]}${hasSave ? ", with the settings" : ""}`);
    };
    look();
    new MutationObserver(look).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  const seen = () => tab.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen]);
  const isOpenToMembers = () => count(tab.locator(".library > input[type=file]"));
  device.way.refuses = { what: /^\/v1\/groups$/, status: 503 };
  await rule(made, { libraryEditing: "members" });
  await until("the library opens to the member", isOpenToMembers, "sync");
  await sleep(3_000);
  await at.becomesEqual(
    seen,
    ["Member"],
    "a member is not called an admin while the new rules do not come",
  );
  device.way.refuses = null;
  await dialog.getByText("Every member").first().waitFor({ timeout: limits.sync });
  await synced(tab);
  await rule(made, { libraryEditing: "admins" });
  await entryOf(tab, /^Shores Member, read only$/).waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    seen,
    ["Member"],
    "a member is never called an admin while the rules change",
  );
}

const mayClose = (tab: Tab) =>
  tab.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

const hide = (tab: Tab, isHidden: boolean) =>
  tab.evaluate(
    (state) => {
      Object.defineProperty(document, "visibilityState", { get: () => state, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    isHidden ? "hidden" : "visible",
  );

const discardOf = (tab: Tab) =>
  dialogOf(tab).getByRole("alertdialog", { name: /^What you typed here is not saved\./ });

const fieldsOf = (tab: Tab) => ({
  field: (name: string) => dialogOf(tab).getByLabel(name, { exact: true }),
  button: (name: string) => dialogOf(tab).getByRole("button", { name, exact: true }),
  gone: () => dialogOf(tab).waitFor({ state: "detached" }),
});

const settingOf = (made: Made) => (column: string) =>
  server.sql(`select ${column} from groups where id = '${made.group}'`);

const describe = async (made: Made, description: string) => {
  const version = await versionOf(made.group);
  const params = { id: made.group };
  await settled(call(made.owner, "changeGroup", { params, version, body: { description } }));
};

async function typing(at: Trial): Promise<void> {
  const [member, admin] = [`${at.user}member`, `${at.user}admin`];
  await server.addUser(member);
  await server.addUser(admin);
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Fjords", every);
  await admit(made, admin, "admin");
  const { way } = at.device(0);
  const tab = await at.device(0).open(at.user);
  await entryOf(tab, "Fjords").click();
  const dialog = await openGroup(tab, "Fjords");
  const { field, button } = fieldsOf(tab);
  const sent = (method: string) => way.asked.filter((what) => what.startsWith(`${method} `)).length;
  const isLocked = async (where: Tab, ...names: string[]) => {
    const editable = names.map((name) => fieldsOf(where).field(name).isEditable());
    return !(await Promise.all(editable)).includes(true);
  };
  const id = "Account id of the person";
  const all = ["Name", "Description", "Who changes entries", "Who changes files"];
  await personIn(dialog, admin).check();

  const change = way.hold(/^PATCH \/v1\/groups/);
  await field("Name").fill("Firths");
  await button("Save").click();
  await change.caught;
  at.equal(
    await isLocked(tab, ...all, `Role of ${admin}`, id, "Role"),
    true,
    "no field takes input while a save is on its way",
  );
  await field("Name").press("Enter");
  await field("Description").focus();
  await tab.keyboard.type("Typed while the server was asked");
  at.equal(await field("Description").inputValue(), "", "what is typed there does not appear");
  await button("Close").click();
  await discardOf(tab).getByText("A save is on its way and may still go through.").waitFor();
  await button("Go back").click();
  change.release();
  await dialog.getByText("Asking the server").waitFor({ state: "detached" });
  at.equal(sent("PATCH"), 1, "a second press while the first is under way sends nothing");
  await dialog.getByText("The server took the change.").waitFor();
  await at.becomesEqual(
    () => field("Name").inputValue(),
    "Firths",
    "the saved name is in its field",
  );
  at.equal(await isLocked(tab, "Name"), false, "the fields take input again");
  await at.becomesEqual(() => mayClose(tab), true, "a saved text holds no tab");

  const joins = way.hold(/^PUT \/v1\/groups/);
  await field(id).fill(await idOf(member));
  await button("Add to the group").click();
  await joins.caught;
  at.equal(await isLocked(tab, "Name", id, "Role"), true, "nor while a person is added");
  joins.release();
  await dialog.getByText("The server took the change.").waitFor();
  await at.becomesEqual(() => field(id).inputValue(), "", "an id that was added leaves its field");
  await closeGroup(tab);
  await dialog.waitFor({ state: "detached" });

  const device = at.device(1);
  const other = await device.open(admin);
  await entryOf(other, "Firths").click();
  await openGroup(other, "Firths");
  const theirs = fieldsOf(other);
  await theirs.button("Leave the group").click();
  const leave = device.way.hold(/^DELETE \/v1\/groups/);
  await theirs.button("Leave").click();
  await leave.caught;
  at.equal(await isLocked(other, ...all), true, "no field takes input while the user leaves");
  leave.release();
  await theirs.gone();
}

async function closedWithText(at: Trial): Promise<void> {
  const [admin, newcomer] = [`${at.user}admin`, `${at.user}newcomer`];
  await server.addUser(admin);
  await server.addUser(newcomer);
  const rules = { libraryEditing: "admins", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Inlets", rules);
  await admit(made, admin, "admin");
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, "Inlets").click();
  await synced(tab);
  const { field, button, gone } = fieldsOf(tab);
  const stored = settingOf(made);
  const sent = (method: string) =>
    device.way.asked.filter((what) => what.startsWith(`${method} /v1/groups`)).length;

  await openGroup(tab, "Inlets");
  await field("Description").fill("Typed and not saved");
  await closeGroup(tab);
  await discardOf(tab).waitFor();
  await at.picture(tab, "group-discard");
  await at.named(tab, "the question before a text is discarded");
  await at.becomesEqual(() => focusedName(tab), "Go back", "it has the focus on Go back");
  await button("Go back").click();
  await at.becomesEqual(() => focusedName(tab), "Close", "Go back gives the focus back");
  await field("Description").press("Escape");
  await discardOf(tab).waitFor();
  await tab.keyboard.press("Escape");
  await discardOf(tab).waitFor({ state: "detached" });
  await tab.keyboard.press("Escape");
  await discardOf(tab).waitFor();
  at.equal(
    await field("Description").inputValue(),
    "Typed and not saved",
    "the text is there as often as the user goes back",
  );
  await button("Discard it").click();
  await gone();
  await at.becomesEqual(() => mayClose(tab), true, "a text that was discarded holds no tab");
  await openGroup(tab, "Inlets");
  at.equal(await field("Description").inputValue(), "", "and is not in the dialog any more");

  await field("Description").fill("Typed beside a rule");
  await field("Who changes entries").selectOption("members");
  await hide(tab, true);
  await sleep(500);
  await hide(tab, false);
  at.equal(await mayClose(tab), false, "a text of the dialog holds the tab");
  const second = await device.newTab();
  await isOpen(second);
  await press(second, "Sign out");
  const question = second.getByRole("dialog", { name: "Sign out and lose 1 change?" });
  await question.getByText("1 text in other tabs that could not be saved").waitFor();
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await second.close();
  at.equal(sent("PATCH"), 0, "neither closing nor a hidden tab nor a count sends anything");
  at.equal(
    [await stored("description"), await stored("library_editing")],
    ["", "admins"],
    "and the group is as it was",
  );
  await button("Save").click();
  await at.becomesEqual(
    async () => [await stored("description"), await stored("library_editing")],
    ["Typed beside a rule", "members"],
    "Save sends the text and the rule",
  );
  await dialogOf(tab).getByText("The server took the change.").waitFor();
  at.equal(sent("PATCH"), 1, "in one change");

  const line = "A change of a group needs the server, and this device does not reach it.";
  await device.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await field("Description").fill("Mine");
  await button("Save").click();
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "without a connection it says why");
  await closeGroup(tab);
  await discardOf(tab).waitFor();
  await button("Go back").click();
  await device.connect(tab, true);
  await tab.getByText("You are offline").waitFor({ state: "detached" });

  const changed = "Somebody changed the group in the meantime. Look at it and try again.";
  const both = (now: string) =>
    dialogOf(tab).getByText(`The group has now: ${now}`, { exact: true });
  const id = "Account id of the person";
  await field(id).fill(await idOf(admin));
  await dialogOf(tab).getByLabel("Role", { exact: true }).selectOption("admin");
  await button("Add to the group").click();
  await at.becomesEqual(() => field(id).inputValue(), "", "a member is added once more, as before");
  await describe(made, "Theirs");
  await synced(tab);
  await sleep(1_000);
  at.equal(await both("Theirs").count(), 0, "a newer version does not go under the typed text");
  await button("Save").click();
  await at.becomesEqual(
    () => toldOf(tab).innerText(),
    changed,
    "Save sends the version that the user saw at the first key, and is refused",
  );
  await at.becomesEqual(() => both("Theirs").count(), 1, "the dialog shows both texts");
  await at.picture(tab, "group-changed-elsewhere");
  at.equal(await stored("description"), "Theirs", "what somebody else saved stays");
  await closeGroup(tab);
  await discardOf(tab).waitFor();
  await button("Go back").click();
  at.equal(await stored("description"), "Theirs", "also when the dialog is asked to close");
  await describe(made, "Theirs again");
  await asksForGroups(device, tab);
  await at.becomesEqual(
    async () => [await both("Theirs").count(), await both("Theirs again").count()],
    [0, 1],
    "a text that changes once more after the comparison is shown without a press",
  );
  at.equal(await field("Description").inputValue(), "Mine", "beside what the user typed");
  const change = device.way.hold(/^PATCH \/v1\/groups/);
  await button("Save").click();
  await change.caught;
  await describe(made, "Theirs at last");
  await asksForGroups(device, tab);
  await sleep(1_000);
  at.equal(
    await both("Theirs again").count(),
    1,
    "what the user saw at the press stays until the press has its answer",
  );
  change.release();
  await at.becomesEqual(() => both("Theirs at last").count(), 1, "and then the newer text comes");
  at.equal(await stored("description"), "Theirs at last", "which the press did not replace");
  await button("Save").click();
  await at.becomesEqual(
    () => stored("description"),
    "Mine",
    "only a press after both were shown puts the text of the user in place",
  );
  await at.becomesEqual(() => mayClose(tab), true, "and frees the tab");

  await field("Description").fill("Typed before a person was added");
  await field(id).fill(await idOf(newcomer));
  await button("Add to the group").click();
  await at.becomesEqual(
    async () => (await peopleIn(dialogOf(tab))).length,
    3,
    "the list has the person who was added",
  );
  await button("Save").click();
  await at.becomesEqual(() => toldOf(tab).innerText(), changed, "the group has a newer version");
  await dialogOf(tab)
    .getByText(/^This group changed after you began to type/)
    .waitFor();
  await button("Save").click();
  await at.becomesEqual(
    () => stored("description"),
    "Typed before a person was added",
    "and the next press saves the text",
  );

  await field(id).fill(await idOf(newcomer));
  const puts = sent("PUT");
  await closeGroup(tab);
  await discardOf(tab).waitFor();
  await button("Discard it").click();
  await gone();
  await sleep(500);
  at.equal(sent("PUT"), puts, "an id that is typed and discarded adds nobody");

  const other = await at.device(1).open(admin);
  await entryOf(other, "Inlets").click();
  await openGroup(other, "Inlets");
  const theirs = fieldsOf(other);
  const asks = dialogOf(other).getByText(/^Leave the group Inlets\?/);
  await theirs.field("Name").fill("Typed before leaving");
  await theirs.button("Leave the group").click();
  await discardOf(other).waitFor();
  at.equal(await asks.count(), 0, "Leave asks about the typed text first");
  await theirs.button("Go back").click();
  at.equal(await theirs.field("Name").inputValue(), "Typed before leaving", "which stays");
  await theirs.button("Leave the group").click();
  await theirs.button("Discard it").click();
  await asks.waitFor();
  const roles = `select role from group_memberships where group_id = '${made.group}'`;
  at.equal(
    await server.sql(`${roles} and user_id = '${await idOf(admin)}'`),
    "admin",
    "nobody leaves before the user has answered",
  );
  await theirs.button("Cancel").click();

  await openGroup(tab, "Inlets");
  await field("Description").fill("Typed before the group was deleted");
  await button("Delete the group").click();
  await discardOf(tab).waitFor();
  await button("Discard it").click();
  await dialogOf(tab).getByLabel("I want to delete this group and its library").check();
  await button("Delete permanently").click();
  await gone();
  await sleep(500);
  at.equal(await mayClose(tab), true, "a group that the user deleted holds no tab");
}

async function cancelled(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member);
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Skerries", every);
  await admit(made, member, "member");
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, "Skerries").click();
  const dialog = await openGroup(tab, "Skerries");
  const { field, button, gone } = fieldsOf(tab);

  await button("Delete the group").click();
  await field("Description").focus();
  await tab.keyboard.type("Typed under the question");
  at.equal(await field("Description").inputValue(), "", "no text is typed under a question");
  await dialog.getByLabel("I want to delete this group and its library").check();
  await button("Cancel").click();
  await field("Description").fill("Typed after the question");

  await personIn(dialog, member).check();
  await button("Remove from the group").click();
  const behind = ["Save", "Yes", "Cancel"];
  const reached = () =>
    Promise.all(
      behind.map((name) =>
        button(name).evaluate((element) => {
          element.focus();
          return document.activeElement === element;
        }),
      ),
    );
  at.equal(await reached(), [true, true, true], "every button of the dialog is in reach");
  await tab.keyboard.press("Escape");
  await discardOf(tab).waitFor();
  at.equal(
    await reached(),
    [false, false, false],
    "and none of them behind the question about a text",
  );
  await button("Discard it").click();
  await gone();

  const make = device.way.hold(/^POST \/v1\/groups/);
  await press(tab, "New group");
  await field("Name").fill("Holms");
  await button("Create").click();
  await make.caught;
  await button("Cancel").click();
  await button("Discard it").click();
  await gone();
  await openGroup(tab, "Skerries");
  await field("Description").fill("Typed beside a late answer");
  make.release();
  await entryOf(tab, "Holms").waitFor({ timeout: limits.sync });
  await sleep(500);
  at.equal(
    await tab.evaluate(() =>
      [...document.querySelectorAll<HTMLTextAreaElement>("dialog textarea")].map(
        ({ value }) => value,
      ),
    ),
    ["Typed beside a late answer"],
    "the answer to a dialog that was closed closes no other dialog",
  );
  const left = `select count(*) from group_memberships where group_id = '${made.group}'`;
  at.equal(await server.sql(left), "2", "no question that was cancelled did anything");
}

async function filled(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Sounds", every);
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, "Sounds").click();
  await openGroup(tab, "Sounds");
  const { field, button } = fieldsOf(tab);
  const stored = settingOf(made);
  await field("Name").fill("Coves");
  await describe(made, "Theirs");
  await again(device, tab);
  await at.becomesEqual(
    () => field("Description").inputValue(),
    "Theirs",
    "a field that the user has not touched follows the group",
    "sync",
  );
  await field("Description").fill("");
  await button("Save").click();
  const theirs = dialogOf(tab).getByText("The group has now: Theirs", { exact: true });
  await at.becomesEqual(
    () => theirs.count(),
    1,
    "after a refusal the dialog shows what the group has under the field that the user cleared",
  );
  at.equal(await field("Description").inputValue(), "", "and the field is as the user left it");
  await at.picture(tab, "group-field-cleared");
  at.equal(await stored("description"), "Theirs", "nothing is cleared before the user saw both");
  await button("Save").click();
  await at.becomesEqual(
    async () => [await stored("name"), await stored("description")],
    ["Coves", ""],
    "the next Save sends the name and the empty description",
  );
}

async function people(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Straits", every);
  const others = Array.from({ length: 9 }, (_, n) => `${at.user}person${n}`);
  for (const user of others) {
    await server.addUser(user);
    await admit(made, user, "member");
  }
  const [marked, long, blank] = others;
  const name = (user: string | undefined, sql: string) =>
    server.sql(`update users set display_name = ${sql} where username = '${user}'`);
  await name(marked, "'<b>Eve</b> ' || chr(8238) || chr(10) || 'Owner'");
  await name(long, "repeat('w', 5000)");
  await name(blank, "chr(8238)");
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, "Straits").click();
  device.way.refuses = { what: /\/members$/, status: 503 };
  const dialog = await openGroup(tab, "Straits");
  await dialog.getByText("The list of the members has not arrived.").waitFor();
  device.way.refuses = null;
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  const names = others.slice(3).map((user) => `${user}: Member`);
  await at.becomesEqual(
    () => peopleIn(dialog),
    [
      `${at.user}: Owner, you`,
      "<b>Eve</b> Owner: Member",
      `${"w".repeat(100)}: Member`,
      "No name: Member",
      ...names,
    ],
    "each name is a short text of one line",
  );
  await at.becomesEqual(
    () => dialog.locator(".person .group-id").allInnerTexts(),
    await Promise.all([at.user, ...others].map(idOf)),
    "each person has their account id beside the name",
  );
  at.equal(
    await dialog.evaluate((box) => box.scrollWidth <= box.clientWidth),
    true,
    "no name widens the dialog",
  );
  await dialog.getByRole("radio", { name: /^<b>Eve/ }).check();
  await at.named(tab, "the people of a group");
  await at.picture(tab, "group-with-many-people");
  await dialog.getByRole("button", { name: "Remove from the group", exact: true }).click();
  await at.picture(tab, "group-removal");
  await dialog.getByText(/^Remove <b>Eve<\/b> Owner with the account /).waitFor();
  await dialog.getByRole("button", { name: "Yes", exact: true }).click();
  await until("the picked person is out of the group", async () => {
    const left = `select count(*) from group_memberships where group_id = '${made.group}'`;
    return (await server.sql(left)) === "9";
  });
  await at.becomes(
    () => peopleIn(dialog),
    (found) => found.length === 9 && !found.some((each) => each.includes("Eve")),
    "the list has nobody but them less",
  );
}

async function leaving(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, member, tab, device, item } = await withItem(at, every);
  await synced(tab);
  const line = "A change of a group needs the server, and this device does not reach it.";
  const memberId = await idOf(member);
  const isIn = () =>
    server.sql(
      `select count(*) from group_memberships where group_id = '${made.group}' and user_id = '${memberId}'`,
    );
  let dialog = await openGroup(tab, "Shores");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Leave the group").click();
  await dialog.getByText("No change in this library waits on this device.").waitFor();
  await button("Cancel").click();
  await at.becomesEqual(
    () => focusedName(tab),
    "Leave the group",
    "Cancel gives the focus back to the button that asked",
  );
  await closeGroup(tab);

  device.way.refuses = { what: /\/commands$/, status: 503 };
  const date = paneOf(tab).getByLabel("Date", { exact: true });
  await date.fill("2001");
  await date.press("Tab");
  dialog = await openGroup(tab, "Shores");
  await button("Leave the group").click();
  await dialog.getByText(/^Leave the group Shores\? The copies of its library/).waitFor();
  await dialog
    .getByText(
      "1 change in this library waits on this device and will not reach the server. You find it under Changes to decide.",
    )
    .waitFor();
  await at.becomesEqual(
    () => focusedName(tab),
    "Cancel",
    "the question before leaving has the focus on Cancel",
  );
  await at.named(tab, "the question before leaving");
  await at.picture(tab, "group-leaving");
  await device.connect(tab, false);
  await button("Leave").click();
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "leaving needs the server");
  at.equal(await isIn(), "1", "without a connection nobody leaves");
  await device.connect(tab, true);
  await toldOf(tab).filter({ hasText: /^$/ }).waitFor({ state: "attached" });
  await button("Leave").click();
  await dialogOf(tab).waitFor({ state: "detached" });
  await until("the server has the member no longer", async () => (await isIn()) === "0");
  await entryOf(tab, "Shores").waitFor({ state: "detached", timeout: limits.sync });
  await tab.getByRole("heading", { name: "You no longer reach Shores" }).waitFor();
  await tab
    .getByText(/^The group was deleted, you left it, or you were removed from it\./)
    .waitFor();
  await at.focused(tab, "after the user left");
  await until("the change waits for a decision", async () => (await waitingOf(tab)) === 1, "sync");
  const kept = await decisions(tab);
  at.holds(kept.includes("2001"), "the change is kept", kept);
  at.equal(await valueOf(item, "date"), "", "the server does not have it");

  const owner = await at.device(0).open(at.user);
  await entryOf(owner, "Shores").click();
  const own = await openGroup(owner, "Shores");
  await own.getByText(/^The owner cannot leave\. Make another member the owner first/).waitFor();
  await at.becomesEqual(
    () => peopleIn(own),
    [`${at.user}: Owner, you`],
    "the owner sees that the member left",
  );
}

async function unanswered(at: Trial): Promise<void> {
  const device = at.device(0);
  const { way } = device;
  let tab = await device.open(at.user);
  await synced(tab);
  const many = (name: string) => server.sql(`select count(*) from groups where name = '${name}'`);
  const again =
    "The server has not said whether it made this group. Create asks for the same group again, so there is no second one.";
  const field = () => dialogOf(tab).getByLabel("Name", { exact: true });
  const create = () => dialogOf(tab).getByRole("button", { name: "Create", exact: true }).click();
  const noList = { what: /^\/v1\/libraries$/, status: 503 };
  const posts = () => way.asked.filter((what) => what === "POST /v1/groups").length;

  way.loses = /^POST \/v1\/groups$/;
  way.refuses = noList;
  await press(tab, "New group");
  await field().fill("Lakes");
  await create();
  await at.becomesEqual(() => toldOf(tab).innerText(), again, "the dialog says what is not known");
  at.equal(await many("Lakes"), "1", "the server made the group and its answer was lost");
  const before = posts();
  await create();
  await until("the second try at the server", () => posts() > before);
  await at.becomesEqual(
    () => toldOf(tab).innerText(),
    again,
    "the second try got no answer either",
  );
  at.equal(await many("Lakes"), "1", "the second try made no other group");

  await tab.close();
  tab = await device.newTab();
  await gridOf(tab).waitFor({ timeout: limits.sync });
  await press(tab, "New group");
  await at.becomesEqual(() => field().inputValue(), "Lakes", "a page that opens again knows it");
  await at.becomesEqual(() => toldOf(tab).innerText(), again, "and says so");
  await at.picture(tab, "group-new-again");
  way.loses = null;
  await create();
  await dialogOf(tab).waitFor({ state: "detached" });
  way.refuses = null;
  await tab.getByRole("heading", { name: "Lakes", exact: true }).waitFor({ timeout: limits.sync });
  at.equal(await many("Lakes"), "1", "after three tries there is one group");

  way.loses = /^POST \/v1\/groups$/;
  await press(tab, "New group");
  await at.becomesEqual(() => field().inputValue(), "", "the next group begins with no name");
  await field().fill("Seas");
  await create();
  await dialogOf(tab).waitFor({ state: "detached", timeout: limits.sync });
  await tab.getByRole("heading", { name: "Seas", exact: true }).waitFor({ timeout: limits.sync });
  at.equal(await many("Seas"), "1", "the list of the libraries tells what the lost answer did not");

  way.refuses = noList;
  await press(tab, "New group");
  await field().fill("Rias");
  await create();
  await at.becomesEqual(() => toldOf(tab).innerText(), again, "a third group got no answer");
  way.loses = null;
  await field().fill("Voes");
  await create();
  await dialogOf(tab)
    .getByText(/^An earlier press already made this group, with the name that it had then/)
    .waitFor();
  at.equal([await many("Rias"), await many("Voes")], ["1", "0"], "another name makes no other");
  way.refuses = null;
  await create();
  await tab.getByRole("heading", { name: "Voes", exact: true }).waitFor({ timeout: limits.sync });
  at.equal([await many("Rias"), await many("Voes")], ["1", "1"], "the next press is a new one");

  way.refuses = noList;
  way.loses = /^POST \/v1\/groups$/;
  await press(tab, "New group");
  await field().fill("Tarns");
  await create();
  await at.becomesEqual(() => toldOf(tab).innerText(), again, "a fifth group got no answer");
  way.loses = null;
  await device.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await field().fill("Meres");
  await create();
  way.refuses = null;
  await device.connect(tab, true);
  await entryOf(tab, "Tarns").waitFor({ timeout: limits.sync });
  at.equal(
    await tab.evaluate(
      () => document.querySelector<HTMLInputElement>("dialog input:not([readonly])")?.value,
    ),
    "Meres",
    "a name that could not be sent stays when the group of an earlier press arrives",
  );
}

async function tooLarge(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Oceans", every);
  await server.sql(
    `insert into files (size, library_id, attachment_id, sha256, content_type)
     select 1, '${made.library}', gen_random_uuid(), encode(sha256(g::text::bytea), 'hex'), 'application/pdf'
     from generate_series(1, ${atMost.filesDeleted + 1}) g`,
  );
  const tab = await at.device(0).open(at.user);
  await entryOf(tab, "Oceans").click();
  const dialog = await openGroup(tab, "Oceans");
  await dialog.getByRole("button", { name: "Delete the group", exact: true }).click();
  await dialog.getByLabel("I want to delete this group and its library").check();
  await dialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await dialog.getByText(/^The group has more than 5,000 different files/).waitFor();
  await at.picture(tab, "group-too-large");
  at.equal(
    await server.sql(`select count(*) from groups where id = '${made.group}'`),
    "1",
    "the group is still there",
  );
}

async function formerOwner(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member);
  const rules = { libraryEditing: "admins", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Dunes", rules);
  await admit(made, member, "admin");
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, "Dunes").click();
  const dialog = await openGroup(tab, "Dunes");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Delete the group").click();
  await dialog.getByLabel("I want to delete this group and its library").check();
  await dialog.getByRole("button", { name: "Delete permanently", exact: true }).focus();
  const params = { id: made.group };
  const body = { ownerUserID: await idOf(member) };
  await settled(
    call(made.owner, "handOver", { params, version: await versionOf(made.group), body }),
  );
  await dialog
    .getByText(/^Only the owner adds, removes and promotes members/)
    .waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    async () => [
      await count(button("Delete permanently")),
      await count(button("Delete the group")),
    ],
    [false, false],
    "an open question to delete the group goes with the ownership",
  );
  await at.focused(tab, "after the question went away");
  await closeGroup(tab);

  const typed = await makeGroup(at.user, "Spits", rules);
  await admit(typed, member, "admin");
  await again(device, tab);
  await entryOf(tab, "Spits").waitFor({ timeout: limits.sync });
  await entryOf(tab, "Spits").click();
  await openGroup(tab, "Spits");
  const { field, button: named, gone } = fieldsOf(tab);
  const person = field("Account id of the person");
  await person.fill("Typed as the owner");
  const { group } = typed;
  const over = { params: { id: group }, version: await versionOf(group), body };
  await settled(call(typed.owner, "handOver", over));
  await again(device, tab);
  await at.becomesEqual(
    async () => [await person.inputValue(), await person.isEditable(), await count(named("Save"))],
    ["Typed as the owner", false, true],
    "an id that was typed stays to be read when the ownership goes",
  );
  await field("Description").fill("Typed as an admin");
  await admit({ ...typed, owner: await programOf(member) }, at.user, "member");
  await again(device, tab);
  await at.becomesEqual(
    async () => [
      await field("Description").inputValue(),
      await field("Description").isEditable(),
      await count(named("Save")),
    ],
    ["Typed as an admin", false, false],
    "and so does a description when the role goes",
  );
  await at.picture(tab, "group-text-without-a-right");
  await at.named(tab, "a typed text without the right to save it");
  await closeGroup(tab);
  await named("Go back").click();
  at.equal(await person.inputValue(), "Typed as the owner", "Go back leads to what was typed");
  await closeGroup(tab);
  await named("Discard it").click();
  await gone();
  await openGroup(tab, "Spits");
  at.equal(
    [await count(person), await count(field("Description"))],
    [false, false],
    "the fields go with what was typed",
  );
}

async function withoutTheRight(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, tab, device } = await withItem(at, every);
  const pane = paneOf(tab);
  const long = "x".repeat(70_000);
  const [extra, given, address] = [
    pane.getByLabel("Extra", { exact: true }),
    pane.getByLabel("Given name of creator 1"),
    pane.getByLabel("Address of the link"),
  ];
  const shownIn = async (field: Locator) =>
    (await count(field)) ? [await field.inputValue(), await field.isEditable()] : [];
  const question = tab.getByRole("dialog", { name: /^Sign out and lose/ });

  await extra.fill(long);
  await extra.press("Tab");
  await pane.getByText("This is too long. The server does not take it.").waitFor();
  await pane.getByRole("button", { name: "Add a creator", exact: true }).click();
  await at.becomesEqual(
    () => focusedName(tab),
    "Family name of creator 1",
    "a new creator has the focus",
  );
  await given.fill("Mei");
  await extra.focus();
  await pane.getByText("A creator with a given name also needs a family name.").waitFor();
  await rule(made, { libraryEditing: "admins" });
  await again(device, tab);
  await pane.getByLabel("Title", { exact: true }).waitFor({ state: "detached" });
  await at.becomesEqual(
    async () => [await shownIn(extra), await shownIn(given)],
    [
      [long, false],
      ["Mei", false],
    ],
    "a text that was not saved stays to be read when the right goes",
  );
  at.equal(
    await count(pane.getByRole("button", { name: /creator/ })),
    false,
    "without a button that changes it",
  );
  await at.named(tab, "typed texts in a library to read");
  await given.evaluate((field) => field.scrollIntoView({ block: "center" }));
  await at.picture(tab, "entry-text-without-a-right");
  await press(tab, "Sign out");
  await question.getByText("2 texts that could not be saved").waitFor();
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await extra.press("Escape");
  await given.press("Escape");
  await at.becomesEqual(
    async () => [await count(extra), await count(given), await mayClose(tab)],
    [false, false, true],
    "Escape discards it, and the field goes with it",
  );

  await rule(made, { libraryEditing: "members" });
  await again(device, tab);
  await press(tab, "Add a note");
  const editor = pane.locator(".ProseMirror");
  await editor.click();
  await tab.keyboard.type("Beside the tide");
  await pane.getByText("Saved on this device").waitFor();
  await tab.keyboard.press("Control+k");
  await address.fill("https://example.org/typed");
  await rule(made, { libraryEditing: "admins" });
  await again(device, tab);
  await editor.waitFor({ state: "detached" });
  await at.becomesEqual(
    () => shownIn(address),
    ["https://example.org/typed", false],
    "so does an address that was typed for a link of a note",
  );
  await pane.getByText("Beside the tide").waitFor();
  await at.picture(tab, "note-text-without-a-right");
  at.equal(await mayClose(tab), false, "and it holds the tab");
  await address.press("Escape");
  await at.becomesEqual(
    async () => [await count(address), await mayClose(tab)],
    [false, true],
    "until Escape discards it",
  );
  await pane.getByText("Beside the tide").waitFor();
}

async function besideAnAddress(at: Trial): Promise<void> {
  const editor = Promise.withResolvers<void>();
  at.device(1).site.slow = (path) => (/\/assets\/note-/.test(path) ? editor.promise : null);
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, device, item, tab: first } = await withItem(at, every);
  const create = {
    id: newId<CommandId>(),
    type: "note.create",
    note: newId<RecordId>(),
    parent: item,
    values: { text: "<p>Beside the tide</p>" },
  } as const;
  const body = { epoch: await epochOf(made.owner), commands: [create] };
  await settled(call(made.owner, "commands", { params: { library: made.library }, body }));
  await askLibraries(first);
  await mayHoldSaves(device);
  const tab = await device.newTab();
  const pane = paneOf(tab);
  const [box, address, typed] = [
    pane.locator(".note-early textarea"),
    pane.getByLabel("Address of the link"),
    pane.locator(".ProseMirror"),
  ];
  const paragraph = "Typed before the editor. ".repeat(atMost.noteTextBytes / 25 + 1);
  const note = pane.locator("[data-child]").filter({ hasText: "Beside the tide" });
  await isOpen(tab);
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "A shared title").click();
  await note.click();
  await tab.evaluate(() => Object.assign(window, { holdsSaves: true }));
  await box.fill(paragraph);
  await tab.locator("#pane-back").click();
  await note.click();
  editor.resolve();
  await typed.click();
  await tab.keyboard.press("Control+k");
  await address.fill("https://example.org/typed");
  await tab.evaluate(() => Reflect.deleteProperty(window, "holdsSaves"));
  await sleep(5_000);
  await rule(made, { libraryEditing: "admins" });
  await again(device, tab);
  await typed.waitFor({ state: "detached" });
  await at.becomesEqual(
    async () => [
      [await onScreen(address), (await count(address)) && (await address.isEditable())],
      [await onScreen(box), (await count(box)) && (await box.isEditable())],
    ],
    [
      [true, false],
      [true, false],
    ],
    "an address and a paragraph of one note are both on the screen without the right",
  );
  at.equal(
    [await address.inputValue(), (await box.inputValue()) === paragraph],
    ["https://example.org/typed", true],
    "each as it was typed",
  );
  at.equal(
    await onScreen(pane.getByText("This note is too long to be saved.")),
    true,
    "the paragraph has its reason",
  );
  await at.named(tab, "an address and a paragraph in a note to read");
  await at.picture(tab, "note-texts-without-a-right");
  await press(tab, "Sign out");
  const question = tab.getByRole("dialog", { name: /^Sign out and lose/ });
  await question.getByText("2 texts that could not be saved").waitFor();
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await address.press("Escape");
  await at.becomesEqual(
    async () => [await count(address), await onScreen(box), await mayClose(tab)],
    [false, true, false],
    "Escape discards the address and leaves the paragraph",
  );
}

async function lost(at: Trial, end: (made: Made, member: string) => Promise<void>): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, member, tab, device, item } = await withItem(at, every);
  await synced(tab);
  await device.connect(tab, false);
  const date = paneOf(tab).getByLabel("Date", { exact: true });
  await date.fill("2001");
  await date.press("Tab");
  await paneOf(tab).getByLabel("Title", { exact: true }).fill("Typed before the end");
  await end(made, member);
  await device.connect(tab, true);
  await entryOf(tab, "Shores").waitFor({ state: "detached", timeout: limits.sync });
  await tab.getByRole("heading", { name: "You no longer reach Shores" }).waitFor();
  await tab.getByRole("heading", { name: "My library", exact: true }).waitFor();
  await at.focused(tab, "after a library went away");
  await until("both texts wait for a decision", async () => (await waitingOf(tab)) === 2, "sync");
  const kept = await decisions(tab);
  at.holds(kept.includes("2001"), "the edit from offline is kept", kept);
  at.holds(kept.includes("Typed before the end"), "the typed text is kept", kept);
  at.holds(
    kept.includes("You no longer reach its library, so it was not sent."),
    "with the reason",
    kept,
  );
  at.equal(
    await server.sql(
      `select count(*) from cells where value in ('"2001"', '"Typed before the end"')`,
    ),
    "0",
    "the server has neither",
  );
  await at.named(tab, "a lost library");
  await at.picture(tab, `${at.name.replaceAll(" ", "-")}-to-decide`);
  void item;
}

async function removed(at: Trial): Promise<void> {
  await lost(at, expel);
  at.device(1).killBrowser();
  const tab = await at
    .device(1)
    .again()
    .catch(() => null);
  at.holds(tab !== null, "the client starts again after a library went away");
  if (tab !== null) {
    await at.becomesEqual(
      () => librariesOf(tab),
      ["My library"],
      "a start after the removal shows no library of the group",
    );
    await at.becomesEqual(() => waitingOf(tab), 2, "the kept texts are there after a start");
  }
}

async function deleted(at: Trial): Promise<void> {
  await lost(at, async (made) => {
    const params = { id: made.group };
    await settled(
      call(made.owner, "deleteGroup", { params, version: await versionOf(made.group) }),
    );
  });
}

async function offline(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const member = `${at.user}member`;
  await server.addUser(member);
  const made = await makeGroup(at.user, "Capes", every);
  await admit(made, member, "member");
  const device = at.device(0);
  const tab = await device.open(at.user);
  await entryOf(tab, /^Capes Owner$/).click();
  await gridOf(tab).waitFor();
  await synced(tab);
  await device.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  const line = "A change of a group needs the server, and this device does not reach it.";
  await press(tab, "New group");
  await dialogOf(tab).getByLabel("Name").fill("Made offline");
  await dialogOf(tab).getByRole("button", { name: "Create", exact: true }).click();
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "a new group needs the server");
  await dialogOf(tab).getByRole("button", { name: "Cancel", exact: true }).click();
  await discardOf(tab).waitFor();
  at.equal(await mayClose(tab), false, "the name of a new group holds the tab");
  await dialogOf(tab).getByRole("button", { name: "Discard it", exact: true }).click();
  await dialogOf(tab).waitFor({ state: "detached" });
  await at.becomesEqual(() => mayClose(tab), true, "a name that was discarded holds no tab");

  const dialog = await openGroup(tab, "Capes");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await at.becomesEqual(
    () => toldOf(tab).innerText(),
    line,
    "the dialog says that it needs the server",
  );
  await dialog.getByLabel("Name", { exact: true }).fill("Bays");
  await dialog.getByLabel("Account id of the person").fill(await idOf(at.user));
  for (const name of ["Save", "Add to the group"]) {
    await button(name).click();
    await at.becomesEqual(() => toldOf(tab).innerText(), line, `${name} says so`);
  }
  await dialog.getByText("The list of the members has not arrived.").waitFor();
  await device.connect(tab, true);
  await personIn(dialog, member).check();
  await device.connect(tab, false);
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "the dialog says so again");
  await dialog.getByLabel(`Role of ${member}`).selectOption("admin");
  await button("Change the role").click();
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "Change the role says so");
  for (const name of ["Remove from the group", "Make the owner"]) {
    await button(name).click();
    await button("Yes").click();
    await at.becomesEqual(() => toldOf(tab).innerText(), line, `${name} says so`);
  }
  await button("Delete the group").click();
  await button("Discard it").click();
  await dialog.getByLabel("I want to delete this group and its library").check();
  await button("Delete permanently").click();
  await at.becomesEqual(() => toldOf(tab).innerText(), line, "the deletion says so");
  await button("Cancel").click();
  await dialog.getByLabel("Name", { exact: true }).fill("Bays");
  const before = device.way.asked.length;
  await device.connect(tab, true);
  await synced(tab);
  await sleep(3_000);
  const later = device.way.asked.slice(before).filter((what) => !/^(GET|OPTIONS) /.test(what));
  at.equal(
    later.filter((what) => what.includes("/v1/groups")),
    [],
    "no change of a group is sent later",
  );
  at.equal(
    await server.sql("select string_agg(name, ',' order by name) from groups"),
    await server.sql(
      "select string_agg(name, ',' order by name) from groups where name <> 'Bays' and name <> 'Made offline'",
    ),
    "the server has no change that was asked for offline",
  );
  await at.becomesEqual(
    () => toldOf(tab).innerText(),
    "",
    "with a connection the dialog no longer says so",
  );
  at.equal(
    await dialog.getByLabel("Name", { exact: true }).inputValue(),
    "Bays",
    "the typed name stays in the dialog",
  );
  await button("Save").click();
  await dialog.getByText("The server took the change.").waitFor();
  await closeGroup(tab);
  await entryOf(tab, /^Bays Owner$/).waitFor();
  at.equal(
    await server.sql(`select name from groups where id = '${made.group}'`),
    "Bays",
    "with a connection the change is made",
  );
}

const scenarios: Record<Name, (at: Trial) => Promise<void>> = {
  "the table": table,
  "a group by keyboard": byKeyboard,
  "a rule and a role that change": changing,
  "a rule that opens the library": opening,
  "typing while a change is under way": typing,
  "a dialog that is closed with a text": closedWithText,
  "a question that is cancelled": cancelled,
  "a field that somebody else filled": filled,
  "the people of a group": people,
  "a member who leaves": leaving,
  "a new group without an answer": unanswered,
  "a group with too many files": tooLarge,
  "an owner no more": formerOwner,
  "a text without the right to save it": withoutTheRight,
  "two texts of a note without the right": besideAnAddress,
  "a removed member": removed,
  "a deleted group": deleted,
  "without a connection": offline,
  "a copy into another library": copied,
};

await stage.run(scenarios, (name) => new Trial(stage, name));
report(given, [stage], []);
