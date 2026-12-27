import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Sha256 } from "../api/generated.ts";
import { openDb } from "../core/db.ts";
import { hex } from "../core/ids.ts";
import { copies, mark } from "./copies.ts";
import {
  type AccountDir,
  type Body,
  type Bytes,
  erase,
  isFull,
  OtherBytes,
  storedBytes,
  take,
} from "./disk.ts";

const { openPool } = vi.hoisted(() => ({ openPool: vi.fn() }));
vi.mock("@sqlite.org/sqlite-wasm", async (original) => {
  const { default: init } = await original<typeof import("@sqlite.org/sqlite-wasm")>();
  return {
    default: async () => Object.assign(await init(), { installOpfsSAHPoolVfs: openPool }),
  };
});

const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("without a stored copy the database and the files are in memory", async () => {
  const place = await take(null);
  const db = openDb(place.driver, () => {});
  expect(db.life).toMatch(/^[0-9a-f]{32}$/);
  const { bytes } = place;
  const stored = await bytes.put(new Blob(["a", "bc"]));
  expect(stored).toEqual({ sha256: digest, size: 3 });
  expect(await (await bytes.get(stored.sha256))?.text()).toBe("abc");
  await bytes.drop(stored.sha256);
  expect(await bytes.get(stored.sha256)).toBe(null);
  place.release();
});

test("two databases in memory know nothing of each other", async () => {
  const [one, two] = [await take(null), await take(null)];
  expect(openDb(one.driver, () => {}).life).not.toBe(openDb(two.driver, () => {}).life);
});

test.each([
  ["a quota that is used up", new DOMException("", "QuotaExceededError"), true],
  ["a file that Firefox cannot open", new DOMException("", "UnknownError"), true],
  ["a file that another worker holds", new DOMException("", "NoModificationAllowedError"), false],
  ["a failed write of the database", { resultCode: 778 }, true],
  ["a full database", { resultCode: 13 }, true],
  ["a constraint", { resultCode: 19 }, false],
  ["another failure", new Error("no"), false],
  ["nothing", undefined, false],
])("%s tells whether the disk is full", (_, failure, full) => {
  expect(isFull(failure)).toBe(full);
});

const encoder = new TextEncoder();
const river = encoder.encode("river");
const riverDigest = hex(sha256(river)) as Sha256;
const coast = encoder.encode("coast");
const coastDigest = hex(sha256(coast)) as Sha256;
const bodyOf = (...pieces: Uint8Array<ArrayBuffer>[]): Body => new Blob(pieces).stream();

class Folder {
  readonly held = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly halfRemoved = new Set<string>();
  readonly changed: number[] = [];
  locks = 0;
  full = false;

  async getDirectoryHandle(_name?: string): Promise<Folder> {
    return this;
  }
  async removeEntry(name: string) {
    if (this.locks > 0) {
      throw new DOMException("locked", "NoModificationAllowedError");
    }
    if (!this.held.delete(name)) {
      throw new DOMException("no such file", "NotFoundError");
    }
    this.halfRemoved.delete(name);
  }
  async *keys() {
    yield* this.held.keys();
  }
  async getFileHandle(name: string, { create = false } = {}) {
    if (!this.held.has(name)) {
      if (!create) {
        throw new DOMException("no such file", "NotFoundError");
      }
      this.held.set(name, new Uint8Array());
    }
    return {
      getFile: async () => new Blob([this.held.get(name) ?? new Uint8Array()]),
      createSyncAccessHandle: async () => {
        if (this.halfRemoved.has(name)) {
          throw new DOMException("Unknown failure", "UnknownError");
        }
        if (this.locks > 0) {
          throw new DOMException("locked", "NoModificationAllowedError");
        }
        this.locks += 1;
        return {
          getSize: () => this.held.get(name)?.length ?? 0,
          truncate: (size: number) => {
            const before = this.held.get(name) ?? new Uint8Array();
            if (this.full && size > before.length) {
              throw new DOMException("no space", "QuotaExceededError");
            }
            const after = new Uint8Array(size);
            after.set(before.slice(0, size));
            this.held.set(name, after);
            if (before.length !== size) {
              this.changed.push(Date.now());
            }
          },
          write: (piece: Uint8Array, { at }: { at: number }) => {
            if (this.full) {
              throw new DOMException("no space", "QuotaExceededError");
            }
            const before = this.held.get(name) ?? new Uint8Array();
            const after = new Uint8Array(Math.max(before.length, at + piece.length));
            after.set(before);
            after.set(piece, at);
            this.held.set(name, after);
            return piece.length;
          },
          flush: () => {},
          close: () => {
            this.locks -= 1;
          },
        };
      },
    };
  }
}

