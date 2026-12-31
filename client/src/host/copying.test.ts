import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bucket } from "../../test/bucket.ts";
import { bobsHome, connect, online } from "../../test/online.ts";
import { groupId, homeId, known } from "../../test/rows.ts";
import { alice, bob } from "../../test/server.ts";
import {
  account,
  air,
  disk,
  openTab,
  pass,
  reset,
  rowsOf,
  settled,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import {
  type CommandId,
  type LibraryId,
  limits,
  type RecordId,
  type Sha256,
  type StoredFile,
  type Values,
} from "../api/generated.ts";
import type { Cell } from "../core/cells.ts";
import type { Base, Draft, Many } from "../core/command.ts";
import type { Answer, Question } from "../core/read.ts";
import { type Copied, copyTo, duplicate } from "../library/copying.ts";
import { familyOf, purge, trash } from "../library/edits.ts";
import { texts } from "../library/texts.ts";
import { pictures } from "../note/images.ts";
import { shared } from "../ui/texts.ts";
import type { AccountDir } from "./disk.ts";
import { unset } from "./tab.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);
vi.mock("./text.ts", () => ({ textOf: (file: Blob) => file.text() }));

const PDF = "application/pdf";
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
});

const watching = <Q extends Question>({ client }: Tab, question: Q) => {
  const live = client.watch(question);
  live.subscribe(() => {});
  return () => live.get() as Answer<Q> | undefined;
};
const valueOf = (library: LibraryId, record: RecordId, cell: string) => {
  const found = online.server.held(library, record, cell);
  return found === undefined ? undefined : JSON.parse(found.value);
};
const recordsOf = (library: LibraryId, kind: string) =>
  [...online.server.library(library).cells]
    .filter(
      ([, cells]) => cells.get("purged")?.kind === kind && cells.get("purged")?.value === "false",
    )
    .map(([record]) => record as RecordId);
const waiting = () =>
  rowsOf<{ n: number }>("select count(*) as n from edit where state = 'waiting'")[0]?.n ?? 0;
const refusedEdits = () =>
  rowsOf<{ cause: string }>("select cause from edit where state = 'refused'").map(
    ({ cause }) => cause,
  );
const hexOf = (id: string) => id.replaceAll("-", "");
const fileStates = (library: LibraryId) =>
  rowsOf<{ state: string }>(
    `select e.state from edit e cross join library l on l.id = e.library
     where l.uid = unhex('${hexOf(library)}') and e.cell = 'file' order by e.seq`,
  ).map(({ state }) => state);
const sha256Of = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const digestsIn = (library: LibraryId) =>
  [...online.server.library(library).cells.values()].flatMap((cells) => {
    const file = cells.get("file");
    return file === undefined ? [] : [(JSON.parse(file.value) as StoredFile).sha256];
  });
const titleIn = (library: LibraryId, record: unknown) =>
  valueOf(library, record as RecordId, "title");
const childrenIn = (library: LibraryId, kind: string, parent: RecordId) =>
  recordsOf(library, kind).filter((record) => valueOf(library, record, "parent") === parent);
const booksIn = (library: LibraryId) =>
  recordsOf(library, "item")
    .map((item) => ({
      title: titleIn(library, item),
      files: childrenIn(library, "attachment", item).map((paper) => ({
        sha256: valueOf(library, paper, "file")?.sha256 ?? null,
        marks: childrenIn(library, "annotation", paper).map((mark) =>
          valueOf(library, mark, "text"),
        ),
      })),
    }))
    .sort((one, other) => String(one.title).localeCompare(String(other.title)));
const notesUnder = (library: LibraryId) =>
  recordsOf(library, "item").map((item) => [
    titleIn(library, item),
    childrenIn(library, "note", item).map((note) => valueOf(library, note, "text")),
  ]);
const shownIn = (tab: Tab, library: LibraryId) => {
  const libraries = watching(tab, { ask: "libraries" });
  return until(
    () => libraries()?.some((row) => row.library === library && row.shown) === true,
    60_000,
  );
};
const pictureIn = async ({ client }: Tab, library: LibraryId, attachment: string) => {
  const shown = pictures(client, library, true);
  const { state } = await shown.load(attachment);
  shown.close();
  return state;
};
const quiet = () =>
  until(
    () =>
      waiting() === 0 &&
      rowsOf("select 1 from upload where state not in ('over', 'stopped')").length === 0,
    120_000,
  );

async function ready(): Promise<Tab> {
  const one = await openTab();
  tabs.push(one);
  const libraries = watching(one, { ask: "libraries" });
  await until(
    () =>
      [homeId, groupId].every(
        (id) => libraries()?.some((row) => row.library === id && row.shown) === true,
      ),
    60_000,
  );
  return one;
}

interface Seeded {
  readonly item: RecordId;
  readonly other: RecordId;
  readonly note: RecordId;
  readonly image: RecordId;
  readonly paper: RecordId;
  readonly mark: RecordId;
  readonly link: RecordId;
  readonly shelf: RecordId;
  readonly second: RecordId;
  readonly file: StoredFile;
}

async function paperIn({ client }: Tab, library: LibraryId, n = 1): Promise<Seeded> {
  const fresh = () => client.newRecord(library);
  const [item, other, note, image, paper, mark, link, shelf, second] = Array.from(
    { length: 9 },
    fresh,
  ) as [RecordId, RecordId, RecordId, RecordId, RecordId, RecordId, RecordId, RecordId, RecordId];
  const drafts: Many<Draft> = [
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "collection.create", collection: second, parent: null, values: { name: "Second" } },
    {
      type: "item.create",
      item,
      values: {
        type: "article",
        title: `Slow tides ${n}`,
        date: "2024",
        creators: [{ role: "author", family: "Verrin", given: "Ada" }],
      },
    },
    { type: "item.create", item: other, values: { type: "book", title: "Other" } },
    { type: "item.tag", item, tag: "to read", present: true, base: unset },
    { type: "item.collect", item, collection: shelf, present: true, base: unset },
    { type: "item.collect", item, collection: second, present: true, base: unset },
    { type: "item.link", item, other, present: true, base: unset },
    {
      type: "note.create",
      note,
      parent: item,
      values: { text: `<p>See</p><p><img data-attachment="${image}" alt="figure"></p>` },
    },
    { type: "attachment.create", attachment: image, parent: note, values: { title: "a.png" } },
    { type: "attachment.create", attachment: paper, parent: item, values: { title: "Paper.pdf" } },
    {
      type: "attachment.create",
      attachment: link,
      parent: item,
      values: { title: "Publisher", url: "https://example.org/tides" },
    },
  ];
  expect(await client.edit(library, drafts)).toMatchObject({ saved: true });
  const pdf = new File([`%PDF river ${n}`], "Paper.pdf", { type: PDF });
  expect(await client.attach(library, paper, unset, pdf)).toEqual({ saved: true });
  const png = new File([`\x89PNG\r\n\x1a\n ${n}`], "a.png", { type: "image/png" });
  expect(await client.attach(library, image, unset, png)).toEqual({ saved: true });
  expect(
    await client.edit(library, [
      {
        type: "annotation.create",
        annotation: mark,
        parent: paper,
        values: { type: "highlight", text: "river", color: "#ffd400", page: "1" },
      },
    ]),
  ).toMatchObject({ saved: true });
  await quiet();
  const file = valueOf(library, paper, "file") as StoredFile;
  expect(file).toMatchObject({ filename: "Paper.pdf", content_type: PDF });
  return { item, other, note, image, paper, mark, link, shelf, second, file };
}

const fromElsewhere =
  (account: typeof bob) =>
  ({ client }: Tab, library: LibraryId, ...commands: Record<string, unknown>[]) =>
    online.server.answer(account, "commands", {
      params: { library },
      body: {
        epoch: online.server.epoch,
        commands: commands.map((command) => ({
          id: client.newRecord(library) as string as CommandId,
          ...command,
        })),
      },
    } as never);
const fromBob = fromElsewhere(bob);

const pagesHeld = (library: LibraryId, from: number, routes = ["changes"]) => {
  const { answer } = online.server;
  const held = new Set(routes);
  vi.spyOn(online.server, "answer").mockImplementation((by, route, request) => {
    const asked = request as { params: { library: LibraryId }; query?: { after: number } };
    return held.has(route) && asked.params.library === library && (asked.query?.after || 0) >= from
      ? ({ kind: "refused", status: 503, problem: null, retryAfter: null } as never)
      : answer(by, route, request as never);
  });
  return (route?: string) => {
    for (const one of route === undefined ? routes : [route]) {
      held.delete(one);
    }
  };
};

describe("a duplicate of an item", () => {
  test("has its fields, creators, tags and related items, the collection in view, and none of its notes and files", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const at = { client: one.client, library: groupId };
    const { item, why } = await duplicate(at, seeded.item, seeded.shelf);
    expect(why).toBeNull();
    const made = known(item ?? undefined);
    await quiet();
    expect(valueOf(groupId, made, "type")).toBe("article");
    expect(valueOf(groupId, made, "title")).toBe("Slow tides 1");
    expect(valueOf(groupId, made, "date")).toBe("2024");
    expect(valueOf(groupId, made, "creators")).toEqual([
      { role: "author", family: "Verrin", given: "Ada" },
    ]);
    expect(valueOf(groupId, made, "tag:to read")).toBe(true);
    expect(valueOf(groupId, made, `collection:${seeded.shelf}`)).toBe(true);
    expect(valueOf(groupId, made, `collection:${seeded.second}`)).toBeUndefined();
    expect(recordsOf(groupId, "item")).toHaveLength(3);
    expect(recordsOf(groupId, "note")).toHaveLength(1);
    expect(recordsOf(groupId, "attachment")).toHaveLength(3);
    expect(recordsOf(groupId, "annotation")).toHaveLength(1);
    const related = watching(one, { ask: "record", library: groupId, record: seeded.other });
    const shown = watching(one, { ask: "record", library: groupId, record: made });
    await until(
      () => related()?.links.has(made) === true && shown()?.links.has(seeded.other) === true,
    );
    expect(shown()?.children).toEqual([]);
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("outside a collection is in none", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const { item } = await duplicate({ client: one.client, library: groupId }, seeded.item, null);
    const made = known(item ?? undefined);
    await quiet();
    expect(valueOf(groupId, made, "title")).toBe("Slow tides 1");
    expect(valueOf(groupId, made, `collection:${seeded.shelf}`)).toBeUndefined();
    expect(valueOf(groupId, made, `collection:${seeded.second}`)).toBeUndefined();
  }, 120_000);

  test("is refused as a whole when the account may no longer write", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    online.server.admit(groupId, alice, false);
    const at = { client: one.client, library: groupId };
    expect((await duplicate(at, seeded.item, null)).why).toBeNull();
    await until(() => waiting() === 0, 60_000);
    expect(new Set(recordsOf(groupId, "item"))).toEqual(new Set([seeded.item, seeded.other]));
    expect(new Set(refusedEdits())).toEqual(new Set(["denied"]));
  }, 120_000);

  test("saves nothing on a full disk", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const edits = rowsOf("select 1 from edit").length;
    disk.full = true;
    const at = { client: one.client, library: groupId };
    const { item, why } = await duplicate(at, seeded.item, seeded.shelf);
    disk.full = false;
    expect(item).toBeNull();
    expect(why).not.toBeNull();
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 120_000);

  test("that fails in the middle of its save leaves no part behind", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const edits = rowsOf("select 1 from edit").length;
    let written = 0;
    disk.meets = (sql) => {
      if (sql.startsWith("insert into edit(") && ++written === 2) {
        throw new Error("disk full");
      }
    };
    const at = { client: one.client, library: groupId };
    const { item, why } = await duplicate(at, seeded.item, seeded.shelf);
    disk.meets = () => {};
    expect(item).toBeNull();
    expect(why).not.toBeNull();
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 120_000);

  test("of a note or a file is refused with a sentence", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const at = { client: one.client, library: groupId };
    const edits = rowsOf("select 1 from edit").length;
    for (const record of [seeded.note, seeded.paper]) {
      expect(await duplicate(at, record, null)).toEqual({
        item: null,
        why: "Only an item can be duplicated.",
      });
    }
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 120_000);

  test("while this device has part of a sequence of pages, in which the authors of the item changed, is refused, and goes offline once it has the whole sequence", async () => {
    const one = await ready();
    const item = one.client.newRecord(groupId);
    const first = [{ role: "author", family: "Verrin", given: "Ada" }];
    const later = [...first, { role: "author", family: "Osk", given: "Bea" }];
    online.server.pageEntries = 1;
    fromBob(one, groupId, {
      type: "item.create",
      item,
      values: { type: "book", title: "Rivers", creators: first },
    });
    const from = online.server.library(groupId).head;
    const base = online.server.held(groupId, item, "creators")?.version ?? null;
    fromBob(one, groupId, { type: "item.set", item, field: "creators", value: later, base });
    const release = pagesHeld(groupId, from);
    const shown = watching(one, { ask: "record", library: groupId, record: item });
    const book = () => {
      const found = shown();
      return found?.kind === "item" ? found.cells : undefined;
    };
    await until(() => held(book()?.title ?? gone) === "Rivers", 120_000);
    const at = { client: one.client, library: groupId };
    const edits = rowsOf("select 1 from edit").length;
    expect(await duplicate(at, item, null)).toEqual({ item: null, why: texts.act.partial });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    release();
    await until(() => held(book()?.creators ?? gone)?.length === 2, 120_000);
    online.isDown = () => true;
    const { item: made, why } = await duplicate(at, item, null);
    online.isDown = () => false;
    expect(why).toBeNull();
    await quiet();
    expect(valueOf(groupId, known(made ?? undefined), "creators")).toEqual(later);
    expect(valueOf(groupId, known(made ?? undefined), "title")).toBe("Rivers");
  }, 240_000);
});

