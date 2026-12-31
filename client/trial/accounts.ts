import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Plugin } from "vite";
import { call } from "../src/api/call.ts";
import type {
  AccessToken,
  LibraryId,
  ListedSession,
  RecordId,
  RouteName,
  Tokens,
} from "../src/api/generated.ts";
import type { AccountDir } from "../src/host/disk.ts";
import type { Parting } from "../src/host/parting.ts";
import type { Begun, Device as DevicePage } from "./accounts-page.ts";
import { askPage, type Tab } from "./browser.ts";
import { isExpected } from "./check.ts";
import { until } from "./limits.ts";
import type { Trial as TrialPage } from "./page.ts";
import { administrator, bundle, password } from "./place.ts";
import { chances } from "./proxy.ts";
import { askLibraries, Device, logIn, options, report, Stage, Trial } from "./stage.ts";

const { values: given } = parseArgs({
  options: { ...options, kills: { type: "string", default: "8" } },
});

const names = [
  "a quiet copy that is killed",
  "a login through the page of the server",
  "an ended session",
  "an order to delete the copy",
  "an order after the session has ended",
  "lost access to a group",
  "a sign-out",
  "a text that comes late in a sign-out",
  "a sign-out that is killed",
  "an order that is killed",
  "without the box",
  "without the box in a private window",
  "two accounts on one device",
  "a disabled account",
] as const;
type Name = (typeof names)[number];
const marks = "mark: (how) => mark(home, how)";
const withHeldDecision = (): Plugin[] => [
  {
    name: "trial: a lock that holds the decision of a sign-out",
    enforce: "pre",
    transform: (code, id) => {
      if (!/src\/host\/disk\.ts$/.test(id)) {
        return null;
      }
      if (!code.includes(marks)) {
        throw new Error(`${id} has no ${marks}`);
      }
      const held = 'mark: (how) => navigator.locks.request("the decision", () => mark(home, how))';
      return code.replace(marks, held);
    },
  },
];
const stage = await Stage.open(given, {
  name: "accounts",
  names,
  build: (folder) => bundle("accounts-page.ts", folder, withHeldDecision),
  isExpected,
});
const { server } = stage;
const browser = stage.browser.name;

const counts: Record<string, number> = {};
const longest = (what: string, ms: number) => {
  counts[what] = Math.max(counts[what] ?? 0, ms);
};
const count = (what: string) => {
  counts[what] = (counts[what] ?? 0) + 1;
};

type Pages = { trial: TrialPage; device: DevicePage };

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

class Scenario extends Trial {
  readonly #device = new Device(this);
  #words = 0;

  constructor(name: string) {
    super(stage, name);
    // The page of this trial registers no policy for trusted types, as the client does.
    this.site.policy = (policy) => policy.replace(/; require-trusted-types-for.*/, "");
  }

  get app(): string {
    return `${this.site.origin}/`;
  }

  word(): string {
    this.#words += 1;
    return `word${this.name.replaceAll(/\W+/g, "")}${this.#words}x`;
  }

  launch(more: object = {}): Promise<void> {
    return this.#device.launch(more);
  }

  async page(): Promise<Tab> {
    const tab = await this.#device.newTab();
    await tab.waitForFunction(() => window.device !== undefined);
    return tab;
  }

  async visit(tab: Tab, address = this.app): Promise<void> {
    await tab.goto(address);
    await tab.waitForFunction(() => window.device !== undefined);
  }

  use<P extends keyof Pages, K extends keyof Pages[P]>(
    tab: Tab,
    page: P,
    name: K,
    ...args: Pages[P][K] extends (...args: infer A) => unknown ? A : never
  ): Promise<Awaited<Pages[P][K] extends (...args: never[]) => infer R ? R : never>> {
    return askPage(tab, page, String(name), args, name === "attach" ? "file" : "page") as never;
  }

  begin(tab: Tab, account?: AccountDir): Promise<Begun> {
    return this.use(tab, "device", "begin", this.way.origin, account);
  }

  async start(account?: AccountDir): Promise<{ tab: Tab; begun: Begun }> {
    const tab = await this.page();
    return { tab, begun: await this.begin(tab, account) };
  }

  async toLogin(tab: Tab): Promise<void> {
    await this.use(tab, "device", "toLogin", this.way.origin).catch(() => {});
    await tab.waitForURL(/\/v1\/auth\/authorize\?/);
  }

  async signIn(tab: Tab, user: string, remember = true, typed = password): Promise<Begun> {
    await this.toLogin(tab);
    await logIn(tab, user, { remember, typed });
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
    const isReached = async () => {
      const state = await this.state(tab);
      const held = { ...state } as Record<string, unknown>;
      return (
        state?.session === session &&
        Object.entries(more).every(([name, value]) => held[name] === value)
      );
    };
    return until(`the state ${session} ${JSON.stringify(more)}`, isReached, "sync");
  }

