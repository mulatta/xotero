import { describe, expect, test } from "vitest";
import { Killed, testDriver } from "../../test/driver.ts";
import { copy, epochs, known, library, recordId } from "../../test/rows.ts";
import type {
  ChangeNumber,
  Command,
  CommandId,
  Outcome,
  RecordId,
  Rule,
} from "../api/generated.ts";
import type { Build } from "./aside.ts";
import type { Base, Draft, Drafted, Many, Seen } from "./command.ts";
import { openDb } from "./db.ts";
import { bytes, type EpochRank, localRecord, rankOf, type Seq, uuid } from "./ids.ts";
import {
  type Aside,
  add,
  BrokenDraft,
  batch,
  dismiss,
  type Ended,
  type Fate,
  hear,
  meetServer,
  type Outgoing,
  prove,
  prune,
  putAside,
  readyAside,
  retryAside,
  type Sending,
  serverBuild,
} from "./log.ts";
import { type DeviceMs, mint, type ServerMs } from "./time.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T = 1_800_000_000_000;

const together: Sending = { mode: "together", fails: 0 };
const alone: Sending = { mode: "alone", until: 100 as Seq, fails: 0 };

const id = (n: number, at = T) =>
  mint<CommandId>(at as ServerMs, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, n >> 8, n]));
const item = recordId(1);
const on = (version: CommandId | null) => ({ version }) as Base;
const versions = (...cells: [string, CommandId][]) => cells as unknown as Seen;

const title = (value: string, base: Base, at = item): Draft => ({
  type: "item.set",
  item: at,
  field: "title",
  value,
  base,
});
const date = (value: string, base: Base): Draft => ({
  type: "item.set",
  item,
  field: "date",
  value,
  base,
});
const create = (at: RecordId, values = {}): Draft => ({ type: "item.create", item: at, values });
const purge = (...seen: [string, CommandId][]): Draft => ({
  type: "record.purge",
  record: item,
  seen: versions(...seen),
});
const tag = (name: string, base: Base): Draft => ({
  type: "item.tag",
  item,
  tag: name,
  present: true,
  base,
});

const applied = (of: CommandId, number: number, version = of): Outcome => ({
  id: of,
  result: "applied",
  number: number as ChangeNumber,
  version,
});
const said = (of: CommandId, result: "conflict" | "early" | "expired"): Outcome => ({
  id: of,
  result,
});

function device(epoch = epochs[0]) {
  const driver = testDriver();
  const db = openDb(driver, () => {});
  const { home, rank } = db.change((tx) => {
    const home = library(tx);
    copy(tx, home, epoch);
    return { home, rank: rankOf(tx, epoch) };
  }).value;
  const row = (of: CommandId) =>
    db.look((look) =>
      look.one<{ state: string; cause: string | null; command: string | null; due: number | null }>(
        "select state, cause, command, due from edit where id = ?",
        bytes(of),
      ),
    );
  const knew = new Map<CommandId, Build | null>();
  const leaves = (going: Outgoing | null) => {
    for (const { id } of going?.commands ?? []) {
      knew.set(id, db.look(serverBuild));
    }
    return going;
  };
  return {
    driver,
    db,
    home,
    rank,
    add: (drafts: Many<[CommandId, Draft]>, settles: CommandId[] = []): Fate[] =>
      db.change((tx) =>
        add(
          tx,
          home,
          drafts.map(([of, draft]): Drafted => ({ ...draft, id: of })) as Many<Drafted>,
          settles,
        ),
      ).value,
    save(of: CommandId, draft: Draft, settles: CommandId[] = []): Base {
      const fate = known(this.add([[of, draft]], settles)[0]);
      if (fate.fate !== "saved") {
        throw new Error(`${of} is refused`);
      }
      return fate.base;
    },
    batch: (now = T, sending = together) =>
      leaves(db.change((tx) => batch(tx, home, sending, now as ServerMs)).value),
    sent(now = T, sending = together): CommandId[] {
      return this.batch(now, sending)?.commands.map((command) => command.id) ?? [];
    },
    hear: (outcomes: Outcome[], of: EpochRank = rank): Ended[] =>
      db.change((tx) => hear(tx, home, of, outcomes)).value,
    prove: (of: CommandId, number: number | null): Ended[] =>
      db.change((tx) => prove(tx, rank, of, number as ChangeNumber | null)).value,
    aside: (of: CommandId, cause: Aside = "500", now = T) =>
      db.change((tx) => putAside(tx, of, cause, now as ServerMs, knew.get(of) ?? serverBuild(tx))),
    going: (now: number, clock = now) =>
      leaves(
        db.change((tx) =>
          readyAside(tx, home, { server: now as ServerMs, device: clock as DeviceMs }),
        ).value,
      ),
    ready(now: number, clock = now): CommandId | null {
      return this.going(now, clock)?.commands[0].id ?? null;
    },
    server: (build?: string) => db.change((tx) => meetServer(tx, build)),
    dismiss: (...ids: CommandId[]) => db.change((tx) => dismiss(tx, ids)),
    prune: () => db.change((tx) => prune(tx, home)),
    run: (sql: string, ...bind: (string | number | Uint8Array | null)[]) =>
      db.change((tx) => tx.run(sql, ...bind)),
    state(of: CommandId): string | undefined {
      const at = row(of);
      return at && (at.cause === null ? at.state : `${at.state} ${at.cause}`);
    },
    command(of: CommandId): Command | null {
      const text = row(of)?.command ?? null;
      return text && JSON.parse(text);
    },
    due: (of: CommandId) => row(of)?.due ?? null,
    result: (of: CommandId) => {
      const found = db.look((look) =>
        look.one<{ epoch: number; number: number | null; version: Uint8Array | null }>(
          "select epoch, number, version from edit where id = ?",
          bytes(of),
        ),
      );
      return found && { ...found, version: found.version && uuid(found.version) };
    },
    values: (of: CommandId) =>
      Object.fromEntries(
        db
          .look((look) =>
            look.all<{ cell: string; value: string }>(
              "select w.cell, w.value from write w join edit e on e.seq = w.edit where e.id = ?",
              bytes(of),
            ),
          )
          .map(({ cell, value }) => [cell, JSON.parse(value)]),
      ),
    all: () =>
      db.look((look) => [
        look.all("select * from edit order by seq"),
        look.all("select * from write order by record, cell, edit"),
        look.all("select * from need order by edit, on_edit"),
      ]),
  };
}

type Device = ReturnType<typeof device>;

