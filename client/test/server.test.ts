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
  values: { title?: string; text?: string } = {},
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

const move = (record: RecordId, parent: RecordId, base: CommandId): Command => ({
  id: idAt(T),
  type: "record.move",
  record,
  parent,
  base,
});

const purge = (
  record: RecordId,
  seen: Record<string, CommandId>,
  id = idAt<CommandId>(T),
): Command => ({ id, type: "record.purge", record, base: digestOf(Object.entries(seen)) });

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

  test.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("a purge and a child, moved: %s, child first: %s", (moved, childFirst) => {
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
    } else {
      expect(a.send(gone)).toMatchObject([{ result: "applied" }]);
      expect(b.send(enters)).toEqual([refused(enters, "gone")]);
      expect(held("parent", note)?.value).toBe(moved ? "null" : undefined);
    }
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

  test("expired_then_feed, expired_then_base and clock_back", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    a.send(a1);
    server.clock = T + 91 * DAY;
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    expect(a.page(1).changes).toMatchObject([{ command: a1.id }]);
    server.clock = T;
    expect(a.send(a1)).toEqual([refused(a1, "expired")]);
    const a2 = set(record, a1.id, "x", { made: T + 91 * DAY });
    expect(a.send(a1, a2)).toEqual([refused(a1, "expired"), wrote(a2, 3)]);
  });

  test("an outcome is repeated for 91 days", () => {
    const { server, a, record, made } = born("item", { title: "x" });
    const a1 = set(record, made, "y");
    a.send(a1);
    server.clock = T + 91 * DAY - 1;
    expect(a.send(a1)).toEqual([wrote(a1, 2)]);
  });

  test("equal_proves_nothing and equal_after_expired", () => {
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
});

describe("what API.md says beyond the traces", () => {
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
