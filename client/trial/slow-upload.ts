import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { build, type Plugin } from "vite";
import {
  type CommandId,
  type Epoch,
  type LibraryId,
  limits,
  type RecordId,
  type Tokens,
} from "../src/api/generated.ts";
import type { Base } from "../src/core/command.ts";
import { makeBucket } from "./bucket.ts";
import type { Trial } from "./page.ts";
import { openFiles } from "./proxy.ts";

const { values: given } = parseArgs({
  options: {
    browser: { type: "string", default: "chromium" },
    case: { type: "string", default: "arrives" },
    mib: { type: "string", default: "16" },
    kibs: { type: "string", default: "256" },
    minutes: { type: "string", default: String(limits.uploadMillis / 60_000) },
  },
});
const { browser } = given;
const [size, rate, bound] = [
  Number(given.mib) * 2 ** 20,
  Number(given.kibs) * 1024,
  Number(given.minutes) * 60_000,
];
const run = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), "slow-"));
const host = "127.0.0.1";
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, host, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
const [serverPort, bucketPort] = [await freePort(), await freePort()];
const upstream = `http://${host}:${serverPort}`;
const storage = `http://${host}:${bucketPort}`;
const keys = { access: "trialaccess", secret: "trialsecret" };
const password = "correct horse battery";
const running: ChildProcess[] = [];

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

interface Line {
  readonly origin: string;
  readonly began: number[];
  passed: number;
  stops: number;
  close(): void;
}

