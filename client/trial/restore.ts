import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Plugin } from "vite";
import type { Command, Epoch, RecordId } from "../src/api/generated.ts";
import { next, nextEdits } from "../test/migrations/next.ts";
import type { Logged } from "./check.ts";
import type { Device, DeviceName, Scenario, Tab, World } from "./run.ts";

const run = promisify(execFile);
const patience = 90_000;

interface Hold {
  readonly device: DeviceName;
  readonly route: RegExp;
  readonly caught: Promise<void>;
  catch(): void;
  readonly released: Promise<void>;
  release(): void;
  wasHeard: boolean;
}

class Front {
  readonly #server: http.Server;
  readonly holds: Hold[] = [];
  lowest = 1;
  refusals = 0;
  epoch: Epoch | null = null;
  readonly origin: string;

  private constructor(server: http.Server) {
    this.#server = server;
    this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  static async open(behind: string): Promise<Front> {
    const server = http.createServer();
    server.listen(0, "127.0.0.1");
    await new Promise((ready) => server.once("listening", ready));
    const front = new Front(server);
    server.on("request", (request, response) => {
      front.#pass(behind, request, response).catch(() => request.socket.destroy());
    });
    return front;
  }

  async #pass(
    behind: string,
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const { method = "GET", url = "/", headers } = request;
    const body = await bytesOf(request);
    this.epoch =
      (new URL(url, this.origin).searchParams.get("epoch") as Epoch | null) ?? this.epoch;
    if (method !== "OPTIONS" && Number(headers["xotero-client"]) < this.lowest) {
      this.refusals += 1;
      response.writeHead(426, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json",
      });
      response.end(JSON.stringify({ code: "client_too_old", lowest: this.lowest }));
      return;
    }
    const answer = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const passed = http.request(behind + url, { method, headers }, resolve);
      passed.once("error", reject);
      passed.end(body);
    });
    const text = await bytesOf(answer);
    const status = answer.statusCode ?? 502;
    const hold = this.holds.find(({ route }) => status === 200 && route.test(`${method} ${url}`));
    if (hold !== undefined) {
      this.holds.splice(this.holds.indexOf(hold), 1);
      hold.catch();
      await hold.released;
      hold.wasHeard = !request.socket.destroyed;
    }
    response.writeHead(status, answer.headers);
    response.end(text);
  }

  close(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }
}

