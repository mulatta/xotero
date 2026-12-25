import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import type { Plugin } from "vite";
import { call, type Server } from "../src/api/call.ts";
import type { Command, LibraryId, RecordId } from "../src/api/generated.ts";
import { nextEdits } from "../test/migrations/next.ts";
import { addressOf, childrenOf, killTree, openServer } from "./place.ts";
import { closeServer, listen, originOf } from "./proxy.ts";
import { update } from "./restore.ts";
import { buildClient, Site, Way } from "./site.ts";
import type { Screen } from "./test-screen.tsx";

interface Locator {
  click(): Promise<void>;
  check(): Promise<void>;
  fill(value: string): Promise<void>;
  waitFor(options?: { state?: "visible" | "hidden"; timeout?: number }): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
}
interface Tab {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  evaluate<R, A = undefined>(work: (given: A) => R, given?: A): Promise<Awaited<R>>;
  waitForFunction(work: () => boolean): Promise<unknown>;
  waitForURL(url: RegExp | string): Promise<void>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByLabel(text: string | RegExp): Locator;
  getByText(text: string | RegExp): Locator;
  url(): string;
  addInitScript(script: () => void): Promise<void>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  on(event: "dialog", heard: (dialog: { accept(): Promise<void> }) => void): void;
  readonly keyboard: { press(key: string): Promise<void> };
  close(): Promise<void>;
}
interface Session {
  send(method: string, given: object): Promise<unknown>;
}
interface Context {
  newPage(): Promise<Tab>;
  newCDPSession(tab: Tab): Promise<Session>;
  waitForEvent(event: "page"): Promise<Tab>;
  addInitScript(script: () => void): Promise<void>;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "chromium" },
    only: { type: "string", default: "" },
    client: { type: "string" },
    items: { type: "string", default: "200" },
    starts: { type: "string", default: "2" },
    pictures: { type: "string" },
    out: { type: "string" },
  },
});
const browser = given.browser === "firefox" ? "firefox" : "chromium";
const driver = process.env["PLAYWRIGHT_DRIVER"];
if (driver === undefined) {
  throw new Error("PLAYWRIGHT_DRIVER is not set");
}
const { default: playwright }: { default: Record<typeof browser, Launcher> } = await import(
  join(driver, "index.mjs")
);

const work = mkdtempSync(join(tmpdir(), "frame-"));
const out = given.out ?? join(work, "out");
mkdirSync(out, { recursive: true });
const patience = 60_000;
const password = "correct horse battery";
const dropped =
  /^Failed to load resource|favicon\.ico|Cross-Origin Request Blocked: .*CORS request did not succeed|WebSocket|ERR_CONNECTION|NetworkError|service worker|ServiceWorker/i;

const faults: { scenario: string; about: string; detail?: unknown }[] = [];
const numbers: Record<string, number | number[]> = {};

const replaced =
  (file: RegExp, from: string | RegExp, to: string): (() => Plugin[]) =>
  () => [
    {
      name: `trial: ${file}`,
      transform: (code, id) => {
        if (!file.test(id)) {
          return null;
        }
        const changed = code.replace(from, () => to);
        if (changed === code) {
          throw new Error(`${id} has no ${from}`);
        }
        return changed;
      },
    },
  ];
const withScreen = replaced(
  /src\/frame\/content\.tsx$/,
  /^[^]*$/,
  `export { Content } from ${JSON.stringify(join(import.meta.dirname, "test-screen.tsx"))};`,
);
const both =
  (...parts: (() => Plugin[])[]) =>
  () =>
    parts.flatMap((part) => part());
const folders = {
  first: join(work, "first"),
  second: join(work, "second"),
  third: join(work, "third"),
  schema: join(work, "schema"),
  worker: join(work, "worker"),
  broken: join(work, "broken"),
};
const speaking = (n: number) =>
  both(
    withScreen,
    replaced(/api\/generated\.ts$/, "export const protocol = 1;", `export const protocol = ${n};`),
  );
const builds: Record<keyof typeof folders, () => Plugin[]> = {
  first: withScreen,
  second: speaking(2),
  third: speaking(3),
  schema: both(withScreen, update(nextEdits)),
  worker: both(withScreen, replaced(/src\/sw\/sw\.ts$/, /PATIENCE = \w+/, "PATIENCE = 9e3")),
  broken: both(
    withScreen,
    replaced(/src\/main\.tsx$/, "const root =", 'throw new Error("a broken build");\nconst root ='),
  ),
};
const site = (n: number) => addressOf(10 + n, 8443);
const names = [
  "a start offline",
  "scripts in a note",
  "an update that is killed",
  "an update waits for its tabs",
  "an older page",
  "a build that does not start",
  "a client that is too old",
  "without the box",
  "the end of a session and of a copy",
  "two accounts",
  "a file",
  "a start offline with many items",
  "what the headers forbid",
  "what the screens say",
  "a first install that is cut",
  "a first install that the server refuses for a while",
  "a first install that finds another build",
  "an update of the worker alone",
  "an update on a full disk",
] as const;
type Name = (typeof names)[number];

const [key, cert] = [join(work, "key.pem"), join(work, "cert.pem")];
const hosts = names.map((_, n) => `IP:${site(n).split(":")[0]}`).join(",");
await promisify(execFile)("openssl", [
  ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
  ...["-subj", "/CN=trial", "-addext", `subjectAltName=${hosts}`, "-days", "2"],
  ...["-keyout", key, "-out", cert],
]);
const tls = { key: readFileSync(key), cert: readFileSync(cert) };
for (const name of Object.keys(folders) as (keyof typeof folders)[]) {
  await buildClient(folders[name], builds[name]);
}
const packaged = given.client ?? join(work, "packaged");
if (given.client === undefined) {
  await buildClient(packaged);
}
const home = join(work, "server");
mkdirSync(home);
const server = await openServer({
  home,
  logs: out,
  uiOrigins: names.map((_, n) => `https://${site(n)}`).join(","),
});

async function count(which: string): Promise<number> {
  return Number(await server.sql(`select count(*) from cells where ${which}`));
}

