import { mkdirSync, mkdtempSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Plugin } from "vite";
import {
  type CommandId,
  type Epoch,
  type LibraryId,
  limits,
  type RecordId,
  type Tokens,
} from "../src/api/generated.ts";
import type { Base } from "../src/core/command.ts";
import { openBrowser } from "./browser.ts";
import { patient } from "./limits.ts";
import type { Trial } from "./page.ts";
import { addressOf, bundle, openServer, password, removeFolder, type Server } from "./place.ts";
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
const [size, rate, bound] = [
  Number(given.mib) * 2 ** 20,
  Number(given.kibs) * 1024,
  Number(given.minutes) * 60_000,
];
const work = mkdtempSync(join(tmpdir(), "slow-"));
const host = "127.0.0.1";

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
    const [storage, port] = addressOf(0, 9000).split(":");
    const to = connect(Number(port), storage);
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
let server: Server | undefined;
async function ask<T>(url: string, body: unknown, token = ""): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Xotero-Client": "1",
      ...(token === "" ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function trial(): Promise<boolean> {
  const [pages, logs, home] = [join(work, "pages"), join(work, "logs"), join(work, "home")];
  mkdirSync(logs);
  mkdirSync(home);
  await bundle("page.ts", pages, plugins);
  const environment = { XOTERO_S3_ENDPOINT: line.origin };
  server = await openServer({ home, logs, environment });
  const { origin: upstream, sql, addUser } = server;
  await addUser("ann");

  const login = { username: "ann", password, remember: true };
  const tokens = await ask<Tokens>(`${upstream}/v1/auth/login`, login);
  const library = (await sql(`
    select library_id from personal_libraries join users on users.id = user_id
    where username = 'ann'`)) as LibraryId;
  const epoch = (await sql("select epoch from instance")) as Epoch;
  const attachment = "01a28dbe-7900-7c1a-9e44-000000000001" as RecordId;
  const time = Date.now().toString(16).padStart(12, "0");
  const id = `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}` as CommandId;
  const create = { id, type: "attachment.create", attachment, parent: null, values: {} };
  const commands = `${upstream}/v1/libraries/${library}/commands`;
  await ask(commands, { epoch, commands: [create] }, tokens.accessToken);

  const files = await openFiles(pages, upstream);
  const browser = await openBrowser(given.browser);
  const context = await browser.launch(join(work, "profile"));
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
        ...{ browser: browser.name, case: given.case, mib: size / 2 ** 20, kibs: rate / 1024 },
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
  await server?.close();
  await removeFolder(work);
}
console.log(isRight ? "right" : "WRONG");
process.exit(isRight ? 0 : 1);
