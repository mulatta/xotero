import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type http from "node:http";
import { connect, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { protocolHeader } from "../../client/src/api/generated.ts";
import { apiFront, clientSite } from "./front.ts";
import { type Account, seed } from "./seed.ts";

const HOST = "127.0.0.1";
const BUCKET = "xotero";
const PATIENCE = 60_000;

const usage = `Usage: xotero-demo [--port <port>] [--data <folder>]

Starts xotero with made-up data on this machine and prints an address and an account.

  --port <port>    The first of four ports on ${HOST}. Default: 8480
  --data <folder>  Where the demo keeps its data. Default: $XDG_STATE_HOME/xotero-demo`;

class Failure extends Error {}

interface Kept {
  readonly isComplete: boolean;
  readonly reader: Account;
  readonly colleague: Account;
  readonly bucket: { readonly access: string; readonly secret: string };
}

function secret(): string {
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  const word = () => Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join("");
  return Array.from({ length: 4 }, word).join("-");
}

function asked(): { port: number; folder: string } {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "8480" },
      data: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65_532) {
    throw new Error("--port takes a number from 1024 to 65532.");
  }
  if (process.getuid?.() === 0) {
    throw new Error("PostgreSQL does not run as root. Start the demo as another user.");
  }
  const state = process.env["XDG_STATE_HOME"] || join(homedir(), ".local/state");
  return { port, folder: resolve(values.data ?? join(state, "xotero-demo")) };
}

async function listening<S extends Server>(server: S, port: number): Promise<S> {
  await new Promise<void>((ready, failed) => {
    server.once("error", failed).listen(port, HOST, ready);
  });
  return server;
}

async function claim(first: number): Promise<void> {
  for (const port of [first, first + 1, first + 2, first + 3]) {
    try {
      const server = await listening(createServer(), port);
      await new Promise((closed) => server.close(closed));
    } catch {
      throw new Failure(
        `Port ${port} on ${HOST} is taken. The demo needs the ports ${first} to ${first + 3}.\nChoose others, for example with --port ${first < 60_000 ? first + 1000 : 9480}.`,
      );
    }
  }
}

function choices(): { port: number; folder: string } {
  try {
    return asked();
  } catch (failure) {
    console.error(`${Object(failure).message}\n\n${usage}`);
    process.exit(2);
  }
}

const { port, folder } = choices();
const kept = join(folder, "demo.json");
const logs = join(folder, "logs");
const data = join(folder, "postgres");
const objects = join(folder, "objects");
const at = (offset: number) => `http://${HOST}:${port + offset}`;
const origins = { client: at(0), api: at(1), bucket: at(2) };
const server = at(3);

const stopping = new AbortController();
const ended = Promise.withResolvers<never>();
const services: { readonly child: ChildProcess; readonly signal: NodeJS.Signals }[] = [];
const fronts: http.Server[] = [];
let sockets = "";

function lastLines(log: string): string {
  return readFileSync(log, "utf8").trimEnd().split("\n").slice(-8).join("\n");
}

const environment = (more: Record<string, string> = {}) => ({
  PATH: process.env["PATH"],
  HOME: folder,
  LC_ALL: "C",
  NO_COLOR: "1",
  ...more,
});

