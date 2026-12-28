import type { Sha256 } from "../api/generated.ts";
import { findUnneeded, forget, isHere, oldestOpened } from "../core/file.ts";
import { type Bytes, isFull } from "./disk.ts";
import type { Store } from "./owner.ts";

export type Room = ReturnType<typeof openRoom>;

export function openRoom({ db, isDone, tell, tellState }: Store, bytes: Bytes) {
  let diskFull = false;
  let writers = 0;
  let cleaning: Promise<void> | null = null;
  let hasStrays = true;
  const held = new Map<Sha256, number>();

  const noteFull = (failure: unknown) => {
    if (!isFull(failure)) {
      return false;
    }
    if (!diskFull) {
      diskFull = true;
      tellState();
    }
    return true;
  };
  const complain = (failure: unknown) => {
    if (!noteFull(failure)) {
      console.error(failure);
    }
  };
  const wrote = () => {
    if (diskFull) {
      diskFull = false;
      tellState();
    }
  };

  const holdingWriters = (work: () => Promise<void>): Promise<void> => {
    const working = work();
    cleaning = working
      .catch(() => {})
      .then(() => {
        cleaning = null;
      });
    return working;
  };
  const clean = async () => {
    if (writers > 0 || cleaning !== null || isDone()) {
      return;
    }
    await holdingWriters(dropUnneeded).catch(complain);
  };
  const dropUnneeded = async () => {
    const names = hasStrays ? await bytes.names() : [];
    if (isDone()) {
      return;
    }
    const unneeded = db.change((tx) => findUnneeded(tx)).value;
    const strays = db.look((look) => names.filter((name) => !isHere(look, name)));
    for (const sha256 of new Set([...unneeded, ...strays])) {
      if (isDone()) {
        return;
      }
      await bytes.drop(sha256);
    }
    if (isDone()) {
      return;
    }
    db.change((tx) => forget(tx, unneeded));
    hasStrays = false;
  };
  const dropOpened = async (opened: readonly Sha256[]) => {
    const gone: Sha256[] = [];
    try {
      for (const sha256 of opened) {
        if (isDone()) {
          return;
        }
        await bytes.drop(sha256);
        gone.push(sha256);
      }
    } finally {
      tell(db.change((tx) => forget(tx, gone)).notice);
    }
  };
  const writing = async <T>(work: () => Promise<T>): Promise<T> => {
    while (cleaning !== null) {
      await cleaning;
    }
    writers += 1;
    try {
      return await work();
    } catch (failure) {
      hasStrays = true;
      throw failure;
    } finally {
      writers -= 1;
    }
  };
  const withRoom = async <T>(size: number, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (failure) {
      const opened =
        writers === 1 && isFull(failure) && !isDone()
          ? db.look((look) => oldestOpened(look, size, [...held.keys()]))
          : [];
      if (opened.length === 0) {
        throw failure;
      }
      await holdingWriters(() => dropOpened(opened));
      return work();
    }
  };

  const hold = (sha256: Sha256) => {
    held.set(sha256, (held.get(sha256) ?? 0) + 1);
  };
  const letGo = (files: readonly Sha256[]) => {
    for (const sha256 of files) {
      const left = (held.get(sha256) ?? 1) - 1;
      if (left === 0) {
        held.delete(sha256);
      } else {
        held.set(sha256, left);
      }
    }
  };

  return {
    get isFull() {
      return diskFull;
    },
    get cleaning() {
      return cleaning;
    },
    noteFull,
    complain,
    wrote,
    clean,
    writing,
    withRoom,
    hold,
    letGo,
    noteStrays: () => {
      hasStrays = true;
    },
  };
}
