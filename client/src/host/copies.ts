import type { Going } from "../core/session.ts";
import type { AccountDir } from "./disk.ts";

export const HOME = "xotero";
export const DATABASE = "database";
export const ERASING = "erasing";

const marks: readonly Going[] = ["signing out", "deleted by order"];

export interface Copy {
  readonly account: AccountDir;
  readonly going: Going | null;
}

async function unless<T>(name: string, work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === name) {
      return null;
    }
    throw failure;
  }
}

export const unlessMissing = <T>(work: Promise<T>) => unless("NotFoundError", work);

async function stateOf(home: FileSystemDirectoryHandle) {
  const names = new Set<string>();
  for await (const name of home.keys()) {
    names.add(name);
  }
  const isErasing = names.has(ERASING);
  const otherwise = names.has(DATABASE) && !isErasing ? null : "signing out";
  return { going: marks.find((mark) => names.has(mark)) ?? otherwise, isErasing };
}

export async function homeOf(
  accounts: FileSystemDirectoryHandle,
  account: AccountDir,
  make = false,
) {
  const found = await unlessMissing(accounts.getDirectoryHandle(account));
  if (found !== null) {
    return { home: found, ...(await stateOf(found)) };
  }
  return make
    ? {
        home: await accounts.getDirectoryHandle(account, { create: true }),
        going: null,
        isErasing: false,
      }
    : null;
}

async function accountsHere(): Promise<FileSystemDirectoryHandle | null> {
  // A private window of Firefox has no file system for the origin.
  const root = await unless("SecurityError", navigator.storage.getDirectory());
  return root && unlessMissing(root.getDirectoryHandle(HOME));
}

export async function mark(home: FileSystemDirectoryHandle, going: Going | null): Promise<void> {
  if (going !== null) {
    await home.getFileHandle(going, { create: true });
    return;
  }
  for (const name of marks) {
    await unlessMissing(home.removeEntry(name));
  }
}

export async function copies(): Promise<Copy[]> {
  const accounts = await accountsHere();
  const found: Copy[] = [];
  for await (const name of accounts?.keys() ?? []) {
    const account = name as AccountDir;
    const copy = accounts && (await unlessMissing(homeOf(accounts, account)));
    if (copy !== null) {
      found.push({ account, going: copy.going });
    }
  }
  return found;
}
