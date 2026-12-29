import { describe, expect, test } from "vitest";
import {
  type Command,
  type CommandId,
  type Kind,
  type LibraryId,
  limits,
  type NoteText,
  type Outcome,
  type Page,
  type RecordId,
  type Rule,
  type Sha256,
  type UploadId,
  type UserId,
} from "../src/api/generated.ts";
import { groupId } from "./rows.ts";
import { alice, bob, digestOf, idAt, type ModelServer, modelServer } from "./server.ts";

const DAY = 86_400_000;
const T = 1_800_000_000_000;
const large = "x".repeat(limits.largeTextBytes + 1);

interface Desk {
  send(...commands: Command[]): Outcome[];
  page(after: number): Page;
  text(note: RecordId): NoteText | number;
  login(): void;
}

function desk(server: ModelServer, account: UserId): Desk {
  let epoch = server.epoch;
  return {
    send: (...commands) => {
      const reply = server.answer(account, "commands", {
        params: { library: groupId },
        body: { epoch, commands },
      });
      if (reply.kind !== "answer") {
        throw new Error(JSON.stringify(reply));
      }
      expect(reply.answer.epoch).toBe(epoch);
      return reply.answer.outcomes;
    },
    page: (after) => {
      const reply = server.answer(account, "changes", {
        params: { library: groupId },
        query: { epoch, after: after as Page["after"] },
      });
      if (reply.kind !== "answer") {
        throw new Error(JSON.stringify(reply));
      }
      return reply.answer;
    },
    text: (note) => {
      const reply = server.answer(account, "noteText", { params: { library: groupId, note } });
      return reply.kind === "answer" ? reply.answer : reply.kind === "refused" ? reply.status : 0;
    },
    login: () => {
      epoch = server.epoch;
    },
  };
}

function open() {
  const server = modelServer(T);
  server.open(groupId, "group");
  server.admit(groupId, alice, true);
  server.admit(groupId, bob, true);
  return { server, a: desk(server, alice), b: desk(server, bob) };
}

const create = (
  kind: Exclude<Kind, "annotation">,
  record: RecordId,
  parent: RecordId | null = null,
  values: { title?: string; text?: string; url?: string } = {},
  id = idAt<CommandId>(T),
): Command =>
  (kind === "item"
    ? { id, type: "item.create", item: record, values }
    : { id, type: `${kind}.create`, [kind]: record, parent, values }) as Command;

const set = (
  item: RecordId,
  base: CommandId | null,
  value: string,
  { field = "title", made = T }: { field?: "title" | "date"; made?: number } = {},
): Command => ({ id: idAt(made), type: "item.set", item, field, value, base });

const write = (note: RecordId, base: CommandId | null, text: string): Command => ({
  id: idAt(T),
  type: "note.set_text",
  note,
  text,
  base,
});

const move = (record: RecordId, parent: RecordId | null, base: CommandId | null): Command => ({
  id: idAt(T),
  type: "record.move",
  record,
  parent,
  base,
});

type Sight = Record<string, CommandId>;

const purge = (
  record: RecordId,
  seen: Sight,
  id = idAt<CommandId>(T),
  below: readonly (readonly [RecordId, Sight])[] = [],
): Command => ({
  id,
  type: "record.purge",
  record,
  base: digestOf(
    Object.entries(seen),
    below.map(([record, seen]) => [record, Object.entries(seen)]),
  ),
});

const applied = (command: Command, number: number, version: CommandId) => ({
  id: command.id,
  result: "applied",
  number,
  version,
});
const wrote = (command: Command, number: number) => applied(command, number, command.id);
const refused = (command: Command, result: string) => ({ id: command.id, result });
const invalid = (command: Command, rule: Rule) => ({ id: command.id, result: "invalid", rule });

function born(kind: "item" | "note", values: { title?: string } = {}) {
  const stage = open();
  const record = idAt<RecordId>(T);
  const made = create(kind, record, null, values);
  expect(stage.a.send(made)).toEqual([wrote(made, 1)]);
  const held = (cell: string, of = record) => stage.server.held(groupId, of, cell);
  return { ...stage, record, made: made.id, held };
}

function withNote() {
  const stage = born("item");
  const { a, record: item, made } = stage;
  const note = idAt<RecordId>(T);
  const child = create("note", note, item);
  expect(a.send(child)).toEqual([wrote(child, 2)]);
  const seen = { purged: child.id, parent: child.id };
  const gone = purge(item, { purged: made }, idAt(T), [[note, seen]]);
  return { ...stage, item, note, born: child.id, gone };
}

function withFamily() {
  const stage = born("item", { title: "x" });
  const { a, record: item, made } = stage;
  const [note, paper, mark] = [idAt<RecordId>(T), idAt<RecordId>(T), idAt<RecordId>(T)];
  const births = [
    create("note", note, item, { text: "t" }),
    create("attachment", paper, item),
    { id: idAt(T), type: "annotation.create", annotation: mark, parent: paper, values: {} },
  ] as Command[];
  expect(a.send(...births)).toEqual(births.map((birth, n) => wrote(birth, n + 2)));
  const [n, p, m] = births.map(({ id }) => id) as [CommandId, CommandId, CommandId];
  const seen = {
    item: { purged: made, title: made },
    note: { purged: n, parent: n, text: n },
    paper: { purged: p, parent: p },
    mark: { purged: m, parent: m },
  };
  return { ...stage, item, note, paper, mark, seen };
}

function purgeAndChild(moved: boolean, childFirst: boolean) {
  const { a, b, record, made, held } = born("item");
  const note = idAt<RecordId>(T);
  const top = create("note", note);
  if (moved) {
    a.send(top);
  }
  const gone = purge(record, { purged: made });
  const enters = moved ? move(note, record, top.id) : create("note", note, record);
  if (childFirst) {
    expect(b.send(enters)).toMatchObject([{ result: "applied" }]);
    expect(a.send(gone)).toEqual([refused(gone, "conflict")]);
    expect(held("parent", note)?.value).toBe(JSON.stringify(record));
    expect(held("purged")?.value).toBe("false");
  } else {
    expect(a.send(gone)).toMatchObject([{ result: "applied" }]);
    expect(b.send(enters)).toEqual([refused(enters, "gone")]);
    expect(held("parent", note)?.value).toBe(moved ? "null" : undefined);
    expect(held("purged")?.value).toBe("true");
  }
}

function purgeOfAFamily(moved: boolean) {
  const { server, a, b, record: item, made } = born("item");
  const note = idAt<RecordId>(T);
  const top = create("note", note);
  if (moved) {
    a.send(top);
  }
  const cursor = server.library(groupId).head;
  const enters = moved ? move(note, item, top.id) : create("note", note, item);
  expect(a.send(enters)).toEqual([wrote(enters, cursor + 1)]);
  const seen = { purged: moved ? top.id : enters.id, parent: enters.id };
  const gone = purge(item, { purged: made }, idAt(T), [[note, seen]]);
  expect(b.send(gone)).toEqual([wrote(gone, cursor + 2)]);
  const { changes } = a.page(cursor);
  expect(changes.map(({ record, command, cells }) => [record, command, cells])).toEqual(
    [item, note].map((record) => [record, gone.id, { purged: true }]),
  );
}

function forgotten() {
  const stage = born("item", { title: "x" });
  const a1 = set(stage.record, stage.made, "y");
  expect(stage.a.send(a1)).toEqual([wrote(a1, 2)]);
  stage.server.clock = T + 91 * DAY;
  return { ...stage, a1 };
}

const tag = (
  item: RecordId,
  name: string,
  present: boolean,
  base: CommandId | null,
  made = T,
): Command => ({ id: idAt(made), type: "item.tag", item, tag: name, present, base });

const retag = (
  item: RecordId,
  from: string,
  to: string,
  base: CommandId | null,
  toBase: CommandId | null,
  made = T,
): Command => ({ id: idAt(made), type: "item.retag", item, tag: from, to, base, to_base: toBase });

function addTags(desk: Desk, item: RecordId, name: string, requests: number, made = T) {
  for (let request = 0; request < requests; request += 1) {
    const tags = Array.from({ length: limits.commands }, (_, n) =>
      tag(item, `${name}${request}-${n}`, true, null, made),
    );
    expect(desk.send(...tags).every(({ result }) => result === "applied")).toBe(true);
  }
}

function withIce() {
  const stage = born("item");
  const on = tag(stage.record, "ice", true, null);
  expect(stage.a.send(on)).toEqual([wrote(on, 2)]);
  const cell = (name: string) => stage.held(`tag:${name}`);
  const both = (by: Command, number: number) => {
    expect(cell("ice")).toMatchObject({ value: "false", version: by.id, number });
    expect(cell("snow")).toMatchObject({ value: "true", version: by.id, number });
  };
  const head = () => stage.server.library(groupId).head;
  return { ...stage, item: stage.record, on: on.id, cell, both, head };
}