const poolInMemory = async () => {
  const { oo1 } = await (await import("@sqlite.org/sqlite-wasm")).default();
  return {
    unpauseVfs: async () => {},
    reserveMinimumCapacity: async () => {},
    pauseVfs: () => {},
    OpfsSAHPoolDb: class extends oo1.DB {
      constructor() {
        super(":memory:");
      }
    },
  };
};

const until = (holds: () => boolean) => vi.waitUntil(holds, { interval: 1 });
const textOf = async (blob: Blob | null) => blob && (await blob.text());

describe.each<[string, () => Promise<{ bytes: Bytes; folder: Folder | null }>]>([
  ["the memory", async () => ({ bytes: (await take(null)).bytes, folder: null })],
  [
    "the disk",
    async () => {
      const folder = new Folder();
      const home = folder as unknown as FileSystemDirectoryHandle;
      return { bytes: storedBytes(home, () => false), folder };
    },
  ],
])("a file in %s", (_, open) => {
  test("is kept under its digest and goes when it is dropped", async () => {
    const { bytes } = await open();
    expect(await bytes.put(new Blob([river]))).toEqual({ sha256: riverDigest, size: 5 });
    expect(await textOf(await bytes.get(riverDigest))).toBe("river");
    expect(await bytes.names()).toEqual([riverDigest]);
    await bytes.drop(riverDigest);
    await bytes.drop(riverDigest);
    expect(await bytes.get(riverDigest)).toBeNull();
    expect(await bytes.names()).toEqual([]);
  });

  test("that arrives in pieces is one file", async () => {
    const { bytes } = await open();
    const saved = await bytes.save(riverDigest, bodyOf(river.slice(0, 2), river.slice(2)));
    expect(saved).toEqual({ sha256: riverDigest, size: 5 });
    expect(await textOf(await bytes.get(riverDigest))).toBe("river");
  });

  test("with other bytes than its digest is not kept", async () => {
    const { bytes } = await open();
    await expect(bytes.save(riverDigest, bodyOf(coast))).rejects.toThrow(OtherBytes);
    expect(await bytes.names()).toEqual([]);
  });
});

