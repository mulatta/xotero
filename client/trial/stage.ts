import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { type Server as Api, call } from "../src/api/call.ts";
import {
  type Browser,
  browsersOf,
  type Context,
  killBrowser,
  lostClickIn,
  openBrowser,
  type Size,
  type Tab,
} from "./browser.ts";
import { type Limit, limits, until } from "./limits.ts";
import {
  addressOf,
  childrenOf,
  killTree,
  openServer,
  password,
  removeFolder,
  type Server,
} from "./place.ts";
import { buildClient, Site, Way } from "./site.ts";

const lanes = 3;
const dropped =
  /^Failed to load resource|favicon\.ico|Cross-Origin Request Blocked: .*CORS request did not succeed/;
const cut = /ERR_CONNECTION|NetworkError|service ?worker/i;
// Playwright's Firefox driver logs aborted loads of the scripts it injects.
const driver = /chrome:\/\/juggler\//;

export const options = {
  browser: { type: "string", default: "chromium" },
  only: { type: "string", multiple: true, default: [] as string[] },
  part: { type: "string", default: "1/1" },
  client: { type: "string" },
  pictures: { type: "string" },
  out: { type: "string" },
} as const;

interface Given {
  readonly browser: string;
  readonly only: readonly string[];
  readonly part: string;
  readonly client?: string | undefined;
  readonly pictures?: string | undefined;
  readonly out?: string | undefined;
}

interface Play {
  readonly name: string;
  readonly names: readonly string[];
  readonly sites?: number;
  readonly build?: (folder: string) => Promise<void>;
  readonly isOpen?: (tab: Tab) => Promise<void>;
  readonly prepare?: () => void;
  readonly isExpected?: (text: string) => boolean;
  readonly viewport?: Size;
  readonly launch?: Readonly<Record<string, unknown>>;
  readonly environment?: Record<string, string>;
}

interface Fault {
  readonly scenario: string;
  readonly about: string;
  readonly detail?: unknown;
}

export class Stage {
  readonly given: Given;
  readonly play: Play;
  readonly browser: Browser;
  readonly work: string;
  readonly out: string;
  readonly packaged: string;
  readonly server: Server;
  readonly faults: Fault[] = [];
  readonly passed: string[] = [];
  readonly #tls: { readonly key: Buffer; readonly cert: Buffer };

  private constructor(
    given: Given,
    play: Play,
    made: Pick<Stage, "browser" | "work" | "out" | "packaged" | "server">,
    tls: { readonly key: Buffer; readonly cert: Buffer },
  ) {
    this.given = given;
    this.play = play;
    this.browser = made.browser;
    this.work = made.work;
    this.out = made.out;
    this.packaged = made.packaged;
    this.server = made.server;
    this.#tls = tls;
  }

  static async open(given: Given, play: Play): Promise<Stage> {
    const browser = await openBrowser(given.browser);
    const work = mkdtempSync(join(tmpdir(), `${play.name}-`));
    const out = given.out ?? join(work, "out");
    mkdirSync(out, { recursive: true });
    const every = play.names.flatMap((_, n) =>
      Array.from({ length: play.sites ?? 1 }, (_, at) => siteOf(play, n, at)),
    );
    const tls = await certificate(work, every);
    const packaged = given.client ?? join(work, "packaged");
    if (given.client === undefined) {
      await (play.build ?? buildClient)(packaged);
    }
    const home = join(work, "server");
    mkdirSync(home);
    const XOTERO_UI_ORIGINS = every.map((one) => `https://${one}`).join(",");
    const environment = { XOTERO_UI_ORIGINS, ...play.environment };
    const server = await openServer({ home, logs: out, environment });
    return new Stage(given, play, { browser, work, out, packaged, server }, tls);
  }

