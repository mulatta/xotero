import type { Brand } from "../api/brand.ts";
import type { CommandId, RecordId } from "../api/generated.ts";
import { later } from "./later.ts";

export type DeviceMs = Brand<number, "DeviceMs">;
export type ServerMs = Brand<number, "ServerMs">;
export type SteadyMs = Brand<number, "SteadyMs">;
export type Skew = Brand<number, "Skew">;

export interface Moment {
  readonly device: DeviceMs;
  readonly steady: SteadyMs;
  readonly chance: number;
}

export const serverTime: (device: DeviceMs, skew: Skew) => ServerMs = later("time.serverTime");

export const skewFrom: (date: string, sent: DeviceMs, received: DeviceMs) => Skew | null =
  later("time.skewFrom");

export const mint: <Id extends CommandId | RecordId>(now: ServerMs, random: Uint8Array) => Id =
  later("time.mint");

export const timeOf: (id: CommandId) => ServerMs = later("time.timeOf");

export const daysLeft: (id: CommandId, now: ServerMs) => number = later("time.daysLeft");
