import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { call, type Server as Api } from "../src/api/call.ts";
import type {
  Command,
  CommandId,
  Commands,
  Epoch,
  LibraryId,
  RecordId,
} from "../src/api/generated.ts";
import { addressOf, childrenOf, killTree, openServer, type Server } from "./place.ts";
import { buildClient, Site, Way } from "./site.ts";

export interface Named {
  readonly name?: string | RegExp;
  readonly exact?: boolean;
}
export interface Upload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}
export interface Locator {
  click(options?: { button?: "right"; modifiers?: string[] }): Promise<void>;
  dblclick(): Promise<void>;
  hover(): Promise<void>;
  focus(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  check(): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  setInputFiles(files: readonly Upload[]): Promise<void>;
  dragTo(target: Locator): Promise<void>;
  waitFor(options?: {
    state?: "visible" | "hidden" | "attached" | "detached";
    timeout?: number;
  }): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  allInnerTexts(): Promise<string[]>;
  evaluate<R, A = undefined>(work: (element: HTMLElement, given: A) => R, given?: A): Promise<R>;
  first(): Locator;
  nth(n: number): Locator;
  filter(options: { hasText: string | RegExp }): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: Named): Locator;
  getByLabel(text: string | RegExp, options?: Named): Locator;
  getByText(text: string | RegExp, options?: Named): Locator;
}
export interface Download {
  suggestedFilename(): string;
  path(): Promise<string>;
}
interface Chooser {
  setFiles(files: readonly Upload[]): Promise<void>;
}
export interface Tab extends Pick<Locator, "getByRole" | "getByLabel" | "getByText" | "locator"> {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  evaluate<R, A = undefined>(work: (given: A) => R, given?: A): Promise<Awaited<R>>;
  waitForURL(url: RegExp): Promise<void>;
  waitForEvent(event: "download"): Promise<Download>;
  waitForEvent(event: "popup"): Promise<Tab>;
  url(): string;
  screenshot(options: { path: string }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;
  on(event: "filechooser", heard: (chooser: Chooser) => void): void;
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  on(event: "request", heard: (request: { url(): string }) => void): void;
  on(
    event: "dialog",
    heard: (dialog: { message(): string; dismiss(): Promise<void> }) => void,
  ): void;
  readonly keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  readonly mouse: {
    move(x: number, y: number, options?: { steps: number }): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
  context(): Context;
  close(): Promise<void>;
}
interface Session {
  send(method: string, given: object): Promise<unknown>;
}
interface Context {
  newPage(): Promise<Tab>;
  newCDPSession(tab: Tab): Promise<Session>;
  addInitScript(script: () => void): Promise<void>;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}

declare global {
  interface Window {
    isOffline?: boolean;
  }
}

export const patience = 30_000;
export const password = "correct horse battery";
const expected =
  /^Failed to load resource|favicon\.ico|Cross-Origin Request Blocked: .*CORS request did not succeed|ERR_CONNECTION|NetworkError|service worker|ServiceWorker/i;

export const options = {
  browser: { type: "string", default: "chromium" },
  only: { type: "string", default: "" },
  client: { type: "string" },
  pictures: { type: "string" },
  out: { type: "string" },
} as const;

interface Given {
  readonly browser: string;
  readonly client?: string | undefined;
  readonly pictures?: string | undefined;
  readonly out?: string | undefined;
}

interface Play {
  readonly names: readonly string[];
  readonly devices: number;
  readonly prepare?: () => void;
  readonly hasClipboard?: boolean;
  readonly environment?: Record<string, string>;
}

export async function until(
  what: string,
  holds: () => Promise<boolean>,
  ms = patience,
): Promise<void> {
  const ends = Date.now() + ms;
  while (!(await holds())) {
    if (Date.now() > ends) {
      throw new Error(`${what} did not happen in ${ms / 1000} seconds`);
    }
    await sleep(50);
  }
}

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

export class Stage {
  readonly browser: "chromium" | "firefox";
  readonly work: string;
  readonly out: string;
  readonly server: Server;
  readonly faults: { scenario: string; about: string; detail?: unknown }[] = [];
  readonly pictures: string | undefined;
  readonly play: Play;
  readonly #launcher: Launcher;
  readonly #packaged: string;
  readonly #tls: { readonly key: Buffer; readonly cert: Buffer };

  private constructor(
    given: Given,
    play: Play,
    made: Pick<Stage, "browser" | "work" | "out" | "server"> & {
      readonly launcher: Launcher;
      readonly packaged: string;
      readonly tls: { readonly key: Buffer; readonly cert: Buffer };
    },
  ) {
    this.browser = made.browser;
    this.work = made.work;
    this.out = made.out;
    this.server = made.server;
    this.pictures = given.pictures;
    this.play = play;
    this.#launcher = made.launcher;
    this.#packaged = made.packaged;
    this.#tls = made.tls;
  }

  static async open(prefix: string, given: Given, play: Play): Promise<Stage> {
    const browser = given.browser === "firefox" ? "firefox" : "chromium";
    const driver = process.env["PLAYWRIGHT_DRIVER"];
    if (driver === undefined) {
      throw new Error("PLAYWRIGHT_DRIVER is not set");
    }
    const { default: playwright }: { default: Record<typeof browser, Launcher> } = await import(
      join(driver, "index.mjs")
    );
    const work = mkdtempSync(join(tmpdir(), `${prefix}-`));
    const out = given.out ?? join(work, "out");
    mkdirSync(out, { recursive: true });
    const every = play.names.flatMap((_, n) =>
      Array.from({ length: play.devices }, (_, at) => siteOf(play, n, at)),
    );
    const [key, cert] = [join(work, "key.pem"), join(work, "cert.pem")];
    await promisify(execFile)("openssl", [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
      ...["-subj", "/CN=trial", "-days", "2"],
      ...["-addext", `subjectAltName=${every.map((one) => `IP:${one.split(":")[0]}`).join(",")}`],
      ...["-keyout", key, "-out", cert],
    ]);
    const tls = { key: readFileSync(key), cert: readFileSync(cert) };
    const packaged = given.client ?? join(work, "packaged");
    if (given.client === undefined) {
      await buildClient(packaged);
    }
    const home = join(work, "server");
    mkdirSync(home);
    const server = await openServer({
      home,
      logs: out,
      uiOrigins: every.map((one) => `https://${one}`).join(","),
      environment: play.environment ?? {},
    });
    const launcher = playwright[browser];
    return new Stage(given, play, { browser, work, out, server, launcher, packaged, tls });
  }

  site(address: string, way: Way): Site {
    const addresses = { api: way.origin, bucket: this.server.bucket };
    return new Site(address, this.#packaged, addresses, this.#tls);
  }

  async launch(profile: string): Promise<Context> {
    const { browser, play } = this;
    const context = await this.#launcher.launchPersistentContext(profile, {
      headless: true,
      ignoreHTTPSErrors: true,
      acceptDownloads: true,
      viewport: { width: 1280, height: 800 },
      args: browser === "chromium" ? ["--no-sandbox", "--ignore-certificate-errors"] : [],
      ...(browser === "chromium" && play.hasClipboard === true
        ? { permissions: ["clipboard-read", "clipboard-write"] }
        : {}),
    });
    // Chromium calls itself offline in the sandbox of Nix, which has the loopback only.
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { get: () => window.isOffline !== true });
    });
    if (play.prepare !== undefined) {
      await context.addInitScript(play.prepare);
    }
    return context;
  }

  readonly programOf = async (user: string): Promise<Api> => {
    const { origin } = this.server;
    const body = { username: user, password, remember: false };
    const login = await call({ origin, token: null }, "login", { body });
    if (!login.ok) {
      throw new Error(`the login of a program: ${JSON.stringify(login.failure)}`);
    }
    return { origin, token: login.answer.accessToken };
  };

  readonly program = async (
    user: string,
    kind: "personal" | "group" = "personal",
  ): Promise<Program> => {
    const to = await this.programOf(user);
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
  };

  readonly group = async (
    owner: string,
    member: string,
    rules: { libraryEditing: string; fileEditing: string },
  ): Promise<void> => {
    const { origin, token } = await this.programOf(owner);
    const ask = (method: string, path: string, body: object, more = {}) =>
      fetch(origin + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Xotero-Client": "1",
          ...more,
        },
        body: JSON.stringify(body),
      });
    const groupID = crypto.randomUUID();
    const made = await ask("POST", "/v1/groups", { groupID, name: "Group of the trial", ...rules });
    if (!made.ok) {
      throw new Error(`the group was not made: ${made.status} ${await made.text()}`);
    }
    const id = await this.server.sql(`select id from users where username = '${member}'`);
    const path = `/v1/groups/${groupID}/members/${id}`;
    const added = await ask("PUT", path, { role: "member" }, { "If-Match": '"1"' });
    if (!added.ok) {
      throw new Error(`the member was not added: ${added.status} ${await added.text()}`);
    }
  };

  async run(
    waiting: string[],
    scenarios: Readonly<Record<string, ((at: Trial) => Promise<void>) | undefined>>,
  ): Promise<string[]> {
    const passed: string[] = [];
    const one = async () => {
      for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
        const scenario = scenarios[name];
        if (scenario === undefined) {
          continue;
        }
        const at = new Trial(this, name);
        const from = Date.now();
        try {
          await this.server.addUser(at.user, password);
          await scenario(at);
        } catch (failure) {
          at.holds(false, "the trial did its work", String(Object(failure).stack ?? failure));
          for (const [n, device] of at.devices.entries()) {
            await device.photograph(`${name} ${n}`).catch(() => {});
          }
        } finally {
          await Promise.all(at.devices.map((device) => device.close()));
        }
        const isRight = !this.faults.some(({ scenario: of }) => of === name);
        const took = Math.round((Date.now() - from) / 1000);
        passed.push(`${isRight ? "right" : "WRONG"} ${name}, ${took} s`);
      }
    };
    try {
      await Promise.all([one(), one(), one()]);
    } finally {
      await this.server.close();
      childrenOf(process.pid).forEach(killTree);
      await rm(this.work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    return passed;
  }
}

