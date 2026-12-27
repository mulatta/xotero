import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { earlier } from "../../test/migrations/earlier.ts";
import { groupId, homeId } from "../../test/rows.ts";
import { bobsHome, connect, online } from "../../test/online.ts";
import { alice, bob, idAt } from "../../test/server.ts";
import {
  account,
  air,
  disk,
  openTab,
  origin,
  pass,
  refusal,
  reset,
  rowsOf,
  type Setup,
  storage,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { CommandId, LibraryId, RecordId } from "../api/generated.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Answer, Question } from "../core/read.ts";
import { DAY } from "../core/time.ts";
import {
  addFiles,
  addImage,
  createNote,
  familyOf,
  inTrash,
  purge,
  saveText,
  trash,
} from "../library/edits.ts";
import { noteText } from "../library/note.tsx";
import { docOf, treeOf } from "../note/doc.ts";
import { clean, htmlOf, plainOf } from "../note/tree.ts";
import { type Here, Typing } from "../ui/typing.ts";
import type { Message } from "./owner.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);

let tabs: Tab[] = [];

beforeEach(() => {
  reset();
  connect();
});

afterEach(async () => {
  for (const { client } of tabs) {
    client.close();
  }
  tabs = [];
  await pass(5_000);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("../core/schema.ts");
  vi.resetModules();
});

const tab = async (setup?: Setup) => {
  const opened = await openTab(setup);
  tabs.push(opened);
  return opened;
};
const watching = <Q extends Question>({ client }: Tab, question: Q) => {
  const live = client.watch(question);
  live.subscribe(() => {});
  return () => live.get() as Answer<Q> | undefined;
};
const create = (item: RecordId, title: string): Many<Draft> => [
  { type: "item.create", item, values: { title } },
];
const retitle = (item: RecordId, value: string, base: Base): Many<Draft> => [
  { type: "item.set", item, field: "title", value, base },
];
const states = () =>
  rowsOf<{ state: string }>("select state from edit order by seq").map(({ state }) => state);

async function titled(one: Tab, title: string) {
  await until(() => rowsOf("select id from library").length > 0);
  const item = one.client.newRecord(groupId);
  await one.client.edit(groupId, create(item, title));
  await until(() => states().every((state) => state === "applied"), 30_000);
  const record = watching(one, { ask: "record", library: groupId, record: item });
  const cell = () => {
    const now = record();
    const shown = now?.kind === "item" ? now.cells.title : undefined;
    return shown?.text === "here" ? shown : undefined;
  };
  await until(() => cell()?.from === "server", 90_000);
  return { item, cell };
}

function writeAsBob(item: RecordId, value: string): void {
  const base = online.server.held(groupId, item, "title")?.version ?? null;
  const command = { id: idAt<CommandId>(Date.now()), type: "item.set", item, field: "title" };
  online.server.answer(bob, "commands", {
    params: { library: groupId },
    body: { epoch: online.server.epoch, commands: [{ ...command, value, base }] },
  } as never);
}

async function conflict() {
  const one = await tab();
  const { item, cell } = await titled(one, "One");
  const base = cell()?.base as Base;
  writeAsBob(item, "From Bob");
  await one.client.edit(groupId, retitle(item, "Mine", base));
  const kept = watching(one, { ask: "kept" });
  await until(() => kept()?.edits.length === 1 && cell()?.value === "From Bob", 90_000);
  return { one, item, cell, kept };
}

test("a text that the user keeps settles the refused one", async () => {
  const { one, item, cell, kept } = await conflict();
  const { base, kept: refused } = cell() ?? { base: { version: null } as Base, kept: [] };
  await one.client.edit(groupId, retitle(item, "Mine", base), refused);
  await until(() => states().at(-1) === "applied", 30_000);
  expect(states()).toEqual(["applied", "dismissed", "applied"]);
  await until(() => kept()?.edits.length === 0);
}, 60_000);

test("a text that the user dismisses is gone", async () => {
  const { one, kept } = await conflict();
  await one.client.dismiss({ edits: kept()?.edits.map(({ id }) => id) ?? [], files: [] });
  await until(() => kept()?.edits.length === 0);
  expect(states()).toEqual(["applied", "dismissed"]);
}, 60_000);

describe("a refused text of a note that the user goes on writing", () => {
  const docWith = (text: string) => docOf(clean(`<p>${text}</p>`).nodes).doc;
  const cellOf = (text: string, base: Base): Here<string> => ({
    text: "here",
    value: `<p>${text}</p>`,
    base,
    from: "server",
    kept: [],
  });
  const plainText = (html: string) => plainOf(clean(html).nodes);

  function editorOf({ client }: Tab, note: RecordId, text: string, base: Base) {
    const at = { client, library: groupId };
    const saving = new Typing(noteText, cellOf(text, base), (doc, ...on) =>
      saveText(at, note, htmlOf(treeOf(doc)), ...on),
    );
    const live = client.watch({ ask: "record", library: groupId, record: note });
    const see = () => {
      const now = live.get();
      if (now?.kind === "note" && now.cells.text.text === "here") {
        saving.see(now.cells.text);
      }
    };
    live.subscribe(see);
    return {
      saving,
      types: async (words: string) => {
        saving.change(docWith(words));
        await saving.save();
      },
    };
  }

  function writeNoteAsBob(note: RecordId, text: string): void {
    const base = online.server.held(groupId, note, "text")?.version ?? null;
    const command = { id: idAt<CommandId>(Date.now()), type: "note.set_text", note, text, base };
    online.server.answer(bob, "commands", {
      params: { library: groupId },
      body: { epoch: online.server.epoch, commands: [command] },
    } as never);
  }

  async function refusedNote() {
    const one = await tab();
    const { item } = await titled(one, "A paper");
    const note = one.client.newRecord(groupId);
    const answer = await one.client.edit(groupId, [
      { type: "note.create", note, parent: item, values: { text: "<p>Shared</p>" } },
    ]);
    await until(() => states().every((state) => state === "applied"), 30_000);
    const base = Object(answer).fates[0].base as Base;
    const editor = editorOf(one, note, "Shared", base);
    const kept = watching(one, { ask: "kept" });
    const state = watching(one, { ask: "state" });
    const texts = () =>
      kept()?.edits.map(({ command, before }) => [
        plainText(Object(command).text),
        ...before.map(({ text }) => plainText(text)),
      ]);
    online.isDown = () => true;
    await editor.types("Shared FIRSTTEXT");
    expect(editor.saving.get()).toMatchObject({ isOpen: false, why: null });
    expect(states().at(-1)).toBe("waiting");
    writeNoteAsBob(note, "<p>From Bob</p>");
    online.isDown = () => false;
    const { get } = editor.saving;
    await until(() => kept()?.edits.length === 1 && get().isKept && get().isNewer, 90_000);
    return { one, note, base, editor, kept, state, texts };
  }

  test("is lost by no later save, also when the user wrote over all of it", async () => {
    const { editor, kept } = await refusedNote();
    await editor.types("something else");
    await pass(5_000);
    await editor.types("something else again");
    await pass(5_000);
    expect(JSON.stringify(kept()?.edits)).toContain("FIRSTTEXT");
    expect(JSON.stringify(kept()?.edits)).toContain("something else again");
  }, 60_000);

  test("stays one change with the latest text, also without a connection", async () => {
    const { editor, state, texts } = await refusedNote();
    online.isDown = () => true;
    for (const words of ["Shared FIRSTTEXT a", "Shared FIRSTTEXT ab", "Shared FIRSTTEXT abc"]) {
      await editor.types(words);
      await until(() => texts()?.[0]?.[0] === words);
      expect(texts()).toEqual([[words, "Shared FIRSTTEXT"]]);
      expect(state()).toMatchObject({ undecided: 1, waiting: 0 });
    }
    expect(states().filter((state) => state === "refused")).toHaveLength(2);
    online.isDown = () => false;
    await pass(10_000);
    expect(texts()).toEqual([["Shared FIRSTTEXT abc", "Shared FIRSTTEXT"]]);
  }, 60_000);

  test("goes with one decision, and the user's version is the latest", async () => {
    const { one, note, editor, kept, texts } = await refusedNote();
    await editor.types("Shared FIRSTTEXT and more");
    await until(() => texts()?.[0]?.length === 2);
    const [edit] = kept()?.edits ?? [];
    const { server } = Object(edit) as { server: { base: Base } };
    const ids = [edit, ...(edit?.before ?? [])].map((each) => Object(each).id as CommandId);
    const text = "<p>Shared FIRSTTEXT and more</p>";
    await one.client.edit(groupId, [{ type: "note.set_text", note, text, base: server.base }], ids);
    await until(() => kept()?.edits.length === 0 && states().at(-1) === "applied", 30_000);
    expect(online.server.held(groupId, note, "text")?.value).toBe(JSON.stringify(text));
    expect(states().filter((state) => state === "refused")).toEqual([]);
  }, 60_000);

  test("does not take the place of a refused text of another editor", async () => {
    const { one, note, base, editor, texts } = await refusedNote();
    const two = await tab({ who: { account } });
    const other = editorOf(two, note, "Shared", base);
    await other.types("Shared in another tab");
    await until(() => texts()?.length === 2, 90_000);
    await editor.types("Shared FIRSTTEXT on");
    await other.types("Shared in another tab too");
    await until(() => JSON.stringify(texts()).includes("tab too"), 90_000);
    const again = editorOf(one, note, "From Bob", {
      version: online.server.held(groupId, note, "text")?.version ?? null,
    } as Base);
    writeNoteAsBob(note, "<p>From Bob again</p>");
    await again.types("From Bob after a reload");
    await until(() => texts()?.length === 3, 90_000);
    await editor.types("Shared FIRSTTEXT on and on");
    await until(() => JSON.stringify(texts()).includes("on and on"), 90_000);
    expect(texts()?.toSorted()).toEqual(
      [
        ["From Bob after a reload"],
        ["Shared FIRSTTEXT on and on", "Shared FIRSTTEXT"],
        ["Shared in another tab too", "Shared in another tab"],
      ].toSorted(),
    );
  }, 60_000);
});

test("the screens delete an item permanently with what is below it, or leave all of it", async () => {
  const one = await tab();
  const { item } = await titled(one, "A paper");
  const at = { client: one.client, library: groupId };
  const note = one.client.newRecord(groupId);
  const memo: Draft = { type: "note.create", note, parent: item, values: { text: "A memo" } };
  await one.client.edit(groupId, [memo]);
  expect(await trash(at, [item], true)).toEqual({ count: 1, why: null });
  await until(() => states().every((state) => state === "applied"), 30_000);
  const held = (record: RecordId, cell: string) => online.server.held(groupId, record, cell);
  const text = () => held(note, "text")?.version ?? null;
  const family = async () => familyOf(at, await inTrash(at, [item]));
  const seenOf = async () => (await family()).find(({ record }) => record === note)?.seen;
  await until(() => held(item, "trashed")?.value === "true", 30_000);
  let shown = await seenOf();
  await until(() => {
    void seenOf().then((seen) => {
      shown = seen;
    });
    return JSON.stringify(shown).includes(text() ?? "none");
  }, 90_000);
  const stale = await family();
  expect(stale.map(({ record, above }) => [record, above])).toEqual([
    [note, item],
    [item, null],
  ]);
  online.server.answer(bob, "commands", {
    params: { library: groupId },
    body: {
      epoch: online.server.epoch,
      commands: [
        {
          id: idAt<CommandId>(Date.now()),
          type: "note.set_text",
          note,
          text: "A memo of Bob",
          base: text(),
        },
      ],
    },
  } as never);
  const theirs = text();
  const kept = watching(one, { ask: "kept" });
  expect(await purge(at, [item], stale)).toEqual({ count: 1, why: null });
  await until(() => kept()?.edits.length === 1, 90_000);
  expect(kept()?.edits).toMatchObject([{ command: { type: "record.purge" }, why: "conflict" }]);
  expect([item, note].map((record) => held(record, "purged")?.value)).toEqual(["false", "false"]);
  await one.client.dismiss({ edits: kept()?.edits.map(({ id }) => id) ?? [], files: [] });
  await until(() => {
    void seenOf().then((seen) => {
      shown = seen;
    });
    return JSON.stringify(shown).includes(theirs ?? "none");
  }, 90_000);
  expect(await purge(at, [item], await family())).toEqual({ count: 1, why: null });
  await until(() => held(item, "purged")?.value === "true", 90_000);
  expect(held(note, "purged")).toMatchObject({
    value: "true",
    number: held(item, "purged")?.number,
    version: held(item, "purged")?.version,
  });
  await until(() => states().at(-1) === "applied", 30_000);
  expect(kept()?.edits).toEqual([]);
}, 60_000);

test("a note takes its images along when it is deleted permanently, and its item keeps its files", async () => {
  const one = await tab();
  const { item } = await titled(one, "A paper");
  const at = { client: one.client, library: groupId };
  const { note } = await createNote(at, item);
  const { last: paper } = await addFiles(at, item, [new File(["%PDF"], "paper.pdf")]);
  const image = one.client.newRecord(groupId);
  const picture = new File(["bytes"], "a.png", { type: "image/png" });
  expect(await addImage(at, note, image, picture)).toBeNull();
  const held = (record: RecordId | null, cell: string) =>
    online.server.held(groupId, record as RecordId, cell);
  await until(() => held(image, "file") !== undefined && held(paper, "file") !== undefined, 90_000);
  expect(held(image, "parent")?.value).toBe(JSON.stringify(note));
  const shown = watching(one, { ask: "record", library: groupId, record: item });
  await until(() => shown()?.children.length === 2, 90_000);
  expect(
    shown()
      ?.children.map(({ record }) => record)
      .toSorted(),
  ).toEqual([note, paper].toSorted());
  const ofNote = watching(one, { ask: "record", library: groupId, record: note });
  await until(() => ofNote()?.children.length === 1);

  expect(await trash(at, [note], true)).toEqual({ count: 1, why: null });
  const family = watching(one, { ask: "family", library: groupId, records: [note] });
  const version = () => held(image, "file")?.version ?? "none";
  await until(() => JSON.stringify(family()).includes(version()), 90_000);
  await until(() => held(note, "trashed")?.value === "true", 90_000);
  expect(await purge(at, [note], family() ?? [])).toEqual({ count: 1, why: null });
  await until(() => held(note, "purged")?.value === "true", 90_000);
  expect(held(image, "purged")).toMatchObject({
    value: "true",
    version: held(note, "purged")?.version,
  });
  expect(held(image, "file")).toBeUndefined();
  expect(held(paper, "file")).toBeDefined();
  await until(() => shown()?.children.length === 1, 90_000);
}, 60_000);

test("two accounts on one device", async () => {
  const one = await tab({ who: { tokens: tokens(1) } });
  const two = await tab({ who: { tokens: tokens(2) } });
  expect([...disk.accounts.keys()].sort()).toEqual([bobsHome, homeId].sort());
  const { item } = await titled(one, "Of Alice");
  const seen = watching(two, { ask: "record", library: groupId, record: item });
  await until(() => seen() !== null && seen() !== undefined, 90_000);
  expect(online.server.held(groupId, item, "title")?.account).toBe(alice);
  const [ofAlice, ofBob] = [homeId, bobsHome].map((home) =>
    rowsOf("select 1 from edit", home as string as Parameters<typeof rowsOf>[1]),
  );
  expect([ofAlice?.length, ofBob?.length]).toEqual([1, 0]);
}, 60_000);

test.each([true, false])("the browser is asked to keep a stored copy only: %s", async (box) => {
  const asked = vi.spyOn(storage, "persist");
  vi.spyOn(storage, "persisted").mockResolvedValue(false);
  const one = await tab({ who: { tokens: tokens(1, box) } });
  expect(asked).toHaveBeenCalledTimes(box ? 1 : 0);
  const state = watching(one, { ask: "state" });
  await until(() => state() !== undefined);
  expect(state()).toMatchObject({ stored: box, persistent: false });
});

test("a list has each new item after several changes in a row", async () => {
  const one = await tab();
  const list = watching(one, {
    ask: "list",
    library: homeId,
    scope: "all",
    tags: [],
    match: "",
    sort: "title",
    down: false,
    from: 0,
    to: 9,
  });
  await until(() => list() !== undefined);
  online.isDown = () => true;
  for (const [round, total] of [4, 8].entries()) {
    for (const n of [1, 2, 3, 4]) {
      await one.client.edit(homeId, create(one.client.newRecord(homeId), `${round} ${n}`));
    }
    await pass(1_000);
    expect(list()?.total).toBe(total);
  }
});

interface Three {
  readonly rivers: RecordId;
  readonly coasts: RecordId;
  readonly note: RecordId;
  readonly base: (record: RecordId, cell: string) => string | null;
}

const afterAnIdleEdit = async (
  commands: (three: Three) => readonly object[],
  { withAList = false, down = false } = {},
) => {
  const one = await tab();
  await until(() => rowsOf("select id from library").length > 0);
  const [rivers, coasts, note] = [1, 2, 3].map(() => one.client.newRecord(groupId)) as [
    RecordId,
    RecordId,
    RecordId,
  ];
  await one.client.edit(groupId, [
    { type: "item.create", item: rivers, values: { title: "Rivers" } },
    { type: "item.create", item: coasts, values: { title: "Coasts" } },
    { type: "note.create", note, parent: rivers, values: { text: "<p>about silt</p>" } },
  ]);
  const held = (record: RecordId, cell: string) => online.server.held(groupId, record, cell);
  await until(() => held(note, "text") !== undefined, 30_000);
  await pass(120_000);
  const found = (match: string, down = false) => {
    const list = watching(one, {
      ask: "list",
      library: groupId,
      scope: "all",
      tags: [],
      match,
      sort: "title",
      down,
      from: 0,
      to: 9,
    });
    return () => list()?.rows.map(({ record, title }) => [record, title]);
  };
  const soon = async (holds: () => boolean) => {
    for (let left = 300; left > 0 && !holds(); left -= 10) {
      await pass(10);
    }
    expect(holds()).toBe(true);
  };
  const base = (record: RecordId, cell: string) => held(record, cell)?.version ?? null;
  online.server.answer(bob, "commands", {
    params: { library: groupId },
    body: {
      epoch: online.server.epoch,
      commands: commands({ rivers, coasts, note, base }).map((command, n) => ({
        ...command,
        id: idAt<CommandId>(Date.now() + n + 1),
      })),
    },
  } as never);
  const parents = () =>
    rowsOf<{ parent: number }>("select parent from entry where kind = 'note'").map(
      ({ parent }) => parent,
    );
  const [before] = parents();
  const page = Promise.withResolvers<void>();
  const answered = globalThis.fetch;
  vi.stubGlobal("fetch", async (address: string, request: RequestInit) => {
    if (new URL(address, origin).pathname.endsWith("/changes")) {
      await page.promise;
    }
    return answered(address, request);
  });
  const listed = withAList ? found("", true) : () => undefined;
  const began = performance.now();
  await one.client.edit(groupId, create(one.client.newRecord(groupId), "Deltas"));
  const silt = found("silt", down);
  await soon(() => silt() !== undefined);
  expect(silt()).toEqual([[rivers, "Rivers"]]);
  const heard = air.heard.length;
  page.resolve();
  await soon(() => parents()[0] !== before);
  return { rivers, coasts, found, soon, began, heard, listed };
};

test("a first search after a page takes the parents of that page, before the owner orders again", async () => {
  const { coasts, found, soon, began } = await afterAnIdleEdit(({ coasts, note, base }) => [
    { type: "record.move", record: note, parent: coasts, base: base(note, "parent") },
    { type: "note.set_text", note, text: "<p>about weir</p>", base: base(note, "text") },
  ]);
  const weir = found("weir");
  await soon(() => weir() !== undefined);
  expect(weir()).toEqual([[coasts, "Coasts"]]);
  expect(performance.now() - began).toBeLessThan(500);
}, 60_000);

test("a search asked again after a page gives the rows of one commit, before the owner orders again", async () => {
  const { rivers, coasts, found, soon, began } = await afterAnIdleEdit(
    ({ rivers, coasts, note, base }) => [
      { type: "record.move", record: note, parent: coasts, base: base(note, "parent") },
      {
        type: "item.set",
        item: rivers,
        field: "title",
        value: "Desert",
        base: base(rivers, "title"),
      },
    ],
  );
  const silt = found("silt");
  await soon(() => silt() !== undefined);
  expect([[[rivers, "Rivers"]], [[coasts, "Coasts"]]]).toContainEqual(silt());
  expect(performance.now() - began).toBeLessThan(500);
}, 60_000);

test("a page gives a search one answer, and the owner's next order at most one more", async () => {
  const { heard } = await afterAnIdleEdit(({ coasts, note, base }) => [
    { type: "record.move", record: note, parent: coasts, base: base(note, "parent") },
  ]);
  await pass(2_000);
  const asks = new Set(
    air.heard
      .slice(heard)
      .flatMap((message) =>
        message.is === "asked" && message.ask.do === "ask" && "match" in message.ask.question
          ? [message.id]
          : [],
      ),
  );
  const answers = air.heard
    .slice(heard)
    .filter((message) => message.is === "answered" && asks.has(message.id))
    .map((message) => (message.is === "answered" && message.reply === "same" ? "same" : "new"));
  expect(answers.filter((answer) => answer === "new").length).toBeOneOf([1, 2]);
}, 60_000);

const orderedAgain = async (others: readonly string[], { down = false } = {}) => {
  const { listed, found } = await afterAnIdleEdit(
    ({ coasts, note, base }) => [
      { type: "record.move", record: note, parent: coasts, base: base(note, "parent") },
      {
        type: "item.set",
        item: coasts,
        field: "title",
        value: "Zeal",
        base: base(coasts, "title"),
      },
    ],
    { withAList: true, down },
  );
  const titles = () => listed()?.map(([, title]) => title);
  await until(() => titles()?.includes("Zeal") === true);
  expect(titles()).toEqual(["Rivers", "Deltas", "Zeal"]);
  const searches = others.map((match) => found(match));
  await until(() => searches.every((search) => search() !== undefined));
  await pass(1_000);
  expect(titles()).toEqual(["Zeal", "Rivers", "Deltas"]);
};

test("a list without words that kept its order through a page is ordered again", async () => {
  await orderedAgain([]);
}, 60_000);

test("a list whose order other searches pushed out after a page is ordered again", async () => {
  await orderedAgain(["rivers", "deltas"]);
}, 60_000);

test("a list without words is ordered again after a search with its sort read the page", async () => {
  await orderedAgain([], { down: true });
}, 60_000);

test("a tab at rest shows what someone else changed", async () => {
  const one = await tab();
  const { item, cell } = await titled(one, "One");
  await pass(35_000);
  writeAsBob(item, "From Bob");
  await until(() => cell()?.value === "From Bob", 65_000);
}, 60_000);

test("an edit put aside goes again when the list names another build of the server", async () => {
  const one = await tab();
  await until(() => rowsOf("select id from library").length > 0);
  const { answer } = online.server;
  const ill = vi
    .spyOn(online.server, "answer")
    .mockImplementation((by, route, request) =>
      route === "commands"
        ? ({ kind: "refused", status: 400, problem: null, retryAfter: null } as never)
        : answer(by, route, request as never),
    );
  await one.client.edit(homeId, create(one.client.newRecord(homeId), "One"));
  await until(() => states().at(-1) === "aside", 30_000);
  ill.mockRestore();
  await pass(90_000);
  expect(states()).toEqual(["aside"]);
  online.server.build += 1;
  await until(() => states().at(-1) === "applied", 35_000);
  expect(states()).toEqual(["applied"]);
}, 60_000);

test("an edit that goes again with a new token and fails on a new build waits for its interval", async () => {
  const one = await tab();
  await until(() => rowsOf("select id from library").length > 0);
  const { answer } = online.server;
  let status = 500;
  vi.spyOn(online.server, "answer").mockImplementation((by, route, request) =>
    route === "commands"
      ? ({ kind: "refused", status, problem: null, retryAfter: null } as never)
      : answer(by, route, request as never),
  );
  await one.client.edit(homeId, create(one.client.newRecord(homeId), "One"));
  await until(() => states().at(-1) === "aside", 30_000);

  const direct = globalThis.fetch;
  const held = Promise.withResolvers<void>();
  const sent: (string | null)[] = [];
  let refuses = false;
  vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
    const { pathname } = new URL(address, origin);
    if (pathname.endsWith("/commands")) {
      sent.push(new Headers(init.headers).get("Authorization"));
      if (sent.length === 1) {
        await held.promise;
      }
    } else if (pathname === "/v1/libraries" && refuses) {
      refuses = false;
      return refusal(401);
    }
    return direct(address, init);
  });
  await until(() => sent.length === 1, 70_000);
  online.server.build += 1;
  status = 400;
  refuses = true;
  const known = () =>
    rowsOf<{ value: string }>("select value from meta where key = 'server'")[0]?.value;
  await until(() => known() === String(online.server.build), 40_000);
  held.resolve();
  await until(() => sent.length >= 2);
  await pass(10_000);
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toBe(sent[0]);
  expect(states()).toEqual(["aside"]);
}, 60_000);