describe("an edit that is added", () => {
  test("is stored with its text, its values and the version that its user saw", () => {
    const it = device();
    const change = it.db.change((tx) =>
      add(tx, it.home, [{ ...title("A title", on(id(9))), id: id(1) }], []),
    );
    expect(change.value).toEqual([{ id: id(1), fate: "saved", base: { version: id(1) } }]);
    expect([...change.notice.changes.values()]).toEqual([[item]]);
    expect(change.notice.state).toBe(true);
    expect(it.state(id(1))).toBe("waiting");
    expect(it.values(id(1))).toEqual({ title: "A title" });
    expect(it.batch()?.commands).toEqual([
      { id: id(1), type: "item.set", item, field: "title", value: "A title", base: id(9) },
    ]);
  });

  test("keeps the base of an editor that stayed open while a page came", () => {
    const it = device();
    const opened = on(id(8));
    cell(it, "title", id(9), 5);
    it.save(id(1), title("Mine", opened));
    expect(it.command(id(1))).toHaveProperty("base", id(8));
  });

  test("gives a record its kind", () => {
    const it = device();
    it.save(id(1), { type: "note.create", note: item, parent: null, values: {} });
    it.save(id(2), { type: "tag.color", tag: "a", color: null, base: on(null) });
    expect(it.db.look((look) => look.all("select kind from record order by id"))).toEqual([
      { kind: "note" },
      { kind: "library" },
    ]);
  });

  test("is there whole or not at all, whenever the owner is killed", { timeout: 60_000 }, () => {
    const work = (it: Device) =>
      it.add(
        [
          [id(3), title("Kept", on(id(9)))],
          [id(4), create(recordId(2), { title: "New" })],
          [id(5), title("Newer", on(id(4)), recordId(2))],
        ],
        [id(1)],
      );
    let kills = 0;
    for (let at = 1; ; at += 1) {
      const it = device();
      it.save(id(1), title("Refused", on(null)));
      it.sent();
      it.hear([said(id(1), "conflict")]);
      const before = it.all();
      it.driver.killAfter(at);
      try {
        work(it);
        break;
      } catch (failure) {
        expect(failure).toBeInstanceOf(Killed);
      }
      kills += 1;
      const again = openDb(it.driver.reopen(), () => {});
      expect(
        again.look((look) => [
          look.all("select * from edit order by seq"),
          look.all("select * from write order by record, cell, edit"),
          look.all("select * from need order by edit, on_edit"),
        ]),
      ).toEqual(before);
    }
    expect(kills).toBeGreaterThan(20);
  });
});

describe("a second edit of a cell", () => {
  test("takes the place and the base of one that was never sent", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(id(9))));
    const second = it.save(id(2), title("Ab", first));
    it.save(id(3), title("Abc", second));
    expect(it.batch()?.commands).toEqual([
      { id: id(3), type: "item.set", item, field: "title", value: "Abc", base: id(9) },
    ]);
    expect([id(1), id(2)].map(it.state)).toEqual(["replaced", "replaced"]);
    expect(it.command(id(1))).toBeNull();
    expect(it.values(id(1))).toEqual({});
  });

  test("waits behind one that was sent, and both are sent in their order", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    expect(it.sent()).toEqual([id(1)]);
    it.save(id(2), title("Ab", first));
    expect(it.batch()?.commands).toMatchObject([
      { id: id(1), base: null },
      { id: id(2), base: id(1) },
    ]);
    it.hear([applied(id(1), 1), applied(id(2), 2)]);
    expect([id(1), id(2)].map(it.state)).toEqual(["applied", "applied"]);
  });

  test("replaces only the unsent one of two, and stays behind the sent one", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    const second = it.save(id(2), title("Ab", first));
    it.save(id(3), title("Abc", second));
    expect(it.state(id(2))).toBe("replaced");
    expect(it.command(id(3))).toHaveProperty("base", id(1));
    it.aside(id(1));
    expect(it.state(id(3))).toBe("aside behind");
  });

  test("does not replace one that the server called early", () => {
    const it = device();
    const first = it.save(id(1, T + 3 * DAY), title("A", on(null)));
    it.sent();
    it.hear([said(id(1, T + 3 * DAY), "early")]);
    it.save(id(2), title("Ab", first));
    expect(it.state(id(1, T + 3 * DAY))).toBe("waiting");
    expect(it.command(id(2))).toHaveProperty("base", id(1, T + 3 * DAY));
  });

  test("never replaces a creation", () => {
    const it = device();
    const created = it.save(id(1), create(item, { title: "A" }));
    it.save(id(2), title("Ab", created));
    expect(it.sent()).toEqual([id(1), id(2)]);
  });

  test("is valid from its own time and not from the time of the replaced one", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(id(9))));
    const later = id(2, T + 80 * DAY);
    it.save(later, title("Ab", first));
    expect(
      it.db.look((look) => look.one("select time from edit where id = ?", bytes(later))),
    ).toEqual({ time: T + 80 * DAY });
    expect(it.command(later)).toHaveProperty("base", id(9));
  });

  test("inherits the base of the replaced one and not what that one waited for", () => {
    const it = device();
    const [p, q] = [recordId(2), recordId(3)];
    const move = (parent: RecordId, base: Base): Draft => ({
      type: "record.move",
      record: item,
      parent,
      base,
    });
    it.save(id(1), create(p));
    it.save(id(2), create(q));
    const moved = it.save(id(3), move(p, on(id(9))));
    it.save(id(4), move(q, moved));
    it.aside(id(1));
    expect(it.state(id(4))).toBe("waiting");
    it.aside(id(2));
    expect(it.state(id(4))).toBe("aside behind");
  });
});

describe("a rename of a tag", () => {
  const retag = (from: string, to: string, base: Base, toBase: Base): Draft => ({
    type: "item.retag",
    item,
    tag: from,
    to,
    base,
    to_base: toBase,
  });
  const untag = (name: string, base: Base): Draft => ({
    type: "item.tag",
    item,
    tag: name,
    present: false,
    base,
  });

  test("is one command with the versions of both cells, and writes both", () => {
    const it = device();
    it.save(id(1), retag("ice", "snow", on(id(9)), on(null)));
    expect(it.values(id(1))).toEqual({ "tag:ice": false, "tag:snow": true });
    expect(it.batch()?.commands).toEqual([
      {
        ...{ id: id(1), type: "item.retag", item },
        ...{ tag: "ice", to: "snow", base: id(9), to_base: null },
      },
    ]);
  });

  test("takes the place of no unsent edit, and no edit of its cells takes its place", () => {
    const it = device();
    const added = it.save(id(1), tag("ice", on(null)));
    const renamed = it.save(id(2), retag("ice", "snow", added, on(id(8))));
    it.save(id(3), untag("snow", renamed));
    it.save(id(4), tag("ice", renamed));
    expect([id(1), id(2), id(3), id(4)].map(it.state)).toEqual(Array(4).fill("waiting"));
    expect(it.batch()?.commands).toMatchObject([
      { id: id(1), base: null },
      { id: id(2), base: id(1), to_base: id(8) },
      { id: id(3), base: id(2) },
      { id: id(4), base: id(2) },
    ]);
  });

  test("is the last waiting edit of both cells for an edit after it", () => {
    const it = device();
    const added = it.save(id(1), tag("snow", on(null)));
    const renamed = it.save(id(2), retag("ice", "snow", on(id(9)), added));
    expect(it.save(id(3), untag("snow", renamed))).toEqual({ version: id(3) });
    expect(it.add([[id(4), untag("snow", added)]])).toEqual([{ id: id(4), fate: "refused" }]);
  });

  test.each<[string, (it: Device) => Draft]>([
    ["the old name from another base", () => retag("ice", "snow", on(id(9)), on(null))],
    ["the new name from another base", () => retag("rain", "ice", on(null), on(id(9)))],
    [
      "a version of the new name that was put aside",
      (it) => {
        it.sent();
        it.aside(id(1));
        return retag("rain", "ice", on(null), on(id(1)));
      },
    ],
  ])("is refused by the device when the user saw %s", (_, after) => {
    const it = device();
    it.save(id(1), tag("ice", on(id(8))));
    const draft = after(it);
    expect(it.add([[id(2), draft]])).toEqual([{ id: id(2), fate: "refused" }]);
    expect(it.state(id(2))).toBe("refused device");
  });

  test("builds on what both of its versions name, and waits aside behind either", () => {
    for (const [first, renamed] of [
      [tag("snow", on(null)), (base: Base) => retag("ice", "snow", on(id(9)), base)],
      [tag("ice", on(null)), (base: Base) => retag("ice", "snow", base, on(null))],
    ] as const) {
      const it = device();
      const added = it.save(id(1), first);
      it.save(id(2), renamed(added));
      it.sent();
      it.aside(id(1));
      expect(it.state(id(2))).toBe("aside behind");
    }
  });

  test("proves nothing of the edits that it names when it is applied", () => {
    const it = device();
    const added = it.save(id(1), tag("ice", on(null)));
    it.sent();
    it.save(id(2), retag("ice", "snow", added, on(null)));
    it.sent();
    expect(it.hear([applied(id(2), 5)])).toEqual([{ id: id(2), state: "applied" }]);
    expect(it.state(id(1))).toBe("waiting");
    expect(it.prove(id(2), 5)).toEqual([]);
    expect(it.state(id(1))).toBe("waiting");
  });

  test("is proved by a later edit of one of its cells that wrote on it", () => {
    const it = device();
    const renamed = it.save(id(1), retag("ice", "snow", on(id(9)), on(null)));
    it.save(id(2), untag("snow", renamed));
    it.sent();
    it.hear([applied(id(2), 6)]);
    expect(it.state(id(1))).toBe("applied");
  });
});

