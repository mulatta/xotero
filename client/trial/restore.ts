import { execFile } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Command, CommandId, Epoch, RecordId } from "../src/api/generated.ts";
import type { Base } from "../src/core/command.ts";
import { next, nextEdits } from "../test/migrations/next.ts";
import type { Tab } from "./browser.ts";
import type { End, Logged } from "./check.ts";
import { patient, until as untilIn, within } from "./limits.ts";
import type { Device, DeviceName, Scenario, World } from "./run.ts";
import { update } from "./update.ts";

const run = promisify(execFile);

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

const newer = new Map<string, Promise<void>>();

export function scenario(seed: number): Scenario {
  const fronts = new Map<DeviceName, Front>();
  const front = (device: Device) => {
    const found = fronts.get(device.name);
    if (found === undefined) {
      throw new Error(`${device.name} has no proxy`);
    }
    return found;
  };

  async function play(world: World): Promise<Pick<End, "past" | "witness">> {
    const { all, seconds, sql, use, note, count, wrong, proxy, home, server } = world;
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

    const until = (what: string, holds: () => boolean | Promise<boolean>) =>
      untilIn(what, holds, "sync").catch((failure) =>
        wrong("the trial did its work", `never: ${what}`, String(failure)),
      );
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
      const [id, note, parent] = [world.mint(), world.itemId(7), world.itemId(1)];
      const text = `A large text ${"of many words ".repeat(6000)}`;
      await change({ id, type: "note.create", note, parent, values: { text } });
      return note;
    }

    async function changeAfter(item: RecordId, made: CommandId): Promise<void> {
      note("a device changes a record that the backup holds");
      const draft = { type: "item.set", item, field: "title", value: "After the backup" } as const;
      const said = await use(
        shownTab(late),
        "edit",
        world.library,
        [{ ...draft, base: { version: made } as Base }],
        [],
      );
      witness = said.saved ? said.fates[0]?.id : undefined;
      if (witness === undefined) {
        wrong("the trial did its work", "a change after the backup was not saved", said);
        return;
      }
      await until(`${late.name} hears that the server applied a change after the backup`, () =>
        proxy.wire.some(
          ({ device, outcomes }) =>
            device === late.name &&
            (outcomes ?? []).some(({ id, result }) => id === witness && result === "applied"),
        ),
      );
    }

    async function restore(): Promise<{ epoch: Epoch; lost: Logged[] }> {
      const file = join(home, "backup");
      const place = ["--host", home, "--username", "postgres"];
      const text = holdOn(late.name, front(late), noteText);
      const large = await largeNote();
      const [kept, made] = [world.mint() as string as RecordId, world.mint()];
      await change({
        id: made,
        type: "item.create",
        item: kept,
        values: { type: "book", title: "In the backup" },
      });
      await caught(text, "a device asks for the text of the large note");
      world.pool.push(large);
      note("back the database up");
      await run("pg_dump", [...place, "--format=custom", "--file", file, "xotero"]);
      await changeAfter(kept, made);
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
    let witness: CommandId | undefined;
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
        let waiting = 0;
        await until(`${device.name} has an edit in its outbox at its update`, async () => {
          ({ waiting } = await use(shownTab(device), "state"));
          return waiting > 0;
        });
        count("edits in an outbox at the update", waiting);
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
        await within("the start of the migration", tab.evaluate(begins), "start");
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
    return witness === undefined ? { past } : { past, witness };
  }

  return {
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
    },
  };
}