describe("a file on the disk", () => {
  const disk = (isReleased = () => false) => {
    const folder = new Folder();
    return {
      folder,
      bytes: storedBytes(folder as unknown as FileSystemDirectoryHandle, isReleased),
    };
  };

  test("that a crash cut off is written again", async () => {
    const { folder, bytes } = disk();
    folder.held.set(riverDigest, encoder.encode("rivets and more"));
    await bytes.put(new Blob([river]));
    expect(await textOf(await bytes.get(riverDigest))).toBe("river");
  });

  test("whose deletion a crash cut off is made anew", async () => {
    const { folder, bytes } = disk();
    folder.held.set(riverDigest, new Uint8Array());
    folder.halfRemoved.add(riverDigest);
    await bytes.put(new Blob([river]));
    expect(await textOf(await bytes.get(riverDigest))).toBe("river");
  });

  test("that is there is not written twice", async () => {
    const { folder, bytes } = disk();
    await bytes.put(new Blob([river]));
    folder.full = true;
    expect(await bytes.save(riverDigest, bodyOf(river))).toMatchObject({ size: 5 });
  });

  test("leaves nothing behind when the disk is full", async () => {
    const { folder, bytes } = disk();
    folder.full = true;
    await expect(bytes.put(new Blob([river]))).rejects.toThrow("no space");
    expect([...folder.held]).toEqual([]);
    expect(folder.locks).toBe(0);
  });

  test("is written again after a write that failed", async () => {
    const { folder, bytes } = disk();
    folder.full = true;
    await expect(bytes.put(new Blob([river]))).rejects.toThrow("no space");
    folder.full = false;
    expect(await bytes.put(new Blob([river]))).toMatchObject({ size: 5 });
  });

  test("names the full disk also when what was written cannot be deleted", async () => {
    const { folder, bytes } = disk();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const locked = new DOMException("no entry goes", "InvalidModificationError");
    vi.spyOn(folder, "removeEntry")
      .mockRejectedValueOnce(new DOMException("no such file", "NotFoundError"))
      .mockRejectedValueOnce(locked);
    folder.full = true;
    await expect(bytes.put(new Blob([river]))).rejects.toThrow("no space");
    expect(said.mock.calls).toEqual([[locked]]);
    said.mockRestore();
  });

  test("is written by one call after the other", async () => {
    const { folder, bytes } = disk();
    const go = Promise.withResolvers<void>();
    const slow = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: async (stream) => {
        stream.enqueue(river.slice(0, 2));
        await go.promise;
        stream.enqueue(river.slice(2));
        stream.close();
      },
    });
    const saving = bytes.save(riverDigest, slow);
    await until(() => folder.locks === 1);
    const dropping = bytes.drop(riverDigest);
    const again = bytes.put(new Blob([river]));
    go.resolve();
    expect(await Promise.all([saving, dropping, again])).toHaveLength(3);
    expect([...folder.held.keys()]).toEqual([riverDigest]);
  });

  test("of the next owner is left alone after a release", async () => {
    let isReleased = false;
    const { folder, bytes } = disk(() => isReleased);
    const slow = new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        pull: (stream) => {
          isReleased = true;
          folder.held.set(coastDigest, coast);
          stream.enqueue(river);
        },
      },
      { highWaterMark: 0 },
    );
    await expect(bytes.save(coastDigest, slow)).rejects.toThrow("another worker has the files");
    expect(new TextDecoder().decode(folder.held.get(coastDigest))).toBe("coast");
  });

  test("that the next owner has just made is left alone after a release", async () => {
    const { folder, bytes } = disk(() => true);
    const made = new Uint8Array();
    folder.held.set(coastDigest, made);
    await expect(bytes.save(coastDigest, bodyOf(coast))).rejects.toThrow();
    expect(folder.held.get(coastDigest)).toBe(made);
  });

  test("is not deleted for an owner that ends before the deletion begins", async () => {
    let isReleased = false;
    const { folder, bytes } = disk(() => isReleased);
    folder.held.set(coastDigest, coast);
    const found = Promise.withResolvers<Folder>();
    const looking = vi.spyOn(folder, "getDirectoryHandle").mockReturnValueOnce(found.promise);
    const dropping = bytes.drop(coastDigest);
    await until(() => looking.mock.calls.length === 1);
    isReleased = true;
    found.resolve(folder);
    await expect(dropping).rejects.toThrow("another worker has the files");
    expect([...folder.held.keys()]).toEqual([coastDigest]);
  });

  test("of the next owner is not emptied by a write that waited for the file", async () => {
    let isReleased = false;
    const { folder, bytes } = disk(() => isReleased);
    const find = folder.getFileHandle.bind(folder);
    vi.spyOn(folder, "getFileHandle").mockImplementation(async (name, options) => {
      const handle = await find(name, options);
      if (options?.create) {
        isReleased = true;
        folder.held.set(coastDigest, coast);
      }
      return handle;
    });
    await expect(bytes.save(coastDigest, bodyOf(coast))).rejects.toThrow(
      "another worker has the files",
    );
    expect(folder.held.get(coastDigest)).toBe(coast);
  });

  test("is settled once every deletion that began is over, also one that failed", async () => {
    const { folder, bytes } = disk();
    const [river, coast] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const removing = vi
      .spyOn(folder, "removeEntry")
      .mockReturnValueOnce(river.promise)
      .mockReturnValueOnce(coast.promise);
    const drops = Promise.allSettled([bytes.drop(riverDigest), bytes.drop(coastDigest)]);
    await until(() => removing.mock.calls.length === 2);
    let isSettled = false;
    const settling = bytes.settled().then(() => {
      isSettled = true;
    });
    coast.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(isSettled).toBe(false);
    river.reject(new Error("the file is locked"));
    await settling;
    expect((await drops).map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
  });
});