class Scenario {
  readonly name: Name;
  readonly user: string;
  readonly site: Site;
  readonly way: Way;
  readonly #profile: string;
  #context: Context | null = null;
  #isExpected = dropped;

  constructor(name: Name) {
    const n = names.indexOf(name);
    this.name = name;
    this.user = `user${n}`;
    this.#profile = join(work, `profile-${n}`);
    this.way = new Way(addressOf(100 + n), server.origin);
    const addresses = { api: this.way.origin, bucket: server.bucket };
    this.site = new Site(site(n), folders.first, addresses, tls);
  }

  holds(isRight: boolean, about: string, detail?: unknown): void {
    if (!isRight) {
      faults.push({ scenario: this.name, about, detail });
    }
  }

  expects(more: RegExp): void {
    this.#isExpected = new RegExp(`${this.#isExpected.source}|${more.source}`, "i");
  }

  async until(what: string, holds: () => boolean | Promise<boolean>, ms = patience): Promise<void> {
    const ends = Date.now() + ms;
    while (!(await holds())) {
      if (Date.now() > ends) {
        throw new Error(`${what} did not happen in ${ms / 1000} seconds`);
      }
      await sleep(50);
    }
  }

  async online(): Promise<void> {
    await Promise.all([this.site.start(), this.way.start()]);
  }

  offline(): void {
    this.site.stop();
    this.way.stop();
  }

  async launch(): Promise<void> {
    this.#context = await playwright[browser].launchPersistentContext(this.#profile, {
      headless: true,
      ignoreHTTPSErrors: true,
      args: browser === "chromium" ? ["--no-sandbox", "--ignore-certificate-errors"] : [],
    });
    // Chromium calls itself offline in the sandbox of Nix, which has the loopback only.
    await this.#context.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { get: () => window.isOffline !== true });
    });
  }

  get context(): Context {
    if (this.#context === null) {
      throw new Error("no browser runs");
    }
    return this.#context;
  }

  async tab(path = "/"): Promise<Tab> {
    const tab = await this.context.newPage();
    const heard = (text: string) => {
      this.holds(this.#isExpected.test(text), "a page has no error", text);
    };
    tab.on("pageerror", (error) => heard(String(error)));
    tab.on("console", (said) => said.type() === "error" && heard(said.text()));
    await tab.goto(this.site.origin + path);
    return tab;
  }

  async signIn(tab: Tab, remember = true, user = this.user): Promise<void> {
    await tab.getByRole("button", { name: /^Sign in/ }).click();
    await tab.waitForURL(/\/v1\/auth\/authorize\?/);
    await tab.getByLabel("Username").fill(user);
    await tab.getByLabel("Password").fill(password);
    if (remember) {
      await tab.getByLabel("Remember this device").check();
    }
    await this.picture(tab, "login-page-of-the-server");
    await tab.getByRole("button", { name: "Log in" }).click();
    await this.isOpen(tab);
  }

  async isOpen(tab: Tab): Promise<void> {
    await tab.getByRole("heading", { name: "My library" }).waitFor({ timeout: patience });
  }

  async loaded(tab: Tab): Promise<void> {
    await tab.getByText("The library is loaded").waitFor({ timeout: patience });
  }

  async kept(tab: Tab): Promise<void> {
    await this.until("a stored client", () =>
      tab.evaluate(async () => {
        const found = await navigator.serviceWorker.getRegistration();
        return found?.active?.state === "activated";
      }),
    );
  }

  build(tab: Tab): Promise<string> {
    return tab.evaluate(
      () => document.querySelector<HTMLMetaElement>("meta[name=build]")?.content ?? "",
    );
  }

  notice(tab: Tab, title: string | RegExp): Promise<void> {
    return tab.getByRole("heading", { name: title }).waitFor({ timeout: patience });
  }

  async use<K extends keyof Screen>(
    tab: Tab,
    name: K,
    ...args: Parameters<Screen[K]>
  ): Promise<Awaited<ReturnType<Screen[K]>>> {
    const answer = tab.evaluate(
      ([name, given]) => {
        const all = window.screenOfTrial as unknown as Record<string, (...a: unknown[]) => unknown>;
        return all[name]?.(...given);
      },
      [name, args] as [string, unknown[]],
    );
    const late = sleep(patience, null, { ref: false }).then(() => {
      throw new Error(`${name} got no answer`);
    });
    return (await Promise.race([answer, late])) as never;
  }

  async fill(tab: Tab, word: string, many: number): Promise<void> {
    for (let n = 0; n < many; n += 1) {
      const { answer } = await this.use(tab, "create", `${word} ${n}`);
      this.holds(answer.saved, "an edit is stored", answer);
    }
  }

  async arrive(word: string, many: number): Promise<void> {
    const which = `field = 'title' and value like '"${word} %'`;
    await this.until(`${many} edits at the server`, async () => (await count(which)) >= many);
    this.holds((await count(which)) === many, "an edit arrives once", word);
  }

  async askForUpdate(tab: Tab): Promise<void> {
    await tab.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())?.update();
    });
  }

  async show(tab: Tab, visible: boolean): Promise<void> {
    await tab.evaluate((visible) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (visible ? "visible" : "hidden"),
      });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, visible);
  }

  async connect(tab: Tab, isOnline: boolean): Promise<void> {
    await tab.evaluate((isOnline) => {
      window.isOffline = !isOnline;
      window.dispatchEvent(new Event(isOnline ? "online" : "offline"));
    }, isOnline);
  }

  async picture(tab: Tab, name: string): Promise<void> {
    if (given.pictures === undefined) {
      return;
    }
    mkdirSync(given.pictures, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await tab.emulateMedia({ colorScheme });
      for (const width of [1440, 1024]) {
        await tab.setViewportSize({ width, height: width === 1440 ? 900 : 768 });
        const file = `${name}-${colorScheme}-${width}-${browser}.png`;
        await tab.screenshot({ path: join(given.pictures, file) });
      }
    }
  }

  async closeBrowser(): Promise<void> {
    await this.#context?.close();
    this.#context = null;
  }

  killBrowser(): void {
    const own = childrenOf(process.pid).filter((pid) =>
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(this.#profile),
    );
    if (own.length !== 1) {
      throw new Error(`${this.name} has ${own.length} browsers`);
    }
    this.#context = null;
    own.forEach(killTree);
  }

  async finish(): Promise<void> {
    await this.closeBrowser().catch(() => {});
    this.offline();
  }
}

