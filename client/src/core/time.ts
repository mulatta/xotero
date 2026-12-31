import type { Brand } from "../api/brand.ts";
import { type CommandId, limits, type RecordId } from "../api/generated.ts";
import { uuid } from "./ids.ts";

export type DeviceMs = Brand<number, "DeviceMs">;
export type ServerMs = Brand<number, "ServerMs">;
export type SteadyMs = Brand<number, "SteadyMs">;
export type Skew = Brand<number, "Skew">;

export interface Moment {
  readonly device: DeviceMs;
  readonly steady: SteadyMs;
  readonly chance: number;
  readonly random: Uint8Array;
}

export const DAY = 86_400_000;

export function serverTime(device: DeviceMs, skew: Skew): ServerMs {
  return (device + skew) as ServerMs;
}

const months = "JanFebMarAprMayJunJulAugSepOctNovDec";
const httpDate = /^\w{3}, (\d\d) (\w{3}) (\d{4}) (\d\d):(\d\d):(\d\d) GMT$/;

function daysBefore(year: number, month: number): number {
  const past = month < 2 ? year - 1 : year;
  const leaps = Math.floor(past / 4) - Math.floor(past / 100) + Math.floor(past / 400);
  const inYear = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334][month] ?? 0;
  return year * 365 + leaps + inYear;
}

const epochDay = daysBefore(1970, 0);

export function dateOf(date: string): ServerMs | null {
  const [, day, name = "", ...rest] = httpDate.exec(date) ?? [];
  const month = months.indexOf(name) / 3;
  if (day === undefined || !Number.isInteger(month) || month < 0) {
    return null;
  }
  const [year = 0, hours = 0, minutes = 0, seconds = 0] = rest.map(Number);
  const days = daysBefore(year, month) - epochDay + Number(day) - 1;
  return (days * DAY + ((hours * 60 + minutes) * 60 + seconds) * 1000) as ServerMs;
}

export function skewFrom(date: string, sent: DeviceMs, received: DeviceMs): Skew | null {
  const shown = dateOf(date);
  if (shown === null || received < sent) {
    return null;
  }
  return Math.round(shown + 500 - (sent + received) / 2) as Skew;
}

export function mint<Id extends CommandId | RecordId>(now: ServerMs, random: Uint8Array): Id {
  if (random.length < 10) {
    throw new RangeError("an id takes 10 random bytes");
  }
  const id = new Uint8Array(16);
  id.set(random.subarray(0, 10), 6);
  const view = new DataView(id.buffer);
  view.setUint16(0, now / 2 ** 32);
  view.setUint32(2, now);
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);
  return uuid(id);
}

export function timeOf(id: CommandId): ServerMs {
  return Number.parseInt(id.slice(0, 13).replace("-", ""), 16) as ServerMs;
}

export function daysLeft(id: CommandId, now: ServerMs): number {
  return Math.max(0, Math.floor((timeOf(id) + limits.validMillis - now) / DAY));
}