describe("the folder of an account", () => {
  const account = "alice" as AccountDir;
  type Tree = { [name: string]: Tree };
  const folder = (tree: Tree, cut: (name: string) => void): FileSystemDirectoryHandle =>
    ({
      getDirectoryHandle: async (name: string) => folder(tree[name] ?? {}, cut),
      getFileHandle: async (name: string) => {
        tree[name] = {};
      },
      keys: async function* () {
        yield* Object.keys(tree);
      },
      removeEntry: async (name: string) => {
        cut(name);
        delete tree[name];
      },
    }) as unknown as FileSystemDirectoryHandle;

  test.each([
    [0, { alice: { database: {}, files: { river: {} }, erasing: {} } }],
    [1, { alice: { files: { river: {} }, erasing: {} } }],
    [2, { alice: { erasing: {} } }],
    [3, {}],
  ])("never has a database without its files, cut off after %d steps", async (steps, left) => {
    const accounts: Tree = { alice: { database: {}, files: { river: {} } }, bob: {} };
    let done = 0;
    const cut = () => {
      if (done === steps) {
        throw new Error("killed");
      }
      done += 1;
    };
    const getDirectory = async () => folder({ xotero: accounts }, cut);
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    await erase(account).catch(() => {});
    vi.unstubAllGlobals();
    expect(accounts).toEqual({ ...left, bob: {} });
  });

  test("opens no file of a database whose deletion was cut off", async () => {
    const accounts: Tree = { alice: { database: { slot: {} }, "deleted by order": {} } };
    let isKilled = false;
    const halfRemoved = new Set<Tree | undefined>();
    const cut = (name: string) => {
      if (name === "database" && !isKilled) {
        isKilled = true;
        halfRemoved.add(accounts["alice"]?.["database"]?.["slot"]);
        throw new Error("killed");
      }
    };
    openPool.mockImplementation(async () => {
      if (halfRemoved.has(accounts["alice"]?.["database"]?.["slot"] ?? {})) {
        throw new DOMException("Unknown failure", "UnknownError");
      }
      return poolInMemory();
    });
    const getDirectory = async () => folder({ xotero: accounts }, cut);
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    await expect(erase(account)).rejects.toThrow("killed");
    expect(await copies()).toEqual([{ account, going: "deleted by order" }]);
    const place = await take(account, false);
    expect(place?.going).toBe("deleted by order");
    place?.release();
    await erase(account);
    expect(accounts).toEqual({});
    vi.unstubAllGlobals();
  });

  test("goes on a disk without room for a note", async () => {
    const accounts: Tree = { alice: { database: {}, files: {} } };
    const heard = vi.spyOn(console, "error").mockImplementation(() => {});
    const full = (tree: Tree): FileSystemDirectoryHandle =>
      Object.assign(
        folder(tree, () => {}),
        {
          getDirectoryHandle: async (name: string) => full(tree[name] ?? {}),
          getFileHandle: async () => {
            throw new DOMException("no space", "QuotaExceededError");
          },
        },
      );
    const getDirectory = async () => full({ xotero: accounts });
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    await erase(account);
    expect(accounts).toEqual({});
    expect(heard).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    heard.mockRestore();
  });

  test("goes when only its deletion was noted", async () => {
    const accounts: Tree = { alice: { database: {}, erasing: {} }, bob: { database: {} } };
    const getDirectory = async () => folder({ xotero: accounts }, () => {});
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    expect(await copies()).toEqual([
      { account, going: "signing out" },
      { account: "bob", going: null },
    ]);
    vi.unstubAllGlobals();
  });

  test.each(["signing out", "deleted by order"] as const)(
    "gets the mark %s and loses it again",
    async (going) => {
      const home = new Folder();
      const handle = home as unknown as FileSystemDirectoryHandle;
      home.held.set("database", new Uint8Array());
      await mark(handle, going);
      expect([...home.held.keys()]).toEqual(["database", going]);
      await mark(handle, null);
      expect([...home.held.keys()]).toEqual(["database"]);
    },
  );
});

