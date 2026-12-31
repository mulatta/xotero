import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Plugin } from "vite";
import { call } from "../src/api/call.ts";
import type { Command, LibraryId, RecordId } from "../src/api/generated.ts";
import { nextEdits } from "../test/migrations/next.ts";
import { askPage, type Context, type Tab } from "./browser.ts";
import { programIn } from "./devices.ts";
import { type Limit, limits, until } from "./limits.ts";
import { addressOf } from "./place.ts";
import { closeServer, listen, originOf } from "./proxy.ts";
import { buildClient, Way } from "./site.ts";
import { askLibraries, Device, options, report, Stage, say, synced, Trial } from "./stage.ts";
import type { Screen } from "./test-screen.tsx";
import { update } from "./update.ts";

const { values: given } = parseArgs({
  options: {
    ...options,
    items: { type: "string", default: "200" },
    starts: { type: "string", default: "2" },
  },
});
const numbers: Record<string, number | number[]> = {};
const bytes = { toSignIn: 160_000 };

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
  "an update beside requests to the server",
  "an update beside an answer that never comes",
  "an update of the worker alone",
  "an update on a full disk",
  "a stored copy that stays",
  "a file that is being stored",
  "a device that is not ready",
  "the first list comes first",
  "a first visit that is too old",
  "a first visit whose session ends",
  "a first visit that gets no library",
  "the worker of another tab",
  "a library screen that does not load",
] as const;
type Name = (typeof names)[number];
const heading = (tab: Tab, name: string | RegExp) =>
  tab.getByRole("heading", { name }).waitFor({ timeout: limits.sync });
const stage = await Stage.open(given, {
  name: "frame",
  names,
  isOpen: (tab) => heading(tab, "My library"),
});
const { packaged, server } = stage;
const browser = stage.browser.name;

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
const inWork = (name: string) => join(stage.work, name);
const folders = {
  first: inWork("first"),
  second: inWork("second"),
  third: inWork("third"),
  schema: inWork("schema"),
  worker: inWork("worker"),
  broken: inWork("broken"),
  slow: inWork("slow"),
  hasty: inWork("hasty"),
};
const speaking = (n: number) =>
  both(
    withScreen,
    replaced(/api\/generated\.ts$/, "export const protocol = 1;", `export const protocol = ${n};`),
  );
const storesWhenTold = `put: async (file) => {
  await new Promise((done) => {
    new BroadcastChannel("trial: disk").onmessage = done;
  });`;
const builds: Record<keyof typeof folders, () => Plugin[]> = {
  first: withScreen,
  second: speaking(2),
  third: speaking(3),
  schema: both(withScreen, update(nextEdits)),
  worker: both(withScreen, replaced(/src\/sw\/sw\.ts$/, /PATIENCE = \w+/, "PATIENCE = 9e3")),
  slow: both(
    withScreen,
    replaced(/src\/host\/disk\.ts$/, "put: async (file) => {", storesWhenTold),
  ),
  broken: both(
    withScreen,
    replaced(/src\/main\.tsx$/, "const root =", 'throw new Error("a broken build");\nconst root ='),
  ),
  hasty: both(
    withScreen,
    replaced(/src\/frame\/update\.ts$/, /WITHOUT_LIST = \w+/, "WITHOUT_LIST = 3e3"),
  ),
};
for (const name of Object.keys(folders) as (keyof typeof folders)[]) {
  await buildClient(folders[name], builds[name]);
}

async function count(which: string): Promise<number> {
  return Number(await server.sql(`select count(*) from cells where ${which}`));
}

class Scenario extends Trial {
  readonly #device = new Device(this);

  constructor(name: string) {
    super(stage, name);
    this.site.folder = folders.first;
  }

  get context(): Context {
    return this.#device.context;
  }

  launch(): Promise<void> {
    return this.#device.launch();
  }

  tab(path = "/"): Promise<Tab> {
    return this.#device.newTab(path);
  }

  signIn(tab: Tab, remember = true, user = this.user): Promise<void> {
    return this.#device.signIn(tab, user, remember);
  }

  isOpen(tab: Tab): Promise<void> {
    return heading(tab, "My library");
  }

  loaded(tab: Tab): Promise<void> {
    return tab.getByText("The library is loaded").waitFor({ timeout: limits.sync });
  }

