import type { Database, PreparedStatement, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { Bind, Driver, Row } from "../core/db.ts";

function read<R>(statement: PreparedStatement, bind: readonly Bind[], one: () => R): R[] {
  if (statement.parameterCount !== bind.length) {
    throw new TypeError(`${bind.length} values for ${statement.parameterCount} parameters`);
  }
  const rows: R[] = [];
  try {
    if (bind.length > 0) {
      statement.bind(bind);
    }
    while (statement.step()) {
      rows.push(one());
    }
  } finally {
    statement.reset(true);
  }
  return rows;
}

export function driverOf({ capi }: Sqlite3Static, database: Database): Driver {
  return {
    exec: (sql) => {
      database.exec(sql);
    },
    prepare: (sql) => {
      const statement = database.prepare(sql);
      return {
        all: (bind) => read(statement, bind, () => statement.get({}) as Row),
        numbers: (bind) => Int32Array.from(read(statement, bind, () => statement.getInt(0) ?? 0)),
        run: (bind) => {
          read(statement, bind, () => null);
          return Number(database.changes());
        },
      };
    },
    transacting: () => capi.sqlite3_get_autocommit(database) === 0,
    close: () => database.close(),
  };
}