async function startsOffline(at: Scenario): Promise<void> {
  at.site.folder = packaged;
  await at.launch();
  const tab = await at.tab();
  await tab.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
  numbers["bytes to the sign-in screen, with gzip"] = at.site.sent;
  await at.picture(tab, "sign-in");
  await at.signIn(tab);
  await at.kept(tab);
  numbers["bytes of the whole client, with gzip"] = at.site.sent;
  await at.notice(tab, "My library");
  await tab.getByText("Nothing waits for the server").waitFor({ timeout: patience });
  await at.picture(tab, "library");
  const kept = await tab.evaluate(async () => {
    const found: string[] = [];
    for (const name of await caches.keys()) {
      for (const { url } of await (await caches.open(name)).keys()) {
        found.push(url);
      }
    }
    return found;
  });
  at.holds(
    kept.length > 0 && kept.every((url) => url.startsWith(`${at.site.origin}/`)),
    "the stored client holds nothing of the server",
    kept,
  );
  const before = at.way.asked.length;
  await tab.evaluate(async (api) => {
    await fetch(`${api}/v1/libraries`).catch(() => {});
  }, at.way.origin);
  at.holds(at.way.asked.length > before, "a request to the server reaches the server");

  at.killBrowser();
  at.offline();
  const asked = at.site.asked.length;
  await at.launch();
  const again = await at.tab();
  await at.isOpen(again);
  at.holds(at.site.asked.length === asked, "a start offline asks nobody");
  await at.connect(again, false);
  await at.notice(again, "You are offline");
  await at.picture(again, "offline");
  await at.connect(again, true);

  const next = new Way(addressOf(200), server.origin);
  await next.start();
  at.site.addresses.api = next.origin;
  await at.site.start();
  await again.goto(at.site.origin);
  await at.isOpen(again);
  await at.until("the new address on the device", async () => {
    const settings = await again.evaluate(async () => (await fetch("/config.json")).text());
    return settings.includes(next.origin);
  });
  await again.goto(at.site.origin);
  await at.isOpen(again);
  await at.until("a request to the new address", () => next.asked.length > 0);

  at.site.policy = () => null;
  for (let start = 0; start < 2; start += 1) {
    const { length } = at.site.asked;
    await again.goto(at.site.origin);
    await at.isOpen(again);
    await at.until("a question for the settings", () =>
      at.site.asked.slice(length).includes("/config.json"),
    );
    await sleep(500);
  }
  at.site.policy = (policy) => policy;
  at.site.settings = () => "<!doctype html><title>Pay for the network</title>";
  for (let start = 0; start < 2; start += 1) {
    const { length } = at.site.asked;
    await again.goto(at.site.origin);
    await at.isOpen(again);
    await at.until("a question for the settings", () =>
      at.site.asked.slice(length).includes("/config.json"),
    );
    await sleep(500);
  }
  next.stop();
}

const marks = (mark: string) => `(window.ran ??= []).push('${mark}')`;

async function scriptsInNotes(at: Scenario): Promise<void> {
  const foreign = await listen((_, response) => {
    response.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "text/javascript",
    });
    response.end(marks("a script of the bucket"));
  });
  at.site.addresses.bucket = originOf(foreign);
  const values = [
    `<script>${marks("an inline script")}</script>`,
    `<img src="/none" onerror="${marks("an event handler")}">`,
    `<a href="javascript:${marks("an address")}">x</a>`,
    `<script src="${originOf(foreign)}/x.js"></script>`,
    `<iframe srcdoc="<script>(parent.ran ??= []).push('a frame')</script>"></iframe>`,
  ];
  const all = `default-src * 'unsafe-inline' 'unsafe-eval' data: blob:`;
  at.site.policy = () => all;
  at.expects(/Content[- ]Security[- ]Policy|TrustedHTML|violates|blocked/);
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  const notes: RecordId[] = [];
  for (const value of values) {
    const { note, answer } = await at.use(tab, "write", value);
    at.holds(answer.saved, "a note is stored", answer);
    notes.push(note);
  }
  const ran = async () => {
    const refused = await at.use(tab, "putAsHtml", notes);
    await sleep(1_000);
    return { refused, ran: await tab.evaluate(() => (window.ran ?? []).sort()) };
  };
  const control = await ran();
  at.holds(
    control.ran.length === values.length,
    "every note runs its script without the policy",
    control,
  );
  const again = async () => {
    await tab.goto(at.site.origin);
    await at.loaded(tab);
    await sleep(1_000);
    await tab.goto(at.site.origin);
    await at.loaded(tab);
  };
  at.site.policy = (policy) => policy.replace(/; require-trusted-types-for.*/, "");
  await again();
  const without = await ran();
  at.holds(
    without.ran.length === 0 && without.refused.length === 0,
    "the policy stops a script of a note that is in the page",
    without,
  );
  at.site.policy = (policy) => policy;
  await again();
  const sent = await ran();
  at.holds(
    sent.ran.length === 0 && sent.refused.length === values.length,
    "a browser with trusted types takes no note as HTML",
    sent,
  );
  at.offline();
  await tab.goto(at.site.origin);
  await at.loaded(tab);
  const offline = await ran();
  at.holds(
    offline.ran.length === 0 && offline.refused.length === values.length,
    "the stored client has the policy too",
    offline,
  );
  foreign.close();
  foreign.closeAllConnections();
}

const isReady = "An update is ready";
const press = (tab: Tab, name: string | RegExp) => tab.getByRole("button", { name }).click();

const nameOf = (folder: string) =>
  /name="build" content="(\w+)"/.exec(readFileSync(join(folder, "index.html"), "utf8"))?.[1];

