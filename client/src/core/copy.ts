import type {
  ChangeNumber,
  CommandId,
  Epoch,
  Libraries,
  NoteText,
  Page,
  RecordId,
} from "../api/generated.ts";
import type { Many } from "./command.ts";
import type { Look, Tx } from "./db.ts";
import type { CopyId, EpochRank, LocalLibrary } from "./ids.ts";
import { later } from "./later.ts";

export interface Copy {
  readonly id: CopyId;
  readonly rank: EpochRank;
  readonly epoch: Epoch;
  readonly cursor: ChangeNumber;
  readonly goal: ChangeNumber | null;
  readonly bulk: boolean;
  readonly shown: boolean;
}

export const READS = 1;

export const syncing: (look: Look, library: LocalLibrary) => Copy | null = later("copy.syncing");

export const learnLibraries: (tx: Tx, answer: Libraries) => void = later("copy.learnLibraries");

export const begin: (tx: Tx, library: LocalLibrary, rank: EpochRank) => void = later("copy.begin");

export const takePages: (
  tx: Tx,
  library: LocalLibrary,
  pages: Many<Page>,
) => "taken" | "ignored" | "halted" = later("copy.takePages");

export const missingText: (
  look: Look,
  library: LocalLibrary,
) => { readonly note: RecordId; readonly version: CommandId } | null = later("copy.missingText");

export const takeText: (
  tx: Tx,
  library: LocalLibrary,
  note: RecordId,
  answer: NoteText,
) => boolean = later("copy.takeText");

export const sweep: (tx: Tx, records: number) => boolean = later("copy.sweep");