describe("a conflict that the device knows", () => {
  const refused = (it: Device, of: CommandId, draft: Draft) => {
    expect(it.add([[of, draft]])).toEqual([{ id: of, fate: "refused" }]);
    expect(it.state(of)).toBe("refused device");
    expect(it.command(of)).not.toBeNull();
    expect(it.sent()).not.toContain(of);
  };

  test("is an edit from another base than the last waiting one, and both texts stay", () => {
    const it = device();
    it.save(id(1), title("One tab", on(id(9))));
    refused(it, id(2), title("Another tab", on(id(9))));
    refused(it, id(3), title("A third tab", on(null)));
    expect(it.values(id(1))).toEqual({ title: "One tab" });
    expect(it.values(id(2))).toEqual({ title: "Another tab" });
    expect(it.sent()).toEqual([id(1)]);
    refused(it, id(4), title("After it was sent", on(id(9))));
  });

  test("is an edit from a text that was replaced", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.save(id(2), title("Ab", first));
    it.sent();
    it.hear([applied(id(2), 1)]);
    refused(it, id(3), title("Ac", first));
  });

  test("is an edit from a text that was put aside", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    it.aside(id(1));
    refused(it, id(2), title("Ab", first));
  });

  test("is a text of a note from one that was refused, and no other edit from a refused one", () => {
    const it = device();
    const note = recordId(2);
    const text = (words: string, base: Base): Draft => ({
      type: "note.set_text",
      note,
      text: words,
      base,
    });
    const first = it.save(id(1), text("a", on(id(9))));
    const second = it.save(id(2), title("A", on(id(8))));
    it.sent();
    it.hear([said(id(1), "conflict"), said(id(2), "conflict")]);
    refused(it, id(3), text("ab", first));
    refused(it, id(4), text("abc", first));
    expect(it.save(id(5), text("theirs", on(id(7))))).toEqual({ version: id(5) });
    expect(it.save(id(6), title("Ab", second))).toEqual({ version: id(6) });
  });

  test("is an edit from a creation that came after a waiting edit of the cell", () => {
    const it = device();
    it.save(id(1), title("A", on(id(9))));
    const again = it.save(id(2), create(item, { title: "New" }));
    refused(it, id(3), title("Newer", again));
  });

  test("is a purge of a text that was replaced or put aside", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    const second = it.save(id(2), title("Ab", first));
    refused(it, id(3), purge(["title", id(1)]));
    it.aside(id(2));
    refused(it, id(4), purge(["title", id(2)]));
    expect(second).toEqual({ version: id(2) });
  });

  test("is an edit of a record whose purge waits", () => {
    const it = device();
    it.save(id(1), purge(["purged", id(9)]));
    refused(it, id(2), title("A", on(null)));
    expect(it.save(id(3), title("A", on(null), recordId(2)))).toEqual({ version: id(3) });
  });

  test("is an edit of a record below a record whose purge waits", () => {
    const it = device();
    const note = recordId(2);
    const below = [[note, versions(["purged", id(8)])]] as const;
    it.save(id(1), {
      type: "record.purge",
      record: item,
      seen: versions(["purged", id(9)]),
      below,
    });
    refused(it, id(2), { type: "note.set_text", note, text: "t", base: on(null) });
    refused(it, id(3), { type: "record.purge", record: note, seen: versions(["purged", id(8)]) });
    it.sent();
    it.hear([said(id(1), "conflict")]);
    const text: Draft = { type: "note.set_text", note, text: "t", base: on(null) };
    expect(it.save(id(4), text)).toEqual({ version: id(4) });
  });

  test("is no edit of a record whose purge the server refused", () => {
    const it = device();
    it.save(id(1), purge(["purged", id(9)]));
    it.sent();
    it.hear([said(id(1), "conflict")]);
    expect(it.save(id(2), title("A", on(null)))).toEqual({ version: id(2) });
  });
});

describe("an edit that builds on another", () => {
  const note = recordId(2);
  const made: [string, Draft, Draft][] = [
    ["its base", title("A", on(null)), title("Ab", on(id(1)))],
    ["a version that a purge names", title("A", on(null)), purge(["title", id(1)])],
    [
      "a version that a purge names of a record below",
      { type: "note.set_text", note, text: "t", base: on(null) },
      {
        type: "record.purge",
        record: item,
        seen: versions(["purged", id(9)]),
        below: [[note, versions(["text", id(1)])]],
      },
    ],
    ["the creation of its record", create(item), title("A", on(null))],
    ["the creation of a tagged item", create(item), tag("a", on(null))],
    [
      "the creation of the parent of a new note",
      create(item),
      { type: "note.create", note, parent: item, values: {} },
    ],
    [
      "the creation of a new parent",
      create(item),
      { type: "record.move", record: note, parent: item, base: on(null) },
    ],
    [
      "the creation of its collection",
      { type: "collection.create", collection: item, parent: null, values: {} },
      { type: "item.collect", item: note, collection: item, present: true, base: on(null) },
    ],
    [
      "the creation of the other item",
      create(note),
      { type: "item.link", item, other: note, present: true, base: on(null) },
    ],
  ];

  test.each(made)("goes aside with %s", (_, first, second) => {
    const it = device();
    it.save(id(1), first);
    it.sent();
    it.save(id(2), second);
    it.aside(id(1));
    expect([id(1), id(2)].map(it.state)).toEqual(["aside 500", "aside behind"]);
    expect(it.sent()).toEqual([]);
  });

  test("goes aside with all that build on it, sent or not, and the others go on", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    const second = it.save(id(2), title("Ab", first));
    it.sent();
    it.save(id(3), title("Abc", second));
    it.save(id(4), title("B", on(id(9)), recordId(2)));
    it.aside(id(1), "413");
    expect([1, 2, 3, 4].map((n) => it.state(id(n)))).toEqual([
      "aside 413",
      "aside behind",
      "aside behind",
      "waiting",
    ]);
    expect(it.sent()).toEqual([id(4)]);
  });

  test("is saved and waits aside when the other one is aside already", () => {
    const it = device();
    it.save(id(1), create(item));
    it.aside(id(1));
    expect(it.save(id(2), title("A", on(null)))).toEqual({ version: id(2) });
    expect(it.state(id(2))).toBe("aside behind");
    expect(it.values(id(2))).toEqual({ title: "A" });
    expect(it.sent()).toEqual([]);
  });

  test("does not build on the creation of a collection that it leaves", () => {
    const it = device();
    it.save(id(1), { type: "collection.create", collection: note, parent: null, values: {} });
    it.save(id(2), {
      type: "item.collect",
      item,
      collection: note,
      present: false,
      base: on(id(9)),
    });
    it.aside(id(1));
    expect(it.state(id(2))).toBe("waiting");
  });
});