test("a save waits for the time of its own library only", async () => {
  online.isDown = (path) => path.includes(groupId);
  const one = await tab();
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  const settled: string[] = [];
  const save = (library: LibraryId, name: string) =>
    one.client.edit(library, create(one.client.newRecord(library), name)).then((answer) => {
      settled.push(name);
      return answer;
    });
  const saves = [save(groupId, "group 1"), save(homeId, "home"), save(groupId, "group 2")];
  await pass(15_000);
  expect(settled).toEqual(["home"]);
  online.isDown = () => false;
  await until(() => settled.length === 3, 65_000);
  expect(settled).toEqual(["home", "group 1", "group 2"]);
  expect(await Promise.all(saves)).toMatchObject(saves.map(() => ({ saved: true })));
}, 60_000);

test("a screen that stays open warns before an edit expires", async () => {
  const one = await tab();
  const state = watching(one, { ask: "state" });
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  online.isDown = () => true;
  await one.client.edit(homeId, create(one.client.newRecord(homeId), "One"));
  await until(() => state()?.waiting === 1);
  vi.setSystemTime(Date.now() + 75 * DAY - 30_000);
  await pass(6_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 15, soon: false });
  await pass(30_000);
  expect(state()?.oldest).toMatchObject({ daysLeft: 14, soon: true });
});

