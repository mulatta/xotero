import type { ChangeNumber, Command, CommandId, Epoch, Outcome, Rule } from "../api/generated.ts";
import type { Base, Drafted, Many } from "./command.ts";
import type { Tx } from "./db.ts";
import type { EpochRank, LocalLibrary, Seq } from "./ids.ts";
import { later } from "./later.ts";
import type { ServerMs } from "./time.ts";

export type Refusal = "conflict" | "gone" | "denied" | "file_missing" | `invalid:${Rule}`;
export type Aside = "400" | "413" | "500";
export type Cause = Refusal | "device" | Aside | "behind";

export type Fate =
  | { readonly id: CommandId; readonly fate: "saved"; readonly base: Base }
  | { readonly id: CommandId; readonly fate: "refused" };

export class BrokenDraft extends Error {
  override name = "BrokenDraft";
  readonly id: CommandId;
  readonly rule: Rule;

  constructor(id: CommandId, rule: Rule) {
    super(`the edit ${id} breaks the rule ${rule}`);
    this.id = id;
    this.rule = rule;
  }
}

export type Sending =
  | { readonly mode: "together"; readonly fails: 0 | 1 | 2 }
  | { readonly mode: "alone"; readonly until: Seq; readonly fails: 0 | 1 | 2 };

export interface Outgoing {
  readonly epoch: Epoch;
  readonly commands: Many<Command>;
  readonly last: Seq;
}

export type Ended = { readonly id: CommandId } & (
  | { readonly state: "applied" }
  | { readonly state: "expired" }
  | { readonly state: "refused"; readonly cause: Refusal }
);

export const add: (
  tx: Tx,
  library: LocalLibrary,
  drafts: Many<Drafted>,
  settles: readonly CommandId[],
) => Fate[] = later("log.add");

export const batch: (
  tx: Tx,
  library: LocalLibrary,
  sending: Sending,
  now: ServerMs,
) => Outgoing | null = later("log.batch");

export const hear: (
  tx: Tx,
  library: LocalLibrary,
  rank: EpochRank,
  outcomes: readonly Outcome[],
) => Ended[] = later("log.hear");

export const prove: (
  tx: Tx,
  rank: EpochRank,
  id: CommandId,
  number: ChangeNumber | null,
) => Ended[] = later("log.prove");

export const putAside: (tx: Tx, id: CommandId, cause: Aside, now: ServerMs) => void =
  later("log.putAside");

export const readyAside: (tx: Tx, library: LocalLibrary, now: ServerMs) => Outgoing | null =
  later("log.readyAside");

export const retryAside: (tx: Tx) => void = later("log.retryAside");

export const dismiss: (tx: Tx, ids: readonly CommandId[]) => void = later("log.dismiss");

export const prune: (tx: Tx, library: LocalLibrary) => void = later("log.prune");
