import type { LibraryId } from "../api/generated.ts";
import type { Look, Notice, Settled } from "./db.ts";
import { bytes, type CopyId, type EpochRank, type LocalLibrary, type Seq } from "./ids.ts";
import type { DeviceMs } from "./time.ts";

export interface Around {
  readonly now: DeviceMs;
  readonly stored: boolean;
  readonly persistent: boolean;
  readonly online: boolean;
  readonly tooOld: boolean;
  readonly diskFull: boolean;
  readonly stayed: boolean;
  readonly listed: DeviceMs | null;
}

export interface Kept {
  readonly records: Int32Array;
  readonly commit: number;
}

export type Orders = Map<string, Kept>;

export interface Query<Question, Answer> {
  answer(look: Settled, question: Question, orders: Orders, around: Around): Answer;
  concerns(question: Question, notice: Notice): boolean;
}

export const whenStateChanges = (_: unknown, { state }: Notice): boolean => state;
export const whenLibraryChanges = (
  { library }: { readonly library: LibraryId },
  { changes }: Notice,
): boolean => changes.has(library);

export type Id = Uint8Array;

export interface ShownCopy {
  readonly library: LocalLibrary;
  readonly uid: Id;
  readonly copy: CopyId;
  readonly rank: EpochRank;
  readonly taken: Seq;
}

export function shownCopy(look: Look, library: LibraryId): ShownCopy | undefined {
  return look.one(
    `select l.id as library, l.uid, c.id as copy, c.epoch as rank, c.taken
     from library l cross join copy c on c.id = l.shown where l.uid = ? and l.state <> 'hidden'`,
    bytes(library),
  );
}

const guessedAccount = `coalesce(
  (select h.account from library l cross join entry h on h.copy = l.shown
    where l.kind = 'personal' and h.account is not null limit 1),
  (select c.account from library l
    cross join edit d indexed by edit_state on d.library = l.id and d.state = 'applied'
    cross join cell c on c.copy = l.shown and c.record = d.record and c.version = d.id limit 1))`;
export const ownAccount = `iif(exists(select 1 from meta where key = 'account'),
  (select a.id from meta m cross join account a on a.uid = m.value where m.key = 'account'),
  ${guessedAccount})`;
