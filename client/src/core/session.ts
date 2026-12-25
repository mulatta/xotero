import type { AccessToken, CommandId, Problem, RefreshToken } from "../api/generated.ts";
import type { Look, Tx } from "./db.ts";
import { type LocalLibrary, uuid } from "./ids.ts";
import { continued } from "./log.ts";
import type { DeviceMs } from "./time.ts";
import { unsent } from "./upload.ts";

export type Session =
  | {
      readonly state: "live";
      readonly access: AccessToken;
      readonly refresh: RefreshToken;
      readonly until: DeviceMs;
    }
  | { readonly state: "ended"; readonly refresh: RefreshToken }
  | { readonly state: "none" };

export interface Earlier {
  readonly refresh: RefreshToken;
  readonly state: "unheard" | "ended" | "last";
}

export interface Losses {
  readonly edits: readonly CommandId[];
  readonly files: readonly string[];
}

export type Going = "signing out" | "deleted by order";

function read<T>(look: Look, key: "session" | "earlier", otherwise: T): T {
  const row = look.one<{ value: string }>("select value from meta where key = ?", key);
  return row === undefined ? otherwise : JSON.parse(row.value);
}

function write(tx: Tx, key: "session" | "earlier", value: Session | readonly Earlier[]): void {
  tx.run(
    "insert into meta(key, value) values(?, ?) on conflict do update set value = excluded.value",
    key,
    JSON.stringify(value),
  );
}

export const session = (look: Look): Session => read(look, "session", { state: "none" });

export const earlier = (look: Look): readonly Earlier[] => read(look, "earlier", []);

export const unheard = (look: Look): readonly Earlier[] =>
  earlier(look).filter(({ state }) => state === "unheard");

export function keepSession(tx: Tx, kept: Session): void {
  write(tx, "session", kept);
  tx.tell();
}

export function takePlace(tx: Tx, given: Session): void {
  const held = session(tx);
  if (held.state !== "none") {
    const known = earlier(tx).map(
      (one): Earlier => (one.state === "ended" ? { ...one, state: "last" } : one),
    );
    write(tx, "earlier", [...known, { refresh: held.refresh, state: "unheard" }]);
  }
  keepSession(tx, given);
}

export function noOrder(tx: Tx, refresh: RefreshToken): void {
  const left = earlier(tx).filter((one) => one.refresh !== refresh || one.state !== "last");
  write(
    tx,
    "earlier",
    left.map((one) => (one.refresh === refresh ? { refresh, state: "ended" } : one)),
  );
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

export function losses(
  look: Look,
  storing: Iterable<string> = [],
  of: LocalLibrary | null = null,
): Losses {
  const edits = look.all<{ id: Uint8Array }>(
    `select d.id from library l cross join edit d indexed by edit_state
       on d.library = l.id and d.state in ('waiting', 'aside', 'expired', 'refused')
     where not exists(select 1 from upload u where u.edit = d.id) and not ${continued}
       and l.id = coalesce(?, l.id)
     order by d.seq`,
    of,
  );
  return {
    edits: edits.map(({ id }) => uuid(id)),
    files: [...new Set([...unsent(look, of), ...storing])],
  };
}

export function hasMore(now: Losses, accepted: Losses): boolean {
  const known = new Set<unknown>([...accepted.edits, ...accepted.files]);
  return ![...now.edits, ...now.files].every((one) => known.has(one));
}

export function unasked(
  look: Look,
  accepted: Losses,
  storing: Iterable<string> = [],
): Losses | null {
  const now = losses(look, storing);
  return hasMore(now, accepted) ? now : null;
}

export function leave(
  tx: Tx,
  accepted: Losses | "all",
  storing: Iterable<string> = [],
): "leaving" | Losses {
  const more = accepted === "all" ? null : unasked(tx, accepted, storing);
  if (more !== null) {
    return more;
  }
  const how: Going = accepted === "all" ? "deleted by order" : "signing out";
  tx.run("insert into meta(key, value) values('erase', ?) on conflict do nothing", how);
  tx.tell();
  return "leaving";
}

export function going(look: Look): Going | null {
  return look.one<{ value: Going }>("select value from meta where key = 'erase'")?.value ?? null;
}
