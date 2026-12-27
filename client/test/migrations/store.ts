import type {
  AccessToken,
  ChangeNumber,
  GroupId,
  Libraries,
  LibraryId,
  Page,
  RecordId,
  RefreshToken,
  Timestamp,
  UserId,
} from "../../src/api/generated.ts";
import type { Base, Draft, Drafted, Many, Seen } from "../../src/core/command.ts";
import { learnLibraries, takePages } from "../../src/core/copy.ts";
import { openDb, type Row } from "../../src/core/db.ts";
import {
  bytes,
  type EpochRank,
  type LocalLibrary,
  localLibrary,
  localRecord,
} from "../../src/core/ids.ts";
import {
  add,
  batch,
  hear,
  meetServer,
  putAside,
  readyAside,
  serverBuild,
} from "../../src/core/log.ts";
import { VERSION } from "../../src/core/schema.ts";
import { keepSession } from "../../src/core/session.ts";
import type { DeviceMs, ServerMs } from "../../src/core/time.ts";
import { project } from "../../src/core/view.ts";
import { type TestDriver, testDriver } from "../driver.ts";
import { commandId, epochs, groupId, homeId, known, recordId } from "../rows.ts";

const alice = "e2f4a6b8-1c3d-4e5f-8a9b-0c1d2e3f4a5b" as UserId;
const [hiddenId, haltedId, lostId] = [1, 2, 3].map(
  (n) => `7b1d5f3a-0c2e-4d6f-9a8b-00000000000${n}` as LibraryId,
) as [LibraryId, LibraryId, LibraryId];
const now = Number.parseInt(commandId(1).replace("-", "").slice(0, 12), 16) as ServerMs;
const device = (now + 5000) as DeviceMs;
const DAY = 86_400_000;

const [paper, book, gone, note, pdf, picture] = [1, 2, 3, 4, 5, 6].map(recordId) as [
  RecordId,
  RecordId,
  RecordId,
  RecordId,
  RecordId,
  RecordId,
];
const on = (n: number | null) => ({ version: n && commandId(n) }) as unknown as Base;
const title = (value: string, base: Base, item = paper): Draft => ({
  type: "item.set",
  item,
  field: "title",
  value,
  base,
});
const date = (value: string, base: Base, item = paper): Draft => ({
  type: "item.set",
  item,
  field: "date",
  value,
  base,
});
const tag = (name: string, base: Base): Draft => ({
  type: "item.tag",
  item: paper,
  tag: name,
  present: true,
  base,
});

const unlinked: Record<`link:${string}`, boolean> = { [`link:${gone}`]: false };

const listed = (epoch = epochs[0], without: readonly LibraryId[] = []): Libraries => ({
  build: "0123456789abcdef",
  epoch,
  account: alice,
  libraries: [homeId, groupId, hiddenId, haltedId, lostId]
    .filter((id) => !without.includes(id))
    .map((id) => ({
      id,
      kind: id === homeId ? "personal" : "group",
      group: id === homeId ? null : (id as string as GroupId),
      role: "owner",
      head: 9 as ChangeNumber,
      write: true,
      files: true,
      write_files: true,
    })),
});

const page = (epoch = epochs[0], through = 9): Page => ({
  epoch,
  after: 0 as ChangeNumber,
  through: through as ChangeNumber,
  head: 9 as ChangeNumber,
  changes: [
    {
      number: 1 as ChangeNumber,
      command: commandId(901),
      account: alice,
      time: "2027-01-15T08:00:00Z" as Timestamp,
      record: paper,
      kind: "item",
      cells: { purged: false, title: "A paper", type: "article", "tag:to read": true },
    },
    {
      number: 2 as ChangeNumber,
      command: commandId(902),
      account: alice,
      time: "2027-01-15T08:00:00Z" as Timestamp,
      record: book,
      kind: "item",
      cells: { purged: false, title: "A book", ...unlinked },
    },
    {
      number: 3 as ChangeNumber,
      command: commandId(903),
      account: alice,
      time: "2027-01-15T08:00:00Z" as Timestamp,
      record: note,
      kind: "note",
      cells: { purged: false, parent: paper },
      large: ["text"],
    },
    {
      number: 4 as ChangeNumber,
      command: commandId(904),
      account: alice,
      time: "2027-01-15T08:00:00Z" as Timestamp,
      record: gone,
      kind: "item",
      cells: { purged: true },
    },
  ],
});

