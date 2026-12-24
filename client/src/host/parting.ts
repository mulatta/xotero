import type { Losses } from "../core/session.ts";
import type { AccountDir } from "./disk.ts";

export type Others = Readonly<Record<string, Losses>>;

export interface Parting extends Losses {
  readonly others: Others;
}

type Said =
  | { readonly is: "asking"; readonly id: string }
  | { readonly is: "leaving"; readonly accepted: Others }
  | { readonly is: "loses"; readonly id: string; readonly tab: string; readonly losses: Losses };

const PATIENCE = 2_000;
export const nothing: Losses = { edits: [], files: [] };

const isNothing = ({ edits, files }: Losses) => edits.length + files.length === 0;

export const lockOf = (account: AccountDir, tab: string) => `xotero:${account}:${tab}`;

export function parting(
  account: AccountDir,
  tab: string,
  own: { losses(): Losses | null; leave(accepted: Losses): void },
) {
  const channel = new BroadcastChannel(`xotero:${account}:parting`);
  const asking = new Map<string, (tab: string, losses: Losses) => void>();
  const say = (said: Said) => channel.postMessage(said);
  channel.onmessage = ({ data: said }: MessageEvent<Said>) => {
    if (said.is === "loses") {
      asking.get(said.id)?.(said.tab, said.losses);
      return;
    }
    if (said.is === "leaving") {
      own.leave(said.accepted[tab] ?? nothing);
      return;
    }
    const losses = own.losses();
    if (losses !== null) {
      say({ is: "loses", id: said.id, tab, losses });
    }
  };
  const ask = async (): Promise<Others> => {
    const { held = [] } = await navigator.locks.query();
    const prefix = lockOf(account, "");
    const left = new Set(
      held
        .map(({ name = "" }) => name)
        .filter((name) => name.startsWith(prefix) && name !== lockOf(account, tab)),
    );
    if (left.size === 0) {
      return {};
    }
    const id = crypto.randomUUID();
    const others: Record<string, Losses> = {};
    const { promise, resolve } = Promise.withResolvers<void>();
    asking.set(id, (from, losses) => {
      if (!isNothing(losses)) {
        others[from] = losses;
      }
      left.delete(lockOf(account, from));
      if (left.size === 0) {
        resolve();
      }
    });
    say({ is: "asking", id });
    const late = setTimeout(resolve, PATIENCE);
    await promise;
    clearTimeout(late);
    asking.delete(id);
    return others;
  };
  const leave = (accepted: Others) => say({ is: "leaving", accepted });
  return { ask, leave, close: () => channel.close() };
}
