import { setTimeout as sleep } from "node:timers/promises";
import type { LibraryId } from "../src/api/generated.ts";
import { LISTS_EVERY, LONGEST_PAUSE } from "../src/core/sync.ts";
import { RETRY as REFRESH_AGAIN } from "../src/host/session.ts";
import { RETRY as SYNC_AGAIN } from "../src/host/sync.ts";

export const limits = {
  page: 120_000,
  start: 180_000,
  sync: 300_000,
  file: 600_000,
  // Chromium looks for an update by itself after 30 seconds.
  look: 25_000,
} as const;
export type Limit = keyof typeof limits;

export const STILL = Math.max(LISTS_EVERY, LONGEST_PAUSE, SYNC_AGAIN, 2 * REFRESH_AGAIN);

export interface Outbox {
  readonly halted: readonly LibraryId[];
  readonly waiting: number;
  readonly files: number;
  readonly aside: number;
}

export function standsStill(
  library: LibraryId,
  quiet: { readonly for: number; readonly open: number },
  tabs: readonly Outbox[],
): boolean {
  const sendsNothing = ({ halted, waiting, files, aside }: Outbox) =>
    halted.includes(library) || waiting + files + aside === 0;
  return quiet.for > STILL && quiet.open === 0 && tabs.every(sendsNothing);
}

export const bounds = {
  noteOpens: 10_000,
  noteSaves: 15_000,
  pastes: 20_000,
  keyShows: 2_000,
  typingLost: 7_500,
  pause: 1_000,
  marks: 20_000,
} as const;

const pause = 50;

export async function until(
  what: string,
  holds: () => boolean | Promise<boolean>,
  limit: Limit = "page",
): Promise<void> {
  const ends = Date.now() + limits[limit];
  while (!(await holds())) {
    if (Date.now() > ends) {
      throw new Error(`${what} did not happen in ${limits[limit] / 1000} seconds`);
    }
    await sleep(pause);
  }
}

export async function within<T>(
  what: string,
  answer: Promise<T>,
  limit: Limit = "page",
): Promise<T> {
  const stop = new AbortController();
  const late = sleep(limits[limit], null, { signal: stop.signal }).then(() => {
    throw new Error(`${what} got no answer in ${limits[limit] / 1000} seconds`);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    stop.abort();
    late.catch(() => {});
  }
}

export async function patient<T>(work: () => Promise<T>, limit: Limit = "start"): Promise<T> {
  for (const ends = Date.now() + limits[limit]; ; ) {
    try {
      return await work();
    } catch (failure) {
      if (Date.now() > ends) {
        throw failure;
      }
      await sleep(2 * pause);
    }
  }
}
