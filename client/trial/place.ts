import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { build, type Plugin } from "vite";
import { type Bucket, makeBucket, openBucket } from "./bucket.ts";
import { patient } from "./limits.ts";
import type { Chance } from "./proxy.ts";

const run = promisify(execFile);

export function childrenOf(parent: number): number[] {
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

export function killTree(pid: number): void {
  const children = childrenOf(pid);
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  children.forEach(killTree);
}

process.once("exit", () => childrenOf(process.pid).forEach(killTree));

// A service that ends by itself starts again, as under systemd. The server ends when it loses PostgreSQL.
export class Service {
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

export const removeFolder = (folder: string) =>
  rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

// Trials run beside each other and the server restarts, so its port must not be one that Linux gives to someone else.
export function addressOf(index: number, port = 8080): string {
  return `127.${1 + index}.${(process.pid >> 8) & 255}.${process.pid & 255}:${port}`;
}

export async function bundle(
  input: string,
  outDir: string,
  plugins: () => Plugin[] = () => [],
): Promise<void> {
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
        input: join(import.meta.dirname, input),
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

export interface Server {
  readonly origin: string;
  readonly bucket: string;
  readonly files: Bucket;
  readonly services: Readonly<Record<"postgres" | "rustfs" | "xotero", Service>>;
  sql(text: string, database?: string): Promise<string>;
  xotero(...args: string[]): Promise<unknown>;
  addUser(name: string): Promise<void>;
  close(): Promise<void>;
}

export const password = "correct horse battery";
export const administrator = { username: "admin", password: "the first account" };
const keys = { access: "trialaccess", secret: "trialsecret" };

export async function openServer(place: {
  readonly home: string;
  readonly logs: string;
  readonly index?: number;
  readonly environment?: Record<string, string>;
  readonly chance?: Chance;
  readonly note?: (what: string) => void;
}): Promise<Server> {
  const { home, logs, index = 0, environment = {}, chance = () => 1, note = () => {} } = place;
  const address = addressOf(index);
  const origin = `http://${address}`;
  const storage = addressOf(index, 9000);
  const bucket = await openBucket(`http://${storage}`, chance, note);
  const env = {
    PATH: process.env["PATH"],
    HOME: home,
    NO_COLOR: "1",
    XOTERO_BIND: address,
    XOTERO_PUBLIC_URL: origin,
    XOTERO_DATABASE_URL: `postgres:///xotero?host=${home}&user=postgres`,
    XOTERO_S3_ENDPOINT: bucket.origin,
    XOTERO_S3_REGION: "us-east-1",
    XOTERO_S3_BUCKET: "trial",
    XOTERO_S3_ACCESS_KEY: keys.access,
    XOTERO_S3_SECRET_KEY: keys.secret,
    RUSTFS_CONSOLE_ENABLE: "false",
    RUSTFS_CORS_ALLOWED_ORIGINS: "*",
    RUST_LOG: "warn,rustfs=error",
    ...environment,
  };
  const start = (name: string, command: string, args: string[]) => () => {
    const log = openSync(join(logs, `${name}.log`), "a");
    return spawn(command, args, { env, stdio: ["ignore", log, log] });
  };
  const answers = (url: string) => async () => {
    const { ok, status } = await fetch(url);
    if (!ok) {
      throw new Error(`${url} answered ${status}`);
    }
  };
  const sql = async (text: string, database = "xotero") => {
    const args = ["--host", home, "--username=postgres", "--dbname", database, "--no-psqlrc"];
    const psql = [...args, "--set=ON_ERROR_STOP=1", "-A", "-t", "-c", text];
    return (await run("psql", psql, { maxBuffer: 2 ** 30 })).stdout.trim();
  };
  const postgres = new Service(
    start("postgres", "postgres", [
      ...["-D", join(home, "data"), "-k", home],
      ...["-c", "listen_addresses=", "-c", "fsync=off"],
    ]),
    () => sql("select 1", "postgres"),
  );
  const objects = join(home, "objects");
  const access = ["--access-key", keys.access, "--secret-key", keys.secret];
  const rustfs = new Service(
    start("rustfs", "rustfs", ["--address", storage, ...access, objects]),
    answers(`http://${storage}/health/ready`),
  );
  const server = new Service(
    start("xotero", "xotero", ["serve"]),
    answers(`${origin}/health/live`),
  );
  const xotero = (...args: string[]) => run("xotero", args, { env });
  const setPassword = async (user: string, password: string, ...args: string[]) => {
    const file = join(home, `password of ${user}`);
    writeFileSync(file, password);
    await xotero(...args, "--password-file", file);
  };

  mkdirSync(objects, { recursive: true });
  const text = ["--encoding=UTF8", "--locale=C"];
  const data = ["--pgdata", join(home, "data")];
  await run("initdb", [...data, ...text, "--username=postgres", "--auth=trust"]);
  await Promise.all([postgres.start(), rustfs.start()]);
  await patient(() => makeBucket(`http://${storage}`, "trial", keys));
  await sql("create database xotero", "postgres");
  await xotero("migrate");
  const names = ["--username", administrator.username, "--display-name", "Admin"];
  await setPassword(administrator.username, administrator.password, "init", ...names);
  await server.start();
  return {
    origin,
    bucket: bucket.origin,
    files: bucket,
    services: { postgres, rustfs, xotero: server },
    sql,
    xotero,
    addUser: async (name) => {
      await sql(`
        with someone as (insert into users(username, display_name) values('${name}', '${name}') returning id),
          home as (insert into library(kind) values('personal') returning id)
        insert into personal_libraries(user_id, library_id) select someone.id, home.id from someone, home`);
      await setPassword(name, password, "user", "set-password", "--username", name);
    },
    close: async () => {
      bucket.close();
      await server.kill();
      await rustfs.kill();
      await postgres.kill();
    },
  };
}
