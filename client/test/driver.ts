import init from "@sqlite.org/sqlite-wasm";
import type { Driver } from "../src/core/db.ts";
import { driverOf } from "../src/host/sqlite.ts";

const sqlite = await init();
sqlite.config.warn = () => {};

export class Killed extends Error {
  override name = "Killed";
}

function statementsOf(sql: string): string[] {
  const whole: string[] = [];
  let begun = "";
  for (const part of sql.split(/(?<=;)/)) {
    begun += part;
    if (sqlite.capi.sqlite3_complete(begun)) {
      whole.push(begun);
      begun = "";
    }
  }
  return begun.trim() === "" ? whole : [...whole, begun];
}

export interface TestDriver extends Driver {
  readonly prepared: ReadonlySet<string>;
  killAfter(statements: number): void;
  reopen(): TestDriver;
}

export function testDriver(): TestDriver {
  return owned(driverOf(sqlite, new sqlite.oo1.DB(":memory:")));
}

function owned(driver: Driver): TestDriver {
  const prepared = new Set<string>();
  let left = Number.POSITIVE_INFINITY;
  const die = () => {
    left = 0;
    if (driver.transacting()) {
      driver.exec("rollback");
    }
  };
  const alive = <R>(work: () => R): R => {
    if (left === 0) {
      die();
      throw new Killed("the owner was killed");
    }
    left -= 1;
    return work();
  };
  return {
    prepared,
    killAfter: (statements) => {
      left = statements;
    },
    reopen: () => {
      die();
      return owned(driver);
    },
    exec: (sql) => {
      for (const statement of statementsOf(sql)) {
        alive(() => driver.exec(statement));
      }
    },
    prepare: (sql) => {
      prepared.add(sql);
      const statement = driver.prepare(sql);
      return {
        all: (bind) => alive(() => statement.all(bind)),
        numbers: (bind) => alive(() => statement.numbers(bind)),
        run: (bind) => alive(() => statement.run(bind)),
      };
    },
    transacting: () => driver.transacting(),
    close: () => driver.close(),
  };
}