async function onBuild(at: Scenario, tab: Tab, folder: string): Promise<void> {
  const wanted = nameOf(folder);
  await at.until("the new build in a tab", async () => {
    return (await at.build(tab).catch(() => "")) === wanted;
  });
  await at.loaded(tab);
}

async function observer(at: Scenario): Promise<{ begins: () => Promise<boolean> }> {
  const tab = await at.context.newPage();
  await tab.goto(`${at.site.origin}/blank`);
  await tab.evaluate(() => {
    new BroadcastChannel("migration").onmessage = () => {
      document.title = "begins";
    };
  });
  return { begins: () => tab.evaluate(() => document.title === "begins") };
}

async function killedUpdate(at: Scenario): Promise<void> {
  const many = 40;
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  await at.kept(one);
  const two = await at.tab();
  await at.loaded(two);
  at.way.cut = /\/commands$/;
  await Promise.all([at.fill(one, "one", many), at.fill(two, "two", many)]);
  at.site.folder = folders.schema;
  let watching = await observer(at);
  await at.askForUpdate(one);
  await Promise.all([at.notice(one, isReady), at.notice(two, isReady)]);
  await at.picture(one, "update-ready");
  await at.fill(two, "offered", 1);
  await press(one, "Update now");
  let died = 0;
  for (const after of [0, 150, 300]) {
    await at.until("the start of the migration", watching.begins);
    await sleep(after);
    at.killBrowser();
    await at.launch();
    watching = await observer(at);
    const tab = await at.tab();
    const isOpen = async () => (await tab.getByText("The library is loaded").count()) > 0;
    await at.until("the next start", async () => (await watching.begins()) || (await isOpen()));
    if (!(await watching.begins())) {
      break;
    }
    died += 1;
  }
  numbers["kills in a migration"] = died;
  at.holds(died > 0, "a kill met the migration");
  at.killBrowser();
  at.offline();
  await at.launch();
  const last = await at.tab();
  await onBuild(at, last, folders.schema);
  const { waiting, tooOld } = await at.use(last, "state");
  at.holds(waiting === 2 * many + 1 && !tooOld, "the outbox survives the update", { waiting });
  at.way.cut = null;
  await at.online();
  await Promise.all([at.arrive("one", many), at.arrive("two", many), at.arrive("offered", 1)]);
}

async function updateWaits(at: Scenario): Promise<void> {
  const page = at.way.hold(/^GET .*\/changes$/);
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.kept(one);
  await page.caught;
  const saving = at.use(one, "create", "slow 0");
  saving.catch(() => {});
  at.site.folder = folders.second;
  const before = await at.build(one);
  await at.askForUpdate(one);
  await at.notice(one, isReady);
  await press(one, "Update now");
  await at.notice(one, "Updating");
  await at.picture(one, "update-waits");
  await sleep(3_000);
  at.holds((await at.build(one)) === before, "an update waits for a save");
  page.release();
  const { answer } = await saving;
  at.holds(answer.saved, "a save ends before the update", answer);
  await onBuild(at, one, folders.second);
  await at.arrive("slow", 1);

  at.site.folder = folders.third;
  const two = await at.tab();
  await at.loaded(two);
  const seen = await at.build(two);
  await at.askForUpdate(one);
  await Promise.all([at.notice(one, isReady), at.notice(two, isReady)]);
  await at.show(one, false);
  await sleep(2_000);
  at.holds((await at.build(two)) === seen, "a visible tab is not updated without a question");
  await at.show(two, false);
  await Promise.all([one, two].map((tab) => onBuild(at, tab, folders.third)));
  const [first, second, third] = [folders.first, folders.second, folders.third].map(nameOf);
  const builds = (await one.evaluate(() => caches.keys())).filter((name) => /:build:/.test(name));
  at.holds(
    builds.length === 2 && !builds.join().includes(`${first}`),
    "the device keeps the files of this build and of the one before",
    { builds, first, second, third },
  );

  at.way.cut = /\/commands$/;
  await at.fill(two, "old", 5);
  const stays = await at.build(two);
  await two.evaluate(() => {
    window.addEventListener("beforeunload", (event) => {
      if (document.title !== "nothing to lose") {
        event.preventDefault();
      }
    });
  });
  at.site.folder = folders.schema;
  await at.askForUpdate(one);
  await at.notice(one, isReady);
  await press(one, "Update now");
  await onBuild(at, one, folders.schema);
  await at.notice(two, "A newer version runs in another tab");
  await at.picture(two, "another-tab-took-over");
  at.holds((await at.build(two)) === stays, "a tab with unsaved text stays");
  const late = await at.use(two, "create", "late 0");
  at.holds(
    !late.answer.saved && late.answer.why === "another build",
    "an older tab cannot write after an update",
    late,
  );
  const own = await two.evaluate(async () => {
    const script = document.querySelector<HTMLScriptElement>("script[src]")?.src ?? "";
    return (await fetch(script)).status;
  });
  at.holds(own === 200, "an older tab still gets the files of its build", own);
  const { waiting } = await at.use(one, "state");
  at.holds(waiting === 5, "the outbox survives the update", waiting);
  await two.evaluate(() => {
    document.title = "nothing to lose";
  });
  await onBuild(at, two, folders.schema);
  await at.fill(two, "new", 1);
  at.way.cut = null;
  await Promise.all([at.arrive("old", 5), at.arrive("new", 1)]);
  at.holds((await count("field = 'title' and value = '\"late 0\"'")) === 0, "it wrote nothing");
}

async function olderPage(at: Scenario): Promise<void> {
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  await at.kept(one);
  at.site.folder = folders.second;
  at.site.index = folders.first;
  at.expects(/integrity|digest|sw\.js/);
  await at.askForUpdate(one).catch(() => {});
  await sleep(3_000);
  at.holds(
    (await one.getByRole("heading", { name: isReady }).count()) === 0,
    "files of two builds are not an update",
  );
  at.site.index = null;
  await at.askForUpdate(one);
  await at.notice(one, isReady);
  await press(one, "Update now");
  await onBuild(at, one, folders.second);

  at.site.old = folders.first;
  const old = await at.tab("/old/");
  await old.getByText(/A newer version/).waitFor({ timeout: patience });
  await at.picture(old, "older-page");
  await sleep(1_000);
  await at.fill(one, "after", 2);
  at.holds(!(await at.use(one, "state")).tooOld, "an older page does not take the database");
  await at.arrive("after", 2);
}