describe("a tab that repeats an edit", () => {
  const repeated = (it: Device, of: CommandId, draft: Draft) => {
    const before = it.all();
    const fates = it.add([[of, draft]]);
    expect(it.all()).toEqual(before);
    return fates[0];
  };

  test("gets the fate of then, and nothing is written", () => {
    const it = device();
    const draft = title("A", on(null));
    const saved = { id: id(1), fate: "saved", base: { version: id(1) } };
    it.save(id(1), draft);
    expect(repeated(it, id(1), draft)).toEqual(saved);
    it.sent();
    it.hear([applied(id(1), 1)]);
    cell(it, "title", id(1), 1);
    it.run("update copy set goal = 0");
    it.run("update library set shown = (select max(id) from copy)");
    it.prune();
    expect(it.command(id(1))).toBeNull();
    expect(repeated(it, id(1), draft)).toEqual(saved);
  });

  test("hears of a replaced edit that it was saved", () => {
    const it = device();
    const draft = title("A", on(null));
    it.save(id(2), title("Ab", it.save(id(1), draft)));
    expect(repeated(it, id(1), draft)).toMatchObject({ fate: "saved" });
  });

  test("hears of a conflict on the device again, also after it was dismissed", () => {
    const it = device();
    const draft = title("B", on(null));
    it.save(id(1), title("A", on(null)));
    it.add([[id(2), draft]]);
    expect(repeated(it, id(2), draft)).toEqual({ id: id(2), fate: "refused" });
    it.dismiss(id(2));
    expect(repeated(it, id(2), draft)).toEqual({ id: id(2), fate: "refused" });
  });

  test("gets the version of the server when the value was equal", () => {
    const it = device();
    const draft = title("A", on(null));
    it.save(id(1), draft);
    it.sent();
    it.hear([applied(id(1), 4, id(9))]);
    expect(repeated(it, id(1), draft)).toEqual({
      id: id(1),
      fate: "saved",
      base: { version: id(9) },
    });
  });
});

describe("one call with several drafts", () => {
  test("leaves nothing when one of them breaks a rule", () => {
    const it = device();
    it.save(id(1), title("Refused", on(null)));
    it.sent();
    it.hear([said(id(1), "conflict")]);
    const before = it.all();
    let failure: unknown;
    try {
      it.add(
        [
          [id(2), create(recordId(2))],
          [id(3), tag("", on(null))],
        ],
        [id(1)],
      );
    } catch (thrown) {
      failure = thrown;
    }
    expect(failure).toBeInstanceOf(BrokenDraft);
    expect(failure).toMatchObject({ id: id(3), rule: "field" satisfies Rule });
    expect(it.all()).toEqual(before);
  });

  test("settles the refused edit that the new one keeps", () => {
    const it = device();
    it.save(id(1), title("Mine", on(null)));
    it.sent();
    it.hear([said(id(1), "conflict")]);
    it.save(id(2), title("Mine", on(id(9))), [id(1)]);
    expect(it.state(id(1))).toBe("dismissed conflict");
    expect(it.command(id(1))).toBeNull();
    expect(it.sent()).toEqual([id(2)]);
  });

  test("settles a creation that is aside before it makes the record again", () => {
    const it = device();
    it.save(id(1), create(item, { title: "A" }));
    it.sent();
    it.aside(id(1), "400");
    it.add(
      [
        [id(2), create(recordId(2))],
        [id(3), title("A", on(null))],
      ],
      [id(1)],
    );
    expect(it.state(id(3))).toBe("waiting");
  });
});

describe("a batch", () => {
  test("is nothing without an edit and without a copy", () => {
    const it = device();
    expect(it.batch()).toBeNull();
    const db = openDb(testDriver(), () => {});
    const sent = db.change((tx) => {
      const home = library(tx);
      add(tx, home, [{ ...title("A", on(null)), id: id(1) }], []);
      return batch(tx, home, together, T as ServerMs);
    }).value;
    expect(sent).toBeNull();
  });

  test("begins with the oldest edit, names the epoch, and is the same until an answer", () => {
    const it = device();
    it.save(id(2), title("A", on(null)));
    it.save(id(1), date("2026", on(null)));
    const first = it.batch();
    expect(first?.epoch).toBe(epochs[0]);
    expect(first?.commands.map((command) => command.id)).toEqual([id(2), id(1)]);
    expect(first?.last).toBe(2);
    expect(it.batch()).toEqual(first);
    expect(it.db.look((look) => look.all("select sent from edit"))).toEqual([
      { sent: 1 },
      { sent: 1 },
    ]);
  });

  test("names the epoch of the newest copy", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    it.sent();
    it.db.change((tx) => copy(tx, it.home, epochs[1]));
    expect(it.batch()).toMatchObject({ epoch: epochs[1], commands: [{ id: id(1) }] });
  });

  test("holds one command when it goes alone", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    it.save(id(2), date("2026", on(null)));
    expect(it.batch(T, alone)).toMatchObject({ commands: [{ id: id(1) }], last: 1 });
    expect(it.db.look((look) => look.all("select sent from edit"))).toEqual([
      { sent: 1 },
      { sent: 0 },
    ]);
  });

  test("holds 100 commands", () => {
    const it = device();
    for (let n = 1; n <= 101; n += 1) {
      it.save(id(n), tag(`${n}`, on(null)));
    }
    expect(it.sent()).toHaveLength(100);
  });

  test("holds 20,000 names and cells", () => {
    const it = device();
    const creators = (count: number) => Array(count).fill({ role: "author", name: "A" });
    const people = (n: number, count: number): Draft => ({
      type: "item.set",
      item: recordId(n),
      field: "creators",
      value: creators(count),
      base: on(null),
    });
    for (let n = 1; n <= 3; n += 1) {
      it.save(id(n), people(n, 5000));
    }
    it.save(id(4), people(4, 4995));
    expect(it.sent()).toHaveLength(4);
    it.save(id(5), date("2026", on(null)));
    expect(it.sent()).toHaveLength(5);
    it.save(id(6), title("A", on(null), recordId(5)));
    expect(it.sent()).toHaveLength(5);
  });

  test("holds 16 MiB as they are sent, notes of 4 MiB among them", { timeout: 60_000 }, () => {
    const notes = (...texts: string[]) => {
      const it = device();
      texts.forEach((text, n) => {
        it.save(id(n + 1), {
          type: "note.set_text",
          note: recordId(n + 1),
          text,
          base: on(null),
        });
      });
      const { epoch, commands } = known(it.batch() ?? undefined);
      const { length } = new TextEncoder().encode(JSON.stringify({ epoch, commands }));
      return { commands: commands.length, length };
    };
    const whole = "\n".repeat(2_097_152);
    const room = 4 * 1_048_576 - notes("", "", "", "", "").length;
    const rest = "\n".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
    expect(notes(whole, whole, whole, rest, "")).toEqual({ commands: 5, length: 16_777_216 });
    expect(notes(whole, whole, whole, `${rest}a`, "").commands).toBe(4);
  });

  test("goes on while 150 edits wait for their time, and leaves out what builds on them", () => {
    const it = device();
    const ahead = T + 3 * DAY;
    const early = Array.from({ length: 150 }, (_, n) => id(n + 1, ahead));
    early.forEach((of, n) => {
      it.save(of, tag(`${n}`, on(null)));
    });
    it.hear(it.sent().map((of) => said(of, "early")));
    it.hear(it.sent().map((of) => said(of, "early")));
    expect(it.sent()).toEqual([]);
    const second = it.save(id(200), { ...tag("0", on(id(1, ahead))), present: false } as Draft);
    it.save(id(201), { ...tag("0", second), present: true } as Draft);
    it.save(id(202), title("A", on(null)));
    expect(it.sent()).toEqual([id(202)]);
    it.hear([applied(id(202), 1)]);
    expect(it.sent(T + 2 * DAY - 1)).toEqual([]);
    expect(it.sent(T + 2 * DAY)).toHaveLength(100);
  });
});

