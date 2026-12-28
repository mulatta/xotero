import { vi } from "vitest";
import type { AccessToken, RefreshToken, Tokens } from "../src/api/generated.ts";
import type { Bind, Driver } from "../src/core/db.ts";
import type { Going } from "../src/core/session.ts";
import type { AccountDir, Bytes, Place } from "../src/host/disk.ts";
import type { Message, Order, Port, Start, Word } from "../src/host/owner.ts";
import type { Client } from "../src/host/tab.ts";
import { epoch, home, settings, user } from "./canned.ts";
import { type TestDriver, testDriver } from "./driver.ts";

export const account = home as string as AccountDir;
export const origin = "https://api.example";

const { setImmediate: turn } = globalThis as unknown as {
  setImmediate(work: (nothing: void) => void): void;
};
const later = globalThis.setTimeout;
const PATIENCE = 10_000;

export async function settled(turns = 30): Promise<void> {
  for (let left = turns; left > 0; left -= 1) {
    if (vi.isFakeTimers()) {
      vi.advanceTimersByTime(0);
    }
    await new Promise((resolve) => turn(resolve));
  }
}

export async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 250) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 250));
    await settled(5);
  }
  await settled();
}

export async function until(holds: () => boolean, ms = 10_000): Promise<void> {
  await settled();
  for (let left = ms; !holds() && left > 0; left -= 250) {
    await pass(250);
  }
  for (let left = PATIENCE; !holds(); left -= 10) {
    if (left <= 0) {
      throw new Error(`it did not come true: ${holds}`);
    }
    await new Promise((resolve) => later(resolve, 10));
    await settled();
  }
}

interface Kept {
  driver: TestDriver;
  held: boolean;
  bytes: Bytes;
  going: Going | null;
}

const accounts = new Map<AccountDir, Kept>();
let inMemory = 0;

const { take, OtherBytes, isWhole } =
  await vi.importActual<typeof import("../src/host/disk.ts")>("../src/host/disk.ts");

async function room(): Promise<Bytes> {
  const { bytes, release } = await take(null);
  release();
  const written =
    <A extends unknown[], R>(write: (...given: A) => Promise<R>) =>
    async (...given: A) => {
      await disk.writing;
      if (disk.full || disk.fits <= 0) {
        throw new Error("disk full");
      }
      const stored = await write(...given);
      disk.fits -= 1;
      return stored;
    };
  let dropped: Promise<unknown> = Promise.resolve();
  return {
    ...bytes,
    put: written(bytes.put),
    save: written(bytes.save),
    drop: (sha256) => {
      const held = disk.dropping;
      disk.dropping = Promise.resolve();
      const dropping = held.then(async () => {
        await bytes.drop(sha256);
        disk.fits += 1;
        disk.dropped.push(sha256);
      });
      dropped = Promise.allSettled([dropped, dropping]);
      return dropping;
    },
    settled: async () => {
      await dropped;
    },
  };
}

export const disk = {
  accounts,
  erased: [] as AccountDir[],
  erasing: Promise.resolve(),
  marking: Promise.resolve(),
  writing: Promise.resolve(),
  dropping: Promise.resolve(),
  full: false,
  fits: Number.POSITIVE_INFINITY,
  dropped: [] as string[],
  shut: false,
  stuck: false,
  newer: false,
  locked: 0,
  stays: 0,
  meets: (_sql: string): void => {},
  get inMemory() {
    return inMemory;
  },
  module: {
    OtherBytes,
    isWhole,
    isFull: (failure: unknown) => failure instanceof Error && failure.message === "disk full",
    take: async (name: AccountDir | null, make = false): Promise<Place | null> => {
      if (disk.locked > 0) {
        disk.locked -= 1;
        throw new Error("a file is locked");
      }
      if (disk.shut) {
        throw new Error("disk full");
      }
      if (name === null) {
        inMemory += 1;
        const driver = testDriver();
        return {
          driver,
          bytes: await room(),
          going: null,
          mark: async () => {},
          release: () => driver.close(),
        };
      }
      const known = accounts.get(name);
      if (known?.held) {
        throw new Error("two owners hold one database");
      }
      if (known === undefined && !make) {
        return null;
      }
      const bytes = known?.bytes ?? (await room());
      const going = known?.going ?? null;
      const kept: Kept = {
        driver: known?.driver.reopen() ?? testDriver(),
        held: true,
        bytes,
        going,
      };
      accounts.set(name, kept);
      return {
        driver: filling(kept.driver),
        bytes,
        going,
        mark: async (how) => {
          await disk.marking;
          kept.going = how;
        },
        release: () => {
          kept.held = false;
        },
      };
    },
    erase: async (name: AccountDir) => {
      if (accounts.get(name)?.held) {
        throw new Error("an owner holds the database");
      }
      await disk.erasing;
      if (disk.stays > 0) {
        disk.stays -= 1;
        throw new Error("a file stays");
      }
      accounts.delete(name);
      disk.erased.push(name);
    },
  },
};

