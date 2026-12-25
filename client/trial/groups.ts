import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { call, type Result, type Server } from "../src/api/call.ts";
import type {
  ChangeNumber,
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
import {
  type Device,
  gridOf,
  lineOf,
  type Locator,
  newId,
  options,
  paneOf,
  password,
  press,
  Stage,
  synced,
  type Tab,
  type Trial,
  until,
} from "./devices.ts";

const { values: given } = parseArgs({ options });

const names = [
  "the table",
  "a group by keyboard",
  "a rule and a role that change",
  "a rule that opens the library",
  "typing while a change is under way",
  "an owner no more",
  "a removed member",
  "a deleted group",
  "without a connection",
] as const;
type Name = (typeof names)[number];
const stage = await Stage.open("groups", given, { names, devices: 4 });
const { browser, server, faults, programOf } = stage;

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

const isTold = (role: Role, { libraryEditing, fileEditing }: Rules) =>
  role === "owner" || libraryEditing === "admins" || fileEditing === "admins";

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

const measured: string[] = [];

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

interface Offered extends Cells {
  readonly role: string;
  readonly line: string;
  readonly about: string;
}

async function offered(tab: Tab, name: string): Promise<Offered> {
  const entry = entryOf(tab, name);
  await entry.click();
  await gridOf(tab).waitFor();
  const about = (await count(entry.locator(".about")))
    ? await entry.locator(".about").innerText()
    : "";
  const records = await count(tab.getByRole("button", { name: "New item or file", exact: true }));
  const files = await count(tab.locator(".library > input[type=file]"));
  const line = (await count(tab.locator(".limit"))) ? await tab.locator(".limit").innerText() : "";
  const dialog = await openGroup(tab, name);
  const button = (name: string) => count(dialog.getByRole("button", { name, exact: true }));
  const found = {
    records,
    files,
    settings: await button("Save"),
    members: await button("Add or change the role"),
    remove: await button("Delete the group"),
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
    await server.addUser(user, password);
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

  const gaps: string[] = [];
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
      const told = isTold(role, rules);
      const wanted: Offered = {
        ...cells,
        settings: cells.settings && told,
        role: told
          ? { owner: "Owner", admin: "Admin", member: "Member" }[role]
          : "Member or admin. The server does not tell this device which, so xotero does not offer what only an admin may do.",
        line: lineFor(role, rules, cells),
        about: [
          told ? { owner: "Owner", admin: "Admin", member: "Member" }[role] : "",
          cells.records ? "" : told ? "read only" : "Read only",
        ]
          .filter((part) => part !== "")
          .join(", "),
      };
      let found = await offered(tabs[role], made.name);
      const ends = Date.now() + 45_000;
      while (JSON.stringify(found) !== JSON.stringify(wanted) && Date.now() < ends) {
        await sleep(500);
        found = await offered(tabs[role], made.name);
      }
      at.equal(
        found,
        wanted,
        `the screen of the ${role} under ${said} offers what the table allows`,
      );
      at.equal(
        await allowed(users[role], made, outsider),
        cells,
        `the server allows the ${role} under ${said} what the table says`,
      );
      if (cells.settings && !told) {
        gaps.push(`${role} under ${said}: the settings are allowed and not offered`);
      }
      await at.named(tabs[role], `${role} under ${said}`);
    }
  }
  measured.push(`${browser}: ${gaps.length} cells that the screen cannot tell\n${gaps.join("\n")}`);
  at.equal(gaps.length, 2, "only an admin under rules for every member is not told the role");

  const tab = await at.device(3).open(outside);
  await synced(tab);
  at.equal(await librariesOf(tab), ["My library"], "a person outside sees no library of the group");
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
  await server.addUser(admin, password);
  await server.addUser(member, password);
  const [adminId, memberId] = [await idOf(admin), await idOf(member)];
  const tab = await at.device(0).open(at.user);
  const other = await at.device(1).open(member);
  await synced(tab);

  await entryOf(tab, "My library").focus();
  await tabTo(tab, "New group");
  await tab.keyboard.press("Enter");
  await dialogOf(tab).getByLabel("Name").waitFor();
  at.equal(
    await focusedName(tab),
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
  at.equal(
    await focusedName(tab),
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
      ...["Account id of the person", "Add or change the role", "Close", "Delete the group"],
      ...["Description", "Make the owner", "Name", "Remove from the group", "Role", "Save"],
      ...["Who changes entries", "Who changes files", "Your account id"],
    ],
    "the keyboard reaches every control of the dialog",
  );
  at.equal(controls, reached.size, "the dialog has no other control");
  at.equal(
    await dialog.getByLabel("Your account id").inputValue(),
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
  at.equal(
    await server.sql(`select name || '/' || file_editing from groups where id = '${group}'`),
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
  const shownId = () => dialogOf(other).getByLabel("Your account id").inputValue();
  await until(
    "a person without a group finds the account id that the owner needs",
    async () => (await shownId()) === memberId,
  );
  await press(other, "Cancel");
  const done = async (what: string, user: UserId, role: string) => {
    await dialog.getByText("The server took the change.").waitFor();
    at.equal(await roleOf(user), role, what);
  };
  await tabTo(tab, "Account id of the person");
  await tab.keyboard.type("not an id");
  await tab.keyboard.press("Enter");
  const isNone = dialog.getByText(/^An account id has 36 characters/);
  await isNone.waitFor();
  for (const name of ["Remove from the group", "Make the owner"]) {
    await person.fill("");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.getByText("Nothing differs from what the group has.").waitFor();
    await person.fill("not an id");
    await dialog.getByRole("button", { name, exact: true }).click();
    at.equal(
      [await count(isNone), await count(dialog.getByRole("button", { name: "Yes" }))],
      [true, false],
      `${name} refuses an id that is none and asks nothing`,
    );
  }
  await person.fill(memberId);
  await person.focus();
  await tab.keyboard.press("Enter");
  await done("the server has the new member", memberId, "member");
  at.equal(await person.inputValue(), "", "the field is empty after the change");
  await entryOf(other, /^Lakes and seas/).waitFor({ timeout: 45_000 });

  await person.fill(memberId);
  await tabTo(tab, "Role");
  await tab.keyboard.press("ArrowDown");
  await tabTo(tab, "Add or change the role");
  await tab.keyboard.press("Enter");
  await done("the server has the new role", memberId, "admin");

  await person.fill(adminId);
  await tabTo(tab, "Add or change the role");
  await tab.keyboard.press("Enter");
  await done("the server has the second member", adminId, "admin");

  await person.fill("0f000000-0000-4000-8000-000000000000");
  await tabTo(tab, "Add or change the role");
  await tab.keyboard.press("Enter");
  await dialog.getByText("The server knows no such account, or the group is gone.").waitFor();

  await person.fill(adminId);
  await tabTo(tab, "Remove from the group");
  await tab.keyboard.press("Enter");
  await dialog.getByText(new RegExp(`^Remove the account ${adminId}\\?`)).waitFor();
  at.equal(
    await focusedName(tab),
    "Cancel",
    "the question before a removal has the focus on Cancel",
  );
  await tab.keyboard.press("Enter");
  at.equal(
    await focusedName(tab),
    "Remove from the group",
    "Cancel gives the focus back to the button that asked",
  );
  at.equal(await roleOf(adminId), "admin", "Cancel removes nobody");
  await tab.keyboard.press("Enter");
  await tabTo(tab, "Yes");
  await tab.keyboard.press("Enter");
  await done("the server no longer has the member", adminId, "");

  await person.fill(await idOf(at.user));
  await tabTo(tab, "Remove from the group");
  await tab.keyboard.press("Enter");
  await tabTo(tab, "Yes");
  await tab.keyboard.press("Enter");
  await dialog
    .getByText(/^The server refused\. The owner cannot be changed or removed here/)
    .waitFor();

  await person.fill(memberId);
  await tabTo(tab, "Make the owner");
  await tab.keyboard.press("Enter");
  await dialog.getByText(new RegExp(`^Make the account ${memberId} the owner\\?`)).waitFor();
  await tabTo(tab, "Yes");
  await tab.keyboard.press("Enter");
  await until("the group has its new owner", async () => {
    return (
      (await server.sql(`select owner_user_id from groups where id = '${group}'`)) === memberId
    );
  });
  await dialog.getByText(/^Only the owner adds, removes and promotes members/).waitFor({
    timeout: 45_000,
  });
  at.equal(
    await count(dialog.getByRole("button", { name: "Delete the group" })),
    false,
    "the earlier owner is no longer offered the deletion",
  );
  at.equal(await roleOf(await idOf(at.user)), "admin", "the earlier owner is an admin");
  await at.focused(tab, "after the handover");
  await tab.keyboard.press("Escape");
  await entryOf(other, /^Lakes and seas Owner$/).waitFor({ timeout: 45_000 });

  await entryOf(other, "Lakes and seas").click();
  await gridOf(other).waitFor();
  await entryOf(other, "Lakes and seas").focus();
  await tabTo(other, "The group Lakes and seas");
  await other.keyboard.press("Enter");
  await dialogOf(other).getByText("Your role", { exact: true }).waitFor();
  await tabTo(other, "Delete the group");
  await other.keyboard.press("Enter");
  await dialogOf(other)
    .getByText(/^This deletes the group Lakes and seas with every entry/)
    .waitFor();
  at.equal(
    await focusedName(other),
    "Cancel",
    "the question before a deletion has the focus on Cancel",
  );
  at.equal(
    await dialogOf(other)
      .getByRole("button", { name: "Delete for good" })
      .evaluate((button) => (button as HTMLButtonElement).disabled),
    true,
    "nothing can be deleted before the box is ticked",
  );
  await tabTo(other, "I want to delete this group and its library", true);
  await other.keyboard.press("Space");
  await tabTo(other, "Delete for good");
  await other.keyboard.press("Enter");
  await until("the group is deleted", async () => {
    return (await server.sql(`select count(*) from groups where id = '${group}'`)) === "0";
  });
  await dialogOf(other).waitFor({ state: "detached" });
  await entryOf(other, "Lakes and seas").waitFor({ state: "detached", timeout: 45_000 });
  await at.focused(other, "after the deletion");
  await entryOf(tab, "Lakes and seas").waitFor({ state: "detached", timeout: 45_000 });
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
  await server.addUser(member, password);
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

const valueOf = (item: RecordId, field: string) =>
  server.sql(`select value from cells where record_id = '${item}' and field = '${field}'`);

async function decisions(tab: Tab): Promise<string> {
  await decideOf(tab).click();
  await tab.locator(".decide-entry").first().waitFor();
  return (await tab.locator(".decide-entry").allInnerTexts()).join("\n");
}

async function changing(at: Trial): Promise<void> {
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const { made, member, tab, device, item } = await withItem(at, every);
  const title = paneOf(tab).getByLabel("Title", { exact: true });
  await title.fill("Typed before the rule");
  await rule(made, { libraryEditing: "admins" });
  const line =
    "You may read this library and not change it. In this group only the owner and the admins change entries.";
  await until(
    "a rule that changes on the server reaches an open tab without a reload",
    async () => (await tab.locator(".limit").allInnerTexts()).join() === line,
    45_000,
  );
  await entryOf(tab, /^Shores Member, read only$/).waitFor();
  await at.picture(tab, "group-to-read");
  await openGroup(tab, "Shores");
  await at.picture(tab, "group-of-a-member");
  await closeGroup(tab);
  at.equal(await count(title), false, "a field goes when the right to change it goes");
  at.equal(
    await count(tab.getByRole("button", { name: "New item or file", exact: true })),
    false,
    "the library offers no new item any more",
  );
  await until("the typed text waits for a decision", async () => (await waitingOf(tab)) === 1);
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
  await entryOf(tab, /^Shores$/).waitFor({ timeout: 45_000 });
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
  );
  at.equal(await valueOf(item, "date"), "", "the server refused the edit that was made offline");
  const both = await decisions(tab);
  at.holds(both.includes("1999") && both.includes("Typed before the rule"), "both are kept", both);

  await admit(made, member, "admin");
  await entryOf(tab, /^Shores Admin$/).waitFor({ timeout: 45_000 });
  await entryOf(tab, "Shores").click();
  await lineOf(tab, "A shared title").click();
  const again = paneOf(tab).getByLabel("Title", { exact: true });
  await again.waitFor();
  await again.fill("Written as an admin");
  await again.press("Tab");
  await until("the title of the admin at the server", async () => {
    return (await valueOf(item, "title")) === '"Written as an admin"';
  });
  const dialog = await openGroup(tab, "Shores");
  at.equal(
    await count(dialog.getByRole("button", { name: "Save", exact: true })),
    true,
    "a new admin is offered the settings",
  );
  await closeGroup(tab);
  at.equal(await waitingOf(tab), 2, "the kept texts stay until the user decides");
}

async function opening(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member, password);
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
  const isOpen = () => count(tab.locator(".library > input[type=file]"));
  device.way.refuses = { what: /^\/v1\/groups$/, status: 503 };
  await rule(made, { libraryEditing: "members" });
  await until("the library opens to the member", isOpen, 45_000);
  await sleep(3_000);
  at.equal(
    await seen(),
    ["Member", "Member or admin"],
    "a member is not called an admin while the new rules do not come",
  );
  device.way.refuses = null;
  await dialog.getByText("Every member").first().waitFor({ timeout: 90_000 });
  await synced(tab);
  await rule(made, { libraryEditing: "admins" });
  await entryOf(tab, /^Shores Member, read only$/).waitFor({ timeout: 45_000 });
  at.equal(
    await seen(),
    ["Member", "Member or admin"],
    "a member is never called an admin while the rules change",
  );
}

async function typing(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member, password);
  const every = { libraryEditing: "members", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Fjords", every);
  const { way } = at.device(0);
  const tab = await at.device(0).open(at.user);
  await entryOf(tab, "Fjords").click();
  const dialog = await openGroup(tab, "Fjords");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const field = (name: string) => dialog.getByLabel(name, { exact: true });
  const sent = (method: string) => way.asked.filter((what) => what.startsWith(`${method} `)).length;

  const change = way.hold(/^PATCH \/v1\/groups/);
  await field("Name").fill("Firths");
  await button("Save").click();
  await change.caught;
  await field("Name").press("Enter");
  await field("Description").fill("Typed while the server was asked");
  change.release();
  await dialog.getByText("Asking the server").waitFor({ state: "detached" });
  at.equal(sent("PATCH"), 1, "a second press while the first is under way sends nothing");
  await dialog.getByText("The server took the change.").waitFor();
  await until(
    "the saved name in its field",
    async () => (await field("Name").inputValue()) === "Firths",
  );
  at.equal(
    await field("Description").inputValue(),
    "Typed while the server was asked",
    "a text typed while a change is under way stays in its field",
  );
  await button("Save").click();
  await until("the typed text at the server", async () => {
    const at = `select description from groups where id = '${made.group}'`;
    return (await server.sql(at)) === "Typed while the server was asked";
  });
  await dialog.getByText("The server took the change.").waitFor();

  const joins = way.hold(/^PUT \/v1\/groups/);
  await field("Account id of the person").fill(await idOf(member));
  await button("Add or change the role").click();
  await joins.caught;
  await field("Account id of the person").fill("the next person");
  joins.release();
  await dialog.getByText("The server took the change.").waitFor();
  at.equal(
    await field("Account id of the person").inputValue(),
    "the next person",
    "an id typed while a change is under way stays in its field",
  );
}

async function formerOwner(at: Trial): Promise<void> {
  const member = `${at.user}member`;
  await server.addUser(member, password);
  const rules = { libraryEditing: "admins", fileEditing: "members" } as const;
  const made = await makeGroup(at.user, "Dunes", rules);
  await admit(made, member, "admin");
  const tab = await at.device(0).open(at.user);
  await entryOf(tab, "Dunes").click();
  const dialog = await openGroup(tab, "Dunes");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Delete the group").click();
  await dialog.getByLabel("I want to delete this group and its library").check();
  await dialog.getByRole("button", { name: "Delete for good", exact: true }).focus();
  const params = { id: made.group };
  const body = { ownerUserID: await idOf(member) };
  await settled(
    call(made.owner, "handOver", { params, version: await versionOf(made.group), body }),
  );
  await dialog
    .getByText(/^Only the owner adds, removes and promotes members/)
    .waitFor({ timeout: 45_000 });
  at.equal(
    [await count(button("Delete for good")), await count(button("Delete the group"))],
    [false, false],
    "an open question to delete the group goes with the ownership",
  );
  await at.focused(tab, "after the question went away");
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
  await entryOf(tab, "Shores").waitFor({ state: "detached", timeout: 45_000 });
  await tab.getByRole("heading", { name: "You no longer reach Shores" }).waitFor();
  await tab.getByRole("heading", { name: "My library", exact: true }).waitFor();
  await at.focused(tab, "after a library went away");
  await until("both texts wait for a decision", async () => (await waitingOf(tab)) === 2);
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
    at.equal(
      await librariesOf(tab),
      ["My library"],
      "a start after the removal shows no library of the group",
    );
    at.equal(await waitingOf(tab), 2, "the kept texts are there after a start");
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
  const made = await makeGroup(at.user, "Capes", every);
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
  at.equal(await toldOf(tab).innerText(), line, "a new group needs the server");
  await dialogOf(tab).getByRole("button", { name: "Cancel", exact: true }).click();

  const dialog = await openGroup(tab, "Capes");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  at.equal(await toldOf(tab).innerText(), line, "the dialog says that it needs the server");
  await dialog.getByLabel("Name", { exact: true }).fill("Bays");
  await dialog.getByLabel("Account id of the person").fill(await idOf(at.user));
  for (const name of ["Save", "Add or change the role"]) {
    await button(name).click();
    at.equal(await toldOf(tab).innerText(), line, `${name} says so`);
  }
  for (const name of ["Remove from the group", "Make the owner"]) {
    await button(name).click();
    await button("Yes").click();
    at.equal(await toldOf(tab).innerText(), line, `${name} says so`);
  }
  await button("Delete the group").click();
  await dialog.getByLabel("I want to delete this group and its library").check();
  await button("Delete for good").click();
  at.equal(await toldOf(tab).innerText(), line, "the deletion says so");
  await button("Cancel").click();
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
  at.equal(await toldOf(tab).innerText(), "", "with a connection the dialog no longer says so");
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
  "an owner no more": formerOwner,
  "a removed member": removed,
  "a deleted group": deleted,
  "without a connection": offline,
};

const waiting = names.filter((name) => given.only === "" || given.only.split(",").includes(name));
const passed = await stage.run(waiting, scenarios);
const said = `${browser}\n${passed.join("\n")}\n${measured.join("\n")}`;
if (given.out !== undefined) {
  writeFileSync(join(stage.out, "result.txt"), said);
}
console.log(said);
const shown = new Map<string, number>();
for (const { scenario, about, detail } of faults) {
  const count = (shown.get(scenario) ?? 0) + 1;
  shown.set(scenario, count);
  if (count <= 8) {
    console.log(`WRONG ${scenario}: ${about}\n  ${JSON.stringify(detail)?.slice(0, 1_500)}`);
  }
}
process.exit(faults.length === 0 ? 0 : 1);
