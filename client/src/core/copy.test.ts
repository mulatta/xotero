import { describe, expect, test } from "vitest";
import { Killed, type TestDriver, testDriver } from "../../test/driver.ts";
import {
  commandId,
  copy as addCopy,
  epochs,
  group,
  groupId,
  homeId,
  known,
  library,
  record,
  recordId,
  step,
  tokens,
} from "../../test/rows.ts";
import type {
  ChangeNumber,
  CommandId,
  Entry,
  Epoch,
  GroupId,
  Libraries,
  Library,
  Page,
  RecordId,
  Timestamp,
  UserId,
} from "../api/generated.ts";
import type { Json, Many } from "./command.ts";
import {
  begin,
  creation,
  holdCreation,
  keepTexts,
  learnLibraries,
  missingText,
  READS,
  sweep,
  syncing,
  takePages,
  takeText,
} from "./copy.ts";
import { type Db, openDb, type Tx } from "./db.ts";
import {
  bytes,
  type CopyId,
  hex,
  type LocalLibrary,
  type LocalRecord,
  localLibrary,
  localRecord,
  rankOf,
  type Seq,
} from "./ids.ts";
import { SPAN, project } from "./view.ts";

const [first, second] = epochs;
const account = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const build = "0123456789abcdef";
const born = "2026-12-19T10:00:01.482Z" as Timestamp;

type Values = { readonly [name: string]: Json };

interface Kept {
  readonly record: RecordId;
  readonly kind: string;
  readonly name: string;
  readonly value: Json;
  readonly command: CommandId;
  readonly number: number;
}

function feed(epoch: Epoch = first) {
  const cells = new Map<string, Kept>();
  let head = 0;
  return {
    epoch,
    cells,
    get head() {
      return head as ChangeNumber;
    },
    write(n: number, values: Values, { kind = "item", command = commandId(1000 + head) } = {}) {
      head += 1;
      const at = kind === "library" ? (homeId as string as RecordId) : recordId(n);
      if (values["purged"] === true) {
        for (const [key, cell] of cells) {
          if (cell.record === at) {
            cells.delete(key);
          }
        }
      }
      for (const [name, value] of Object.entries(values)) {
        cells.delete(`${at} ${name}`);
        cells.set(`${at} ${name}`, { record: at, kind, name, value, command, number: head });
      }
      return command;
    },
    page(after: number, entries = 1000): Page {
      const numbers = Map.groupBy(
        [...cells.values()].filter(({ number }) => number > after),
        ({ number }) => number,
      );
      const taken = [...numbers].slice(0, entries);
      const changes = taken.map(([number, [cell, ...others]]) => {
        const { record, kind, command } = known(cell);
        const all = [known(cell), ...others];
        const large = all.filter(({ value }) => String(value).startsWith("large"));
        const small = all.filter((one) => !large.includes(one));
        return {
          number,
          command,
          account,
          record,
          kind,
          cells: Object.fromEntries(small.map(({ name, value }) => [name, value])),
          ...(small.some(({ name }) => name === "purged") && { time: born }),
          ...(large.length > 0 && { large: large.map(({ name }) => name) }),
        } as unknown as Entry;
      });
      const through = taken.length < numbers.size ? known(taken.at(-1))[0] : head;
      return { epoch, after, through, head, changes } as Page;
    },
  };
}
type Feed = ReturnType<typeof feed>;

interface Home {
  readonly driver: TestDriver;
  readonly db: Db;
  readonly home: LocalLibrary;
}

function opened(epoch: Epoch = first): Home {
  const driver = testDriver();
  const db = openDb(driver, project);
  const home = db.change((tx) => {
    const home = library(tx);
    begin(tx, home, rankOf(tx, epoch));
    return home;
  }).value;
  return { driver, db, home };
}

const now = ({ db, home }: Home) => known(db.look((look) => syncing(look, home)) ?? undefined);
const take = ({ db, home }: Home, ...pages: Many<Page>) =>
  db.change((tx) => takePages(tx, home, pages));

function follow(at: Home, server: Feed, entries = 1000): void {
  do {
    expect(take(at, server.page(now(at).cursor, entries)).value).toBe("taken");
  } while (now(at).cursor < server.head);
}

function own(
  tx: Tx,
  home: LocalLibrary,
  n: number,
  at: LocalRecord,
  values: Values,
  command: Values = {},
): Seq {
  const names = Object.keys(values);
  tx.run(
    "insert into edit(id, library, time, command, record, cell, state) values(?, ?, 1000, ?, ?, ?, 'waiting')",
    bytes(commandId(n)),
    home,
    JSON.stringify(command),
    at,
    names.length === 1 ? (names[0] ?? null) : null,
  );
  const { seq } = known(tx.one<{ seq: Seq }>("select max(seq) as seq from edit"));
  for (const name of names) {
    tx.run("insert into write values(?, ?, ?, ?)", seq, at, name, JSON.stringify(values[name]));
  }
  tx.touch(at);
  return seq;
}

function applied(tx: Tx, seq: Seq, number: number | null): void {
  tx.run(
    "update edit set state = 'applied', epoch = (select max(rank) from epoch), number = ?, version = id where seq = ?",
    number,
    seq,
  );
  tx.touch(
    known(tx.one<{ record: LocalRecord }>("select record from edit where seq = ?", seq)).record,
  );
}

const states = (db: Db) =>
  db.look((look) =>
    look
      .all<{ state: string; number: number | null; text: number }>(
        "select state, number, command is not null as text from edit order by seq",
      )
      .map(({ state, number, text }) => [state, number, text === 1]),
  );
const shownTitles = (db: Db) =>
  db.look((look) =>
    look
      .all<{ title: string }>(
        "select title from entry join library on shown = copy where listed = 1 order by record",
      )
      .map(({ title }) => title),
  );
const stored = (db: Db, copy: CopyId) =>
  db.look((look) =>
    look
      .all<{ uid: Uint8Array; kind: string; name: string; value: string; version: Uint8Array }>(
        `select r.uid, r.kind, c.name, c.value, c.version, c.number from cell c join record r on r.id = c.record
         where c.copy = ? order by c.number, c.name`,
        copy,
      )
      .map(({ uid, version, ...row }) => ({ ...row, record: hex(uid), version: hex(version) })),
  );
