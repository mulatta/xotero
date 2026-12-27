import type { CommandId, Epoch, LibraryId, RecordId } from "../src/api/generated.ts";
import type { Look, Tx } from "../src/core/db.ts";
import {
  bytes,
  type CopyId,
  type LocalLibrary,
  type LocalRecord,
  localLibrary,
  localRecord,
  rankOf,
  type Seq,
} from "../src/core/ids.ts";
import { SPAN } from "../src/core/view.ts";

export const homeId = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
export const groupId = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
export const epochs = [
  "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "b7a2d9e4-1c63-4f85-8d0a-6e3b5c7f9a21",
] as unknown as readonly [Epoch, Epoch];

export function library(tx: Tx): LocalLibrary {
  tx.run(
    "insert into library(uid, kind, can_write, can_read_files, can_write_files) values(?, 'personal', 1, 1, 1)",
    bytes(homeId),
  );
  return known(localLibrary(tx, homeId));
}

export function group(tx: Tx): LocalLibrary {
  tx.run(
    "insert into library(uid, kind, team, can_write, can_read_files, can_write_files) values(?, 'group', ?, 1, 1, 1)",
    bytes(groupId),
    bytes("b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24"),
  );
  return known(localLibrary(tx, groupId));
}

export function record(tx: Tx, home: LocalLibrary, n = 1, kind = "item"): LocalRecord {
  return localRecord(tx, home, recordId(n), kind);
}

export function recordId(n: number): RecordId {
  return `01a28dbe-7900-7c1a-9e44-${String(n).padStart(12, "0")}` as RecordId;
}

export function copy(tx: Tx, home: LocalLibrary, epoch: Epoch = epochs[0], bulk = 0): CopyId {
  tx.run(
    "insert into copy(library, epoch, reads, bulk) values(?, ?, 1, ?)",
    home,
    rankOf(tx, epoch),
    bulk,
  );
  return known(tx.one<{ id: CopyId }>("select max(id) as id from copy")).id;
}

export function known<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("nothing was found");
  }
  return value;
}

export function tokens(look: Look, ...copies: CopyId[]) {
  return look.all<{ copy: CopyId; record: LocalRecord; text: string }>(
    `select doc / ${SPAN} as copy, doc % ${SPAN} as record,
       group_concat(term, ' ' order by offset) as text
     from temp.tokens where doc / ${SPAN} in (select value from json_each(?))
     group by doc order by doc`,
    JSON.stringify(copies),
  );
}

export const states = [
  "waiting",
  "aside",
  "applied",
  "expired",
  "refused",
  "replaced",
  "dismissed",
] as const;
export type State = (typeof states)[number];

export function commandId(n: number): CommandId {
  return `01a28dbf-63a8-74d9-8f1b-${String(n).padStart(12, "0")}` as CommandId;
}

export function edit(
  tx: Tx,
  home: LocalLibrary,
  n: number,
  { cell = "title", at = record(tx, home) }: { cell?: string | null; at?: LocalRecord } = {},
): Seq {
  tx.run(
    "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 1000, '{}', ?, ?, 'waiting')",
    bytes(commandId(n)),
    home,
    at,
    cell,
  );
  const { seq } = known(tx.one<{ seq: Seq }>("select max(seq) as seq from edit"));
  tx.run("insert into write values(?, ?, ?, '\"A title\"')", seq, at, cell ?? "purged");
  return seq;
}

const into: Record<State, string> = {
  waiting: "state = 'waiting', cause = null, due = null",
  aside: "state = 'aside', cause = '500', due = 5000",
  applied:
    "state = 'applied', cause = null, due = null, epoch = (select max(rank) from epoch), number = 7, version = id",
  expired: "state = 'expired', cause = null, due = null",
  refused: "state = 'refused', cause = 'conflict', due = null",
  replaced: "state = 'replaced', cause = null, due = null, command = null, successor = id",
  dismissed: "state = 'dismissed', due = null, command = null",
};

export function step(tx: Tx, seq: Seq, state: State): void {
  tx.run(`update edit set ${into[state]} where seq = ?`, seq);
}

export function send(tx: Tx, seq: Seq): void {
  tx.run("update edit set sent = 1 where seq = ?", seq);
}