function filled(): TestDriver {
  const driver = testDriver();
  const db = openDb(driver, project);
  const local = (id: LibraryId) => known(db.look((look) => localLibrary(look, id))) as LocalLibrary;

  db.change((tx) => {
    tx.run("update meta set value = '0123456789abcdef0123456789abcdef' where key = 'life'");
    tx.run("insert into meta values('term', 3), ('build', 'the build that made this')");
    keepSession(tx, {
      state: "live",
      access: `xoa${"0".repeat(64)}` as AccessToken,
      refresh: `xor${"0".repeat(64)}` as RefreshToken,
      until: (now + 600_000) as DeviceMs,
    });
    learnLibraries(tx, listed());
    meetServer(tx, listed().build);
  });
  const [home, group, hidden, halted, lost] = [homeId, groupId, hiddenId, haltedId, lostId].map(
    local,
  ) as [LocalLibrary, LocalLibrary, LocalLibrary, LocalLibrary, LocalLibrary];
  const save = (library: LocalLibrary, ...drafts: Many<[number, Draft]>) =>
    db.change((tx) =>
      add(
        tx,
        library,
        drafts.map(([n, draft]): Drafted => ({ ...draft, id: commandId(n) })) as Many<Drafted>,
        [],
      ),
    );
  const send = (library: LocalLibrary) =>
    db.change((tx) => batch(tx, library, { mode: "together", fails: 0 }, now));
  const heard = (library: LocalLibrary, ...outcomes: Parameters<typeof hear>[3][number][]) =>
    db.change((tx) => hear(tx, library, 1 as EpochRank, outcomes));

  db.change((tx) => {
    for (const library of [home, group, hidden, halted, lost]) {
      takePages(tx, library, [page()]);
    }
  });

  save(home, [1, title("Applied", on(901))], [2, tag("equal", on(null))]);
  save(home, [3, date("2019", on(null))], [4, date("2020", on(3))], [5, date("1999", on(null))]);
  save(home, [6, title("A conflict", on(902), book)], [7, tag("denied", on(null))]);
  save(home, [8, { type: "note.set_text", note, text: "<p>Refused</p>", base: on(903) }]);
  save(home, [9, title("Expired", on(null), gone)], [10, tag("early", on(null))]);
  save(home, [11, tag("given up", on(null))], [12, tag("too large", on(null))]);
  send(home);
  heard(
    home,
    { id: commandId(1), result: "applied", number: 10 as ChangeNumber, version: commandId(1) },
    { id: commandId(2), result: "applied", number: 3 as ChangeNumber, version: commandId(903) },
    { id: commandId(6), result: "conflict" },
    { id: commandId(7), result: "denied" },
    { id: commandId(8), result: "invalid", rule: "value" },
    { id: commandId(9), result: "expired" },
    { id: commandId(10), result: "early" },
    { id: commandId(11), result: "conflict" },
  );
  db.change((tx) => {
    putAside(tx, commandId(12), "413", now, serverBuild(tx));
    tx.run(
      "update edit set state = 'dismissed', command = null where id = ?",
      bytes(commandId(11)),
    );
    tx.run(
      "delete from write where edit = (select seq from edit where id = ?)",
      bytes(commandId(11)),
    );
  });

  save(group, [20, { type: "item.create", item: picture, values: { title: "Put aside" } }]);
  save(group, [21, title("Behind it", on(20), picture)]);
  db.change((tx) => putAside(tx, commandId(20), "500", now, serverBuild(tx)));
  save(group, [22, title("Proves its base", on(901))]);
  send(group);
  save(group, [23, title("Again", on(22))]);
  send(group);
  heard(group, {
    id: commandId(23),
    result: "applied",
    number: 12 as ChangeNumber,
    version: commandId(23),
  });
  save(group, [24, tag("broken", on(null))], [25, date("2021", on(null))]);
  db.change((tx) => putAside(tx, commandId(24), "400", now, serverBuild(tx)));
  save(group, [26, tag("sent", on(null))]);
  send(group);
  save(group, [
    27,
    { type: "record.purge", record: book, seen: [["title", commandId(902)]] as unknown as Seen },
  ]);

  save(hidden, [30, title("In a hidden library", on(901))]);
  save(halted, [31, title("In a halted library", on(901))]);
  save(lost, [32, title("In a lost library", on(901))]);

  db.change((tx) => {
    tx.run("update library set skew = -5000");
    learnLibraries(tx, listed(epochs[1], [lostId]));
    meetServer(tx, "fedcba9876543210");
    readyAside(tx, home, { server: now, device });
    putAside(tx, commandId(12), "413", now, serverBuild(tx));
    takePages(tx, home, [page(epochs[1])]);
    takePages(tx, group, [page(epochs[1], 2)]);
    tx.run("update library set state = 'hidden' where id = ?", hidden);
    tx.run("update library set state = 'halted' where id = ?", halted);
  });

  db.change((tx) => {
    const at = localRecord(tx, home, pdf, "attachment");
    const digest = (n: number) => new Uint8Array(32).fill(n);
    for (const n of [1, 2, 3, 4, 5]) {
      tx.run("insert into file values(?, ?)", digest(n), 1000 * n);
    }
    tx.run("insert into file_use values(?, ?, ?, 1, ?)", home, at, digest(5), now - DAY);
    const uploads = [
      ["waiting", null, null, null],
      ["commanded", bytes(commandId(1)), now, null],
      ["text", bytes(commandId(2)), now, null],
      ["stopped", null, null, "denied"],
      ["over", null, null, null],
    ] as const;
    for (const [n, [state, edit, first, cause]] of uploads.entries()) {
      tx.run(
        `insert into upload(uid, library, attachment, base, sha256, filename, content_type, kept, state, edit, first, cause)
         values(?, ?, ?, null, ?, ?, 'application/pdf', ?, ?, ?, ?, ?)`,
        ...[bytes(commandId(40 + n)), home, at, state === "over" ? null : digest(n + 1)],
        ...[`${state}.pdf`, state === "commanded" ? device : null, state, edit, first, cause],
      );
    }
    tx.run(
      `insert into upload(uid, library, attachment, sha256, filename, content_type, state, ticket)
       values(?, ?, ?, ?, 'posting.pdf', 'application/pdf', 'posting', ?)`,
      ...[bytes(commandId(45)), group, localRecord(tx, group, pdf, "attachment"), digest(1)],
      new Uint8Array(16).fill(7),
    );
  });
  return driver;
}