  place(n: number, at: number): Place {
    const { play, server } = this;
    const way = new Way(addressOf(100 + n * (play.sites ?? 1) + at), server.origin);
    const addresses = { api: way.origin, bucket: server.bucket };
    return { way, site: new Site(siteOf(play, n, at), this.packaged, addresses, this.#tls) };
  }

  async launch(profile: string, options: object): Promise<Context> {
    const { browser, play } = this;
    const context = await browser.launch(profile, {
      ignoreHTTPSErrors: true,
      viewport: play.viewport ?? { width: 1280, height: 800 },
      args:
        browser.name === "chromium"
          ? ["--no-sandbox", "--ignore-certificate-errors", "--enable-precise-memory-info"]
          : [],
      ...play.launch,
      ...options,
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

  async groupsOf(user: string) {
    const { origin, token } = await this.programOf(user);
    return async (method: string, path: string, body?: object) => {
      const id = path.split("/")[1];
      const version =
        id && (await this.server.sql(`select version from groups where id = '${id}'`));
      const response = await fetch(`${origin}/v1/groups${path}`, {
        method,
        headers: {
          "Xotero-Client": "1",
          Authorization: `Bearer ${token}`,
          ...(body && { "Content-Type": "application/json" }),
          ...(version && { "If-Match": `"${version}"` }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        throw new Error(`${method} /v1/groups${path}: ${response.status} ${await response.text()}`);
      }
      return response.status === 201 ? await response.json() : null;
    };
  }

  async run<T extends Trial>(
    scenarios: Readonly<Record<string, ((at: T) => Promise<void>) | undefined>>,
    make: (name: string) => T,
  ): Promise<void> {
    const inPart = partOf(this.given);
    const waiting = this.play.names.filter(
      (name, n) => scenarios[name] && isAsked(this.given, name) && inPart(n),
    );
    const lane = async () => {
      for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
        const at = make(name);
        const from = Date.now();
        try {
          await this.server.addUser(at.user);
          await at.online();
          await scenarios[name]?.(at);
        } catch (failure) {
          at.holds(false, "the trial did its work", String(Object(failure).stack ?? failure));
          await at.photograph();
        } finally {
          await at.close();
        }
        const isRight = !this.faults.some(({ scenario }) => scenario === name);
        const took = Math.round((Date.now() - from) / 1000);
        this.passed.push(`${isRight ? "right" : "WRONG"} ${name}, ${took} s`);
      }
    };
    try {
      await Promise.all(Array.from({ length: lanes }, lane));
    } finally {
      await this.server.close();
      childrenOf(process.pid).forEach(killTree);
      await removeFolder(this.work);
    }
  }
}

export interface Place {
  readonly site: Site;
  readonly way: Way;
}

const siteOf = ({ sites = 1 }: Play, n: number, at: number) => addressOf(10 + n * sites + at, 8443);

export const isAsked = ({ only }: Given, name: string) =>
  only.length === 0 || only.some((part) => name.includes(part));

export function partOf({ part }: Pick<Given, "part">): (n: number) => boolean {
  const [one, of] = part.split("/").map(Number) as [number, number];
  if (!(Number.isInteger(one) && Number.isInteger(of) && one >= 1 && one <= of)) {
    throw new Error(`--part takes one part of several, such as 2/3, not ${part}`);
  }
  return (n) => n % of === one - 1;
}

async function certificate(folder: string, addresses: readonly string[]) {
  const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  const names = addresses.map((one) => `IP:${one.split(":")[0]}`).join(",");
  await promisify(execFile)("openssl", [
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
    ...["-subj", "/CN=trial", "-days", "2", "-addext", `subjectAltName=${names}`],
    ...["-keyout", key, "-out", cert],
  ]);
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

export function report(given: Given, stages: readonly Stage[], more: string[]): never {
  const { out, browser, only } = given;
  const said = [browser, ...stages.flatMap(({ passed }) => passed), ...more];
  console.log(said.join("\n"));
  if (out !== undefined) {
    writeFileSync(join(out, "result.txt"), said.join("\n"));
  }
  const names = stages.flatMap(({ play }) => play.names);
  const unknown = only.filter((part) => !names.some((name) => name.includes(part)));
  const faults = [
    ...stages.flatMap((stage) => stage.faults),
    ...unknown.map((part) => ({ scenario: part, about: "no scenario has this name", detail: "" })),
  ];
  const shown = new Map<string, number>();
  for (const { scenario, about, detail } of faults) {
    const count = (shown.get(scenario) ?? 0) + 1;
    shown.set(scenario, count);
    if (count <= 8) {
      console.log(`WRONG ${scenario}: ${about}\n  ${JSON.stringify(detail)?.slice(0, 1_500)}`);
    }
  }
  process.exit(faults.length === 0 ? 0 : 1);
}

export class Trial {
  readonly stage: Stage;
  readonly name: string;
  readonly n: number;
  readonly user: string;
  readonly places: readonly Place[];
  readonly devices: Device[] = [];
  readonly #expected = [dropped, driver];

  constructor(stage: Stage, name: string) {
    this.stage = stage;
    this.name = name;
    this.n = stage.play.names.indexOf(name);
    this.user = `user${this.n}`;
    this.places = Array.from({ length: stage.play.sites ?? 1 }, (_, at) => stage.place(this.n, at));
  }

  get site(): Site {
    return (this.places[0] as Place).site;
  }

  get way(): Way {
    return (this.places[0] as Place).way;
  }

  expects(more: RegExp): void {
    this.#expected.push(new RegExp(more.source, "i"));
  }

  isExpected(text: string): boolean {
    const { isExpected = (text: string) => cut.test(text) } = this.stage.play;
    return this.#expected.some((one) => one.test(text)) || isExpected(text);
  }

  holds(isRight: boolean, about: string, detail?: unknown): void {
    if (!isRight) {
      this.stage.faults.push({ scenario: this.name, about, detail });
    }
  }

  equal(found: unknown, wanted: unknown, about: string): void {
    const isRight = JSON.stringify(found) === JSON.stringify(wanted);
    this.holds(isRight, about, { found, wanted });
  }

  async becomes<T>(
    read: () => T | Promise<T>,
    isRight: (found: T) => boolean,
    about: string,
    limit: Limit = "page",
  ): Promise<void> {
    let found: T | undefined;
    await until(
      about,
      async () => {
        found = await read();
        return isRight(found);
      },
      limit,
    ).catch((failure) => this.holds(false, about, { found, failure: String(failure) }));
  }

  becomesEqual<T>(
    read: () => T | Promise<T>,
    wanted: T,
    about: string,
    limit?: Limit,
  ): Promise<void> {
    const isRight = (found: T) => JSON.stringify(found) === JSON.stringify(wanted);
    return this.becomes(read, isRight, about, limit);
  }

  async online(): Promise<void> {
    await Promise.all(this.places.flatMap(({ site, way }) => [site.start(), way.start()]));
  }

  offline(): void {
    for (const { site, way } of this.places) {
      site.stop();
      way.stop();
    }
  }

  async picture(tab: Tab, name: string): Promise<void> {
    const { given, browser, play } = this.stage;
    if (given.pictures === undefined) {
      return;
    }
    mkdirSync(given.pictures, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await tab.emulateMedia({ colorScheme });
      for (const [width, height] of [
        [1440, 900],
        [1024, 768],
      ] as const) {
        await tab.setViewportSize({ width, height });
        await sleep(700);
        const file = `${name}-${colorScheme}-${width}-${browser.name}.png`;
        await tab.screenshot({ path: join(given.pictures, file) });
      }
    }
    await tab.emulateMedia({ colorScheme: "light" });
    await tab.setViewportSize(play.viewport ?? { width: 1280, height: 800 });
    await sleep(300);
  }

  async photograph(): Promise<void> {
    for (const [n, device] of this.devices.entries()) {
      for (const [at, tab] of device.tabs().entries()) {
        const name = `${this.name} ${n} ${at}`.replaceAll(/\W+/g, "-");
        await tab.screenshot({ path: join(this.stage.out, `${name}.png`) }).catch(() => {});
      }
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.devices.map((device) => device.close().catch(() => {})));
    this.offline();
    const asked = this.places.flatMap(({ way }) => way.answers).join("\n");
    writeFileSync(join(this.stage.out, `${this.name.replaceAll(/\W+/g, "-")}.txt`), asked);
  }
}

export async function toLogin(tab: Tab): Promise<void> {
  await tab.getByRole("button", { name: /^Sign in/ }).click();
  await tab.waitForURL(/\/v1\/auth\/authorize\?/);
}

export async function logIn(
  tab: Tab,
  user: string,
  { remember = true, typed = password } = {},
): Promise<void> {
  await tab.getByLabel("Username").fill(user);
  await tab.getByLabel("Password").fill(typed);
  if (remember) {
    await tab.getByLabel("Remember this device").check();
  }
  await tab.getByRole("button", { name: "Sign in" }).click();
}

export class Device {
  readonly trial: Trial;
  readonly site: Site;
  readonly way: Way;
  readonly requests: string[] = [];
  blocked = /^$/;
  readonly profile: string;
  readonly #options: object;
  #context: Context | null = null;

  constructor(trial: Trial, options: object = {}) {
    const n = trial.devices.push(this) - 1;
    const { site, way } = trial.places[Math.min(n, trial.places.length - 1)] as Place;
    this.trial = trial;
    this.site = site;
    this.way = way;
    this.profile = join(trial.stage.work, `profile-${trial.n}-${n}`);
    this.#options = options;
  }

  get context(): Context {
    if (this.#context === null) {
      throw new Error("no browser runs");
    }
    return this.#context;
  }

  tabs(): Tab[] {
    return this.#context?.pages() ?? [];
  }

  async launch(more: object = {}): Promise<void> {
    this.#context = await this.trial.stage.launch(this.profile, { ...this.#options, ...more });
    this.#context.on("console", (said) => {
      const control = lostClickIn(said.text());
      this.trial.holds(control === undefined, "no click is lost", control);
    });
  }

  async newTab(path = "/"): Promise<Tab> {
    const tab = await this.context.newPage();
    const heard = (text: string) => {
      const isRight = this.trial.isExpected(text) || this.blocked.test(text);
      this.trial.holds(isRight, "a page has no error", text);
    };
    tab.on("pageerror", (error) => heard(`${error}\n${error.stack ?? ""}`));
    tab.on("console", (said) => said.type() === "error" && heard(said.text()));
    tab.on("request", (request) => this.requests.push(request.url()));
    await tab.goto(this.site.origin + path);
    return tab;
  }

  async signIn(tab: Tab, user: string, remember = true): Promise<void> {
    await toLogin(tab);
    await logIn(tab, user, { remember });
    await this.trial.stage.play.isOpen?.(tab);
  }

  processes(): number[] {
    return browsersOf(this.profile);
  }

  killBrowser(): void {
    killBrowser(this.profile);
    this.#context = null;
  }

  async closeBrowser(): Promise<void> {
    await this.#context?.close();
    this.#context = null;
  }

  async close(): Promise<void> {
    await this.closeBrowser().catch(() => {});
    await removeFolder(this.profile);
  }
}

export const say = (tab: Tab, isOnline: boolean) =>
  tab.evaluate((isOnline) => {
    window.isOffline = !isOnline;
    window.dispatchEvent(new Event(isOnline ? "online" : "offline"));
  }, isOnline);

export const askLibraries = async (tab: Tab) => {
  await say(tab, false);
  await say(tab, true);
};

export const synced = (tab: Tab) =>
  tab.getByText("Nothing waits for the server").waitFor({ timeout: limits.sync });
