import type {
  Command,
  CommandId,
  Fields,
  GroupId,
  ItemType,
  Kind,
  LibraryId,
  LibraryKind,
  RecordId,
  StoredFile,
  Timestamp,
  UserId,
} from "../api/generated.ts";
import type { Base, Seen } from "./command.ts";
import type { Look, Notice } from "./db.ts";
import type { LocalUpload } from "./ids.ts";
import { later } from "./later.ts";
import type { Cause } from "./log.ts";
import type { Session } from "./session.ts";
import type { DeviceMs, ServerMs, Skew } from "./time.ts";

export type Scope =
  | "all"
  | "trash"
  | "unfiled"
  | { readonly collection: RecordId }
  | { readonly records: readonly RecordId[] };

export interface ListQuestion {
  readonly ask: "list";
  readonly library: LibraryId;
  readonly scope: Scope;
  readonly tags: readonly string[];
  readonly match: string;
  readonly sort: "title" | "creators" | "year" | "added";
  readonly down: boolean;
  readonly from: number;
  readonly to: number;
}

export type Question =
  | { readonly ask: "state" }
  | { readonly ask: "libraries" }
  | ListQuestion
  | { readonly ask: "record"; readonly library: LibraryId; readonly record: RecordId }
  | { readonly ask: "collections"; readonly library: LibraryId }
  | { readonly ask: "tags"; readonly library: LibraryId; readonly scope: Scope }
  | { readonly ask: "kept" };

export type Cell<V> =
  | {
      readonly text: "here";
      readonly value: V | null;
      readonly base: Base;
      readonly from: "server" | "own";
      readonly kept: readonly CommandId[];
    }
  | { readonly text: "on its way" };

export interface ItemRow {
  readonly record: RecordId;
  readonly type: ItemType | null;
  readonly title: string;
  readonly creators: string;
  readonly year: number | null;
  readonly waiting: boolean;
}

export interface ChildRow {
  readonly record: RecordId;
  readonly kind: Kind;
  readonly title: string;
  readonly trashed: boolean;
}

type RecordOf<K extends Kind> = {
  readonly kind: K;
  readonly record: RecordId;
  readonly cells: { readonly [F in keyof Fields[K]]: Cell<Fields[K][F]> };
  readonly trashed: Cell<boolean>;
  readonly parent: Cell<RecordId>;
  readonly file: Cell<StoredFile>;
  readonly tags: ReadonlyMap<string, Cell<boolean>>;
  readonly collections: ReadonlyMap<RecordId, Cell<boolean>>;
  readonly links: ReadonlyMap<RecordId, Cell<boolean>>;
  readonly unset: Base;
  readonly children: readonly ChildRow[];
  readonly seen: Seen;
  readonly added: { readonly by: UserId | null; readonly at: Timestamp | null };
};

export type RecordAnswer = { [K in Kind]: RecordOf<K> }[Kind];

export interface LibraryRow {
  readonly library: LibraryId;
  readonly kind: LibraryKind;
  readonly group: GroupId | null;
  readonly state: "open" | "hidden" | "lost" | "halted";
  readonly write: boolean;
  readonly files: boolean;
  readonly writeFiles: boolean;
  readonly skew: Skew;
  readonly shown: boolean;
  readonly loading: { readonly cursor: number; readonly goal: number | null } | null;
}

export interface CollectionRow {
  readonly record: RecordId;
  readonly parent: RecordId | null;
  readonly name: string;
}

export interface TagRow {
  readonly tag: string;
  readonly items: number;
  readonly color: Cell<string>;
}

export interface KeptEdit {
  readonly id: CommandId;
  readonly library: LibraryId;
  readonly record: RecordId | LibraryId;
  readonly command: Command;
  readonly why: Cause | "expired" | "lost";
  readonly server: Cell<unknown> | null;
  readonly made: ServerMs;
}

export interface KeptFile {
  readonly upload: LocalUpload;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly filename: string;
  readonly why: string;
}

export interface StateAnswer {
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
  readonly session: Session["state"];
  readonly clockWrong: boolean;
  readonly waiting: number;
  readonly undecided: number;
  readonly files: number;
  readonly saved: boolean;
  readonly oldest: {
    readonly edit: CommandId;
    readonly daysLeft: number;
    readonly soon: boolean;
  } | null;
  readonly halted: readonly LibraryId[];
}

interface Answers {
  readonly state: StateAnswer;
  readonly libraries: readonly LibraryRow[];
  readonly list: { readonly total: number; readonly rows: readonly ItemRow[] };
  readonly record: RecordAnswer | null;
  readonly collections: readonly CollectionRow[];
  readonly tags: readonly TagRow[];
  readonly kept: { readonly edits: readonly KeptEdit[]; readonly files: readonly KeptFile[] };
}

export type Answer<Q extends Question> = Answers[Q["ask"]];

export interface Around {
  readonly now: DeviceMs;
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
}

export type Orders = Map<string, Int32Array>;

export const answer: <Q extends Question>(
  look: Look,
  question: Q,
  orders: Orders,
  around: Around,
) => Answer<Q> = later("read.answer");

export const concerns: (question: Question, notice: Notice) => boolean = later("read.concerns");