function dump(driver: TestDriver): string {
  const all = <R extends Row>(sql: string) => driver.prepare(sql).all([]) as R[];
  const made = all<{ type: string; name: string; sql: string; quoted: string }>(
    `select type, name, sql, quote(sql) as quoted from sqlite_schema
     where sql is not null and name not like 'sqlite_%' order by rowid`,
  );
  const isVirtual = ({ sql }: { sql: string }) => sql.startsWith("CREATE VIRTUAL TABLE");
  const virtual = made.filter(isVirtual);
  const tables = made.filter((one) => one.type === "table" && !isVirtual(one));
  const rows = tables.flatMap(({ name }) => {
    const columns = all<{ name: string }>(`select name from pragma_table_info('${name}')`);
    const values = columns.map((column) => `quote("${column.name}")`).join(" || ', ' || ");
    return all<{ row: string }>(`select ${values} as row from ${name}`).map(
      ({ row }) => `insert into ${name} values(${row});`,
    );
  });
  const others = made.filter(({ type }) => type !== "table");
  return [
    "pragma foreign_keys = off;",
    "pragma writable_schema = on;",
    ...virtual.map(
      ({ name, quoted }) =>
        `insert into sqlite_schema values('table', '${name}', '${name}', 0, ${quoted});`,
    ),
    ...tables.map(({ sql }) => `${sql};`),
    ...rows,
    ...others.map(({ sql }) => `${sql};`),
    "pragma writable_schema = reset;",
    `pragma user_version = ${VERSION};`,
    "",
  ].join("\n");
}

console.log(dump(filled()).trimEnd());
