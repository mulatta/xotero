import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { call } from "../src/api/call.ts";
import type {
  AccessToken,
  LibraryId,
  ListedSession,
  RecordId,
  RouteName,
} from "../src/api/generated.ts";
import type { AccountDir } from "../src/host/disk.ts";
import type { Begun, Device as DevicePage } from "./accounts-page.ts";
import { isExpected } from "./check.ts";
import type { Trial } from "./page.ts";
import { bundle, childrenOf, killTree, openServer } from "./place.ts";
import { chances, closeServer, listen, openFiles, originOf } from "./proxy.ts";

interface Dialog {
  type(): string;
  dismiss(): Promise<void>;
}
interface Tab {
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  evaluate<R, A>(work: (given: A) => R, given: A): Promise<Awaited<R>>;
  waitForFunction(work: () => boolean): Promise<unknown>;
  waitForURL(url: RegExp): Promise<void>;
  waitForSelector(selector: string): Promise<unknown>;
  url(): string;
  fill(selector: string, value: string): Promise<void>;
  check(selector: string): Promise<void>;
  click(selector: string): Promise<void>;
  readonly mouse: { click(x: number, y: number): Promise<void> };
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  on(event: "dialog", heard: (dialog: Dialog) => void): void;
  isClosed(): boolean;
  close(options?: { runBeforeUnload: boolean }): Promise<void>;
}
interface Context {
  newPage(): Promise<Tab>;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "chromium" },
    only: { type: "string", default: "" },
    kills: { type: "string", default: "8" },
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

const work = mkdtempSync(join(tmpdir(), "accounts-"));
const out = given.out ?? join(work, "out");
mkdirSync(out, { recursive: true });
const pages = join(work, "pages");
const patience = 60_000;
const password = "correct horse battery";
const isDropped =
  /^Failed to load resource|Cross-Origin Request Blocked: .*CORS request did not succeed|favicon\.ico/;