async function expectWhole({ client }: Tab, seeded: Seeded, to: LibraryId, generation = 0) {
  const from = to === homeId ? groupId : homeId;
  const id = (source: RecordId) => client.copyRecord(from, to, seeded.item, source, generation);
  const [item, note, image, paper, mark, link] = (await Promise.all(
    [seeded.item, seeded.note, seeded.image, seeded.paper, seeded.mark, seeded.link].map(id),
  )) as RecordId[];
  expect(valueOf(to, known(item), "title")).toBe("Slow tides 1");
  expect(valueOf(to, known(item), "creators")).toEqual([
    { role: "author", family: "Verrin", given: "Ada" },
  ]);
  expect(valueOf(to, known(item), "tag:to read")).toBe(true);
  expect(valueOf(to, known(item), `collection:${seeded.shelf}`)).toBeUndefined();
  expect(valueOf(to, known(note), "parent")).toBe(item);
  expect(valueOf(to, known(note), "text")).toBe(
    `<p>See</p><p><img data-attachment="${image}" alt="figure"></p>`,
  );
  expect(valueOf(to, known(image), "parent")).toBe(note);
  expect(valueOf(to, known(image), "file")).toMatchObject({ content_type: "image/png" });
  expect(valueOf(to, known(paper), "file")).toEqual(seeded.file);
  expect(valueOf(to, known(mark), "parent")).toBe(paper);
  expect(valueOf(to, known(mark), "text")).toBe("river");
  expect(valueOf(to, known(link), "url")).toBe("https://example.org/tides");
}

const posted = () => bucket.posts.length;
const held = <V>(cell: Cell<V>): V | null => (cell.text === "here" ? cell.value : null);
const gone: Cell<never> = { text: "on its way" };

