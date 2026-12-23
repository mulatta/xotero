import { sha256 } from "@noble/hashes/sha2.js";
import init, { type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { Brand } from "../api/brand.ts";
import type { Sha256 } from "../api/generated.ts";
import type { Driver } from "../core/db.ts";
import { hex } from "../core/ids.ts";
import type { StoredBytes } from "../core/upload.ts";
import { driverOf } from "./sqlite.ts";

export type AccountDir = Brand<string, "AccountDir">;

export interface Bytes {
  put(file: Blob): Promise<StoredBytes>;
  get(sha256: Sha256): Promise<Blob | null>;
  drop(sha256: Sha256): Promise<void>;
}

export interface Place {
  readonly driver: Driver;
  readonly bytes: Bytes;
  release(): void;
}

interface ExclusiveFile {
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

type FileHandle = FileSystemFileHandle & { createSyncAccessHandle(): Promise<ExclusiveFile> };

const HOME = "xotero";
const DATABASE = "database";
const FILES = "files";
const SLOTS = 4;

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

async function unlessMissing<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (failure) {
    if (named(failure, "NotFoundError")) {
      return null;
    }
    throw failure;
  }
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

async function digestOf(file: Blob, each: (piece: Uint8Array) => void = () => {}): Promise<Sha256> {
  const hash = sha256.create();
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return hex(hash.digest()) as Sha256;
    }
    hash.update(value);
    each(value);
  }
}

function memoryBytes(): Bytes {
  const files = new Map<Sha256, Blob>();
  return {
    put: async (file) => {
      const pieces: BlobPart[] = [];
      const digest = await digestOf(file, (piece) => pieces.push(piece.slice()));
      const kept = new Blob(pieces);
      files.set(digest, kept);
      return { sha256: digest, size: kept.size } as StoredBytes;
    },
    get: async (digest) => files.get(digest) ?? null,
    drop: async (digest) => {
      files.delete(digest);
    },
  };
}

function storedBytes(home: FileSystemDirectoryHandle): Bytes {
  const files = () => home.getDirectoryHandle(FILES, { create: true });
  const drop = async (digest: Sha256) => {
    await unlessMissing((await files()).removeEntry(digest));
  };
  const put = async (file: Blob): Promise<StoredBytes> => {
    const digest = await digestOf(file);
    const handle = (await (
      await files()
    ).getFileHandle(digest, {
      create: true,
    })) as FileHandle;
    const holds = async () => (await digestOf(await handle.getFile())) === digest;
    if (!(await holds())) {
      try {
        const out = await handle.createSyncAccessHandle();
        try {
          let at = 0;
          out.truncate(0);
          await digestOf(file, (piece) => {
            at += out.write(piece, { at });
          });
          out.flush();
        } finally {
          out.close();
        }
        if (!(await holds())) {
          throw new Error("the disk does not hold the bytes of the file");
        }
      } catch (failure) {
        await drop(digest);
        throw failure;
      }
    }
    return { sha256: digest, size: file.size } as StoredBytes;
  };
  let last: Promise<unknown> = Promise.resolve();
  return {
    put: (file) => {
      const stored = last.then(() => put(file));
      last = stored.catch(() => {});
      return stored;
    },
    get: async (digest) => {
      const handle = await unlessMissing((await files()).getFileHandle(digest));
      return handle === null ? null : handle.getFile();
    },
    drop,
  };
}

export async function take(account: null): Promise<Place>;
export async function take(account: AccountDir, make: boolean): Promise<Place | null>;
export async function take(account: AccountDir | null, make = false): Promise<Place | null> {
  const engine = await sqlite();
  if (account === null) {
    const driver = driverOf(engine, new engine.oo1.DB(":memory:"));
    return { driver, bytes: memoryBytes(), release: () => driver.close() };
  }
  const root = await navigator.storage.getDirectory();
  const accounts = await root.getDirectoryHandle(HOME, { create: true });
  const home = await unlessMissing(accounts.getDirectoryHandle(account, { create: make }));
  if (home === null) {
    return null;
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
  });
  await pool.reserveMinimumCapacity(SLOTS);
  const driver = driverOf(engine, new pool.OpfsSAHPoolDb("/client"));
  return {
    driver,
    bytes: storedBytes(home),
    release: () => {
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
  const remove = (from: FileSystemDirectoryHandle, name: string) =>
    onceFree(() => unlessMissing(from.removeEntry(name, { recursive: true })));
  await remove(home, FILES);
  await remove(accounts, account);
}
