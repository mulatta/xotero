import type { Database, PreparedStatement, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { Bind, Driver, Row } from "../core/db.ts";

function bound(statement: PreparedStatement, bind: readonly Bind[]): void {
  if (statement.parameterCount !== bind.length) {
    throw new TypeError(`${bind.length} values for ${statement.parameterCount} parameters`);
  }
  if (bind.length > 0) {
    statement.bind(bind);
  }
}

function read<R>(statement: PreparedStatement, bind: readonly Bind[], one: () => R): R[] {
  bound(statement, bind);
  const rows: R[] = [];
  try {
    while (statement.step()) {
      rows.push(one());
    }
  } finally {
    statement.reset(true);
  }
  return rows;
}

export function driverOf({ capi, wasm }: Sqlite3Static, database: Database): Driver {
  const step: (statement: number) => number = wasm.exports.sqlite3_step;
  const integer: (statement: number, column: number) => number = wasm.exports.sqlite3_column_int;
  return {
    exec: (sql) => {
      database.exec(sql);
    },
    prepare: (sql) => {
      const statement = database.prepare(sql);
      return {
        all: (bind) => read(statement, bind, () => statement.get({}) as Row),
        numbers: (bind) => {
          bound(statement, bind);
          const found: number[] = [];
          const pointer = Number(statement.pointer);
          try {
            let code = step(pointer);
            for (; code === capi.SQLITE_ROW; code = step(pointer)) {
              found.push(integer(pointer, 0));
            }
            if (code !== capi.SQLITE_DONE) {
              database.checkRc(code);
            }
          } finally {
            statement.reset(true);
          }
          return Int32Array.from(found);
        },
        run: (bind) => {
          read(statement, bind, () => null);
          return Number(database.changes());
        },
      };
    },
    transacting: () => capi.sqlite3_get_autocommit(database) === 0,
    // SQLite counts each row that a statement inserts, updates or deletes, in the tables of FTS5 too.
    written: () => Number(database.changes(true, true)),
    close: () => database.close(),
  };
}