const lists = (db: Db, copy: CopyId): unknown[][] =>
  db.look((look) => [
    ...["entry", "member"].map((table) =>
      look.all(`select * from ${table} where copy = ? order by record, 2, 3`, copy),
    ),
    tokens(look, copy),
  ]);
const row = (db: Db, sql: string) => db.look((look) => look.one<Record<string, unknown>>(sql));

describe("a page", () => {
  test("stores each cell as the server sent it", () => {
    const at = opened();
    const values: Values = {
      purged: false,
      trashed: true,
      title: 'a "quoted" \\ line\nwith \u0001, \u2028 and 한국어 🦆',
      creators: [{ role: "author", family: "Kim", given: "A." }],
      'tag:it\'s "odd" \\ [x].$': true,
      "tag:": false,
    };
    const server = feed();
    at.db.change((tx) => localRecord(tx, at.home, recordId(1)));
    server.write(1, values, { command: commandId(1) });
    const colors = { "color:old": null, "color:to read": "#ff0000" };
    server.write(1, colors, { kind: "library", command: commandId(2) });
    expect(take(at, server.page(0)).value).toBe("taken");
    const cells = stored(at.db, now(at).id);
    const [color, none, ...rest] = cells.toReversed();
    expect(none).toMatchObject({ name: "color:old", value: "null" });
    expect(Object.fromEntries(rest.map(({ name, value }) => [name, JSON.parse(value)]))).toEqual(
      values,
    );
    expect(color).toEqual({
      record: homeId.replaceAll("-", ""),
      kind: "library",
      name: "color:to read",
      value: '"#ff0000"',
      version: hex(bytes(commandId(2))),
      number: 2,
    });
    expect(
      at.db.look((look) =>
        look.all(
          "select name, time, uid from cell join account a on a.id = account where time is not null",
        ),
      ),
    ).toEqual([{ name: "purged", time: born, uid: bytes(account) }]);
    expect(shownTitles(at.db)).toEqual([values["title"]]);
    expect(now(at)).toMatchObject({ cursor: 2, goal: 2, epoch: first, shown: true });
    expect(row(at.db, "select head, unread from library join copy on copy.id = shown")).toEqual({
      head: 2,
      unread: 0,
    });
  });

  test("changes nothing when it is of another epoch, or does not begin at the cursor", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "One" });
    server.write(1, { title: "Two" });
    follow(at, server);
    const before = stored(at.db, now(at).id);
    server.write(1, { title: "Three" });
    const page = server.page(2);
    for (const wrong of [{ ...page, epoch: second }, server.page(0), server.page(1)]) {
      const { value, notice } = take(at, wrong);
      expect([value, notice.changes.size]).toEqual(["ignored", 0]);
    }
    expect(stored(at.db, now(at).id)).toEqual(before);
    expect(now(at).cursor).toBe(2);
    expect([take(at, page).value, take(at, page).value]).toEqual(["taken", "ignored"]);
    expect(shownTitles(at.db)).toEqual(["Three"]);
  });

  test("goes in whole or not at all when the owner is killed", { timeout: 60_000 }, () => {
    const server = feed();
    server.write(1, { purged: false, title: "One", "tag:a": true });
    server.write(2, { purged: false, title: "Two", "tag:a": true });
    const at = opened();
    take(at, server.page(0, 1));
    const seen: string[] = [];
    let { driver } = at;
    for (let statement = 0; seen.at(-1) !== "whole"; statement += 1) {
      const owner = openDb(driver, project);
      driver.killAfter(statement);
      try {
        owner.change((tx) => takePages(tx, at.home, [server.page(1)]));
      } catch (failure) {
        expect(failure).toBeInstanceOf(Killed);
      }
      driver = driver.reopen();
      const db = openDb(driver, project);
      const { id, cursor } = known(db.look((look) => syncing(look, at.home)) ?? undefined);
      const sizes = [...lists(db, id), stored(db, id)].map((rows) => rows.length);
      expect(sizes).toEqual(cursor === 2 ? [2, 2, 2, 6] : [1, 0, 1, 3]);
      seen.push(cursor === 2 ? "whole" : "nothing");
    }
    expect(seen.length).toBeGreaterThan(20);
  });

  test("may end at any number, and several go in with one change", () => {
    const server = feed();
    for (const n of [1, 2, 3]) {
      server.write(n, { purged: false, title: `Item ${n}`, "tag:a": true });
    }
    server.write(2, { title: "Changed", "tag:a": false });
    server.write(3, { purged: true });
    const whole = opened();
    follow(whole, server);
    const inParts = [1, 2, 3].map((entries) => {
      const at = opened();
      follow(at, server, entries);
      return at;
    });
    const together = opened();
    take(together, server.page(0, 1), server.page(1, 1), server.page(2));
    for (const { db } of [...inParts, together]) {
      const [id] = [row(db, "select shown from library")?.["shown"] as CopyId];
      expect(stored(db, id)).toEqual(stored(whole.db, now(whole).id));
      expect(lists(db, id)).toEqual(lists(whole.db, now(whole).id));
    }
    expect(shownTitles(whole.db)).toEqual(["Item 1", "Changed"]);
  });

  test("brings its changes to the lists of the shown copy, and names their records", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false });
    server.write(2, { purged: false, "tag:a": true });
    follow(at, server);
    expect(lists(at.db, now(at).id)[1]).toHaveLength(1);
    server.write(2, { title: "Changed", "tag:a": false });
    const { notice } = take(at, server.page(2));
    expect([...notice.changes]).toEqual([[homeId, [recordId(2)]]]);
    expect([shownTitles(at.db), lists(at.db, now(at).id)[1]]).toEqual([["", "Changed"], []]);
  });

  test("that purges a record takes its cells, its values and its memberships", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Theirs", "tag:a": true });
    server.write(2, { purged: false, title: "Other", "tag:a": true });
    follow(at, server);
    const item = at.db.change((tx) => {
      const item = record(tx, at.home);
      applied(tx, own(tx, at.home, 1, item, { "tag:b": true }), 90);
      own(tx, at.home, 2, item, { title: "Mine" });
      own(tx, at.home, 3, item, { "tag:c": true });
      return item;
    }).value;
    expect(lists(at.db, now(at).id)[1]).toHaveLength(4);
    server.write(1, { purged: true });
    take(at, server.page(2));
    expect(shownTitles(at.db)).toEqual(["Other"]);
    const [entry, member, search] = lists(at.db, now(at).id);
    expect([entry, member, search].map((rows) => rows?.length)).toEqual([1, 1, 1]);
    expect(
      at.db.look((look) => look.all("select name, value from cell where record = ?", item)),
    ).toEqual([{ name: "purged", value: "true" }]);
    expect(states(at.db)).toEqual([
      ["applied", 90, false],
      ["waiting", null, true],
      ["waiting", null, true],
    ]);
  });

  test("that purges a record with the records below it takes all of them at one number", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Theirs" });
    server.write(2, { purged: false, parent: recordId(1), text: "A note" }, { kind: "note" });
    server.write(3, { purged: false, title: "Other" });
    follow(at, server);
    at.db.change((tx) => own(tx, at.home, 5, record(tx, at.home), { purged: true }));
    const gone = (n: number, kind: string) => ({
      number: 4,
      command: commandId(5),
      account,
      record: recordId(n),
      kind,
      cells: { purged: true },
      time: born,
    });
    const changes = [gone(1, "item"), gone(2, "note")];
    const page = { epoch: server.epoch, after: 3, through: 4, head: 4, changes };
    expect(take(at, page as unknown as Page).value).toBe("taken");
    expect(shownTitles(at.db)).toEqual(["Other"]);
    const left = stored(at.db, now(at).id).map(({ kind, name, value }) => [kind, name, value]);
    expect(left.toSorted()).toEqual([
      ["item", "purged", "false"],
      ["item", "purged", "true"],
      ["item", "title", '"Other"'],
      ["note", "purged", "true"],
    ]);
    expect(states(at.db).map(([state, number]) => [state, number])).toEqual([["applied", 4]]);
  });

  test("proves the edits whose cells it holds", () => {
    const at = opened();
    const server = feed();
    const commands = ["waiting", "aside", "expired", "applied"].map((state, n) => {
      at.db.change((tx) => {
        const seq = own(tx, at.home, n + 1, record(tx, at.home, n + 1), { purged: false });
        if (state === "applied") {
          applied(tx, seq, null);
        } else {
          step(tx, seq, state as "waiting");
        }
      });
      return server.write(n + 1, { purged: false }, { command: commandId(n + 1) });
    });
    at.db.change((tx) => own(tx, at.home, 9, record(tx, at.home, 9), { purged: false }));
    expect(commands).toHaveLength(4);
    follow(at, server);
    expect(states(at.db)).toEqual([
      ["applied", 1, false],
      ["applied", 2, false],
      ["applied", 3, false],
      ["applied", 4, false],
      ["waiting", null, true],
    ]);
  });

  test("gives no number to an edit that was applied in another epoch", () => {
    const at = opened();
    at.db.change((tx) => {
      applied(tx, own(tx, at.home, 1, record(tx, at.home), { purged: false }), null);
      begin(tx, at.home, rankOf(tx, second));
    });
    const server = feed(second);
    server.write(1, { purged: false }, { command: commandId(1) });
    follow(at, server);
    expect(states(at.db)).toEqual([["applied", null, false]]);
  });

  test("leaves the other first values of a creation on the screen until they come", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Old" });
    follow(at, server);
    at.db.change((tx) => {
      const item = record(tx, at.home, 2);
      applied(tx, own(tx, at.home, 1, item, { purged: false, title: "First", type: "book" }), null);
      applied(tx, own(tx, at.home, 2, item, { title: "Next" }), 3);
    });
    server.write(2, { purged: false, title: "First", type: "book" }, { command: commandId(1) });
    server.write(2, { title: "Next" }, { command: commandId(2) });
    const seen = () => row(at.db, "select title, type from entry where type is not null");
    expect(seen()).toEqual({ title: "Next", type: "book" });
    take(at, server.page(1, 1));
    expect(seen()).toEqual({ title: "Next", type: "book" });
    take(at, server.page(2));
    expect(seen()).toEqual({ title: "Next", type: "book" });
    expect(states(at.db)).toEqual([
      ["applied", 2, false],
      ["applied", 3, false],
    ]);
  });

  test("that leaves out a cell which changed again keeps the applied value on the screen", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Old" });
    follow(at, server);
    at.db.change((tx) =>
      applied(tx, own(tx, at.home, 1, record(tx, at.home), { title: "Mine" }), 2),
    );
    server.write(1, { title: "Mine" }, { command: commandId(1) });
    server.write(2, { purged: false, title: "Other" });
    server.write(1, { title: "Later" });
    take(at, server.page(1, 1));
    at.db.change((tx) => own(tx, at.home, 2, record(tx, at.home), { date: "2026" }));
    expect([now(at).cursor, shownTitles(at.db)]).toEqual([3, ["Mine", "Other"]]);
    take(at, server.page(3));
    expect(shownTitles(at.db)).toEqual(["Later", "Other"]);
  });

  test("behind its own start stops the library, and an overtaken list does not", () => {
    const at = opened();
    const server = feed();
    for (let n = 1; n <= 90; n += 1) {
      server.write(n, { purged: false });
    }
    follow(at, server);
    const listed = (head: number): Libraries => ({
      build,
      epoch: first,
      account,
      libraries: [home(head)],
    });
    at.db.change((tx) => learnLibraries(tx, listed(60)));
    expect(take(at, server.page(90)).value).toBe("taken");
    expect(row(at.db, "select state, head from library")).toEqual({ state: "open", head: 90 });
    const behind = { ...server.page(90), through: 60, head: 60 } as Page;
    const { value, notice } = take(at, behind);
    expect([value, notice.state]).toEqual(["halted", true]);
    expect(now(at).cursor).toBe(90);
    at.db.change((tx) => learnLibraries(tx, listed(95)));
    expect(row(at.db, "select state from library")).toEqual({ state: "halted" });
    at.db.change((tx) => learnLibraries(tx, { ...listed(60), epoch: second }));
    expect(row(at.db, "select state from library")).toEqual({ state: "open" });
  });
});

