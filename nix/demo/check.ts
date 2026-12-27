import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { call } from "../../client/src/api/call.ts";

interface Locator {
  click(): Promise<void>;
  fill(text: string): Promise<void>;
  check(): Promise<void>;
  count(): Promise<number>;
  waitFor(options?: { state: "hidden" | "visible" }): Promise<void>;
  evaluate<R>(work: (element: Element) => R): Promise<R>;
  first(): Locator;
  filter(options: { hasText: string | RegExp }): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): Locator;
  getByLabel(text: string, options?: { exact: boolean }): Locator;
  getByText(text: string | RegExp): Locator;
}
interface Tab extends Pick<Locator, "getByRole" | "getByLabel" | "getByText" | "locator"> {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  evaluate<R>(work: () => R): Promise<Awaited<R>>;
  screenshot(options: { path: string }): Promise<unknown>;
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  readonly keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> };
}
interface Context {
  newPage(): Promise<Tab>;
  addInitScript(script: () => void): Promise<void>;
  setDefaultTimeout(ms: number): void;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}
interface Account {
  readonly username: string;
  readonly password: string;
}
interface Told {
  readonly address: string;
  readonly reader: Account;
  readonly colleague: Account;
}

const PATIENCE = 60_000;
const browsers = ["chromium", "firefox"] as const;
type Browser = (typeof browsers)[number];

const { values: given } = parseArgs({ options: { pictures: { type: "string" } } });
const driver = process.env["PLAYWRIGHT_DRIVER"];
if (driver === undefined) {
  throw new Error("PLAYWRIGHT_DRIVER is not set");
}
const { default: launchers }: { default: Record<Browser, Launcher> } = await import(
  join(driver, "index.mjs")
);
const work = mkdtempSync(join(tmpdir(), "demo-check-"));
const state = join(work, "state");
const folder = join(state, "xotero-demo");

function holds(isRight: boolean, about: string): void {
  if (!isRight) {
    throw new Error(`does not hold: ${about}`);
  }
  console.log(`right: ${about}`);
}

async function until(what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + PATIENCE; !(await isSo()); await sleep(50)) {
    if (Date.now() > end) {
      throw new Error(`${what} did not happen in ${PATIENCE / 1000} seconds`);
    }
  }
}

function running(): string[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const place = readlinkSync(`/proc/${pid}/cwd`);
        const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
        return place.startsWith(folder) ? [`${pid} ${command}`] : [];
      } catch {
        return [];
      }
    });
}

const socketFolders = () => readdirSync("/tmp").filter((name) => name.startsWith("xotero-demo-"));

class Demo {
  readonly #child: ChildProcess;
  readonly #ended: Promise<unknown[]>;
  text = "";