async function brokenBuild(at: Scenario): Promise<void> {
  at.expects(/a broken build/);
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  await at.kept(one);
  at.way.cut = /\/commands$/;
  await at.fill(one, "kept", 3);
  at.site.folder = folders.broken;
  await at.askForUpdate(one);
  await at.notice(one, isReady);
  await press(one, "Update now");
  await one.getByText("xotero is starting").waitFor({ timeout: patience });
  await at.picture(one, "a-build-that-does-not-start");
  at.site.folder = folders.second;
  at.way.cut = null;
  await one.reload();
  await onBuild(at, one, folders.second);
  await at.arrive("kept", 3);
}

async function tooOld(at: Scenario): Promise<void> {
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  await at.kept(one);
  at.way.lowest = 2;
  await at.fill(one, "early", 2);
  await at.notice(one, "This version is too old for the server");
  await at.fill(one, "later", 2);
  await at.picture(one, "too-old");
  await press(one, "Look for the update");
  await at.until("the end of a look without an update", () =>
    one.evaluate(() =>
      [...document.querySelectorAll("button:enabled")].some(
        ({ textContent }) => textContent === "Look for the update",
      ),
    ),
  );
  at.site.folder = folders.second;
  await press(one, "Look for the update");
  await at.notice(one, "This version is too old for the server");
  await one.getByRole("button", { name: "Update now" }).waitFor({ timeout: patience });
  const looks = () => at.site.asked.filter((path) => path === "/sw.js").length;
  const before = looks();
  await press(one, "Update now");
  await onBuild(at, one, folders.second);
  await Promise.all([at.arrive("early", 2), at.arrive("later", 2)]);

  await at.until("the look that a browser takes after a start", () => looks() > before);
  await sleep(1_000);
  const own = looks();
  at.site.folder = folders.third;
  at.way.lowest = 3;
  await at.fill(one, "last", 1);
  await at.notice(one, "This version is too old for the server");
  // Chromium looks again by itself after 30 seconds.
  await at.until("the look of the client after a 426", () => looks() > own, 10_000);
  await press(one, "Update now");
  await onBuild(at, one, folders.third);
  await at.arrive("last", 1);
}

const storage = (tab: Tab) =>
  tab.evaluate(async () => {
    const root = await navigator.storage.getDirectory().catch(() => null);
    const names: string[] = [];
    for await (const name of root?.keys() ?? []) {
      names.push(name);
    }
    const workers = await navigator.serviceWorker.getRegistrations();
    return [
      ...names,
      ...Object.keys(localStorage),
      ...Object.keys(sessionStorage),
      ...(await caches.keys()),
      ...workers.map(({ scope }) => scope),
    ];
  });

async function withoutTheBox(at: Scenario): Promise<void> {
  await at.launch();
  const tab = await at.tab();
  tab.on("dialog", (dialog) => void dialog.accept());
  await at.signIn(tab, false);
  await at.loaded(tab);
  await at.notice(tab, "This device is not remembered");
  await at.picture(tab, "online-only");
  at.way.cut = /\/commands$/;
  await at.fill(tab, "guest", 1);
  await tab.getByText("1 change waits for the server").waitFor({ timeout: patience });
  const left = await storage(tab);
  at.holds(left.length === 0, "nothing is written without the box", left);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out and lose 1 change?" }).waitFor();
  await press(tab, "Cancel");
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  const focused = await tab.evaluate(() => document.activeElement?.textContent);
  at.holds(focused === "Sign out", "a dialog gives the focus back", focused);
  at.way.cut = null;
  await at.arrive("guest", 1);
  await tab.getByText("Nothing waits for the server").waitFor({ timeout: patience });
  await press(tab, /^Hide/);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out?" }).waitFor();
  await tab.getByRole("dialog").waitFor();
  await tab.getByText("Everything is on the server.").waitFor();
  await tab.keyboard.press("Tab");
  await tab.keyboard.press("Enter");
  await tab.getByText("You are signed out.").waitFor({ timeout: patience });
}

async function programOf(user: string): Promise<Server> {
  const body = { username: user, password, remember: false };
  const login = await call({ origin: server.origin, token: null }, "login", { body });
  if (!login.ok) {
    throw new Error(`the login of a program: ${JSON.stringify(login.failure)}`);
  }
  return { origin: server.origin, token: login.answer.accessToken };
}

async function accountPage(user: string) {
  const to = await programOf(user);
  const listed = await call(to, "sessions", {});
  const id = listed.ok
    ? listed.answer.find((one) => one.remember && one.copyOrder === undefined)?.id
    : undefined;
  if (id === undefined) {
    throw new Error("the account page lists no session of a device");
  }
  return {
    end: () => call(to, "endSession", { params: { id }, query: {} }),
    order: () => call(to, "endSession", { params: { id }, query: { copy: "delete" } }),
  };
}