const home = (head: number, rest: Partial<Library> = {}): Library => ({
  id: homeId,
  kind: "personal",
  group: null,
  role: "owner",
  head: head as ChangeNumber,
  write: true,
  files: true,
  write_files: true,
  ...rest,
});
const team = (head: number, rest: Partial<Library> = {}): Library => ({
  ...home(head),
  id: groupId,
  kind: "group",
  group: "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
  ...rest,
});

describe("the text of a large note", () => {
  const large = (server: Feed, value: string, command?: CommandId) =>
    server.write(
      1,
      { purged: false, text: value },
      { kind: "note", ...(command !== undefined && { command }) },
    );
  const missing = ({ db, home }: Home) => db.look((look) => missingText(look, home));
  const text = ({ db }: Home) =>
    row(db, "select value from cell where name = 'text' order by copy desc")?.["value"];
  const answer = (version: CommandId, epoch: Epoch = first) => ({
    epoch,
    version,
    number: 1 as ChangeNumber,
    text: '<p>A "long" text</p>',
  });

  test("is asked for, and stored for the version that the copy holds", () => {
    const at = opened();
    const server = feed();
    const old = large(server, "large one");
    follow(at, server);
    expect(missing(at)).toEqual({ note: recordId(1), version: old });
    const version = large(server, "large two");
    take(at, server.page(1));
    const give = (given: ReturnType<typeof answer>) =>
      at.db.change((tx) => takeText(tx, at.home, recordId(1), given));
    expect([give(answer(old)).value, give(answer(version, second)).value]).toEqual([false, false]);
    expect(text(at)).toBeNull();
    const { value, notice } = give(answer(version));
    expect([value, [...notice.changes.values()]]).toEqual([true, [[recordId(1)]]]);
    expect(JSON.parse(String(text(at)))).toBe('<p>A "long" text</p>');
    expect([missing(at), shownTitles(at.db)]).toEqual([null, ['A "long" text']]);
    const next = large(server, "large three");
    take(at, server.page(2));
    expect(missing(at)).toEqual({ note: recordId(1), version: next });
  });

  test("tells the libraries when it was the last one", () => {
    const at = opened();
    const server = feed();
    const versions = [1, 2].map((n) =>
      server.write(n, { purged: false, text: `large ${n}` }, { kind: "note" }),
    ) as [CommandId, CommandId];
    follow(at, server);
    const tells = versions.map(
      (version, n) =>
        at.db.change((tx) => takeText(tx, at.home, recordId(n + 1), answer(version))).notice.state,
    );
    expect(tells).toEqual([false, true]);
  });

  test("is not stored after the purge of the note", () => {
    const at = opened();
    const server = feed();
    const version = large(server, "large one");
    follow(at, server);
    server.write(1, { purged: true }, { kind: "note" });
    take(at, server.page(1));
    expect(missing(at)).toBeNull();
    const given = at.db.change((tx) => takeText(tx, at.home, recordId(1), answer(version)));
    expect(given.value).toBe(false);
    expect(stored(at.db, now(at).id)).toHaveLength(1);
  });

  test("comes from the own edit that wrote it", () => {
    const at = opened();
    const server = feed();
    at.db.change((tx) => {
      const note = record(tx, at.home, 1, "note");
      own(tx, at.home, 1, note, { purged: false, text: "large and mine" });
    });
    large(server, "large and mine", commandId(1));
    follow(at, server);
    expect([missing(at), text(at)]).toEqual([null, '"large and mine"']);
    expect(states(at.db)).toEqual([["applied", 1, false]]);
  });

  test("of an own edit goes once the text that follows it is there", () => {
    const at = opened();
    const server = feed();
    follow(at, server);
    at.db.change((tx) => {
      const note = record(tx, at.home, 1, "note");
      applied(tx, own(tx, at.home, 1, note, { purged: false, text: "large and mine" }), 1);
    });
    server.write(1, { purged: false }, { kind: "note", command: commandId(1) });
    const version = server.write(1, { text: "large one" }, { kind: "note" });
    follow(at, server);
    expect(states(at.db)).toEqual([["applied", 1, true]]);
    at.db.change((tx) => takeText(tx, at.home, recordId(1), answer(version)));
    expect(states(at.db)).toEqual([["applied", 1, false]]);
  });

  test("comes from the older copy when that has the same version", () => {
    const at = opened();
    const server = feed();
    const version = large(server, "large one");
    follow(at, server);
    at.db.change((tx) => {
      takeText(tx, at.home, recordId(1), answer(version));
      begin(tx, at.home, rankOf(tx, second));
    });
    const restored = feed(second);
    large(restored, "large one", version);
    follow(at, restored);
    expect([missing(at), JSON.parse(String(text(at)))]).toEqual([null, '<p>A "long" text</p>']);
  });
});

