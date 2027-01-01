/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import type {
  ChangeNumber,
  Command,
  GroupId,
  Libraries,
  LibraryId,
  Outcome,
  Page,
  RecordId,
  UserId,
} from "../../src/api/generated.ts";
import { takePages } from "../../src/core/copy.ts";
import { type Db, type Look, openDb, type Row } from "../../src/core/db.ts";
import {
  bytes,
  type CopyId,
  type EpochRank,
  type LocalLibrary,
  type LocalRecord,
  uuid,
} from "../../src/core/ids.ts";
import { answer } from "../../src/core/read.ts";
import { hear, putAside } from "../../src/core/log.ts";
import { migrate, steps } from "../../src/core/schema.ts";
import { fresh, learn, next as step } from "../../src/core/sync.ts";
import type { DeviceMs, Moment, ServerMs, SteadyMs } from "../../src/core/time.ts";
import { indexed, project, SPAN } from "../../src/core/view.ts";
import { Killed, type TestDriver, testDriver } from "../driver.ts";
import { commandId, epochs, known, record, recordId, states, tokens } from "../rows.ts";
import { alice, bob, modelServer } from "../server.ts";
import beforeHeld from "./before-held.sql?raw";
import { beforeCut, earlier as beforeSearch } from "./earlier.ts";
import { next } from "./next.ts";