const [key, cert] = [join(work, "key.pem"), join(work, "cert.pem")];
await promisify(execFile)("openssl", [
  ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
  ...["-subj", "/CN=trial", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"],
  ...["-keyout", key, "-out", cert],
]);
await bundle("accounts-page.ts", pages);
const files = await openFiles(pages, { key: readFileSync(key), cert: readFileSync(cert) });
const home = join(work, "server");
mkdirSync(home);
const server = await openServer({ home, logs: out, uiOrigins: files.origin });
const app = `${files.origin}/`;

class Front {
  readonly asked: string[] = [];
  readonly answers: string[] = [];
  cut: RegExp | null = null;
  origin = "";
  #hold: { what: RegExp; caught(): void; released: Promise<void> } | null = null;
  #server: http.Server | null = null;

  async open(): Promise<this> {
    this.#server = await listen((request, response) => {
      this.#pass(request, response).catch(() => request.socket.destroy());
    });
    this.origin = originOf(this.#server);
    return this;
  }

  hold(what: RegExp): { caught: Promise<void>; release(): void } {
    const [caught, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    this.#hold = { what, caught: caught.resolve, released: released.promise };
    return { caught: caught.promise, release: released.resolve };
  }

  async #pass(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const { method = "GET", url = "/", headers } = request;
    const what = `${method} ${url.split("?")[0]}`;
    this.asked.push(what);
    const note = (answer: number | string) => this.answers.push(`${what} ${answer}`);
    if (this.cut?.test(what)) {
      note("cut");
      request.socket.destroy();
      return;
    }
    const hold = this.#hold;
    if (hold?.what.test(what)) {
      this.#hold = null;
      hold.caught();
      await hold.released;
    }
    const { hostname, port } = new URL(server.origin);
    const passed = http.request({ hostname, port, method, path: url, headers }, (answer) => {
      note(answer.statusCode ?? 502);
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    passed.once("error", () => request.socket.destroy());
    request.pipe(passed);
  }

  close(): void {
    if (this.#server !== null) {
      closeServer(this.#server);
    }
  }
}

interface Fault {
  readonly scenario: string;
  readonly about: string;
  readonly detail?: unknown;
}
const faults: Fault[] = [];
const counts: Record<string, number> = {};
const longest = (what: string, ms: number) => {
  counts[what] = Math.max(counts[what] ?? 0, ms);
};
const count = (what: string) => {
  counts[what] = (counts[what] ?? 0) + 1;
};

type Pages = { trial: Trial; device: DevicePage };

function wordsIn(folder: string, words: readonly string[]): string[] {
  const wanted = words.flatMap((word) => [Buffer.from(word), Buffer.from(word, "utf16le")]);
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      try {
        const bytes = readFileSync(path);
        return wanted.some((word) => bytes.includes(word));
      } catch {
        return false;
      }
    });
}

class Scenario {
  readonly name: string;
  readonly front = new Front();
  readonly #profile: string;
  #context: Context | null = null;
  #words = 0;

  constructor(name: string) {
    this.name = name;
    this.#profile = join(work, name.replaceAll(/\W+/g, "-"));
  }

  wrong(about: string, detail?: unknown): void {
    faults.push({ scenario: this.name, about, detail });
  }

  holds(isRight: boolean, about: string, detail?: unknown): void {
    if (!isRight) {
      this.wrong(about, detail);
    }
  }

  async until(what: string, holds: () => Promise<boolean>, ms = patience): Promise<void> {
    const ends = Date.now() + ms;
    while (!(await holds())) {
      if (Date.now() > ends) {
        throw new Error(`${what} did not happen in ${ms / 1000} seconds`);
      }
      await sleep(50);
    }
  }

  word(): string {
    this.#words += 1;
    return `word${this.name.replaceAll(/\W+/g, "")}${this.#words}x`;
  }

  async launch(more: object = {}): Promise<void> {
    this.#context = await playwright[browser].launchPersistentContext(this.#profile, {
      headless: true,
      ignoreHTTPSErrors: true,
      args: browser === "chromium" ? ["--no-sandbox"] : [],
      ...more,
    });
  }

  async page(): Promise<Tab> {
    if (this.#context === null) {
      throw new Error("no browser runs");
    }
    const tab = await this.#context.newPage();
    tab.on("pageerror", (error) => this.wrong("a page has no error", String(error)));
    tab.on("console", (said) => {
      const text = said.text();
      if (said.type() === "error" && !isDropped.test(text) && !isExpected(text)) {
        this.wrong("a page has no error", text);
      }
    });
    await this.visit(tab);
    return tab;
  }

  async visit(tab: Tab, address = app): Promise<void> {
    await tab.goto(address);
    await tab.waitForFunction(() => window.device !== undefined);
  }

  async use<P extends keyof Pages, K extends keyof Pages[P]>(
    tab: Tab,
    page: P,
    name: K,
    ...args: Pages[P][K] extends (...args: infer A) => unknown ? A : never
  ): Promise<Awaited<Pages[P][K] extends (...args: never[]) => infer R ? R : never>> {
    const late = AbortSignal.timeout(patience);
    const answer = tab.evaluate(
      ([page, name, given]) => {
        const all = window as unknown as Record<
          string,
          Record<string, (...a: unknown[]) => unknown>
        >;
        return all[page]?.[name]?.(...given);
      },
      [page, String(name), args] as [string, string, unknown[]],
    );
    return (await Promise.race([
      answer,
      new Promise((_, reject) => {
        late.addEventListener("abort", () => reject(new Error(`${String(name)} got no answer`)));
      }),
    ])) as never;
  }

  begin(tab: Tab, account?: AccountDir): Promise<Begun> {
    return this.use(tab, "device", "begin", this.front.origin, account);
  }

  async start(account?: AccountDir): Promise<{ tab: Tab; begun: Begun }> {
    const tab = await this.page();
    return { tab, begun: await this.begin(tab, account) };
  }

  async toLogin(tab: Tab): Promise<void> {
    await this.use(tab, "device", "toLogin", this.front.origin).catch(() => {});
    await tab.waitForURL(/\/v1\/auth\/authorize\?/);
  }

  async answer(tab: Tab, user: string, remember: boolean, typed = password): Promise<void> {
    await tab.fill("#username", user);
    await tab.fill("#password", typed);
    if (remember) {
      await tab.check("#remember");
    }
    await tab.click("button[type=submit]");
  }

  async signIn(tab: Tab, user: string, remember = true, typed = password): Promise<Begun> {
    await this.toLogin(tab);
    await this.answer(tab, user, remember, typed);
    await tab.waitForURL(/[?&]code=xoc/);
    await tab.waitForFunction(() => window.device !== undefined);
    const begun = await this.begin(tab);
    this.holds(
      begun.login === "done" && begun.opened === "live",
      "a login opens the client",
      begun,
    );
    return begun;
  }

  state(tab: Tab) {
    return this.use(tab, "device", "state");
  }

  untilState(tab: Tab, session: string, more: Record<string, unknown> = {}): Promise<void> {
    return this.until(`the state ${session} ${JSON.stringify(more)}`, async () => {
      const state = await this.state(tab);
      const held = { ...state } as Record<string, unknown>;
      return (
        state?.session === session &&
        Object.entries(more).every(([name, value]) => held[name] === value)
      );
    });
  }

  async loaded(tab: Tab, library: LibraryId): Promise<void> {
    await this.until("the library", async () => {
      return (await this.use(tab, "trial", "lists", library)) === "loaded";
    });
  }

  async create(tab: Tab, library: LibraryId, title: string): Promise<RecordId> {
    const item = await this.use(tab, "trial", "newRecord", library);
    const values = { type: "book", title } as const;
    const answer = await this.use(
      tab,
      "trial",
      "edit",
      library,
      [{ type: "item.create", item, values }],
      [],
    );
    this.holds(answer.saved, "an edit is stored", answer);
    return item;
  }

  async unsent(tab: Tab, library: LibraryId): Promise<{ word: string; attachment: RecordId }> {
    await this.loaded(tab, library);
    const word = this.word();
    const attachment = await this.use(tab, "trial", "newRecord", library);
    const values = { title: "A paper" };
    await this.use(
      tab,
      "trial",
      "edit",
      library,
      [{ type: "attachment.create", attachment, parent: null, values }],
      [],
    );
    await this.until("the attachment at the server", async () => {
      return (await cellsOf(`record_id = '${attachment}'`)) > 0;
    });
    this.front.cut = /\/(commands|uploads)$/;
    await this.create(tab, library, word);
    const read = await this.use(tab, "trial", "read", library, attachment);
    if (read === null) {
      throw new Error("the attachment is not on the device");
    }
    const { answer } = await this.use(
      tab,
      "trial",
      "attach",
      library,
      attachment,
      read.unset,
      word,
      200_000,
    );
    this.holds(answer.saved, "a file is stored", answer);
    return { word, attachment };
  }

  async arrives({ word, attachment }: { word: string; attachment: RecordId }): Promise<void> {
    await this.until("the edit at the server", async () => {
      return (await cellsOf(`field = 'title' and value = '"${word}"'`)) === 1;
    });
    await this.until("the file at the server", async () => {
      return (await cellsOf(`field = 'file' and record_id = '${attachment}'`)) === 1;
    });
  }

  async isGone(tab: Tab, account: AccountDir): Promise<void> {
    const from = Date.now();
    const left = async () =>
      (await this.use(tab, "device", "storage")).filter((name) => name.includes(account));
    await this.until("the end of the deletion", async () => (await left()).length === 0).catch(
      async () => this.wrong("the browser holds nothing of the account", await left()),
    );
    longest("milliseconds until the copy was gone, at most", Date.now() - from);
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
    count("a browser was killed");
  }

  onDisk(words: readonly string[]): string[] {
    return existsSync(this.#profile) ? wordsIn(this.#profile, words) : [];
  }

  async finish(): Promise<void> {
    await this.closeBrowser().catch(() => {});
    this.front.close();
    await rm(this.#profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

const cellsOf = async (which: string) =>
  Number(await server.sql(`select count(*) from cells where ${which}`));
const homeOf = async (user: string) =>
  (await server.sql(
    `select library_id from personal_libraries p join users u on u.id = p.user_id
     where u.username = '${user}'`,
  )) as LibraryId;
const accountOf = (library: LibraryId) => library as string as AccountDir;

async function asked<T>(token: AccessToken, name: RouteName, request: object): Promise<T> {
  const result = await call({ origin: server.origin, token }, name, request as never);
  if (!result.ok) {
    throw new Error(`${name}: ${JSON.stringify(result.failure)}`);
  }
  return result.answer as T;
}

async function accountPage(user: string) {
  const body = { username: user, password, remember: false };
  const login = await call({ origin: server.origin, token: null }, "login", { body });
  if (!login.ok) {
    throw new Error(`the login of a program: ${JSON.stringify(login.failure)}`);
  }
  const token = login.answer.accessToken;
  const sessions = async () =>
    (await asked<ListedSession[]>(token, "sessions", {})).filter(({ current }) => !current);
  const id = (await sessions()).find((one) => one.remember && one.copyOrder === undefined)?.id;
  return {
    sessions,
    change: (newPassword: string) =>
      asked(token, "changePassword", { body: { currentPassword: password, newPassword } }),
    end: () => asked(token, "endSession", { params: { id }, query: {} }),
    order: () => asked(token, "endSession", { params: { id }, query: { copy: "delete" } }),
  };
}

async function newUser(name: string): Promise<LibraryId> {
  await server.addUser(name, password);
  return homeOf(name);
}

async function login(at: Scenario): Promise<void> {
  const user = "login";
  const library = await newUser(user);
  await at.launch();
  const { tab, begun } = await at.start();
  at.holds(
    begun.opened === "no account" && begun.login === "none",
    "a new device has no account",
    begun,
  );
  await at.toLogin(tab);
  await at.answer(tab, user, true, "a wrong password");
  await tab.waitForSelector("[role=alert]");
  at.holds(!/code=/.test(tab.url()), "a wrong password brings no code", tab.url());
  await tab.goBack();
  await tab.goBack().catch(() => {});
  await at.visit(tab);
  await at.begin(tab);
  const left = await at.use(tab, "device", "storage");
  at.holds(left.length === 0, "a login that was left keeps nothing", left);

  await at.signIn(tab, user);
  at.holds(tab.url() === app, "the address holds no code", tab.url());
  const kept = await at.use(tab, "device", "storage");
  at.holds(
    kept.every((name) => name.startsWith("/xotero") || name === "xotero:builds"),
    "nothing but the copy stays after a login",
    kept,
  );
  await at.loaded(tab, library);

  await at.visit(tab);
  const again = await at.begin(tab);
  at.holds(again.login === "none" && again.opened === "live", "a reload needs no login", again);
  await at.visit(tab, `${app}?code=xoc${"0".repeat(64)}&state=foreign`);
  const foreign = await at.begin(tab);
  at.holds(
    foreign.login === "refused" && foreign.opened === "live",
    "a foreign code does nothing",
    foreign,
  );
  at.holds(!at.front.asked.includes("POST /v1/auth/login"), "no password leaves the client");
  at.holds(
    at.front.asked.filter((what) => what === "POST /v1/auth/token").length === 1,
    "a code is exchanged once",
  );
}

async function endedSession(at: Scenario): Promise<void> {
  const user = "ended";
  const library = await newUser(user);
  await at.launch();
  const one = await at.page();
  await at.signIn(one, user);
  const two = (await at.start()).tab;
  const mine = await at.unsent(one, library);
  const work = { stored: true, waiting: 1, files: 1 };
  await (await accountPage(user)).end();
  await Promise.all([one, two].map((tab) => at.untilState(tab, "ended", work)));

  at.killBrowser();
  at.front.cut = /./;
  await at.launch();
  const { tab, begun } = await at.start();
  at.holds(begun.opened === "live", "a copy opens offline after the session has ended", begun);
  await at.untilState(tab, "ended", work);
  const word = at.word();
  await at.create(tab, library, word);
  await at.untilState(tab, "ended", { ...work, waiting: 2 });

  at.front.cut = null;
  const { length } = at.front.asked;
  await sleep(5_000);
  const sent = at.front.asked.slice(length).filter((what) => !what.includes("/v1/auth/refresh"));
  at.holds(sent.length === 0, "nothing is synced without a login", sent);
  await at.signIn(tab, user);
  await at.arrives(mine);
  await at.arrives({ word, attachment: mine.attachment });
  await at.untilState(tab, "live", { waiting: 0, files: 0 });
}

async function order(at: Scenario): Promise<void> {
  const user = "ordered";
  const library = await newUser(user);
  await at.launch();
  const one = await at.page();
  await at.signIn(one, user);
  const two = (await at.start()).tab;
  const { word } = await at.unsent(one, library);
  at.holds(at.onDisk([word]).length > 0, "the trial finds a word on the disk");
  const page = await accountPage(user);
  await page.order();
  const from = Date.now();
  await Promise.all([one, two].map((tab) => at.untilState(tab, "deleted")));
  longest("milliseconds until both tabs heard an order", Date.now() - from);
  await at.isGone(one, accountOf(library));
  const [listed] = await page.sessions();
  at.holds(listed?.copyOrder === "delivered", "the server knows that the order arrived", listed);
  await at.visit(two);
  const begun = await at.begin(two);
  at.holds(begun.here.length === 0 && !begun.deleted, "the account has left the device", begun);
  await at.closeBrowser();
  const left = at.onDisk([word]);
  at.holds(left.length === 0, "no file of the browser holds the edit or the file", left);
}

async function orderAfterTheEnd(at: Scenario): Promise<void> {
  const user = "later";
  const library = await newUser(user);
  await at.launch();
  const one = await at.page();
  await at.signIn(one, user);
  await at.unsent(one, library);
  const page = await accountPage(user);
  await page.end();
  await at.untilState(one, "ended", { waiting: 1, files: 1 });
  await page.order();
  await at.closeBrowser();
  await at.launch();
  const { tab, begun } = await at.start();
  if (begun.opened === "live") {
    await at.untilState(tab, "deleted");
  } else {
    at.holds(begun.opened === "deleted by order", "the start says why the copy is gone", begun);
  }
  await at.isGone(tab, accountOf(library));
}

async function lostAccess(at: Scenario): Promise<void> {
  const [owner, member] = ["owner", "member"];
  await newUser(owner);
  const own = await newUser(member);
  const ownerPage = await call({ origin: server.origin, token: null }, "login", {
    body: { username: owner, password },
  });
  const token = ownerPage.ok ? ownerPage.answer.accessToken : "";
  const groups = async (method: string, path: string, body?: object) => {
    const id = path.split("/")[1];
    const version = id && (await server.sql(`select version from groups where id = '${id}'`));
    const response = await fetch(`${server.origin}/v1/groups${path}`, {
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
  const { groupID, libraryID } = await groups("POST", "", {
    groupID: crypto.randomUUID(),
    name: "Trial",
    fileEditing: "members",
    libraryEditing: "members",
  });
  const library = libraryID as LibraryId;
  const id = await server.sql(`select id from users where username = '${member}'`);
  await groups("PUT", `/${groupID}/members/${id}`, { role: "member" });

  await at.launch();
  const tab = await at.page();
  await at.signIn(tab, member);
  const two = (await at.start()).tab;
  await at.loaded(two, library);
  const { word, attachment } = await at.unsent(tab, library);
  await groups("DELETE", `/${groupID}/members/${id}`);
  const work = { undecided: 2, waiting: 0, files: 0 };
  await Promise.all([tab, two].map((each) => at.untilState(each, "live", work)));
  const kept = await at.use(tab, "trial", "kept");
  const [edit, file] = [kept.edits[0], kept.files[0]];
  at.holds(
    edit?.why === "lost" && JSON.stringify(edit.command).includes(word),
    "the text of the edit is kept",
    kept,
  );
  at.holds(
    file?.why === "lost" && file.attachment === attachment && file.filename === `${word}.pdf`,
    "the file is kept",
    kept,
  );
  at.holds(
    (await at.use(tab, "trial", "read", library, attachment)) === null,
    "the copy of the group is gone",
  );
  at.holds((await at.use(tab, "trial", "lists", own)) === "loaded", "the other library stays");
  await at.use(
    tab,
    "device",
    "dismiss",
    kept.edits.map(({ id }) => id),
    kept.files.map(({ upload }) => upload),
  );
  await Promise.all([tab, two].map((each) => at.untilState(each, "live", { undecided: 0 })));
  await at.until("the end of the bytes", async () => {
    return !(await at.use(tab, "device", "storage")).some((name) => /\/files\/./.test(name));
  });
  await at.closeBrowser();
  const left = at.onDisk([word]);
  at.holds(left.length === 0, "nothing of a dismissed text stays on the disk", left);
}

async function signOut(at: Scenario): Promise<void> {
  const user = "leaver";
  const library = await newUser(user);
  await at.launch();
  const one = await at.page();
  await at.signIn(one, user);
  const two = await at.page();
  await at.signIn(two, user);
  const { word } = await at.unsent(one, library);
  const first = await at.use(one, "device", "losses");
  at.holds(
    first.edits.length === 1 && first.files.length === 1,
    "the question names the edit and the file",
    first,
  );
  await at.loaded(two, library);
  await at.create(two, library, at.word());
  const again = await at.use(one, "device", "signOut", first);
  if (again === "done" || again.edits.length !== 2) {
    at.wrong("a sign-out asks about an edit that came after the question", again);
    return;
  }
  const done = await at.use(one, "device", "signOut", again);
  at.holds(done === "done", "a sign-out ends", done);
  await Promise.all([one, two].map((tab) => at.untilState(tab, "none")));
  await sleep(2_000);
  await at.isGone(one, accountOf(library));
  const left = await (await accountPage(user)).sessions();
  at.holds(left.length === 0, "the session has ended at the server", left);
  await at.closeBrowser();
  at.holds(at.onDisk([word]).length === 0, "no file of the browser holds the edit or the file");
}

async function killedSignOut(at: Scenario): Promise<void> {
  const [stays, leaves] = ["stays", "leaves"];
  const [staying, leaving] = [await newUser(stays), await newUser(leaves)];
  const chance = chances(1, browser.length);
  await at.launch();
  const first = await at.page();
  await at.signIn(first, stays);
  await at.loaded(first, staying);
  for (let round = 0; round <= Number(given.kills); round += 1) {
    const tab = await at.page();
    await at.signIn(tab, leaves);
    await at.loaded(tab, leaving);
    at.front.cut = /\/commands$/;
    const word = at.word();
    await at.create(tab, leaving, word);
    const losses = await at.use(tab, "device", "losses");
    const logout = round === 0 ? at.front.hold(/^POST .*logout$/) : null;
    void at.use(tab, "device", "signOut", losses).catch(() => {});
    if (logout === null) {
      await sleep(chance() * 120);
    } else {
      await logout.caught;
    }
    at.killBrowser();
    logout?.release();
    await at.launch();
    const { tab: next, begun } = await at.start(accountOf(staying));
    at.holds(begun.opened === "live", "the other account opens", begun);
    if (round === 0) {
      at.holds(begun.here.length === 1, "an account that goes is not listed", begun);
    }
    if (begun.here.includes(accountOf(leaving))) {
      const { tab: other, begun: opened } = await at.start(accountOf(leaving));
      at.holds(opened.opened === "live", "an account is whole or gone", opened);
      await at.untilState(other, "live", { waiting: 1 });
      await at.loaded(other, leaving);
      count("killed before the sign-out was decided: the account is whole");
      await at.use(other, "device", "signOut", losses);
    } else {
      count("killed after the sign-out was decided: the next start ended the deletion");
    }
    await at.isGone(next, accountOf(leaving));
    const names = await at.use(next, "device", "storage");
    at.holds(
      names.some((name) => name.includes(staying)),
      "the other account stays",
      names,
    );
    at.front.cut = null;
    if (round === 0) {
      await at.until("the end of the session", async () => {
        return (await (await accountPage(leaves)).sessions()).every(({ remember }) => !remember);
      });
    }
  }
}

async function killedOrder(at: Scenario): Promise<void> {
  const user = "killed";
  const library = await newUser(user);
  const chance = chances(2, browser.length);
  await at.launch();
  for (let round = 0; round < Number(given.kills) / 2; round += 1) {
    const tab = await at.page();
    await at.signIn(tab, user);
    await at.loaded(tab, library);
    await (await accountPage(user)).order();
    const list = at.front.hold(/^GET \/v1\/libraries$/);
    await at.visit(tab);
    void at.begin(tab).catch(() => {});
    await list.caught;
    list.release();
    await sleep(chance() * 60);
    at.killBrowser();
    await at.launch();
    const { tab: next, begun } = await at.start();
    if (begun.opened === "live") {
      await at.untilState(next, "deleted");
      count("killed before the order arrived: the next start heard it");
    } else if (begun.deleted || begun.opened === "deleted by order") {
      count("killed while the order was carried out: the next start said so");
    } else {
      at.holds(begun.here.length === 0, "an order is carried out", begun);
      count("killed after the order was carried out");
    }
    await at.isGone(next, accountOf(library));
    await next.close();
  }
}

async function quietAndKilled(at: Scenario): Promise<void> {
  const user = "quiet";
  const library = await newUser(user);
  await at.launch();
  const first = await at.page();
  await at.signIn(first, user);
  await at.loaded(first, library);
  await at.closeBrowser();

  await at.launch({
    firefoxUserPrefs: {
      "dom.quotaManager.originWriteQuiescentThresholdMs": 80_000,
      "dom.quotaManager.originMetadataFlushCheckIntervalMs": 5_000,
    },
  });
  const { tab: one } = await at.start();
  await at.loaded(one, library);
  at.front.cut = /./;
  const word = at.word();
  await at.create(one, library, word);
  await sleep(150_000);
  at.killBrowser();

  await at.launch();
  const { tab, begun } = await at.start();
  at.holds(begun.opened === "live", "a copy that was quiet opens after a kill", begun);
  await at.untilState(tab, "live", { waiting: 1 });
  at.front.cut = null;
  await at.closeBrowser();
  await at.launch();
  await at.start();
  await at.until("the edit at the server", async () => {
    return (await cellsOf(`value = '"${word}"'`)) === 1;
  });
}

async function withoutTheBox(at: Scenario, user = "guest", options = {}): Promise<void> {
  const library = await newUser(user);
  await at.launch(options);
  const one = await at.page();
  await at.signIn(one, user, false);
  const { word, attachment } = await at.unsent(one, library);
  await at.untilState(one, "live", { stored: false, saved: false, waiting: 1, files: 1 });
  const isEmpty = async (tab: Tab) => {
    const names = await at.use(tab, "device", "storage");
    at.holds(names.length === 0, "nothing is written without the box", names);
  };
  await isEmpty(one);

  const dialogs: string[] = [];
  one.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await one.mouse.click(5, 5);
  await one.close({ runBeforeUnload: true });
  await at.until("the warning", async () => dialogs.length === 1);
  at.holds(dialogs[0] === "beforeunload" && !one.isClosed(), "the tab warns and stays", dialogs);
  at.front.cut = null;
  await at.arrives({ word, attachment });
  await at.untilState(one, "live", { saved: true });

  const two = await at.page();
  await at.signIn(two, user, false);
  await at.unsent(two, library);
  const losses = await at.use(one, "device", "losses");
  const [others] = Object.values(losses.others);
  at.holds(
    losses.edits.length === 0 && others?.edits.length === 1 && others.files.length === 1,
    "a sign-out asks about the work of the other tab",
    losses,
  );
  at.holds((await at.use(one, "device", "signOut", losses)) === "done", "a sign-out ends");
  await Promise.all([one, two].map((tab) => at.untilState(tab, "none")));
  await isEmpty(two);
  const left = await (await accountPage(user)).sessions();
  at.holds(left.length === 0, "the sessions of both tabs have ended", left);
  await one.close({ runBeforeUnload: true });
  await at.until("the end of the tab", async () => one.isClosed());
  at.holds(dialogs.length === 1, "a tab without work closes without a warning", dialogs);
  await at.closeBrowser();
  const found = at.onDisk([word]);
  at.holds(found.length === 0, "no file of the browser holds the edit or the file", found);
}

const privateWindow = (at: Scenario) =>
  withoutTheBox(at, "private", {
    firefoxUserPrefs: { "browser.privatebrowsing.autostart": true },
  });

async function twoAccounts(at: Scenario): Promise<void> {
  const [first, second] = ["first", "second"];
  const [mine, other] = [await newUser(first), await newUser(second)];
  await at.launch();
  const one = await at.page();
  await at.signIn(one, first);
  const work = await at.unsent(one, mine);
  const newPassword = "another long password";
  await (await accountPage(first)).change(newPassword);
  await at.untilState(one, "ended", { waiting: 1, files: 1 });
  at.front.cut = null;

  const two = await at.page();
  await at.toLogin(two);
  await at.answer(two, second, true);
  await two.waitForURL(/[?&]code=xoc/);
  await two.waitForFunction(() => window.device !== undefined);
  const begun = await at.begin(two);
  at.holds(begun.opened === "live", "a second account signs in", begun);
  await at.loaded(two, other);
  const word = at.word();
  await at.create(two, other, word);
  await at.until("the edit of the second account", async () => {
    return (await cellsOf(`library_id = '${other}' and value = '"${word}"'`)) === 1;
  });
  await sleep(3_000);
  at.holds(
    (await cellsOf(`value = '"${work.word}"'`)) === 0,
    "no session sends the edit of another account",
  );
  const { here } = (await at.start(accountOf(mine))).begun;
  at.holds(here.length === 2, "the device lists both accounts", here);

  await at.use(two, "device", "signOut", await at.use(two, "device", "losses"));
  await at.isGone(one, accountOf(other));
  await at.untilState(one, "ended", { waiting: 1, files: 1 });
  await at.signIn(one, first, true, newPassword);
  await at.arrives(work);
  const by = await server.sql(
    `select username from cells join users on users.id = account_id where value = '"${work.word}"'`,
  );
  at.holds(by === first, "an edit goes out with a session of its account", by);
}

const scenarios: Record<string, (at: Scenario) => Promise<void>> = {
  ...(browser === "firefox" ? { "a quiet copy that is killed": quietAndKilled } : {}),
  "a login through the page of the server": login,
  "an ended session": endedSession,
  "an order to delete the copy": order,
  "an order after the session has ended": orderAfterTheEnd,
  "lost access to a group": lostAccess,
  "a sign-out": signOut,
  "a sign-out that is killed": killedSignOut,
  "an order that is killed": killedOrder,
  "without the box": withoutTheBox,
  ...(browser === "firefox" ? { "without the box in a private window": privateWindow } : {}),
  "two accounts on one device": twoAccounts,
};
const waiting = Object.entries(scenarios).filter(([name]) => name.includes(given.only));
const passed: string[] = [];

async function play(): Promise<void> {
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    const [name, run] = next;
    const at = new Scenario(name);
    const before = faults.length;
    const from = Date.now();
    await at.front.open();
    try {
      await run(at);
    } catch (failure) {
      at.wrong("the trial did its work", String(Object(failure).stack ?? failure));
    } finally {
      writeFileSync(join(out, `${name.replaceAll(" ", "-")}.txt`), at.front.answers.join("\n"));
      await at.finish();
    }
    const isRight = !faults.slice(before).some(({ scenario }) => scenario === name);
    passed.push(
      `${isRight ? "right" : "WRONG"} ${name}, ${Math.round((Date.now() - from) / 1000)} s`,
    );
  }
}

try {
  await Promise.all([play(), play(), play()]);
} finally {
  files.close();
  await server.close();
  childrenOf(process.pid).forEach(killTree);
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
console.log(`${browser}\n${passed.join("\n")}`);
console.log(JSON.stringify(counts, null, 1));
if (faults.length > 0) {
  console.log(JSON.stringify(faults, null, 1).slice(0, 20_000));
}
process.exit(faults.length === 0 ? 0 : 1);