  async kept(tab: Tab, limit: Limit = "page"): Promise<void> {
    await until(
      "a stored client",
      () =>
        tab.evaluate(async () => {
          const found = await navigator.serviceWorker.getRegistration();
          return found?.active?.state === "activated";
        }),
      limit,
    );
  }

  build(tab: Tab): Promise<string> {
    return tab.evaluate(
      () => document.querySelector<HTMLMetaElement>("meta[name=build]")?.content ?? "",
    );
  }

  notice(tab: Tab, title: string | RegExp): Promise<void> {
    return heading(tab, title);
  }

  use<K extends keyof Screen>(
    tab: Tab,
    name: K,
    ...args: Parameters<Screen[K]>
  ): Promise<Awaited<ReturnType<Screen[K]>>> {
    const limit = name === "attach" ? "file" : "page";
    return askPage(tab, "screenOfTrial", name, args, limit) as never;
  }

  async fill(tab: Tab, word: string, many: number): Promise<void> {
    for (let n = 0; n < many; n += 1) {
      const { answer } = await this.use(tab, "create", `${word} ${n}`);
      this.holds(answer.saved, "an edit is stored", answer);
    }
  }

  async arrive(word: string, many: number): Promise<void> {
    const which = `field = 'title' and value like '"${word} %'`;
    await until(`${many} edits at the server`, async () => (await count(which)) >= many, "sync");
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

  killBrowser(): void {
    this.#device.killBrowser();
  }
}

async function startsOffline(at: Scenario): Promise<void> {
  at.site.folder = packaged;
  await at.launch();
  const tab = await at.tab();
  await tab.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
  const { sent } = at.site;
  numbers["bytes to the sign-in screen, with gzip"] = sent;
  at.holds(sent <= bytes.toSignIn, "the sign-in needs few bytes", { sent, most: bytes.toSignIn });
  at.holds(
    !at.site.asked.some(isLibrary),
    "the sign-in loads no screen of a library",
    at.site.asked,
  );
  await at.picture(tab, "sign-in");
  await at.signIn(tab);
  await listOf(tab).waitFor({ timeout: limits.sync });
  at.holds(at.site.asked.some(isLibrary), "the library loads its own script", at.site.asked);
  await at.kept(tab);
  numbers["bytes of the whole client, with gzip"] = at.site.sent;
  await at.notice(tab, "My library");
  await synced(tab);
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
  await listOf(again).waitFor({ timeout: limits.sync });
  numbers["offline, the script of the library screen: milliseconds until asked, and to load"] =
    await again.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .filter(({ name }) => /\/assets\/view-[^/]*\.js$/.test(name))
        .flatMap(({ startTime, duration }) => [Math.round(startTime), Math.round(duration)]),
    );
  at.holds(at.site.asked.length === asked, "a start offline asks nobody");
  await at.becomesEqual(() => notReady(again).count(), 0, "a device that is ready says nothing");
  await say(again, false);
  await at.notice(again, "You are offline");
  await at.picture(again, "offline");
  await say(again, true);

  const next = new Way(addressOf(200), server.origin);
  await next.start();
  at.site.addresses.api = next.origin;
  await at.site.start();
  await again.goto(at.site.origin);
  await at.isOpen(again);
  await until("the new address on the device", async () => {
    const settings = await again.evaluate(async () => (await fetch("/config.json")).text());
    return settings.includes(next.origin);
  });
  await again.goto(at.site.origin);
  await at.isOpen(again);
  await until("a request to the new address", () => next.asked.length > 0);