const stored = import.meta.glob<string>("./[0-9]*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});
const versions = Object.entries(stored).map(([path, sql]) => ({
  version: Number(path.slice(2, -4)),
  sql,
}));

const kept = [
  ["meta", "key"],
  ["epoch", "rank"],
  ["library", "id"],
  ["record", "id"],
  ["edit", "seq"],
  ["write", "record, cell, edit"],
  ["need", "edit, on_edit"],
  ["file", "sha256"],
  ["file_use", "library, attachment"],
  ["upload", "id"],
] as const;

function restored(sql: string): TestDriver {
  const driver = testDriver();
  driver.exec(sql);
  return driver;
}

const all = (driver: TestDriver, sql: string) => driver.prepare(sql).all([]);
const schemaOf = (driver: TestDriver) =>
  all(driver, "select type, name, tbl_name, sql from sqlite_schema order by type, name");
const rowsOf = (driver: TestDriver) =>
  Object.fromEntries(
    kept.map(([name, key]) => [name, all(driver, `select * from ${name} order by ${key}`)]),
  );
const without = (rows: Record<string, Row[]>) => ({
  ...rows,
  library: rows["library"]?.map(({ shown: _, ...row }) => row),
});

const newest = () => {
  const driver = testDriver();
  migrate(driver);
  return driver;
};

test("there is one stored database for each schema", () => {
  expect(versions.map(({ version }) => version).sort((a, b) => a - b)).toEqual(
    steps.map((_, index) => index + 1),
  );
});

describe.each(versions)("the stored database of schema $version", ({ version, sql }) => {
  test("has a row in each table, and an edit and a file in each state", () => {
    const driver = restored(sql);
    expect(all(driver, "pragma user_version")).toEqual([{ user_version: version }]);
    const tables = all(driver, "select name from sqlite_schema where type = 'table'");
    const empty = tables.filter(({ name }) => all(driver, `select 1 from ${name}`).length === 0);
    expect(empty).toEqual([]);
    const found = (table: string) =>
      all(driver, `select distinct state from ${table}`).map(({ state }) => state);
    expect(found("edit")).toEqual(expect.arrayContaining([...states]));
    expect(found("upload")).toHaveLength(6);
  });

  test("becomes the present schema and keeps the edits, their texts, the files and the ids", () => {
    const driver = restored(sql);
    const before = without(rowsOf(driver));
    const { life } = openDb(driver, project);
    expect(schemaOf(driver)).toEqual(schemaOf(newest()));
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(life).toBe("0123456789abcdef0123456789abcdef");
  });
});

describe("the step after the present schema", () => {
  const last = () => restored(known(versions.find(({ version }) => version === steps.length)).sql);
  const later = [...steps, next];

  test("keeps the edits, their texts, the files and the ids, and drops the copies", () => {
    const driver = last();
    const before = without(rowsOf(driver));
    migrate(driver, later);
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(all(driver, "select 1 from cell union all select 1 from copy")).toEqual([]);
  });

  test("shows the user the same kept texts and the same number of waiting edits", () => {
    const seen = (to: readonly string[]) => {
      const db = openDb(last(), project, to);
      const around = { stored: true, persistent: true, online: true, tooOld: false };
      const here = { ...around, diskFull: false, stayed: false, listed: null };
      const now = { ...here, now: 1_797_674_460_072 as DeviceMs };
      return db.look((look) => ({
        kept: answer(look, { ask: "kept" }, new Map(), now).edits.map(
          ({ server: _, entry: __, known: ___, nowUnknown: ____, ...edit }) => edit,
        ),
        waiting: answer(look, { ask: "state" }, new Map(), now).waiting,
      }));
    };
    expect(seen(later)).toEqual(seen(steps));
    expect(seen(later).kept.length).toBeGreaterThan(5);
  });
});

describe.each([
  ["before the index of the search", beforeSearch],
  ["before a copy knew that its last page ended before the head", beforeCut],
])("a copy that an earlier build of the first schema made %s", (_, tablesBefore) => {
  const earlier = () => {
    const driver = restored(beforeHeld);
    driver.exec(tablesBefore);
    return driver;
  };
  test("gets the tables of this build, keeps what only the device has, and is loaded again", () => {
    const driver = earlier();
    const before = without(rowsOf(driver));
    openDb(driver, project);
    expect(schemaOf(driver)).toEqual(schemaOf(newest()));
    expect(without(rowsOf(driver))).toMatchObject(before);
    expect(all(driver, "select 1 from cell union all select 1 from copy")).toEqual([]);
    expect(all(driver, "select 1 from library where shown is not null")).toEqual([]);
    expect(all(driver, "pragma user_version")).toEqual([{ user_version: 1 }]);
  });

  test("answers a list and a search with no rows, and counts an edit that waits, until it is loaded", () => {
    const db = openDb(earlier(), project);
    expect(searched(db, "river")).toEqual([
      { total: 0, rows: [] },
      { total: 0, rows: [] },
    ]);
    expect(countsWritten(db)).toBe(true);
  });

  test("shows the user the same kept texts and the same number of waiting edits", () => {
    const seen = (driver: TestDriver) =>
      openDb(driver, project).look((look) => ({
        kept: answer(look, { ask: "kept" }, new Map(), around).edits.map(
          ({ server: _, entry: __, ...edit }) => edit,
        ),
        waiting: answer(look, { ask: "state" }, new Map(), around).waiting,
      }));
    const last = restored(beforeHeld);
    last.exec(
      "update library set shown = null; delete from cell; delete from entry; delete from member",
    );
    expect(seen(earlier())).toEqual(seen(last));
    expect(seen(earlier()).kept.length).toBeGreaterThan(5);
  });

  test("is the earlier copy or the new one after a kill at any statement", () => {
    killedAtEach(earlier);
  });

  test("lists the libraries and sends the edits that waited", () => {
    const [home] = sent(openDb(earlier(), project));
    expect(home).toEqual([commandId(4), commandId(10)]);
  });
});

const around = {
  stored: true,
  persistent: true,
  online: true,
  tooOld: false,
  diskFull: false,
  stayed: false,
  listed: null,
  now: 1_797_674_460_072 as DeviceMs,
};

function searched(db: Db, word: string) {
  const { uid } = known(
    db.look((look) => look.one<{ uid: Uint8Array }>("select uid from library order by id")),
  );
  return ["", word].map((match) =>
    db.look((look) =>
      answer(
        look,
        {
          ask: "list",
          library: uuid<LibraryId>(uid),
          scope: "all",
          tags: [],
          match,
          sort: "title",
          down: false,
          from: 0,
          to: 9,
        },
        new Map(),
        around,
      ),
    ),
  );
}

function countsWritten(db: Db): boolean {
  const { id } = known(
    db.look((look) => look.one<{ id: number }>("select id from library order by id")),
  );
  const waiting = () =>
    db.look((look) => answer(look, { ask: "state" }, new Map(), around).waiting);
  const before = waiting();
  db.change((tx) => {
    const item = record(tx, id as LocalLibrary, 77);
    tx.run(
      "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 1, '{}', ?, 'title', 'waiting')",
      bytes(commandId(77)),
      id,
      item,
    );
    tx.run("insert into write select max(seq), ?, 'title', '\"Saved\"' from edit", item);
    tx.touch(item);
  });
  return waiting() === before + 1;
}

function killedAtEach(earlier: () => TestDriver): void {
  const everything = (driver: TestDriver) =>
    JSON.stringify([schemaOf(driver), rowsOf(driver), all(driver, "select * from copy")]);
  const before = everything(earlier());
  const opened = earlier();
  migrate(opened);
  const after = everything(opened);
  const left: string[] = [];
  for (let isKilled = true; isKilled; ) {
    const driver = earlier();
    driver.killAfter(left.length);
    isKilled = false;
    try {
      migrate(driver);
    } catch (failure) {
      expect(failure).toBeInstanceOf(Killed);
      isKilled = true;
    }
    const found = everything(driver.reopen());
    expect([before, after]).toContain(found);
    left.push(found);
  }
  expect(left.length).toBeGreaterThan(10);
  expect([left[0], left.at(-1)]).toEqual([before, after]);
  expect(before).not.toBe(after);
}

function sent(db: Db): string[][] {
  return going(db).map((commands) => commands.map(({ id }) => id));
}

function going(db: Db): Command[][] {
  const moment: Moment = {
    device: 1_797_674_465_072 as DeviceMs,
    steady: 0 as SteadyMs,
    chance: 0,
    random: new Uint8Array(10),
  };
  const call = step(db, { of: "libraries" }, fresh, moment).value;
  if (!("call" in call) || call.call.route !== "libraries") {
    throw new Error("no list was asked for");
  }
  const libraries = db.look((look) =>
    look.all<{ uid: Uint8Array; kind: "personal" | "group"; team: Uint8Array | null }>(
      "select uid, kind, team from library where state <> 'lost' order by id",
    ),
  );
  const answer: Libraries = {
    build: "fedcba9876543210",
    epoch: epochs[1],
    account: "e2f4a6b8-1c3d-4e5f-8a9b-0c1d2e3f4a5b" as UserId,
    libraries: libraries.map(({ uid, kind, team }) => ({
      id: uuid<LibraryId>(uid),
      kind,
      group: team && uuid<GroupId>(team),
      role: "owner",
      head: 9 as ChangeNumber,
      write: true,
      files: true,
      write_files: true,
    })),
  };
  const times = { sent: moment.device, received: moment.device, build: null };
  const reply = { kind: "answer", answer, date: null } as const;
  learn(db, { ...times, to: "libraries", call: call.call, reply }, fresh, moment);
  const open = db.look((look) =>
    look.all<{ id: LocalLibrary }>("select id from library where state = 'open' order by id"),
  );
  return open.map(({ id }) => {
    const going = step(db, { of: "commands", library: id }, fresh, moment).value;
    return "call" in going && going.call.route === "commands"
      ? [...going.call.request.body.commands]
      : [];
  });
}

describe("a copy that a build made before a device held what the server applied", () => {
  test("gets the tables of this build and keeps the edits, their texts, the ids and the copies", () => {
    const driver = restored(beforeHeld);
    const before = rowsOf(driver);
    const copies = all(driver, "select * from copy order by id");
    openDb(driver, project);
    expect(schemaOf(driver)).toEqual(schemaOf(newest()));
    expect(rowsOf(driver)).toMatchObject(before);
    expect(all(driver, "select * from copy order by id")).toEqual(
      copies.map((copy) => ({ ...copy, taken: 0, taken_for: 0 })),
    );
    expect(all(driver, "pragma user_version")).toEqual([{ user_version: 1 }]);
  });

  test("keeps what each saved edit names and the second cell of a rename, for a later restore", () => {
    const driver = restored(beforeHeld);
    const rename = {
      type: "item.retag",
      item: "01a28dbe-7900-7c1a-9e44-000000000001",
      tag: "a",
      to: "b",
      base: commandId(901),
      to_base: null,
      id: commandId(99),
    };
    driver.exec(`
      insert into edit(id, library, time, command, record, cell, base, state)
      values(X'01A28DBF63A874D98F1B000000000099', 1, 1797674460072, '${JSON.stringify(rename)}', 1,
        'tag:a', X'01A28DBF63A874D98F1B000000000901', 'waiting');
      insert into write select seq, 1, 'tag:a', 'false' from edit where cell = 'tag:a';
      insert into write select seq, 1, 'tag:b', 'true' from edit where cell = 'tag:a';`);
    openDb(driver, project);
    const named = (sql: string) => all(driver, `select names, second from edit where ${sql}`);
    expect(named("command ->> '$.type' = 'item.retag'")).toEqual([
      { names: JSON.stringify([commandId(901)]), second: "tag:b" },
    ]);
    expect(named("id = X'01A28DBF63A874D98F1B000000000023'")).toEqual([
      { names: JSON.stringify([commandId(22)]), second: null },
    ]);
    expect(named("command ->> '$.type' = 'record.purge'")).toEqual([{ names: "[]", second: null }]);
  });

  test("lists the libraries, sends the edits that waited, and the applied ones that it still holds again", () => {
    const [home, group] = going(openDb(restored(beforeHeld), project));
    expect(home?.map(({ id }) => id)).toEqual([commandId(4), commandId(10)]);
    const titles = group?.filter((command) => "field" in command && command.field === "title");
    expect(titles).toEqual([
      expect.objectContaining({ id: commandId(23), value: "Again", base: commandId(901) }),
    ]);
    const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
    const server = modelServer(1_797_674_460_072);
    server.open(library, "group");
    server.admit(library, alice, true);
    const decided = (commands: Command[]) => {
      const reply = server.answer(alice, "commands", {
        params: { library },
        body: { epoch: server.epoch, commands },
      });
      return reply.kind === "answer" ? reply.answer.outcomes.map(({ result }) => result) : [];
    };
    const item = "01a28dbe-7900-7c1a-9e44-000000000001";
    const backup = [
      { type: "item.create", item, values: { title: "A paper" }, id: commandId(901) },
      {
        type: "item.set",
        item,
        field: "title",
        value: "Proves its base",
        base: commandId(901),
        id: commandId(22),
      },
    ] as Command[];
    expect(decided(backup)).toEqual(["applied", "applied"]);
    expect(decided(titles ?? [])).toEqual(["conflict"]);
    expect(server.held(library, item as RecordId, "title")?.value).toBe('"Proves its base"');
  });

  test("sends only the last of three applied edits of one cell again, on the base of the first", () => {
    const driver = restored(beforeHeld);
    const third = {
      type: "item.set",
      item: "01a28dbe-7900-7c1a-9e44-000000000001",
      field: "title",
      value: "Third",
      base: commandId(23),
      id: commandId(28),
    };
    driver.exec(`
      insert into edit(id, library, time, command, record, cell, base, state)
      values(X'01A28DBF63A874D98F1B000000000028', 2, 1797674460072, '${JSON.stringify(third)}', 5,
        'title', X'01A28DBF63A874D98F1B000000000023', 'waiting');
      insert into write select seq, 5, 'title', '"Third"' from edit where id = X'01A28DBF63A874D98F1B000000000028';
      update edit set state = 'applied', sent = 1, epoch = 1, number = 13, version = id
        where id = X'01A28DBF63A874D98F1B000000000028';`);
    const [, group] = going(openDb(driver, project));
    expect(group?.filter((command) => "field" in command && command.field === "title")).toEqual([
      expect.objectContaining({ id: commandId(28), base: commandId(901) }),
    ]);
  });

  test("puts a purge that went again aside behind the trash of its record that it did not name", () => {
    const driver = restored(beforeHeld);
    const record = "01a28dbe-7900-7c1a-9e44-000000000003";
    const trash = { type: "record.trash", record, trashed: true, base: null };
    const purge = { type: "record.purge", record, base: "ab".repeat(32) };
    const saved = (
      n: number,
      command: object,
      cell: string | null,
      value: string,
      number: number,
    ) => {
      const id = `X'01A28DBF63A874D98F1B0000000000${n}'`;
      const text = JSON.stringify({ ...command, id: commandId(n) });
      driver.exec(`
        insert into edit(id, library, time, command, record, cell, state)
        values(${id}, 2, 1797674460072, '${text}', 8, ${cell === null ? "null" : `'${cell}'`}, 'waiting');
        insert into write select seq, 8, '${value === "true" && cell === null ? "purged" : cell}', '${value}'
          from edit where id = ${id};
        update edit set state = 'applied', sent = 1, epoch = 1, number = ${number}, version = id
          where id = ${id};`);
    };
    saved(35, trash, "trashed", "true", 13);
    saved(36, purge, null, "true", 14);
    const db = openDb(driver, project);
    const [, group] = sent(db);
    const pair: string[] = [commandId(35), commandId(36)];
    expect(group?.filter((id) => pair.includes(id))).toEqual(pair);
    db.change((tx) => putAside(tx, commandId(35), "500", 1_797_674_465_072 as ServerMs, null));
    const state = db.look((look) =>
      look.one<{ state: string; cause: string }>(
        "select state, cause from edit where id = ?",
        bytes(commandId(36)),
      ),
    );
    expect(state).toEqual({ state: "aside", cause: "behind" });
  });

  test("counts, lists and renames a tag as the copy on the screen holds it, while the second copy of a restore that the earlier build began still loads", () => {
    const library = "7b1d5f3a-0c2e-4d6f-9a8b-000000000004" as LibraryId;
    const [putBack, always, takenOff] = [recordId(11), recordId(12), recordId(13)];
    const create = (item: RecordId, n: number) =>
      ({ type: "item.create", item, values: {}, id: commandId(n) }) as Command;
    const tag = (
      item: RecordId,
      tag: string,
      present: boolean,
      n: number,
      base: number | null = null,
    ) => {
      const of = base === null ? null : commandId(base);
      return { type: "item.tag", item, tag, present, base: of, id: commandId(n) } as Command;
    };
    const driver = restored(beforeHeld);
    const blob = (uid: string) => `X'${uid.replaceAll("-", "")}'`;
    driver.exec(`
      insert into account values(2, ${blob(bob)});
      insert into library values(6, ${blob(library)}, 'group', ${blob(library)}, 'open', 'owner', 1, 1, 1, 9, 0, null);
      insert into record values(31, 6, ${blob(putBack)}, 'item'), (32, 6, ${blob(always)}, 'item'),
        (33, 6, ${blob(takenOff)}, 'item');
      insert into copy values(10, 6, 1, 1, 0, 13, 13, 0, 0), (11, 6, 2, 1, 0, 7, 9, 0, 1);
      update library set shown = 10 where id = 6;`);
    const ownEdit = (n: number, row: number, cell: string, number: number) =>
      driver.exec(`
        insert into edit(id, library, time, command, record, cell, state)
        values(${blob(commandId(n))}, 6, 1797674460072, '{}', ${row}, '${cell}', 'waiting');
        update edit set state = 'applied', command = null, sent = 1, epoch = 1, number = ${number},
          version = id where id = ${blob(commandId(n))};`);
    ownEdit(50, 31, "tag:snow", 4);
    ownEdit(51, 31, "tag:rain", 5);
    ownEdit(52, 33, "tag:snow", 7);
    const cells: [copy: number, row: number, name: string, on: boolean, n: number, at: number][] = [
      [10, 31, "purged", false, 940, 1],
      [10, 31, "tag:snow", true, 946, 10],
      [10, 31, "tag:rain", false, 948, 12],
      [10, 32, "purged", false, 944, 8],
      [10, 32, "tag:snow", true, 945, 9],
      [10, 33, "purged", false, 943, 6],
      [10, 33, "tag:snow", false, 949, 13],
      [11, 31, "purged", false, 940, 1],
      [11, 31, "tag:snow", false, 50, 4],
      [11, 31, "tag:rain", false, 51, 5],
      [11, 33, "purged", false, 943, 6],
      [11, 33, "tag:snow", true, 52, 7],
    ];
    for (const [copy, row, name, on, n, at] of cells) {
      driver.exec(`insert into cell values(${copy}, ${row}, '${name}', '${on}',
        ${blob(commandId(n))}, ${at}, ${n < 100 ? 1 : 2}, null);`);
      driver.exec(
        name === "purged"
          ? `insert into entry values(${copy}, ${row}, 'item', null, 0, null, '', '', null, '', '', '2027-01-15T08:00:00.000Z', 2, 1);`
          : on
            ? `insert into member values(${copy}, '${name}', ${row});`
            : "",
      );
    }
    const db = openDb(driver, project);
    const found = db.look((look) => {
      const order = { scope: "all", match: "", sort: "title", down: false } as const;
      const list = { ask: "list", library, ...order, tags: ["snow"], from: 0, to: 9 } as const;
      const tagsOf = (record: RecordId) => {
        const shown = answer(look, { ask: "record", library, record }, new Map(), around);
        const tags = [...(shown?.tags ?? [])] as [string, { value?: unknown }][];
        return tags.filter(([, { value }]) => value === true).map(([name]) => name);
      };
      return {
        own: [putBack, always, takenOff].map(tagsOf),
        count: answer(look, { ask: "tags", library, scope: "all" }, new Map(), around).map(
          ({ tag, items }) => [tag, items],
        ),
        listed: answer(look, list, new Map(), around).rows.map(({ record }) => record),
        renamed: answer(look, { ask: "tagged", library, tag: "snow" }, new Map(), around).items,
      };
    });
    expect({ ...found, renamed: found.renamed.map(({ record }) => record) }).toEqual({
      own: [["snow"], ["snow"], []],
      count: [["snow", 2]],
      listed: [putBack, always],
      renamed: [putBack, always],
    });
    const server = modelServer(1_797_674_460_072);
    server.open(library, "group");
    server.admit(library, alice, true);
    server.admit(library, bob, true);
    const decided = (by: UserId, commands: Command[]) => {
      const reply = server.answer(by, "commands", {
        params: { library },
        body: { epoch: server.epoch, commands },
      });
      return reply.kind === "answer" ? reply.answer.outcomes.map(({ result }) => result) : [];
    };
    const backup = [
      ...decided(bob, [
        create(putBack, 940),
        tag(putBack, "snow", true, 941),
        tag(putBack, "rain", true, 942),
      ]),
      ...decided(alice, [
        tag(putBack, "snow", false, 50, 941),
        tag(putBack, "rain", false, 51, 942),
      ]),
      ...decided(bob, [create(takenOff, 943)]),
      ...decided(alice, [tag(takenOff, "snow", true, 52)]),
      ...decided(bob, [create(always, 944), tag(always, "snow", true, 945)]),
    ];
    expect(new Set(backup)).toEqual(new Set(["applied"]));
    const renames = found.renamed.map(({ record, tags }, n) => ({
      type: "item.retag",
      item: record,
      tag: "snow",
      to: "rain",
      base: tags.get("snow")?.version ?? null,
      to_base: tags.get("rain")?.version ?? null,
      id: commandId(60 + n),
    })) as Command[];
    expect(decided(alice, renames)).toEqual(["conflict", "applied"]);
    expect(server.held(library, putBack, "tag:rain")?.value).toBe("false");
  });

  test("counts, lists, finds and renames a tag without the item whose waiting tag a proved rename had covered", () => {
    const library = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
    const [paper, book] = [recordId(1), recordId(2)];
    const blob = (uid: string) => `X'${uid.replaceAll("-", "")}'`;
    const tag = { type: "item.tag", tag: "ice", present: true, base: null };
    const add = { ...tag, item: book, id: commandId(60) } as Command;
    const rename = {
      type: "item.retag",
      item: book,
      tag: "ice",
      to: "snow",
      base: commandId(60),
      to_base: null,
      id: commandId(61),
    } as Command;
    const driver = restored(beforeHeld);
    driver.exec(`
      insert into edit(id, library, time, command, record, cell, state)
      values(${blob(commandId(60))}, 1, 1797674460072, '${JSON.stringify(add)}', 2, 'tag:ice', 'waiting');
      insert into write select seq, 2, 'tag:ice', 'true' from edit where id = ${blob(commandId(60))};
      update edit set sent = 1 where id = ${blob(commandId(60))};
      insert into edit(id, library, time, command, record, cell, base, state)
      values(${blob(commandId(61))}, 1, 1797674460072, '{}', 2, 'tag:ice', ${blob(commandId(60))}, 'waiting');
      update edit set state = 'applied', command = null, sent = 1, epoch = 2, number = 11, version = id
        where id = ${blob(commandId(61))};
      insert into account values(2, ${blob(bob)});
      insert into cell values(6, 2, 'tag:ice', 'false', ${blob(commandId(61))}, 11, 1, null),
        (6, 2, 'tag:snow', 'true', ${blob(commandId(61))}, 11, 1, null),
        (6, 1, 'tag:ice', 'true', ${blob(commandId(962))}, 12, 2, null);
      insert into member values(6, 'tag:ice', 2), (6, 'tag:snow', 2), (6, 'tag:ice', 1);`);
    const index = driver.prepare("insert or replace into search(rowid, text) values(?, ?)");
    index.run([6 * SPAN + 1, indexed("A paper\nto read\nearly\nice")]);
    index.run([6 * SPAN + 2, indexed("A book\nice\nsnow")]);
    const db = openDb(driver, project);
    const lists = (look: Look) => [
      look.all("select * from entry where copy = 6"),
      look.all("select * from member where copy = 6"),
      tokens(look, 6 as CopyId),
    ];
    const { kept, anew } = db.change((tx) => {
      const before = lists(tx);
      tx.run("delete from entry where copy = 6");
      tx.run("delete from member where copy = 6");
      tx.run("delete from search");
      project(tx, new Set([1, 2, 3, 4] as LocalRecord[]));
      return { kept: before, anew: lists(tx) };
    }).value;
    expect(kept).toEqual(anew);
    const found = db.look((look) => {
      const order = { scope: "all", sort: "title", down: false, from: 0, to: 9 } as const;
      const list = { ask: "list", library, ...order } as const;
      const rowsOf = (match: string, tags: readonly string[]) =>
        answer(look, { ...list, match, tags }, new Map(), around).rows.map(({ record }) => record);
      return {
        count: answer(look, { ask: "tags", library, scope: "all" }, new Map(), around).find(
          (each) => each.tag === "ice",
        )?.items,
        listed: rowsOf("", ["ice"]),
        found: rowsOf("ice", []),
        renamed: answer(look, { ask: "tagged", library, tag: "ice" }, new Map(), around).items,
      };
    });
    const server = modelServer(1_797_674_460_072);
    server.open(library, "personal");
    server.admit(library, alice, true);
    server.admit(library, bob, true);
    const decided = (by: UserId, ...commands: Command[]) => {
      const reply = server.answer(by, "commands", {
        params: { library },
        body: { epoch: server.epoch, commands },
      });
      return reply.kind === "answer" ? reply.answer.outcomes.map(({ result }) => result) : [];
    };
    const created = [paper, book].map(
      (item, n) => ({ type: "item.create", item, values: {}, id: commandId(901 + n) }) as Command,
    );
    expect([
      ...decided(alice, ...created, add, rename),
      ...decided(bob, { ...tag, item: paper, id: commandId(962) } as Command),
      ...decided(alice, add),
    ]).toEqual(Array(6).fill("applied"));
    const renames = found.renamed.map(({ record, tags }, n) => ({
      type: "item.retag",
      item: record,
      tag: "ice",
      to: "rain",
      base: tags.get("ice")?.version ?? null,
      to_base: tags.get("rain")?.version ?? null,
      id: commandId(70 + n),
    })) as Command[];
    const outcomes = decided(alice, ...renames);
    const stored = (item: RecordId) =>
      ["ice", "snow", "rain"].filter(
        (name) => server.held(library, item, `tag:${name}`)?.value === "true",
      );
    expect({
      ...found,
      renamed: found.renamed.map(({ record }) => record),
      outcomes,
      stored: [stored(paper), stored(book)],
    }).toEqual({
      count: 1,
      listed: [paper],
      found: [paper],
      renamed: [paper],
      outcomes: ["applied"],
      stored: [["rain"], ["snow"]],
    });
  });

  test("shows the last title until the second copy is shown that the earlier build began, when the title goes again and is refused", () => {
    const db = openDb(restored(beforeHeld), project);
    const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
    const title = () => {
      const question = { ask: "record", library, record: recordId(1) } as const;
      const shown = db.look((look) => answer(look, question, new Map(), around));
      const cell = (shown?.cells as Record<string, { value?: unknown }> | undefined)?.["title"];
      return cell?.value;
    };
    const before = title();
    const [, group] = sent(db);
    expect([before, title(), group?.includes(commandId(23))]).toEqual(["Again", "Again", true]);
    const local = 2 as LocalLibrary;
    db.change((tx) => hear(tx, local, 2 as EpochRank, [{ id: commandId(23), result: "conflict" }]));
    expect(title()).toBe("Again");
    const page = { epoch: epochs[1], after: 2, through: 9, head: 9, changes: [] };
    db.change((tx) => takePages(tx, local, [page as unknown as Page]));
    expect(title()).toBe("A paper");
  });

  describe("whose second copy of a restore still loads", () => {
    const library = "7b1d5f3a-0c2e-4d6f-9a8b-000000000004" as LibraryId;
    const item = recordId(11);
    const local = 6 as LocalLibrary;
    const loading = (...edits: [command: object, cell: string, value: unknown][]) => {
      const blob = (uid: string) => `X'${uid.replaceAll("-", "")}'`;
      const driver = restored(beforeHeld);
      driver.exec(`
        insert into library values(6, ${blob(library)}, 'group', ${blob(library)}, 'open', 'owner', 1, 1, 1, 9, 0, null);
        insert into record values(31, 6, ${blob(item)}, 'item');
        insert into copy values(10, 6, 1, 1, 0, 13, 13, 0, 0), (11, 6, 2, 1, 0, 0, 9, 0, 1);
        update library set shown = 10 where id = 6;
        insert into cell values(10, 31, 'purged', 'false', ${blob(commandId(940))}, 1, 1, null),
          (10, 31, 'title', '"Theirs"', ${blob(commandId(940))}, 1, 1, null),
          (10, 31, 'tag:ice', 'true', ${blob(commandId(945))}, 2, 1, null);`);
      for (const [n, [command, cell, value]] of edits.entries()) {
        const id = commandId(50 + n);
        const text = JSON.stringify({ ...command, item, id });
        driver.exec(`
          insert into edit(id, library, time, command, record, cell, state)
          values(${blob(id)}, 6, 1797674460072, '${text}', 31, '${cell}', 'waiting');
          insert into write select seq, 31, '${cell}', '${JSON.stringify(value)}' from edit where id = ${blob(id)};`);
      }
      return driver;
    };
    const shownOf = (db: Db) => {
      const question = { ask: "record", library, record: item } as const;
      const shown = db.look((look) => answer(look, question, new Map(), around));
      const title = (shown?.cells as Record<string, { value?: unknown }> | undefined)?.["title"];
      const ice = shown?.tags.get("ice") as { base?: { version: string } } | undefined;
      return { title: title?.value, ice: ice?.base?.version };
    };
    const base = commandId(940);
    const title = { type: "item.set", field: "title", value: "Mine", base };
    const ice = { type: "item.tag", tag: "ice", present: true, base: null };

    test("shows the last title until that copy is shown, also when the title waited at the update and no edit goes again", () => {
      const db = openDb(loading([title, "title", "Mine"]), project);
      sent(db);
      const refused = [{ id: commandId(50), result: "conflict" }] as const;
      db.change((tx) => hear(tx, local, 2 as EpochRank, refused));
      expect(shownOf(db).title).toBe("Mine");
      const page = { epoch: epochs[1], after: 0, through: 9, head: 9, changes: [] };
      db.change((tx) => takePages(tx, local, [page as unknown as Page]));
      expect(shownOf(db).title).toBeUndefined();
    });

    test("names the version of the last answer on a tag that another user had added first", () => {
      const driver = loading([ice, "tag:ice", true]);
      driver.exec(`
        update edit set state = 'applied', sent = 1, epoch = 1, number = 2,
          version = X'${commandId(945).replaceAll("-", "")}' where library = 6;`);
      const db = openDb(driver, project);
      const again = sent(db).at(-1);
      expect([again, shownOf(db).ice]).toEqual([[commandId(50)], commandId(945)]);
      const number = 3 as ChangeNumber;
      const outcome = { id: commandId(50), result: "applied", number, version: commandId(946) };
      db.change((tx) => hear(tx, local, 2 as EpochRank, [outcome as Outcome]));
      expect(shownOf(db).ice).toBe(commandId(946));
    });
  });

  test("answers a list and a search from the copies that it kept, and counts an edit that waits", () => {
    const db = openDb(restored(beforeHeld), project);
    const [all, book] = searched(db, "book");
    expect(all?.rows.map(({ title }) => title)).toEqual(["A book", "A paper"]);
    expect(book?.rows.map(({ title }) => title)).toEqual(["A book"]);
    expect(countsWritten(db)).toBe(true);
  });

  test("is the earlier copy or the new one after a kill at any statement, with its copies", () => {
    killedAtEach(() => restored(beforeHeld));
  });
});