describe("a copy that is open", () => {
  const account = "alice" as AccountDir;
  const minutes = (count: number) => count * 60_000;
  const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0";
  const openIn = async (userAgent: string, folder = new Folder()) => {
    const getDirectory = async () => folder;
    vi.stubGlobal("navigator", { userAgent, storage: { getDirectory } });
    return { folder, place: await take(account, true) };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    openPool.mockImplementation(poolInMemory);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("never rests for the 5 minutes after which Firefox takes the files for closed", async () => {
    const { folder, place } = await openIn(firefox);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(minutes(30));
    const times = [from, ...folder.changed, Date.now()];
    const rests = times.slice(1).map((time, n) => time - (times[n] ?? 0));
    expect(Math.max(...rests)).toBeLessThanOrEqual(minutes(2));
    place?.release();
    expect(folder.locks).toBe(0);
    const { length } = folder.changed;
    await vi.advanceTimersByTimeAsync(minutes(30));
    expect(folder.changed).toHaveLength(length);
  });

  test.each([
    ["Firefox 163", firefox.replaceAll("157", "163")],
    [
      "Chromium",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/149.0.0.0 Safari/537.36",
    ],
  ])("changes nothing by itself in %s", async (_, userAgent) => {
    const { folder, place } = await openIn(userAgent);
    await vi.advanceTimersByTimeAsync(minutes(30));
    expect([...folder.held.keys()]).toEqual([]);
    place?.release();
  });

  test("goes on when the disk gets full", async () => {
    const heard = vi.spyOn(console, "error").mockImplementation(() => {});
    const { folder, place } = await openIn(firefox);
    folder.full = true;
    await vi.advanceTimersByTimeAsync(minutes(3));
    expect(heard).toHaveBeenCalled();
    folder.full = false;
    await vi.advanceTimersByTimeAsync(minutes(3));
    expect(folder.changed).toHaveLength(3);
    place?.release();
    heard.mockRestore();
  });

  test("opens without room for a file more", async () => {
    const heard = vi.spyOn(console, "error").mockImplementation(() => {});
    const folder = new Folder();
    folder.getFileHandle = async () => {
      throw new DOMException("no space", "QuotaExceededError");
    };
    const { place } = await openIn(firefox, folder);
    expect(place?.driver.prepare("select 1 as one").all([])).toEqual([{ one: 1 }]);
    expect(heard).toHaveBeenCalledOnce();
    place?.release();
    heard.mockRestore();
  });

  test.each([
    ["is not full", false],
    ["is full", true],
  ])("says that the disk %s when Firefox opens no file", async (_, full) => {
    openPool.mockRejectedValue(new DOMException("Unknown failure", "UnknownError"));
    const folder = new Folder();
    const known = async () => folder;
    folder.getDirectoryHandle = async (name = "") => {
      if (full && !["xotero", account].includes(name)) {
        throw new DOMException("Unknown failure", "UnknownError");
      }
      folder.held.set(name, new Uint8Array());
      return known();
    };
    const failure = await openIn(firefox, folder).catch((failure) => failure);
    expect(failure).toBeInstanceOf(Error);
    expect(isFull(failure)).toBe(full);
    expect([...folder.held.keys()]).toEqual(["xotero", account]);
  });
});
