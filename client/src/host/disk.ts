import { sha256 } from "@noble/hashes/sha2.js";
import init, { type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { Brand } from "../api/brand.ts";
import type { Sha256 } from "../api/generated.ts";
import type { Driver } from "../core/db.ts";
import type { StoredBytes } from "../core/file.ts";
import { hex } from "../core/ids.ts";
import type { Going } from "../core/session.ts";
import { DATABASE, ERASING, HOME, homeOf, mark, unlessMissing } from "./copies.ts";
import { driverOf } from "./sqlite.ts";

export type AccountDir = Brand<string, "AccountDir">;

export type Body = ReadableStream<Uint8Array<ArrayBuffer>>;

export interface Bytes {
  put(file: Blob): Promise<StoredBytes>;
  save(sha256: Sha256, body: Body): Promise<StoredBytes>;
  get(sha256: Sha256): Promise<Blob | null>;
  drop(sha256: Sha256): Promise<void>;
  names(): Promise<Sha256[]>;
  settled(): Promise<void>;
}

export class OtherBytes extends Error {
  override name = "OtherBytes";

  constructor(sha256: Sha256) {
    super(`the bytes are not those of ${sha256}`);
  }
}

export interface Place {
  readonly driver: Driver;
  readonly bytes: Bytes;
  readonly going: Going | null;
  mark(going: Going | null): Promise<void>;
  release(): void;
}

interface ExclusiveFile {
  getSize(): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

type FileHandle = FileSystemFileHandle & { createSyncAccessHandle(): Promise<ExclusiveFile> };

const FILES = "files";
const SLOTS = 4;
const PULSE = 60_000;

let started: Promise<Sqlite3Static> | undefined;
const sqlite = () => {
  started ??= init();
  return started;
};

const named = (failure: unknown, name: string) =>
  failure instanceof DOMException && failure.name === name;

export function isFull(failure: unknown): boolean {
  const code = Number(Object(failure).resultCode) & 0xff;
  const names = ["QuotaExceededError", "UnknownError"];
  return names.some((name) => named(failure, name)) || code === 10 || code === 13;
}

async function onceFree<T>(work: () => Promise<T>): Promise<T> {
  for (let left = 200; ; left -= 1) {
    try {
      return await work();
    } catch (failure) {
      if (left === 0 || !named(failure, "NoModificationAllowedError")) {
        throw failure;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

const remove = (from: FileSystemDirectoryHandle, name: string) =>
  onceFree(() => unlessMissing(from.removeEntry(name, { recursive: true })));

type Piece = Uint8Array<ArrayBuffer>;

async function pour(body: Body, into: (piece: Piece) => void): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      into(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function digestOf(body: Body, each: (piece: Piece) => void = () => {}): Promise<StoredBytes> {
  const hash = sha256.create();
  let size = 0;
  await pour(body, (piece) => {
    each(piece);
    hash.update(piece);
    size += piece.length;
  });
  return { sha256: hex(hash.digest()), size } as StoredBytes;
}

export async function isWhole(bytes: Bytes, sha256: Sha256): Promise<boolean> {
  const file = await bytes.get(sha256);
  return file !== null && (await digestOf(file.stream())).sha256 === sha256;
}

function memoryBytes(): Bytes {
  const files = new Map<Sha256, Blob>();
  const keep = async (body: Body, expected?: Sha256) => {
    const pieces: Piece[] = [];
    const stored = await digestOf(body, (piece) => pieces.push(piece.slice()));
    if (expected !== undefined && stored.sha256 !== expected) {
      throw new OtherBytes(expected);
    }
    files.set(stored.sha256, new Blob(pieces));
    return stored;
  };
  return {
    put: (file) => keep(file.stream()),
    save: (digest, body) => keep(body, digest),
    get: async (digest) => files.get(digest) ?? null,
    drop: async (digest) => {
      files.delete(digest);
    },
    names: async () => [...files.keys()],
    settled: async () => {},
  };
}

export function storedBytes(home: FileSystemDirectoryHandle, isReleased: () => boolean): Bytes {
  const files = () => home.getDirectoryHandle(FILES, { create: true });
  const goOn = () => {
    if (isReleased()) {
      throw new Error("another worker has the files");
    }
  };
  const removals = new Set<Promise<unknown>>();
  const drop = async (digest: Sha256) => {
    const folder = await files();
    goOn();
    const removal = unlessMissing(folder.removeEntry(digest));
    removals.add(removal);
    try {
      await removal;
    } finally {
      removals.delete(removal);
    }
  };
  const write = async (digest: Sha256, body: Body): Promise<StoredBytes> => {
    const folder = await files();
    const held = async (handle: FileSystemFileHandle) =>
      digestOf((await handle.getFile()).stream(), goOn);
    const known = await unlessMissing(folder.getFileHandle(digest));
    const before = known && (await held(known));
    if (before?.sha256 === digest) {
      await body.cancel();
      return before;
    }
    try {
      // Firefox 157 breaks every file of the origin when it opens one whose deletion it did not finish.
      await onceFree(() => drop(digest));
      const handle = (await folder.getFileHandle(digest, { create: true })) as FileHandle;
      const out = await onceFree(() => handle.createSyncAccessHandle());
      try {
        let at = 0;
        goOn();
        out.truncate(0);
        await pour(body, (piece) => {
          goOn();
          at += out.write(piece, { at });
        });
        out.flush();
      } finally {
        out.close();
      }
      const after = await held(handle);
      if (after.sha256 !== digest) {
        throw new OtherBytes(digest);
      }
      return after;
    } catch (failure) {
      if (!isReleased()) {
        await drop(digest).catch(console.error);
      }
      throw failure;
    }
  };
  const turns = new Map<Sha256, Promise<unknown>>();
  const inTurn = <T>(digest: Sha256, work: () => Promise<T>): Promise<T> => {
    const turn = (turns.get(digest) ?? Promise.resolve()).then(work);
    turns.set(
      digest,
      turn.catch(() => {}),
    );
    return turn;
  };
  return {
    put: async (file) => {
      const { sha256: digest } = await digestOf(file.stream(), goOn);
      return inTurn(digest, () => write(digest, file.stream()));
    },
    save: (digest, body) => inTurn(digest, () => write(digest, body)),
    get: async (digest) => {
      const handle = await unlessMissing((await files()).getFileHandle(digest));
      return handle === null ? null : handle.getFile();
    },
    drop: (digest) => inTurn(digest, () => drop(digest)),
    names: async () => {
      const found: Sha256[] = [];
      for await (const name of (await files()).keys()) {
        found.push(name as Sha256);
      }
      return found;
    },
    settled: async () => {
      await Promise.allSettled(removals);
    },
  };
}

const losesFiles = () => Number(/Firefox\/(\d+)/.exec(navigator.userAgent)?.[1] ?? Infinity) < 163;

async function hasRoom(home: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await home.getDirectoryHandle("room", { create: true });
    await remove(home, "room");
    return true;
  } catch {
    return false;
  }
}

async function pulse(home: FileSystemDirectoryHandle): Promise<() => void> {
  const folder = await home.getDirectoryHandle(DATABASE);
  const handle = (await folder.getFileHandle("pulse", { create: true })) as FileHandle;
  const file = await onceFree(() => handle.createSyncAccessHandle());
  const beat = () => {
    try {
      file.truncate(1 - file.getSize());
    } catch (failure) {
      console.error(failure);
    }
  };
  const beats = setInterval(beat, PULSE);
  return () => {
    clearInterval(beats);
    file.close();
  };
}

export async function take(account: null): Promise<Place>;
export async function take(account: AccountDir, make: boolean): Promise<Place | null>;
export async function take(account: AccountDir | null, make = false): Promise<Place | null> {
  const engine = await sqlite();
  if (account === null) {
    const driver = driverOf(engine, new engine.oo1.DB(":memory:"));
    return {
      driver,
      bytes: memoryBytes(),
      going: null,
      mark: async () => {},
      release: () => driver.close(),
    };
  }
  const root = await navigator.storage.getDirectory();
  const accounts = await root.getDirectoryHandle(HOME, { create: true });
  const found = await homeOf(accounts, account, make);
  if (found === null) {
    return null;
  }
  const { home, going, isErasing } = found;
  if (isErasing) {
    await remove(home, DATABASE);
  }
  const options = {
    name: account,
    directory: `/${HOME}/${account}/${DATABASE}`,
    initialCapacity: SLOTS,
    // Without this SQLite deletes the directory when another worker still holds a file in it.
    preserveOnInitFailure: true,
    forceReinitIfPreviouslyFailed: true,
  };
  const pool = await onceFree(async () => {
    const found = await engine.installOpfsSAHPoolVfs(options);
    await found.unpauseVfs();
    return found;
  }).catch(async (failure) => {
    if (losesFiles() && named(failure, "UnknownError") && (await hasRoom(home))) {
      throw new Error("the browser cannot open its files", { cause: failure });
    }
    throw failure;
  });
  await pool.reserveMinimumCapacity(SLOTS);
  const driver = driverOf(engine, new pool.OpfsSAHPoolDb("/client"));
  // If the files keep their sizes for 5 minutes, Firefox 154 to 162 cannot open them after a kill.
  const stop = losesFiles() ? await pulse(home).catch(console.error) : undefined;
  let isReleased = false;
  return {
    driver,
    bytes: storedBytes(home, () => isReleased),
    going,
    mark: (how) => mark(home, how),
    release: () => {
      isReleased = true;
      stop?.();
      driver.close();
      pool.pauseVfs();
    },
  };
}

export async function erase(account: AccountDir): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const accounts = await unlessMissing(root.getDirectoryHandle(HOME));
  const home = accounts && (await unlessMissing(accounts.getDirectoryHandle(account)));
  if (accounts === null || home === null) {
    return;
  }
  await home.getFileHandle(ERASING, { create: true }).catch(console.error);
  await remove(home, DATABASE);
  await remove(home, FILES);
  await remove(accounts, account);
}