const entriesOf = ({ changes }: Page) => changes.map(({ command, cells }) => [command, cells]);

function withRename() {
  const stage = withIce();
  const a1 = retag(stage.item, "ice", "snow", stage.on, null);
  expect(stage.a.send(a1)).toEqual([wrote(a1, 3)]);
  return { ...stage, a1 };
}

describe("the traces that run on the real server", () => {
  test("repeated_command", () => {
    const { a, b, record, held } = born("item");
    const a1 = set(record, null, "a1");
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    const b1 = set(record, a1.id, "b1");
    expect(b.send(b1)).toEqual([wrote(b1, 3)]);
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    expect(held("title")).toMatchObject({ version: b1.id, number: 3, value: '"b1"' });
  });

  test("conflict and stale_editor", () => {
    const { a, b, record, held } = born("item");
    const a1 = set(record, null, "a1");
    const b1 = set(record, null, "b1");
    a.send(a1);
    expect(b.send(b1)).toEqual([refused(b1, "conflict")]);
    expect(held("title")?.version).toBe(a1.id);
  });

  test("edit_on_own_pending_edit", () => {
    const { a, record, held } = born("item");
    const a1 = set(record, null, "a1");
    const a2 = set(record, a1.id, "a2");
    expect(a.send(a1, a2)).toEqual([wrote(a1, 2), wrote(a2, 3)]);
    expect(held("title")).toMatchObject({ version: a2.id, number: 3 });
  });

  test("own_write_stays and feed_before_answer", () => {
    const { a, record } = born("item");
    const a1 = set(record, null, "a1");
    a.send(a1);
    expect(a.page(1)).toMatchObject({
      after: 1,
      through: 2,
      head: 2,
      changes: [{ number: 2, command: a1.id, account: alice, cells: { title: "a1" } }],
    });
  });

  test("late_request_after_restore", () => {
    const { server, a, record, held } = born("item");
    const restore = server.save();
    const a1 = set(record, null, "a1");
    restore();
    expect(() => a.send(a1)).toThrow(/409.*epoch_changed/);
    expect(held("title")).toBeUndefined();
    a.login();
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
  });

  test("late_answer_after_restore and restore_loses_decision", () => {
    const { server, a, record, held } = born("item");
    const restore = server.save();
    const a1 = set(record, null, "a1");
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    restore();
    expect(held("title")).toBeUndefined();
    a.login();
    expect(a.page(0).head).toBe(1);
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    expect(held("title")?.version).toBe(a1.id);
  });

  test("same_number_after_restore", () => {
    const { server, a, b, record, held } = born("item");
    const restore = server.save();
    const b1 = set(record, null, "b1");
    expect(b.send(b1)).toEqual([wrote(b1, 2)]);
    const a1 = set(record, b1.id, "a1");
    restore();
    a.login();
    b.login();
    const b2 = set(record, null, "b2");
    expect(b.send(b2)).toEqual([wrote(b2, 2)]);
    expect(a.send(a1)).toEqual([refused(a1, "conflict")]);
    expect(held("title")).toMatchObject({ version: b2.id, number: 2 });
  });

  test("first_copy_stays_while_rebuilding and edit_between_restores", () => {
    const { server, a, b, record, held } = born("item");
    const first = server.epoch;
    const a1 = set(record, null, "a1");
    a.send(a1);
    const restore = server.save();
    restore();
    const second = server.epoch;
    b.login();
    const b1 = set(record, a1.id, "b1");
    expect(b.send(b1)).toEqual([wrote(b1, 3)]);
    restore();
    expect(new Set([first, second, server.epoch]).size).toBe(3);
    expect(held("title")).toMatchObject({ version: a1.id, number: 2 });
  });

  test("second_copy_loses_nothing", () => {
    const { server, a, b, record } = born("item");
    const addTags = (name: string) => {
      for (let request = 0; request < 10; request += 1) {
        const tags = Array.from({ length: 100 }, (_, n): Command => {
          const tag = `${name}${request}-${n}`;
          return { id: idAt(T), type: "item.tag", item: record, tag, present: true, base: null };
        });
        expect(b.send(...tags).every(({ result }) => result === "applied")).toBe(true);
      }
    };
    const titles = ({ changes }: Page) =>
      changes.flatMap(({ command, cells }) => ("title" in cells ? [command] : []));
    const a1 = set(record, null, "a1");
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    server.save()();
    a.login();
    b.login();
    addTags("s");
    const b1 = set(record, a1.id, "b1");
    expect(b.send(b1)).toEqual([wrote(b1, 1_003)]);
    const first = a.page(0);
    expect(first).toMatchObject({ through: 1_001, head: 1_003 });
    expect(titles(first)).toEqual([]);
    addTags("t");
    const b2 = set(record, b1.id, "b2");
    expect(b.send(b2)).toEqual([wrote(b2, 2_004)]);
    const second = a.page(1_001);
    expect(second).toMatchObject({ through: 2_002, head: 2_004 });
    expect(titles(second)).toEqual([]);
    const third = a.page(2_002);
    expect(third).toMatchObject({ through: 2_004, head: 2_004 });
    expect(titles(third)).toEqual([b2.id]);
  });

  test("edit_on_equal", () => {
    const { a, b, record, held } = born("item");
    const b1 = set(record, null, "x");
    b.send(b1);
    const a1 = set(record, null, "x");
    expect(a.send(a1)).toEqual([applied(a1, 2, b1.id)]);
    expect(held("title")).toMatchObject({ version: b1.id, number: 2 });
    const a2 = set(record, b1.id, "y");
    expect(a.send(a2)).toEqual([wrote(a2, 3)]);
  });

  test("purge_behind_own_edit", () => {
    const { a, b, record, made, held } = born("item");
    const a1 = set(record, null, "a1", { field: "date" });
    const b1 = set(record, null, "b1");
    b.send(b1);
    const gone = purge(record, { purged: made, date: a1.id });
    expect(a.send(a1, gone)).toEqual([wrote(a1, 3), refused(gone, "conflict")]);
    expect(held("purged")?.value).toBe("false");
    expect(held("title")?.version).toBe(b1.id);
  });

  test("late_answer_after_purge and purge_hides_waiting", () => {
    const { a, b, record, made, held } = born("item");
    const a1 = set(record, null, "a1");
    a.send(a1);
    const gone = purge(record, { purged: made, title: a1.id });
    expect(b.send(gone)).toEqual([wrote(gone, 3)]);
    expect(held("title")).toBeUndefined();
    expect(b.page(0).changes).toMatchObject([
      { number: 3, command: gone.id, record, kind: "item", cells: { purged: true } },
    ]);
    const a2 = set(record, a1.id, "a2");
    expect(a.send(a2)).toEqual([refused(a2, "gone")]);
    const again = create("item", record);
    expect(a.send(again)).toEqual([refused(again, "gone")]);
  });

  test("aside_yet_applied", () => {
    const { server, a, record } = born("item");
    const a1 = set(record, null, "a1");
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    expect(server.library(groupId).head).toBe(2);
  });

  test("aside_chain_goes_on and creation_put_aside", () => {
    const { a, server } = open();
    const item = idAt<RecordId>(T);
    const made = create("item", item);
    const a2 = set(item, null, "a2");
    expect(a.send(made, a2)).toEqual([wrote(made, 1), wrote(a2, 2)]);
    expect(a.send(made)).toEqual([wrote(made, 1)]);
    expect(a.send(a2)).toEqual([wrote(a2, 2)]);
    expect(server.held(groupId, item, "title")?.version).toBe(a2.id);
  });

  test("replaced_move_waits", () => {
    const { a, record: note, made: top, held } = born("note");
    const item = idAt<RecordId>(T);
    const made = create("item", item);
    const a3 = move(note, item, top);
    expect(a.send(made)).toEqual([wrote(made, 2)]);
    expect(a.send(a3)).toEqual([wrote(a3, 3)]);
    expect(held("parent")?.value).toBe(JSON.stringify(item));
  });

  test("replaced_move_goes_on", () => {
    const { a, record: note, made: top } = born("note");
    const a3 = move(note, null, top);
    expect(a.send(a3)).toMatchObject([{ id: a3.id, result: "applied" }]);
  });

  test("held_waits_for_outbox", () => {
    const { a, record: note, made: top, held } = born("note");
    const item = idAt<RecordId>(T);
    const made = create("item", item);
    const a2 = move(note, null, top);
    const a3 = move(note, item, a2.id);
    for (const command of [made, a2, a3]) {
      expect(a.send(command)).toMatchObject([{ id: command.id, result: "applied" }]);
    }
    expect(held("parent")).toMatchObject({ value: JSON.stringify(item), version: a3.id });
  });

  test("purge_then_child_created", () => purgeAndChild(false, false));
  test("child_then_purge_created", () => purgeAndChild(false, true));
  test("purge_then_child_moved", () => purgeAndChild(true, false));
  test("child_then_purge_moved", () => purgeAndChild(true, true));

  test("late_answer_after_family_purge_created", () => purgeOfAFamily(false));
  test("late_answer_after_family_purge_moved", () => purgeOfAFamily(true));

  test("family_purge", () => {
    const { a, b, item, note, gone, held } = withNote();
    expect(a.send(gone)).toEqual([wrote(gone, 3)]);
    for (const record of [item, note]) {
      expect(held("purged", record)).toMatchObject({ value: "true", version: gone.id, number: 3 });
    }
    expect(held("parent", note)).toBeUndefined();
    const tombstone = { number: 3, command: gone.id, cells: { purged: true } };
    expect(b.page(2)).toMatchObject({ through: 3, head: 3 });
    expect(b.page(2).changes.toSorted((x, y) => x.kind.localeCompare(y.kind))).toEqual([
      { ...tombstone, record: item, kind: "item", account: alice, time: "2027-01-15T08:00:00Z" },
      { ...tombstone, record: note, kind: "note", account: alice, time: "2027-01-15T08:00:00Z" },
    ]);
  });

  test("change_then_family_purge", () => {
    const { server, a, b, item, note, gone, held } = withNote();
    const b1 = set(item, null, "b1");
    expect(b.send(b1)).toEqual([wrote(b1, 3)]);
    expect(a.send(gone)).toEqual([refused(gone, "conflict")]);
    for (const record of [item, note]) {
      expect(held("purged", record)?.value).toBe("false");
    }
    expect(held("parent", note)?.value).toBe(JSON.stringify(item));
    expect(held("title")?.version).toBe(b1.id);
    expect(server.library(groupId).head).toBe(3);
  });

  test("family_purge_then_change", () => {
    const { a, b, item, note, gone, held } = withNote();
    const b1 = set(item, null, "b1");
    expect(a.send(gone)).toEqual([wrote(gone, 3)]);
    expect(b.send(b1)).toEqual([refused(b1, "gone")]);
    for (const record of [item, note]) {
      expect(held("purged", record)).toMatchObject({ value: "true", version: gone.id });
    }
    expect(held("title")).toBeUndefined();
  });

  test("child_left_then_family_purge", () => {
    const { a, b, item, note, born, gone, held } = withNote();
    const b1 = move(note, null, born);
    expect(b.send(b1)).toEqual([wrote(b1, 3)]);
    expect(a.send(gone)).toEqual([refused(gone, "conflict")]);
    for (const record of [item, note]) {
      expect(held("purged", record)?.value).toBe("false");
    }
    expect(held("parent", note)).toMatchObject({ value: "null", version: b1.id });
  });

  test("last_day", () => {
    const { server, a, b, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    const b1 = set(record, made, "y");
    server.clock = T + 90 * DAY - 1;
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    server.clock = T + 90 * DAY;
    expect(b.send(b1)).toEqual([refused(b1, "expired")]);
  });

  test("ahead", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y", { made: T + DAY });
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
    const a2 = set(record, a1.id, "x", { made: T + DAY + 1 });
    expect(a.send(a2)).toEqual([refused(a2, "early")]);
    server.clock = T + 1;
    expect(a.send(a2)).toEqual([wrote(a2, 3)]);
  });

  test("early_chain", () => {
    const { server, a, record, made, held } = born("item", { title: "x" });
    const a1 = set(record, made, "y", { made: T + DAY + 1 });
    const a2 = set(record, a1.id, "x");
    expect(a.send(a1, a2)).toEqual([refused(a1, "early"), refused(a2, "early")]);
    expect(held("title")?.version).toBe(made);
    server.clock = T + 1;
    expect(a.send(a1, a2)).toEqual([wrote(a1, 2), wrote(a2, 3)]);
  });

  test("expired_then_feed, feed_then_expired and late_answer", () => {
    const { a, a1 } = forgotten();
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    expect(a.page(1)).toMatchObject({ head: 2, changes: [{ number: 2, command: a1.id }] });
  });

  test("expired_then_base", () => {
    const { a, record, a1, held } = forgotten();
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    const a2 = set(record, a1.id, "x", { made: T + 91 * DAY });
    expect(a.send(a2)).toEqual([wrote(a2, 3)]);
    expect(held("title")?.version).toBe(a2.id);
  });

  test("base_then_expired", () => {
    const { a, record, a1 } = forgotten();
    const a2 = set(record, a1.id, "x", { made: T + 91 * DAY });
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 3)]);
  });

  test("clock_back", () => {
    const { server, a, a1 } = forgotten();
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    server.clock = T;
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    expect(server.library(groupId).head).toBe(2);
  });

  test("equal_proves_nothing", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    const a2 = set(record, a1.id, "x");
    server.clock = T + 90 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), refused(a2, "expired")]);
    expect(a.page(0).head).toBe(1);
  });

  test("equal_after_expired", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    const a2 = set(record, a1.id, "x", { made: T + 60 * DAY });
    server.clock = T + 90 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), applied(a2, 1, made)]);
    expect(a.page(0).head).toBe(1);
  });

  test("text_after_edit, text_after_purge and own_text_stays", () => {
    const { server, a, b, record, made } = born("note");
    expect(a.text(record)).toBe(404);
    const b1 = write(record, null, large);
    b.send(b1);
    const [entry] = a.page(1).changes;
    expect(entry).toMatchObject({ command: b1.id, cells: {}, large: ["text"] });
    expect(a.text(record)).toEqual({
      epoch: server.epoch,
      version: b1.id,
      number: 2,
      text: large,
    });
    const b2 = write(record, b1.id, "y");
    b.send(b2);
    expect(a.page(1).changes).toMatchObject([{ command: b2.id, cells: { text: "y" } }]);
    expect(a.text(record)).toMatchObject({ version: b2.id, text: "y" });
    b.send(purge(record, { purged: made, parent: made, text: b2.id }));
    expect(a.text(record)).toBe(404);
  });

  test("text_after_restore", () => {
    const { server, a, b, record } = born("note");
    const before = server.epoch;
    const restore = server.save();
    const b1 = write(record, null, large);
    b.send(b1);
    expect(a.text(record)).toMatchObject({ epoch: before, version: b1.id });
    restore();
    expect(server.epoch).not.toBe(before);
    a.login();
    expect(a.text(record)).toBe(404);
    expect(a.page(0)).toMatchObject({ through: 1, head: 1, changes: [{ number: 1 }] });
  });
  test("rename", () => {
    const { a, b, item, on, both } = withIce();
    const a1 = retag(item, "ice", "snow", on, null);
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    const { changes } = b.page(2);
    expect(changes.map(({ command, cells }) => [command, cells])).toEqual([
      [a1.id, { "tag:ice": false, "tag:snow": true }],
    ]);
    both(a1, 3);
  });

  test("rename_refused_whole", () => {
    const cases = [
      [false, false, false],
      [false, true, false],
      [true, false, false],
      [true, false, true],
    ] as const;
    for (const [pulled, lost, back] of cases) {
      const { a, b, item, on, cell, head } = withIce();
      const [name, first] = back ? ["ice", false] : ["snow", true];
      const b1 = tag(item, name, first, back ? on : null);
      const b2 = tag(item, name, !first, b1.id);
      expect(b.send(b1, b2)).toEqual([wrote(b1, 3), wrote(b2, 4)]);
      if (pulled) {
        const page = a.page(2);
        expect([page.through, entriesOf(page)]).toEqual([
          4,
          [[b2.id, { [`tag:${name}`]: !first }]],
        ]);
      }
      const a1 = retag(item, "ice", "snow", on, null);
      for (let n = lost ? 2 : 1; n > 0; n -= 1) {
        expect(a.send(a1)).toEqual([refused(a1, "conflict")]);
      }
      const versions = [cell("ice")?.version, cell("snow")?.version];
      expect(versions).toEqual(back ? [b2.id, undefined] : [on, b2.id]);
      expect(head()).toBe(4);
    }
  });

  test("late_removal", () => {
    const { a, b, item, on, both } = withIce();
    const b1 = tag(item, "snow", true, null);
    expect(b.send(b1)).toEqual([wrote(b1, 3)]);
    const a1 = retag(item, "ice", "snow", on, null);
    expect(a.send(a1)).toEqual([wrote(a1, 4)]);
    const b2 = tag(item, "snow", false, b1.id);
    expect(b.send(b2)).toEqual([refused(b2, "conflict")]);
    both(a1, 4);
  });

  test("rename_twice", () => {
    const { a, b, item, on, both } = withIce();
    const a1 = retag(item, "ice", "snow", on, null);
    const b1 = retag(item, "ice", "snow", on, null);
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    both(b1, 4);
  });

  test("name_taken_off", () => {
    const { a, b, item, a1, cell, head } = withRename();
    const b1 = tag(item, "snow", false, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    expect(cell("ice")).toMatchObject({ value: "false", version: a1.id });
    expect(cell("snow")).toMatchObject({ value: "false", version: b1.id });
    const a2 = tag(item, "snow", false, a1.id);
    expect(a.send(a2)).toEqual([applied(a2, 4, b1.id)]);
    expect(head()).toBe(4);
  });

  test("name_taken_off_after_rewrite", () => {
    const { b, item, a1, cell } = withRename();
    const b1 = tag(item, "snow", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    const b2 = tag(item, "snow", false, b1.id);
    expect(b.send(b2)).toEqual([wrote(b2, 5)]);
    expect(cell("ice")).toMatchObject({ value: "false", version: a1.id });
    expect(cell("snow")).toMatchObject({ value: "false", version: b2.id });
  });

  test("rename_proved_by_new_name", () => {
    const { a, b, item, on, a1 } = withRename();
    addTags(b, item, "other", 20);
    const b1 = tag(item, "ice", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 2004)]);
    const copy = new Map<string, CommandId>();
    const pull = (after: number, through: number) => {
      const page = a.page(after);
      expect([page.through, page.head]).toEqual([through, 2004]);
      for (const { command, cells } of page.changes) {
        for (const name of Object.keys(cells)) {
          copy.set(name, command);
        }
      }
      return page;
    };
    const first = pull(2, 1002);
    expect(entriesOf(first).filter(([command]) => command === a1.id)).toEqual([
      [a1.id, { "tag:snow": true }],
    ]);
    const second = pull(1002, 2002);
    expect(entriesOf(second).filter(([command]) => command === a1.id)).toEqual([]);
    expect([copy.get("tag:ice"), copy.get("tag:snow")]).toEqual([undefined, a1.id]);
    const a2 = tag(item, "ice", false, copy.get("tag:ice") ?? on);
    expect(a.send(a2)).toEqual([refused(a2, "conflict")]);
    expect(entriesOf(pull(2002, 2004)).at(-1)).toEqual([b1.id, { "tag:ice": true }]);
  });

  test("rename_proved_by_removal", () => {
    const { server, a, item, on, a1 } = withRename();
    const a2 = tag(item, "snow", false, a1.id, T + 60 * DAY);
    server.clock = T + 91 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 4)]);
    const a3 = tag(item, "ice", false, on, T + 91 * DAY);
    expect(a.send(a3)).toEqual([applied(a3, 3, a1.id)]);
  });

  test("rename_proved_through_removal", () => {
    const { server, a, item, a1, cell } = withRename();
    server.clock = T + 30 * DAY;
    const a2 = tag(item, "snow", false, a1.id, T + 30 * DAY);
    expect(a.send(a1, a2)).toEqual([wrote(a1, 3), wrote(a2, 4)]);
    const a3 = tag(item, "snow", true, a2.id, T + 100 * DAY);
    server.clock = T + 121 * DAY;
    expect(a.send(a1, a2, a3)).toEqual([
      refused(a1, "expired"),
      refused(a2, "expired"),
      wrote(a3, 5),
    ]);
    expect(cell("ice")).toMatchObject({ value: "false", version: a1.id });
    const page = a.page(2);
    expect([page.through, page.head]).toEqual([5, 5]);
    expect(entriesOf(page)).toEqual([
      [a1.id, { "tag:ice": false }],
      [a3.id, { "tag:snow": true }],
    ]);
  });

  test("rename_proved_after_both_cells_changed", () => {
    const { server, a, b, item, on, a1 } = withRename();
    const b1 = tag(item, "ice", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    addTags(b, item, "other", 10);
    const a2 = tag(item, "snow", false, a1.id, T + 60 * DAY);
    server.clock = T + 91 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 1005)]);
    const a3 = tag(item, "ice", false, on, T + 91 * DAY);
    expect(a.send(a3)).toEqual([refused(a3, "conflict")]);
    const first = a.page(2);
    expect([first.through, first.head]).toEqual([1003, 1005]);
    expect(
      entriesOf(first).filter(([, cells = {}]) => "tag:ice" in cells || "tag:snow" in cells),
    ).toEqual([[b1.id, { "tag:ice": true }]]);
    const second = a.page(1003);
    expect([second.through, second.head]).toEqual([1005, 1005]);
    expect(entriesOf(second).at(-1)).toEqual([a2.id, { "tag:snow": false }]);
  });

  test("rename_unproved_when_new_name_changed", () => {
    const { server, a, b, item, a1, head } = withRename();
    addTags(b, item, "other", 10);
    const b1 = tag(item, "snow", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 1004)]);
    const a2 = tag(item, "snow", false, a1.id, T + 60 * DAY);
    server.clock = T + 91 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), refused(a2, "conflict")]);
    expect(head()).toBe(1004);
    const first = a.page(2);
    expect(first.through).toBe(1002);
    expect(entriesOf(first).filter(([command]) => command === a1.id)).toEqual([
      [a1.id, { "tag:ice": false }],
    ]);
    const second = a.page(1002);
    expect([second.through, entriesOf(second).at(-1)]).toEqual([
      1004,
      [b1.id, { "tag:snow": true }],
    ]);
  });

  test("equal_edit_on_the_copy", () => {
    const { server, a, b, item, on, a1 } = withRename();
    const b1 = tag(item, "ice", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    server.clock = T + 91 * DAY;
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    const a2 = tag(item, "snow", false, a1.id, T + 91 * DAY);
    expect(a.send(a2)).toEqual([wrote(a2, 5)]);
    const a3 = tag(item, "ice", true, on, T + 91 * DAY);
    expect(a.send(a3)).toEqual([applied(a3, 4, b1.id)]);
  });

  test("answer_after_whole_page", () => {
    const { server, a, b, item, a1 } = withRename();
    const b1 = tag(item, "ice", true, a1.id);
    expect(b.send(b1)).toEqual([wrote(b1, 4)]);
    const a2 = tag(item, "snow", false, a1.id, T + 60 * DAY);
    server.clock = T + 91 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 5)]);
    expect(entriesOf(b.page(3))).toEqual([
      [b1.id, { "tag:ice": true }],
      [a2.id, { "tag:snow": false }],
    ]);
    const b2 = tag(item, "snow", true, a2.id, T + 91 * DAY);
    expect(b.send(b2)).toEqual([wrote(b2, 6)]);
    const page = a.page(2);
    expect([page.through, page.head]).toEqual([6, 6]);
    expect(entriesOf(page)).toEqual([
      [b1.id, { "tag:ice": true }],
      [b2.id, { "tag:snow": true }],
    ]);
  });

  test("later_edit_in_the_answer", () => {
    for (const unrelated of [false, true]) {
      const { server, a, b, item, a1, cell } = withRename();
      server.clock = T + 60 * DAY;
      const a2 = tag(item, "snow", false, a1.id, T + 60 * DAY);
      expect(a.send(a1, a2)).toEqual([wrote(a1, 3), wrote(a2, 4)]);
      const b1 = tag(item, "ice", true, a1.id, T + 60 * DAY);
      expect(b.send(b1)).toEqual([wrote(b1, 5)]);
      server.clock = T + 91 * DAY;
      const held = a.page(2);
      const a3 = tag(item, "frost", true, null, T + 91 * DAY);
      const answer = [refused(a1, "expired"), wrote(a2, 4), ...(unrelated ? [wrote(a3, 6)] : [])];
      expect(a.send(a1, a2, ...(unrelated ? [a3] : []))).toEqual(answer);
      expect([held.through, held.head]).toEqual([5, 5]);
      expect(entriesOf(held)).toEqual([
        [a2.id, { "tag:snow": false }],
        [b1.id, { "tag:ice": true }],
      ]);
      expect(cell("ice")).toMatchObject({ value: "true", version: b1.id });
    }
  });

  test("rename_early_then_late", () => {
    const { server, a, item, on, both } = withIce();
    const a1 = retag(item, "ice", "snow", on, null, T + 2 * DAY);
    expect(a.send(a1)).toEqual([refused(a1, "early")]);
    server.clock = T + DAY;
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    server.clock = T + 93 * DAY;
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    both(a1, 3);
  });

  test("equal_edit_after_rename", () => {
    const { b, item, a1, both, head } = withRename();
    const b1 = tag(item, "snow", true, null);
    expect(b.send(b1)).toEqual([applied(b1, 3, a1.id)]);
    expect(head()).toBe(3);
    both(a1, 3);
  });

  test("half_rename_under_later_edit", () => {
    const { a, b, item, on, cell } = withIce();
    const a1 = tag(item, "snow", true, null);
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    const b1 = retag(item, "ice", "snow", on, null);
    const b2 = tag(item, "ice", true, b1.id);
    expect(b.send(b1, b2)).toEqual([wrote(b1, 4), wrote(b2, 5)]);
    expect(cell("ice")).toMatchObject({ value: "true", version: b2.id, number: 5 });
    expect(cell("snow")).toMatchObject({ value: "true", version: b1.id, number: 4 });
  });

  test("rename_proves_no_base", () => {
    for (const third of [false, true]) {
      const { server, a, b, item, on, cell } = withIce();
      const a1 = retag(item, "ice", "snow", on, null);
      const b1 = tag(item, "snow", true, null);
      const b2 = tag(item, "snow", false, b1.id);
      expect(b.send(b1, b2)).toEqual([wrote(b1, 3), wrote(b2, 4)]);
      const [to, toBase] = third ? ["frost", null] : ["ice", a1.id];
      const a2 = retag(item, "snow", to, a1.id, toBase, T + 60 * DAY);
      server.clock = T + 90 * DAY;
      expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 5)]);
      const page = a.page(2);
      expect([page.through, page.head]).toEqual([5, 5]);
      expect(entriesOf(page)).toEqual([[a2.id, { "tag:snow": false, [`tag:${to}`]: true }]]);
      expect(cell("ice")?.value).toBe("true");
      expect(cell("ice")?.version).not.toBe(a1.id);
      expect(cell("snow")?.version).toBe(a2.id);
      if (!third) {
        expect(cell("ice")).toMatchObject({ value: "true", version: a2.id, number: 5 });
        expect(cell("snow")).toMatchObject({ value: "false", version: a2.id, number: 5 });
      }
    }
  });

  test("rename_back_hides_applied", () => {
    const { server, a, item, a1, cell } = withRename();
    const a2 = retag(item, "snow", "ice", a1.id, a1.id, T + 60 * DAY);
    server.clock = T + 91 * DAY;
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 4)]);
    const page = a.page(2);
    expect([page.through, page.head]).toEqual([4, 4]);
    expect(entriesOf(page)).toEqual([[a2.id, { "tag:snow": false, "tag:ice": true }]]);
    expect([cell("ice")?.version, cell("snow")?.version]).toEqual([a2.id, a2.id]);
  });

  test("rename_is_not_replaced", () => {
    const { a, item, on, cell } = withIce();
    const a1 = retag(item, "ice", "snow", on, null);
    const a2 = tag(item, "ice", true, a1.id);
    expect(a.send(a1, a2)).toEqual([wrote(a1, 3), wrote(a2, 4)]);
    expect(cell("ice")).toMatchObject({ value: "true", version: a2.id });
    expect(cell("snow")).toMatchObject({ value: "true", version: a1.id });
  });

  test("rename_held_behind_new_name", () => {
    const { a, item, on, both, head } = withIce();
    const a1 = tag(item, "snow", true, null);
    const a2 = retag(item, "ice", "snow", on, a1.id);
    expect(a.send(a1, a2)).toEqual([wrote(a1, 3), wrote(a2, 4)]);
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    expect(a.send(a2)).toEqual([wrote(a2, 4)]);
    expect(head()).toBe(4);
    both(a2, 4);
  });
});