const siteOf = ({ devices }: Play, n: number, device: number) =>
  addressOf(10 + n * devices + device, 8443);

export class Device {
  readonly way: Way;
  readonly requests: string[] = [];
  blocked = /^$/;
  readonly #stage: Stage;
  readonly #site: Site;
  readonly #profile: string;
  readonly #trial: Trial;
  #context: Context | null = null;
  #tab: Tab | null = null;

  constructor(stage: Stage, trial: Trial, n: number, device: number) {
    this.#stage = stage;
    this.#trial = trial;
    this.#profile = join(stage.work, `profile-${n}-${device}`);
    const { devices } = stage.play;
    this.way = new Way(addressOf(100 + n * devices + device), stage.server.origin);
    this.#site = stage.site(siteOf(stage.play, n, device), this.way);
  }

  get origin(): string {
    return this.#site.origin;
  }

  async #start(): Promise<Tab> {
    this.#context = await this.#stage.launch(this.#profile);
    const tab = await this.#context.newPage();
    this.#tab = tab;
    const heard = (text: string) => {
      this.#trial.holds(
        expected.test(text) || this.blocked.test(text),
        "a page has no error",
        text,
      );
    };
    tab.on("pageerror", (error) => heard(String(error.stack ?? error)));
    tab.on("console", (said) => said.type() === "error" && heard(said.text()));
    tab.on("request", (request) => this.requests.push(request.url()));
    await tab.goto(this.#site.origin);
    return tab;
  }

  async again(): Promise<Tab> {
    const tab = await this.#start();
    await gridOf(tab).waitFor({ timeout: patience });
    return tab;
  }

  killBrowser(): void {
    const own = childrenOf(process.pid).filter((pid) =>
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(this.#profile),
    );
    this.#context = null;
    own.forEach(killTree);
  }

  async open(user: string): Promise<Tab> {
    await Promise.all([this.#site.start(), this.way.start()]);
    const tab = await this.#start();
    await tab.getByRole("button", { name: "Sign in" }).click();
    await tab.waitForURL(/\/v1\/auth\/authorize\?/);
    await tab.getByLabel("Username").fill(user);
    await tab.getByLabel("Password").fill(password);
    await tab.getByLabel("Remember this device").check();
    await tab.getByRole("button", { name: "Log in" }).click();
    await gridOf(tab).waitFor({ timeout: patience });
    return tab;
  }

  async connect(tab: Tab, isOnline: boolean): Promise<void> {
    if (isOnline) {
      await this.way.start();
    } else {
      this.way.stop();
    }
    await tab.evaluate((isOnline) => {
      window.isOffline = !isOnline;
      window.dispatchEvent(new Event(isOnline ? "online" : "offline"));
    }, isOnline);
  }

  async photograph(name: string): Promise<void> {
    const path = join(this.#stage.out, `${name.replaceAll(/\W+/g, "-")}.png`);
    await this.#tab?.screenshot({ path });
  }

  async close(): Promise<void> {
    await this.#context?.close().catch(() => {});
    this.way.stop();
    this.#site.stop();
  }
}

export class Trial {
  readonly name: string;
  readonly user: string;
  readonly devices: readonly Device[];
  readonly #stage: Stage;

  constructor(stage: Stage, name: string) {
    const n = stage.play.names.indexOf(name);
    this.#stage = stage;
    this.name = name;
    this.user = `user${n}`;
    const { devices } = stage.play;
    this.devices = Array.from({ length: devices }, (_, at) => new Device(stage, this, n, at));
  }

  device(n: number): Device {
    return this.devices[n] as Device;
  }

  holds(isRight: boolean, about: string, detail?: unknown): void {
    if (!isRight) {
      this.#stage.faults.push({ scenario: this.name, about, detail });
    }
  }

  equal(found: unknown, wanted: unknown, about: string): void {
    const isRight = JSON.stringify(found) === JSON.stringify(wanted);
    this.holds(isRight, about, { found, wanted });
  }

  async focused(tab: Tab, about: string): Promise<void> {
    await sleep(50);
    const lost = await tab.evaluate(
      () => document.activeElement === null || document.activeElement === document.body,
    );
    this.holds(!lost, "the focus is somewhere", about);
  }

  async named(tab: Tab, about: string): Promise<void> {
    const nameless = await tab.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(
          "button, input, select, textarea, a[href], [role=tree], [role=treeitem], [role=grid], [role=menu], dialog, .pane",
        ),
      ]
        .filter((element) => {
          const labels = (element.getAttribute("aria-labelledby") ?? "")
            .split(" ")
            .map((id) => document.getElementById(id)?.textContent ?? "");
          const own = "labels" in element ? [...((element as HTMLInputElement).labels ?? [])] : [];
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
    this.equal(nameless, [], `each control has a name: ${about}`);
  }

  async picture(tab: Tab, name: string): Promise<void> {
    const { pictures, browser } = this.#stage;
    if (pictures === undefined) {
      return;
    }
    mkdirSync(pictures, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await tab.emulateMedia({ colorScheme });
      for (const [width, height] of [
        [1440, 900],
        [1024, 768],
      ] as const) {
        await tab.setViewportSize({ width, height });
        await sleep(150);
        const file = `${name}-${colorScheme}-${width}-${browser}.png`;
        await tab.screenshot({ path: join(pictures, file) });
      }
    }
    await tab.setViewportSize({ width: 1280, height: 800 });
  }
}

export const gridOf = (tab: Tab) => tab.getByRole("grid");
export const paneOf = (tab: Tab) => tab.getByRole("complementary", { name: "The selected entry" });
export const linesOf = (tab: Tab) => tab.locator("tr[data-record]");
export const lineOf = (tab: Tab, title: string) => linesOf(tab).filter({ hasText: title }).first();
export const press = (tab: Tab, name: string | RegExp) =>
  tab.getByRole("button", { name, exact: true }).click();
export const choose = (tab: Tab, name: string) =>
  tab.getByRole("menuitem", { name, exact: true }).click();

export async function synced(tab: Tab): Promise<void> {
  await tab.getByText("Nothing waits for the server").waitFor({ timeout: 60_000 });
}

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
