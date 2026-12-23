import type { AccessToken, CommandId, Problem, RefreshToken } from "../api/generated.ts";
import type { Look, Tx } from "./db.ts";
import type { LocalUpload } from "./ids.ts";
import { later } from "./later.ts";
import type { DeviceMs } from "./time.ts";

export type Session =
  | {
      readonly state: "live";
      readonly access: AccessToken;
      readonly refresh: RefreshToken;
      readonly until: DeviceMs;
    }
  | { readonly state: "ended" }
  | { readonly state: "none" };

export interface Losses {
  readonly edits: readonly CommandId[];
  readonly files: readonly LocalUpload[];
}

export function session(look: Look): Session {
  const row = look.one<{ value: string }>("select value from meta where key = 'session'");
  return row === undefined ? { state: "none" } : JSON.parse(row.value);
}

export function keepSession(tx: Tx, kept: Session): void {
  tx.run(
    "insert into meta(key, value) values('session', ?) on conflict do update set value = excluded.value",
    JSON.stringify(kept),
  );
  tx.tell();
}

export function after401(
  problem: Problem | null,
  { state }: Session,
): "refresh" | "login" | "erase" {
  if (problem?.code === "delete_copy") {
    return "erase";
  }
  return state === "live" ? "refresh" : "login";
}

export const losses: (look: Look) => Losses = later("session.losses");

export const leave: (tx: Tx, accepted: Losses | "all") => "leaving" | Losses =
  later("session.leave");
