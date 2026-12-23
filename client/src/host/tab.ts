import type { CommandId, LibraryId, RecordId, Rule, Tokens } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import { later } from "../core/later.ts";
import type { Fate } from "../core/log.ts";
import type { Answer, Question } from "../core/read.ts";
import type { Losses } from "../core/session.ts";
import type { AccountDir } from "./disk.ts";

export interface Live<T> {
  get(): T | undefined;
  subscribe(changed: () => void): () => void;
}

type Stopped = "disk full" | "signing out" | "another copy" | "another build";

export type Saved =
  | { readonly saved: true; readonly fates: readonly Fate[] }
  | { readonly saved: false; readonly why: Stopped }
  | { readonly saved: false; readonly why: "broken"; readonly id: CommandId; readonly rule: Rule };

export type Attached =
  | { readonly saved: true }
  | { readonly saved: false; readonly why: Stopped | "empty" | "too large" };

export interface Client {
  watch<Q extends Question>(question: Q): Live<Answer<Q>>;
  newRecord(library: LibraryId): RecordId;
  edit(library: LibraryId, drafts: Many<Draft>, settles?: readonly CommandId[]): Promise<Saved>;
  attach(library: LibraryId, attachment: RecordId, base: Base, file: File): Promise<Attached>;
  dismiss(kept: Losses): Promise<void>;
  losses(): Promise<Losses>;
  signOut(accepted: Losses): Promise<"done" | Losses>;
  close(): void;
}

export const open: (who: { account: AccountDir } | { tokens: Tokens }) => Promise<Client> =
  later("tab.open");
