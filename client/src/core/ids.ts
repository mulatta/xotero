import type { Brand } from "../api/brand.ts";
import type { Epoch, LibraryId, RecordId } from "../api/generated.ts";
import type { Look, Tx } from "./db.ts";

export type LocalLibrary = Brand<number, "LocalLibrary">;
export type LocalRecord = Brand<number, "LocalRecord">;
export type LocalUpload = Brand<number, "LocalUpload">;
export type CopyId = Brand<number, "CopyId">;
export type EpochRank = Brand<number, "EpochRank">;
export type Seq = Brand<number, "Seq">;

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function bytes(digits: string): Uint8Array {
  const pairs = digits.replaceAll("-", "").match(/../g) ?? [];
  return Uint8Array.from(pairs, (pair) => Number.parseInt(pair, 16));
}

export function uuid<Id extends string>(id: Uint8Array): Id {
  return hex(id).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") as Id;
}

export function keptJson<T>(look: Look, key: string): T | undefined {
  const row = look.one<{ value: string }>("select value from meta where key = ?", key);
  return row && JSON.parse(row.value);
}

export function localLibrary(look: Look, library: LibraryId): LocalLibrary | undefined {
  return look.one<{ id: LocalLibrary }>("select id from library where uid = ?", bytes(library))?.id;
}

export function localRecord(
  tx: Tx,
  library: LocalLibrary,
  record: RecordId | LibraryId,
  kind: string | null = null,
): LocalRecord {
  const uid = bytes(record);
  const known = tx.one<{ id: LocalRecord; kind: string | null }>(
    "select id, kind from record where library = ? and uid = ?",
    library,
    uid,
  );
  if (known !== undefined && (kind === null || known.kind !== null)) {
    return known.id;
  }
  tx.run(
    "insert into record(library, uid, kind) values(?, ?, ?) on conflict do update set kind = excluded.kind",
    library,
    uid,
    kind,
  );
  return localRecord(tx, library, record);
}

export function rankOf(tx: Tx, epoch: Epoch): EpochRank {
  const uid = bytes(epoch);
  tx.run("insert into epoch(uid) values(?) on conflict do nothing", uid);
  const known = tx.one<{ rank: EpochRank }>("select rank from epoch where uid = ?", uid);
  if (known === undefined) {
    throw new Error(`the epoch ${epoch} was not stored`);
  }
  return known.rank;
}