describe("a copy is shown", () => {
  test("once it holds the head of its first page, and an empty library after one page", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "One" });
    server.write(2, { purged: false, title: "Two" });
    expect(take(at, server.page(0, 1)).notice.changes.size).toBe(0);
    expect(now(at)).toMatchObject({ shown: false, goal: 2, cursor: 1, bulk: true });
    server.write(3, { purged: false, title: "Three" });
    const { notice } = take(at, server.page(1, 1));
    expect([...notice.changes]).toEqual([[homeId, "all"]]);
    expect(now(at)).toMatchObject({ shown: true, goal: 2, cursor: 2, bulk: false });
    expect(shownTitles(at.db)).toEqual(["One", "Two"]);
    const empty = opened();
    take(empty, feed().page(0));
    expect(now(empty)).toMatchObject({ shown: true, goal: 0 });
  });

  test("beside an older one only when it lacks nothing that the older one shows", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false });
    server.write(1, { title: "Theirs" });
    server.write(2, { purged: false, title: "Other" });
    follow(at, server);
    at.db.change((tx) => begin(tx, at.home, rankOf(tx, first)));
    take(at, server.page(0, 1));
    server.write(1, { title: "Theirs again" });
    const seen = [];
    while (!now(at).shown) {
      take(at, server.page(now(at).cursor, 1));
      seen.push(shownTitles(at.db));
    }
    expect(seen).toEqual([
      ["Theirs", "Other"],
      ["Theirs again", "Other"],
    ]);
  });

  test("beside an older one and not at the end of a page from before it began", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Theirs" });
    const late = server.page(0);
    server.write(2, { purged: false, title: "Other" });
    follow(at, server);
    at.db.change((tx) => begin(tx, at.home, rankOf(tx, first)));
    take(at, late);
    expect(now(at)).toMatchObject({ cursor: 1, shown: false });
    expect(shownTitles(at.db)).toEqual(["Theirs", "Other"]);
    take(at, server.page(1));
    expect(now(at)).toMatchObject({ cursor: 2, shown: true });
    expect(shownTitles(at.db)).toEqual(["Theirs", "Other"]);
  });

  test("beside an older one and not below the head of an earlier page", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Theirs" });
    server.write(2, { purged: false, title: "Other" });
    const late = server.page(1);
    follow(at, server);
    at.db.change((tx) => begin(tx, at.home, rankOf(tx, first)));
    server.write(1, { title: "Theirs again" });
    take(at, server.page(0, 1));
    take(at, late);
    expect(shownTitles(at.db)).toEqual(["Theirs", "Other"]);
    expect(now(at)).toMatchObject({ cursor: 2, shown: false });
    take(at, server.page(2));
    expect(now(at)).toMatchObject({ cursor: 3, shown: true });
    expect(shownTitles(at.db)).toEqual(["Theirs again", "Other"]);
  });

  test("with the applied values that a later page holds back", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Old", date: "2024" });
    follow(at, server);
    at.db.change((tx) => {
      begin(tx, at.home, rankOf(tx, first));
      applied(tx, own(tx, at.home, 1, record(tx, at.home), { title: "Mine" }), 2);
    });
    const page = server.page(0);
    server.write(1, { title: "Mine" }, { command: commandId(1) });
    server.write(1, { title: "Later" });
    expect(shownTitles(at.db)).toEqual(["Mine"]);
    take(at, page);
    expect([now(at).shown, shownTitles(at.db)]).toEqual([true, ["Mine"]]);
    take(at, server.page(1));
    expect(shownTitles(at.db)).toEqual(["Later"]);
  });

  test("after a restore, while the older one takes the edits of the user", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Before" });
    server.write(2, { purged: false, title: "Lost by the restore" });
    follow(at, server);
    const restored = feed(second);
    restored.write(1, { purged: false, title: "Before" });
    restored.write(3, { purged: false, title: "After" });
    at.db.change((tx) => {
      applied(tx, own(tx, at.home, 1, record(tx, at.home), { title: "Applied before" }), 9);
      learnLibraries(tx, { build, epoch: second, account, libraries: [home(restored.head)] });
    });
    expect(now(at)).toMatchObject({ epoch: second, cursor: 0, shown: false, bulk: false });
    take(at, restored.page(0, 1));
    at.db.change((tx) => {
      own(tx, at.home, 2, record(tx, at.home, 4), { purged: false, title: "New" });
    });
    expect(shownTitles(at.db)).toEqual(["Applied before", "Lost by the restore", "New"]);
    expect(take(at, server.page(2)).value).toBe("ignored");
    const { notice } = take(at, restored.page(1));
    expect([...notice.changes]).toEqual([[homeId, "all"]]);
    expect(shownTitles(at.db).toSorted()).toEqual(["After", "Before", "New"]);
    expect(states(at.db)).toEqual([
      ["applied", 9, false],
      ["waiting", null, true],
    ]);
  });

  test("after a restore, whatever number the edits of another library have reached", () => {
    const at = opened();
    follow(at, feed());
    at.db.change((tx) =>
      learnLibraries(tx, { build, epoch: second, account, libraries: [home(1), team(9)] }),
    );
    at.db.change((tx) => {
      const other = known(localLibrary(tx, groupId));
      applied(tx, own(tx, other, 1, record(tx, other), { title: "Elsewhere" }), 9);
    });
    const restored = feed(second);
    restored.write(1, { purged: false, title: "Here" });
    take(at, restored.page(0));
    expect(shownTitles(at.db)).toEqual(["Here"]);
  });

  test("with the records that waited to be created before it began", () => {
    const at = opened();
    const server = feed();
    follow(at, server);
    at.db.change((tx) => {
      own(tx, at.home, 1, record(tx, at.home), { purged: false, title: "New", "tag:a": true });
    });
    at.db.change((tx) => begin(tx, at.home, rankOf(tx, second)));
    follow(at, feed(second));
    expect([now(at).epoch, shownTitles(at.db)]).toEqual([second, ["New"]]);
    expect(lists(at.db, now(at).id)[1]).toHaveLength(1);
  });

  test("again from the start by a build that reads what an older one did not know", () => {
    const unknown: [string, Values][] = [
      ["item", { rating: "5" }],
      ["item", { "color:a": "#ff0000" }],
      ["item", { rating: "large" }],
      ["poster", { purged: false }],
    ];
    for (const [kind, cells] of unknown) {
      const at = opened();
      const server = feed();
      server.write(1, { purged: false, "collection:x": true, "link:x": true });
      follow(at, server);
      const listed: Libraries = { build, epoch: first, account, libraries: [home(1)] };
      const copies = () => row(at.db, "select count(*) as n, max(unread) as unread from copy");
      expect(copies()).toEqual({ n: 1, unread: 0 });
      server.write(kind === "item" ? 1 : 2, cells, { kind });
      take(at, server.page(1));
      expect(stored(at.db, now(at).id)).toHaveLength(4);
      at.db.change((tx) => learnLibraries(tx, listed));
      expect(copies()).toEqual({ n: 1, unread: 1 });
    }
    const at = opened();
    at.db.change((tx) => {
      tx.run(
        "insert into copy(library, epoch, reads, unread, bulk) values(?, 1, ?, 0, 0)",
        at.home,
        READS - 1,
      );
      learnLibraries(tx, { build, epoch: first, account, libraries: [home(1)] });
    });
    expect(row(at.db, "select count(*) as n from copy")).toEqual({ n: 2 });
    at.db.change((tx) => {
      tx.run("update copy set unread = 1");
      learnLibraries(tx, { build, epoch: first, account, libraries: [home(1)] });
      learnLibraries(tx, { build, epoch: first, account, libraries: [home(1)] });
    });
    expect(row(at.db, "select count(*) as n, max(reads) as reads from copy")).toEqual({
      n: 3,
      reads: READS,
    });
  });
});