  async loaded(tab: Tab, library: LibraryId): Promise<void> {
    const isLoaded = async () => (await this.use(tab, "trial", "lists", library)) === "loaded";
    await until("the library", isLoaded, "sync");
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
    const isThere = async () => (await cellsOf(`record_id = '${attachment}'`)) > 0;
    await until("the attachment at the server", isThere, "sync");
    this.way.cut = /\/(commands|uploads)$/;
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
    const isOne = (which: string) => async () => (await cellsOf(which)) === 1;
    await until("the edit at the server", isOne(`field = 'title' and value = '"${word}"'`), "sync");
    await until(
      "the file at the server",
      isOne(`field = 'file' and record_id = '${attachment}'`),
      "file",
    );
  }

  async isGone(tab: Tab, account: AccountDir): Promise<void> {
    const from = Date.now();
    const left = async () =>
      (await this.use(tab, "device", "storage")).filter((name) => name.includes(account));
    await until("the end of the deletion", async () => (await left()).length === 0).catch(
      async () => this.holds(false, "the browser holds nothing of the account", await left()),
    );
    longest("milliseconds until the copy was gone, at most", Date.now() - from);
  }

  async textsElsewhere(asker: Tab, other: Tab): Promise<void> {
    const typed = async () => {
      const from = Date.now();
      const asked = await this.use(asker, "device", "losses");
      return { ...elsewhereIn(asked), ms: Date.now() - from };
    };
    await this.use(asker, "device", "typed", 5);
    await this.use(other, "device", "typed", 2);
    const counted = await typed();
    this.holds(
      counted.open === 2 && counted.silent === 0 && counted.ms < 1_500,
      "the question counts the texts that another tab could not save, and does not wait",
      counted,
    );
    const accepted = await this.use(asker, "device", "losses");
    await this.use(other, "device", "typed", 3);
    const again = await this.use(asker, "device", "signOut", accepted);
    this.holds(
      again !== "done" && elsewhereIn(again).open === 3,
      "a sign-out asks about a text that came after the question",
      again,
    );
    await this.use(other, "device", "typed", "no answer");
    const silent = await typed();
    this.holds(
      silent.open === 0 && silent.silent === 1 && silent.ms >= 900 && silent.ms < 4_000,
      "a tab that does not answer within two seconds may hold text",
      silent,
    );
    await this.use(asker, "device", "typed", 0);
    await this.use(other, "device", "typed", 0);
  }

  closeBrowser(): Promise<void> {
    return this.#device.closeBrowser();
  }

  killBrowser(): void {
    this.#device.killBrowser();
    count("a browser was killed");
  }

  onDisk(words: readonly string[]): string[] {
    const { profile } = this.#device;
    return existsSync(profile) ? wordsIn(profile, words) : [];
  }
}

function elsewhereIn({ tab, texts }: Parting): { open: number; silent: number } {
  const others = Object.entries(texts).flatMap(([one, held]) => (one === tab ? [] : [held]));
  return {
    open: others.reduce((sum, held) => sum + (held?.open ?? 0), 0),
    silent: others.filter((held) => held === null).length,
  };
}

const cellsOf = async (which: string) =>
  Number(await server.sql(`select count(*) from cells where ${which}`));
const homeOf = async (user: string) =>
  (await server.sql(
    `select library_id from personal_libraries p join users u on u.id = p.user_id
     where u.username = '${user}'`,
  )) as LibraryId;
const accountOf = (library: LibraryId) => library as string as AccountDir;

async function asked<T>(token: AccessToken | null, name: RouteName, request: object): Promise<T> {
  const result = await call({ origin: server.origin, token }, name, request as never);
  if (!result.ok) {
    throw new Error(`${name}: ${JSON.stringify(result.failure)}`);
  }
  return result.answer as T;
}

async function accountPage(user: string) {
  const { token } = await stage.programOf(user);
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

async function setDisabled(user: string, disabled: boolean): Promise<void> {
  const body = { ...administrator, remember: false };
  const { accessToken } = await asked<Tokens>(null, "login", { body });
  const id = await server.sql(`select id from users where username = '${user}'`);
  const { status } = await fetch(`${server.origin}/v1/admin/users/${id}`, {
    method: "PATCH",
    headers: {
      "Xotero-Client": "1",
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ disabled }),
  });
  if (status !== 204) {
    throw new Error(`the administrator got ${status}`);
  }
}