async function bytesOf(message: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function holdOn(device: DeviceName, front: Front, route: RegExp): Hold {
  const caught = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const hold = {
    ...{ device, route, wasHeard: false },
    ...{ caught: caught.promise, catch: caught.resolve },
    ...{ released: released.promise, release: released.resolve },
  };
  front.holds.push(hold);
  return hold;
}

const commands = /^POST .*\/commands$/;
const changes = /^GET .*\/changes\?/;
const noteText = /^GET .*\/text$/;

const longEnoughToDieIn = (step: string) =>
  step.replace(
    "drop table edit;\n",
    `drop table edit;
create temp table slow as
  with recursive n(i) as (select 1 union all select i + 1 from n limit 3000000) select max(i) from n;
drop table temp.slow;
`,
  );
const updated = (step: string): readonly [file: RegExp, from: string, to: string][] => [
  [
    /core\/schema\.ts$/,
    "[kept + loaded]",
    `[kept + loaded, ${JSON.stringify(longEnoughToDieIn(step))}]`,
  ],
  [
    /core\/schema\.ts$/,
    'driver.exec("begin immediate");',
    'driver.exec("begin immediate"); new BroadcastChannel("migration").postMessage("begins");',
  ],
  [/api\/generated\.ts$/, "export const protocol = 1;", "export const protocol = 2;"],
];
const update = (step: string) => (): Plugin[] => [
  {
    name: "the next version of the client",
    transform: (code, id) =>
      updated(step)
        .filter(([file]) => file.test(id))
        .reduce((text, [, from, to]) => {
          if (!text.includes(from)) {
            throw new Error(`${id} has no ${from}`);
          }
          return text.replace(from, () => to);
        }, code),
  },
];
const newer = new Map<string, Promise<void>>();

export function restoreScenario(seed: number): Scenario {
  const fronts = new Map<DeviceName, Front>();
  const front = (device: Device) => {
    const found = fronts.get(device.name);
    if (found === undefined) {
      throw new Error(`${device.name} has no proxy`);
    }
    return found;
  };
  let bucket: { kill(): Promise<void> } | undefined;

  async function play(world: World): Promise<{ past: { epoch: Epoch; lost: Logged[] } }> {
    const { all, seconds, sql, use, note, count, wrong, proxy, patient, home, server } = world;
    const part = (share: number) => sleep(seconds * 1000 * share);
    const [late, early, away] = [0, 1, 2].map((n) => all[(seed + n) % all.length]) as [
      Device,
      Device,
      Device,
    ];
    const isTogether = seed % 2 === 0 && world.variant === "none";
    const keepsCopies = seed % 3 !== 0;
    const folder = keepsCopies ? "newer" : "newer-without-copies";
    const epochNow = async () => (await sql("select epoch from instance")) as Epoch;
    const logged = async () =>
      JSON.parse(
        (await sql("select json_agg(to_json(l) order by seq) from trial_log l")) || "[]",
      ) as (Logged & { seq: number })[];
    const shownTab = (device: Device) => device.tabs[device.shown] as Tab;

    async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<boolean> {
      const ends = Date.now() + patience;
      while (!(await holds())) {
        if (Date.now() > ends) {
          wrong("the trial did its work", `never: ${what}`);
          return false;
        }
        await sleep(100);
      }
      return true;
    }
    const caught = (hold: Hold, what: string) => {
      let is = false;
      void hold.caught.then(() => {
        is = true;
      });
      return until(what, () => is);
    };
    const settle = async (hold: Hold, what: string) => {
      hold.release();
      await sleep(500);
      if (hold.wasHeard) {
        count(what);
      } else {
        wrong("the trial did its work", `${hold.device} did not hear: ${what}`);
      }
    };

    async function signIn(device: Device): Promise<void> {
      await patient(async () => {
        const tokens = await world.tokensOf(device.name);
        const said = await use(shownTab(device), "login", tokens);
        if (said !== "done") {
          throw new Error(`a login ended with ${said}`);
        }
      });
      count("a login after the restore");
    }

    async function change(command: Command): Promise<void> {
      const { outcomes } = await world.send([command]);
      if (outcomes[0]?.result !== "applied") {
        throw new Error(`${command.type} was refused: ${JSON.stringify(outcomes)}`);
      }
    }

    async function largeNote(): Promise<RecordId> {
      const [id, note, parent] = [world.mint(), world.itemId(5), world.itemId(1)];
      const text = `A large text ${"of many words ".repeat(6000)}`;
      await change({ id, type: "note.create", note, parent, values: { text } });
      return note;
    }

    async function restore(): Promise<{ epoch: Epoch; lost: Logged[] }> {
      const file = join(home, "backup");
      const place = ["--host", home, "--username", "postgres"];
      const text = holdOn(late.name, front(late), noteText);
      world.pool.push(await largeNote());
      await caught(text, "a device asks for the text of the large note");
      note("back the database up");
      await run("pg_dump", [...place, "--format=custom", "--file", file, "xotero"]);
      await part(0.3);

      note("a device goes offline and its outbox fills");
      proxy.offline(away.name, 3_600_000);
      await part(0.15);
      const held = [
        text,
        holdOn(late.name, front(late), commands),
        holdOn(early.name, front(early), commands),
        holdOn(early.name, front(early), changes),
      ];
      const item = world.mint() as string as RecordId;
      const values = { type: "book", title: "A change to ask for" } as const;
      await change({ id: world.mint(), type: "item.create", item, values });
      const deliver = (which: (hold: Hold) => boolean, when: string) =>
        Promise.all(
          held
            .filter(which)
            .map((hold) => settle(held.splice(held.indexOf(hold), 1)[0] as Hold, when)),
        );
      await Promise.all(
        held.map((hold) => caught(hold, `an answer to ${hold.device} is held back`)),
      );
      await world.killOnceTold(away, async () => {
        await server.kill();
        await until("the server left the database", async () => {
          const open = "select count(*) from pg_stat_activity where datname = 'xotero'";
          return (await sql(open, "postgres")) === "0";
        });
        const old = { epoch: await epochNow(), log: await logged() };
        if (seed % 4 < 2) {
          await deliver(
            ({ device }) => device === early.name,
            "an old answer came while the server was away",
          );
        }

        note("restore the backup");
        await sql("drop database xotero with (force)", "postgres");
        await sql("create database xotero", "postgres");
        await run("pg_restore", [...place, "--dbname", "xotero", "--exit-on-error", file]);
        const kept = new Set((await logged()).map(({ seq }) => seq));
        past = { epoch: old.epoch, lost: old.log.filter(({ seq }) => !kept.has(seq)) };
        await world.xotero("restored", "--passwords", "keep", "--accept-late-uploads");
        if (world.variant === "keeps the old epoch") {
          await sql(`update instance set epoch = '${old.epoch}'`);
        } else if ((await epochNow()) === old.epoch) {
          wrong("the trial did its work", "the restore began no epoch");
        }
        if (isTogether) {
          askForUpdate();
        }
        proxy.offline(away.name, 0);
        await server.start();
        await world.enter();
        note("the restored server runs");
      });
      count("edits acknowledged after the backup", past.lost.filter(isApplied).length);
      if (isTogether) {
        await allTooOld();
        await deliver(() => true, "an old answer came to a client that is too old");
        await updateAll();
      }
      await Promise.all(all.map(signIn));
      if (world.variant === "none") {
        for (const device of [late, early]) {
          const knows = () => front(device).epoch !== past.epoch;
          await until(`${device.name} hears of the new epoch`, knows);
        }
        await sleep(1000);
      }
      await deliver(() => true, "an old answer came after the new epoch");
      return past;
    }
    let past: { epoch: Epoch; lost: Logged[] } = { epoch: "" as Epoch, lost: [] };
    const isApplied = ({ what, result }: Logged) => what === "outcome" && result === "applied";

    function askForUpdate(): void {
      note("the server asks for a newer client");
      for (const each of fronts.values()) {
        each.lowest = 2;
      }
    }

    const allTooOld = () =>
      Promise.all(
        all.map((device) =>
          until(`${device.name} says that it is too old`, async () => {
            const { tooOld } = await use(shownTab(device), "state");
            return tooOld;
          }),
        ),
      );

    async function updateAll(): Promise<void> {
      await allTooOld();
      await part(0.15);
      for (const device of all) {
        const { waiting } = await use(shownTab(device), "state");
        count("edits in an outbox at the update", waiting);
        if (waiting === 0) {
          wrong("the trial did its work", `${device.name} had an empty outbox at its update`);
        }
      }
      await newer.get(folder);
      world.path = `${folder}/index.html`;
      await Promise.all([
        killAndOpen(early),
        ...[late, away].map(async (device) => {
          const old = device.tabs[0] as Tab;
          await world.openTab(device, 0);
          const draft = {
            type: "item.create",
            item: world.mint() as string as RecordId,
            values: {},
          } as const;
          const said = await use(old, "edit", world.library, [draft], []);
          if (said.saved || said.why !== "another build") {
            wrong("an older tab cannot write after an update", device.name, said);
          }
          await old.close();
          await world.closeTab(device, 1);
          await world.openTab(device, 1);
          count("a newer tab took over from an older one");
        }),
      ]);
      for (const device of all) {
        const { tooOld } = await use(shownTab(device), "state");
        if (tooOld) {
          wrong("the newer client works", device.name);
        }
      }
    }

    async function killAndOpen(device: Device): Promise<void> {
      const account = world.accountOf(device.name);
      let died = 0;
      for (const after of [0, 150, 300]) {
        world.killBrowser(device);
        device.context = await world.browserOf(device);
        const tab = await world.blank(device);
        await tab.evaluate(
          ([account, origin]) => {
            const { promise, resolve } = Promise.withResolvers<void>();
            new BroadcastChannel("migration").onmessage = () => resolve();
            Object.assign(window, { begins: promise });
            window.trial.open({ account }, origin).catch(() => {});
          },
          [account, front(device).origin] as const,
        );
        const begins = () => (window as unknown as { begins: Promise<void> }).begins;
        await world.within(90_000, "the start of the migration", tab.evaluate(begins, null));
        await sleep(after);
        world.killBrowser(device);
        device.context = await world.browserOf(device);
        const schema = (await use(await world.blank(device), "dump", account))?.schema;
        if (schema !== 1) {
          break;
        }
        died += 1;
      }
      count("a browser died in the migration", died);
      if (died === 0) {
        wrong("the trial did its work", `no kill met the migration of ${device.name}`);
      }
      world.killBrowser(device);
      await world.launch(device);
    }

    if (!newer.has(folder)) {
      const step = keepsCopies ? nextEdits : next;
      newer.set(folder, world.bundle(join(world.pages, folder), update(step)));
    }
    await part(0.25);
    await restore();
    await part(0.3);
    if (!isTogether && world.variant === "none") {
      askForUpdate();
      await updateAll();
      await part(0.2);
    }
    return { past };
  }

  return {
    begin: async ({ home, host, start, service }) => {
      const data = join(home, "bucket");
      mkdirSync(join(data, "trial"), { recursive: true });
      const endpoint = `${host}:9000`;
      const keys = ["--access-key", "rustfsadmin", "--secret-key", "rustfsadmin"];
      const rustfs = service(
        () =>
          start("rustfs", "rustfs", ["--address", endpoint, ...keys, data], {
            ...{ HOME: home, RUSTFS_CONSOLE_ENABLE: "false" },
          }),
        async () => {
          if (!(await fetch(`http://${endpoint}/health/ready`)).ok) {
            throw new Error("RustFS is not ready");
          }
        },
      );
      bucket = rustfs;
      await rustfs.start();
      return {
        XOTERO_S3_ENDPOINT: `http://${endpoint}`,
        XOTERO_S3_BUCKET: "trial",
        XOTERO_S3_ACCESS_KEY: "rustfsadmin",
        XOTERO_S3_SECRET_KEY: "rustfsadmin",
      };
    },
    origin: async (device, proxy) => {
      const found = fronts.get(device) ?? (await Front.open(proxy.origin(device)));
      fronts.set(device, found);
      return found.origin;
    },
    play,
    close: async () => {
      for (const each of fronts.values()) {
        each.close();
      }
      await bucket?.kill();
    },
  };
}
