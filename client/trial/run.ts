import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { build, type Plugin } from "vite";
import type {
  Command,
  CommandBatch,
  CommandId,
  LibraryId,
  Outcomes,
  Matches,
  RecordId,
  Sha256,
  Tokens,
} from "../src/api/generated.ts";
import type { Draft, Many } from "../src/core/command.ts";
import type { AccountDir } from "../src/host/disk.ts";
import { makeBucket, openBucket } from "./bucket.ts";
import { across, check, type End, type Fault, isExpected } from "./check.ts";
import type { Saved } from "../src/host/tab.ts";
import type { Trial } from "./page.ts";
import { type Chance, chances, openFiles, openProxy, type Proxy } from "./proxy.ts";

export interface Tab {
  goto(url: string): Promise<unknown>;
  evaluate<R, A>(work: (given: A) => R, given: A): Promise<Awaited<R>>;
  waitForFunction(work: () => boolean): Promise<unknown>;
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  close(): Promise<void>;
}
interface Context {
  newPage(): Promise<Tab>;
  close(): Promise<void>;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}
type Playwright = Record<"chromium" | "firefox", Launcher>;

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "chromium" },
    seed: { type: "string", multiple: true, default: ["1"] },
    variant: { type: "string", default: "none" },
    scenario: { type: "string", default: "faults" },
    seconds: { type: "string", default: "60" },
    out: { type: "string" },
  },
});
const browser = given.browser === "firefox" ? "firefox" : "chromium";
const seconds = Number(given.seconds);
const quietSeconds = 150;
const fileSeconds = 300;
const variants: Record<string, string | null> = {
  none: null,
  "forgets outcomes": "a command is decided once",
  "checks no base": "no write replaces an unseen value",
  "keeps the old epoch": "a copy equals the server",
};
const expected = variants[given.variant];
if (expected === undefined) {
  throw new Error(`the variants are ${Object.keys(variants).join(", ")}`);
}

function needed(name: string): string {
  const value = process.env[name];
  if (value === undefined) {
    throw new Error(`${name} is not set`);
  }
  return value;
}
const playwright = (await import(join(needed("PLAYWRIGHT_DRIVER"), "index.mjs")))
  .default as Playwright;

const isDropped =
  /^Failed to load resource|Cross-Origin Request Blocked: .*CORS request did not succeed/;
const run = promisify(execFile);
const password = "correct horse battery";
const work = mkdtempSync(join(tmpdir(), "trial-"));
const pages = join(work, "pages");
async function bundle(outDir: string, plugins: () => Plugin[] = () => []): Promise<void> {
  await build({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "warn",
    plugins: plugins(),
    build: {
      outDir,
      emptyOutDir: true,
      target: "esnext",
      modulePreload: false,
      rollupOptions: {
        input: join(import.meta.dirname, "page.ts"),
        output: { entryFileNames: "page.js" },
      },
    },
    base: "./",
    worker: { format: "es", plugins },
  });
  writeFileSync(
    join(outDir, "index.html"),
    '<!doctype html><title>trial</title><script type="module" src="page.js"></script>',
  );
}
await bundle(pages);

function childrenOf(parent: number): number[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === parent;
      } catch {
        return false;
      }
    })
    .map(Number);
}

function killTree(pid: number): void {
  const children = childrenOf(pid);
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  children.forEach(killTree);
}

process.once("exit", () => childrenOf(process.pid).forEach(killTree));

// A service that ends by itself starts again, as under systemd. The server ends when it loses PostgreSQL.
class Service {
  #child: ChildProcess | null = null;
  readonly #spawn: () => ChildProcess;
  readonly #ready: () => Promise<unknown>;

  constructor(spawn: () => ChildProcess, ready: () => Promise<unknown>) {
    this.#spawn = spawn;
    this.#ready = ready;
  }

  #run(): void {
    const child = this.#spawn();
    this.#child = child;
    child.once("exit", async () => {
      await sleep(100);
      if (this.#child === child) {
        this.#run();
      }
    });
  }

  async start(): Promise<void> {
    this.#run();
    await patient(this.#ready);
  }

  async kill(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((done) => child.once("exit", done));
      killTree(child.pid);
      await gone;
    }
  }
}

async function patient<T>(work: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await work();
    } catch (failure) {
      if (tries === 300) {
        throw failure;
      }
      await sleep(100);
    }
  }
}

// Trials run beside each other and the server restarts, so its port must not be one that Linux gives to someone else.
function addressOf(index: number, port = 8080): string {
  return `127.${1 + index}.${(process.pid >> 8) & 255}.${process.pid & 255}:${port}`;
}

const auditSql = `
create table trial_log(
  seq bigserial primary key, what text not null, library uuid not null, record uuid, field text,
  value text, command uuid not null, number bigint, before uuid, version uuid, result text
);
create function trial_cell() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    insert into trial_log(what, library, record, field, command, number, before)
    values('erase', old.library_id, old.record_id, old.field, old.command_id, old.number,
      old.command_id);
  else
    insert into trial_log(what, library, record, field, value, command, number, before)
    values('write', new.library_id, new.record_id, new.field, new.value, new.command_id,
      new.number, case when tg_op = 'UPDATE' then old.command_id end);
  end if;
  return null;
end $$;
create trigger trial_cell after insert or update or delete on cells
  for each row execute function trial_cell();
create function trial_outcome() returns trigger language plpgsql as $$
begin
  insert into trial_log(what, library, command, number, version, result)
  values('outcome', new.library_id, new.command_id, new.number, new.version,
    (array['applied', 'conflict', 'gone', 'denied', 'invalid', 'file_missing'])[new.result + 1]);
  return null;
end $$;
create trigger trial_outcome after insert or update on outcomes
  for each row execute function trial_outcome();
create function trial_text() returns trigger language plpgsql as $$
begin
  insert into trial_log(what, library, record, field, value, command)
  select 'text', library_id, record_id, field, json_build_object('sha256', new.sha256), command_id
  from cells where record_id = new.attachment_id and field = 'file';
  return null;
end $$;
create trigger trial_text after insert or update on file_text
  for each row execute function trial_text();
`;
const forgetSql = `
create function trial_forget() returns trigger language plpgsql as $$ begin return null; end $$;
create trigger trial_forget before insert on outcomes
  for each row execute function trial_forget();
`;
const endSql = `
select json_build_object(
  'epoch', (select epoch from instance),
  'heads', (select json_agg(json_build_object('library', id, 'head', head)) from library),
  'kinds', (select json_agg(json_build_object('record', record_id, 'kind',
      (array['item', 'note', 'attachment', 'annotation', 'collection'])[kind + 1]))
    from cells where field = 'purged'),
  'cells', (select json_agg(json_build_object('library', library_id, 'record', record_id,
    'field', field, 'value', value, 'command', command_id, 'number', number,
    'account', account_id)) from cells),
  'log', (select json_agg(to_json(l) order by seq) from trial_log l))
`;

