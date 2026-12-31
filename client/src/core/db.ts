import type { Brand } from "../api/brand.ts";
import type { LibraryId, RecordId } from "../api/generated.ts";
import { type LocalLibrary, type LocalRecord, uuid } from "./ids.ts";
import { migrate, steps } from "./schema.ts";

export type Bind = null | number | string | Uint8Array;
export type Row = Record<string, Bind>;

export interface Statement {
  all(bind: readonly Bind[]): Row[];
  numbers(bind: readonly Bind[]): Int32Array;
  run(bind: readonly Bind[]): number;
}

export interface Driver {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  transacting(): boolean;
  written(): number;
  close(): void;
}

export interface Look {
  all<R>(sql: string, ...bind: Bind[]): R[];
  one<R>(sql: string, ...bind: Bind[]): R | undefined;
  numbers(sql: string, ...bind: Bind[]): Int32Array;
}

export interface Settled extends Look {
  readonly commit: number;
}

export interface Tx extends Look {
  run(sql: string, ...bind: Bind[]): number;
  touch(record: LocalRecord): void;
  turn(library: LocalLibrary): void;
  tell(): void;
}

export type Project = (tx: Tx, records: ReadonlySet<LocalRecord>) => void;

export interface Notice {
  readonly commit: number;
  readonly changes: ReadonlyMap<LibraryId, "all" | readonly RecordId[]>;
  readonly state: boolean;
}

class CommittedValue<T> {
  readonly #value: T;
  readonly notice: Notice;

  constructor(value: T, notice: Notice) {
    this.#value = value;
    this.notice = notice;
  }

  get value(): T {
    return this.#value;
  }
}

export type Committed<T> = CommittedValue<T>;

export type Life = Brand<string, "Life">;

export type Now<T> = T extends PromiseLike<unknown> ? never : unknown;

export interface Db {
  readonly life: Life;
  readonly commits: number;
  change<T>(work: (tx: Tx) => T & Now<T>): Committed<T>;
  look<T>(work: (look: Settled) => T & Now<T>): T;
  close(): void;
}

const settings = `
pragma foreign_keys = on;
pragma secure_delete = on;
pragma temp_store = memory;
pragma cache_size = -65536;
pragma journal_mode = truncate;
pragma synchronous = full;
`;

export function openDb(driver: Driver, project: Project, to = steps): Db {
  driver.exec(settings);
  migrate(driver, to);

  const statements = new Map<string, Statement>();
  const prepared = (sql: string): Statement => {
    const known = statements.get(sql);
    if (known !== undefined) {
      return known;
    }
    const statement = driver.prepare(sql);
    statements.set(sql, statement);
    return statement;
  };
  const look: Look = {
    all: <R>(sql: string, ...bind: Bind[]) => prepared(sql).all(bind) as R[],
    one: <R>(sql: string, ...bind: Bind[]) => prepared(sql).all(bind)[0] as R | undefined,
    numbers: (sql, ...bind) => prepared(sql).numbers(bind),
  };

  const changed = (touched: ReadonlySet<LocalRecord>, turned: ReadonlySet<LocalLibrary>) => {
    const named = new Map<LibraryId, RecordId[]>();
    for (const record of touched) {
      const row = look.one<{ library: Uint8Array; record: Uint8Array }>(
        "select l.uid as library, r.uid as record from record r join library l on l.id = r.library where r.id = ?",
        record,
      );
      if (row !== undefined) {
        const library = uuid<LibraryId>(row.library);
        const records = named.get(library) ?? [];
        records.push(uuid(row.record));
        named.set(library, records);
      }
    }
    const changes = new Map<LibraryId, "all" | readonly RecordId[]>(named);
    for (const library of turned) {
      const row = look.one<{ uid: Uint8Array }>("select uid from library where id = ?", library);
      if (row !== undefined) {
        changes.set(uuid(row.uid), "all");
      }
    }
    return changes;
  };

  let commits = 0;
  let wrote = 0;
  const settled: Settled = {
    ...look,
    get commit() {
      return wrote;
    },
  };
  const life = look.one<{ value: Life }>("select value from meta where key = 'life'");
  if (life === undefined) {
    throw new Error("the database has no life");
  }
  const db: Db = {
    life: life.value,
    get commits() {
      return commits;
    },
    look: (work) => {
      if (driver.transacting()) {
        throw new Error("a look does not run inside a change");
      }
      return work(settled);
    },
    change: (work) => {
      const touched = new Set<LocalRecord>();
      const turned = new Set<LocalLibrary>();
      let state = false;
      let ended = false;
      const live = <F extends (...given: never[]) => unknown>(act: F): F =>
        ((...given) => {
          if (ended) {
            throw new Error("the change has ended");
          }
          return act(...given);
        }) as F;
      const tx: Tx = {
        all: live(look.all),
        one: live(look.one),
        numbers: live(look.numbers),
        run: live((sql: string, ...bind: Bind[]) => prepared(sql).run(bind)),
        touch: live((record: LocalRecord) => {
          touched.add(record);
        }),
        turn: live((library: LocalLibrary) => {
          turned.add(library);
        }),
        tell: live(() => {
          state = true;
        }),
      };
      const rows = driver.written();
      driver.exec("begin immediate");
      try {
        const value = work(tx);
        if (value instanceof Promise) {
          throw new TypeError("a change does not wait");
        }
        if (touched.size > 0) {
          project(tx, touched);
        }
        const changes = changed(touched, turned);
        driver.exec("commit");
        commits += 1;
        if (driver.written() !== rows) {
          wrote = commits;
        }
        return new CommittedValue(value, { commit: commits, changes, state });
      } finally {
        ended = true;
        if (driver.transacting()) {
          driver.exec("rollback");
        }
      }
    },
    close: () => driver.close(),
  };
  if (look.one("select 1 from meta where key = 'lists due'") !== undefined) {
    db.change((tx) => {
      const edited = tx.numbers("select distinct record from write") as Iterable<LocalRecord>;
      for (const record of edited) {
        tx.touch(record);
      }
      tx.run("delete from meta where key = 'lists due'");
    });
  }
  return db;
}