describe("the list of libraries", () => {
  const learn = ({ db }: Home, ...libraries: Library[]) =>
    db.change((tx) => learnLibraries(tx, { build, epoch: first, account, libraries }));

  test("brings each library with its role, its rights and a copy, loaded in bulk while none is shown", () => {
    const db = openDb(testDriver(), project);
    const at = { db } as Home;
    expect(
      learn(at, home(3, { write: false }), team(0, { role: "admin", files: false })).notice.state,
    ).toBe(true);
    const libraries = () =>
      db.look((look) =>
        look.all(
          `select l.uid, l.kind, l.team, l.state, l.role, l.can_write, l.can_read_files, l.can_write_files, l.head, c.bulk
           from library l join copy c on c.library = l.id order by c.id`,
        ),
      );
    const expected = [
      {
        uid: bytes(homeId),
        kind: "personal",
        team: null,
        state: "open",
        role: "owner",
        can_write: 0,
        can_read_files: 1,
        can_write_files: 1,
        head: 3,
        bulk: 1,
      },
      {
        uid: bytes(groupId),
        kind: "group",
        team: bytes("b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24"),
        state: "open",
        role: "admin",
        can_write: 1,
        can_read_files: 0,
        can_write_files: 1,
        head: 0,
        bulk: 1,
      },
    ];
    expect(libraries()).toEqual(expected);
    learn(at, home(4), team(2, { role: "member", write: false, write_files: false }));
    expect(libraries()).toEqual([
      { ...expected[0], can_write: 1, head: 4 },
      {
        ...expected[1],
        role: "member",
        can_write: 0,
        can_read_files: 1,
        can_write_files: 0,
        head: 2,
      },
    ]);
  });

  test("ends the wait for the answer to a new group that it has, and for no other", () => {
    const at = opened();
    const kept = () => at.db.look((look) => creation(look));
    const [here, elsewhere] = [
      "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24" as GroupId,
      "c4d8e1f6-5a2b-4c97-8d30-1f6b9e7a2c54" as GroupId,
    ];
    at.db.change((tx) => holdCreation(tx, { group: elsewhere, name: "Lakes" }));
    learn(at, home(0), team(0));
    expect(kept()).toEqual({ group: elsewhere, name: "Lakes" });
    const { notice } = at.db.change((tx) => holdCreation(tx, { group: here, name: "Rivers" }));
    expect([kept(), notice.state]).toEqual([{ group: here, name: "Rivers" }, true]);
    learn(at, home(0));
    expect(kept()).toEqual({ group: here, name: "Rivers" });
    learn(at, home(0), team(0));
    expect(kept()).toBeNull();
  });

  test("loads a library beside a shown one page by page", () => {
    const at = opened();
    follow(at, feed());
    learn(at, home(0), team(0));
    expect(row(at.db, "select bulk from copy order by id desc")).toEqual({ bulk: 0 });
  });

  test("from before a restore changes nothing", () => {
    const at = opened();
    follow(at, feed());
    const other = "c3d81f6e-2a47-4b90-8e5d-1f7a6b0c9d32" as UserId;
    at.db.change((tx) =>
      learnLibraries(tx, { build, epoch: second, account: other, libraries: [home(0)] }),
    );
    const { notice } = learn(at, team(5));
    expect(notice.state).toBe(false);
    expect(row(at.db, "select count(*) as n, max(state) as state from library")).toEqual({
      n: 1,
      state: "open",
    });
    expect(row(at.db, "select value from meta where key = 'account'")).toEqual({
      value: bytes(other),
    });
    expect(now(at).epoch).toBe(second);
  });

  test("shows a hidden library that it names, and loses one that it does not name", () => {
    const hide = ({ db }: Home) => db.change((tx) => tx.run("update library set state = 'hidden'"));
    const state = ({ db }: Home) => row(db, "select state, shown from library");
    const at = opened();
    follow(at, feed());
    hide(at);
    learn(at, home(0));
    expect(state(at)).toEqual({ state: "open", shown: 1 });
    expect(row(at.db, "select count(*) as n from copy")).toEqual({ n: 1 });
    hide(at);
    const { notice } = learn(at);
    expect(state(at)).toEqual({ state: "lost", shown: null });
    expect([...notice.changes]).toEqual([[homeId, "all"]]);
    expect(at.db.look((look) => syncing(look, at.home))).toBeNull();
    expect(take(at, feed().page(0)).value).toBe("ignored");
    learn(at, home(0));
    expect(state(at)).toEqual({ state: "open", shown: null });
    expect(now(at)).toMatchObject({ cursor: 0, goal: null });
  });

  test("leaves of a lost library the texts that the server did not take, and no file", () => {
    const at = opened();
    const server = feed();
    server.write(1, { purged: false, title: "Theirs" });
    follow(at, server);
    const other = at.db.change((tx) => {
      const item = record(tx, at.home);
      applied(tx, own(tx, at.home, 1, item, { date: "2026" }), 90);
      own(tx, at.home, 2, item, { title: "Mine" });
      step(tx, own(tx, at.home, 3, item, { "tag:a": true }), "refused");
      const other = group(tx);
      tx.run("insert into file values(?, 5)", new Uint8Array(32));
      for (const home of [at.home, other]) {
        const attachment = record(tx, home, 5, "attachment");
        tx.run("insert into file_use values(?, ?, ?, 1, 0)", home, attachment, new Uint8Array(32));
      }
      return other;
    }).value;
    learn(at, team(0));
    expect(at.db.look((look) => look.all("select library from file_use"))).toEqual([
      { library: other },
    ]);
    expect(states(at.db)).toEqual([
      ["applied", 90, false],
      ["waiting", null, true],
      ["refused", null, true],
    ]);
    while (at.db.change((tx) => sweep(tx, 1)).value) {}
    expect(row(at.db, "select count(*) as n from cell")).toEqual({ n: 0 });
    learn(at, home(1), team(0));
    expect(now(at)).toMatchObject({ cursor: 0, shown: false });
    follow(at, server);
    expect(shownTitles(at.db)).toEqual(["Mine"]);
  });
});