describe("what API.md says beyond the traces", () => {
  test("a rename into its own name is invalid, and changes nothing", () => {
    const { a, item, on, cell, head } = withIce();
    const same = retag(item, "ice", "ice", on, on);
    expect(a.send(same)).toEqual([invalid(same, "field")]);
    const paint = {
      id: idAt<CommandId>(T),
      type: "tag.color",
      tag: "ice",
      color: "#112233",
      base: null,
    };
    expect(a.send(paint as Command)).toEqual([wrote(paint as Command, 3)]);
    const recolor = {
      ...{ id: idAt<CommandId>(T), type: "tag.recolor", tag: "ice", to: "ice" },
      ...{ color: "#112233", base: paint.id, to_base: paint.id },
    } as Command;
    expect(a.send(recolor)).toEqual([invalid(recolor, "field")]);
    expect([cell("ice"), head()]).toMatchObject([{ value: "true", version: on }, 3]);
  });

  test("a rename into its own name waits for the time and the commands it builds on, and its refusal is kept", () => {
    const { a, item, on } = withIce();
    const early = retag(item, "ice", "snow", on, null, T + 2 * DAY);
    const same = retag(item, "ice", "ice", on, early.id);
    expect(a.send(early, same)).toEqual([refused(early, "early"), refused(same, "early")]);
    const now = retag(item, "ice", "ice", on, null);
    expect(a.send(now)).toEqual([invalid(now, "field")]);
    expect(a.send({ ...now, tag: "snow", to: "snow" } as Command)).toEqual([
      invalid(now, "reused"),
    ]);
  });

  test("an outcome is repeated for 91 days", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    a.send(a1);
    server.clock = T + 91 * DAY - 1;
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
  });

  test("a command names its record, its cell and its value for good", () => {
    const { a, b, record } = born("item");
    const a1 = set(record, null, "a1");
    a.send(a1);
    const other = { ...a1, value: "a2" } as Command;
    expect(a.send(other)).toEqual([invalid(other, "reused")]);
    expect(b.send(a1)).toEqual([invalid(a1, "reused")]);
    expect(a.send({ ...a1, base: idAt(T) } as Command)).toEqual([wrote(a1, 2)]);
  });

  test("an id of another version than 7 is invalid", () => {
    const { a, record } = born("item");
    const four = { ...set(record, null, "a"), id: "0b7c5b0e-3d3b-4c55-9d5e-7a2c9e4d6b35" };
    expect(a.send(four as Command)).toEqual([invalid(four as Command, "id")]);
  });

  test("the kinds of the records have to fit", () => {
    const { a, record: item } = born("item");
    const [note, collection, inner] = [idAt<RecordId>(T), idAt<RecordId>(T), idAt<RecordId>(T)];
    const outer = create("collection", collection);
    const child = create("collection", inner, collection);
    a.send(create("note", note), outer, child);
    const wrong: [Command, Rule][] = [
      [set(note, null, "a"), "kind"],
      [move(item, collection, outer.id), "kind"],
      [move(note, collection, outer.id), "parent"],
      [create("note", idAt(T), collection), "parent"],
      [move(collection, collection, outer.id), "cycle"],
      [move(collection, inner, outer.id), "cycle"],
      [
        { id: idAt(T), type: "item.collect", item, collection: note, present: true, base: null },
        "kind",
      ],
    ];
    expect(a.send(...wrong.map(([command]) => command))).toEqual(
      wrong.map(([command, rule]) => invalid(command, rule)),
    );
  });

  test("a record takes cells up to the number that a purge reads, and keeps one for the trash", () => {
    const { a, record: item } = born("item");
    const [above, shelf] = [idAt<RecordId>(T), idAt<RecordId>(T)];
    const tag = (name: string, present: boolean, base: CommandId | null = null): Command => ({
      id: idAt(T),
      type: "item.tag",
      item,
      tag: name,
      present,
      base,
    });
    const trash = (trashed: boolean, base: CommandId | null): Command => ({
      id: idAt(T),
      type: "record.trash",
      record: item,
      trashed,
      base,
    });
    const tags = Array.from({ length: limits.purgedCells - 3 }, (_, n) => tag(`t${n}`, true));
    a.send(create("item", above), create("collection", shelf));
    for (let from = 0; from < tags.length; from += limits.commands) {
      a.send(...tags.slice(from, from + limits.commands));
    }
    const last = tag("last", true);
    const head = 3 + tags.length;
    expect(a.send(last)).toEqual([wrote(last, head + 1)]);
    const over: Command[] = [
      tag("one more", true),
      tag("never there", false),
      { id: idAt(T), type: "item.collect", item, collection: shelf, present: true, base: null },
      { id: idAt(T), type: "item.link", item: above, other: item, present: true, base: null },
      set(item, null, "first"),
    ];
    expect(a.send(...over)).toEqual(over.map((command) => invalid(command, "cells")));
    const [trashed, late] = [trash(true, null), tag("late", true)];
    expect(a.send(trashed, late)).toEqual([wrote(trashed, head + 2), invalid(late, "cells")]);
    const [removed, restored] = [tag("last", false, last.id), trash(false, trashed.id)];
    expect(a.send(removed, restored)).toEqual([
      wrote(removed, head + 3),
      wrote(restored, head + 4),
    ]);
  });

  test("a membership needs the other record only while it is set", () => {
    const { a, record: item } = born("item");
    const nowhere = idAt<RecordId>(T);
    const add: Command = {
      id: idAt(T),
      type: "item.collect",
      item,
      collection: nowhere,
      present: true,
      base: null,
    };
    const remove: Command = { ...add, id: idAt(T), present: false };
    expect(a.send(add, remove)).toEqual([refused(add, "gone"), wrote(remove, 2)]);
  });

  test("a file that nobody uploaded is missing, unless the base is stale", () => {
    const { a, record: item } = born("item");
    const attachment = idAt<RecordId>(T);
    const file = (base: CommandId | null) =>
      ({
        id: idAt(T),
        type: "attachment.set_file",
        attachment,
        sha256: "ab".repeat(32),
        size: 1,
        filename: "a.pdf",
        content_type: "application/pdf",
        base,
      }) as Command;
    const [first, stale] = [file(null), file(idAt(T))];
    a.send(create("attachment", attachment, item));
    expect(a.send(first, stale)).toEqual([
      refused(first, "file_missing"),
      refused(stale, "conflict"),
    ]);
  });

  test("a file comes to a library from its own rows and its own posts, not from another's", () => {
    const server = modelServer(T);
    const home = "0d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b01" as LibraryId;
    server.open(groupId, "group");
    server.open(home, "personal");
    server.admit(groupId, alice, true);
    server.admit(home, alice, true);
    const sha256 = "ab".repeat(32) as Sha256;
    const statusOf = (reply: { kind: "refused"; status: number } | { kind: "unanswered" }) =>
      reply.kind === "refused" ? reply.status : 0;
    const ask = (library: LibraryId) => {
      const reply = server.answer(alice, "askUpload", {
        params: { library },
        body: { sha256, size: 1 },
      });
      return reply.kind === "answer" ? reply.answer : statusOf(reply);
    };
    const form = (library: LibraryId) => {
      const asked = ask(library);
      if (typeof asked === "number" || !("upload" in asked)) {
        throw new Error(JSON.stringify(asked));
      }
      return asked;
    };
    const finish = (library: LibraryId, upload: UploadId) => {
      const reply = server.answer(alice, "finishUpload", { params: { library, upload } });
      return reply.kind === "answer" ? reply.answer : statusOf(reply);
    };
    const attach = (library: LibraryId) => {
      const attachment = idAt<RecordId>(T);
      const send = (command: Command) => {
        const reply = server.answer(alice, "commands", {
          params: { library },
          body: { epoch: server.epoch, commands: [command] },
        });
        return reply.kind === "answer" ? reply.answer.outcomes[0]?.result : statusOf(reply);
      };
      send(create("attachment", attachment));
      return send({
        id: idAt(T),
        type: "attachment.set_file",
        attachment,
        sha256,
        size: 1,
        filename: "a.pdf",
        content_type: "application/pdf",
        base: null,
      });
    };

    const first = form(groupId);
    expect(server.post(first.form, sha256, 1)).toBe(201);
    expect(finish(groupId, first.upload)).toMatchObject({ finished: true });
    expect(attach(groupId)).toBe("applied");
    expect(ask(groupId)).toEqual({ present: true });

    const second = form(home);
    expect(finish(home, second.upload)).toBe(409);
    expect(attach(home)).toBe("file_missing");
    expect(server.post(second.form, sha256, 1)).toBe(201);
    const answer = finish(home, second.upload);
    expect(server.post(first.form, sha256, 1)).toBe(201);
    server.clock += 1000;
    expect(finish(home, second.upload)).toEqual(answer);
    expect(attach(home)).toBe("applied");
  });

  test("a link is on the item with the lower id", () => {
    const { a, record: low, server } = born("item");
    const high = idAt<RecordId>(T);
    const link: Command = {
      id: idAt(T),
      type: "item.link",
      item: high,
      other: low,
      present: true,
      base: null,
    };
    a.send(create("item", high), link);
    expect(server.held(groupId, low, `link:${high}`)?.version).toBe(link.id);
  });

  test("the colour of a tag is on the library", () => {
    const { a, server } = open();
    const color: Command = {
      id: idAt(T),
      type: "tag.color",
      tag: "to read",
      color: "#aa0000",
      base: null,
    };
    expect(a.send(color)).toEqual([wrote(color, 1)]);
    expect(server.held(groupId, groupId, "color:to read")?.value).toBe('"#aa0000"');
    expect(a.page(0).changes).toMatchObject([
      { kind: "library", record: groupId, cells: { "color:to read": "#aa0000" } },
    ]);
  });

  test("the colour of a tag moves to another name in one entry, or not at all", () => {
    const { a, b, server } = open();
    const held = (tag: string) => server.held(groupId, groupId, `color:${tag}`);
    const color: Command = {
      id: idAt(T),
      type: "tag.color",
      tag: "ice",
      color: "#aa0000",
      base: null,
    };
    expect(a.send(color)).toEqual([wrote(color, 1)]);
    const recolor = (base: CommandId | null, toBase: CommandId | null): Command => ({
      id: idAt(T),
      type: "tag.recolor",
      ...{ tag: "ice", to: "snow", color: "#aa0000", base, to_base: toBase },
    });
    const blue: Command = {
      id: idAt(T),
      type: "tag.color",
      tag: "snow",
      color: "#0000aa",
      base: null,
    };
    expect(b.send(blue)).toEqual([wrote(blue, 2)]);
    const stale = recolor(color.id, null);
    expect(a.send(stale)).toEqual([refused(stale, "conflict")]);
    expect([held("ice")?.value, held("snow")?.value]).toEqual(['"#aa0000"', '"#0000aa"']);
    const moved = recolor(color.id, blue.id);
    expect(a.send(moved)).toEqual([wrote(moved, 3)]);
    expect(a.page(2).changes).toEqual([
      expect.objectContaining({
        number: 3,
        command: moved.id,
        record: groupId,
        cells: { "color:ice": null, "color:snow": "#aa0000" },
      }),
    ]);
  });

  test("the colours of a library are not bound by the number that bounds a record", () => {
    const { a } = open();
    const color = (tag: string): Command => ({
      id: idAt(T),
      type: "tag.color",
      tag,
      color: "#aa0000",
      base: null,
    });
    const colours = Array.from({ length: limits.purgedCells - 1 }, (_, n) => color(`c${n}`));
    for (let from = 0; from < colours.length; from += limits.commands) {
      a.send(...colours.slice(from, from + limits.commands));
    }
    for (const n of [1, 2, 3]) {
      const more = color(`more ${n}`);
      const bin: Command = {
        id: idAt(T),
        type: "record.trash",
        record: groupId as string as RecordId,
        trashed: true,
        base: null,
      };
      expect(a.send(more, bin)).toEqual([wrote(more, colours.length + n), refused(bin, "gone")]);
    }
  });

  test("what builds on an early creation is early", () => {
    const { a, record } = born("item");
    const [item, collection, note] = [idAt<RecordId>(T), idAt<RecordId>(T), idAt<RecordId>(T)];
    const soon = () => idAt<CommandId>(T + 2 * DAY);
    const early = [
      create("item", item, null, {}, soon()),
      create("collection", collection, null, {}, soon()),
      set(item, null, "a"),
      create("note", note, item),
      set(note, null, "a"),
      { id: idAt(T), type: "item.collect", item: record, collection, present: true, base: null },
      purge(item, {}),
    ] as Command[];
    expect(a.send(...early)).toEqual(early.map((command) => refused(command, "early")));
  });

  test("a rename that builds on an early command through either version is early", () => {
    const { a, item, on } = withIce();
    const soon = tag(item, "snow", true, null, T + 2 * DAY);
    const renames = [
      retag(item, "ice", "snow", on, soon.id),
      retag(item, "snow", "rain", soon.id, null),
    ];
    expect(a.send(soon, ...renames)).toEqual(
      [soon, ...renames].map((one) => refused(one, "early")),
    );
  });

  test("a repeated rename gets its first outcome whatever versions it names", () => {
    const { a, item, on } = withIce();
    const a1 = retag(item, "ice", "snow", on, null);
    expect(a.send(a1)).toEqual([wrote(a1, 3)]);
    expect(a.send({ ...a1, base: null, to_base: on } as Command)).toEqual([wrote(a1, 3)]);
    expect(a.send({ ...a1, to: "rain" } as Command)).toEqual([invalid(a1, "reused")]);
  });

  test("a rename counts twice in the names and cells of a request", () => {
    const { a, item, on } = withIce();
    const many = Array.from({ length: limits.commands - 1 }, (_, n) =>
      create(
        "item",
        idAt<RecordId>(T),
        null,
        Object.fromEntries(Array.from({ length: n === 0 ? 202 : 201 }, (_, m) => [`f${m}`, ""])),
      ),
    );
    const last = (command: Command) => {
      const reply = a.send(...many, command);
      return reply.at(-1)?.result;
    };
    expect(() => last(retag(item, "ice", "snow", on, null))).toThrow(/413/);
    expect(last(tag(item, "rain", true, null))).toBe("applied");
  });

  test("a denied command stays denied", () => {
    const { server, a, b, record } = born("item");
    const b1 = set(record, null, "b1");
    server.admit(groupId, bob, false);
    expect(b.send(b1)).toEqual([refused(b1, "denied")]);
    server.admit(groupId, bob, true);
    expect(b.send(b1)).toEqual([refused(b1, "denied")]);
    expect(a.page(0).head).toBe(1);
  });

  test("the digest of a purge is the one of the document", () => {
    const made = "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70" as CommandId;
    const digest = digestOf([
      ["type", made],
      ["title", "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35" as CommandId],
      ["tag:to read", "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92" as CommandId],
      ["purged", made],
    ]);
    expect(digest).toBe("54e51999ee2ed2e4b58e7e025595771f402bc166946d38b8e56df84521621457");
  });

  test("the digest of a family is the one of the document", () => {
    const made = "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70" as CommandId;
    const [paper, note] = [
      "01a28dbf-9c2d-7b15-a8f4-3e6d1c9b5a72" as RecordId,
      "01a28dc0-1f4e-7c3a-9d52-6b8e0a7f4c19" as RecordId,
    ];
    const [filed, written] = [
      "01a28dbf-9c2e-7d40-b7a5-4f8e2d0c6b93" as CommandId,
      "01a28dc0-1f4f-7a81-8e63-2c9d5b7a1f04" as CommandId,
    ];
    const digest = digestOf(
      [
        ["type", made],
        ["title", "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35" as CommandId],
        ["tag:to read", "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92" as CommandId],
        ["purged", made],
      ],
      [
        [note, ["purged", "parent", "text"].map((name) => [name, written] as const)],
        [paper, ["parent", "purged"].map((name) => [name, filed] as const)],
      ],
    );
    expect(digest).toBe("94db7f048a0c1524e2ade354ff1abc3deca554c9d2f84c379c35ebb3e2ae960a");
  });

  test("a purge takes the records below under one number, also those below them", () => {
    const { a, b, item, note, paper, mark, seen, held } = withFamily();
    const other = create("item", idAt<RecordId>(T));
    a.send(other);
    const below = [
      [note, seen.note],
      [paper, seen.paper],
      [mark, seen.mark],
    ] as const;
    const gone = purge(item, seen.item, idAt(T), below);
    expect(a.send(gone)).toEqual([wrote(gone, 6)]);
    for (const record of [item, note, paper, mark]) {
      expect(held("purged", record)).toMatchObject({ value: "true", version: gone.id, number: 6 });
      expect(held("parent", record)).toBeUndefined();
    }
    expect(b.page(5).changes.map(({ record, cells }) => [record, cells])).toEqual(
      [item, note, paper, mark].map((record) => [record, { purged: true }]),
    );
    const late = write(note, seen.note.text, "u");
    const into = { ...create("note", idAt<RecordId>(T), item) };
    expect(b.send(late, into)).toEqual([refused(late, "gone"), refused(into, "gone")]);
    expect(held("purged", (other as { item: RecordId }).item)?.value).toBe("false");
  });

  test("a note holds attachments, and they go with it", () => {
    const { a, item, note, paper, mark, seen, held } = withFamily();
    const image = idAt<RecordId>(T);
    const wrong = [create("note", idAt(T), note), create("attachment", idAt(T), paper)];
    expect(a.send(...wrong)).toEqual(wrong.map((command) => invalid(command, "parent")));
    const born = create("attachment", image, note, { title: "a.png" });
    expect(a.send(born)).toEqual([wrote(born, 5)]);
    const { id } = born;
    const gone = purge(note, seen.note, idAt(T), [[image, { purged: id, parent: id, title: id }]]);
    expect(a.send(gone)).toEqual([wrote(gone, 6)]);
    const lives = (record: RecordId) => held("purged", record)?.value;
    expect([note, image].map(lives)).toEqual(["true", "true"]);
    expect([item, paper, mark].map(lives)).toEqual(["false", "false", "false"]);
  });

  test("below a note is an image, which holds nothing and stays there", () => {
    const { a, item, note, paper, seen, held } = withFamily();
    const image = idAt<RecordId>(T);
    const born = create("attachment", image, note, { title: "a.png" });
    expect(a.send(born)).toEqual([wrote(born, 5)]);
    const file = (attachment: RecordId, content_type: string): Command => ({
      id: idAt(T),
      type: "attachment.set_file",
      attachment,
      sha256: "a".repeat(64) as Sha256,
      size: 3,
      filename: "a",
      content_type,
      base: null,
    });
    const line: Command = {
      id: idAt(T),
      type: "annotation.create",
      annotation: idAt(T),
      parent: image,
      values: {},
    };
    const wrong = [
      file(image, "application/pdf"),
      file(image, "IMAGE/png"),
      line,
      move(image, item, born.id),
      move(image, null, born.id),
      move(paper, note, seen.paper.parent),
    ];
    expect(a.send(...wrong)).toEqual(wrong.map((command) => invalid(command, "parent")));
    const taken = [file(image, "image/png"), file(paper, "application/pdf")];
    expect(a.send(...taken)).toEqual(taken.map((command) => refused(command, "file_missing")));
    expect(held("parent", image)?.value).toBe(JSON.stringify(note));
    expect(held("parent", paper)?.value).toBe(JSON.stringify(item));
  });

  test("below a note is no link, and an image moves to the note that it is below", () => {
    const { a, item, note, paper, held } = withFamily();
    const image = idAt<RecordId>(T);
    const born = create("attachment", image, note, { title: "a.png" });
    expect(a.send(born)).toEqual([wrote(born, 5)]);
    const url = "https://example.org/paper";
    const address = (attachment: RecordId, value: string): Command => ({
      id: idAt(T),
      type: "attachment.set",
      attachment,
      field: "url",
      value,
      base: null,
    });
    const wrong = [create("attachment", idAt(T), note, { url }), address(image, url)];
    expect(a.send(...wrong)).toEqual(wrong.map((command) => invalid(command, "parent")));
    const taken = [
      create("attachment", idAt(T), note, { url: "" }),
      address(image, ""),
      create("attachment", idAt(T), item, { url }),
      address(paper, url),
    ];
    expect(a.send(...taken)).toEqual(taken.map((command, n) => wrote(command, n + 6)));
    const [repeat, again] = [move(image, note, null), move(image, note, born.id)];
    expect(a.send(repeat, again)).toEqual([applied(repeat, 5, born.id), wrote(again, 10)]);
    expect(held("parent", image)?.value).toBe(JSON.stringify(note));
  });

  test("a purge of a record below leaves the records above and beside it", () => {
    const { a, item, note, paper, mark, seen, held } = withFamily();
    const part = purge(paper, seen.paper, idAt(T), [[mark, seen.mark]]);
    expect(a.send(part)).toEqual([wrote(part, 5)]);
    expect([paper, mark].map((record) => held("purged", record)?.value)).toEqual(["true", "true"]);
    expect([item, note].map((record) => held("purged", record)?.value)).toEqual(["false", "false"]);
    const last = purge(item, seen.item, idAt(T), [[note, seen.note]]);
    expect(a.send(last)).toEqual([wrote(last, 6)]);
  });

  test("the digest of a purge names the cells of the records below", () => {
    const { a, b, item, note, paper, mark, seen, held } = withFamily();
    const below = [
      [note, seen.note],
      [paper, seen.paper],
      [mark, seen.mark],
    ] as const;
    const alone = purge(item, seen.item);
    const b1 = write(note, seen.note.text, "u");
    const stale = purge(item, seen.item, idAt(T), below);
    expect(a.send(alone)).toEqual([refused(alone, "conflict")]);
    expect(b.send(b1)).toEqual([wrote(b1, 5)]);
    expect(a.send(stale)).toEqual([refused(stale, "conflict")]);
    expect(held("text", note)?.version).toBe(b1.id);
    const without = purge(item, seen.item, idAt(T), [
      [paper, seen.paper],
      [mark, seen.mark],
    ]);
    expect(a.send(without)).toEqual([refused(without, "conflict")]);
    const whole = purge(item, seen.item, idAt(T), [
      [note, { ...seen.note, text: b1.id }],
      [paper, seen.paper],
      [mark, seen.mark],
    ]);
    expect(a.send(whole)).toEqual([wrote(whole, 6)]);
  });

  test("a purge is early when an early command touches a record below", () => {
    const { server, a, item, note, paper, mark, seen } = withFamily();
    const soon = () => idAt<CommandId>(T + 2 * DAY);
    const below = [
      [note, seen.note],
      [paper, seen.paper],
      [mark, seen.mark],
    ] as const;
    const gone = purge(item, seen.item, idAt(T), below);
    const stray = idAt<RecordId>(T);
    const top = create("note", stray);
    a.send(top);
    const part = purge(paper, seen.paper, soon(), [[mark, seen.mark]]);
    const early: Command[] = [
      { ...write(note, seen.note.text, "u"), id: soon() },
      create("note", idAt<RecordId>(T), item, {}, soon()),
      { id: soon(), type: "annotation.create", annotation: idAt(T), parent: paper, values: {} },
      { ...move(stray, item, top.id), id: soon() },
      part,
    ];
    for (const first of early) {
      expect(a.send(first, gone)).toEqual([refused(first, "early"), refused(gone, "early")]);
    }
    const leaf = purge(mark, seen.mark);
    expect(a.send(part, leaf)).toEqual([refused(part, "early"), refused(leaf, "early")]);
    const beside = { ...write(stray, null, "u"), id: soon() };
    expect(server.library(groupId).head).toBe(5);
    expect(a.send(beside, gone)).toEqual([refused(beside, "early"), wrote(gone, 6)]);
  });

  test("a family that enters a purged record in the same request goes with it", () => {
    const { a, record: item, made, held } = born("item");
    const [paper, mark] = [idAt<RecordId>(T), idAt<RecordId>(T)];
    const filed = create("attachment", paper);
    const marked: Command = {
      id: idAt(T),
      type: "annotation.create",
      annotation: mark,
      parent: paper,
      values: {},
    };
    a.send(filed, marked);
    const enters = move(paper, item, filed.id);
    const gone = purge(item, { purged: made }, idAt(T), [
      [paper, { purged: filed.id, parent: enters.id }],
      [mark, { purged: marked.id, parent: marked.id }],
    ]);
    expect(a.send(enters, gone)).toEqual([wrote(enters, 4), wrote(gone, 5)]);
    expect([item, paper, mark].map((record) => held("purged", record)?.value)).toEqual(
      Array(3).fill("true"),
    );
  });

  test("the purges of a request read 10,000 cells at most, the records below included", () => {
    const { a, record: item, made, held } = born("item", { title: "x" });
    const notes = Array.from({ length: 3_333 }, () => idAt<RecordId>(T));
    const births = notes.map((note) => create("note", note, item, { text: "t" }));
    for (let from = 0; from < births.length; from += limits.commands) {
      a.send(...births.slice(from, from + limits.commands));
    }
    const sight = (birth: Command | undefined) => {
      const id = (birth as Command).id;
      return { purged: id, parent: id, text: id };
    };
    const top = { purged: made, title: made };
    const below = notes.map((note, n) => [note, sight(births[n])] as const);
    const whole = purge(item, top, idAt(T), below);
    expect(() => a.send(whole)).toThrow(/413/);
    expect(held("purged")?.value).toBe("false");
    const first = purge(notes[0] as RecordId, sight(births[0]));
    const rest = purge(item, top, idAt(T), below.slice(1));
    expect(() => a.send(first, rest)).toThrow(/413/);
    expect(a.send(first)).toMatchObject([{ result: "applied" }]);
    const stray = idAt<RecordId>(T);
    const alone = create("note", stray, null, { text: "t" });
    a.send(alone);
    const enters = { ...move(stray, item, alone.id), id: idAt<CommandId>(T + 2 * DAY) };
    expect(() => a.send(enters, rest)).toThrow(/413/);
    const beside = { ...enters, parent: idAt<RecordId>(T) };
    expect(a.send(beside, rest)).toMatchObject([{ result: "early" }, { result: "applied" }]);
  });

  test("a page holds every entry of a number or none, and its first number can pass the limit", () => {
    const { server, a, item, note, paper, mark, seen } = withFamily();
    const gone = purge(item, seen.item, idAt(T), [
      [note, seen.note],
      [paper, seen.paper],
      [mark, seen.mark],
    ]);
    const before = create("item", idAt<RecordId>(T));
    const after = create("item", idAt<RecordId>(T));
    a.send(before, gone, after);
    server.pageEntries = 2;
    expect(a.page(4)).toMatchObject({ through: 5, head: 7, changes: [{ number: 5 }] });
    const whole = a.page(5);
    expect(whole).toMatchObject({ through: 6, head: 7 });
    expect(whole.changes.map(({ number }) => number)).toEqual([6, 6, 6, 6]);
    expect(a.page(6)).toMatchObject({ through: 7, head: 7, changes: [{ number: 7 }] });
  });

  test("a page ends at a whole number, and an entry holds the cells that are left", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    const a2 = set(record, null, "2026", { field: "date" });
    a.send(a1, a2);
    server.pageEntries = 2;
    const first = a.page(0);
    expect(first).toMatchObject({ after: 0, through: 2, head: 3 });
    expect(first.changes).toMatchObject([
      { number: 1, cells: { purged: false }, time: "2027-01-15T08:00:00Z" },
      { number: 2, cells: { title: "y" } },
    ]);
    expect(first.changes[0]?.cells).toEqual({ purged: false });
    expect(a.page(2)).toMatchObject({ through: 3, head: 3, changes: [{ number: 3 }] });
    expect(a.page(9)).toMatchObject({ after: 9, through: 3, head: 3, changes: [] });
  });

  test("the time of a creation has no zeros at its end", () => {
    const { server, a } = open();
    const times = [0, 100, 120, 123].map((ms, before) => {
      server.clock = T + ms;
      a.send(create("item", idAt<RecordId>(T)));
      return a.page(before).changes[0]?.time;
    });
    expect(times).toEqual([
      "2027-01-15T08:00:00Z",
      "2027-01-15T08:00:00.1Z",
      "2027-01-15T08:00:00.12Z",
      "2027-01-15T08:00:00.123Z",
    ]);
  });

  test("the time of the library never goes back, and Date shows it", () => {
    const { server, a, record } = born("item");
    server.clock = T + DAY + 1;
    a.send(set(record, null, "a"));
    server.clock = T;
    const page = server.answer(alice, "changes", {
      params: { library: groupId },
      query: { epoch: server.epoch, after: 0 as Page["after"] },
    });
    expect(page).toMatchObject({ date: new Date(T + DAY).toUTCString() });
    expect(server.answer(alice, "libraries", {})).toMatchObject({
      date: new Date(T).toUTCString(),
    });
  });

  test("the list and the routes know who reaches a library", () => {
    const { server, record } = born("item");
    expect(server.answer(bob, "libraries", {})).toMatchObject({
      answer: { epoch: server.epoch, libraries: [{ id: groupId, head: 1, write: true }] },
    });
    server.admit(groupId, bob, null);
    expect(server.answer(bob, "libraries", {})).toMatchObject({ answer: { libraries: [] } });
    const params = { library: groupId as LibraryId };
    const after = 0 as Page["after"];
    const replies = [
      server.answer(bob, "commands", { params, body: { epoch: server.epoch, commands: [] } }),
      server.answer(bob, "changes", { params, query: { epoch: server.epoch, after } }),
      server.answer(bob, "noteText", { params: { ...params, note: record } }),
    ];
    expect(replies).toMatchObject(replies.map(() => ({ kind: "refused", status: 404 })));
  });

  test("a request above a limit of the API is too large", () => {
    const { a, record } = born("item");
    const many = Array.from({ length: limits.commands + 1 }, () => set(record, null, "a"));
    expect(() => a.send(...many)).toThrow(/413/);
    const note = write(record, null, "\n".repeat(limits.noteTextBytes));
    expect(a.send(note, note, note).length).toBe(3);
    expect(() => a.send(note, note, note, note)).toThrow(/413/);
    const cells = Object.fromEntries(Array.from({ length: 201 }, (_, n) => [`f${n}`, "a"]));
    const wide = Array.from({ length: 99 }, () => create("item", idAt(T), null, cells));
    expect(() => a.send(...wide)).not.toThrow();
    expect(() => a.send(...wide, create("item", idAt(T), null, cells))).toThrow(/413/);
  });
});