describe("an outcome", () => {
  const sentOne = (draft = title("A", on(id(9)))) => {
    const it = device();
    it.save(id(1), draft);
    it.sent();
    return it;
  };

  test("applied keeps its number, its version and the epoch, and the value stays", () => {
    const it = sentOne();
    const change = it.db.change((tx) => hear(tx, it.home, it.rank, [applied(id(1), 7)]));
    expect(change.value).toEqual([{ id: id(1), state: "applied" }]);
    expect([...change.notice.changes.values()]).toEqual([[item]]);
    expect(change.notice.state).toBe(true);
    expect(it.result(id(1))).toEqual({ epoch: it.rank, number: 7, version: id(1) });
    expect(it.values(id(1))).toEqual({ title: "A" });
    expect(it.sent()).toEqual([]);
  });

  test("of an equal value has the version of the server", () => {
    const it = sentOne();
    it.hear([applied(id(1), 4, id(8))]);
    expect(it.result(id(1))).toEqual({ epoch: it.rank, number: 4, version: id(8) });
  });

  test.each<[Outcome, string]>([
    [{ id: id(1), result: "conflict" }, "conflict"],
    [{ id: id(1), result: "gone" }, "gone"],
    [{ id: id(1), result: "denied" }, "denied"],
    [{ id: id(1), result: "file_missing" }, "file_missing"],
    [{ id: id(1), result: "invalid", rule: "cycle" }, "invalid:cycle"],
  ])("that refuses keeps the text and says why: %o", (outcome, cause) => {
    const it = sentOne();
    expect(it.hear([outcome])).toEqual([{ id: id(1), state: "refused", cause }]);
    expect(it.state(id(1))).toBe(`refused ${cause}`);
    expect(it.values(id(1))).toEqual({ title: "A" });
    expect(it.command(id(1))).toHaveProperty("value", "A");
    expect(it.sent()).toEqual([]);
  });

  test("of an unknown edit or of another epoch changes nothing", () => {
    const it = sentOne();
    const old = it.rank;
    const before = it.all();
    expect(it.hear([applied(id(5), 1)])).toEqual([]);
    const second = it.db.change((tx) => {
      copy(tx, it.home, epochs[1]);
      return rankOf(tx, epochs[1]);
    }).value;
    expect(it.hear([applied(id(1), 1)], old)).toEqual([]);
    expect(it.all()).toEqual(before);
    expect(it.hear([applied(id(1), 1)], second)).toEqual([{ id: id(1), state: "applied" }]);
  });

  test("changes no edit that has its end", () => {
    const it = sentOne();
    it.hear([said(id(1), "conflict")]);
    const before = it.all();
    expect(it.hear([applied(id(1), 3)])).toEqual([]);
    expect(it.all()).toEqual(before);
  });

  test("counts when it comes after expired", () => {
    for (const late of [applied(id(1), 3), said(id(1), "conflict")]) {
      const it = sentOne();
      expect(it.hear([said(id(1), "expired")])).toEqual([{ id: id(1), state: "expired" }]);
      expect(it.values(id(1))).toEqual({ title: "A" });
      expect(it.hear([said(id(1), "expired"), said(id(1), "early")])).toEqual([]);
      expect(it.hear([late])).toHaveLength(1);
      expect(it.state(id(1))).toBe(late.result === "applied" ? "applied" : "refused conflict");
    }
  });

  test("counts for an edit that was put aside", () => {
    const it = sentOne();
    it.save(id(2), title("Ab", on(id(1))));
    it.aside(id(1));
    it.hear([applied(id(1), 3), said(id(2), "conflict")]);
    expect([id(1), id(2)].map(it.state)).toEqual(["applied", "refused conflict"]);
  });

  test("that refuses or expires leaves the edits behind it to be decided", () => {
    for (const result of ["conflict", "expired"] as const) {
      const it = sentOne();
      it.save(id(2), title("Ab", on(id(1))));
      it.hear([said(id(1), result)]);
      expect(it.sent()).toEqual([id(2)]);
    }
  });

  test("early keeps the edit until its time", () => {
    const it = device();
    const ahead = id(1, T + 3 * DAY);
    it.save(ahead, title("A", on(null)));
    it.sent();
    const change = it.db.change((tx) => hear(tx, it.home, it.rank, [said(ahead, "early")]));
    expect(change.value).toEqual([]);
    expect(change.notice.state).toBe(true);
    expect(it.state(ahead)).toBe("waiting");
    expect(it.due(ahead)).toBe(T + 2 * DAY);
  });
});