  at.site.policy = () => null;
  for (let start = 0; start < 2; start += 1) {
    const { length } = at.site.asked;
    await again.goto(at.site.origin);
    await at.isOpen(again);
    await until("a question for the settings", () =>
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
    await until("a question for the settings", () =>
      at.site.asked.slice(length).includes("/config.json"),
    );
    await sleep(500);
  }
  next.stop();
}

async function libraryNotLoaded(at: Scenario): Promise<void> {
  at.site.folder = packaged;
  at.expects(/Loading module from|loading dynamically imported module/);
  const part = at.site.hold(libraryScript);
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await part.caught;
  at.site.index = folders.second;
  at.site.missing = libraryScript;
  part.release();
  await tab.getByText(/^The server has a newer version of xotero/).waitFor();
  await at.picture(tab, "a-library-of-an-older-build");
  at.site.index = null;
  await press(tab, "Reload");
  await at.isOpen(tab);
  await tab.getByText("This part of xotero did not load. Try again.").waitFor();
  await at.picture(tab, "a-library-that-did-not-load");
  at.site.missing = null;
  await press(tab, "Try again");
  await listOf(tab).waitFor({ timeout: limits.sync });
  await at.kept(tab);
}

const notReady = (tab: Tab) => tab.getByText("This device cannot start offline yet.");
const libraryScript = /^\/assets\/view-[^/]*\.js$/;
const isLibrary = (path: string) => libraryScript.test(path);
const listOf = (tab: Tab) => tab.getByRole("region", { name: "Entries in All entries" });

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
  const ran = () => tab.evaluate(() => (window.ran ?? []).sort());
  const refusedAndRan = async () => {
    const refused = await at.use(tab, "putAsHtml", notes);
    await sleep(1_000);
    return { refused, ran: await ran() };
  };
  await at.use(tab, "putAsHtml", notes);
  await at.becomes(
    ran,
    ({ length }) => length === values.length,
    "every note runs its script without the policy",
  );
  const again = async () => {
    await tab.goto(at.site.origin);
    await at.loaded(tab);
    await until("the policy of now on the device", () =>
      tab.evaluate(async () => {
        const policies = ["/config.json", "/text"].map(async (path) =>
          (await fetch(path)).headers.get("Content-Security-Policy"),
        );
        const [kept, sent] = await Promise.all(policies);
        return kept === sent;
      }),
    );
    await tab.goto(at.site.origin);
    await at.loaded(tab);
  };
  at.site.policy = (policy) => policy.replace(/; require-trusted-types-for.*/, "");
  await again();
  const without = await refusedAndRan();
  at.holds(
    without.ran.length === 0 && without.refused.length === 0,
    "the policy stops a script of a note that is in the page",
    without,
  );
  at.site.policy = (policy) => policy;
  await again();
  const sent = await refusedAndRan();
  at.holds(
    sent.ran.length === 0 && sent.refused.length === values.length,
    "a browser with trusted types takes no note as HTML",
    sent,
  );
  at.offline();
  await tab.goto(at.site.origin);
  await at.loaded(tab);
  const offline = await refusedAndRan();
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
  await until("the new build in a tab", async () => {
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
    await until("the start of the migration", watching.begins);
    await sleep(after);
    at.killBrowser();
    await at.launch();
    watching = await observer(at);
    const tab = await at.tab();
    const isOpen = async () => (await tab.getByText("The library is loaded").count()) > 0;
    await until("the next start", async () => (await watching.begins()) || (await isOpen()));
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
  at.site.folder = folders.hasty;
  const page = at.way.hold(/^GET .*\/changes$/);
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.kept(one);
  await page.caught;
  at.holds(
    (await one.getByText("The library loads").count()) === 1,
    "a page without a list stores the client after a while",
  );
  at.holds(
    (await notReady(one).count()) === 1,
    "a device with the client and without its list cannot start offline yet",
  );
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
  const [first, second, third] = [folders.hasty, folders.second, folders.third].map(nameOf);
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
  await old.getByText(/A newer version/).waitFor();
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
  await one.getByText("xotero is starting").waitFor();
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
  await until("the end of a look without an update", () =>
    one.evaluate(() =>
      [...document.querySelectorAll("button:enabled")].some(
        ({ textContent }) => textContent === "Look for the update",
      ),
    ),
  );
  at.site.folder = folders.second;
  await press(one, "Look for the update");
  await at.notice(one, "This version is too old for the server");
  await one.getByRole("button", { name: "Update now" }).waitFor();
  const looks = () => at.site.asked.filter((path) => path === "/sw.js").length;
  const before = looks();
  await press(one, "Update now");
  await onBuild(at, one, folders.second);
  await Promise.all([at.arrive("early", 2), at.arrive("later", 2)]);

  await until("the look that a browser takes after a start", () => looks() > before);
  await sleep(1_000);
  const own = looks();
  at.site.folder = folders.third;
  at.way.lowest = 3;
  await at.fill(one, "last", 1);
  await at.notice(one, "This version is too old for the server");
  // Chromium looks again by itself after 30 seconds.
  await until("the look of the client after a 426", () => looks() > own, "look");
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
  await tab.getByText("1 change waits for the server").waitFor();
  const left = await storage(tab);
  at.holds(left.length === 0, "nothing is written without the box", left);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out and lose 1 change?" }).waitFor();
  await press(tab, "Cancel");
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  await at.becomesEqual(
    () => tab.evaluate(() => document.activeElement?.textContent),
    "Sign out",
    "a dialog gives the focus back",
  );
  at.way.cut = null;
  await at.arrive("guest", 1);
  await synced(tab);
  await press(tab, /^Hide/);
  await press(tab, "Sign out");
  await tab.getByRole("dialog", { name: "Sign out?" }).waitFor();
  await tab.getByRole("dialog").waitFor();
  await tab.getByText("Everything is on the server.").waitFor();
  at.holds((await tab.getByText(copyStays).count()) === 0, "a device without a copy names none");
  await tab.keyboard.press("Tab");
  await tab.keyboard.press("Enter");
  await tab.getByText("You are signed out.").waitFor();
}

const copyStays = /stored copy of this account/;

async function copyThatStays(at: Scenario): Promise<void> {
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  const guest = await at.tab();
  await at.loaded(guest);
  await press(guest, "Switch account");
  await at.signIn(guest, false);
  await at.loaded(guest);
  await press(guest, "Sign out");
  const question = guest.getByRole("dialog", { name: "Sign out?" });
  await question.getByText(copyStays).waitFor();
  await at.picture(guest, "sign-out-beside-a-copy");
  await question.getByRole("button", { name: "Sign out" }).click();
  await guest.getByText(copyStays).waitFor();
  await at.notice(guest, "Choose an account");
  await at.picture(guest, "signed-out-beside-a-copy");
  await press(guest, /^Account /);
  await at.loaded(guest);
  const { stored, session } = await at.use(one, "state");
  at.holds(stored && session === "live", "the stored copy keeps its session", { stored, session });
}

async function fileBeingStored(at: Scenario): Promise<void> {
  at.site.folder = folders.slow;
  await at.launch();
  const one = await at.tab();
  await at.signIn(one);
  await at.loaded(one);
  const two = await at.tab();
  await at.loaded(two);
  at.way.cut = /\/uploads$/;
  const attaching = at.use(one, "attach", "river");
  attaching.catch(() => {});
  await until("the attachment at the server", async () => (await count("value = '\"river\"'")) > 0);
  await synced(one);
  const asks = { name: "Sign out and lose 1 file?" };
  for (const tab of [two, one]) {
    await press(tab, "Sign out");
    await tab.getByRole("dialog", asks).waitFor();
  }
  await at.picture(one, "sign-out-while-a-file-is-stored");
  await press(two, "Cancel");
  await one.evaluate(() => new BroadcastChannel("trial: disk").postMessage("store"));
  const { answer } = await attaching;
  at.holds(answer.saved, "the file is stored while the question is open", answer);
  await press(one, "Delete and sign out");
  await one.getByText(/The copy on this device is deleted/).waitFor();
  await two.getByText(/The copy on this device is deleted/).waitFor();
}

async function notReadyYet(at: Scenario): Promise<void> {
  at.site.folder = packaged;
  const page = at.way.hold(/^GET .*\/changes$/);
  await at.launch();
  await at.context.addInitScript(notesTheList);
  const tab = await at.tab();
  await at.signIn(tab);
  await page.caught;
  await notReady(tab).waitFor();
  await at.picture(tab, "not-ready-offline");
  page.release();
  await at.kept(tab);
  const list = await tab.evaluate(() => window.listAtRegister);
  at.holds(
    list?.rows === 0 && list.empty?.startsWith("This library is empty.") === true,
    "the list says that it is empty when the page stores the client",
    list,
  );
  await notReady(tab).waitFor({ state: "hidden" });
  await synced(tab);

  const more = at.way.hold(/^GET .*\/changes$/);
  const groups = await stage.groupsOf(at.user);
  const rules = { libraryEditing: "members", fileEditing: "members" };
  await groups("POST", "", { groupID: crypto.randomUUID(), name: "Rivers", ...rules });
  await askLibraries(tab);
  await more.caught;
  await tab.getByRole("button", { name: /^Rivers Loading/ }).waitFor();
  at.holds((await notReady(tab).count()) === 0, "a new library does not bring the line back");
  more.release();
}

function notesTheList(): void {
  if (typeof ServiceWorkerContainer === "undefined") {
    return;
  }
  const { register } = ServiceWorkerContainer.prototype;
  ServiceWorkerContainer.prototype.register = function (...given: Parameters<typeof register>) {
    window.listAtRegister ??= {
      rows: document.querySelectorAll("tr[data-record]").length,
      empty: document.querySelector(".library-list .empty")?.textContent ?? null,
    };
    return register.apply(this, given);
  };
}

async function listFirst(at: Scenario): Promise<void> {
  at.site.folder = packaged;
  const papers = Array.from({ length: 3 }, (_, n) => ({ item: newId(), title: `Paper ${n}` }));
  await createAt(at.user, papers);
  const page = at.way.hold(/^GET .*\/changes$/);
  await at.launch();
  await at.context.addInitScript(notesTheList);
  const tab = await at.tab();
  await at.signIn(tab);
  await page.caught;
  await tab.getByText("The entries appear when the library is loaded.").waitFor();
  await sleep(3_000);
  const found = await tab.evaluate(async () => {
    return (await navigator.serviceWorker.getRegistration()) !== undefined;
  });
  at.holds(
    !found && !at.site.asked.includes("/sw.js"),
    "the client is not stored while the first list loads",
    { found, asked: at.site.asked.filter((path) => !path.startsWith("/assets/")) },
  );
  await notReady(tab).waitFor();
  page.release();
  await tab.locator("tr[data-record]").first().waitFor({ timeout: limits.sync });
  await at.kept(tab);
  const list = await tab.evaluate(() => window.listAtRegister);
  at.holds(
    list !== undefined && list.rows > 0,
    "the list shows a row when the page stores the client",
    list,
  );
  await notReady(tab).waitFor({ state: "hidden" });
}

async function firstVisit(at: Scenario): Promise<{ tab: Tab; page: { release: () => void } }> {
  const page = at.way.hold(/^GET .*\/changes$/);
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await page.caught;
  await tab.getByText("The library loads").waitFor();
  return { tab, page };
}

async function tooOldAtFirst(at: Scenario): Promise<void> {
  const { tab, page } = await firstVisit(at);
  at.site.folder = folders.second;
  at.way.lowest = 2;
  page.release();
  await at.notice(tab, "This version is too old for the server");
  await until("the look of the client after a 426", () => at.site.asked.includes("/sw.js"), "look");
  await tab.getByRole("button", { name: "Update now" }).waitFor();
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
}

async function endedAtFirst(at: Scenario): Promise<void> {
  const { tab, page } = await firstVisit(at);
  await (await accountPage(at.user)).end();
  page.release();
  await at.notice(tab, "You are signed out");
  await at.kept(tab, "look");
  at.holds(
    (await tab.getByText("The library loads").count()) === 1,
    "a page whose session ended stores the client without a list",
  );
}

async function noLibraryAtFirst(at: Scenario): Promise<void> {
  const { tab, page } = await firstVisit(at);
  at.way.refuses = { what: /\/changes(\?|$)/, status: 404 };
  page.release();
  await at.kept(tab, "look");
  at.holds(
    at.way.answers.some((answer) => /\/changes 404$/.test(answer)) &&
      (await tab.getByText("The library is loaded").count()) === 0,
    "a page whose library the server refuses stores the client without a list",
    at.way.answers.filter((answer) => /\/changes /.test(answer)),
  );
}

async function workerOfAnotherTab(at: Scenario): Promise<void> {
  const { library } = await programIn(stage, at.user);
  const groups = await stage.groupsOf(at.user);
  const rules = { libraryEditing: "members", fileEditing: "members" };
  await groups("POST", "", { groupID: crypto.randomUUID(), name: "Rivers", ...rules });
  const page = at.way.hold(new RegExp(`^GET /v1/libraries/${library}/changes$`));
  await at.launch();
  await at.context.addInitScript(notesTheList);
  const one = await at.tab();
  await at.signIn(one);
  await page.caught;
  const two = await at.tab();
  await at.isOpen(two);
  await press(two, /^Rivers/);
  await at.loaded(two);
  await at.kept(two);
  const [first, second] = await Promise.all(
    [one, two].map((tab) => tab.evaluate(() => window.listAtRegister !== undefined)),
  );
  at.holds(!first && second === true, "only the tab with its list has stored the client", {
    first,
    second,
  });
  at.holds(
    (await one.getByText("The library loads").count()) === 1 && (await notReady(one).count()) === 1,
    "a tab without its list is not ready when another tab stores the client",
  );
  page.release();
  await at.loaded(one);
  await at.becomesEqual(
    () => notReady(one).count(),
    0,
    "a tab that takes the worker of another tab knows that the client is stored",
    "look",
  );
}

async function accountPage(user: string) {
  const to = await stage.programOf(user);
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
  await askLibraries(tab);
  await at.notice(tab, "You are signed out, and 2 changes wait");
  await at.picture(tab, "signed-out-with-work");
  await tab.goto(at.site.origin);
  await at.notice(tab, "You are signed out, and 2 changes wait");
  at.way.stop();
  await press(tab, "Sign in");
  await tab.getByText(/The server did not answer/).waitFor();
  await at.isOpen(tab);
  await at.way.start();
  const health = at.way.hold(/^GET \/health\/live$/);
  await press(tab, "Sign in");
  await health.caught;
  await tab.getByText(/The server did not answer/).waitFor({ state: "hidden" });
  await tab.getByText(/The server did not answer/).waitFor();
  health.release();
  await at.signIn(tab);
  at.way.cut = null;
  await at.arrive("mine", 2);
  await synced(tab);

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
  await Promise.all([tab, two].map(askLibraries));
  for (const each of [tab, two]) {
    await each.getByText(/2 changes had not reached the server/).waitFor();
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
  await tab.getByText(/The copy on this device is deleted/).waitFor();
}

async function twoAccounts(at: Scenario): Promise<void> {
  const other = `${at.user}b`;
  await server.addUser(other);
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
  await until("the end of the work", async () => (await at.use(guest, "state")).saved);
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
  await next.getByRole("heading", { name: "Choose an account" }).waitFor();
  await at.becomesEqual(
    () => next.getByRole("button", { name: /^Account / }).count(),
    2,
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
  const to = await stage.programOf(at.user);
  const library = (await at.use(tab, "library")) as LibraryId;
  await until("the text of the file at the server", async () => {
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
  const to = await stage.programOf(user);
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
  await until("a quiet sync", async () => (await at.use(tab, "list", items)).total === items);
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
  const wanted = [
    ...["base-uri", "connect-src", "form-action", "frame-src", "img-src", "media-src"],
    ...["object-src", "script-src", "style-src", "worker-src"],
  ];
  const refused = await tab.evaluate(
    async ([away, wanted, ms]) => {
      const found = new Set<string>();
      document.addEventListener("securitypolicyviolation", ({ effectiveDirective }) => {
        found.add(effectiveDirective.replace(/-(elem|attr)$/, ""));
      });
      const put = <K extends keyof HTMLElementTagNameMap>(
        tag: K,
        given: Record<string, string>,
      ) => {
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
      const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const all = async (directives: readonly string[]) => {
        const ends = performance.now() + ms;
        while (!directives.every((one) => found.has(one)) && performance.now() < ends) {
          await rest(50);
        }
      };
      await all(wanted.filter((one) => one !== "form-action"));
      try {
        put("form", { action: `${location.origin}/blank` }).submit();
      } catch {}
      await all(wanted);
      await rest(1_000);
      return [...found].sort();
    },
    [away, wanted, limits.page] as const,
  );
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
  const framed = async () => {
    const { length } = at.site.asked;
    const page = await at.context.newPage();
    await page.goto(originOf(foreign));
    await until("the page in a frame", () => at.site.asked.length > length);
    const isLoaded = () => at.site.asked.slice(length).some((path) => path.startsWith("/assets/"));
    return { page, isLoaded };
  };
  at.site.policy = full;
  const { page, isLoaded } = await framed();
  await sleep(2_000);
  at.holds(!isLoaded(), "a foreign page cannot frame the client");
  at.site.policy = (policy) => policy.replace(/ frame-ancestors [^;]*;/, "");
  await at.becomes(
    (await framed()).isLoaded,
    (is) => is,
    "a foreign page can frame the client without the policy",
  );
  at.site.policy = full;
  const opened = at.context.waitForEvent("page");
  await page.evaluate((origin) => {
    window.open(origin);
  }, at.site.origin);
  const own = await opened;
  await own.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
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
  await tab.locator(`.sidebar [title="${unprotected}"]`).waitFor();
  await press(tab, "This device");
  await tab.getByRole("dialog", { name: "This device" }).getByText(unprotected).waitFor();
  await at.picture(tab, "a-copy-that-the-browser-may-delete");
  await press(tab, "Close");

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
  await until("a copy that is broken", () =>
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
  await until("the new build", async () => {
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
  await until("a try of the first install", () => at.site.asked.some((path) => missing.test(path)));
  await until("the end of the first install", () =>
    tab.evaluate(async () => (await navigator.serviceWorker.getRegistration()) === undefined),
  );
  return tab;
}

async function cutInstall(at: Scenario): Promise<void> {
  const tab = await firstInstallFails(at);
  await notReady(tab).waitFor();
  at.site.missing = null;
  await askLibraries(tab);
  await at.kept(tab);
  await notReady(tab).waitFor({ state: "hidden" });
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
  await until("two more tries", () => tries() >= before + 2);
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
  await tab.getByRole("button", { name: "Update now" }).waitFor();
  await sleep(1_000);
  at.holds((await at.build(tab)) === before, "the first worker does not load the page again");
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
  await at.arrive("waits", 2);
}

async function besideRequests(at: Scenario): Promise<void> {
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  at.site.folder = folders.second;
  await at.askForUpdate(tab);
  await at.notice(tab, isReady);
  await tab.evaluate((api) => {
    const worker = new Worker("/asks.js");
    window.addEventListener("click", () => worker.postMessage(api), { capture: true, once: true });
  }, at.way.origin);
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);
}

async function besideNoAnswer(at: Scenario): Promise<void> {
  await at.launch();
  const tab = await at.tab();
  await at.signIn(tab);
  await at.loaded(tab);
  await at.kept(tab);
  at.site.folder = folders.second;
  await at.askForUpdate(tab);
  await at.notice(tab, isReady);
  const settings = at.site.hold(/^\/config\.json$/);
  await tab.reload();
  await settings.caught;
  await at.notice(tab, isReady);
  await press(tab, "Update now");
  await onBuild(at, tab, folders.second);

  at.site.folder = folders.third;
  await at.askForUpdate(tab);
  await at.notice(tab, isReady);
  const file = at.site.hold(/^\/assets\/of-another-build\.js$/);
  await tab.evaluate(() => {
    fetch("/assets/of-another-build.js").catch(() => {});
  });
  await file.caught;
  await press(tab, "Update now");
  await at.notice(tab, "The update has not started");
  await tab.getByRole("button", { name: "Reload" }).waitFor();
  await at.picture(tab, "an-update-that-is-late");
  file.release();
  await onBuild(at, tab, folders.third);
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

const scenarios: Partial<Record<Name, (at: Scenario) => Promise<void>>> = {
  // Only Chromium lets a trial set the space of a site.
  ...(browser === "chromium" ? { "an update on a full disk": fullDisk } : {}),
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
  "an update beside requests to the server": besideRequests,
  "an update beside an answer that never comes": besideNoAnswer,
  "an update of the worker alone": workerAlone,
  "a stored copy that stays": copyThatStays,
  "a file that is being stored": fileBeingStored,
  "a device that is not ready": notReadyYet,
  "the first list comes first": listFirst,
  "a first visit that is too old": tooOldAtFirst,
  "a first visit whose session ends": endedAtFirst,
  "a first visit that gets no library": noLibraryAtFirst,
  "the worker of another tab": workerOfAnotherTab,
  "a library screen that does not load": libraryNotLoaded,
};
await stage.run(scenarios, (name) => new Scenario(name));
report(given, [stage], [JSON.stringify(numbers, null, 1)]);