function filling(driver: Driver): Driver {
  if (disk.newer) {
    driver.exec("pragma user_version = 99");
  }
  const changed = () => driver.prepare("select total_changes() as n").all([])[0]?.["n"];
  let before = changed();
  return {
    ...driver,
    transacting: () => driver.transacting(),
    written: () => driver.written(),
    prepare: (sql) => {
      const { all, numbers, run } = driver.prepare(sql);
      const met =
        <R>(work: (bind: readonly Bind[]) => R) =>
        (bind: readonly Bind[]) => {
          disk.meets(sql);
          return work(bind);
        };
      return { all: met(all), numbers: met(numbers), run: met(run) };
    },
    exec: (sql) => {
      if (sql.startsWith("begin")) {
        if (disk.stuck) {
          throw new Error("disk full");
        }
        before = changed();
      }
      if (disk.full && sql === "commit" && changed() !== before) {
        throw new Error("disk full");
      }
      driver.exec(sql);
    },
  };
}

export function rowsOf<R>(sql: string, name = account): R[] {
  return (accounts.get(name)?.driver.prepare(sql).all([]) ?? []) as R[];
}

export const tokens = (n: number, remember = true): Tokens => ({
  accessToken: `xoa${String(n).padStart(64, "0")}` as AccessToken,
  accessTokenExpiresIn: 600,
  refreshToken: `xor${String(n).padStart(64, "0")}` as RefreshToken,
  refreshTokenExpiresIn: 86_400,
  remember,
});

export interface Asked {
  readonly path: string;
  readonly token: string | null;
  readonly body: unknown;
  readonly signal: AbortSignal | null;
}

type Respond = (asked: Asked) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
export const refusal = (status: number, code?: string) => json(code ? { code } : {}, status);
export const never = ({ signal }: Asked) =>
  new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });

export const server = {
  asked: [] as Asked[],
  answers: {} as Record<string, Respond>,
  of: (path: string) => server.asked.filter((asked) => asked.path.endsWith(path)),
};

const plain: Record<string, Respond> = {
  libraries: () =>
    json({
      build: "0123456789abcdef",
      epoch,
      account: user,
      libraries: [
        {
          id: home,
          kind: "personal",
          group: null,
          role: "owner",
          head: 0,
          write: true,
          files: true,
          write_files: true,
        },
      ],
    }),
  commands: ({ body }) =>
    json({
      epoch,
      outcomes: (body as { commands: { id: string }[] }).commands.map(({ id }, at) => ({
        id,
        result: "applied",
        number: at + 1,
        version: id,
      })),
    }),
  refresh: () => json(tokens(server.of("refresh").length + 1)),
  logout: () => new Response(null, { status: 204 }),
};

async function answerOf(address: string | URL, init: RequestInit): Promise<Response> {
  const path = new URL(address).pathname;
  const { body } = init;
  const asked = {
    path,
    token: new Headers(init.headers).get("Authorization"),
    body: typeof body === "string" ? JSON.parse(body) : body,
    signal: init.signal ?? null,
  };
  server.asked.push(asked);
  const name = path.split("/").at(-1) ?? "";
  const respond = server.answers[name] ?? plain[name];
  if (respond === undefined) {
    throw new Error(`nothing answers ${path}`);
  }
  return respond(asked);
}

export const air = {
  drops: (_: Message): boolean => false,
  heard: [] as Message[],
  channels: [] as BroadcastChannel[],
};

export interface Tab {
  readonly id: string;
  readonly client: Client;
  readonly words: Word[];
  readonly document: EventTarget;
  readonly window: EventTarget;
  show(visible: boolean): void;
  connect(online: boolean): void;
  send(order: Order): void;
}

interface Page {
  document: EventTarget & { visibilityState: string };
  window: EventTarget;
  online: boolean;
  phone: boolean;
}

export const site = new Map<string, string>();

function at<T>(page: Page, work: () => T): T {
  vi.stubGlobal("document", page.document);
  vi.stubGlobal("window", page.window);
  vi.stubGlobal("matchMedia", () => ({ matches: page.phone }));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => site.get(key) ?? null,
    setItem: (key: string, value: string) => site.set(key, value),
  });
  vi.stubGlobal("navigator", { locks: navigator.locks, onLine: page.online, storage });
  return work();
}

export const storage = { persisted: async () => true, persist: async () => true };

export interface Setup {
  who?: { account: AccountDir } | { tokens: Tokens };
  visible?: boolean;
  phone?: boolean;
  build?: Start["page"];
}