describe("a proof", () => {
  const chain = () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    const second = it.save(id(2), title("Ab", first));
    it.sent();
    it.save(id(3), title("Abc", second));
    it.sent();
    return it;
  };

  test("comes from a later edit that wrote, for all that it builds on, without a number", () => {
    const it = chain();
    expect(it.hear([said(id(1), "expired"), applied(id(3), 8)])).toEqual([
      { id: id(1), state: "applied" },
      { id: id(3), state: "applied" },
      { id: id(2), state: "applied" },
    ]);
    expect(it.result(id(1))).toEqual({ epoch: it.rank, number: null, version: id(1) });
    expect(it.result(id(2))).toEqual({ epoch: it.rank, number: null, version: id(2) });
    expect(it.result(id(3))).toEqual({ epoch: it.rank, number: 8, version: id(3) });
  });

  test("does not come from an edit whose value was equal", () => {
    const it = chain();
    it.hear([said(id(1), "expired"), said(id(2), "expired"), applied(id(3), 8, id(9))]);
    expect([1, 2, 3].map((n) => it.state(id(n)))).toEqual(["expired", "expired", "applied"]);
  });

  test("of the feed ends an edit that waits, is aside or expired, and proves its base", () => {
    const reach: Record<string, (it: Device) => void> = {
      waiting: () => {},
      aside: (it) => it.aside(id(1)),
      expired: (it) => it.hear([said(id(1), "expired"), said(id(2), "expired")]),
    };
    for (const step of Object.values(reach)) {
      const it = chain();
      step(it);
      expect(it.prove(id(2), 6)).toEqual([
        { id: id(2), state: "applied" },
        { id: id(1), state: "applied" },
      ]);
      expect(it.result(id(2))).toEqual({ epoch: it.rank, number: 6, version: id(2) });
      expect(it.result(id(1))).toEqual({ epoch: it.rank, number: null, version: id(1) });
    }
  });

  test("gives the number later, once", () => {
    for (const learn of [
      (it: Device, n: number) => it.prove(id(1), n),
      (it: Device, n: number) => it.hear([applied(id(1), n)]),
    ]) {
      const it = chain();
      it.hear([applied(id(2), 6)]);
      expect(learn(it, 5)).toEqual([]);
      expect(it.result(id(1))).toEqual({ epoch: it.rank, number: 5, version: id(1) });
      learn(it, 4);
      expect(it.result(id(1))).toHaveProperty("number", 5);
    }
  });

  test("of a later epoch gives no number to an edit of an earlier one", () => {
    const it = chain();
    it.hear([applied(id(2), 6)]);
    const second = it.db.change((tx) => {
      copy(tx, it.home, epochs[1]);
      return rankOf(tx, epochs[1]);
    }).value;
    it.db.change((tx) => prove(tx, second, id(1), 3 as ChangeNumber));
    expect(it.result(id(1))).toEqual({ epoch: it.rank, number: null, version: id(1) });
  });

  test("of an unknown edit, or of one that has another end, changes nothing", () => {
    const it = chain();
    it.hear([said(id(1), "conflict")]);
    const before = it.all();
    expect(it.prove(id(1), 5)).toEqual([]);
    expect(it.prove(id(7), 5)).toEqual([]);
    expect(it.all()).toEqual(before);
  });
});