  constructor(...args: string[]) {
    this.#child = spawn("xotero-demo", args, {
      detached: true,
      env: { ...process.env, XDG_STATE_HOME: state },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#ended = once(this.#child, "close");
    process.once("exit", () => this.#child.kill("SIGINT"));
    for (const stream of [this.#child.stdout, this.#child.stderr]) {
      stream?.on("data", (part) => {
        this.text += part;
      });
    }
  }

  async told(): Promise<Told> {
    await until("the start of the demo", () => {
      if (this.#child.exitCode !== null) {
        throw new Error(`the demo ended:\n${this.text}`);
      }
      return this.text.includes("Ctrl-C ends the demo.");
    });
    const [address = ""] = /http:\S+/.exec(this.text) ?? [];
    const accounts = [...this.text.matchAll(/Username +(\S+)\n +Password +(\S+)/g)].map(
      ([, username = "", password = ""]): Account => ({ username, password }),
    );
    const [reader, colleague] = accounts;
    if (reader === undefined || colleague === undefined) {
      throw new Error(`the demo printed no two accounts:\n${this.text}`);
    }
    return { address, reader, colleague };
  }

  async end(): Promise<number | null> {
    await this.#ended;
    return this.#child.exitCode;
  }

  // A terminal sends the signal of Ctrl-C to the whole group.
  signal(signal: "SIGINT" | "SIGKILL"): void {
    process.kill(signal === "SIGINT" ? -(this.#child.pid ?? 0) : (this.#child.pid ?? 0), signal);
  }
}

const gridOf = (tab: Tab) => tab.getByRole("grid");
const paneOf = (tab: Tab) => tab.getByRole("complementary", { name: "The selected entry" });
const lineOf = (tab: Tab, title: string) =>
  tab.locator("tr[data-record]").filter({ hasText: title }).first();
const synced = (tab: Tab) => tab.getByText("Nothing waits for the server").waitFor();

class Person {
  readonly #name: string;
  readonly #context: Context;
  readonly tab: Tab;
  readonly errors: string[] = [];

  private constructor(name: string, context: Context, tab: Tab) {
    this.#name = name;
    this.#context = context;
    this.tab = tab;
    tab.on("pageerror", (error) => this.errors.push(String(error.stack)));
    tab.on("console", (said) => said.type() === "error" && this.errors.push(said.text()));
  }

  static async signIn(
    browser: Browser,
    { address }: Told,
    { username, password }: Account,
  ): Promise<Person> {
    const name = `${username}-${browser}`;
    const context = await launchers[browser].launchPersistentContext(join(work, name), {
      headless: true,
      viewport: { width: 1280, height: 800 },
      args: browser === "chromium" ? ["--no-sandbox"] : [],
    });
    context.setDefaultTimeout(PATIENCE);
    // Chromium calls itself offline in the sandbox of Nix, which has the loopback only.
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { get: () => true });
    });
    const person = new Person(name, context, await context.newPage());
    const { tab } = person;
    await tab.goto(address);
    await tab.getByRole("button", { name: "Sign in" }).click();
    await tab.getByLabel("Username").fill(username);
    await tab.getByLabel("Password").fill(password);
    await tab.getByLabel("Remember this device").check();
    await person.picture("login");
    await tab.getByRole("button", { name: "Sign in" }).click();
    await gridOf(tab).waitFor();
    await synced(tab);
    return person;
  }

  async picture(name: string): Promise<void> {
    if (given.pictures !== undefined) {
      mkdirSync(given.pictures, { recursive: true });
      await sleep(500);
      await this.tab.screenshot({ path: join(given.pictures, `${this.#name}-${name}.png`) });
    }
  }

  close(): Promise<void> {
    return this.#context.close();
  }
}

async function readThePaper(person: Person): Promise<void> {
  const { tab } = person;
  await tab.getByLabel("Search all fields, tags, notes and file names").fill("slow tides in");
  await lineOf(tab, "Seven gauges, one winter").waitFor({ state: "hidden" });
  await lineOf(tab, "Slow tides in a closed lake").click();
  await person.picture("item");
  await paneOf(tab).getByRole("button", { name: "Open Slow tides.pdf" }).click();
  await tab.locator('.page[data-page="0"] canvas').first().waitFor();
  const marks = tab.locator(".reader-list li[data-row]");
  await until("the six annotations of the PDF", async () => (await marks.count()) === 6);
  await person.picture("pdf");
  await tab.getByRole("button", { name: "Close the file" }).click();
  await paneOf(tab).locator("[data-child]").filter({ hasText: "What to keep" }).click();
  await until("the image in the note", () =>
    tab.evaluate(() => {
      const image = document.querySelector<HTMLImageElement>(".pane .note-text img.note-picture");
      return image?.complete === true && image.naturalWidth === 480;
    }),
  );
  await person.picture("note");
}

const titleOf = (browser: Browser) => `Written in ${browser}`;

async function writeABook({ tab }: Person, title: string): Promise<void> {
  await tab.getByLabel("Search all fields, tags, notes and file names").fill("");
  await tab.getByRole("button", { name: "New item or file", exact: true }).click();
  await tab.getByRole("menuitem", { name: "Book", exact: true }).click();
  const field = paneOf(tab).getByLabel("Title", { exact: true });
  await until("a new item with the focus in its title", () =>
    field.evaluate((element) => element === document.activeElement).catch(() => false),
  );
  await tab.keyboard.type(title);
  await tab.keyboard.press("Tab");
  await lineOf(tab, title).waitFor();
  await synced(tab);
}

const startsOffline = ({ tab }: Person) =>
  until("a client that is ready to start offline", () =>
    tab.evaluate(async () => {
      const found = await navigator.serviceWorker.getRegistration();
      return found?.active?.state === "activated";
    }),
  );

async function converts(address: string, { username, password }: Account): Promise<boolean> {
  const { api: origin } = (await (await fetch(`${address}/config.json`)).json()) as { api: string };
  const body = { username, password, remember: false };
  const login = await call({ origin, token: null }, "login", { body });
  const token = login.ok ? login.answer.accessToken : null;
  const reference = "@book{lamp, title = {A lamp for the gauge}, year = {2020}}";
  const found = await call({ origin, token }, "convert", { body: reference });
  return found.ok && found.answer.items[0]?.values.title === "A lamp for the gauge";
}

const first = new Demo();
await until("the start of the services", () => running().length > 5);
first.signal("SIGINT");
holds((await first.end()) === 0, "Ctrl-C ends a demo that is still making its data");
holds(running().length === 0, "nothing of it is left running");

const other = createServer().listen(8481, "127.0.0.1");
await once(other, "listening");
const refused = new Demo();
holds((await refused.end()) === 1, "a demo whose port is taken does not start");
holds(/Port 8481 .* is taken/.test(refused.text), "it names the port");
other.close();

const before = socketFolders();
const demo = new Demo();
const told = await demo.told();
const strange = await fetch(`${told.address}//`);
holds(strange.status === 404, "an address without a file gets 404");
const people = await Promise.all(
  browsers.map((browser) => Person.signIn(browser, told, told.reader)),
);
console.log("right: the printed account signs in");
for (const [at, person] of people.entries()) {
  const browser = browsers[at] ?? "chromium";
  await person.picture("library");
  await readThePaper(person);
  await writeABook(person, titleOf(browser));
  await startsOffline(person);
  holds(true, `${browser} finds an item, opens its PDF and its note, and adds a book`);
}
const colleague = await Person.signIn("chromium", told, told.colleague);
await colleague.tab.getByText("Gauge readers").first().click();
await lineOf(colleague.tab, "Slow tides in a closed lake").waitFor();
await colleague.picture("group");
holds(true, "the second account sees the group");
holds(await converts(told.address, told.reader), "a reference file becomes an item");
for (const { errors } of [...people, colleague]) {
  const faults = errors.filter((error) => !error.includes("/favicon.ico"));
  holds(faults.length === 0, `a page has no error${faults.map((fault) => `\n${fault}`).join("")}`);
}
await colleague.close();

const services = running();
holds(services.length > 5, "the check sees the processes of the demo");
demo.signal("SIGINT");
holds((await demo.end()) === 0, "Ctrl-C ends the demo");
holds(running().length === 0, "nothing of it is left running");
holds(demo.text.includes(`Its data stays in ${folder}`), "it says where the data is");
holds(
  socketFolders().every((name) => before.includes(name)),
  "it leaves no folder of sockets",
);
for (const { tab } of people) {
  await tab.reload();
  await lineOf(tab, "Slow tides in a closed lake").waitFor();
}
holds(true, "both browsers show the library without the demo");

const again = new Demo();
const toldAgain = await again.told();
holds(JSON.stringify(toldAgain) === JSON.stringify(told), "a second start has the same accounts");
for (const { tab } of people) {
  await tab.reload();
  for (const browser of browsers) {
    await lineOf(tab, titleOf(browser)).waitFor();
  }
  await synced(tab);
}
holds(true, "a second start has the books of the first one, and both browsers go on");
again.signal("SIGKILL");
await again.end();
await until("the end of every process after a kill", () => running().length === 0);
holds(existsSync(folder), "a killed demo leaves its data and no process");
await Promise.all(people.map((person) => person.close()));
process.exit(0);