function start(
  name: string,
  signal: "SIGINT" | "SIGTERM",
  command: readonly string[],
  more: Record<string, string> = {},
): void {
  stopping.signal.throwIfAborted();
  const path = join(logs, `${name}.log`);
  const log = openSync(path, "w", 0o600);
  // A Ctrl-C goes to every process of the terminal, and the server has to end before its database.
  const child = spawn("setpriv", ["--pdeathsig", signal.slice(3), ...command], {
    cwd: folder,
    env: environment(more),
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.once("exit", () => {
    if (!stopping.signal.aborted) {
      ended.reject(
        new Failure(`${name} ended by itself. Its log ${path} ends with:\n${lastLines(path)}`),
      );
    }
  });
  services.push({ child, signal });
}

async function stop(): Promise<void> {
  stopping.abort();
  for (const front of fronts) {
    front.close();
    front.closeAllConnections();
  }
  for (const { child, signal } of services.toReversed()) {
    if (child.exitCode !== null || child.signalCode !== null) {
      continue;
    }
    const gone = new Promise((done) => child.once("exit", done));
    child.kill(signal);
    const late = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await gone;
    clearTimeout(late);
  }
  if (sockets !== "") {
    rmSync(sockets, { recursive: true, force: true });
  }
}

async function run(
  command: string,
  args: readonly string[],
  more: Record<string, string> = {},
  input = "",
): Promise<string> {
  const options = { cwd: folder, env: environment(more), signal: stopping.signal };
  const running = promisify(execFile)(command, args, options);
  running.child.stdin?.on("error", () => {}).end(input);
  try {
    return (await running).stdout;
  } catch (failure) {
    throw new Failure(`${command} failed: ${Object(failure).stderr}`, { cause: failure });
  }
}

async function ready(what: string, asks: () => Promise<unknown>): Promise<void> {
  const from = Date.now();
  for (;;) {
    stopping.signal.throwIfAborted();
    try {
      await asks();
      return;
    } catch (failure) {
      if (Date.now() - from > PATIENCE) {
        throw new Failure(
          `${what} did not start in ${PATIENCE / 1000} seconds. The logs are in ${logs}.`,
          {
            cause: failure,
          },
        );
      }
      await sleep(100);
    }
  }
}

const answers = (url: string) => async () => {
  const { ok, status } = await fetch(url);
  if (!ok) {
    throw new Error(`${url} answered ${status}`);
  }
};

const accepts = (socket: string) => () =>
  new Promise<void>((yes, no) => {
    const probe = connect(socket, () => {
      probe.destroy();
      yes();
    }).once("error", no);
  });

async function prepare(): Promise<Kept> {
  const isOurs = existsSync(kept);
  if (!isOurs && existsSync(folder) && readdirSync(folder).length > 0) {
    throw new Failure(
      `${folder} holds files that are not of the demo. Name another folder with --data.`,
    );
  }
  if (existsSync(join(data, "postmaster.pid"))) {
    const isRunning = await run("pg_ctl", ["status", "--pgdata", data]).then(
      () => true,
      () => false,
    );
    if (isRunning) {
      throw new Failure(`Another demo is running with ${folder}. Name another folder with --data.`);
    }
  }
  const before: Kept | null = isOurs ? JSON.parse(readFileSync(kept, "utf8")) : null;
  if (before?.isComplete) {
    mkdirSync(logs, { recursive: true });
    return before;
  }
  for (const part of [data, objects, logs]) {
    rmSync(part, { recursive: true, force: true });
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  mkdirSync(logs);
  mkdirSync(objects);
  const made: Kept = {
    isComplete: false,
    reader: { username: "reader", password: secret() },
    colleague: { username: "colleague", password: secret() },
    bucket: { access: "demo", secret: secret() },
  };
  keep(made);
  return made;
}

function keep(what: Kept): void {
  writeFileSync(`${kept}.new`, JSON.stringify(what, null, 2), { mode: 0o600 });
  renameSync(`${kept}.new`, kept);
}

type Xotero = (...args: string[]) => Promise<string>;

async function register({ username, password }: Account, xotero: Xotero): Promise<void> {
  const file = join(sockets, "password");
  writeFileSync(file, password, { mode: 0o600 });
  const names = ["--username", username, "--display-name", "Reader"];
  await xotero("init", ...names, "--password-file", file);
  rmSync(file);
}

async function invite({ username, password }: Account, xotero: Xotero): Promise<void> {
  const said = await xotero(
    "user",
    "invite",
    "--username",
    username,
    "--display-name",
    "Colleague",
  );
  const token = /#(\S+)/.exec(said)?.[1];
  const accepted = await fetch(`${server}/v1/auth/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [protocolHeader]: "1" },
    body: JSON.stringify({ token, password }),
  });
  if (!accepted.ok) {
    throw new Failure(`The server did not accept the second account: ${accepted.status}`);
  }
}

async function open(): Promise<Kept> {
  await claim(port);
  const found = await prepare();
  const { access, secret } = found.bucket;
  const isNew = !found.isComplete;
  console.log(isNew ? "Starting xotero and making its data." : "Starting xotero.");

  // The path of a Unix socket holds 107 bytes at most, and the folder of the data may be deep.
  sockets = mkdtempSync("/tmp/xotero-demo-");
  if (isNew) {
    const text = ["--encoding=UTF8", "--locale=C"];
    await run("initdb", ["--pgdata", data, ...text, "--username=xotero", "--auth=trust"]);
  }
  start("postgres", "SIGINT", ["postgres", "-D", data, "-k", sockets, "-c", "listen_addresses="]);
  const own = ["--host", sockets, "--username", "xotero"];
  await ready("PostgreSQL", () => run("pg_isready", own));
  start("rustfs", "SIGTERM", ["rustfs", "--address", `${HOST}:${port + 2}`, objects], {
    RUSTFS_ACCESS_KEY: access,
    RUSTFS_SECRET_KEY: secret,
    RUSTFS_CHECK_UPDATES: "false",
    RUSTFS_CONSOLE_ENABLE: "false",
    RUSTFS_CORS_ALLOWED_ORIGINS: origins.client,
    RUST_LOG: "warn",
  });
  await ready("RustFS", answers(`${origins.bucket}/health/ready`));

  const [lookup, files] = [join(sockets, "lookup.sock"), join(sockets, "files.sock")];
  for (const [name, socket] of [
    ["translation-lookup", lookup],
    ["translation-files", files],
  ] as const) {
    const settings = { DEBUG_LEVEL: "0", NODE_CONFIG: JSON.stringify({ port: socket }) };
    start(name, "SIGTERM", ["translation-server"], settings);
  }

  const settings = {
    XOTERO_BIND: `${HOST}:${port + 3}`,
    XOTERO_PUBLIC_URL: origins.api.replace("http:", "https:"),
    XOTERO_UI_ORIGINS: origins.client.replace("http:", "https:"),
    XOTERO_DATABASE_URL: `postgres:///xotero?host=${sockets}&user=xotero`,
    XOTERO_S3_ENDPOINT: origins.bucket,
    XOTERO_S3_REGION: "us-east-1",
    XOTERO_S3_BUCKET: BUCKET,
    XOTERO_S3_ACCESS_KEY: access,
    XOTERO_S3_SECRET_KEY: secret,
    XOTERO_TRANSLATION_LOOKUP_SOCKET: lookup,
    XOTERO_TRANSLATION_FILES_SOCKET: files,
    RUST_LOG: "info",
  };
  const xotero: Xotero = (...args) => run("xotero", args, settings);
  if (isNew) {
    const signed = ["--aws-sigv4", "aws:amz:us-east-1:s3", "--config", "-"];
    const quiet = ["--fail", "--silent", "--show-error", "--request", "PUT"];
    await run(
      "curl",
      [...quiet, ...signed, `${origins.bucket}/${BUCKET}`],
      {},
      `user = "${access}:${secret}"`,
    );
    await run("createdb", [...own, "xotero"]);
    await register(found.reader, xotero);
  }
  start("xotero", "SIGTERM", ["xotero", "serve"], settings);
  await Promise.all([
    ready("The server", answers(`${server}/health/ready`)),
    ready("The translation of lookups", accepts(lookup)),
    ready("The translation of files", accepts(files)),
  ]);
  if (isNew) {
    await invite(found.colleague, xotero);
    await seed(server, found.reader, found.colleague);
    keep({ ...found, isComplete: true });
  }
  stopping.signal.throwIfAborted();
  const client = process.env["XOTERO_CLIENT"];
  if (client === undefined) {
    throw new Failure("XOTERO_CLIENT does not name the files of the client.");
  }
  fronts.push(
    await listening(apiFront(server, origins), port + 1),
    await listening(clientSite(client, origins), port),
  );
  return found;
}

const signalled = new Promise<void>((resolve) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => resolve());
  }
});
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

try {
  const found = await Promise.race([open(), signalled, ended.promise]);
  if (found !== undefined) {
    console.log(`
  Open      ${origins.client}
  Username  ${found.reader.username}
  Password  ${found.reader.password}

Tick "Remember this device" to use the client without a connection too.
A second account shares the group "Gauge readers" with the first one.
Sign in with it in another browser or in a private window.

  Username  ${found.colleague.username}
  Password  ${found.colleague.password}

The data is in ${folder}
Ctrl-C ends the demo.`);
    await Promise.race([signalled, ended.promise]);
  }
  console.log("\nStopping.");
} catch (failure) {
  console.error(failure instanceof Failure ? failure.message : failure);
  process.exitCode = 1;
}
await stop();
if (services.length > 0) {
  const { isComplete }: Kept = JSON.parse(readFileSync(kept, "utf8"));
  console.log(
    isComplete
      ? `The demo has ended. Its data stays in ${folder}
The next start uses it again. Delete the folder to begin with new data.`
      : `The demo has ended before its data was made. The next start makes it anew in ${folder}`,
  );
}
process.exit();