const devices = ["d1", "d2", "d3"] as const;
const unremembered = "d4";
const traveller = "d5";
export type DeviceName = (typeof devices)[number] | typeof unremembered | typeof traveller;
const userOf = (device: DeviceName) => (device === "d3" ? "bob" : "ann");
const aheadDevice: DeviceName = "d2";
const day = 86_400_000;

export interface Device {
  name: DeviceName;
  profile: string;
  context: Context | null;
  tabs: (Tab | null)[];
  shown: number;
  known: boolean;
  told: (() => void) | null;
}

const itemId = (n: number) => `01a28dbe-7900-7c1a-9e44-00000000000${n}` as RecordId;
function mint(): CommandId {
  const time = Date.now().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}` as CommandId;
}
const beacon = itemId(9);
const papers = [itemId(5), itemId(6)];
const seeds = (): Command[] => [
  ...[1, 2, 3, 9].map(
    (n): Command => ({
      id: mint(),
      type: "item.create",
      item: itemId(n),
      values: { type: "book", title: `Seed ${n}` },
    }),
  ),
  { id: mint(), type: "note.create", note: itemId(4), parent: itemId(1), values: { text: "" } },
  ...papers.map(
    (attachment): Command => ({
      id: mint(),
      type: "attachment.create",
      attachment,
      parent: itemId(1),
      values: { title: "A paper" },
    }),
  ),
];
const cells: [RecordId, string][] = [
  [itemId(1), "title"],
  [itemId(2), "title"],
  [itemId(3), "title"],
  [itemId(1), "date"],
  [itemId(4), "text"],
  [itemId(1), "tag:red"],
  [itemId(1), "tag:blue"],
  [itemId(2), "tag:red"],
  [itemId(2), "trashed"],
];

interface Result {
  seed: number;
  faults: Fault[];
  counts: Record<string, number>;
}

type Call = <K extends keyof Trial>(
  tab: Tab,
  name: K,
  ...args: Parameters<Trial[K]>
) => Promise<Awaited<ReturnType<Trial[K]>>>;

export interface World {
  readonly seed: number;
  readonly home: string;
  readonly pages: string;
  readonly seconds: number;
  readonly variant: string;
  readonly library: LibraryId;
  readonly server: Service;
  readonly all: readonly Device[];
  readonly pool: RecordId[];
  readonly use: Call;
  within<T>(ms: number, what: string, answer: Promise<T>): Promise<T>;
  readonly proxy: Proxy;
  path: string;
  readonly bundle: typeof bundle;
  readonly patient: typeof patient;
  readonly mint: typeof mint;
  readonly itemId: typeof itemId;
  sql(text: string, database?: string): Promise<string>;
  xotero(...args: string[]): Promise<unknown>;
  send(commands: Command[]): Promise<Outcomes>;
  enter(): Promise<void>;
  tokensOf(name: DeviceName): Promise<Tokens>;
  accountOf(name: DeviceName): AccountDir;
  launch(device: Device): Promise<void>;
  browserOf(device: Device): Promise<Context>;
  blank(device: Device): Promise<Tab>;
  openTab(device: Device, at: number): Promise<void>;
  closeTab(device: Device, at: number): Promise<void>;
  killBrowser(device: Device): void;
  killOnceTold(device: Device, down: () => Promise<unknown>): Promise<void>;
  count(what: string, times?: number): void;
  note(what: string): void;
  wrong(rule: string, about: string, detail?: unknown): void;
}

export interface Scenario {
  origin(device: DeviceName, proxy: Proxy): Promise<string>;
  play(world: World): Promise<Partial<End>>;
  close(): Promise<void>;
}

async function trial(
  seed: number,
  index: number,
  scenario: Scenario | null = null,
): Promise<Result> {
  const home = join(work, String(seed));
  const out = join(given.out ?? work, `${browser}-${given.variant.replaceAll(" ", "-")}-${seed}`);
  mkdirSync(home);
  mkdirSync(out, { recursive: true });
  const began = Date.now();
  const counts: Record<string, number> = {};
  const count = (what: string, times = 1) => {
    counts[what] = (counts[what] ?? 0) + times;
  };
  const events: string[] = [];
  const note = (what: string) => {
    events.push(`${((Date.now() - began) / 1000).toFixed(1)} ${what}`);
  };

  const address = addressOf(index);
  const upstream = `http://${address}`;
  const storage = `http://${addressOf(index, 9000)}`;
  const keys = { access: "trialaccess", secret: "trialsecret" };
  const requests: string[] = [];
  const hear = (what: string) => {
    requests.push(`${((Date.now() - began) / 1000).toFixed(1)} ${what}`);
  };
  const bucket = await openBucket(storage, chances(seed, 9), hear);
  const env = {
    PATH: process.env["PATH"],
    NO_COLOR: "1",
    XOTERO_BIND: address,
    XOTERO_PUBLIC_URL: upstream,
    XOTERO_DATABASE_URL: `postgres:///xotero?host=${home}&user=postgres`,
    XOTERO_S3_ENDPOINT: bucket.origin,
    XOTERO_S3_REGION: "us-east-1",
    XOTERO_S3_BUCKET: "trial",
    XOTERO_S3_ACCESS_KEY: keys.access,
    XOTERO_S3_SECRET_KEY: keys.secret,
    RUSTFS_CONSOLE_ENABLE: "false",
    RUSTFS_CORS_ALLOWED_ORIGINS: "*",
    RUST_LOG: "warn,rustfs=error",
    HOME: home,
  };
  const start = (name: string, command: string, args: string[]) => {
    const log = openSync(join(out, `${name}.log`), "a");
    return spawn(command, args, { env, stdio: ["ignore", log, log] });
  };
  const sql = async (text: string, database = "xotero") => {
    const args = ["--host", home, "--username=postgres", "--dbname", database, "--no-psqlrc"];
    const options = { maxBuffer: 2 ** 30 };
    const psql = [...args, "--set=ON_ERROR_STOP=1", "-A", "-t", "-c", text];
    return (await run("psql", psql, options)).stdout.trim();
  };
  const postgres = new Service(
    () =>
      start("postgres", "postgres", [
        ...["-D", join(home, "data"), "-k", home],
        ...["-c", "listen_addresses=", "-c", "fsync=off"],
      ]),
    () => sql("select 1", "postgres"),
  );
  mkdirSync(join(home, "objects"));
  const rustfs = new Service(
    () =>
      start("rustfs", "rustfs", [
        ...["--address", addressOf(index, 9000)],
        ...["--access-key", keys.access, "--secret-key", keys.secret],
        join(home, "objects"),
      ]),
    async () => {
      const response = await fetch(`${storage}/health/ready`);
      if (!response.ok) {
        throw new Error("the bucket is not ready");
      }
    },
  );
  const server = new Service(
    () => start("xotero", "xotero", ["serve"]),
    async () => {
      const response = await fetch(`${upstream}/health/live`);
      if (!response.ok) {
        throw new Error("the server is not ready");
      }
    },
  );

  async function ask<T>(method: string, path: string, body: unknown, token?: string): Promise<T> {
    const response = await fetch(upstream + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "Xotero-Client": "1",
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    }
    return (response.status === 204 ? null : await response.json()) as T;
  }
  const login = (username: string, remember = true) =>
    ask<Tokens>("POST", "/v1/auth/login", { username, password, remember });

  await run("initdb", ["--pgdata", join(home, "data"), "--username=postgres", "--auth=trust"]);
  await Promise.all([postgres.start(), rustfs.start()]);
  await patient(() => makeBucket(storage, "trial", keys));
  await sql("create database xotero", "postgres");
  writeFileSync(join(home, "password"), password);
  const xotero = (...args: string[]) => run("xotero", args, { env });
  const secret = ["--password-file", join(home, "password")];
  await xotero("migrate");
  await xotero("init", "--username", "ann", "--display-name", "Ann", ...secret);
  const bob = await sql(`
    with someone as (insert into users(username, display_name) values('bob', 'Bob') returning id),
      home as (insert into library(kind) values('personal') returning id),
      link as (insert into personal_libraries(user_id, library_id)
        select someone.id, home.id from someone, home)
    select id from someone`).then((text) => text.split("\n")[0] ?? "");
  await xotero("user", "set-password", "--username", "bob", ...secret);
  await sql(auditSql);
  if (given.variant === "forgets outcomes") {
    await sql(forgetSql);
  }
  await server.start();

  let { accessToken: own } = await login("ann");
  const homeOf = async (username: string) =>
    (await sql(
      `select library_id from personal_libraries p join users u on u.id = p.user_id
       where u.username = '${username}'`,
    )) as LibraryId;
  const homes: Record<string, LibraryId> = { ann: await homeOf("ann"), bob: await homeOf("bob") };
  const group = await ask<{ groupID: string; libraryID: LibraryId }>(
    "POST",
    "/v1/groups",
    { name: "Trial" },
    own,
  );
  const library = group.libraryID;
  const version = await sql(`select version from groups where id = '${group.groupID}'`);
  await fetch(`${upstream}/v1/groups/${group.groupID}/members/${bob}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Xotero-Client": "1",
      Authorization: `Bearer ${own}`,
      "If-Match": `"${version}"`,
    },
    body: JSON.stringify({ role: "member" }),
  });
  let epoch = (await sql("select epoch from instance")) as End["epoch"];
  const seeded: CommandId[] = [];
  async function send(commands: Command[]): Promise<Outcomes> {
    const batch: CommandBatch = { epoch, commands };
    seeded.push(...commands.map(({ id }) => id));
    return patient(() => ask("POST", `/v1/libraries/${library}/commands`, batch, own));
  }
  const { outcomes } = await send(seeds());
  if (!outcomes.every(({ result }) => result === "applied")) {
    throw new Error(`the first records were refused: ${JSON.stringify(outcomes)}`);
  }

  note("the server is ready");
  const proxy = await openProxy({
    devices: [...devices, unremembered, traveller],
    upstream,
    chance: chances(seed, 1),
    note: hear,
    rebase:
      given.variant === "checks no base"
        ? async (home, commands) => {
            const rows = await sql(
              `select json_object_agg(record_id || ' ' || field, command_id) from cells
               where library_id = '${home}'`,
            );
            const present = JSON.parse(rows || "{}") as Record<string, CommandId>;
            return commands.map((command) => rebased(command, present));
          }
        : null,
  });
  const files = await openFiles(pages);
  const originOf = async (name: DeviceName) =>
    scenario === null ? proxy.origin(name) : scenario.origin(name, proxy);
  const told: End["told"] = [];
  const chosen: End["chosen"] = [];
  const settled: CommandId[] = [];
  const pool: RecordId[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const found: Fault[] = [];
  let faulty = false;

  function open(name: DeviceName): Device {
    const profile = join(home, name);
    const tabs = [null, null];
    return { name, profile, context: null, tabs, shown: 0, known: false, told: null };
  }
  const all = devices.map(open);

  async function within<T>(ms: number, what: string, answer: Promise<T>): Promise<T> {
    const stop = new AbortController();
    const late = sleep(ms, null, { signal: stop.signal }).then(() => {
      throw new Error(`${what} took more than ${ms} ms`);
    });
    try {
      return await Promise.race([answer, late]);
    } finally {
      stop.abort();
      late.catch(() => {});
    }
  }
  function evaluate<K extends keyof Trial>(tab: Tab, name: K, args: Parameters<Trial[K]>) {
    return tab.evaluate(
      ([name, args]) =>
        (window.trial[name] as (...args: unknown[]) => ReturnType<Trial[K]>)(...args),
      [name, args] as [K, unknown[]],
    );
  }
  function use<K extends keyof Trial>(
    tab: Tab,
    name: K,
    ...args: Parameters<Trial[K]>
  ): Promise<Awaited<ReturnType<Trial[K]>>> {
    return within(30_000, name, evaluate(tab, name, args));
  }
  async function edit(tab: Tab, drafts: Many<Draft>, settles: CommandId[] = []) {
    const waitsForPage = (await use(tab, "lists", library)) === "loading";
    const limit = waitsForPage ? quietSeconds * 1000 : 30_000;
    return within(limit, "edit", evaluate(tab, "edit", [library, drafts, settles]));
  }

  const accountOf = (name: DeviceName) => homes[userOf(name)] as string as AccountDir;
  async function blankTab(context: Context, name: DeviceName): Promise<Tab> {
    const tab = await context.newPage();
    tab.on("pageerror", (error) => errors.push(`${name}: ${error}`));
    tab.on("console", (said) => {
      const text = said.text();
      if (said.type() === "warning") {
        warnings.push(`${((Date.now() - began) / 1000).toFixed(1)} ${name}: ${text}`);
      }
      if (said.type() !== "error" || isDropped.test(text)) {
        return;
      }
      if (isExpected(text)) {
        count("a file was still locked");
      } else {
        errors.push(`${name}: ${text}`);
      }
    });
    await tab.goto(`${files.origin}${name === aheadDevice ? "/ahead/" : "/"}${world.path}`);
    await tab.waitForFunction(() => window.trial !== undefined);
    return tab;
  }

  async function openTab(device: Device, at: number): Promise<void> {
    const { context, name } = device;
    if (context === null) {
      return;
    }
    const tab = await blankTab(context, name);
    const who = device.known
      ? { account: accountOf(name) }
      : { tokens: await patient(() => login(userOf(name), name !== unremembered)) };
    await use(tab, "open", who, await originOf(name));
    device.known = name !== unremembered;
    device.tabs[at] = tab;
    await show(device, at);
  }
  const launchBrowser = ({ profile }: Device) =>
    playwright[browser].launchPersistentContext(profile, {
      headless: true,
      args: browser === "chromium" ? ["--no-sandbox"] : [],
    });
  async function launch(device: Device): Promise<void> {
    device.context = await launchBrowser(device);
    await openTab(device, 0);
    await openTab(device, 1);
  }
  function killBrowser(device: Device): void {
    const own = childrenOf(process.pid).filter((pid) =>
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(device.profile),
    );
    if (own.length !== 1) {
      throw new Error(`${device.name} has ${own.length} browsers`);
    }
    device.context = null;
    device.tabs = [null, null];
    own.forEach(killTree);
  }
  async function closeTab(device: Device, at: number): Promise<void> {
    const tab = device.tabs[at];
    device.tabs[at] = null;
    await tab?.close();
    await show(device, 1 - at);
  }
  async function show(device: Device, at: number): Promise<void> {
    device.shown = at;
    for (const [other, tab] of device.tabs.entries()) {
      if (tab !== null) {
        await use(tab, "show", other === at);
      }
    }
  }

  async function killOnceTold(device: Device, down: () => Promise<unknown>): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    device.told = () => {
      device.told = null;
      count("a browser died right after a report");
      killBrowser(device);
      resolve();
    };
    await Promise.race([promise, sleep(10_000)]);
    if (device.told !== null) {
      device.told = null;
      killBrowser(device);
    }
    await down();
    await launch(device);
  }

  async function illServer({ name, tabs, shown }: Device): Promise<void> {
    const what = "the server is ill until an edit goes aside";
    note(what);
    count(what);
    const tab = tabs[shown] as Tab;
    const ends = Date.now() + quietSeconds * 1000;
    while ((await use(tab, "aside")) === 0) {
      if (Date.now() > ends) {
        found.push({ rule: "the trial did its work", about: "no edit was put aside" });
        break;
      }
      proxy.ill(name, 30_000);
      await sleep(500);
    }
    proxy.ill(name, 0);
  }

  async function tooOld(device: Device): Promise<void> {
    const { name, tabs, shown } = device;
    proxy.tooOld(name, true);
    const isTold = async () => {
      const tab = tabs[shown];
      return tab && (await use(tab, "state")).tooOld;
    };
    const ends = Date.now() + quietSeconds * 1000;
    while (!(await isTold())) {
      if (Date.now() > ends) {
        found.push({ rule: "426 stops the sync", about: `${name} was not told` });
        break;
      }
      await sleep(100);
    }
    const heard = Date.now();
    proxy.tooOld(name, false);
    await sleep(2000);
    const late = (await use(tabs[shown] as Tab, "lastLeft")) - heard;
    if (late > 0) {
      found.push({ rule: "426 stops the sync", about: `${name} sent a request after ${late} ms` });
    }
    for (const at of [0, 1]) {
      await closeTab(device, at);
      await openTab(device, at);
    }
  }

  async function withoutBox(): Promise<void> {
    const { name, ...rest } = open(unremembered);
    const device = { name, ...rest };
    device.context = await launchBrowser(device);
    try {
      await openTab(device, 0);
      const tab = device.tabs[0] as Tab;
      const wrong = (about: string, detail?: unknown) =>
        found.push({ rule: "without the box nothing is written", about, detail });
      await patient(async () => {
        if ((await use(tab, "lists", library)) !== "loaded") {
          throw new Error("the device without the box has not loaded the library");
        }
      });
      const item = await use(tab, "newRecord", library);
      const title = "Without the box";
      proxy.offline(name, quietSeconds * 1000);
      const answer = await edit(tab, [
        { type: "item.create", item, values: { type: "book", title } },
      ]);
      seeded.push(...(answer.saved ? answer.fates.map(({ id }) => id) : []));
      const { stored, saved } = await use(tab, "state");
      proxy.offline(name, 0);
      if (stored || saved) {
        wrong("an edit counts as saved before the server has it", { stored, saved });
      }
      await patient(async () => {
        if (!(await use(tab, "state")).saved) {
          throw new Error("the edit without the box was not sent");
        }
      });
      const held = await sql(
        `select value from cells where record_id = '${item}' and field = 'title'`,
      );
      if (held !== JSON.stringify(title)) {
        wrong("the server lacks an edit that counts as saved", held);
      }
      const names = await use(tab, "stored");
      if (names.length > 0) {
        wrong("the storage of the browser", names);
      }
    } finally {
      await device.context.close();
    }
  }

  let words = 0;
  const newWord = () => `word${seed}x${(words += 1)}`;
  async function attach(
    tab: Tab,
    device: DeviceName,
    attachment: RecordId,
    padding: number,
  ): Promise<{ word: string; sha256: Sha256 } | null> {
    const read = await use(tab, "read", library, attachment);
    const cell = read?.cells.find(([name]) => name === "file")?.[1];
    if (read === null || cell?.text === "on its way") {
      return null;
    }
    const word = newWord();
    const base = cell?.base ?? read.unset;
    const unheard = (failure: unknown) => {
      chosen.push({ device, attachment, sha256: null, word });
      throw failure;
    };
    const attached = use(tab, "attach", library, attachment, base, word, padding);
    const { answer, sha256 } = await attached.catch(unheard);
    if (!answer.saved) {
      count(`not attached: ${answer.why}`);
      return null;
    }
    chosen.push({ device, attachment, sha256, word });
    return { word, sha256 };
  }
  async function newPaper(tab: Tab): Promise<{ attachment: RecordId; answer: Saved }> {
    const attachment = await use(tab, "newRecord", library);
    const values = { title: "A paper" };
    const answer = await edit(tab, [
      { type: "attachment.create", attachment, parent: itemId(1), values },
    ]);
    return { attachment, answer };
  }
  const isFound = async (word: string, attachment: RecordId) => {
    const path = `/v1/libraries/${library}/search?q=${word}`;
    const { attachments } = await ask<Matches>("GET", path, undefined, own);
    return attachments.includes(attachment);
  };
  const fileOf = async (attachment: RecordId) => {
    const value = await sql(
      `select value from cells where record_id = '${attachment}' and field = 'file'`,
    );
    return value === "" ? null : (JSON.parse(value).sha256 as Sha256);
  };

  async function travels(device: Device): Promise<void> {
    const wrong = (about: string, detail?: unknown) =>
      found.push({ rule: "a file chosen offline arrives", about, detail });
    const until = async (what: string, holds: () => Promise<boolean>) => {
      const ends = Date.now() + fileSeconds * 1000;
      while (!(await holds().catch(() => false))) {
        if (Date.now() > ends) {
          throw new Error(`${what} did not happen in ${fileSeconds} seconds`);
        }
        await sleep(200);
      }
    };
    const arrives = async (
      attachment: RecordId,
      { word, sha256 }: { word: string; sha256: Sha256 },
    ) => {
      await until("the file at the server", async () => (await fileOf(attachment)) === sha256);
      await until("the word in the search", () => isFound(word, attachment));
    };
    const tab = () => device.tabs[0] as Tab;
    try {
      const loaded = async () => (await use(tab(), "lists", library)) === "loaded";
      await until("the library", loaded);
      const { attachment, answer } = await newPaper(tab());
      seeded.push(...(answer.saved ? answer.fates.map(({ id }) => id) : []));
      proxy.offline(traveller, fileSeconds * 1000);
      const first = await attach(tab(), traveller, attachment, 3_000_000);
      killBrowser(device);
      device.context = await launchBrowser(device);
      await openTab(device, 0);
      await until("the file in the state", async () => (await use(tab(), "state")).files === 1);
      if (
        first === null ||
        (await use(tab(), "file", library, attachment, false)) !== first.sha256
      ) {
        wrong("the device does not show the file that it keeps");
        return;
      }
      proxy.offline(traveller, 0);
      await arrives(attachment, first);
      await until(
        "the file is no more on its way",
        async () => (await use(tab(), "state")).files === 0,
      );
      const opened = async () =>
        (await use(tab(), "file", library, attachment, true)) === first.sha256;
      await until("the same bytes from the bucket", opened);
      proxy.offline(traveller, fileSeconds * 1000);
      if (!(await opened())) {
        wrong("a pinned file does not open offline");
      }
      proxy.offline(traveller, 0);

      proxy.hold(traveller, true);
      const second = await attach(tab(), traveller, attachment, 0);
      if (second === null) {
        wrong("the second file was not stored");
        return;
      }
      const { sha256 } = second;
      await until(
        "the command of the file",
        async () => (proxy.counts["commands held back"] ?? 0) > 0,
      );
      await patient(() =>
        sql(
          `with gone as (delete from uploads where sha256 = '${sha256}')
           insert into blob_retirements(blob_key, not_before)
           values('${sha256}', now() - interval '1 day')`,
        ),
      );
      await patient(() => xotero("maintenance", "gc", "--once"));
      const before = bucket.posts.get(sha256);
      proxy.hold(traveller, false);
      await arrives(attachment, second);
      if (bucket.posts.get(sha256) === before) {
        wrong("the lost file was not sent again", before);
      }
      const missing = await patient(() =>
        sql("select count(*) from trial_log where what = 'outcome' and result = 'file_missing'"),
      );
      if (Number(missing) === 0) {
        wrong("no command met a missing file");
      }
      const sent = await patient(() =>
        sql(`select distinct command from trial_log where record = '${attachment}'`),
      );
      seeded.push(...(sent.split("\n") as CommandId[]));
      count("a file chosen offline arrived after a kill");
      count("a file went again after file_missing");
    } catch (failure) {
      const held = await Promise.all([use(tab(), "state"), use(tab(), "kept")]).catch(String);
      wrong(String(Object(failure).stack ?? failure), held);
    } finally {
      await device.context?.close();
    }
  }

  async function editor(device: Device, at: number, chance: Chance): Promise<void> {
    const pick = <T>(from: readonly T[]) => from[Math.floor(chance() * from.length)] as T;
    let n = 0;
    const text = () => `${device.name} ${at} ${(n += 1)} ${Math.floor(chance() * 1e6)}`;
    const save = async (tab: Tab, draft: Draft, settles: CommandId[] = []) => {
      settled.push(...settles);
      const answer = await edit(tab, [draft], settles);
      if (!answer.saved) {
        count(`not saved: ${answer.why}`);
        return null;
      }
      for (const { id, fate } of answer.fates) {
        told.push({ device: device.name, library, id, fate, draft });
      }
      device.told?.();
      return answer.fates[0] ?? null;
    };
    const valueOf = (name: string, now: unknown): unknown => {
      if (name.startsWith("tag:") || name === "trashed") {
        return chance() < 0.7 ? now !== true : now === true;
      }
      if (name === "date") {
        return pick(["2019", "2020", "2021"]);
      }
      if (name === "text") {
        return text() + " lorem ipsum".repeat(chance() < 0.1 ? 6000 : Math.floor(chance() * 50));
      }
      return chance() < 0.3 ? pick(["A title", "Another title"]) : text();
    };
    const draftOf = (item: RecordId, name: string, value: unknown, base: unknown): Draft => {
      const kind = name === "text" ? "note.set_text" : name === "trashed" ? "record.trash" : null;
      const shape =
        kind === "note.set_text"
          ? { type: kind, note: item, text: value }
          : kind === "record.trash"
            ? { type: kind, record: item, trashed: value }
            : name.startsWith("tag:")
              ? { type: "item.tag", item, tag: name.slice(4), present: value }
              : { type: "item.set", item, field: name, value };
      return { ...shape, base } as Draft;
    };
    const think = () => {
      const long = chance();
      return sleep(long < 0.6 ? 30 + chance() * 220 : long < 0.9 ? 1000 : 2000 + chance() * 3000);
    };

    async function round(tab: Tab): Promise<void> {
      if (!(await use(tab, "lists", library))) {
        await sleep(100);
        return;
      }
      if (chance() < 0.1) {
        const isShared = chance() < 0.6;
        const attachment = isShared ? pick(papers) : (await newPaper(tab)).attachment;
        await think();
        if ((await attach(tab, device.name, attachment, chance() * 200_000)) !== null) {
          device.told?.();
        }
        return;
      }
      const what = chance();
      if (what < 0.08) {
        const record = await use(tab, "newRecord", library);
        await save(
          tab,
          chance() < 0.5
            ? { type: "item.create", item: record, values: { type: "book", title: text() } }
            : { type: "note.create", note: record, parent: itemId(1), values: { text: text() } },
        );
        pool.push(record);
        return;
      }
      const made = what < 0.25 && pool.length > 0;
      const [record, wanted] = made ? [pick(pool), null] : pick(cells);
      const read = await use(tab, "read", library, record);
      if (read === null) {
        await sleep(100);
        return;
      }
      if (made && what < 0.12) {
        await think();
        await save(tab, { type: "record.purge", record, seen: read.seen });
        return;
      }
      const name = wanted ?? (read.cells.some(([name]) => name === "text") ? "text" : "title");
      const cell = read.cells.find(([other]) => other === name)?.[1];
      if (cell?.text === "on its way") {
        count("a text on its way");
        return;
      }
      let base = cell?.base ?? read.unset;
      let now = cell?.value;
      let settles = chance() < 0.5 ? (cell?.kept.slice(0, 1) ?? []) : [];
      do {
        await think();
        now = valueOf(name, now);
        const fate = await save(tab, draftOf(record, name, now, base), settles);
        if (fate?.fate !== "saved") {
          return;
        }
        ({ base } = fate);
        settles = [];
      } while (faulty && chance() < 0.4);
    }

    while (faulty) {
      const tab = device.tabs[at];
      if (tab === null || tab === undefined) {
        await sleep(100);
        continue;
      }
      await round(tab).catch((failure: unknown) => {
        count("a call without an answer");
        if (device.tabs[at] === tab) {
          errors.push(`${device.name}/${at}: ${failure}`);
        }
      });
    }
  }

  function planned(): (() => Promise<void>)[] {
    const chance = chances(seed, 2);
    const down = () => sleep(300 + chance() * 2700);
    const until = Date.now();
    const chain = (steps: [what: string, happens: () => Promise<void>][]) => {
      const times = steps
        .map(() => 3000 + chance() * (seconds * 1000 - 8000))
        .sort((one, other) => one - other);
      return async () => {
        for (const [index, [what, happens]] of steps.entries()) {
          await sleep(Math.max(0, until + (times[index] ?? 0) - Date.now()));
          note(what);
          count(what);
          await happens();
        }
      };
    };
    const times = <T>(n: number, step: T): T[] => Array.from({ length: n }, () => step);
    const restarts = (service: Service) => async () => {
      await service.kill();
      await down();
      await service.start();
    };
    return [
      chain(times(4, ["kill the server", restarts(server)])),
      chain(times(3, ["kill PostgreSQL", restarts(postgres)])),
      chain(times(3, ["kill the bucket", restarts(rustfs)])),
      ...all.map((device, d) => {
        const { name } = device;
        const either = () => (chance() < 0.5 ? 0 : 1);
        const happens: [number, string, () => Promise<void>][] = [
          [2, "a device goes offline", async () => proxy.offline(name, 3000 + chance() * 5000)],
          [2, "kill a browser after a report", () => killOnceTold(device, down)],
          [
            3,
            "close a tab",
            async () => {
              const at = either();
              await closeTab(device, at);
              await down();
              await openTab(device, at);
            },
          ],
          [4, "show the other tab", () => show(device, device.shown === 0 ? 1 : 0)],
          [1, "a client is too old", () => tooOld(device)],
        ];
        const others = chain(
          happens.flatMap(([n, what, work]) =>
            times(n, [what, work] as [string, () => Promise<void>]),
          ),
        );
        return async () => {
          if (d === seed % all.length) {
            await illServer(device);
          }
          await others();
        };
      }),
    ];
  }

  async function filesArrive(): Promise<void> {
    const ends = Date.now() + fileSeconds * 1000;
    const tabs = all.flatMap((device) => device.tabs.flatMap((tab) => tab ?? []));
    const left = async () => {
      const states = await Promise.all(tabs.map((tab) => use(tab, "state")));
      return states.some(({ files }) => files > 0);
    };
    while ((await left()) && Date.now() < ends) {
      await sleep(500);
    }
  }

  async function quiet(): Promise<boolean> {
    const ends = Date.now() + quietSeconds * 1000;
    const tabs = all.flatMap((device) => device.tabs.flatMap((tab) => (tab === null ? [] : [tab])));
    const soon = async (all: (tab: Tab) => Promise<boolean>) => {
      while (Date.now() < ends) {
        if ((await Promise.all(tabs.map(all))).every((yes) => yes)) {
          return true;
        }
        await sleep(200);
      }
      return false;
    };
    const notes = [itemId(4), ...pool];
    while (Date.now() < ends) {
      const sent = await soon(async (tab) => {
        const { waiting, files } = await use(tab, "state");
        return waiting + files + (await use(tab, "aside")) === 0;
      });
      if (!sent) {
        return false;
      }
      const id = mint();
      const value = `Light ${id}`;
      const before = await sql(
        `select command_id from cells where record_id = '${beacon}' and field = 'title'`,
      );
      const { outcomes } = await send([
        { id, type: "item.set", item: beacon, field: "title", value, base: before as CommandId },
      ]);
      const number = outcomes[0]?.result === "applied" ? outcomes[0].number : null;
      const seen = await soon(async (tab) => {
        const light = (await use(tab, "read", library, beacon))?.cells.find(
          ([name]) => name === "title",
        )?.[1];
        const texts = await Promise.all(notes.map((note) => use(tab, "read", library, note)));
        const complete = texts.every(
          (read) => read?.cells.every(([, cell]) => cell.text === "here") ?? true,
        );
        return light?.text === "here" && light.value === value && complete;
      });
      if (
        seen &&
        Number(await sql(`select head from library where id = '${library}'`)) === number
      ) {
        return true;
      }
    }
    return false;
  }

  const world: World = {
    ...{
      seed,
      home,
      pages,
      seconds,
      variant: given.variant,
      library,
      server,
      all,
      pool,
      use,
      within,
      proxy,
    },
    path: "",
    ...{ sql, xotero, send, accountOf, launch, openTab, closeTab, killBrowser, killOnceTold },
    ...{ count, note, bundle, patient, mint, itemId },
    enter: async () => {
      ({ accessToken: own } = await login("ann"));
      epoch = (await sql("select epoch from instance")) as End["epoch"];
    },
    tokensOf: (name) => login(userOf(name)),
    browserOf: launchBrowser,
    blank: ({ context, name }) => blankTab(context as Context, name),
    wrong: (rule, about, detail) => found.push({ rule, about, detail }),
  };

  async function stored(): Promise<End["held"]> {
    const cells = await sql(
      `select coalesce(json_agg(json_build_object('attachment', record_id, 'value', value)), '[]')
       from cells where field = 'file'`,
    );
    const files = (JSON.parse(cells) as { attachment: RecordId; value: string }[]).map((cell) => ({
      attachment: cell.attachment,
      sha256: JSON.parse(cell.value).sha256 as Sha256,
    }));
    const ends = Date.now() + quietSeconds * 1000;
    return Promise.all(
      files.map(async ({ attachment, sha256 }) => {
        const word = chosen.find((one) => one.sha256 === sha256)?.word;
        const isRight = async () => word === undefined || (await isFound(word, attachment));
        while (!(await isRight()) && Date.now() < ends) {
          await sleep(500);
        }
        const path = `/v1/libraries/${library}/files/${attachment}`;
        const { url } = await ask<{ url: string }>("GET", path, undefined, own);
        const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
        return {
          attachment,
          sha256: createHash("sha256").update(bytes).digest("hex") as Sha256,
          words: word !== undefined && (await isRight()) ? word : "",
        };
      }),
    );
  }

  try {
    proxy.slow(aheadDevice, 2);
    faulty = true;
    const editors = all.flatMap((device, d) =>
      device.tabs.flatMap((_, at) =>
        [1, 2, 3].map((k) => editor(device, at, chances(seed, 3 + d, at, k))),
      ),
    );
    const far = open(traveller);
    const isPlain = scenario === null;
    if (isPlain) {
      far.context = await launchBrowser(far);
      await openTab(far, 0);
    }
    await Promise.all([withoutBox(), ...all.map(launch)]);
    note("the devices are open");
    proxy.faults = true;
    bucket.faults = isPlain;
    const travelling = isPlain ? travels(far) : null;
    const chains = isPlain ? planned().map((chain) => chain()) : [];
    const more = await (isPlain ? sleep(seconds * 1000) : scenario.play(world));
    const latest = Date.now() + quietSeconds * 1000;
    while (told.length < seconds && Date.now() < latest) {
      await sleep(500);
    }
    note(`the faults end after ${told.length} edits`);
    faulty = false;
    await travelling;
    proxy.faults = false;
    bucket.faults = false;
    await Promise.all([...chains, ...editors]);
    const stopped = Date.now();
    await filesArrive();
    ({ accessToken: own } = await login("ann"));
    const equal = await quiet();
    counts["milliseconds until the copies are equal"] = Date.now() - stopped;
    const held = await stored();
    const ends: End["devices"] = [];
    for (const { name, context, tabs } of all) {
      const reader = await blankTab(context as Context, name);
      await Promise.all(tabs.map((tab) => tab?.close()));
      const dump = await use(reader, "dump", accountOf(name));
      ends.push({ device: name, libraries: [library, homes[userOf(name)] as LibraryId], dump });
      counts[`owners of ${name}`] = dump?.term ?? 0;
      const skew = dump?.copies.find((copy) => copy.library === library)?.skew ?? 0;
      if (Math.abs(skew + (name === aheadDevice ? 3 * day : 0)) > day / 24) {
        found.push({ rule: "the trial did its work", about: `the clock of ${name}`, detail: skew });
      }
    }
    const end: End = {
      ...JSON.parse(await sql(endSql)),
      seeded,
      wire: proxy.wire,
      told,
      chosen,
      held,
      settled,
      devices: ends,
      ...more,
    };
    writeFileSync(join(out, "end.json"), JSON.stringify(end));
    const faults = [...check(end), ...found];
    if (!equal) {
      const about = `${quietSeconds} seconds`;
      faults.unshift({ rule: "the copies become equal in time", about });
    }
    if (told.length < seconds) {
      faults.push({ rule: "the trial did its work", about: `${told.length} edits` });
    }
    faults.push(...errors.map((about) => ({ rule: "a page has no error", about })));
    for (const edit of ends.flatMap(({ dump }) => dump?.edits ?? [])) {
      count(`edits ${edit.state}${edit.cause === null ? "" : ` ${edit.cause}`}`);
    }
    counts["edits told"] = told.length;
    if (end.past !== undefined) {
      Object.assign(counts, across(end));
    }
    counts["requests of commands"] = proxy.wire.length;
    counts["files chosen"] = chosen.filter(({ sha256 }) => sha256 !== null).length;
    counts["files attached"] = held.length;
    if (held.length < 3) {
      faults.push({ rule: "the trial did its work", about: `${held.length} files` });
    }
    Object.assign(counts, proxy.counts, bucket.counts);
    return { seed, faults, counts };
  } finally {
    writeFileSync(join(out, "events.txt"), events.join("\n"));
    writeFileSync(join(out, "errors.txt"), errors.join("\n"));
    writeFileSync(join(out, "requests.txt"), requests.join("\n"));
    writeFileSync(join(out, "warnings.txt"), warnings.join("\n"));
    await Promise.all(all.map(({ context }) => context?.close().catch(() => {})));
    proxy.close();
    bucket.close();
    files.close();
    await server.kill();
    await rustfs.kill();
    await postgres.kill();
    await scenario?.close();
  }
}

function rebased(command: Command, present: Record<string, CommandId>): Command {
  if (!("base" in command) || command.type === "record.purge") {
    return command;
  }
  const [record, name] =
    command.type === "item.set"
      ? [command.item, command.field]
      : command.type === "item.tag"
        ? [command.item, `tag:${command.tag}`]
        : command.type === "note.set_text"
          ? [command.note, "text"]
          : command.type === "record.trash"
            ? [command.record, "trashed"]
            : [null, null];
  if (record === null) {
    return command;
  }
  const base = present[`${record} ${name}`] ?? null;
  present[`${record} ${name}`] = command.id;
  return { ...command, base };
}

const scenario =
  given.scenario === "restore" ? (await import("./restore.ts")).restoreScenario : null;
const broken = (seed: number) => (failure: unknown) => ({
  seed,
  faults: [{ rule: "the trial did its work", about: String(Object(failure).stack ?? failure) }],
  counts: {},
});
const results: Result[] = await Promise.all(
  given.seed
    .map(Number)
    .map((seed, index) => trial(seed, index, scenario?.(seed) ?? null).catch(broken(seed))),
);
childrenOf(process.pid).forEach(killTree);
await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
let failed = false;
for (const { seed, faults, counts } of results) {
  const rules: Record<string, number> = {};
  for (const { rule } of faults) {
    rules[rule] = (rules[rule] ?? 0) + 1;
  }
  const right = expected === null ? faults.length === 0 : (rules[expected] ?? 0) > 0;
  failed ||= !right;
  const head = `${browser}, seed ${seed}, variant ${given.variant}: ${right ? "right" : "WRONG"}`;
  console.log(head, JSON.stringify({ rules, counts }, null, 1));
  if (!right) {
    const samples = Object.keys(rules).flatMap((rule) =>
      faults.filter((fault) => fault.rule === rule).slice(0, 2),
    );
    console.log(JSON.stringify(samples, null, 1).slice(0, 20_000));
  }
}
process.exit(failed ? 1 : 0);