test("a copy with the tables of an earlier build is loaded again, and its unsent edit goes out", async () => {
  const one = await tab();
  const { item } = await titled(one, "Rivers");
  online.isDown = () => true;
  const late = one.client.newRecord(groupId);
  await one.client.edit(groupId, create(late, "Coasts"));
  one.client.close();
  await pass(5_000);
  tabs = [];
  disk.accounts.get(account)?.driver.exec(earlier);
  const two = await tab({ who: { account } });
  const found = (match: string) =>
    watching(two, {
      ask: "list",
      library: groupId,
      scope: "all",
      tags: [],
      match,
      sort: "title",
      down: false,
      from: 0,
      to: 9,
    });
  const [all, rivers, coasts] = ["", "rivers", "coasts"].map(found) as [
    ReturnType<typeof found>,
    ReturnType<typeof found>,
    ReturnType<typeof found>,
  ];
  await until(() => coasts() !== undefined);
  expect([all(), rivers(), coasts()]).toEqual(Array(3).fill({ total: 0, rows: [] }));
  expect(states()).toEqual(["applied", "waiting"]);
  let saved: unknown;
  void two.client.edit(groupId, create(two.client.newRecord(groupId), "Deltas")).then((said) => {
    saved = said;
  });
  await pass(2_000);
  expect(saved).toBeUndefined();
  online.isDown = () => false;
  await until(() => saved !== undefined, 90_000);
  expect(saved).toMatchObject({ saved: true });
  await until(() => states().every((state) => state === "applied"), 90_000);
  const records = (list: ReturnType<typeof found>) => list()?.rows.map(({ record }) => record);
  await until(() => all()?.total === 3, 90_000);
  expect([records(rivers), records(coasts)]).toEqual([[item], [late]]);
}, 60_000);