describe("a dead copy", () => {
  test("goes in slices, and every other copy stays", () => {
    const at = opened();
    const server = feed();
    for (let n = 1; n <= 5; n += 1) {
      server.write(n, { purged: false, title: `Item ${n}`, "tag:a": true, "tag:b": true });
    }
    server.write(5, { purged: true });
    follow(at, server);
    const dead = at.db.change((tx) => {
      own(tx, at.home, 1, record(tx, at.home, 6), { purged: false, title: "New", "tag:a": true });
      const dead = addCopy(tx, at.home);
      begin(tx, at.home, rankOf(tx, first));
      return dead;
    }).value;
    const newest = now(at);
    expect(at.db.change((tx) => sweep(tx, 2)).value).toBe(false);
    expect(row(at.db, `select count(*) as n from copy where id = ${dead}`)).toEqual({ n: 0 });
    expect(shownTitles(at.db)).toHaveLength(5);
    follow(at, server);
    const kept = [stored(at.db, newest.id), ...lists(at.db, newest.id)];
    const cells = () => Number(row(at.db, "select count(*) as n from cell where copy = 1")?.["n"]);
    const left = [cells()];
    while (at.db.change((tx) => sweep(tx, 2)).value) {
      left.push(cells());
    }
    expect(left.slice(0, 4)).toEqual([17, 9, 1, 0]);
    expect(lists(at.db, 1 as CopyId)).toEqual([[], [], []]);
    expect([stored(at.db, newest.id), ...lists(at.db, newest.id)]).toEqual(kept);
    expect(at.db.look((look) => look.all("select id from copy"))).toEqual([{ id: newest.id }]);
  });
});

