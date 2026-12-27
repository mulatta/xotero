import type { Brand } from "../api/brand.ts";
import { DAY, type DeviceMs, type ServerMs } from "./time.ts";

export type Aside = "400" | "413" | "500";

export type Build = Brand<string, "Build">;

export interface PutAside {
  readonly cause: string | null;
  readonly due: ServerMs;
  readonly tries: number;
  readonly out: ServerMs | null;
  readonly by: Build | null;
  readonly resent: DeviceMs | null;
}

export interface Clocks {
  readonly server: ServerMs;
  readonly device: DeviceMs;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function buildOf(named: string | undefined): Build {
  return (named ?? "") as Build;
}

export function leaves(aside: PutAside, known: Build | null, now: Clocks): PutAside | null {
  const left = { ...aside, out: now.server };
  if (aside.out !== null || aside.due <= now.server) {
    return left;
  }
  const isUpdated = aside.by !== null && aside.by !== known;
  const isHourOver = aside.resent === null || Math.abs(now.device - aside.resent) >= HOUR;
  return isUpdated && isHourOver ? { ...left, resent: now.device } : null;
}

export function fails(aside: PutAside, cause: Aside, by: Build | null, now: ServerMs): PutAside {
  const { due, tries, out } = aside;
  const ended = { ...aside, out: null, by };
  if (out !== null && out < due) {
    return ended;
  }
  const pause = cause === "500" ? Math.min(HOUR, MINUTE * 2 ** tries) : DAY;
  return { ...ended, cause, due: (now + pause) as ServerMs, tries: tries + 1 };
}
