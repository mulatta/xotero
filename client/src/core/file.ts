import type { Brand } from "../api/brand.ts";
import type { Sha256 } from "../api/generated.ts";
import type { Look, Tx } from "./db.ts";
import { bytes, hex, keptJson, type LocalLibrary, type LocalRecord } from "./ids.ts";
import type { DeviceMs } from "./time.ts";

export type StoredBytes = Brand<{ readonly sha256: Sha256; readonly size: number }, "StoredBytes">;

export interface Use {
  readonly library: LocalLibrary;
  readonly attachment: LocalRecord;
  readonly file: StoredBytes;
  readonly pinned: boolean;
  readonly at: DeviceMs;
}

export interface Keeping {
  readonly added: boolean;
  readonly changes: number;
}

type Digest = { readonly sha256: Uint8Array };

const digests = (rows: readonly Digest[]) => rows.map(({ sha256 }) => hex(sha256) as Sha256);

const uploading = "sha256 in (select sha256 from upload where sha256 is not null)";

const KEEPING = "keeping";

export function keeping(look: Look): Keeping {
  return keptJson<Keeping>(look, KEEPING) ?? { added: true, changes: 0 };
}

export function keepAdded(tx: Tx, { added, changes }: Keeping): Keeping {
  const now = keeping(tx);
  if (changes !== now.changes) {
    return now;
  }
  const next = { added, changes: changes + 1 };
  tx.run(
    "insert into meta(key, value) values(?, ?) on conflict do update set value = excluded.value",
    KEEPING,
    JSON.stringify(next),
  );
  tx.tell();
  return next;
}

export function store(tx: Tx, { sha256, size }: StoredBytes): void {
  tx.run("insert into file(sha256, size) values(?, ?) on conflict do nothing", bytes(sha256), size);
}

export function isHere(look: Look, sha256: Sha256): boolean {
  return look.one("select 1 from file where sha256 = ?", bytes(sha256)) !== undefined;
}

export function use(tx: Tx, { library, attachment, file, pinned, at }: Use): void {
  store(tx, file);
  tx.run(
    `insert into file_use(library, attachment, sha256, pinned, opened) values(?, ?, ?, ?, ?)
     on conflict do update set sha256 = excluded.sha256, opened = excluded.opened,
       pinned = max(pinned, excluded.pinned)`,
    library,
    attachment,
    bytes(file.sha256),
    Number(pinned),
    at,
  );
  tx.touch(attachment);
}

export function unpin(tx: Tx, library: LocalLibrary, attachment: LocalRecord): void {
  tx.run(
    "update file_use set pinned = 0 where library = ? and attachment = ?",
    library,
    attachment,
  );
  tx.touch(attachment);
}

export function findUnneeded(tx: Tx): Sha256[] {
  tx.run(
    `delete from file_use where exists(
       select 1 from library l cross join cell c on c.copy = l.shown
       where l.id = file_use.library and c.record = file_use.attachment
         and c.name = 'purged' and c.value = 'true' and c.number > 0)`,
  );
  return digests(
    tx.all<Digest>(
      `select sha256 from file
       where not ${uploading} and sha256 not in (select sha256 from file_use)`,
    ),
  );
}

export function oldestOpened(look: Look, size: number, held: readonly Sha256[] = []): Sha256[] {
  return digests(
    look.all<Digest>(
      `select sha256 from (
         select sha256, size, sum(size) over (order by max(opened), sha256) as freed
         from file_use join file using(sha256)
         where not ${uploading} and sha256 not in (select unhex(value) from json_each(?2))
         group by sha256 having max(pinned) = 0)
       where freed - size < ?1`,
      size,
      JSON.stringify(held),
    ),
  );
}

export function forget(tx: Tx, files: readonly Sha256[]): void {
  const named = "where sha256 in (select unhex(value) from json_each(?))";
  const gone = tx.all<{ attachment: LocalRecord }>(
    `delete from file_use ${named} returning attachment`,
    JSON.stringify(files),
  );
  tx.run(`delete from file ${named}`, JSON.stringify(files));
  for (const { attachment } of gone) {
    tx.touch(attachment);
  }
}