describe("an edit that was put aside", () => {
  const one = (cause: Aside = "500") => {
    const it = device();
    it.server("first");
    it.save(id(1), title("A", on(null)));
    it.sent();
    it.aside(id(1), cause);
    return it;
  };

  test("keeps its text and tells the screens", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    const { notice } = it.aside(id(1));
    expect([...notice.changes.values()]).toEqual([[item]]);
    expect(notice.state).toBe(true);
    expect(it.values(id(1))).toEqual({ title: "A" });
    expect(it.sent()).toEqual([]);
  });

  test("after 500 is tried after a minute, and the wait doubles to an hour", () => {
    const it = one();
    let now = T;
    for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const due = now + minutes * MINUTE;
      expect(it.ready(due - 1)).toBeNull();
      expect(it.ready(due)).toBe(id(1));
      now = due;
      it.aside(id(1), "500", now);
    }
  });

  test("after 400 and 413 is tried once a day", () => {
    for (const cause of ["400", "413"] as const) {
      const it = one(cause);
      expect(it.ready(T + DAY - 1)).toBeNull();
      expect(it.ready(T + DAY)).toBe(id(1));
      it.aside(id(1), cause, T + DAY);
      expect(it.ready(T + 2 * DAY - 1)).toBeNull();
      expect(it.ready(T + 2 * DAY)).toBe(id(1));
    }
  });

  test("is tried at once after an update of the client", () => {
    const it = one("400");
    it.save(id(2), title("B", on(null), recordId(2)));
    it.sent();
    it.save(id(3), title("Ab", on(id(2)), recordId(2)));
    it.aside(id(2));
    it.db.change(retryAside);
    expect([1, 2, 3].map((n) => it.state(id(n)))).toEqual([
      "aside 400",
      "aside 500",
      "aside behind",
    ]);
    expect(it.ready(T)).toBe(id(1));
    it.hear([applied(id(1), 1)]);
    expect(it.ready(T)).toBe(id(2));
  });

  test("is not tried at once by the first server that the copy meets, or by the same one", () => {
    const fresh = device();
    fresh.save(id(1), title("A", on(null)));
    fresh.sent();
    fresh.aside(id(1), "400");
    fresh.server("first");
    expect(fresh.ready(T + DAY - 1)).toBeNull();
    const it = one("400");
    it.server("first");
    expect(it.ready(T + DAY - 1)).toBeNull();
  });

  test("is tried at once after an update of the server", () => {
    const it = one("400");
    it.save(id(2), title("B", on(null), recordId(2)));
    it.sent();
    it.save(id(3), title("Ab", on(id(2)), recordId(2)));
    it.aside(id(2));
    expect(it.ready(T)).toBeNull();
    it.server("second");
    expect([1, 2, 3].map((n) => it.state(id(n)))).toEqual([
      "aside 400",
      "aside 500",
      "aside behind",
    ]);
    expect(it.ready(T)).toBe(id(1));
    it.hear([applied(id(1), 1)]);
    expect(it.ready(T)).toBe(id(2));
    it.hear([applied(id(2), 2)]);
    expect(it.ready(T)).toBe(id(3));
  });

  test("is tried at once when the server goes back to one whose list names no build", () => {
    const it = one("400");
    it.server();
    expect(it.ready(T)).toBe(id(1));
  });

  test("that fails again after an update of the server goes back to its interval", () => {
    for (const [cause, pause] of [
      ["400", DAY],
      ["500", MINUTE],
    ] as const) {
      const it = one(cause);
      it.server("second");
      expect(it.ready(T + 5000)).toBe(id(1));
      it.aside(id(1), cause, T + 5000);
      it.server("second");
      expect(it.ready(T + pause - 1)).toBeNull();
      expect(it.ready(T + pause)).toBe(id(1));
    }
  });

  test("is tried once an hour at most by a server that changes back and forth, each one for itself", () => {
    const it = one("400");
    it.save(id(2), title("B", on(null), recordId(2)));
    it.sent();
    it.aside(id(2), "400");
    const tried: [CommandId, number][] = [];
    for (let now = T; now <= T + 3 * HOUR; now += 30_000) {
      it.server(((now - T) / 30_000) % 2 === 0 ? "second" : "first");
      for (const _ of [id(1), id(2)]) {
        const sent = it.ready(now);
        if (sent !== null) {
          tried.push([sent, now - T]);
          it.aside(sent, "400", now);
        }
      }
    }
    expect(tried).toEqual(
      [0, HOUR + 30_000, 2 * HOUR + MINUTE].flatMap((at) => [
        [id(1), at],
        [id(2), at],
      ]),
    );
  });

  test("is tried when the hour has passed after a second update of the server", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T)).toBe(id(1));
    it.aside(id(1), "400");
    it.server("third");
    for (const now of [T + MINUTE, T + HOUR - 1]) {
      expect(it.ready(now)).toBeNull();
    }
    expect(it.ready(T + HOUR)).toBe(id(1));
  });

  test("is tried an hour after the server last sent it early, whatever went out at its interval since", () => {
    const it = one("500");
    let now = T;
    for (const minutes of [1, 2, 4, 8]) {
      now += minutes * MINUTE;
      expect(it.ready(now)).toBe(id(1));
      it.aside(id(1), "500", now);
    }
    it.server("second");
    expect(it.ready(now)).toBe(id(1));
    it.aside(id(1), "500", now);
    it.server("first");
    expect(it.ready(now + MINUTE)).toBeNull();
    expect(it.ready(now + 32 * MINUTE)).toBe(id(1));
    it.aside(id(1), "400", now + 32 * MINUTE);
    it.server("second");
    expect(it.ready(now + 33 * MINUTE)).toBeNull();
    expect(it.ready(now + HOUR - 1)).toBeNull();
    expect(it.ready(now + HOUR)).toBe(id(1));
  });

  test("is held back by its own hour and not by the hour of another one", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T)).toBe(id(1));
    it.aside(id(1), "400");
    it.save(id(2), title("B", on(null), recordId(2)));
    it.sent();
    it.aside(id(2), "400", T + MINUTE);
    it.server("first");
    expect(it.ready(T + 2 * MINUTE)).toBe(id(2));
    it.aside(id(2), "400", T + 2 * MINUTE);
    expect(it.ready(T + 2 * MINUTE)).toBeNull();
    expect(it.ready(T + HOUR)).toBe(id(1));
  });

  test("is not held back by an hour that began while the clock of the device was ahead", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T, T + 3 * DAY)).toBe(id(1));
    it.aside(id(1), "400");
    it.server("third");
    expect(it.ready(T + MINUTE)).toBe(id(1));
  });

  test("keeps its daily retry when another server fails the one that left because of the server", () => {
    for (const cause of ["400", "413"] as const) {
      const it = one(cause);
      it.server("second");
      expect(it.ready(T + DAY - MINUTE)).toBe(id(1));
      it.aside(id(1), cause, T + DAY - MINUTE);
      expect(it.ready(T + DAY - 1)).toBeNull();
      expect(it.ready(T + DAY)).toBe(id(1));
      it.aside(id(1), cause, T + DAY);
      expect(it.ready(T + 2 * DAY - 1)).toBeNull();
      expect(it.ready(T + 2 * DAY)).toBe(id(1));
    }
  });

  test("keeps its interval after 500 when another server fails the one that left because of the server", () => {
    const it = one("500");
    let now = T;
    for (const minutes of [1, 2, 4]) {
      now += minutes * MINUTE;
      expect(it.ready(now)).toBe(id(1));
      it.aside(id(1), "500", now);
    }
    it.server("second");
    expect(it.ready(now + 7 * MINUTE)).toBe(id(1));
    it.aside(id(1), "500", now + 7 * MINUTE);
    expect(it.ready(now + 8 * MINUTE - 1)).toBeNull();
    expect(it.ready(now + 8 * MINUTE)).toBe(id(1));
    it.aside(id(1), "500", now + 8 * MINUTE);
    expect(it.ready(now + 24 * MINUTE - 1)).toBeNull();
    expect(it.ready(now + 24 * MINUTE)).toBe(id(1));
  });

  test("goes again at its daily retry after a new server failed it with 500", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T + HOUR)).toBe(id(1));
    it.aside(id(1), "500", T + HOUR);
    expect(it.ready(T + DAY - 1)).toBeNull();
    expect(it.ready(T + DAY)).toBe(id(1));
    it.aside(id(1), "500", T + DAY);
    expect(it.ready(T + DAY + 2 * MINUTE - 1)).toBeNull();
    expect(it.ready(T + DAY + 2 * MINUTE)).toBe(id(1));
  });

  test("goes before one that is to leave only because of the server", () => {
    const it = one("400");
    it.save(id(2), title("B", on(null), recordId(2)));
    it.sent();
    it.aside(id(2), "500");
    it.server("second");
    expect(it.ready(T + MINUTE)).toBe(id(2));
    it.aside(id(2), "500", T + MINUTE);
    expect(it.ready(T + MINUTE)).toBe(id(1));
  });

  test("keeps the reason that its next retry follows from when another server fails it", () => {
    const it = one("500");
    it.server("second");
    expect(it.ready(T)).toBe(id(1));
    it.aside(id(1), "413");
    expect(it.state(id(1))).toBe("aside 500");
    expect(it.ready(T + MINUTE)).toBe(id(1));
    it.aside(id(1), "413", T + MINUTE);
    expect(it.state(id(1))).toBe("aside 413");
  });

  test("goes again at once when its daily retry came while another server was failing it", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T + DAY - 1000)).toBe(id(1));
    it.aside(id(1), "400", T + DAY + 1000);
    expect(it.ready(T + DAY + 1000)).toBe(id(1));
    it.aside(id(1), "400", T + DAY + 1000);
    expect(it.ready(T + 2 * DAY)).toBeNull();
    expect(it.ready(T + 2 * DAY + 1000)).toBe(id(1));
  });

  test("waits a day after a server failed the one that left again at its daily retry", () => {
    const it = one("400");
    it.server("second");
    expect(it.ready(T + DAY - 1000)).toBe(id(1));
    expect(it.ready(T + DAY)).toBe(id(1));
    it.aside(id(1), "400", T + DAY + 1000);
    expect(it.ready(T + 2 * DAY)).toBeNull();
    expect(it.ready(T + 2 * DAY + 1000)).toBe(id(1));
  });

  test("starts no hour when the same server fails it again", () => {
    const it = one("500");
    expect(it.ready(T + MINUTE)).toBe(id(1));
    it.aside(id(1), "500", T + MINUTE);
    it.server("second");
    expect(it.ready(T + MINUTE)).toBe(id(1));
  });

  test("starts no hour while it waits for one that it builds on", () => {
    const it = device();
    it.server("first");
    it.save(id(1), create(item));
    it.save(id(2), title("A", on(null)));
    it.sent();
    it.aside(id(2), "400");
    it.aside(id(1), "400");
    it.server("second");
    expect(it.ready(T)).toBe(id(1));
    it.aside(id(1), "400");
    expect(it.ready(T)).toBeNull();
    it.hear([applied(id(1), 1)]);
    expect(it.ready(T + MINUTE)).toBe(id(2));
  });

  test("goes out alone, and what builds on it only after its outcome", () => {
    const it = device();
    it.save(id(1), create(item));
    it.save(id(2), title("A", on(null)));
    it.save(id(3), title("Ab", on(id(2))));
    it.aside(id(1));
    expect(it.ready(T)).toBeNull();
    expect(it.going(T + MINUTE)).toMatchObject({
      epoch: epochs[0],
      commands: [{ id: id(1) }],
      last: 1,
    });
    expect(it.ready(T)).toBe(id(1));
    expect(it.ready(T + 40 * DAY)).toBe(id(1));
    it.hear([applied(id(1), 1)]);
    expect(it.ready(T + MINUTE)).toBe(id(3));
  });

  test("keeps the edit that builds on it back, with its own failures, in their order", () => {
    const it = device();
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    it.save(id(2), title("Ab", first));
    it.aside(id(1));
    it.hear([said(id(1), "conflict")]);
    expect(it.ready(T)).toBe(id(2));
    it.aside(id(2), "500", T);
    expect(it.state(id(2))).toBe("aside 500");
    expect(it.ready(T)).toBeNull();
    expect(it.ready(T + MINUTE)).toBe(id(2));
  });

  test("waits for an edit that it builds on and that waits for its time", () => {
    const it = device();
    const early = id(1, T + 3 * DAY);
    it.save(early, create(item));
    it.sent();
    it.hear([said(early, "early")]);
    const other = recordId(2);
    it.save(id(2), create(other));
    it.sent();
    it.aside(id(2));
    it.save(id(3), { type: "item.link", item, other, present: true, base: on(null) });
    expect(it.state(id(3))).toBe("aside behind");
    expect(it.ready(T + MINUTE)).toBe(id(2));
    it.hear([applied(id(2), 1)]);
    expect(it.ready(T + MINUTE)).toBeNull();
    it.hear([applied(early, 2)]);
    expect(it.ready(T + MINUTE)).toBe(id(3));
  });

  test("is not sent again once it has expired, and no longer holds up what builds on it", () => {
    const it = one();
    const later = id(2, T + 10 * DAY);
    it.save(later, { type: "record.trash", record: item, trashed: true, base: on(null) });
    expect(it.ready(T + 90 * DAY - 1)).toBe(id(1));
    expect(it.ready(T + 90 * DAY)).toBeNull();
    const behind = device();
    behind.save(id(1), create(item));
    behind.aside(id(1));
    behind.save(later, title("A", on(null)));
    expect(behind.ready(T + 90 * DAY - 1)).toBe(id(1));
    expect(behind.ready(T + 90 * DAY)).toBe(later);
    expect(behind.state(id(1))).toBe("aside 500");
  });

  test("is not sent while the server would call it early", () => {
    const it = device();
    const ahead = id(1, T + 3 * DAY);
    it.save(ahead, title("A", on(null)));
    it.sent();
    it.aside(ahead);
    expect(it.ready(T + 2 * DAY - 1)).toBeNull();
    expect(it.ready(T + 2 * DAY)).toBe(ahead);
  });

  test("does not come back from an end that it reached before", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    it.sent();
    it.hear([applied(id(1), 1)]);
    it.aside(id(1));
    it.aside(id(7));
    expect(it.state(id(1))).toBe("applied");
  });
});