export async function openTab({
  who = { tokens: tokens(1) },
  visible = true,
  phone = false,
  build,
}: Setup = {}): Promise<Tab> {
  const { start } = await import("../src/host/owner.ts");
  const { open } = await import("../src/host/tab.ts");
  const words: Word[] = [];
  let send: (order: Order) => void = () => {};
  let id = "";
  class FakeWorker {
    onmessage: ((event: { data: Word }) => void) | null = null;
    onerror = null;
    readonly #port: Port;
    constructor() {
      this.#port = {
        onmessage: null,
        postMessage: (word) =>
          turn(() => {
            words.push(word);
            this.onmessage?.({ data: word });
          }),
        close: () => {},
      };
      start(this.#port);
      send = (order) => this.postMessage(order);
    }
    postMessage(order: Order) {
      id = order.do === "start" ? order.start.tab : id;
      const given =
        order.do === "start" && build !== undefined
          ? { ...order, start: { ...order.start, page: build } }
          : order;
      const data = structuredClone(given);
      turn(() => this.#port.onmessage?.({ data } as MessageEvent<Order>));
    }
  }
  const page: Page = {
    document: Object.assign(new EventTarget(), {
      visibilityState: visible ? "visible" : "hidden",
    }),
    window: new EventTarget(),
    online: true,
    phone,
  };
  vi.stubGlobal("Worker", FakeWorker);
  let client: Client | undefined;
  let failure: unknown;
  at(page, () => open(who, origin)).then(
    (opened) => {
      client = opened;
    },
    (reason) => {
      failure = reason;
    },
  );
  await until(() => client !== undefined || failure !== undefined);
  if (client === undefined) {
    throw failure;
  }
  await settled();
  return {
    id,
    client,
    words,
    document: page.document,
    window: page.window,
    send,
    show: (now) => {
      page.document.visibilityState = now ? "visible" : "hidden";
      at(page, () => {
        page.document.dispatchEvent(new Event("visibilitychange"));
        page.window.dispatchEvent(new Event("visibilitychange"));
      });
    },
    connect: (now) => {
      page.online = now;
      at(page, () => page.window.dispatchEvent(new Event(now ? "online" : "offline")));
    },
  };
}

export function pageWith({ client }: Pick<Tab, "client">) {
  const texts = new Set<string>();
  const changed = new Set<() => void>();
  let mark = 0;
  const change = (work: () => void) => {
    work();
    mark += 1;
    for (const each of changed) {
      each();
    }
  };
  const page = {
    texts,
    save: async () => {},
    type: (text: string) => change(() => texts.add(text)),
    drop: (text: string) => change(() => texts.delete(text)),
  };
  client.typed({
    save: () => page.save(),
    held: () => ({ open: texts.size, mark }),
    subscribe: (each) => {
      changed.add(each);
      return () => changed.delete(each);
    },
  });
  return page;
}

const { BroadcastChannel: Channel } = globalThis;

export function reset(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date", "performance"],
    now: 1_000_000,
  });
  accounts.clear();
  site.clear();
  inMemory = 0;
  Object.assign(disk, {
    full: false,
    fits: Number.POSITIVE_INFINITY,
    dropped: [],
    shut: false,
    stuck: false,
    newer: false,
    locked: 0,
    stays: 0,
    meets: () => {},
    erased: [],
    erasing: Promise.resolve(),
    marking: Promise.resolve(),
    writing: Promise.resolve(),
    dropping: Promise.resolve(),
  });
  Object.assign(server, { asked: [], answers: {} });
  Object.assign(air, { drops: () => false, heard: [], channels: [] });
  Object.assign(settings, {
    retried: 0,
    sweeps: 0,
    slices: [],
    sorted: 0,
    timed: true,
    slow: () => {},
  });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const late = new AbortController();
    setTimeout(() => late.abort(new DOMException("", "TimeoutError")), ms);
    return late.signal;
  });
  vi.stubGlobal("fetch", answerOf);
  vi.stubGlobal(
    "BroadcastChannel",
    class extends Channel {
      constructor(name: string) {
        super(name);
        if (!name.endsWith(":sign-out")) {
          air.channels.push(this);
        }
      }
      override postMessage(message: Message) {
        air.heard.push(message);
        if (!air.drops(message)) {
          super.postMessage(swapped(message, (one) => (one instanceof File ? named(one) : one)));
        }
      }
      override set onmessage(heard: ((event: { data: Message }) => void) | null) {
        super.onmessage = ({ data }: { data: Message }) =>
          heard?.({ data: swapped(data, (one) => files.get(one as string) ?? one) });
      }
    },
  );
}

// Node cannot send a File to more than one channel.
const files = new Map<string, File>();

function named(file: File): string {
  const name = `file ${files.size}`;
  files.set(name, file);
  return name;
}

function swapped(message: Message, swap: (one: unknown) => unknown): Message {
  if (message.is === "asked" && message.ask.do === "attach") {
    return { ...message, ask: { ...message.ask, file: swap(message.ask.file) } } as Message;
  }
  if (message.is === "answered" && message.reply instanceof Object && "file" in message.reply) {
    return { ...message, reply: { ...message.reply, file: swap(message.reply.file) } } as Message;
  }
  return message;
}