test("no statement reads more of a table than its work needs", () => {
  const at = opened();
  const server = feed();
  const version = server.write(1, { purged: false, text: "large one" }, { kind: "note" });
  server.write(2, { purged: false, title: "Two", "tag:a": true });
  const tag = { id: commandId(1), type: "item.tag", item: recordId(2), tag: "b", present: true };
  at.db.change((tx) =>
    own(tx, at.home, 1, record(tx, at.home, 2), { "tag:b": true }, { ...tag, base: null }),
  );
  server.write(2, { "tag:b": true }, { command: commandId(1) });
  follow(at, server);
  at.db.look((look) => missingText(look, at.home));
  const equal = {
    id: commandId(1),
    result: "applied",
    number: 1 as ChangeNumber,
    version,
  } as const;
  at.db.change((tx) => keepTexts(tx, at.home, [equal]));
  const given = { epoch: first, version, number: 1 as ChangeNumber, text: "One" };
  at.db.change((tx) => takeText(tx, at.home, recordId(1), given));
  at.db.change((tx) => learnLibraries(tx, { build, epoch: second, account, libraries: [home(0)] }));
  const restored = feed(second);
  restored.write(2, { purged: true });
  follow(at, restored);
  while (at.db.change((tx) => sweep(tx, 1)).value) {}
  const wide = [...at.driver.prepared].flatMap((sql) => {
    if (/^\s*(?:pragma|create)/.test(sql)) {
      return [];
    }
    const numbered = [...sql.matchAll(/\?(\d+)/g)].map(([, n]) => Number(n));
    const count = Math.max(...numbered, numbered.length > 0 ? 0 : sql.split("?").length - 1);
    return at.driver
      .prepare(`explain query plan ${sql}`)
      .all(Array.from({ length: count }, () => null))
      .map((line) => String(line["detail"]))
      .filter((line) =>
        /^SCAN (?!.*VIRTUAL|CONSTANT|(?:p|page|copy|library)$)|\(copy=\?\)$/.test(line),
      )
      .map((line) => `${sql.trim().split(/\s+/).slice(0, 4).join(" ")}: ${line}`);
  });
  expect(wide.toSorted()).toEqual([
    "delete from member where: SEARCH member USING PRIMARY KEY (copy=?)",
    "insert into edit(id, library,: SCAN edit",
    "insert into member select: SEARCH cell USING PRIMARY KEY (copy=?)",
    "insert into record(library, uid,: SCAN edit",
    "insert into record(library, uid,: SCAN file_use USING INDEX file_use_of",
    "insert into record(library, uid,: SCAN upload",
    "select e.seq, e.library, e.record,: SCAN l USING COVERING INDEX sqlite_autoindex_library_1",
    "select name, record from: SEARCH member USING PRIMARY KEY (copy=?)",
    "select r.uid, c.version from: SEARCH c USING INDEX cell_missing (copy=?)",
    "select record from cell: SEARCH cell USING PRIMARY KEY (copy=?)",
    "select record from cell: SEARCH entry USING PRIMARY KEY (copy=?)",
    "update entry set listed: SEARCH entry USING PRIMARY KEY (copy=?)",
  ]);
});