describe("a copy into another library", () => {
  test("takes the notes, images, files, links and annotations, and posts each file into the target", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const posts = posted();
    const copied = await copyTo(one.client, groupId, homeId, [seeded.item]);
    expect(copied).toEqual({ ...nothing, made: 1, why: null });
    await quiet();
    await expectWhole(one, seeded, homeId);
    expect(recordsOf(homeId, "item")).toHaveLength(1);
    expect(recordsOf(homeId, "attachment")).toHaveLength(3);
    expect(posted()).toBe(posts + 2);
    expect(
      online.server.texts.get(
        await one.client.copyRecord(groupId, homeId, seeded.item, seeded.paper, 0),
      )?.text,
    ).toBe("%PDF river 1");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("without a connection is whole on the device, and reaches the server later", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    online.isDown = () => true;
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({ made: 1 });
    const paper = await one.client.copyRecord(groupId, homeId, seeded.item, seeded.paper, 0);
    const shown = watching(one, { ask: "record", library: homeId, record: paper });
    await until(() => shown()?.device.waiting?.sha256 === seeded.file.sha256);
    online.isDown = () => false;
    await quiet();
    await expectWhole(one, seeded, homeId);
    expect(refusedEdits()).toEqual([]);
  }, 180_000);

  test("on a full disk saves nothing", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const edits = rowsOf("select 1 from edit").length;
    disk.full = true;
    const copied = await copyTo(one.client, groupId, homeId, [seeded.item]);
    disk.full = false;
    expect(copied.made).toBe(0);
    expect(copied.why).not.toBeNull();
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 120_000);

  test("a second time makes no double, and a copy in the trash or deleted gets a new one", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const home = { client: one.client, library: homeId };
    const copy = () => copyTo(one.client, groupId, homeId, [seeded.item]);
    expect(await copy()).toMatchObject({ made: 1, there: 0 });
    expect(await copy()).toMatchObject({ made: 0, there: 1, why: null });
    await quiet();
    expect(recordsOf(homeId, "item")).toHaveLength(1);
    expect(recordsOf(homeId, "attachment")).toHaveLength(3);

    const first = await one.client.copyRecord(groupId, homeId, seeded.item, seeded.item, 0);
    expect(await trash(home, [first], true)).toMatchObject({ why: null });
    expect(await copy()).toMatchObject({ made: 1, there: 0 });
    await quiet();
    expect(valueOf(homeId, first, "trashed")).toBe(true);
    await expectWhole(one, seeded, homeId, 1);

    const second = await one.client.copyRecord(groupId, homeId, seeded.item, seeded.item, 1);
    expect(await trash(home, [second], true)).toMatchObject({ why: null });
    await quiet();
    expect(await purge(home, [second], await familyOf(home, [second]))).toMatchObject({
      why: null,
    });
    await quiet();
    expect(await copy()).toMatchObject({ made: 1, there: 0 });
    await quiet();
    await expectWhole(one, seeded, homeId, 2);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("of one id from two libraries makes a copy of each with its own file, and a repeat from each finds its own", async () => {
    const third = "c3d1a7e5-2b4f-4c69-9e0a-1f3b5d7a9c2e" as LibraryId;
    online.server.open(third, "group");
    online.server.admit(third, alice, true);
    const one = await ready();
    await shownIn(one, third);
    const [item, paper] = [one.client.newRecord(groupId), one.client.newRecord(groupId)];
    const sources = [
      [groupId, "Of the group"],
      [homeId, "Of my own"],
    ] as const;
    for (const [library, title] of sources) {
      expect(
        await one.client.edit(library, [
          { type: "item.create", item, values: { title } },
          {
            type: "attachment.create",
            attachment: paper,
            parent: item,
            values: { title: `${title}.pdf` },
          },
        ]),
      ).toMatchObject({ saved: true });
      const pdf = new File([`%PDF ${title}`], `${title}.pdf`, { type: PDF });
      expect(await one.client.attach(library, paper, unset, pdf)).toEqual({ saved: true });
    }
    await quiet();
    for (const [library] of sources) {
      expect(await copyTo(one.client, library, third, [item])).toMatchObject({
        made: 1,
        there: 0,
        why: null,
      });
    }
    for (const [library] of sources) {
      expect(await copyTo(one.client, library, third, [item])).toMatchObject({
        made: 0,
        there: 1,
        why: null,
      });
    }
    await quiet();
    for (const [library, title] of sources) {
      const copied = await one.client.copyRecord(library, third, item, item, 0);
      expect(valueOf(third, copied, "title")).toBe(title);
      const file = await one.client.copyRecord(library, third, item, paper, 0);
      expect(valueOf(third, file, "parent")).toBe(copied);
      expect((valueOf(third, file, "file") as StoredFile).sha256).toBe(
        await sha256Of(`%PDF ${title}`),
      );
    }
    expect(recordsOf(third, "item")).toHaveLength(2);
    expect(recordsOf(third, "attachment")).toHaveLength(2);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("of many entries is one save, which a full disk stops as a whole", async () => {
    const one = await ready();
    const all: RecordId[] = [];
    for (let n = 1; n <= 150; n += 1) {
      const item = one.client.newRecord(groupId);
      all.push(item);
      await one.client.edit(groupId, [
        { type: "item.create", item, values: { title: `Paper ${n}` } },
        { type: "item.tag", item, tag: "t", present: true, base: unset },
      ]);
    }
    await quiet();
    const edits = rowsOf("select 1 from edit").length;
    let written = 0;
    disk.meets = (sql) => {
      if (sql.startsWith("insert into edit(") && ++written > 200) {
        throw new Error("disk full");
      }
    };
    const stopped = await copyTo(one.client, groupId, homeId, all);
    disk.meets = () => {};
    expect(stopped).toMatchObject({ made: 0, why: shared.unsaved["disk full"] });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(await copyTo(one.client, groupId, homeId, all)).toMatchObject({
      made: 150,
      there: 0,
      why: null,
    });
    await quiet();
    expect(recordsOf(homeId, "item")).toHaveLength(150);
    for (const item of recordsOf(homeId, "item")) {
      expect(valueOf(homeId, item, "tag:t")).toBe(true);
    }
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("into a library whose files the account may not change leaves the files out and keeps the links", async () => {
    const one = await ready();
    const seeded = await paperIn(one, homeId);
    online.server.admit(groupId, alice, true, false);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.files === false,
      120_000,
    );
    const copied = await copyTo(one.client, homeId, groupId, [seeded.item]);
    expect(copied).toEqual({ ...nothing, made: 1, filesLeft: 2, why: null });
    await quiet();
    expect(recordsOf(groupId, "attachment")).toEqual([
      await one.client.copyRecord(homeId, groupId, seeded.item, seeded.link, 0),
    ]);
    expect(recordsOf(groupId, "note")).toHaveLength(1);
    expect(recordsOf(groupId, "annotation")).toEqual([]);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("into a library whose files the account may not change names no picture that stayed behind, so a member there copies the note on", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    await shownIn(two, bobsHome);
    const seeded = await paperIn(one, homeId);
    online.server.admit(groupId, alice, true, false);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.files === false,
      120_000,
    );
    expect(await copyTo(one.client, homeId, groupId, [seeded.item])).toMatchObject({
      made: 1,
      filesLeft: 2,
      why: null,
    });
    await quiet();
    const [item, note] = [
      await one.client.copyRecord(homeId, groupId, seeded.item, seeded.item, 0),
      await one.client.copyRecord(homeId, groupId, seeded.item, seeded.note, 0),
    ];
    const seen = watching(two, { ask: "record", library: groupId, record: note });
    await until(() => seen()?.kind === "note", 120_000);
    expect(await copyTo(two.client, groupId, bobsHome, [item])).toMatchObject({
      made: 1,
      why: null,
    });
    const text = '<p>See</p><p><img data-attachment="" alt="figure"></p>';
    expect(valueOf(groupId, note, "text")).toBe(text);
    const own = await two.client.copyRecord(groupId, bobsHome, item, note, 0);
    await until(() => valueOf(bobsHome, own, "text") !== undefined, 120_000);
    expect(valueOf(bobsHome, own, "text")).toBe(text);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("waits for the text of a note that has not loaded yet", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const note = one.client.newRecord(groupId);
    online.isDown = (path) => path.endsWith(`/notes/${note}/text`);
    const text = `<p>${"x".repeat(limits.largeTextBytes)}</p>`;
    const reply = online.server.answer(alice, "commands", {
      params: { library: groupId },
      body: {
        epoch: online.server.epoch,
        commands: [
          {
            id: one.client.newRecord(groupId) as string as CommandId,
            type: "note.create",
            note,
            parent: seeded.item,
            values: { text },
          },
        ],
      },
    });
    expect(reply).toMatchObject({ kind: "answer" });
    const shown = watching(one, { ask: "record", library: groupId, record: note });
    const textOf = () => {
      const answer = shown();
      return answer?.kind === "note" ? answer.cells.text.text : null;
    };
    await until(() => textOf() === "on its way", 60_000);
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({
      made: 0,
      why: "A note has not loaded yet. Copy again in a moment.",
    });
    online.isDown = () => false;
    await until(() => textOf() === "here", 60_000);
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({ made: 1 });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, seeded.item, note, 0);
    expect(valueOf(homeId, copied, "text")).toBe(text);
  }, 180_000);

  test("of a note takes only the images that its saved text names", async () => {
    const one = await ready();
    const seeded = await paperIn(one, homeId);
    const note = watching(one, { ask: "record", library: homeId, record: seeded.note });
    await until(() => note()?.kind === "note");
    const shown = note();
    const text = shown?.kind === "note" ? shown.cells.text : null;
    expect(text?.text).toBe("here");
    const base = text?.text === "here" ? text.base : unset;
    expect(
      await one.client.edit(homeId, [
        { type: "note.set_text", note: seeded.note, text: "<p>See</p>", base },
      ]),
    ).toMatchObject({ saved: true });
    await quiet();
    const image = valueOf(homeId, seeded.image, "file") as StoredFile;
    expect(await copyTo(one.client, homeId, groupId, [seeded.item])).toMatchObject({ made: 1 });
    await quiet();
    const copied = await one.client.copyRecord(homeId, groupId, seeded.item, seeded.note, 0);
    expect(valueOf(groupId, copied, "text")).toBe("<p>See</p>");
    const attachments = recordsOf(groupId, "attachment");
    expect(attachments).not.toContain(
      await one.client.copyRecord(homeId, groupId, seeded.item, seeded.image, 0),
    );
    expect(
      attachments.filter((record) => valueOf(groupId, record, "file")?.sha256 === image.sha256),
    ).toEqual([]);
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of a note whose image is beside it, as earlier clients made it, opens the copied image", async () => {
    const one = await ready();
    const [item, note, beside] = [1, 2, 3].map(() => one.client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(homeId, [
        { type: "item.create", item, values: { title: "Older" } },
        { type: "attachment.create", attachment: beside, parent: item, values: { title: "b.png" } },
        {
          type: "note.create",
          note,
          parent: item,
          values: { text: `<p><img data-attachment="${beside}" alt="old"></p>` },
        },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "b.png", { type: "image/png" });
    expect(await one.client.attach(homeId, beside, unset, png)).toEqual({ saved: true });
    await quiet();
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1 });
    await quiet();
    const text = String(
      valueOf(groupId, await one.client.copyRecord(homeId, groupId, item, note, 0), "text"),
    );
    const named = /data-attachment="([^"]+)"/.exec(text)?.[1] as RecordId;
    expect(named).toBe(await one.client.copyRecord(homeId, groupId, item, beside, 0));
    expect(await pictureIn(one, groupId, named)).toBe("here");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of an item whose note shows an image that sits under another of its notes opens the copied image", async () => {
    const one = await ready();
    const [item, first, second, image] = [1, 2, 3, 4].map(() => one.client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(homeId, [
        { type: "item.create", item, values: { title: "Moved" } },
        { type: "note.create", note: first, parent: item, values: { text: "<p>First</p>" } },
        { type: "attachment.create", attachment: image, parent: first, values: { title: "m.png" } },
        {
          type: "note.create",
          note: second,
          parent: item,
          values: { text: `<p><img data-attachment="${image}" alt="moved"></p>` },
        },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "m.png", { type: "image/png" });
    expect(await one.client.attach(homeId, image, unset, png)).toEqual({ saved: true });
    await quiet();
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1 });
    await quiet();
    const copy = (record: RecordId) => one.client.copyRecord(homeId, groupId, item, record, 0);
    const copied = await copy(image);
    expect(valueOf(groupId, await copy(second), "text")).toBe(
      `<p><img data-attachment="${copied}" alt="moved"></p>`,
    );
    expect(valueOf(groupId, copied, "parent")).toBe(await copy(first));
    expect(await pictureIn(one, groupId, copied)).toBe("here");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  const movedPicture = async ({ client }: Tab) => {
    const [first, second, image] = [1, 2, 3].map(() => client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await client.edit(homeId, [
        { type: "note.create", note: first, parent: null, values: { text: "<p>First</p>" } },
        { type: "attachment.create", attachment: image, parent: first, values: { title: "m.png" } },
        {
          type: "note.create",
          note: second,
          parent: null,
          values: { text: `<p><img data-attachment="${image}" alt="moved"></p>` },
        },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "m.png", { type: "image/png" });
    expect(await client.attach(homeId, image, unset, png)).toEqual({ saved: true });
    await quiet();
    return { first, second, image };
  };
  const outside =
    "A note shows the picture “m.png”, but the entry that holds it is not chosen or is in the trash. Choose or restore that entry, then copy again.";

  test("of two notes, one showing a picture that sits under the other, opens the copied picture", async () => {
    const one = await ready();
    const { first, second, image } = await movedPicture(one);
    expect(await copyTo(one.client, homeId, groupId, [second, first])).toMatchObject({
      made: 2,
      why: null,
    });
    await quiet();
    const copy = (root: RecordId, record = root) =>
      one.client.copyRecord(homeId, groupId, root, record, 0);
    const copied = await copy(first, image);
    expect(valueOf(groupId, await copy(second), "text")).toBe(
      `<p><img data-attachment="${copied}" alt="moved"></p>`,
    );
    expect(valueOf(groupId, copied, "parent")).toBe(await copy(first));
    expect(await pictureIn(one, groupId, copied)).toBe("here");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of a note whose picture sits under a note that is not chosen is refused, and names the picture", async () => {
    const one = await ready();
    const { second } = await movedPicture(one);
    const alone = one.client.newRecord(homeId);
    expect(
      await one.client.edit(homeId, [
        { type: "note.create", note: alone, parent: null, values: { text: "<p>Alone</p>" } },
      ]),
    ).toMatchObject({ saved: true });
    await quiet();
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, homeId, groupId, [alone, second])).toEqual({
      ...nothing,
      why: outside,
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(recordsOf(groupId, "note")).toEqual([]);
  }, 120_000);

  test("of an item whose note shows a picture under its note in the trash is refused, and sends nothing of the trash", async () => {
    const one = await ready();
    const [item, first, second, image] = [1, 2, 3, 4].map(() => one.client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(homeId, [
        { type: "item.create", item, values: { title: "Emptied" } },
        { type: "note.create", note: first, parent: item, values: { text: "<p>First</p>" } },
        { type: "attachment.create", attachment: image, parent: first, values: { title: "m.png" } },
        {
          type: "note.create",
          note: second,
          parent: item,
          values: { text: `<p><img data-attachment="${image}" alt="moved"></p>` },
        },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "m.png", { type: "image/png" });
    expect(await one.client.attach(homeId, image, unset, png)).toEqual({ saved: true });
    const home = { client: one.client, library: homeId };
    expect(await trash(home, [first], true)).toMatchObject({ why: null });
    await quiet();
    const { sha256 } = valueOf(homeId, image, "file") as StoredFile;
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({
      made: 0,
      why: outside,
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    await quiet();
    expect(recordsOf(groupId, "item")).toEqual([]);
    expect(recordsOf(groupId, "attachment")).toEqual([]);
    expect(digestsIn(groupId)).not.toContain(sha256);
  }, 120_000);

  test("of a note whose picture has not reached this device is refused by the name of the note, and goes once the picture is there", async () => {
    const one = await ready();
    const [note, image] = [one.client.newRecord(groupId), one.client.newRecord(groupId)];
    const text = `<p>Tide map</p><p><img data-attachment="${image}" alt="map"></p>`;
    const sent = (command: Record<string, unknown>) =>
      online.server.answer(bob, "commands", {
        params: { library: groupId },
        body: {
          epoch: online.server.epoch,
          commands: [{ id: one.client.newRecord(groupId) as string as CommandId, ...command }],
        },
      } as never);
    expect(sent({ type: "note.create", note, parent: null, values: { text } })).toMatchObject({
      kind: "answer",
    });
    const shown = watching(one, { ask: "record", library: groupId, record: note });
    await until(() => shown()?.kind === "note", 60_000);
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [note])).toEqual({
      ...nothing,
      why: texts.copy.pictureNotYet("Tide map"),
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    const values = { title: "map.png" };
    expect(
      sent({ type: "attachment.create", attachment: image, parent: note, values }),
    ).toMatchObject({ kind: "answer" });
    const picture = watching(one, { ask: "record", library: groupId, record: image });
    await until(() => picture()?.kind === "attachment", 60_000);
    const png = new File([PNG], "map.png", { type: "image/png" });
    expect(await one.client.attach(groupId, image, unset, png)).toEqual({ saved: true });
    await quiet();
    expect(await copyTo(one.client, groupId, homeId, [note])).toMatchObject({ made: 1, why: null });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, note, image, 0);
    expect(
      valueOf(homeId, await one.client.copyRecord(groupId, homeId, note, note, 0), "text"),
    ).toBe(`<p>Tide map</p><p><img data-attachment="${copied}" alt="map"></p>`);
    expect(await pictureIn(one, homeId, copied)).toBe("here");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of a note whose picture waits to be deleted for good is refused before it writes the note, and the picture is there when the server refuses that purge", async () => {
    const one = await ready();
    const [first, second, image] = [1, 2, 3].map(() => one.client.newRecord(groupId)) as [
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(groupId, [
        { type: "note.create", note: first, parent: null, values: { text: "<p>First</p>" } },
        { type: "attachment.create", attachment: image, parent: first, values: { title: "m.png" } },
        {
          type: "note.create",
          note: second,
          parent: null,
          values: { text: `<p>Second</p><p><img data-attachment="${image}" alt="moved"></p>` },
        },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "m.png", { type: "image/png" });
    expect(await one.client.attach(groupId, image, unset, png)).toEqual({ saved: true });
    const group = { client: one.client, library: groupId };
    expect(await trash(group, [first], true)).toMatchObject({ why: null });
    await quiet();
    online.isDown = () => true;
    expect(await purge(group, [first], await familyOf(group, [first]))).toMatchObject({
      why: null,
    });
    const picture = watching(one, { ask: "record", library: groupId, record: image });
    await until(() => picture() === null, 60_000);
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [second])).toEqual({
      ...nothing,
      why: texts.copy.pictureGoing("Second"),
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(
      online.server.answer(bob, "commands", {
        params: { library: groupId },
        body: {
          epoch: online.server.epoch,
          commands: [
            {
              id: one.client.newRecord(groupId) as string as CommandId,
              type: "record.trash",
              record: first,
              trashed: false,
              base: online.server.held(groupId, first, "trashed")?.version ?? null,
            },
          ],
        },
      } as never),
    ).toMatchObject({ kind: "answer" });
    online.isDown = () => false;
    const kept = watching(one, { ask: "kept" });
    await until(
      () =>
        kept()?.edits.some(
          ({ command, why }) => command.type === "record.purge" && why === "conflict",
        ) === true,
      90_000,
    );
    await until(() => picture()?.kind === "attachment", 60_000);
    expect(valueOf(groupId, image, "purged")).toBe(false);
    const restored = watching(one, { ask: "record", library: groupId, record: first });
    await until(() => {
      const trashed = restored()?.trashed;
      return trashed?.text === "here" && trashed.value === false;
    }, 60_000);
    expect(await copyTo(one.client, groupId, homeId, [second])).toMatchObject({
      made: 0,
      why: outside,
    });
    expect(await copyTo(one.client, groupId, homeId, [second, first])).toMatchObject({
      made: 2,
      why: null,
    });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, first, image, 0);
    expect(
      valueOf(homeId, await one.client.copyRecord(groupId, homeId, second, second, 0), "text"),
    ).toBe(`<p>Second</p><p><img data-attachment="${copied}" alt="moved"></p>`);
    expect(await pictureIn(one, homeId, copied)).toBe("here");
  }, 180_000);

  const noteWithImage = async ({ client }: Tab, text: (image: RecordId) => string) => {
    const [item, note, image] = [1, 2, 3].map(() => client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await client.edit(homeId, [
        { type: "item.create", item, values: { title: "Pictured" } },
        { type: "note.create", note, parent: item, values: { text: text(image) } },
        { type: "attachment.create", attachment: image, parent: note, values: { title: "s.png" } },
      ]),
    ).toMatchObject({ saved: true });
    const png = new File([PNG], "s.png", { type: "image/png" });
    expect(await client.attach(homeId, image, unset, png)).toEqual({ saved: true });
    await quiet();
    return { item, note, image };
  };

  test("of a note relinks an image named in single quotes and with a character reference, and no reference in a comment", async () => {
    const one = await ready();
    const { item, note, image } = await noteWithImage(
      one,
      (id) =>
        `<p><img data-attachment='${id.replace("-", "&#45;")}' alt="quoted"></p><!-- <img data-attachment="${id}"> -->`,
    );
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1 });
    await quiet();
    const copied = await one.client.copyRecord(homeId, groupId, item, image, 0);
    expect(
      valueOf(groupId, await one.client.copyRecord(homeId, groupId, item, note, 0), "text"),
    ).toBe(
      `<p><img data-attachment='${copied}' alt="quoted"></p><!-- <img data-attachment="${image}"> -->`,
    );
    expect(await pictureIn(one, groupId, copied)).toBe("here");
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of a note into a library whose files the account may not change empties a reference without quotes, so the word after it names no picture", async () => {
    const one = await ready();
    const after = one.client.newRecord(homeId);
    const { item, note } = await noteWithImage(
      one,
      (id) => `<p><img data-attachment=${id} ${after}></p>`,
    );
    online.server.admit(groupId, alice, true, false);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.files === false,
      120_000,
    );
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({
      made: 1,
      filesLeft: 1,
      why: null,
    });
    await quiet();
    expect(
      valueOf(groupId, await one.client.copyRecord(homeId, groupId, item, note, 0), "text"),
    ).toBe(`<p><img data-attachment="" ${after}></p>`);
  }, 120_000);

  test("of a note keeps a reference that the note on the screen does not take, as an id in capitals, byte for byte", async () => {
    const one = await ready();
    const upper = (id: RecordId) =>
      `<p>Upper</p><p><img data-attachment="${id.toUpperCase()}" alt="upper"></p>`;
    const { item, note, image } = await noteWithImage(one, upper);
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({
      made: 1,
      filesLeft: 0,
      why: null,
    });
    await quiet();
    expect(
      valueOf(groupId, await one.client.copyRecord(homeId, groupId, item, note, 0), "text"),
    ).toBe(upper(image));
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of a note leaves behind an image that only a comment of its text names", async () => {
    const one = await ready();
    const hidden = (id: RecordId) => `<p>See</p><!-- <img data-attachment="${id}"> -->`;
    const { item, note, image } = await noteWithImage(one, hidden);
    const { sha256 } = valueOf(homeId, image, "file") as StoredFile;
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1 });
    await quiet();
    expect(
      valueOf(groupId, await one.client.copyRecord(homeId, groupId, item, note, 0), "text"),
    ).toBe(hidden(image));
    expect(recordsOf(groupId, "attachment")).toEqual([]);
    expect(digestsIn(groupId)).not.toContain(sha256);
    expect(refusedEdits()).toEqual([]);
  }, 120_000);

  test("of an entry copied and deleted there sixteen times leaves out only that entry", async () => {
    const one = await ready();
    const [worn, fresh] = [one.client.newRecord(groupId), one.client.newRecord(groupId)];
    expect(
      await one.client.edit(groupId, [
        { type: "item.create", item: worn, values: { title: "Worn" } },
        { type: "item.create", item: fresh, values: { title: "Fresh" } },
      ]),
    ).toMatchObject({ saved: true });
    const tries = await Promise.all(
      Array.from({ length: 16 }, (_, n) => one.client.copyRecord(groupId, homeId, worn, worn, n)),
    );
    const made = tries.map((item): Draft => ({ type: "item.create", item, values: {} }));
    expect(await one.client.edit(homeId, made as Many<Draft>)).toMatchObject({ saved: true });
    const home = { client: one.client, library: homeId };
    expect(await trash(home, tries, true)).toMatchObject({ why: null });
    await quiet();
    expect(await copyTo(one.client, groupId, homeId, [worn, fresh])).toEqual({
      ...nothing,
      made: 1,
      tooOften: 1,
      why: null,
    });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, fresh, fresh, 0);
    expect(valueOf(homeId, copied, "title")).toBe("Fresh");
  }, 120_000);

  test("by two accounts from different snapshots makes one copy, and the second adds what it alone had", async () => {
    const third = "c3d1a7e5-2b4f-4c69-9e0a-1f3b5d7a9c2e" as LibraryId;
    online.server.open(third, "group");
    online.server.admit(third, alice, true);
    online.server.admit(third, bob, true);
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    const shown = (tab: Tab, library: LibraryId) => {
      const libraries = watching(tab, { ask: "libraries" });
      return until(
        () => libraries()?.some((row) => row.library === library && row.shown) === true,
        60_000,
      );
    };
    for (const tab of [one, two]) {
      await shown(tab, groupId);
      await shown(tab, third);
    }
    const [item, first, extra] = [1, 2, 3].map(() => one.client.newRecord(groupId)) as [
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(groupId, [
        { type: "item.create", item, values: { title: "Shared" } },
        { type: "note.create", note: first, parent: item, values: { text: "<p>First</p>" } },
      ]),
    ).toMatchObject({ saved: true });
    const seen = watching(two, { ask: "record", library: groupId, record: item });
    await until(() => seen()?.children.length === 1, 60_000);
    const direct = globalThis.fetch;
    let isAway = true;
    vi.stubGlobal("fetch", (address: string, init: RequestInit) =>
      isAway &&
      new Headers(init.headers).get("Authorization") ===
        `Bearer ${online.session(2).current.accessToken}`
        ? Promise.reject(new TypeError("no network"))
        : direct(address, init),
    );
    expect(
      await two.client.edit(groupId, [
        { type: "note.create", note: extra, parent: item, values: { text: "<p>Extra</p>" } },
      ]),
    ).toMatchObject({ saved: true });
    expect(await copyTo(one.client, groupId, third, [item])).toMatchObject({ made: 1 });
    expect(await copyTo(two.client, groupId, third, [item])).toMatchObject({ made: 1 });
    await quiet();
    isAway = false;
    const bobs = bobsHome as string as AccountDir;
    const twoWaits = () =>
      rowsOf<{ n: number }>("select count(*) as n from edit where state = 'waiting'", bobs)[0]?.n ??
      0;
    await until(() => twoWaits() === 0, 120_000);
    const copy = (record: RecordId) => one.client.copyRecord(groupId, third, item, record, 0);
    expect(recordsOf(third, "item")).toEqual([await copy(item)]);
    const notes = recordsOf(third, "note");
    expect(new Set(notes)).toEqual(new Set([await copy(first), await copy(extra)]));
    for (const note of notes) {
      expect(valueOf(third, note, "parent")).toBe(await copy(item));
    }
    const refused = rowsOf<{ cause: string; type: string }>(
      "select cause, command ->> '$.type' as type from edit where state = 'refused' order by seq",
      bobs,
    );
    expect(refused).toEqual([
      { cause: "conflict", type: "item.create" },
      { cause: "conflict", type: "note.create" },
    ]);
  }, 240_000);

  test("of a book that a file moved to, with a highlight made since, gives that book its own file and the highlight, and leaves the first copy as it was", async () => {
    const one = await ready();
    const [rivers, coasts, paper, mark] = [1, 2, 3, 4].map(() => one.client.newRecord(homeId)) as [
      RecordId,
      RecordId,
      RecordId,
      RecordId,
    ];
    expect(
      await one.client.edit(homeId, [
        { type: "item.create", item: rivers, values: { title: "Rivers" } },
        { type: "item.create", item: coasts, values: { title: "Coasts" } },
        {
          type: "attachment.create",
          attachment: paper,
          parent: rivers,
          values: { title: "Rivers.pdf" },
        },
      ]),
    ).toMatchObject({ saved: true });
    const pdf = new File(["%PDF rivers"], "Rivers.pdf", { type: PDF });
    expect(await one.client.attach(homeId, paper, unset, pdf)).toEqual({ saved: true });
    await quiet();
    const sha256 = await sha256Of("%PDF rivers");
    expect(await copyTo(one.client, homeId, groupId, [rivers])).toMatchObject({
      made: 1,
      why: null,
    });
    await quiet();
    const shown = watching(one, { ask: "record", library: homeId, record: paper });
    await until(() => shown()?.parent.text === "here");
    const parent = shown()?.parent ?? gone;
    const base = parent.text === "here" ? parent.base : unset;
    expect(
      await one.client.edit(homeId, [
        { type: "record.move", record: paper, parent: coasts, base },
        {
          type: "annotation.create",
          annotation: mark,
          parent: paper,
          values: { type: "highlight", text: "weir", color: "#ffd400", page: "1" },
        },
      ]),
    ).toMatchObject({ saved: true });
    await quiet();
    const books = [
      { title: "Coasts", files: [{ sha256, marks: ["weir"] }] },
      { title: "Rivers", files: [{ sha256, marks: [] }] },
    ];
    expect(await copyTo(one.client, homeId, groupId, [coasts])).toMatchObject({
      made: 1,
      why: null,
    });
    await quiet();
    expect(booksIn(groupId)).toEqual(books);
    for (const book of [coasts, rivers]) {
      expect(await copyTo(one.client, homeId, groupId, [book])).toMatchObject({
        made: 0,
        there: 1,
        why: null,
      });
    }
    await quiet();
    expect(booksIn(groupId)).toEqual(books);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  interface Amid {
    readonly copied: RecordId;
    change(): Promise<void>;
    seen(copied: Copied): unknown;
    readonly before: unknown;
    readonly after: unknown;
  }
  const changes: Record<string, (one: Tab) => Promise<Amid>> = {
    "a note moves to another item with new text": async (one) => {
      const [rivers, coasts, note] = [1, 2, 3].map(() => one.client.newRecord(groupId)) as [
        RecordId,
        RecordId,
        RecordId,
      ];
      expect(
        await one.client.edit(groupId, [
          { type: "item.create", item: rivers, values: { title: "Rivers" } },
          { type: "item.create", item: coasts, values: { title: "Coasts" } },
          { type: "note.create", note, parent: rivers, values: { text: "<p>about silt</p>" } },
        ]),
      ).toMatchObject({ saved: true });
      return {
        copied: rivers,
        change: async () => {
          const base = (cell: string) => online.server.held(groupId, note, cell)?.version ?? null;
          expect(
            fromBob(
              one,
              groupId,
              { type: "record.move", record: note, parent: coasts, base: base("parent") },
              { type: "note.set_text", note, text: "<p>about weir</p>", base: base("text") },
            ),
          ).toMatchObject({ kind: "answer" });
          const shown = watching(one, { ask: "record", library: groupId, record: note });
          await until(() => {
            const now = shown();
            return (
              now?.kind === "note" &&
              held(now.parent) === coasts &&
              held(now.cells.text) === "<p>about weir</p>"
            );
          }, 60_000);
        },
        seen: ({ why, made }) => [why, made, notesUnder(homeId)],
        before: [null, 1, [["Rivers", ["<p>about silt</p>"]]]],
        after: [null, 1, [["Rivers", []]]],
      };
    },
    "a file goes to the trash": async (one) => {
      const { item, paper, sha256 } = await filed(one, groupId, "Rivers");
      return {
        copied: item,
        change: async () => {
          const base = online.server.held(groupId, paper, "trashed")?.version ?? null;
          expect(
            fromBob(one, groupId, { type: "record.trash", record: paper, trashed: true, base }),
          ).toMatchObject({ kind: "answer" });
          const shown = watching(one, { ask: "record", library: groupId, record: paper });
          await until(() => held(shown()?.trashed ?? gone) === true, 60_000);
        },
        seen: ({ why, made }) => [why, made, booksIn(homeId)],
        before: [null, 1, [{ title: "Rivers", files: [{ sha256, marks: [] }] }]],
        after: [null, 1, [{ title: "Rivers", files: [] }]],
      };
    },
    "the picture of a note arrives": async (one) => {
      const [note, image] = [one.client.newRecord(groupId), one.client.newRecord(groupId)];
      const text = `<p>Tide map</p><p><img data-attachment="${image}" alt="map"></p>`;
      expect(
        fromBob(one, groupId, { type: "note.create", note, parent: null, values: { text } }),
      ).toMatchObject({ kind: "answer" });
      const shown = watching(one, { ask: "record", library: groupId, record: note });
      await until(() => shown()?.kind === "note", 60_000);
      return {
        copied: note,
        change: async () => {
          const values = { title: "map.png" };
          expect(
            fromBob(one, groupId, {
              type: "attachment.create",
              attachment: image,
              parent: note,
              values,
            }),
          ).toMatchObject({ kind: "answer" });
          const picture = watching(one, { ask: "record", library: groupId, record: image });
          await until(() => picture()?.kind === "attachment", 60_000);
        },
        seen: ({ why, made }) => [why, made, recordsOf(homeId, "note")],
        before: [texts.copy.pictureNotYet("Tide map"), 0, []],
        after: [texts.copy.notUp, 0, []],
      };
    },
  };
  type Asked = Extract<Parameters<typeof air.drops>[0], { is: "asked" }>["ask"];
  const holds: Record<string, (ask: Asked) => boolean> = {
    "its entries": (ask) => ask.do === "ask" && ask.question.ask === "branches",
    "the target": (ask) =>
      ask.do === "ask" && ask.question.ask === "life" && ask.question.library === homeId,
    "its files": (ask) => ask.do === "copy",
  };

  test.each([
    ["a note moves to another item with new text", "its entries", "after"],
    ["a note moves to another item with new text", "the target", "before"],
    ["a note moves to another item with new text", "its files", "before"],
    ["a file goes to the trash", "its entries", "after"],
    ["a file goes to the trash", "the target", "before"],
    ["a file goes to the trash", "its files", "before"],
    ["the picture of a note arrives", "its entries", "after"],
    ["the picture of a note arrives", "the target", "before"],
  ] as const)(
    "of an entry in which %s while the copy waits for %s takes the entry as it was %s the change",
    async (change, hold, moment) => {
      const one = await ready();
      const amid = await (changes[change] as (one: Tab) => Promise<Amid>)(one);
      await quiet();
      const isAsked = holds[hold] as (ask: Asked) => boolean;
      const asked = new Set<string>();
      let isHeld = true;
      air.drops = (message) => {
        if (message.is === "asked" && isAsked(message.ask)) {
          asked.add(message.id);
          return isHeld;
        }
        return false;
      };
      let copied: Copied | undefined;
      void copyTo(one.client, groupId, homeId, [amid.copied]).then((done) => {
        copied = done;
      });
      await until(() => asked.size > 0, 60_000);
      await amid.change();
      expect(copied).toBeUndefined();
      isHeld = false;
      await until(() => copied !== undefined, 60_000);
      await quiet();
      expect(amid.seen(known(copied))).toEqual(amid[moment]);
      expect(refusedEdits()).toEqual([]);
    },
    240_000,
  );

  type Shown = Answer<{ ask: "record"; library: LibraryId; record: RecordId }> | undefined;
  interface Cut {
    readonly copied: RecordId;
    readonly note: RecordId;
    readonly entries: number;
    send(): number;
    isPart(note: Shown): boolean;
    isWhole(note: Shown): boolean;
    readonly after: unknown;
  }
  const cuts: Record<string, (one: Tab) => Promise<Cut>> = {
    "a note moved to another item with a new text, and on to a third item": async (one) => {
      const [rivers, coasts, deltas, note] = [1, 2, 3, 4].map(() =>
        one.client.newRecord(groupId),
      ) as [RecordId, RecordId, RecordId, RecordId];
      expect(
        await one.client.edit(groupId, [
          { type: "item.create", item: rivers, values: { title: "Rivers" } },
          { type: "item.create", item: coasts, values: { title: "Coasts" } },
          { type: "item.create", item: deltas, values: { title: "Deltas" } },
          { type: "note.create", note, parent: rivers, values: { text: "<p>about silt</p>" } },
        ]),
      ).toMatchObject({ saved: true });
      const base = (cell: string) => online.server.held(groupId, note, cell)?.version ?? null;
      return {
        copied: rivers,
        note,
        entries: 1,
        send: () => {
          fromBob(
            one,
            groupId,
            { type: "record.move", record: note, parent: coasts, base: base("parent") },
            { type: "note.set_text", note, text: "<p>about weir</p>", base: base("text") },
          );
          const from = online.server.library(groupId).head;
          fromBob(one, groupId, {
            type: "record.move",
            record: note,
            parent: deltas,
            base: base("parent"),
          });
          return from;
        },
        isPart: (shown) =>
          shown?.kind === "note" &&
          held(shown.parent) === rivers &&
          held(shown.cells.text) === "<p>about weir</p>",
        isWhole: (shown) => shown?.kind === "note" && held(shown.parent) === deltas,
        after: [["Rivers", []]],
      };
    },
    "a note was made and got its only text later": async (one) => {
      const [rivers, note] = [one.client.newRecord(groupId), one.client.newRecord(groupId)];
      return {
        copied: rivers,
        note,
        entries: 2,
        send: () => {
          fromBob(
            one,
            groupId,
            { type: "item.create", item: rivers, values: { title: "Rivers" } },
            { type: "note.create", note, parent: rivers, values: { text: "<p>first</p>" } },
          );
          const from = online.server.library(groupId).head;
          const base = online.server.held(groupId, note, "text")?.version ?? null;
          fromBob(one, groupId, { type: "note.set_text", note, text: "<p>second</p>", base });
          return from;
        },
        isPart: (shown) => shown?.kind === "note" && held(shown.parent) === rivers,
        isWhole: (shown) => shown?.kind === "note" && held(shown.cells.text) === "<p>second</p>",
        after: [["Rivers", ["<p>second</p>"]]],
      };
    },
  };

  test.each(Object.keys(cuts))(
    "of an entry while this device has part of a sequence of pages, in which %s, is refused, and goes offline once it has the whole sequence",
    async (name) => {
      const one = await ready();
      const cut = await (cuts[name] as (one: Tab) => Promise<Cut>)(one);
      await quiet();
      online.server.pageEntries = cut.entries;
      const release = pagesHeld(groupId, cut.send());
      const shown = watching(one, { ask: "record", library: groupId, record: cut.note });
      await until(() => cut.isPart(shown()), 120_000);
      const edits = rowsOf("select 1 from edit").length;
      expect(await copyTo(one.client, groupId, homeId, [cut.copied])).toEqual({
        ...nothing,
        why: texts.copy.partial,
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      release();
      await until(() => cut.isWhole(shown()), 120_000);
      online.isDown = () => true;
      expect(await copyTo(one.client, groupId, homeId, [cut.copied])).toMatchObject({
        made: 1,
        why: null,
      });
      online.isDown = () => false;
      await quiet();
      expect(notesUnder(homeId)).toEqual(cut.after);
      expect(refusedEdits()).toEqual([]);
    },
    240_000,
  );

  test("while the library loads again after a restore brings the note as the screen shows it, and not a name that the user took out before", async () => {
    const one = await ready();
    const [paper, note] = [homeId, homeId].map((of) => one.client.newRecord(of)) as [
      RecordId,
      RecordId,
    ];
    const written = (name: string) => `<p>Interview</p><p>${name}</p>`;
    const born: Many<Draft> = [
      { type: "item.create", item: paper, values: { title: "Rivers" } },
      { type: "note.create", note, parent: paper, values: { text: written("Ada Verrin") } },
    ];
    expect(await one.client.edit(homeId, born)).toMatchObject({ saved: true });
    const seen = watching(one, { ask: "record", library: homeId, record: note });
    const text = () => {
      const answer = seen();
      return answer?.kind === "note" && answer.cells.text.text === "here"
        ? answer.cells.text
        : undefined;
    };
    const write = async (name: string) => {
      const base = known(text()).base;
      const draft: Draft = { type: "note.set_text", note, text: written(name), base };
      expect(await one.client.edit(homeId, [draft])).toMatchObject({ saved: true });
      await quiet();
      await until(() => text()?.value === written(name), 60_000);
    };
    await quiet();
    await until(() => text() !== undefined, 60_000);
    await write("Participant 4");
    const restore = online.server.save();
    await write("Participant 04");
    await until(
      () =>
        rowsOf("select 1 from cell c join library l on l.shown = c.copy where c.value glob '*04*'")
          .length === 1,
      60_000,
    );
    restore();
    const release = pagesHeld(homeId, 0);
    await until(() => refusedEdits().length === 1, 120_000);
    await quiet();
    const shown = text()?.value;
    await shownIn(one, groupId);
    expect(await copyTo(one.client, homeId, groupId, [paper])).toMatchObject({
      made: 1,
      why: null,
    });
    await quiet();
    const last = written("Participant 04");
    expect({ shown, copied: notesUnder(groupId) }).toEqual({
      shown: last,
      copied: [["Rivers", [last]]],
    });
    release();
    await until(() => text()?.value === written("Participant 4"), 300_000);
    expect(notesUnder(groupId)).toEqual([["Rivers", [last]]]);
  }, 240_000);

  test("while the library loads again after a restore, on a device that attached a file before it, brings the text of the other device, and not a name that the user had put into the note for a while", async () => {
    const one = await ready();
    const [paper, note, attachment] = Array.from({ length: 3 }, () =>
      one.client.newRecord(homeId),
    ) as [RecordId, RecordId, RecordId];
    const written = (name: string) => `<p>Interview</p><p>${name}</p>`;
    const born: Many<Draft> = [
      { type: "item.create", item: paper, values: { title: "Rivers" } },
      { type: "note.create", note, parent: paper, values: { text: written("Participant 4") } },
      { type: "attachment.create", attachment, parent: null, values: { title: "Tides.pdf" } },
    ];
    expect(await one.client.edit(homeId, born)).toMatchObject({ saved: true });
    const pdf = new File(["%PDF tides"], "Tides.pdf", { type: PDF });
    expect(await one.client.attach(homeId, attachment, unset, pdf)).toEqual({ saved: true });
    const seen = watching(one, { ask: "record", library: homeId, record: note });
    const text = () => {
      const answer = seen();
      return answer?.kind === "note" && answer.cells.text.text === "here"
        ? answer.cells.text
        : undefined;
    };
    await quiet();
    await until(() => text() !== undefined, 60_000);
    const restore = online.server.save();
    fromElsewhere(alice)(one, homeId, {
      type: "note.set_text",
      note,
      text: written("Participant 04"),
      base: online.server.held(homeId, note, "text")?.version ?? null,
    });
    await until(() => text()?.value === written("Participant 04"), 60_000);
    restore();
    const release = pagesHeld(homeId, 0, ["changes", "commands"]);
    await until(() => rowsOf("select 1 from epoch").length === 2, 120_000);
    const write = async (name: string) => {
      const { base } = known(text());
      const draft: Draft = { type: "note.set_text", note, text: written(name), base };
      expect(await one.client.edit(homeId, [draft])).toMatchObject({ saved: true });
      await until(() => text()?.value === written(name), 60_000);
    };
    await write("Participant 5, Ada Verrin");
    await pass(61_000);
    online.isDown = (path) => path === "/v1/libraries";
    await write("Participant 5");
    release("commands");
    await until(() => refusedEdits().length === 2, 120_000);
    await quiet();
    await shownIn(one, groupId);
    const shown = text()?.value;
    expect(await copyTo(one.client, homeId, groupId, [paper])).toMatchObject({
      made: 1,
      why: null,
    });
    await quiet();
    const last = written("Participant 04");
    expect({ shown, copied: notesUnder(groupId) }).toEqual({
      shown: last,
      copied: [["Rivers", [last]]],
    });
    expect(fileStates(homeId)).toEqual(["applied"]);
  }, 240_000);

  test("leaves the notes and files in the trash behind", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const group = { client: one.client, library: groupId };
    expect(await trash(group, [seeded.note, seeded.paper], true)).toMatchObject({ why: null });
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({ made: 1 });
    await quiet();
    expect(recordsOf(homeId, "note")).toEqual([]);
    expect(recordsOf(homeId, "attachment")).toEqual([
      await one.client.copyRecord(groupId, homeId, seeded.item, seeded.link, 0),
    ]);
    expect(recordsOf(homeId, "annotation")).toEqual([]);
  }, 120_000);

  test.each([
    ["an entry", "Slow tides 1", ({ item }: Seeded) => item],
    ["a file whose entry", "Paper.pdf", ({ paper }: Seeded) => paper],
  ])(
    "of a selection in which %s went to the trash since is refused by its name, and sends nothing",
    async (_, name, chosen) => {
      const one = await ready();
      const seeded = await paperIn(one, groupId);
      const other = await openTab({ who: { account }, visible: false });
      tabs.push(other);
      const group = { client: other.client, library: groupId };
      expect(await trash(group, [seeded.item], true)).toMatchObject({ why: null });
      await quiet();
      const edits = rowsOf("select 1 from edit").length;
      const posts = posted();
      expect(await copyTo(one.client, groupId, homeId, [seeded.other, chosen(seeded)])).toEqual({
        ...nothing,
        why: texts.copy.inTrash(name),
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      await quiet();
      expect(posted()).toBe(posts);
      expect(recordsOf(homeId, "item")).toEqual([]);
      expect(digestsIn(homeId)).toEqual([]);
    },
    120_000,
  );

  test("is refused into a library the account may not change, and into its own", async () => {
    const one = await ready();
    const seeded = await paperIn(one, homeId);
    expect(await copyTo(one.client, homeId, homeId, [seeded.item])).toMatchObject({
      made: 0,
      why: "You may not change that library.",
    });
    online.server.admit(groupId, alice, false);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.records === false,
      120_000,
    );
    expect(await copyTo(one.client, homeId, groupId, [seeded.item])).toMatchObject({
      made: 0,
      why: "You may not change that library.",
    });
  }, 240_000);

  test("made offline is there already while it waits; denied, and repeated once the account may write again, it is not there and saves nothing", async () => {
    const one = await ready();
    const item = one.client.newRecord(homeId);
    expect(
      await one.client.edit(homeId, [{ type: "item.create", item, values: { title: "Shores" } }]),
    ).toMatchObject({ saved: true });
    await quiet();
    online.isDown = () => true;
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1, why: null });
    expect(await copyTo(one.client, homeId, groupId, [item])).toEqual({
      ...nothing,
      there: 1,
      why: null,
    });
    online.server.admit(groupId, alice, false);
    online.isDown = () => false;
    await until(() => refusedEdits().includes("denied"), 120_000);
    online.server.admit(groupId, alice, true);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.records === true,
      120_000,
    );
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, homeId, groupId, [item])).toEqual({
      ...nothing,
      undecided: 1,
      why: null,
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    await quiet();
    expect(recordsOf(groupId, "item")).toEqual([]);
  }, 240_000);

  test.each([
    ["is let in again, is there already", true],
    ["may write again, waits under “Changes to decide”", false],
  ])(
    "repeated once the first copy is given up and the member who made a later one offline %s, and brings no note added since",
    async (_, isLetIn) => {
      const one = await ready();
      const item = one.client.newRecord(homeId);
      expect(
        await one.client.edit(homeId, [{ type: "item.create", item, values: { title: "Shores" } }]),
      ).toMatchObject({ saved: true });
      await quiet();
      online.isDown = () => true;
      const copy = () => copyTo(one.client, homeId, groupId, [item]);
      expect(await copy()).toMatchObject({ made: 1, why: null });
      const first = await one.client.copyRecord(homeId, groupId, item, item, 0);
      const group = { client: one.client, library: groupId };
      expect(await trash(group, [first], true)).toMatchObject({ why: null });
      expect(await copy()).toMatchObject({ made: 1, why: null });
      const second = await one.client.copyRecord(homeId, groupId, item, item, 1);
      online.server.admit(groupId, alice, isLetIn ? null : false);
      online.isDown = () => false;
      const kept = watching(one, { ask: "kept" });
      await until(() => kept()?.edits.length === 3, 120_000);
      const firsts = kept()?.edits.filter(({ record }) => record === first) ?? [];
      expect(firsts).toHaveLength(2);
      await one.client.dismiss({ edits: firsts.map(({ id }) => id), files: [] });
      await until(() => kept()?.edits.length === 1, 60_000);
      online.server.admit(groupId, alice, true);
      const libraries = watching(one, { ask: "libraries" });
      await until(
        () => libraries()?.find((row) => row.library === groupId)?.rights.records === true,
        120_000,
      );
      if (isLetIn) {
        await until(() => kept()?.edits.length === 0, 120_000);
      }
      await shownIn(one, groupId);
      await quiet();
      const made = isLetIn ? [second] : [];
      expect(recordsOf(groupId, "item")).toEqual(made);
      const note = one.client.newRecord(homeId);
      expect(
        await one.client.edit(homeId, [
          { type: "note.create", note, parent: item, values: { text: "<p>Later</p>" } },
        ]),
      ).toMatchObject({ saved: true });
      await quiet();
      const edits = rowsOf("select 1 from edit").length;
      expect(await copy()).toEqual({
        ...nothing,
        ...(isLetIn ? { there: 1 } : { undecided: 1 }),
        why: null,
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      await quiet();
      expect(recordsOf(groupId, "item")).toEqual(made);
      expect(recordsOf(groupId, "note")).toEqual([]);
    },
    240_000,
  );
});

async function keep(one: Tab, added: boolean) {
  const state = watching(one, { ask: "state" });
  await until(() => state() !== undefined);
  const { changes } = known(state()).keeping;
  expect(await one.client.keepAdded({ added, changes })).toEqual({ added, changes: changes + 1 });
}
const bytesOf = () => known(disk.accounts.get(account)).bytes;
const onDevice = async (sha256: string) => (await bytesOf().get(sha256 as Sha256)) !== null;
const nothing = {
  made: 0,
  refused: 0,
  there: 0,
  undecided: 0,
  uploading: 0,
  filesLeft: 0,
  tooOften: 0,
};

async function filed(
  { client }: Tab,
  library: LibraryId,
  title: string,
  values: Values<"attachment"> = { title: `${title}.pdf` },
) {
  const [item, paper] = [client.newRecord(library), client.newRecord(library)];
  expect(
    await client.edit(library, [
      { type: "item.create", item, values: { title } },
      { type: "attachment.create", attachment: paper, parent: item, values },
    ]),
  ).toMatchObject({ saved: true });
  const bytes = `%PDF ${title}`;
  const pdf = new File([bytes], `${title}.pdf`, { type: PDF });
  expect(await client.attach(library, paper, unset, pdf)).toEqual({ saved: true });
  return { item, paper, sha256: await sha256Of(bytes) };
}

describe("a copy owns its files", () => {
  test("a purge of the original by another member before the copy goes out leaves the copy its file", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${homeId}/`);
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({
      made: 1,
      why: null,
    });
    const group = { client: two.client, library: groupId };
    expect(await trash(group, [seeded.item], true)).toMatchObject({ why: null });
    await until(() => valueOf(groupId, seeded.item, "trashed") === true, 120_000);
    expect(await purge(group, [seeded.item], await familyOf(group, [seeded.item]))).toMatchObject({
      why: null,
    });
    await until(() => valueOf(groupId, seeded.item, "purged") === true, 120_000);
    isHeld = false;
    await quiet();
    await expectWhole(one, seeded, homeId);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("a file whose upload has not finished on this device goes with its bytes, before the original", async () => {
    const one = await ready();
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
    const { item, paper, sha256 } = await filed(one, groupId, "New");
    expect(await copyTo(one.client, groupId, homeId, [item])).toMatchObject({ made: 1, why: null });
    const copied = await one.client.copyRecord(groupId, homeId, item, paper, 0);
    await until(() => valueOf(homeId, copied, "file")?.sha256 === sha256, 120_000);
    expect(valueOf(groupId, paper, "file")).toBeUndefined();
    isHeld = false;
    await quiet();
    expect(valueOf(groupId, paper, "file")).toMatchObject({ sha256 });
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("a file whose upload waits on this device for its next try goes with its bytes, offline", async () => {
    const one = await ready();
    const { respond } = bucket;
    let refusals = 3;
    bucket.respond = (post) => {
      if (refusals > 0) {
        refusals -= 1;
        post.answer(400);
      } else {
        respond(post);
      }
    };
    const { item, paper, sha256 } = await filed(one, groupId, "Retried");
    await until(
      () =>
        rowsOf("select 1 from upload where state = 'waiting' and cause is not null").length === 1,
      300_000,
    );
    const kept = watching(one, { ask: "kept" });
    await until(() => kept()?.files.length === 1);
    online.isDown = () => true;
    expect(await copyTo(one.client, groupId, homeId, [item])).toMatchObject({ made: 1, why: null });
    online.isDown = () => false;
    const copied = await one.client.copyRecord(groupId, homeId, item, paper, 0);
    await until(() => valueOf(homeId, copied, "file")?.sha256 === sha256, 300_000);
    await until(() => valueOf(groupId, paper, "file")?.sha256 === sha256, 600_000);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test.each([
    ["without", {}],
    ["with", { url: "https://example.org/denied" }],
  ])(
    "a copy of a file %s a URL whose upload the server denied before it made a command is refused",
    async (_, values) => {
      const one = await ready();
      const [valid, item, paper] = [1, 2, 3].map(() => one.client.newRecord(groupId)) as [
        RecordId,
        RecordId,
        RecordId,
      ];
      expect(
        await one.client.edit(groupId, [
          { type: "item.create", item: valid, values: { title: "Valid" } },
          { type: "item.create", item, values: { title: "Denied" } },
          { type: "attachment.create", attachment: paper, parent: item, values },
        ]),
      ).toMatchObject({ saved: true });
      await quiet();
      online.server.admit(groupId, alice, true, false);
      const pdf = new File(["%PDF denied"], "Denied.pdf", { type: PDF });
      expect(await one.client.attach(groupId, paper, unset, pdf)).toEqual({ saved: true });
      await until(
        () =>
          rowsOf("select 1 from upload where state = 'stopped' and cause = 'denied'").length === 1,
        60_000,
      );
      const edits = rowsOf("select 1 from edit").length;
      expect(await copyTo(one.client, groupId, homeId, [valid, item])).toEqual({
        ...nothing,
        why: "The server did not take a file of these entries. Decide on it first, then copy again.",
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      expect(recordsOf(homeId, "item")).toEqual([]);
      expect(recordsOf(homeId, "attachment")).toEqual([]);
    },
    120_000,
  );

  test("a copy of a file that another device has not uploaded yet is refused, and has the file once it is up", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
    const { item, paper, sha256 } = await filed(two, groupId, "Elsewhere", {});
    const seen = watching(one, { ask: "record", library: groupId, record: paper });
    await until(() => seen()?.kind === "attachment", 60_000);
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [item])).toEqual({
      ...nothing,
      why: "A file has not reached the server yet. Copy again once it has.",
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    isHeld = false;
    await until(() => {
      const file = seen()?.file;
      return file?.text === "here" && file.value !== null;
    }, 120_000);
    expect(await copyTo(one.client, groupId, homeId, [item])).toMatchObject({ made: 1 });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, item, paper, 0);
    expect(valueOf(homeId, copied, "file")).toMatchObject({ sha256 });
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("an attachment of another device whose address came after it was made, and that has no file yet, is refused; a link made with its address is a link", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
    const { item, paper, sha256 } = await filed(two, groupId, "Addressed");
    const link = two.client.newRecord(groupId);
    expect(
      await two.client.edit(groupId, [
        {
          type: "attachment.set",
          attachment: paper,
          field: "url",
          value: "https://example.org/a",
          base: unset,
        },
        {
          type: "attachment.create",
          attachment: link,
          parent: item,
          values: { title: "Publisher", url: "https://example.org/tides" },
        },
      ]),
    ).toMatchObject({ saved: true });
    const seen = watching(one, { ask: "record", library: groupId, record: paper });
    const linked = watching(one, { ask: "record", library: groupId, record: link });
    await until(() => {
      const url = seen()?.kind === "attachment" ? seen()?.cells : undefined;
      return (
        linked()?.kind === "attachment" &&
        url !== undefined &&
        "url" in url &&
        url.url.text === "here"
      );
    }, 60_000);
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [item])).toEqual({
      ...nothing,
      why: texts.copy.unresolved("Addressed.pdf"),
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    isHeld = false;
    await until(() => {
      const file = seen()?.file;
      return file?.text === "here" && file.value !== null;
    }, 120_000);
    expect(await copyTo(one.client, groupId, homeId, [item])).toMatchObject({ made: 1, why: null });
    await quiet();
    const copy = (record: RecordId) => one.client.copyRecord(groupId, homeId, item, record, 0);
    expect(valueOf(homeId, await copy(paper), "file")).toMatchObject({ sha256 });
    expect(valueOf(homeId, await copy(paper), "url")).toBe("https://example.org/a");
    expect(valueOf(homeId, await copy(link), "url")).toBe("https://example.org/tides");
    expect(valueOf(homeId, await copy(link), "file")).toBeUndefined();
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("a copied file with an address is no link to a member who copies it on while its upload waits", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    await shownIn(two, bobsHome);
    const { item, paper, sha256 } = await filed(one, homeId, "Addressed");
    const address = "https://example.org/addressed";
    expect(
      await one.client.edit(homeId, [
        { type: "attachment.set", attachment: paper, field: "url", value: address, base: unset },
      ]),
    ).toMatchObject({ saved: true });
    await quiet();
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
    expect(await copyTo(one.client, homeId, groupId, [item])).toMatchObject({ made: 1, why: null });
    const copy = (from: LibraryId, to: LibraryId, root: RecordId, record = root) =>
      one.client.copyRecord(from, to, root, record, 0);
    const [inGroup, groupPaper] = [
      await copy(homeId, groupId, item),
      await copy(homeId, groupId, item, paper),
    ];
    const seen = watching(two, { ask: "record", library: groupId, record: groupPaper });
    await until(() => {
      const shown = seen();
      return shown?.kind === "attachment" && held(shown.cells.url) === address;
    }, 120_000);
    const bobs = bobsHome as string as AccountDir;
    const edits = rowsOf("select 1 from edit", bobs).length;
    expect(await copyTo(two.client, groupId, bobsHome, [inGroup])).toEqual({
      ...nothing,
      why: texts.copy.unresolved("Addressed.pdf"),
    });
    expect(rowsOf("select 1 from edit", bobs)).toHaveLength(edits);
    isHeld = false;
    await until(() => held(seen()?.file ?? gone) !== null, 120_000);
    expect(await copyTo(two.client, groupId, bobsHome, [inGroup])).toMatchObject({
      made: 1,
      why: null,
    });
    const own = await copy(groupId, bobsHome, inGroup, groupPaper);
    await until(() => valueOf(bobsHome, own, "file") !== undefined, 120_000);
    expect(valueOf(bobsHome, own, "file")).toMatchObject({ sha256 });
    expect(valueOf(bobsHome, own, "url")).toBe(address);
    expect(valueOf(groupId, groupPaper, "url")).toBe(address);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);
});

describe("the steps of a copy", () => {
  test("offline, a file that is not on the device stops the whole copy, and nothing is saved", async () => {
    const one = await ready();
    await keep(one, false);
    const seeded = await paperIn(one, groupId);
    await pass(10_000);
    expect(await onDevice(seeded.file.sha256)).toBe(false);
    online.isDown = () => true;
    const edits = rowsOf("select 1 from edit").length;
    const copied = await copyTo(one.client, groupId, homeId, [seeded.item]);
    expect(copied).toMatchObject(nothing);
    expect([
      texts.copy.fileNot("not reached", "Paper.pdf"),
      texts.copy.fileNot("not reached", "a.png"),
    ]).toContain(copied.why);
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 240_000);

  test("a download that finds no file stops the whole copy, and names the file", async () => {
    const one = await ready();
    await keep(one, false);
    const seeded = await paperIn(one, groupId);
    await pass(10_000);
    const { answer } = online.server;
    vi.spyOn(online.server, "answer").mockImplementation((by, route, request) =>
      route === "download" &&
      (request as { params: { attachment: RecordId } }).params.attachment === seeded.image
        ? ({ kind: "refused", status: 404, problem: null, retryAfter: null } as never)
        : answer(by, route, request as never),
    );
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toEqual({
      ...nothing,
      why: texts.copy.fileNot("no file", "a.png"),
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    await quiet();
    expect(recordsOf(homeId, "item")).toEqual([]);
  }, 240_000);

  test("a file that the device fails to read stops the whole copy, and names the file", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const bytes = bytesOf();
    const { get } = bytes;
    vi.spyOn(bytes, "get").mockImplementation(async (sha256) => {
      if (sha256 === seeded.file.sha256) {
        throw new Error("the disk did not answer");
      }
      return get(sha256);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const edits = rowsOf("select 1 from edit").length;
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toEqual({
      ...nothing,
      why: texts.copy.fileNot("failed", "Paper.pdf"),
    });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
  }, 240_000);

  test("a tab without “Remember this device” copies no file, and copies entries without one", async () => {
    const one = await openTab({ who: { tokens: tokens(1, false) } });
    tabs.push(one);
    await shownIn(one, groupId);
    await shownIn(one, homeId);
    const { item, paper } = await filed(one, groupId, "Filed");
    const plain = one.client.newRecord(groupId);
    expect(
      await one.client.edit(groupId, [
        { type: "item.create", item: plain, values: { title: "Plain" } },
      ]),
    ).toMatchObject({ saved: true });
    await until(() => valueOf(groupId, paper, "file") !== undefined, 120_000);
    const posts = posted();
    expect(await copyTo(one.client, groupId, homeId, [plain, item])).toEqual({
      ...nothing,
      why: texts.copy.notStored,
    });
    expect(await copyTo(one.client, groupId, homeId, [plain])).toMatchObject({
      made: 1,
      why: null,
    });
    const copied = await one.client.copyRecord(groupId, homeId, plain, plain, 0);
    await until(() => recordsOf(homeId, "item").length === 1, 120_000);
    expect(recordsOf(homeId, "item")).toEqual([copied]);
    expect(recordsOf(homeId, "attachment")).toEqual([]);
    expect(posted()).toBe(posts);
  }, 240_000);

  test("without the confirmation of the tab nothing is saved, and the bytes go free after 10 seconds", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const attachment = one.client.newRecord(groupId);
    expect(
      await one.client.edit(groupId, [
        { type: "attachment.create", attachment, parent: null, values: { title: "Extra" } },
      ]),
    ).toMatchObject({ saved: true });
    const two = await openTab({ who: { account }, visible: false });
    tabs.push(two);
    air.drops = (message) => message.is === "asked" && message.ask.do === "confirm";
    const copying = copyTo(two.client, groupId, homeId, [seeded.item]);
    await until(
      () => air.heard.some((message) => message.is === "answered" && message.reply === "prepared"),
      60_000,
    );
    two.client.close();
    tabs = [one];
    expect(await copying).toMatchObject({ made: 0 });
    const extra = new File(["%PDF while the copy holds"], "Extra.pdf", { type: PDF });
    disk.fits = 0;
    expect(await one.client.attach(groupId, attachment, unset, extra)).toEqual({
      saved: false,
      why: "disk full",
    });
    await pass(10_000);
    expect(await one.client.attach(groupId, attachment, unset, extra)).toEqual({ saved: true });
    disk.fits = Number.POSITIVE_INFINITY;
    await quiet();
    expect(recordsOf(homeId, "item")).toEqual([]);
    expect(fileStates(homeId)).toEqual([]);
  }, 240_000);

  test("a lost answer that the copy is saved comes again from the next owner, also after a purge of the original", async () => {
    const one = await ready();
    await keep(one, false);
    const seeded = await paperIn(one, groupId);
    await pass(10_000);
    const two = await openTab({ who: { account }, visible: false });
    tabs.push(two);
    const confirms = new Set<string>();
    air.drops = (message) => {
      if (message.is === "asked" && message.ask.do === "confirm") {
        confirms.add(message.id);
      }
      return message.is === "answered" && confirms.has(message.id);
    };
    const copying = copyTo(two.client, groupId, homeId, [seeded.item]);
    const paper = await one.client.copyRecord(groupId, homeId, seeded.item, seeded.paper, 0);
    await until(() => valueOf(homeId, paper, "file") !== undefined, 120_000);
    await quiet();
    const group = { client: one.client, library: groupId };
    expect(await trash(group, [seeded.item], true)).toMatchObject({ why: null });
    await quiet();
    expect(await purge(group, [seeded.item], await familyOf(group, [seeded.item]))).toMatchObject({
      why: null,
    });
    await quiet();
    expect(valueOf(groupId, seeded.item, "purged")).toBe(true);
    await pass(10_000);
    expect(await onDevice(seeded.file.sha256)).toBe(false);
    one.client.close();
    tabs = [two];
    await pass(3_000);
    air.drops = () => false;
    two.show(true);
    await pass(5_000);
    expect(await copying).toEqual({ ...nothing, made: 1, why: null });
    await quiet();
    expect(recordsOf(homeId, "item")).toHaveLength(1);
    expect(valueOf(homeId, paper, "file")).toEqual(seeded.file);
  }, 240_000);

  test("a saved copy sends its files after the tab closes and another opens", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    online.isDown = (path) => path.startsWith(`/v1/libraries/${homeId}/`);
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({ made: 1 });
    one.client.close();
    tabs = [];
    await settled();
    const back = await openTab({ who: { account } });
    tabs.push(back);
    online.isDown = () => false;
    await quiet();
    await expectWhole(back, seeded, homeId);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test.each([1, 2])(
    "a failure of upload %i of two while it saves the uploads leaves no part of the copy",
    async (failing) => {
      const one = await ready();
      const seeded = await paperIn(one, groupId);
      const edits = rowsOf("select 1 from edit").length;
      const uploads = rowsOf("select 1 from upload").length;
      let tried = 0;
      disk.meets = (sql) => {
        if (sql.startsWith("insert into upload(") && ++tried === failing) {
          throw new Error("disk full");
        }
      };
      expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toEqual({
        ...nothing,
        why: shared.unsaved["disk full"],
      });
      disk.meets = () => {};
      expect(tried).toBe(failing);
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      expect(rowsOf("select 1 from upload")).toHaveLength(uploads);
      await quiet();
      expect(recordsOf(homeId, "item")).toEqual([]);
      expect(fileStates(homeId)).toEqual([]);
    },
    240_000,
  );

  test("a tab warns before it closes from the start of a copy, also while it reads the entries", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const warns = () => !one.window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(warns()).toBe(false);
    const asked = new Set<string>();
    let isHeld = true;
    air.drops = (message) => {
      if (message.is === "asked" && message.ask.do === "ask") {
        if (message.ask.question.ask === "branches") {
          asked.add(message.id);
        }
      }
      return isHeld && message.is === "answered" && asked.has(message.id);
    };
    let copied: unknown;
    void copyTo(one.client, groupId, homeId, [seeded.item]).then((done) => {
      copied = done;
    });
    await until(() => asked.size > 0, 60_000);
    await pass(3_000);
    expect(copied).toBeUndefined();
    expect(warns()).toBe(true);
    isHeld = false;
    await until(() => copied !== undefined, 60_000);
    expect(copied).toMatchObject({ made: 1, why: null });
    expect(warns()).toBe(false);
  }, 240_000);

  test("keeps a stored file name that the server takes, however long", async () => {
    const one = await ready();
    const { item, paper } = await filed(one, groupId, "Long");
    await quiet();
    const shown = watching(one, { ask: "record", library: groupId, record: paper });
    await until(() => held(shown()?.file ?? gone) !== null);
    const cell = known(shown() ?? undefined).file;
    const stored = known(held(cell));
    const filename = `${"n".repeat(1_020)}.pdf`;
    const base = cell.text === "here" ? cell.base : unset;
    const renamed = { ...stored, type: "attachment.set_file", attachment: paper, filename, base };
    expect(await one.client.edit(groupId, [renamed as Draft])).toMatchObject({ saved: true });
    await quiet();
    expect(valueOf(groupId, paper, "file")).toMatchObject({ filename });
    expect(await copyTo(one.client, groupId, homeId, [item])).toMatchObject({ made: 1, why: null });
    await quiet();
    const copied = await one.client.copyRecord(groupId, homeId, item, paper, 0);
    expect(valueOf(homeId, copied, "file").filename).toBe(valueOf(groupId, paper, "file").filename);
    expect(valueOf(homeId, copied, "file")).toEqual(valueOf(groupId, paper, "file"));
  }, 240_000);

  test("room for a download passes over the bytes that the copy holds", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    await keep(one, false);
    const later = await filed(one, groupId, "Later");
    await quiet();
    await pass(10_000);
    expect(await onDevice(later.sha256)).toBe(false);
    const edits = rowsOf("select 1 from edit").length;
    disk.fits = 0;
    expect(await copyTo(one.client, groupId, homeId, [seeded.item, later.item])).toEqual({
      ...nothing,
      why: texts.copy.fileNot("disk full", "Later.pdf"),
    });
    disk.fits = Number.POSITIVE_INFINITY;
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(await onDevice(seeded.file.sha256)).toBe(true);
  }, 240_000);

  test("bytes on the device that do not match their digest are downloaded again", async () => {
    const one = await ready();
    const seeded = await paperIn(one, groupId);
    const bytes = bytesOf();
    const { get, save } = bytes;
    let isDamaged = true;
    vi.spyOn(bytes, "get").mockImplementation(async (sha256) =>
      sha256 === seeded.file.sha256 && isDamaged ? new Blob(["%PDF damaged"]) : get(sha256),
    );
    vi.spyOn(bytes, "save").mockImplementation(async (sha256, body) => {
      const stored = await save(sha256, body);
      isDamaged &&= sha256 !== seeded.file.sha256;
      return stored;
    });
    const asked = () =>
      online.asked.filter((path) => path === `/v1/libraries/${groupId}/files/${seeded.paper}`)
        .length;
    const before = asked();
    expect(await copyTo(one.client, groupId, homeId, [seeded.item])).toMatchObject({
      made: 1,
      why: null,
    });
    expect(asked()).toBe(before + 1);
    await quiet();
    await expectWhole(one, seeded, homeId);
  }, 240_000);

  const heldDownload = (sha256: string) => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const { fetch } = globalThis;
    const download = {
      asked: 0,
      end: (text: string) => {
        const out = writable.getWriter();
        void out.write(new TextEncoder().encode(text));
        void out.close();
      },
    };
    vi.stubGlobal("fetch", (address: string, init: RequestInit) => {
      if (new URL(String(address), "https://api.example").pathname === `/files/${sha256}`) {
        download.asked += 1;
        return Promise.resolve(new Response(readable));
      }
      return fetch(address, init);
    });
    return download;
  };
  const copying = (tab: Tab, records: readonly RecordId[], from = groupId, to = homeId) => {
    const copied: { done?: Copied } = {};
    void copyTo(tab.client, from, to, records).then((done) => {
      copied.done = done;
    });
    return copied;
  };
  const replaced = async (by: Tab, paper: RecordId, text: string, library = groupId) => {
    const version = known(online.server.held(library, paper, "file")).version;
    const pdf = new File([text], "Rivers.pdf", { type: PDF });
    expect(await by.client.attach(library, paper, { version } as Base, pdf)).toEqual({
      saved: true,
    });
    const sha256 = await sha256Of(text);
    await until(() => valueOf(library, paper, "file")?.sha256 === sha256, 120_000);
    return sha256;
  };

  test("that fails after the device lost the library of its files keeps none of the bytes it downloaded", async () => {
    const one = await ready();
    await keep(one, false);
    const first = await filed(one, groupId, "First");
    const second = await filed(one, groupId, "Second");
    await quiet();
    await pass(10_000);
    expect([await onDevice(first.sha256), await onDevice(second.sha256)]).toEqual([false, false]);
    const download = heldDownload(first.sha256);
    const copied = copying(one, [first.item, second.item]);
    await until(() => download.asked === 1, 60_000);
    online.server.admit(groupId, alice, null);
    await until(() => rowsOf("select 1 from library where state = 'lost'").length === 1, 120_000);
    download.end("%PDF First");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toEqual({ ...nothing, why: texts.copy.fileNot("no file", "Second.pdf") });
    await pass(10_000);
    expect([await onDevice(first.sha256), await onDevice(second.sha256)]).toEqual([false, false]);
    expect(recordsOf(homeId, "item")).toEqual([]);
  }, 240_000);

  test("leaves the newer file that another tab keeps offline as it was, when its download of the older one ends last", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    await keep(one, false);
    const { item, paper, sha256 } = await filed(one, groupId, "Rivers");
    await quiet();
    await pass(10_000);
    expect(await onDevice(sha256)).toBe(false);
    const download = heldDownload(sha256);
    const copied = copying(one, [item]);
    await until(() => download.asked === 1, 60_000);
    const newer = await replaced(two, paper, "%PDF B");
    const seen = watching(one, { ask: "record", library: groupId, record: paper });
    await until(() => held(seen()?.file ?? gone)?.sha256 === newer, 120_000);
    const three = await openTab({ who: { account }, visible: false });
    tabs.push(three);
    expect(await three.client.file({ library: groupId, attachment: paper }, true)).toMatchObject({
      sha256: newer,
    });
    download.end("%PDF Rivers");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toMatchObject({ made: 1, why: null });
    await quiet();
    await pass(10_000);
    expect(await onDevice(newer)).toBe(true);
    expect(
      rowsOf<{ sha256: string; pinned: number }>(
        "select lower(hex(sha256)) as sha256, pinned from file_use",
      ),
    ).toEqual([{ sha256: newer, pinned: 1 }]);
    const copy = await one.client.copyRecord(groupId, homeId, item, paper, 0);
    expect(valueOf(homeId, copy, "file")?.sha256).toBe(sha256);
  }, 240_000);

  test("that another tab saved first while this one prepared is refused at its confirmation by its name, and the upload of the other tab goes", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    await keep(one, false);
    const rivers = await filed(one, groupId, "Rivers");
    const seas = await filed(one, groupId, "Seas");
    await quiet();
    await pass(10_000);
    const download = heldDownload(seas.sha256);
    const copied = copying(one, [rivers.item, seas.item]);
    await until(() => download.asked === 1, 60_000);
    const newer = await replaced(two, rivers.paper, "%PDF B");
    const seen = watching(one, { ask: "record", library: groupId, record: rivers.paper });
    await until(() => held(seen()?.file ?? gone)?.sha256 === newer, 120_000);
    const three = await openTab({ who: { account }, visible: false });
    tabs.push(three);
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${homeId}/uploads`);
    expect(await copyTo(three.client, groupId, homeId, [rivers.item])).toMatchObject({
      made: 1,
      why: null,
    });
    download.end("%PDF Seas");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toEqual({ ...nothing, why: texts.copy.arrived("Rivers") });
    isHeld = false;
    await quiet();
    expect(booksIn(homeId)).toEqual([{ title: "Rivers", files: [{ sha256: newer, marks: [] }] }]);
    expect(await copyTo(one.client, groupId, homeId, [rivers.item, seas.item])).toMatchObject({
      made: 1,
      there: 1,
      why: null,
    });
    await quiet();
    expect(booksIn(homeId)).toEqual([
      { title: "Rivers", files: [{ sha256: newer, marks: [] }] },
      { title: "Seas", files: [{ sha256: seas.sha256, marks: [] }] },
    ]);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("repeated while another member restores the first copy from the trash during a download is refused at its confirmation by its name, and brings no note added since", async () => {
    const one = await ready();
    await keep(one, false);
    const rivers = await filed(one, homeId, "Rivers");
    const seas = await filed(one, homeId, "Seas");
    await quiet();
    expect(await copyTo(one.client, homeId, groupId, [rivers.item])).toMatchObject({
      made: 1,
      why: null,
    });
    await quiet();
    const first = await one.client.copyRecord(homeId, groupId, rivers.item, rivers.item, 0);
    expect(await trash({ client: one.client, library: groupId }, [first], true)).toMatchObject({
      why: null,
    });
    const note = one.client.newRecord(homeId);
    expect(
      await one.client.edit(homeId, [
        { type: "note.create", note, parent: rivers.item, values: { text: "<p>Later</p>" } },
      ]),
    ).toMatchObject({ saved: true });
    await quiet();
    await pass(10_000);
    expect(await onDevice(seas.sha256)).toBe(false);
    const download = heldDownload(seas.sha256);
    const copied = copying(one, [rivers.item, seas.item], homeId, groupId);
    await until(() => download.asked === 1, 60_000);
    const base = online.server.held(groupId, first, "trashed")?.version ?? null;
    expect(
      fromBob(one, groupId, { type: "record.trash", record: first, trashed: false, base }),
    ).toMatchObject({ kind: "answer" });
    const shown = watching(one, { ask: "record", library: groupId, record: first });
    await until(() => held(shown()?.trashed ?? gone) === false, 120_000);
    const edits = rowsOf("select 1 from edit").length;
    download.end("%PDF Seas");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toEqual({ ...nothing, why: texts.copy.arrived("Rivers") });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    await quiet();
    expect(recordsOf(groupId, "item")).toEqual([first]);
    expect(recordsOf(groupId, "note")).toEqual([]);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test("into a library that stops taking files while it downloads one saves nothing, and a repeat copies the entry and leaves the file out", async () => {
    const one = await ready();
    await keep(one, false);
    const { item, sha256 } = await filed(one, homeId, "Rivers");
    await quiet();
    await pass(10_000);
    expect(await onDevice(sha256)).toBe(false);
    const download = heldDownload(sha256);
    const copied = copying(one, [item], homeId, groupId);
    await until(() => download.asked === 1, 60_000);
    online.server.admit(groupId, alice, true, false);
    const libraries = watching(one, { ask: "libraries" });
    await until(
      () => libraries()?.find((row) => row.library === groupId)?.rights.files === false,
      120_000,
    );
    const edits = rowsOf("select 1 from edit").length;
    download.end("%PDF Rivers");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toEqual({ ...nothing, why: texts.copy.rightsChanged });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(await copyTo(one.client, homeId, groupId, [item])).toEqual({
      ...nothing,
      made: 1,
      filesLeft: 1,
      why: null,
    });
    await quiet();
    expect(booksIn(groupId)).toEqual([{ title: "Rivers", files: [] }]);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  const uploadsOf = (attachment: RecordId) =>
    rowsOf<{ uid: string; sha256: string | null }>(
      `select lower(hex(u.uid)) as uid, lower(hex(u.sha256)) as sha256 from upload u
       cross join record r on r.id = u.attachment where r.uid = unhex('${hexOf(attachment)}')
       order by u.id`,
    );
  const libraryIs = (library: LibraryId, where: string) =>
    rowsOf(`select 1 from library where uid = unhex('${hexOf(library)}') and ${where}`).length ===
    1;

  test.each([
    ["loses the target", false],
    ["loses the target and is let in again", true],
  ])(
    "while the device %s saves nothing, and the upload of another tab that saved first keeps its id and its digest",
    async (_, isBack) => {
      const one = await ready();
      await keep(one, false);
      const rivers = await filed(one, homeId, "Rivers");
      const seas = await filed(one, homeId, "Seas");
      await quiet();
      await pass(10_000);
      const download = heldDownload(seas.sha256);
      const copied = copying(one, [rivers.item, seas.item], homeId, groupId);
      await until(() => download.asked === 1, 60_000);
      const three = await openTab({ who: { account }, visible: false });
      tabs.push(three);
      const newer = await replaced(three, rivers.paper, "%PDF B", homeId);
      const seen = watching(one, { ask: "record", library: homeId, record: rivers.paper });
      await until(() => held(seen()?.file ?? gone)?.sha256 === newer, 120_000);
      let isHeld = true;
      online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
      expect(await copyTo(three.client, homeId, groupId, [rivers.item])).toMatchObject({
        made: 1,
        why: null,
      });
      const target = await three.client.copyRecord(homeId, groupId, rivers.item, rivers.paper, 0);
      await until(() => recordsOf(groupId, "attachment").includes(target), 120_000);
      const [upload] = uploadsOf(target);
      expect(upload).toMatchObject({ sha256: newer });
      online.server.admit(groupId, alice, null);
      await until(() => libraryIs(groupId, "state = 'lost'"), 120_000);
      const release = isBack ? pagesHeld(groupId, 0) : () => {};
      if (isBack) {
        online.server.admit(groupId, alice, true, true);
        await until(() => libraryIs(groupId, "state = 'open' and shown is null"), 120_000);
      }
      const edits = rowsOf("select 1 from edit").length;
      download.end("%PDF Seas");
      await until(() => copied.done !== undefined, 120_000);
      expect(copied.done).toEqual({
        ...nothing,
        why: isBack ? texts.copy.notShown : texts.copy.rightsChanged,
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      expect(uploadsOf(target)).toEqual([upload]);
      if (!isBack) {
        online.server.admit(groupId, alice, true, true);
      }
      release();
      isHeld = false;
      await shownIn(one, groupId);
      await quiet();
      expect(booksIn(groupId)).toEqual([
        { title: "Rivers", files: [{ sha256: newer, marks: [] }] },
      ]);
      expect(uploadsOf(target).map(({ uid }) => uid)).toEqual([upload?.uid]);
      expect(refusedEdits()).toEqual([]);
    },
    240_000,
  );

  test("whose target has a creation of another tab put aside while its upload waits saves nothing, and the upload keeps its id and its digest", async () => {
    const one = await ready();
    const two = await openTab({ who: { tokens: tokens(2) } });
    tabs.push(two);
    await shownIn(two, groupId);
    await keep(one, false);
    const standalone = async (title: string) => {
      const paper = one.client.newRecord(groupId);
      const values = { title: `${title}.pdf` };
      expect(
        await one.client.edit(groupId, [
          { type: "attachment.create", attachment: paper, parent: null, values },
        ]),
      ).toMatchObject({ saved: true });
      const bytes = `%PDF ${title}`;
      const pdf = new File([bytes], `${title}.pdf`, { type: PDF });
      expect(await one.client.attach(groupId, paper, unset, pdf)).toEqual({ saved: true });
      return { paper, sha256: await sha256Of(bytes) };
    };
    const rivers = await standalone("Rivers");
    const seas = await standalone("Seas");
    await quiet();
    await pass(10_000);
    const download = heldDownload(seas.sha256);
    const copied = copying(one, [rivers.paper, seas.paper]);
    await until(() => download.asked === 1, 60_000);
    const newer = await replaced(two, rivers.paper, "%PDF B");
    const seen = watching(one, { ask: "record", library: groupId, record: rivers.paper });
    await until(() => held(seen()?.file ?? gone)?.sha256 === newer, 120_000);
    const three = await openTab({ who: { account }, visible: false });
    tabs.push(three);
    const target = await three.client.copyRecord(groupId, homeId, rivers.paper, rivers.paper, 0);
    const { answer } = online.server;
    const ill = vi.spyOn(online.server, "answer").mockImplementation((by, route, request) => {
      const { commands } =
        (request as { body?: { commands?: { type: string; attachment?: string }[] } }).body ?? {};
      return route === "commands" &&
        commands?.some(
          (command) => command.type === "attachment.create" && command.attachment === target,
        )
        ? ({ kind: "refused", status: 400, problem: null, retryAfter: null } as never)
        : answer(by, route, request as never);
    });
    let isHeld = true;
    online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${homeId}/uploads`);
    expect(await copyTo(three.client, groupId, homeId, [rivers.paper])).toMatchObject({
      made: 1,
      why: null,
    });
    const aside = () =>
      rowsOf(
        `select 1 from edit d cross join record r on r.id = d.record
         where r.uid = unhex('${hexOf(target)}') and d.state = 'aside'`,
      ).length;
    await until(() => aside() === 1, 120_000);
    ill.mockRestore();
    const [upload] = uploadsOf(target);
    expect(upload).toMatchObject({ sha256: newer });
    const edits = rowsOf("select 1 from edit").length;
    download.end("%PDF Seas");
    await until(() => copied.done !== undefined, 120_000);
    expect(copied.done).toEqual({ ...nothing, why: texts.copy.earlier("Rivers.pdf") });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(uploadsOf(target)).toEqual([upload]);
    isHeld = false;
    online.server.build += 1;
    await quiet();
    expect(valueOf(homeId, target, "file")?.sha256).toBe(newer);
    expect(uploadsOf(target).map(({ uid }) => uid)).toEqual([upload?.uid]);
    expect(refusedEdits()).toEqual([]);
  }, 240_000);

  test.each([
    ["the bucket refused it", true],
    ["it waits for the server", false],
  ])(
    "repeated after a restore that lost the saved book while the upload of its file waits because %s, finds the book that went again, saves nothing and keeps the file of that upload",
    async (_, isRefused) => {
      const one = await ready();
      const two = await openTab({ who: { tokens: tokens(2) } });
      tabs.push(two);
      await shownIn(two, groupId);
      await keep(one, false);
      const rivers = await filed(one, groupId, "Rivers");
      await quiet();
      const older = await sha256Of("%PDF Rivers");
      const restore = online.server.save();
      const newer = await replaced(two, rivers.paper, "%PDF B");
      const seen = watching(one, { ask: "record", library: groupId, record: rivers.paper });
      await until(() => held(seen()?.file ?? gone)?.sha256 === newer, 120_000);
      const { respond } = bucket;
      let isHeld = true;
      if (isRefused) {
        bucket.respond = (post) => (isHeld ? post.answer(400) : respond(post));
      } else {
        online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${homeId}/uploads`);
      }
      expect(await copyTo(one.client, groupId, homeId, [rivers.item])).toMatchObject({
        made: 1,
        why: null,
      });
      const book = await one.client.copyRecord(groupId, homeId, rivers.item, rivers.item, 0);
      const target = await one.client.copyRecord(groupId, homeId, rivers.item, rivers.paper, 0);
      await until(() => recordsOf(homeId, "attachment").includes(target), 120_000);
      const kept = watching(one, { ask: "kept" });
      if (isRefused) {
        await until(() => kept()?.files.length === 1, 300_000);
      }
      const [upload] = uploadsOf(target);
      expect(upload).toMatchObject({ sha256: newer });
      restore();
      const copied = watching(one, { ask: "record", library: homeId, record: book });
      await until(
        () =>
          held(seen()?.file ?? gone)?.sha256 === older &&
          recordsOf(homeId, "item").includes(book) &&
          recordsOf(homeId, "attachment").includes(target) &&
          copied() !== null,
        300_000,
      );
      expect(kept()?.files).toHaveLength(isRefused ? 1 : 0);
      expect(kept()?.edits).toEqual([]);
      const edits = rowsOf("select 1 from edit").length;
      expect(await copyTo(one.client, groupId, homeId, [rivers.item])).toEqual({
        ...nothing,
        there: 1,
        why: null,
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      expect(recordsOf(homeId, "item")).toEqual([book]);
      expect(uploadsOf(target)).toEqual([upload]);
      await pass(10_000);
      expect(await (await bytesOf().get(newer as Sha256))?.text()).toBe("%PDF B");
      isHeld = false;
    },
    240_000,
  );

  test.each([
    ["the bucket refused it", true],
    ["it waits for the server", false],
  ])(
    "repeated after a restore that lost the saved book and the membership while the upload of its file waits because %s, and after the book was given up, saves nothing at its confirmation and keeps that upload",
    async (_, isRefused) => {
      const one = await ready();
      await keep(one, false);
      const rivers = await filed(one, homeId, "Rivers");
      await quiet();
      const restore = online.server.save();
      const { respond } = bucket;
      let isHeld = true;
      if (isRefused) {
        bucket.respond = (post) => (isHeld ? post.answer(400) : respond(post));
      } else {
        online.isDown = (path) => isHeld && path.startsWith(`/v1/libraries/${groupId}/uploads`);
      }
      expect(await copyTo(one.client, homeId, groupId, [rivers.item])).toMatchObject({
        made: 1,
        why: null,
      });
      const book = await one.client.copyRecord(homeId, groupId, rivers.item, rivers.item, 0);
      const target = await one.client.copyRecord(homeId, groupId, rivers.item, rivers.paper, 0);
      await until(() => recordsOf(groupId, "attachment").includes(target), 120_000);
      const kept = watching(one, { ask: "kept" });
      if (isRefused) {
        await until(() => kept()?.files.length === 1, 300_000);
      }
      const [upload] = uploadsOf(target);
      expect(upload).toMatchObject({ sha256: rivers.sha256 });
      restore();
      online.server.admit(groupId, alice, null);
      await until(() => libraryIs(groupId, "state = 'lost'"), 120_000);
      await until(() => kept()?.edits.length === 2, 120_000);
      expect(
        kept()
          ?.edits.map(({ record }) => record)
          .sort(),
      ).toEqual([book, target].sort());
      await one.client.dismiss({ edits: (kept()?.edits ?? []).map(({ id }) => id), files: [] });
      await until(() => kept()?.edits.length === 0, 60_000);
      online.server.admit(groupId, alice, true);
      await shownIn(one, groupId);
      await until(() => kept()?.files.length === (isRefused ? 1 : 0), 120_000);
      expect(recordsOf(groupId, "item")).toEqual([]);
      const edits = rowsOf("select 1 from edit").length;
      expect(await copyTo(one.client, homeId, groupId, [rivers.item])).toEqual({
        ...nothing,
        why: isRefused ? texts.copy.earlier("Rivers") : texts.copy.earlierUploading("Rivers"),
      });
      expect(rowsOf("select 1 from edit")).toHaveLength(edits);
      expect(uploadsOf(target)).toEqual([upload]);
      expect(recordsOf(groupId, "item")).toEqual([]);
      isHeld = false;
    },
    240_000,
  );

  test("repeated after its creation was given up while its file waits to upload, says the file waits and saves nothing", async () => {
    const one = await ready();
    const paper = one.client.newRecord(homeId);
    const values = { title: "Rivers.pdf" };
    expect(
      await one.client.edit(homeId, [
        { type: "attachment.create", attachment: paper, parent: null, values },
      ]),
    ).toMatchObject({ saved: true });
    const pdf = new File(["%PDF A"], "Rivers.pdf", { type: PDF });
    expect(await one.client.attach(homeId, paper, unset, pdf)).toEqual({ saved: true });
    await quiet();
    online.isDown = () => true;
    const copy = () => copyTo(one.client, homeId, groupId, [paper]);
    expect(await copy()).toMatchObject({ made: 1, why: null });
    const target = await one.client.copyRecord(homeId, groupId, paper, paper, 0);
    online.server.admit(groupId, alice, null);
    online.isDown = () => false;
    const kept = watching(one, { ask: "kept" });
    await until(() => kept()?.edits.length === 1 && kept()?.files.length === 1, 120_000);
    await one.client.dismiss({ edits: [known(kept()?.edits[0]).id], files: [] });
    await until(() => kept()?.edits.length === 0, 60_000);
    online.isDown = (path) => path.startsWith(`/v1/libraries/${groupId}/uploads`);
    online.server.admit(groupId, alice, true);
    await shownIn(one, groupId);
    await until(() => kept()?.files.length === 0, 120_000);
    const [upload] = uploadsOf(target);
    expect(upload).toMatchObject({ sha256: await sha256Of("%PDF A") });
    const edits = rowsOf("select 1 from edit").length;
    expect(await copy()).toEqual({ ...nothing, uploading: 1, why: null });
    expect(rowsOf("select 1 from edit")).toHaveLength(edits);
    expect(uploadsOf(target)).toEqual([upload]);
  }, 240_000);
});