describe("an update to another schema", () => {
  type Schema = typeof import("../core/schema.ts");

  const build = async (name: "older" | "newer", began: number, who: Setup["who"] = { account }) => {
    vi.doMock("./disk.ts", () => disk.module);
    if (name === "newer") {
      vi.doMock("../core/schema.ts", async (original) => {
        const { next } = await import("../../test/migrations/next.ts");
        const schema = await original<Schema>();
        const steps = [...schema.steps, next];
        const migrate: Schema["migrate"] = (driver) => schema.migrate(driver, steps);
        return { ...schema, steps, migrate, VERSION: steps.length };
      });
    } else {
      vi.doUnmock("../core/schema.ts");
    }
    vi.resetModules();
    return tab({ who, build: { name, began } });
  };
  const schema = () => rowsOf<{ user_version: number }>("pragma user_version")[0]?.user_version;
  const isSaved = (message: Message) =>
    message.is === "answered" && Object(message.reply).saved === true;

  test("takes the database from the older tab, and what waited goes out", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    const base = cell()?.base as Base;
    writeAsBob(item, "From Bob");
    await older.client.edit(groupId, retitle(item, "Refused", base));
    await until(() => states().at(-1) === "refused", 90_000);
    online.isDown = () => true;
    const date = { type: "item.set", item, field: "date", value: "2026", base: { version: null } };
    await older.client.edit(groupId, [date] as unknown as Many<Draft>);
    expect(schema()).toBe(1);
    const newer = await build("newer", 2);
    expect(schema()).toBe(2);
    expect(older.words).toContainEqual({ is: "old" });
    expect(await older.client.edit(groupId, retitle(item, "Late", base))).toEqual({
      saved: false,
      why: "another build",
    });
    expect(states()).toEqual(["applied", "refused", "waiting"]);
    const kept = watching(newer, { ask: "kept" });
    await until(() => kept()?.edits.length === 1);
    expect(kept()?.edits).toMatchObject([{ command: { value: "Refused" }, why: "conflict" }]);
    online.isDown = () => false;
    await until(() => states().at(-1) === "applied", 90_000);
    expect(online.server.held(groupId, item, "date")?.value).toBe('"2026"');
    const record = watching(newer, { ask: "record", library: groupId, record: item });
    await until(() => Object(record()).cells?.title.value === "From Bob", 90_000);
  }, 60_000);

  test("answers an edit that the older tab had sent with what became of it", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    const base = cell()?.base as Base;
    air.drops = isSaved;
    const stored = older.client.edit(groupId, retitle(item, "Stored", base));
    await until(() => states().length === 2);
    air.drops = (message) => message.is === "asked" && message.ask.do === "edit";
    const { length } = air.heard;
    const lost = older.client.edit(homeId, create(older.client.newRecord(homeId), "Lost"));
    const isAsked = (message: Message) => message.is === "asked" && message.ask.do === "edit";
    await until(() => air.heard.slice(length).some(isAsked));
    await build("newer", 2);
    expect(schema()).toBe(2);
    air.drops = () => false;
    await pass(2_000);
    expect(await stored).toMatchObject({ saved: true, fates: [{ fate: "saved" }] });
    expect(await lost).toEqual({ saved: false, why: "another build" });
    expect(states()).toHaveLength(2);
  }, 60_000);

  test("is not undone by a page of the older build that opens later", async () => {
    const newer = await build("newer", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(newer, "One");
    await expect(build("older", 2)).rejects.toMatchObject({ why: "another build" });
    await pass(6_000);
    expect(newer.words).not.toContainEqual({ is: "old" });
    const base = cell()?.base as Base;
    expect(await newer.client.edit(groupId, retitle(item, "Two", base))).toMatchObject({
      saved: true,
    });
  }, 60_000);

  test("on a full disk changes nothing, and says nothing about an edit of the older tab", async () => {
    const older = await build("older", 1, { tokens: tokens(1) });
    const { item, cell } = await titled(older, "One");
    air.drops = isSaved;
    let answer: unknown;
    const stored = older.client
      .edit(groupId, retitle(item, "Stored", cell()?.base as Base))
      .then((said) => {
        answer = said;
      });
    await until(() => states().length === 2);
    disk.full = true;
    const again = air.heard.findLast(
      (message) => message.is === "asked" && message.ask.do === "edit",
    );
    const channel = new BroadcastChannel(`xotero:${account}`);
    air.drops = (message) => {
      if (message.is === "failed" && again !== undefined) {
        channel.postMessage(again);
      }
      return isSaved(message);
    };
    await expect(build("newer", 2)).rejects.toThrow("disk full");
    channel.close();
    air.drops = () => false;
    await pass(3_000);
    expect(schema()).toBe(1);
    expect(answer).toBeUndefined();
    disk.full = false;
    await build("newer", 3);
    await pass(2_000);
    await stored;
    expect(answer).toMatchObject({ saved: true });
    expect(schema()).toBe(2);
  }, 60_000);
});