async function theEnd(at: Scenario): Promise<void> {
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  at.way.cut = /\/commands$/;
  await at.fill(tab, "mine", 2);
  await (await accountPage(at.user)).end();
  await at.notice(tab, "You are signed out, and 2 changes wait");
  await at.picture(tab, "signed-out-with-work");
  await tab.goto(at.site.origin);
  await at.notice(tab, "You are signed out, and 2 changes wait");
  at.way.stop();
  await press(tab, "Sign in");
  await tab.getByText(/The server did not answer/).waitFor({ timeout: patience });
  await at.isOpen(tab);
  await at.way.start();
  const health = at.way.hold(/^GET \/health\/live$/);
  await press(tab, "Sign in");
  await health.caught;
  await tab.getByText(/The server did not answer/).waitFor({ state: "hidden" });
  await tab.getByText(/The server did not answer/).waitFor({ timeout: patience });
  health.release();
  await at.signIn(tab);
  at.way.cut = null;
  await at.arrive("mine", 2);
  await tab.getByText("Nothing waits for the server").waitFor({ timeout: patience });

  at.way.cut = /\/commands$/;
  await at.fill(tab, "lost", 1);
  const two = await at.tab();
  await at.loaded(two);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out and lose 1 change?" }).waitFor();
  await at.picture(tab, "sign-out-with-loss");
  await at.fill(two, "lost", 1);
  await press(tab, "Delete and sign out");
  await tab.getByRole("dialog", { name: "Sign out and lose 2 changes?" }).waitFor();
  await tab.keyboard.press("Escape");
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  await (await accountPage(at.user)).order();
  for (const each of [tab, two]) {
    await each.getByText(/2 changes had not reached the server/).waitFor({ timeout: patience });
  }
  await at.picture(tab, "copy-deleted-by-order");
  at.way.cut = null;
  await two.close();
  await at.signIn(tab);
  await at.loaded(tab);
  const guest = await at.tab();
  await at.loaded(guest);
  await press(guest, "Switch account");
  await at.signIn(guest, false);
  await at.loaded(guest);
  at.way.cut = /\/commands$/;
  await at.fill(guest, "beside", 1);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out and lose 1 change?" }).waitFor();
  await tab.getByText("1 change in other tabs").waitFor();
  await press(tab, "Cancel");
  await guest.close();
  at.way.cut = null;
  await press(tab, "Sign out");
  await at.picture(tab, "sign-out");
  await tab.getByText(/Everything is on the server/).waitFor();
  await tab.keyboard.press("Tab");
  await tab.keyboard.press("Enter");
  await tab.getByText(/The copy on this device is deleted/).waitFor({ timeout: patience });
}

async function twoAccounts(at: Scenario): Promise<void> {
  const other = `${at.user}b`;
  await server.addUser(other, password);
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  await at.kept(one);
  const guest = await at.tab();
  await at.loaded(guest);
  await press(guest, "Switch account");
  await at.signIn(guest, false, other);
  await at.loaded(guest);
  await at.notice(guest, "This device is not remembered");
  at.way.cut = /\/commands$/;
  await at.fill(guest, "visitor", 1);
  const before = await at.build(guest);
  at.site.folder = folders.second;
  await at.askForUpdate(one);
  await at.notice(one, isReady);
  await press(one, "Update now");
  await onBuild(at, one, folders.second);
  await at.notice(guest, isReady);
  const { waiting } = await at.use(guest, "state");
  at.holds(
    waiting === 1 && (await at.build(guest)) === before,
    "an update does not load a tab again that stores nothing",
    waiting,
  );
  at.way.cut = null;
  await at.arrive("visitor", 1);
  await at.until("the end of the work", async () => (await at.use(guest, "state")).saved);
  await sleep(2_000);
  at.holds((await at.build(guest)) === before, "a tab that stores nothing keeps its session");

  await press(one, "Switch account");
  await at.signIn(one, true, other);
  await at.loaded(one);
  const own = await at.use(one, "library");
  await one.reload();
  await at.loaded(one);
  at.holds((await at.use(one, "library")) === own, "a reload opens the same account", own);
  const next = await at.tab();
  await next.getByRole("heading", { name: "Choose an account" }).waitFor({ timeout: patience });
  at.holds(
    (await next.getByRole("button", { name: /^Account / }).count()) === 2,
    "the device lists both accounts",
  );
  await at.picture(next, "choose-an-account");
}

async function aFile(at: Scenario): Promise<void> {
  const text = "하천";
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  await tab.reload();
  await at.loaded(tab);
  const { attachment, size, answer } = await at.use(tab, "attach", text);
  at.holds(answer.saved, "a file is stored", answer);
  const to = await programOf(at.user);
  const library = (await at.use(tab, "library")) as LibraryId;
  await at.until("the text of the file at the server", async () => {
    const found = await call(to, "search", { params: { library }, query: { q: text } });
    return found.ok && found.answer.attachments.includes(attachment);
  });
  at.holds((await at.use(tab, "open", attachment)) === size, "a file opens");
}

const newId = () => {
  const time = Date.now().toString(16).padStart(12, "0");
  const rest = crypto.randomUUID().slice(14).replace(/^./, "7");
  return `${time.slice(0, 8)}-${time.slice(8)}-${rest}`;
};

async function createAt(user: string, items: { item: string; title: string }[]): Promise<void> {
  const to = await programOf(user);
  const listed = await call(to, "libraries", {});
  const [library] = listed.ok ? listed.answer.libraries : [];
  if (!listed.ok || library === undefined) {
    throw new Error("the account has no library");
  }
  const { epoch } = listed.answer;
  const params = { library: library.id as LibraryId };
  for (let made = 0; made < items.length; made += 100) {
    const commands = items.slice(made, made + 100).map(({ item, title }) => {
      return { id: newId(), type: "item.create", item, values: { type: "article", title } };
    }) as Command[];
    const sent = await call(to, "commands", { params, body: { epoch, commands } });
    if (!sent.ok || sent.answer.outcomes.some(({ result }) => result !== "applied")) {
      throw new Error(`the items were not made: ${JSON.stringify(sent).slice(0, 300)}`);
    }
  }
}

async function manyItems(at: Scenario): Promise<void> {
  const items = Number(given.items);
  const each = Array.from({ length: items }, (_, n) => {
    return { item: newId(), title: `Paper ${n} of a large library` };
  });
  await createAt(at.user, each);
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  await at.until("a quiet sync", async () => (await at.use(tab, "list", items)).total === items);
  at.offline();
  const took = { page: [] as number[], open: [] as number[], list: [] as number[] };
  for (let start = 0; start < Number(given.starts); start += 1) {
    at.killBrowser();
    await at.launch();
    const next = await at.tab();
    await at.loaded(next);
    const times = await at.use(next, "times");
    at.holds(times?.total === items, "the list is whole offline", times);
    for (const name of ["page", "open", "list"] as const) {
      took[name].push(Math.round(times?.[name] ?? 0));
    }
  }
  numbers[`offline, ${items} items, milliseconds until the page came from the disk`] = took.page;
  numbers[`offline, ${items} items, milliseconds until the account was open`] = took.open;
  numbers[`offline, ${items} items, milliseconds until the first list`] = took.list;
}