async function openLine(): Promise<Line> {
  const sockets = new Set<Socket>();
  const line = { origin: "", began: [] as number[], passed: 0, stops: Number.POSITIVE_INFINITY };
  const server = createServer({ highWaterMark: 16_384 }, (from) => {
    const to = connect(bucketPort, host);
    let isPost = false;
    let passed = 0;
    for (const socket of [from, to]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        from.destroy();
        to.destroy();
      });
    }
    to.pipe(from);
    from.on("data", async (piece: Buffer) => {
      if (!isPost && piece.toString("latin1", 0, 5) === "POST ") {
        isPost = true;
        line.began.push(performance.now());
        if (line.began.length > 1) {
          line.stops = Number.POSITIVE_INFINITY;
        }
      }
      from.pause();
      if (isPost) {
        await sleep((piece.length / rate) * 1000);
        while (passed >= line.stops && !from.destroyed) {
          await sleep(100);
        }
        passed += piece.length;
        line.passed += piece.length;
      }
      to.write(piece);
      from.resume();
    });
  });
  await new Promise<void>((ready) => server.listen(0, host, ready));
  return Object.assign(line, {
    origin: `http://${host}:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  });
}

const instead: readonly [file: RegExp, from: string, to: string][] = [
  [/api\/generated\.ts$/, `uploadMillis: ${limits.uploadMillis}`, `uploadMillis: ${bound}`],
  [
    /host\/owner\.ts$/,
    "request.upload.onprogress = moved;",
    `const heard = new BroadcastChannel("progress");
     request.upload.onprogress = ({ loaded }) => {
       heard.postMessage(loaded);
       moved();
     };`,
  ],
];
const plugins = (): Plugin[] => [
  {
    name: "tell the progress",
    enforce: "pre",
    transform: (code, id) =>
      instead
        .filter(([file]) => file.test(id))
        .reduce((text, [, from, to]) => {
          if (!text.includes(from)) {
            throw new Error(`${id} has no ${from}`);
          }
          return text.replace(from, () => to);
        }, code),
  },
];

const line = await openLine();
const env = {
  PATH: process.env["PATH"],
  NO_COLOR: "1",
  XOTERO_BIND: `${host}:${serverPort}`,
  XOTERO_PUBLIC_URL: upstream,
  XOTERO_DATABASE_URL: `postgres:///xotero?host=${work}&user=postgres`,
  XOTERO_S3_ENDPOINT: line.origin,
  XOTERO_S3_REGION: "us-east-1",
  XOTERO_S3_BUCKET: "trial",
  XOTERO_S3_ACCESS_KEY: keys.access,
  XOTERO_S3_SECRET_KEY: keys.secret,
  RUSTFS_CONSOLE_ENABLE: "false",
  RUSTFS_CORS_ALLOWED_ORIGINS: "*",
  RUST_LOG: "warn,rustfs=error",
  HOME: work,
};
const start = (command: string, ...args: string[]) => {
  const log = openSync(join(work, `${command}.log`), "a");
  running.push(spawn(command, args, { env, stdio: ["ignore", log, log] }));
};
const sql = async (text: string, database = "xotero") => {
  const args = ["--host", work, "--username=postgres", "--dbname", database, "--no-psqlrc"];
  return (await run("psql", [...args, "-A", "-t", "-c", text])).stdout.trim();
};
const answers = (address: string) => async () => {
  if (!(await fetch(address)).ok) {
    throw new Error(`${address} is not ready`);
  }
};
async function ask<T>(path: string, body: unknown, token = ""): Promise<T> {
  const response = await fetch(upstream + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Xotero-Client": "1",
      ...(token === "" ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${path}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function trial(): Promise<boolean> {
  const pages = join(work, "pages");
  await build({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "warn",
    plugins: plugins(),
    build: {
      outDir: pages,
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
  writeFileSync(join(pages, "index.html"), '<script type="module" src="page.js"></script>');
  await run("initdb", ["--pgdata", join(work, "data"), "--username=postgres", "--auth=trust"]);
  start("postgres", "-D", join(work, "data"), "-k", work, "-c", "listen_addresses=");
  mkdirSync(join(work, "objects"));
  const access = ["--access-key", keys.access, "--secret-key", keys.secret];
  start("rustfs", "--address", `${host}:${bucketPort}`, ...access, join(work, "objects"));
  await patient(() => sql("create database xotero", "postgres"));
  await patient(answers(`${storage}/health/ready`));
  await patient(() => makeBucket(storage, "trial", keys));
  writeFileSync(join(work, "password"), password);
  const secret = ["--password-file", join(work, "password")];
  await run("xotero", ["migrate"], { env });
  await run("xotero", ["init", "--username", "ann", "--display-name", "Ann", ...secret], { env });
  start("xotero", "serve");
  await patient(answers(`${upstream}/health/live`));

  const login = { username: "ann", password, remember: true };
  const tokens = await ask<Tokens>("/v1/auth/login", login);
  const library = (await sql("select library_id from personal_libraries")) as LibraryId;
  const epoch = (await sql("select epoch from instance")) as Epoch;
  const attachment = "01a28dbe-7900-7c1a-9e44-000000000001" as RecordId;
  const time = Date.now().toString(16).padStart(12, "0");
  const id = `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}` as CommandId;
  const create = { id, type: "attachment.create", attachment, parent: null, values: {} };
  await ask(`/v1/libraries/${library}/commands`, { epoch, commands: [create] }, tokens.accessToken);

  const files = await openFiles(pages);
  const { default: playwright } = await import(
    join(process.env["PLAYWRIGHT_DRIVER"] ?? "", "index.mjs")
  );
  const context = await playwright[browser].launchPersistentContext(join(work, "profile"), {
    headless: true,
    args: browser === "chromium" ? ["--no-sandbox"] : [],
  });
  try {
    const tab = await context.newPage();
    await tab.goto(files.origin);
    await tab.waitForFunction(() => window.trial !== undefined);
    await tab.evaluate(() => {
      const heard: [number, number][] = [];
      Object.assign(window, { heard });
      new BroadcastChannel("progress").onmessage = ({ data }) => {
        heard.push([performance.now(), data]);
      };
    });
    await tab.evaluate(
      ([tokens, origin]: [Tokens, string]) => window.trial.open({ tokens }, origin),
      [tokens, upstream],
    );
    line.stops = given.case === "stalls" ? size / 2 : Number.POSITIVE_INFINITY;
    await patient(async () => {
      const answer = await tab.evaluate(
        ([library, attachment, size]: [LibraryId, RecordId, number]) =>
          window.trial.attach(library, attachment, { version: null } as Base, "slow", size),
        [library, attachment, size],
      );
      if (!answer.answer.saved) {
        throw new Error(JSON.stringify(answer));
      }
    });
    const attached = performance.now();
    const latest = attached + bound + (size / rate) * 1000 + 15 * 60_000;
    let why: string | undefined;
    let isThere = false;
    while (!isThere && why === undefined && performance.now() < latest) {
      await sleep(500);
      const kept = await tab.evaluate(() => window.trial.kept() as ReturnType<Trial["kept"]>);
      why = kept.files[0]?.why;
      isThere = (await sql("select count(*) from files")) === "1";
    }
    const ended = performance.now();
    const heard: [number, number][] = await tab.evaluate(() => Reflect.get(window, "heard"));
    const gaps = heard.slice(1).map(([at], n) => at - (heard[n]?.[0] ?? at));
    const seconds = (ms: number | undefined) =>
      ms === undefined ? null : Math.round(ms / 100) / 10;
    console.log(
      JSON.stringify({
        ...{ browser, case: given.case, mib: size / 2 ** 20, kibs: rate / 1024 },
        "bound in minutes": bound / 60_000,
        "the client says": why ?? (isThere ? "attached" : "nothing"),
        "seconds until then": seconds(ended - attached),
        "seconds until a post began": line.began.map((at) => seconds(at - attached)),
        "seconds from the first post": seconds(ended - (line.began[0] ?? ended)),
        "reports of progress": heard.length,
        "longest silence in seconds": seconds(Math.max(0, ...gaps)),
        "MiB that the browser counts": Math.max(0, ...heard.map(([, loaded]) => loaded)) / 2 ** 20,
        "MiB through the line": line.passed / 2 ** 20,
      }),
    );
    return given.case === "too-slow"
      ? why === "too slow" && line.began.length === 1
      : isThere && line.began.length === (given.case === "stalls" ? 2 : 1);
  } finally {
    await context.close();
    files.close();
  }
}

let isRight = false;
try {
  isRight = await trial();
} finally {
  line.close();
  const gone = running.map((child) => new Promise((done) => child.once("exit", done)));
  for (const child of running) {
    child.kill("SIGKILL");
  }
  await Promise.race([Promise.all(gone), sleep(5_000)]);
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
console.log(isRight ? "right" : "WRONG");
process.exit(isRight ? 0 : 1);