async function newUser(name: string): Promise<LibraryId> {
  await server.addUser(name);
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
  await logIn(tab, user, { typed: "a wrong password" });
  await tab.getByRole("alert").waitFor();
  at.holds(!/code=/.test(tab.url()), "a wrong password brings no code", tab.url());
  await tab.goBack();
  await tab.goBack().catch(() => {});
  await at.visit(tab);
  await at.begin(tab);
  const left = await at.use(tab, "device", "storage");
  at.holds(left.length === 0, "a login that was left keeps nothing", left);

  await at.signIn(tab, user);
  at.holds(tab.url() === at.app, "the address holds no code", tab.url());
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
  await at.visit(tab, `${at.app}?code=xoc${"0".repeat(64)}&state=foreign`);
  const foreign = await at.begin(tab);
  at.holds(
    foreign.login === "refused" && foreign.opened === "live",
    "a foreign code does nothing",
    foreign,
  );
  at.holds(!at.way.asked.includes("POST /v1/auth/login"), "no password leaves the client");
  at.holds(
    at.way.asked.filter((what) => what === "POST /v1/auth/token").length === 1,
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
  at.way.cut = /./;
  await at.launch();
  const { tab, begun } = await at.start();
  at.holds(begun.opened === "live", "a copy opens offline after the session has ended", begun);
  await at.untilState(tab, "ended", work);
  const word = at.word();
  await at.create(tab, library, word);
  await at.untilState(tab, "ended", { ...work, waiting: 2 });

  at.way.cut = null;
  const { length } = at.way.asked;
  await sleep(5_000);
  const sent = at.way.asked.slice(length).filter((what) => !what.includes("/v1/auth/refresh"));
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
  const groups = await stage.groupsOf(owner);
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
  await at.becomes(
    () => at.use(tab, "trial", "read", library, attachment),
    (read) => read === null,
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
  await until("the end of the bytes", async () => {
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
  await at.textsElsewhere(one, two);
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
    at.holds(false, "a sign-out asks about an edit that came after the question", again);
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

async function lateText(at: Scenario): Promise<void> {
  const user = "late";
  const library = await newUser(user);
  await at.launch();
  const one = await at.page();
  await at.signIn(one, user);
  const { tab: two } = await at.start();
  const three = await at.page();
  await at.signIn(three, user, false);
  const tabs = [one, two, three];
  await Promise.all(tabs.map((tab) => at.loaded(tab, library)));
  await Promise.all(tabs.map((tab) => at.use(tab, "device", "typed", 0)));

  const first = await at.use(one, "device", "losses");
  await at.use(two, "device", "typed", 1, true);
  const again = await at.use(one, "device", "signOut", first);
  at.holds(
    again !== "done" && elsewhereIn(again).open === 1,
    "a text that a tab of the copy gets after its answer is asked about",
    again,
  );
  if (again === "done") {
    return;
  }
  await at.use(two, "device", "typed", 0);
  await at.use(two, "device", "typed", 1);
  const replaced = await at.use(one, "device", "signOut", again);
  at.holds(
    replaced !== "done",
    "a text in the place of one that the user accepted is asked about",
    replaced,
  );
  await Promise.all(tabs.map((tab) => at.untilState(tab, "live", { stayed: false })));
  if (replaced === "done") {
    return;
  }

  await at.use(one, "device", "holdDecision");
  await at.use(three, "device", "typed", 1, true);
  const leaving = at.use(one, "device", "signOut", replaced);
  await at.becomesEqual(
    () => at.use(three, "device", "open"),
    1,
    "the tab without the box gets a text once it has answered the first tab",
  );
  const between = await at.use(two, "device", "losses");
  at.holds(
    elsewhereIn(between).open === 1,
    "another tab asks before the first sign-out is decided, and hears of the new text",
    between,
  );
  await at.use(one, "device", "releaseDecision");
  const ends = await leaving;
  at.holds(ends === "done", "a sign-out ends", ends);
  await Promise.all([one, two].map((tab) => at.untilState(tab, "none")));
  await at.untilState(three, "live", { stayed: true });
  await at.becomesEqual(
    () => at.use(one, "device", "staying"),
    1,
    "the tab that signed out hears that a tab without the box stayed",
  );
  await at.isGone(one, accountOf(library));
  const last = await at.use(three, "device", "losses");
  at.holds((await at.use(three, "device", "signOut", last)) === "done", "it signs out later");
  await at.untilState(three, "none");
  const left = await (await accountPage(user)).sessions();
  at.holds(left.length === 0, "the sessions of all tabs have ended", left);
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
    at.way.cut = /\/commands$/;
    const word = at.word();
    await at.create(tab, leaving, word);
    const losses = await at.use(tab, "device", "losses");
    const logout = round === 0 ? at.way.hold(/^POST .*logout$/) : null;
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
    at.way.cut = null;
    if (round === 0) {
      await until("the end of the session", async () => {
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
    const list = at.way.hold(/^GET \/v1\/libraries$/);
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
  at.way.cut = /./;
  const word = at.word();
  await at.create(one, library, word);
  await sleep(150_000);
  at.killBrowser();

  await at.launch();
  const { tab, begun } = await at.start();
  at.holds(begun.opened === "live", "a copy that was quiet opens after a kill", begun);
  await at.untilState(tab, "live", { waiting: 1 });
  at.way.cut = null;
  await at.closeBrowser();
  await at.launch();
  await at.start();
  const isThere = async () => (await cellsOf(`value = '"${word}"'`)) === 1;
  await until("the edit at the server", isThere, "sync");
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
  await until("the warning", async () => dialogs.length === 1);
  at.holds(dialogs[0] === "beforeunload" && !one.isClosed(), "the tab warns and stays", dialogs);
  at.way.cut = null;
  await at.arrives({ word, attachment });
  await at.untilState(one, "live", { saved: true });

  const two = await at.page();
  await at.signIn(two, user, false);
  await at.textsElsewhere(one, two);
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
  await until("the end of the tab", async () => one.isClosed());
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
  at.way.cut = null;

  const two = await at.page();
  await at.toLogin(two);
  await logIn(two, second);
  await two.waitForURL(/[?&]code=xoc/);
  await two.waitForFunction(() => window.device !== undefined);
  const begun = await at.begin(two);
  at.holds(begun.opened === "live", "a second account signs in", begun);
  await at.loaded(two, other);
  const word = at.word();
  await at.create(two, other, word);
  const isThere = async () =>
    (await cellsOf(`library_id = '${other}' and value = '"${word}"'`)) === 1;
  await until("the edit of the second account", isThere, "sync");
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

async function disabledAccount(at: Scenario): Promise<void> {
  const user = "disabled";
  const library = await newUser(user);
  await at.launch();
  const guest = await at.page();
  await at.signIn(guest, user, false);
  const one = await at.page();
  await at.signIn(one, user);
  const { word } = await at.unsent(one, library);
  await setDisabled(user, true);
  await Promise.all([one, guest].map(askLibraries));
  await at.untilState(one, "deleted");
  await at.isGone(one, accountOf(library));
  await at.untilState(guest, "ended", { stored: false });
  await at.closeBrowser();
  const left = at.onDisk([word]);
  at.holds(left.length === 0, "no file of the browser holds the edit or the file", left);

  await setDisabled(user, false);
  at.way.cut = null;
  await at.launch();
  const away = await at.page();
  await at.signIn(away, user);
  const lost = await at.unsent(away, library);
  await (await accountPage(user)).end();
  await askLibraries(away);
  await at.untilState(away, "ended", { waiting: 1, files: 1 });
  await at.closeBrowser();
  await stage.programOf(user);
  await setDisabled(user, true);
  await setDisabled(user, false);
  at.way.cut = null;
  await at.launch();
  const { tab, begun } = await at.start();
  if (begun.opened === "live") {
    await at.untilState(tab, "deleted");
  } else {
    at.holds(begun.opened === "deleted by order", "the start says why the copy is gone", begun);
  }
  await at.isGone(tab, accountOf(library));
  await at.signIn(tab, user);
  await at.loaded(tab, library);
  await at.untilState(tab, "live", { waiting: 0, files: 0 });
  at.holds((await cellsOf(`value = '"${lost.word}"'`)) === 0, "a lost edit does not come back");
}

const scenarios: Partial<Record<Name, (at: Scenario) => Promise<void>>> = {
  ...(browser === "firefox" ? { "a quiet copy that is killed": quietAndKilled } : {}),
  "a login through the page of the server": login,
  "an ended session": endedSession,
  "an order to delete the copy": order,
  "an order after the session has ended": orderAfterTheEnd,
  "lost access to a group": lostAccess,
  "a sign-out": signOut,
  "a text that comes late in a sign-out": lateText,
  "a sign-out that is killed": killedSignOut,
  "an order that is killed": killedOrder,
  "without the box": withoutTheBox,
  ...(browser === "firefox" ? { "without the box in a private window": privateWindow } : {}),
  "two accounts on one device": twoAccounts,
  "a disabled account": disabledAccount,
};
await stage.run(scenarios, (name) => new Scenario(name));
report(given, [stage], [JSON.stringify(counts, null, 1)]);