async function headersForbid(at: Scenario): Promise<void> {
  const away = "https://away.invalid";
  at.expects(/Content[- ]Security[- ]Policy|violates|blocked|MIME|sniff|X-Frame|framing/);
  const full = at.site.policy;
  at.site.policy = (policy) => policy.replace(/; require-trusted-types-for.*/, "");
  await at.launch();
  const tab = await at.tab();
  await tab.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
  const refused = await tab.evaluate(async (away) => {
    const found = new Set<string>();
    document.addEventListener("securitypolicyviolation", ({ effectiveDirective }) => {
      found.add(effectiveDirective.replace(/-(elem|attr)$/, ""));
    });
    const put = <K extends keyof HTMLElementTagNameMap>(tag: K, given: Record<string, string>) => {
      const element = document.createElement(tag);
      for (const [name, value] of Object.entries(given)) {
        element.setAttribute(name, value);
      }
      document.body.append(element);
      return element;
    };
    put("iframe", { src: "/blank" });
    put("object", { data: "/blank" });
    put("img", { src: `${away}/image` });
    put("audio", { src: `${away}/sound`, preload: "auto" });
    put("style", {}).textContent = "p { color: red }";
    fetch(`${away}/v1/libraries`).catch(() => {});
    try {
      new Worker(URL.createObjectURL(new Blob([""])));
    } catch {}
    // The evaluate of a browser driver may use eval under any policy, a timer may not.
    setTimeout(() => {
      globalThis.eval("1");
    });
    put("base", { href: `${away}/` });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      put("form", { action: `${location.origin}/blank` }).submit();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return [...found].sort();
  }, away);
  const wanted = [
    ...["base-uri", "connect-src", "form-action", "frame-src", "img-src", "media-src"],
    ...["object-src", "script-src", "style-src", "worker-src"],
  ];
  at.holds(refused.join() === wanted.join(), "the policy refuses each thing", refused);

  const text = await tab.evaluate(async () => {
    const script = document.createElement("script");
    script.src = `${location.origin}/text`;
    const end = new Promise<string>((resolve) => {
      script.onload = () => resolve("ran");
      script.onerror = () => resolve("refused");
    });
    document.body.append(script);
    return end;
  });
  at.holds(text === "refused", "a text is not a script", text);
  at.holds(at.site.referrers.length === 0, "a request does not say its page", at.site.referrers);

  const foreign = await listen((_, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><iframe src="${at.site.origin}/"></iframe>`);
  });
  const loads = async () => {
    const { length } = at.site.asked;
    const page = await at.context.newPage();
    await page.goto(originOf(foreign));
    await at.until("the page in a frame", () => at.site.asked.length > length);
    await sleep(2_000);
    const isLoaded = at.site.asked.slice(length).some((path) => path.startsWith("/assets/"));
    return { page, isLoaded };
  };
  at.site.policy = full;
  const { page, isLoaded } = await loads();
  at.holds(!isLoaded, "a foreign page cannot frame the client");
  at.site.policy = (policy) => policy.replace(/ frame-ancestors [^;]*;/, "");
  at.holds((await loads()).isLoaded, "a foreign page can frame the client without the policy");
  at.site.policy = full;
  const opened = at.context.waitForEvent("page");
  await page.evaluate((origin) => {
    window.open(origin);
  }, at.site.origin);
  const own = await opened;
  await own.getByRole("heading", { name: "Sign in to xotero" }).waitFor({ timeout: patience });
  at.holds(await own.evaluate(() => window.opener === null), "a foreign page holds no window");
  closeServer(foreign);
}

async function screensSay(at: Scenario): Promise<void> {
  await at.launch();
  const settings = at.site.settings;
  at.site.settings = null;
  const tab = await at.tab();
  await tab.getByRole("heading", { name: "This client is not set up" }).waitFor();
  await tab.getByText(/The operator writes it into the file config\.json/).waitFor();
  await at.picture(tab, "not-set-up");
  at.site.settings = settings;
  await press(tab, "Try again");
  await tab.getByText(/keeps a copy of your libraries/).waitFor();

  const guest = await at.tab("/blank");
  await guest.addInitScript(() => {
    StorageManager.prototype.getDirectory = () =>
      Promise.reject(new DOMException("no file system", "SecurityError"));
  });
  await guest.goto(at.site.origin);
  await guest.getByText(/This window cannot store a copy/).waitFor();
  await at.picture(guest, "sign-in-without-storage");
  await guest.close();

  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  const unprotected = "The browser may delete the copy on this device";
  await at.notice(tab, unprotected);
  await press(tab, `Hide: ${unprotected}`);
  await tab.getByRole("heading", { name: unprotected }).waitFor({ state: "hidden" });

  at.way.cut = /\/commands$/;
  const { item } = await at.use(tab, "create", "refused 0");
  await createAt(at.user, [{ item, title: "taken" }]);
  at.way.cut = null;
  await press(tab, "Changes to decide 1");
  await tab.getByRole("heading", { name: "Changes to decide" }).waitFor();
  await tab.getByText("1 change needs your decision.").waitFor();
  await tab.getByText(/stays on this device until you decide/).waitFor();
  await at.picture(tab, "changes-to-decide");

  at.expects(/TypeMismatchError|JSHandle@object/);
  await tab.goto(`${at.site.origin}/blank`);
  await at.until("a copy that is broken", () =>
    tab.evaluate(async () => {
      const home = await (await navigator.storage.getDirectory()).getDirectoryHandle("xotero");
      for await (const name of home.keys()) {
        const account = await home.getDirectoryHandle(name);
        try {
          await account.removeEntry("database", { recursive: true });
        } catch {
          return false;
        }
        await account.getFileHandle("database", { create: true });
      }
      return true;
    }),
  );
  at.site.folder = folders.second;
  await tab.goto(at.site.origin);
  await tab.getByRole("heading", { name: "The libraries did not open" }).waitFor();
  await tab.getByText(/The browser says: \S/).waitFor();
  await at.picture(tab, "libraries-that-did-not-open");
  await at.notice(tab, isReady);
  await press(tab, "Update now");
  await at.until("the new build", async () => {
    return (await at.build(tab).catch(() => "")) === nameOf(folders.second);
  });
}

async function firstInstallFails(at: Scenario, missing = /\.bcmap$/): Promise<Tab> {
  at.expects(/integrity|digest|sw\.js|install/);
  at.site.missing = missing;
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.until("the end of the first install", () =>
    tab.evaluate(async () => (await navigator.serviceWorker.getRegistration()) === undefined),
  );
  return tab;
}

async function cutInstall(at: Scenario): Promise<void> {
  const tab = await firstInstallFails(at);
  at.site.missing = null;
  await at.connect(tab, false);
  await at.connect(tab, true);
  await at.kept(tab);
  at.killBrowser();
  at.offline();
  await at.launch();
  await at.loaded(await at.tab());
}

async function refusedInstall(at: Scenario): Promise<void> {
  const refused = /^\/assets\/pdf-.*\.js$/;
  const tab = await firstInstallFails(at, refused);
  const tries = () => at.site.asked.filter((path) => refused.test(path)).length;
  const { length } = at.site.asked;
  const before = tries();
  await at.until("two more tries", () => tries() >= before + 2);
  const again = at.site.asked.slice(length).filter((path) => /^\/($|assets\/)/.test(path));
  at.holds(
    again.every((path) => refused.test(path)),
    "a try asks only for the files that are not stored",
    [...new Set(again)].slice(0, 10),
  );
  at.site.missing = null;
  await at.kept(tab);
  at.killBrowser();
  at.offline();
  await at.launch();
  await at.loaded(await at.tab());
}

async function lateInstall(at: Scenario): Promise<void> {
  const tab = await firstInstallFails(at);
  at.site.missing = null;
  const before = await at.build(tab);
  at.site.folder = folders.second;
  at.way.lowest = 2;
  await at.fill(tab, "waits", 2);
  await at.notice(tab, "This version is too old for the server");
  await tab.getByRole("button", { name: "Update now" }).waitFor({ timeout: patience });
  await sleep(1_000);
  at.holds((await at.build(tab)) === before, "the first worker does not load the page again");
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
  await at.arrive("waits", 2);
}

async function workerAlone(at: Scenario): Promise<void> {
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  at.site.folder = folders.worker;
  await at.askForUpdate(tab);
  await at.notice(tab, isReady);
  await press(tab, "Update now");
  await tab.getByRole("heading", { name: isReady }).waitFor({ state: "hidden" });
  await tab.getByRole("heading", { name: "Updating" }).waitFor({ state: "hidden" });
  at.site.folder = folders.second;
  at.way.lowest = 2;
  await at.fill(tab, "alone", 1);
  await at.notice(tab, "This version is too old for the server");
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
  await at.arrive("alone", 1);
}

async function fullDisk(at: Scenario): Promise<void> {
  at.expects(/quota|full/);
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  at.way.cut = /\/commands$/;
  await at.fill(tab, "full", 3);
  at.site.folder = folders.second;
  await at.askForUpdate(tab);
  await at.notice(tab, isReady);
  const { origin } = at.site;
  const session = await at.context.newCDPSession(tab);
  const quotaSize = await tab.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize });
  const stored = await tab.evaluate(async () => {
    const cache = await caches.open("probe");
    return cache.put("/probe", new Response("x".repeat(1_000))).then(
      () => "stored",
      ({ name }: DOMException) => name,
    );
  });
  at.holds(stored === "QuotaExceededError", "the disk is full", stored);
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
  const { waiting } = await at.use(tab, "state");
  at.holds(waiting === 3, "the outbox survives the update", waiting);
  await session.send("Storage.overrideQuotaForOrigin", { origin });
  at.way.cut = null;
  await at.arrive("full", 3);
}

const scenarios: Record<Name, (at: Scenario) => Promise<void>> = {
  "a start offline": startsOffline,
  "scripts in a note": scriptsInNotes,
  "an update that is killed": killedUpdate,
  "an update waits for its tabs": updateWaits,
  "an older page": olderPage,
  "a build that does not start": brokenBuild,
  "a client that is too old": tooOld,
  "without the box": withoutTheBox,
  "the end of a session and of a copy": theEnd,
  "two accounts": twoAccounts,
  "a file": aFile,
  "a start offline with many items": manyItems,
  "what the headers forbid": headersForbid,
  "what the screens say": screensSay,
  "a first install that is cut": cutInstall,
  "a first install that the server refuses for a while": refusedInstall,
  "a first install that finds another build": lateInstall,
  "an update of the worker alone": workerAlone,
  "an update on a full disk": fullDisk,
};
// Only Chromium lets a trial set the space of a site.
const isPossible = (name: Name) => browser === "chromium" || name !== "an update on a full disk";
const waiting = names.filter((name) => name.includes(given.only) && isPossible(name));
const passed: string[] = [];

async function play(): Promise<void> {
  for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
    const at = new Scenario(name);
    const before = faults.length;
    const from = Date.now();
    try {
      await server.addUser(at.user, password);
      await at.online();
      await scenarios[name](at);
    } catch (failure) {
      at.holds(false, "the trial did its work", String(Object(failure).stack ?? failure));
    } finally {
      await at.finish();
    }
    const isRight = !faults.slice(before).some(({ scenario }) => scenario === name);
    const took = Math.round((Date.now() - from) / 1000);
    passed.push(`${isRight ? "right" : "WRONG"} ${name}, ${took} s`);
  }
}

try {
  await Promise.all([play(), play(), play()]);
} finally {
  await server.close();
  childrenOf(process.pid).forEach(killTree);
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
const said = `${browser}\n${passed.join("\n")}\n${JSON.stringify(numbers, null, 1)}`;
if (given.out !== undefined) {
  writeFileSync(join(out, "result.txt"), said);
}
console.log(said);
if (faults.length > 0) {
  console.log(JSON.stringify(faults, null, 1).slice(0, 20_000));
}
process.exit(faults.length === 0 ? 0 : 1);