function chances(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

function fromNothing({ db, home }: Home, copy: CopyId): unknown[][] {
  let rows: unknown[][] = [];
  const undone = new Error("undone");
  try {
    db.change((tx) => {
      for (const table of ["entry", "member"]) {
        tx.run(`delete from ${table} where copy = ?`, copy);
      }
      tx.run(`delete from search where rowid / ${SPAN} = ?`, copy);
      const all = tx.all<{ id: LocalRecord }>("select id from record where library = ?", home);
      project(tx, new Set(all.map(({ id }) => id)));
      rows = [
        ...["entry", "member"].map((table) =>
          tx.all(`select * from ${table} where copy = ? order by record, 2, 3`, copy),
        ),
        tokens(tx, copy),
      ];
      throw undone;
    });
  } catch (failure) {
    if (failure !== undone) {
      throw failure;
    }
  }
  return rows;
}

describe("in any order of pages, edits, answers and reloads", () => {
  const texts = ["Ä river", "Zebra", "가나다", ""];

  test.each(Array.from({ length: 12 }, (_, seed) => seed))(
    "the lists are those of a projection from nothing, and the end is the server's (%i)",
    { timeout: 60_000 },
    (seed) => {
      const chance = chances(seed);
      const at = opened();
      const server = feed();
      const open: { seq: Seq; n: number; command: CommandId; values: Values; kind: string }[] = [];
      const late: (() => void)[] = [];
      let commands = 0;
      const kindOf = (n: number) => known(["item", "note", "item", "collection"][n % 4]);
      const values = (n: number): Values => {
        const text = known(texts[chance(texts.length)]);
        const name = { item: "title", note: "text", collection: "name" }[kindOf(n)] ?? "";
        const one = [
          { [name]: text },
          { trashed: chance(2) === 0 },
          { [`tag:${chance(3)}`]: chance(2) === 0 },
        ];
        return known(one[chance(kindOf(n) === "item" ? 3 : 2)]);
      };
      const lives = (n: number) => server.cells.get(`${recordId(n)} purged`)?.value === false;
      const childless = (n: number) =>
        ![...server.cells.values()].some(
          ({ name, value }) => name === "parent" && value === recordId(n),
        );
      const decide = (index: number, how: number) => {
        const { seq, n, command, values, kind } = known(open.splice(index, 1)[0]);
        const creates = values["purged"] === false;
        const purges = values["purged"] === true;
        const fits = creates
          ? !server.cells.has(`${recordId(n)} purged`)
          : lives(n) && (!purges || childless(n));
        if (how === 0 || !fits) {
          at.db.change((tx) => {
            step(tx, seq, "refused");
            tx.touch(record(tx, at.home, n, kind));
          });
          return;
        }
        server.write(n, values, { kind, command });
        const number = server.head;
        const answer = () =>
          at.db.change((tx) => {
            const waits = tx.one("select 1 from edit where seq = ? and state = 'waiting'", seq);
            if (waits !== undefined) {
              applied(tx, seq, number);
            }
          });
        if (how === 1) {
          late.push(answer);
        } else {
          answer();
        }
      };
      const steps = [
        () => {
          const n = 1 + chance(9);
          if (!server.cells.has(`${recordId(n)} purged`)) {
            const above = 1 + chance(9);
            const parent = lives(above) ? recordId(above) : null;
            const first = kindOf(n) === "item" ? { "tag:0": true } : { parent };
            server.write(n, { purged: false, ...first, ...values(n) }, { kind: kindOf(n) });
          } else if (lives(n)) {
            const purges = chance(4) === 0 && childless(n);
            server.write(n, purges ? { purged: true } : values(n), { kind: kindOf(n) });
          }
        },
        () => {
          const n = 1 + chance(12);
          const created = lives(n) || open.some((edit) => edit.n === n);
          const [given, kind] = [created ? {} : { purged: false }, kindOf(n)];
          const wanted = created && chance(8) === 0 ? { purged: true } : { ...given, ...values(n) };
          commands += 1;
          const command = commandId(commands);
          const seq = at.db.change((tx) =>
            own(tx, at.home, commands, record(tx, at.home, n, kind), wanted),
          ).value;
          at.db.change((tx) => tx.run("update edit set sent = 1 where seq = ?", seq));
          open.push({ seq, n, command, values: wanted, kind });
        },
        () => open.length > 0 && decide(0, chance(3)),
        () => take(at, server.page(now(at).cursor, 1 + chance(4))),
        () => take(at, server.page(now(at).cursor, 1 + chance(4))),
        () => {
          if (now(at).shown && chance(4) === 0) {
            at.db.change((tx) => begin(tx, at.home, rankOf(tx, first)));
          }
        },
        () => at.db.change((tx) => sweep(tx, 1 + chance(3))),
      ];
      const agree = () => {
        const copies = at.db.look((look) =>
          look.all<{ id: CopyId }>(
            "select id from copy where id in (select shown from library) or id = (select max(id) from copy)",
          ),
        );
        for (const { id } of copies) {
          const [now, anew] = [lists(at.db, id), fromNothing(at, id)];
          if (JSON.stringify(now) !== JSON.stringify(anew)) {
            expect(now).toEqual(anew);
          }
        }
      };
      for (let count = 0; count < 12; count += 1) {
        known(steps[0])();
      }
      for (let count = 0; count < 80; count += 1) {
        known(steps[chance(steps.length)])();
        agree();
      }
      while (open.length > 0) {
        decide(0, 2);
      }
      for (const answer of late) {
        answer();
      }
      follow(at, server);
      agree();
      const { id } = now(at);
      const cells = [...server.cells.values()];
      const wanted = cells.map(({ record, kind, name, value, command, number }) => ({
        kind,
        name,
        value: JSON.stringify(value),
        number,
        record: record.replaceAll("-", ""),
        version: command.replaceAll("-", ""),
      }));
      const order = (rows: { number?: unknown; name: unknown }[]) =>
        rows.toSorted((a, b) => (`${a.number} ${a.name}` < `${b.number} ${b.name}` ? -1 : 1));
      expect(order(stored(at.db, id))).toEqual(order(wanted));
      const named = (table: string, column: string) =>
        at.db.look((look) =>
          look
            .all<{ uid: Uint8Array; value: string }>(
              `select r.uid, ${column} as value from ${table} t join record r on r.id = t.record where copy = ?`,
              id,
            )
            .map(({ uid, value }) => `${hex(uid)} ${value}`)
            .toSorted(),
        );
      const live = cells.filter(({ name, value }) => name === "purged" && value === false);
      const title = (n: RecordId) =>
        cells.find(({ record, name }) => record === n && ["title", "text", "name"].includes(name))
          ?.value ?? "";
      expect(named("entry", "title")).toEqual(
        live.map(({ record }) => `${record.replaceAll("-", "")} ${title(record)}`).toSorted(),
      );
      expect(named("member", "name")).toEqual(
        cells
          .filter(({ name, value }) => name.startsWith("tag:") && value === true)
          .map(({ record, name }) => `${record.replaceAll("-", "")} ${name}`)
          .toSorted(),
      );
    },
  );
});