describe("an edit that the user dismisses", () => {
  test("loses its text and keeps its cause when it was refused, expired or aside", () => {
    const it = device();
    for (const n of [1, 2, 3]) {
      it.save(id(n), title("A", on(null), recordId(n)));
    }
    it.sent();
    it.hear([said(id(1), "conflict"), said(id(2), "expired")]);
    it.aside(id(3));
    const { notice } = it.dismiss(id(1), id(2), id(3));
    expect([...notice.changes.values()]).toEqual([[recordId(1), recordId(2), recordId(3)]]);
    expect(notice.state).toBe(true);
    expect([1, 2, 3].map((n) => it.state(id(n)))).toEqual([
      "dismissed conflict",
      "dismissed",
      "dismissed 500",
    ]);
    expect([1, 2, 3].map((n) => it.command(id(n)))).toEqual([null, null, null]);
    expect(it.values(id(1))).toEqual({});
  });

  test("stays when it waits, was applied or is not known", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    it.save(id(2), date("2026", on(null)));
    it.sent();
    it.hear([applied(id(2), 1)]);
    const before = it.all();
    it.dismiss(id(1), id(2), id(7));
    expect(it.all()).toEqual(before);
  });

  test("goes from a lost library while it waits", () => {
    const it = device();
    it.save(id(1), title("A", on(null)));
    it.run("update library set state = 'lost'");
    it.dismiss(id(1));
    expect(it.state(id(1))).toBe("dismissed");
  });
});

describe("the text of an applied edit", () => {
  const text = (it: Device, of = id(1)) => {
    it.prune();
    return it.command(of) !== null && Object.keys(it.values(of)).length > 0;
  };
  const show = (it: Device) => {
    it.run("update copy set goal = cursor");
    it.run("update library set shown = (select max(id) from copy)");
  };
  const settled = (draft: Draft, number: number) => {
    const it = device();
    show(it);
    it.save(id(1), draft);
    it.sent();
    it.hear([applied(id(1), number)]);
    return it;
  };

  test("goes once the shown copy has its cell, and its id stays", () => {
    const it = settled(title("A", on(null)), 5);
    expect(text(it)).toBe(true);
    cell(it, "title", id(9), 4);
    expect(text(it)).toBe(true);
    it.run("update cell set number = 5");
    expect(text(it)).toBe(false);
    expect(it.values(id(1))).toEqual({});
    expect(it.state(id(1))).toBe("applied");
  });

  test("goes when the copy has a later value", () => {
    const it = settled(title("A", on(null)), 5);
    cell(it, "title", id(9), 8);
    expect(text(it)).toBe(false);
  });

  test("stays until the copy has every cell of a creation", () => {
    const it = settled(create(item, { title: "A", date: "2026" }), 5);
    cell(it, "purged", id(1), 5);
    cell(it, "title", id(1), 5);
    expect(text(it)).toBe(true);
    cell(it, "date", id(1), 5);
    expect(text(it)).toBe(false);
  });

  test("goes with a purge of its record", () => {
    const it = settled(title("A", on(null)), 5);
    cell(it, "purged", id(8), 1, "false");
    expect(text(it)).toBe(true);
    it.run("update cell set value = 'true', number = 9");
    expect(text(it)).toBe(false);
  });

  test("stays without a number until the copy has the cell", () => {
    const it = device();
    show(it);
    const first = it.save(id(1), title("A", on(null)));
    it.sent();
    it.save(id(2), title("Ab", first));
    it.sent();
    it.hear([applied(id(2), 6)]);
    expect(text(it)).toBe(true);
    cell(it, "title", id(2), 6);
    expect(text(it)).toBe(false);
  });

  test("stays while another copy loads, and goes with an older epoch once that one is shown", () => {
    const it = settled(title("A", on(null)), 5);
    cell(it, "title", id(1), 5);
    it.db.change((tx) => copy(tx, it.home, epochs[1]));
    expect(text(it)).toBe(true);
    show(it);
    expect(text(it)).toBe(false);
  });

  test("goes with a lost library, and the texts without an outcome stay", () => {
    const it = settled(title("A", on(null)), 5);
    it.save(id(2), date("2026", on(null)));
    it.run("update library set shown = null, state = 'lost'");
    expect(text(it)).toBe(false);
    expect(text(it, id(2))).toBe(true);
  });

  test("stays while an edit waits, is refused, expired or aside", () => {
    const it = device();
    show(it);
    for (const n of [1, 2, 3, 4]) {
      it.save(id(n), title("A", on(null), recordId(n)));
      cell(it, "title", id(9), 50, '"B"', recordId(n));
    }
    it.sent();
    it.hear([said(id(1), "conflict"), said(id(2), "expired")]);
    it.aside(id(3));
    expect([1, 2, 3, 4].map((n) => text(it, id(n)))).toEqual([true, true, true, true]);
  });
});

function cell(
  it: Device,
  name: string,
  version: CommandId,
  number: number,
  value = '"A"',
  record = item,
) {
  it.db.change((tx) =>
    tx.run(
      "insert into cell(copy, record, name, value, version, number, account) values((select max(id) from copy), ?, ?, ?, ?, ?, 1)",
      localRecord(tx, it.home, record),
      name,
      value,
      bytes(version),
      number,
    ),
  );
}
