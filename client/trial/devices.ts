import { call } from "../src/api/call.ts";
import type {
  Command,
  CommandId,
  Commands,
  Epoch,
  LibraryId,
  RecordId,
} from "../src/api/generated.ts";
import type { Locator, Tab } from "./browser.ts";
import { limits, until } from "./limits.ts";
import { Device, type Stage, say, Trial } from "./stage.ts";

export const newId = <Id extends RecordId | CommandId>(): Id => {
  const time = Date.now().toString(16).padStart(12, "0");
  const rest = crypto.randomUUID().slice(14).replace(/^./, "7");
  return `${time.slice(0, 8)}-${time.slice(8)}-${rest}` as Id;
};

export type Sent = { [T in keyof Commands]: { type: T } & Commands[T] }[keyof Commands];

export interface Program {
  readonly library: LibraryId;
  send(...commands: Sent[]): Promise<void>;
}

export async function programIn(
  stage: Stage,
  user: string,
  kind: "personal" | "group" = "personal",
): Promise<Program> {
  const to = await stage.programOf(user);
  const listed = await call(to, "libraries", {});
  const found = listed.ok ? listed.answer.libraries.find((one) => one.kind === kind) : undefined;
  if (!listed.ok || found === undefined) {
    throw new Error(`the account ${user} has no ${kind} library`);
  }
  const { epoch }: { epoch: Epoch } = listed.answer;
  return {
    library: found.id,
    send: async (...commands) => {
      for (let from = 0; from < commands.length; from += 100) {
        const some = commands
          .slice(from, from + 100)
          .map((command) => ({ ...command, id: newId<CommandId>() }) as Command);
        const params = { library: found.id };
        const sent = await call(to, "commands", { params, body: { epoch, commands: some } });
        if (!sent.ok || sent.answer.outcomes.some(({ result }) => result !== "applied")) {
          throw new Error(`the program changed nothing: ${JSON.stringify(sent).slice(0, 500)}`);
        }
      }
    },
  };
}

export async function groupIn(
  stage: Stage,
  owner: string,
  member: string,
  rules: { libraryEditing: string; fileEditing: string },
): Promise<string> {
  const groups = await stage.groupsOf(owner);
  const groupID = crypto.randomUUID();
  await groups("POST", "", { groupID, name: "Group of the trial", ...rules });
  const id = await stage.server.sql(`select id from users where username = '${member}'`);
  await groups("PUT", `/${groupID}/members/${id}`, { role: "member" });
  return groupID;
}

export class ScreenDevice extends Device {
  async open(user: string): Promise<Tab> {
    await this.launch();
    const tab = await this.newTab();
    await this.signIn(tab, user);
    return tab;
  }

  async again(): Promise<Tab> {
    await this.launch();
    const tab = await this.newTab();
    await isOpen(tab);
    return tab;
  }

  async connect(tab: Tab, isOnline: boolean): Promise<void> {
    if (isOnline) {
      await this.way.start();
    } else {
      this.way.stop();
    }
    await say(tab, isOnline);
  }
}

export class ScreenTrial extends Trial {
  override readonly devices: ScreenDevice[] = [];

  constructor(stage: Stage, name: string) {
    super(stage, name);
    this.places.forEach(() => new ScreenDevice(this));
  }

  device(n: number): ScreenDevice {
    return this.devices[n] as ScreenDevice;
  }

  focused(tab: Tab, about: string): Promise<void> {
    const isSomewhere = () =>
      tab.evaluate(
        () => document.activeElement !== null && document.activeElement !== document.body,
      );
    return this.becomes(isSomewhere, (is) => is, `the focus is somewhere, ${about}`);
  }

  named(tab: Tab, about: string): Promise<void> {
    const nameless = () =>
      tab.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            "button, input, select, textarea, a[href], [role=tree], [role=treeitem], [role=grid], [role=menu], dialog, .pane",
          ),
        ]
          .filter((element) => {
            const labels = (element.getAttribute("aria-labelledby") ?? "")
              .split(" ")
              .map((id) => document.getElementById(id)?.textContent ?? "");
            const own =
              "labels" in element ? [...((element as HTMLInputElement).labels ?? [])] : [];
            const texts = [
              element.getAttribute("aria-label") ?? "",
              ...labels,
              ...own.map(({ textContent }) => textContent ?? ""),
              element.matches("button, a") ? (element.textContent ?? "") : "",
            ];
            return texts.join("").trim() === "" && element.closest("[hidden]") === null;
          })
          .map(({ outerHTML }) => outerHTML.slice(0, 200)),
      );
    return this.becomesEqual(nameless, [], `each control has a name: ${about}`);
  }
}

export const mayHoldSaves = (device: Device): Promise<void> =>
  device.context.addInitScript(() => {
    const { postMessage } = BroadcastChannel.prototype;
    BroadcastChannel.prototype.postMessage = function (message) {
      const isSave = message.is === "asked" && message.ask.do === "edit";
      if (!isSave || !("holdsSaves" in window)) {
        postMessage.call(this, message);
      }
    };
  });

export const onScreen = async (shown: Locator): Promise<boolean> =>
  (await shown.count()) > 0 &&
  shown.evaluate((element) => element.checkVisibility({ opacityProperty: true }));

export const gridOf = (tab: Tab) => tab.getByRole("grid");
export const isOpen = (tab: Tab) => gridOf(tab).waitFor({ timeout: limits.sync });
export const paneOf = (tab: Tab) => tab.getByRole("complementary", { name: "The selected entry" });
export const linesOf = (tab: Tab) => tab.locator("tr[data-record]");
export const lineOf = (tab: Tab, title: string) => linesOf(tab).filter({ hasText: title }).first();
export const press = (tab: Tab, name: string | RegExp) =>
  tab.getByRole("button", { name, exact: true }).click();
export const choose = (tab: Tab, name: string) =>
  tab.getByRole("menuitem", { name, exact: true }).click();

export const bytesOn = (tab: Tab) =>
  tab.evaluate(async () => {
    const found: string[] = [];
    const walk = async (folder: FileSystemDirectoryHandle, path: string): Promise<void> => {
      for await (const [name, entry] of folder.entries()) {
        if (entry.kind === "directory") {
          await walk(entry, `${path}/${name}`);
        } else if (/\/files$/.test(path)) {
          found.push(name);
        }
      }
    };
    await walk(await navigator.storage.getDirectory(), "");
    return found.length;
  });

export async function select(tab: Tab, title: string): Promise<void> {
  await lineOf(tab, title).click();
  await paneOf(tab).locator(".pane-body").waitFor();
  await until(`the entry ${title} beside the list`, async () => {
    const label = paneOf(tab).getByLabel("Title", { exact: true });
    return (await label.count()) > 0 && (await label.first().inputValue()) === title;
  });
}

export async function write(tab: Tab, label: string, value: string): Promise<void> {
  const field = paneOf(tab).getByLabel(label, { exact: true }).first();
  await field.fill(value);
  await field.press("Tab");
}

export async function create(
  tab: Tab,
  type: string,
  title: string,
  pressed: (tab: Tab, name: string) => Promise<void> = press,
): Promise<void> {
  await pressed(tab, "New item or file");
  await choose(tab, type);
  const field = paneOf(tab).getByLabel("Title", { exact: true });
  await until("a new item with the focus in its title", () =>
    field.evaluate((element) => element === document.activeElement).catch(() => false),
  );
  await tab.keyboard.type(title);
  await tab.keyboard.press("Tab");
  await lineOf(tab, title).waitFor();
}
