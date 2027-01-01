import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { page } from "../../test/dom.ts";
import { testDriver } from "../../test/driver.ts";
import { epochs, homeId, known, recordId } from "../../test/rows.ts";
import { live } from "../../test/situations.ts";
import type {
  AccessToken,
  ChangeNumber,
  Command,
  CommandId,
  Entry,
  Epoch,
  Library,
  LibraryId,
  Outcome,
  RecordId,
  RefreshToken,
  UserId,
} from "../api/generated.ts";
import type { Base, Draft, Drafted, Many, Seen } from "../core/command.ts";
import { learnLibraries, syncing, takePages } from "../core/copy.ts";
import { type Now, openDb, type Tx } from "../core/db.ts";
import { bytes, localLibrary } from "../core/ids.ts";
import { add, batch, dismiss, hear, putAside } from "../core/log.ts";
import type { KeptEdit, KeptFile } from "../core/read/kept.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import { answer, type Question } from "../core/read.ts";
import { keepSession } from "../core/session.ts";
import { type DeviceMs, mint, type ServerMs } from "../core/time.ts";
import { project } from "../core/view.ts";
import type { Client } from "../host/tab.ts";
import { Decide } from "./decide.tsx";
import { texts } from "./texts.ts";

const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const note = "01a28dc0-1f4b-7d63-9a27-aaaaaaaaaaaa" as RecordId;
const row = {
  library,
  state: "open",
  rights: { records: true, readFiles: true },
} as LibraryRow;

function placeOf(text: string, ...before: string[]): string {
  return shownOf(noteEdit(text, ...before));
}

function noteEdit(text: string, ...before: string[]): KeptEdit {
  const id = "e9" as CommandId;
  const theirs = {
    text: "here",
    value: "<p>theirs</p>",
    base: { version: "b" } as unknown as Base,
    from: "server",
    kept: [id],
  } as const;
  return {
    id,
    library,
    record: note,
    command: { id, type: "note.set_text", note, text, base: null } as Command,
    why: "conflict",
    server: theirs,
    second: null,
    known: [theirs, null],
    entry: { kind: "note", title: "theirs", parent: null },
    made: 0 as ServerMs,
    before: before.map((text, n) => ({ id: `e${n}` as CommandId, text })),
    wentAgain: false,
    nowUnknown: false,
    purging: false,
  };
}

type Kept = { readonly edits: readonly KeptEdit[]; readonly files: readonly KeptFile[] };
const keptOf = (...edits: KeptEdit[]) => live<Kept>({ edits, files: [] });

function mounted() {
  const { root, find, press } = page();
  const dismissed: unknown[] = [];
  const edits: unknown[] = [];
  let kept = keptOf();
  const client = {
    watch: ({ ask }: Question) => (ask === "kept" ? kept : live([])),
    dismiss: async (what: unknown) => {
      dismissed.push(what);
      return null;
    },
    edit: async (_: LibraryId, drafts: unknown, settles: unknown) => {
      edits.push({ drafts, settles });
      return { saved: true };
    },
  } as unknown as Client;
  const settle = async (shown?: typeof kept) => {
    if (shown !== undefined) {
      kept = shown;
      createRoot(root as unknown as HTMLElement).render(
        <Decide client={client} rows={[row]} nameOf={() => "Mine"} from={undefined} />,
      );
    }
    for (let times = 0; times < 9; times += 1) {
      await new Promise((done) => setTimeout(done));
    }
  };
  return { root, find, press, settle, dismissed, edits };
}

function shownOf(edit: KeptEdit): string {
  const client = {
    watch: ({ ask }: Question) => live(ask === "kept" ? { edits: [edit], files: [] } : []),
  } as unknown as Client;
  return renderToStaticMarkup(
    <Decide client={client} rows={[row]} nameOf={() => "Mine"} from={undefined} />,
  );
}

describe("a refused text of a note that the user went on writing", () => {
  const { earlier } = texts.decide;

  test("is one change with the latest text and the text before the refusal", () => {
    const html = placeOf("<p>one three</p>", "<p>one two</p>");
    expect(html).toContain("1 change needs your decision.");
    expect(html).toMatch(/<details[^>]* open=""[^>]*><summary>[^<]*<\/summary>/);
    expect(html).toContain(earlier.title);
    expect(html).toMatch(/<mark[^>]*>two<\/mark>/);
  });

  test("keeps the earlier text closed when the latest one has every word of it", () => {
    const html = placeOf("<p>one two three</p>", "<p>one two</p>");
    expect(html).toContain(earlier.title);
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  test("shows no earlier text when there is none", () => {
    expect(placeOf("<p>one</p>")).not.toContain("<details");
  });
});

describe("a refused text of a note beside a later text that waits on the device", () => {
  const { decide } = texts;
  const later = {
    text: "here",
    value: "<p>Rivers</p><p>Ponds</p>",
    base: { version: "w" } as unknown as Base,
    from: "own",
    kept: [],
  } as const;
  const present = { ...later, value: "<p>Rivers</p>", base: { version: "b" } as unknown as Base };
  const edit = (): KeptEdit => ({
    ...noteEdit("<p>Lakes</p>"),
    server: later,
    known: [present, null],
  });

  test("shows the text that waits, and my version takes its place only after a second click", async () => {
    const { root, find, press, settle, edits } = mounted();
    await settle(keptOf(edit()));
    expect(root.textContent).toContain(decide.waiting.title);
    expect(root.textContent).toContain("Ponds");
    press(find("button", decide.useMine), "click");
    await settle();
    expect(edits).toEqual([]);
    expect(root.textContent).toContain(decide.sureReplace);
    press(find("button", decide.cancel), "click");
    await settle();
    expect(edits).toEqual([]);
    press(find("button", decide.useMine), "click");
    await settle();
    press(find("button", decide.confirmReplace), "click");
    await settle();
    expect(edits).toEqual([
      {
        drafts: [expect.objectContaining({ text: "<p>Lakes</p>", base: later.base })],
        settles: ["e9"],
      },
    ]);
  });

  test("closes the question when the text that waits changes", async () => {
    const { root, find, press, settle, edits } = mounted();
    const kept = keptOf(edit());
    await settle(kept);
    press(find("button", decide.useMine), "click");
    await settle();
    const confirm = find("button", decide.confirmReplace);
    const newer = { ...later, value: "<p>Seas</p>", base: { version: "w2" } as unknown as Base };
    kept.set({ edits: [{ ...edit(), server: newer }], files: [] });
    await settle();
    expect(root.textContent).not.toContain(decide.sureReplace);
    expect(root.textContent).toContain("Seas");
    press(confirm, "click");
    await settle();
    expect(edits).toEqual([]);
  });

  test("keeps the text that waits when the user keeps the version of the server", async () => {
    const { find, press, settle, dismissed, edits } = mounted();
    await settle(keptOf(edit()));
    press(find("button", decide.useTheirs), "click");
    await settle();
    press(find("button", decide.confirm), "click");
    await settle();
    expect(dismissed).toEqual([{ edits: ["e9"], files: [] }]);
    expect(edits).toEqual([]);
  });

  test("uses my version at the first click when no text of mine waits", async () => {
    const { find, press, settle, edits } = mounted();
    await settle(keptOf({ ...edit(), server: present }));
    press(find("button", decide.useMine), "click");
    await settle();
    expect(edits).toHaveLength(1);
  });
});

describe("a change that went again after a restore", () => {
  const { decide } = texts;
  const theirs = {
    text: "here",
    value: "Theirs",
    base: { version: "b" } as unknown as Base,
    from: "server",
    kept: ["e9" as CommandId],
  } as const;
  const title = (edit: Partial<KeptEdit>): KeptEdit => {
    const server = edit.server === undefined ? theirs : edit.server;
    return {
      ...noteEdit("<p>mine</p>"),
      command: {
        id: "e9" as CommandId,
        type: "item.set",
        item: note,
        field: "title",
        value: "Mine",
        base: null,
      } as Command,
      entry: { kind: "item", title: "Theirs", parent: null },
      server,
      known: [server, null],
      ...edit,
    };
  };

  test("says that the server lost it in a restore when the restored server refuses it", () => {
    expect(shownOf(title({ wentAgain: true }))).toContain(decide.lostInRestore);
    expect(shownOf(title({}))).not.toContain(decide.lostInRestore);
  });

  test("offers neither version while the present value is not known", () => {
    const html = shownOf(title({ server: null, nowUnknown: true }));
    expect(html).not.toContain(decide.useMine);
    expect(html).not.toContain(decide.useTheirs);
    expect(html).not.toContain(decide.giveUp);
    expect(html).toContain(decide.copy);
    expect(html).toContain(decide.waitsForNow);
  });

  test("offers both once the present value is known", () => {
    const html = shownOf(title({}));
    expect(html).toContain(decide.useMine);
    expect(html).toContain(decide.useTheirs);
    expect(html).not.toContain(decide.waitsForNow);
  });

  test("offers to give up a change of a library that the user no longer reaches", () => {
    const html = shownOf(title({ why: "lost", server: null, nowUnknown: true }));
    expect(html).toContain(decide.giveUp);
  });

  test("gives nothing up when the library comes back while the user is asked to confirm", async () => {
    const { root, find, press } = page();
    const lost = title({ why: "lost", server: null, nowUnknown: true });
    const kept = live({ edits: [lost], files: [] });
    const dismissed: unknown[] = [];
    const client = {
      watch: ({ ask }: Question) => (ask === "kept" ? kept : live([])),
      dismiss: async (what: unknown) => {
        dismissed.push(what);
        return null;
      },
    } as unknown as Client;
    const settle = async () => {
      for (let times = 0; times < 9; times += 1) {
        await new Promise((done) => setTimeout(done));
      }
    };
    createRoot(root as unknown as HTMLElement).render(
      <Decide client={client} rows={[row]} nameOf={() => "Mine"} from={undefined} />,
    );
    await settle();
    press(find("button", decide.giveUp), "click");
    await settle();
    const confirm = find("button", decide.confirm);
    kept.set({ edits: [{ ...lost, why: "conflict" }], files: [] });
    await settle();
    press(confirm, "click");
    await settle();
    expect(dismissed).toEqual([]);
    expect(root.textContent).toContain(decide.waitsForNow);
    expect(root.textContent).not.toContain(decide.confirm);
  });

  test("asks before my version of a field takes the place of a change that waits", async () => {
    const { root, find, press, settle, edits } = mounted();
    const waiting = { ...theirs, value: "Later", base: { version: "w" } as unknown as Base };
    await settle(keptOf(title({ server: waiting, known: [theirs, null] })));
    expect(root.textContent).toContain("Theirs (your change that waits: Later)");
    press(find("button", decide.useMine), "click");
    await settle();
    expect(edits).toEqual([]);
    press(find("button", decide.confirmReplace), "click");
    await settle();
    expect(edits).toEqual([
      { drafts: [expect.objectContaining({ value: "Mine", base: waiting.base })], settles: ["e9"] },
    ]);
  });

  test("says why my version waits only where it would be offered", () => {
    const aside = {
      ...theirs,
      value: "A",
      base: { version: "a" } as unknown as Base,
      from: "own" as const,
    };
    const kept = { ...aside, kept: ["e9" as CommandId, "a" as CommandId] } as const;
    const refused = shownOf(title({ server: kept, known: [theirs, null] }));
    expect(refused).toContain(decide.waitsAside);
    expect(refused).not.toContain(decide.useMine);
    const behind = shownOf(title({ server: kept, known: [theirs, null], why: "behind" }));
    expect(behind).not.toContain(decide.waitsAside);
  });

  test("asks for a new first click once the present value is known again", async () => {
    const { find, press, settle, dismissed } = mounted();
    const refused = noteEdit("<p>mine</p>");
    const kept = keptOf(refused);
    await settle(kept);
    press(find("button", decide.useTheirs), "click");
    await settle();
    expect(() => find("button", decide.confirm)).not.toThrow();
    kept.set({
      edits: [{ ...refused, server: { text: "on its way" }, nowUnknown: true }],
      files: [],
    });
    await settle();
    expect(() => find("button", decide.confirm)).toThrow();
    kept.set({ edits: [refused], files: [] });
    await settle();
    expect(() => find("button", decide.confirm)).toThrow();
    press(find("button", decide.useTheirs), "click");
    await settle();
    press(find("button", decide.confirm), "click");
    await settle();
    expect(dismissed).toEqual([{ edits: [refused.id], files: [] }]);
  });

  test("waits for the text of a large note before it offers to keep the version of the server", () => {
    const html = shownOf({
      ...noteEdit("<p>mine</p>"),
      server: { text: "on its way" },
      nowUnknown: true,
    });
    expect(html).not.toContain(decide.useTheirs);
    expect(html).not.toContain(decide.giveUp);
  });

  test("says that the device lacks the present text of a note that the whole copy does not hold", () => {
    const gone = { ...noteEdit("<p>mine</p>"), server: null, known: [null, null] as const };
    const missing = shownOf(gone);
    expect([missing.includes(decide.nowUnknown), missing.includes(decide.nowComing)]).toEqual([
      true,
      false,
    ]);
    expect(missing).toContain(decide.giveUp);
    const coming = shownOf({ ...gone, server: { text: "on its way" }, nowUnknown: true });
    expect([coming.includes(decide.nowUnknown), coming.includes(decide.nowComing)]).toEqual([
      false,
      true,
    ]);
  });
});

const T = 1_800_000_000_000;
const [first, second] = epochs;
const account = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const paper = recordId(1);
const memo = recordId(2);
const madeBy = (n: number) =>
  mint<CommandId>(T as ServerMs, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, n >> 8, n]));
const created = madeBy(900);
const on = (version: CommandId | null) => ({ version }) as Base;
const applied = (id: CommandId, number: number): Outcome => ({
  id,
  result: "applied",
  number: number as ChangeNumber,
  version: id,
});
const conflict = (id: CommandId): Outcome => ({ id, result: "conflict" });
const home = (head: number): Library => ({
  id: homeId,
  kind: "personal",
  group: null,
  role: "owner",
  head: head as ChangeNumber,
  write: true,
  files: true,
  write_files: true,
});
const entry = (
  number: number,
  command: CommandId,
  cells: Record<string, unknown>,
  record = paper,
  kind = "item",
) =>
  ({
    number,
    command,
    account,
    record,
    kind,
    cells,
    ...("purged" in cells && { time: "2026-12-19T10:00:01.482Z" }),
  }) as unknown as Entry;

function onTheLog() {
  const db = openDb(testDriver(), project);
  const at = db.change((tx) => {
    keepSession(tx, {
      state: "live",
      access: `xoa${"0".repeat(64)}` as AccessToken,
      refresh: `xor${"0".repeat(64)}` as RefreshToken,
      until: (T + 86_400_000) as DeviceMs,
    });
    learnLibraries(tx, { build: "b", epoch: first, account, libraries: [home(1)] });
    return known(localLibrary(tx, homeId));
  }).value;
  const around = {
    now: T as DeviceMs,
    stored: true,
    persistent: true,
    online: true,
    tooOld: false,
    diskFull: false,
    stayed: false,
    listed: null,
  };
  const read = () => db.look((look) => answer(look, { ask: "kept" }, new Map(), around));
  const kept = live(read());
  const change = <V,>(work: (tx: Tx) => V & Now<V>): V => {
    const { value } = db.change(work);
    kept.set(read());
    return value;
  };
  let made = 500;
  const client = {
    watch: ({ ask }: Question) => (ask === "kept" ? kept : live([])),
    edit: async (_: LibraryId, drafts: Many<Draft>, settles: readonly CommandId[]) => {
      const named = drafts.map((draft) => ({ ...draft, id: madeBy((made += 1)) }));
      const fates = change((tx) => add(tx, at, named as unknown as Many<Drafted>, settles));
      return { saved: true, fates };
    },
    dismiss: async ({ edits }: { edits: readonly CommandId[] }) => {
      change((tx) => dismiss(tx, edits));
      return null;
    },
  } as unknown as Client;
  const { root, find, press } = page();
  const homeRow = { ...row, library: homeId };
  return {
    root,
    find,
    press,
    async settle(isShown = false) {
      if (isShown) {
        createRoot(root as unknown as HTMLElement).render(
          <Decide client={client} rows={[homeRow]} nameOf={() => "Mine"} from={undefined} />,
        );
      }
      for (let times = 0; times < 9; times += 1) {
        await new Promise((done) => setTimeout(done));
      }
    },
    page: (epoch: Epoch, through: number, changes: Entry[], after = 0) =>
      change((tx) =>
        takePages(tx, at, [
          {
            epoch,
            after: after as ChangeNumber,
            through: through as ChangeNumber,
            head: through as ChangeNumber,
            changes,
          },
        ]),
      ),
    save: (n: number, draft: Draft) =>
      change((tx) => add(tx, at, [{ ...draft, id: madeBy(n) } as Drafted], []))[0],
    send: () =>
      change((tx) => batch(tx, at, { mode: "together", fails: 0 }, T as ServerMs))?.commands ?? [],
    hear: (...outcomes: Outcome[]) =>
      change((tx) => hear(tx, at, known(syncing(tx, at) ?? undefined).rank, outcomes)),
    aside: (id: CommandId) => change((tx) => putAside(tx, id, "500", T as ServerMs, null)),
    restore: (epoch: Epoch, head = 1) =>
      change((tx) => learnLibraries(tx, { build: "b", epoch, account, libraries: [home(head)] })),
    outbox: () =>
      db.look((look) =>
        look.all<{ state: string; value: string }>(
          `select e.state, w.value from edit e cross join write w on w.edit = e.seq
           where e.state in ('waiting', 'aside') order by e.seq`,
        ),
      ),
    stateOf: (id: CommandId) =>
      db.look((look) =>
        look.one<{ state: string }>("select state from edit where id = ?", bytes(id)),
      )?.state,
  };
}

describe("a change to decide, against the log of the device", () => {
  const { decide } = texts;
  const title = (value: string, base: Base): Draft => ({
    type: "item.set",
    item: paper,
    field: "title",
    value,
    base,
  });

  test("keeps the saved text that waits in the outbox after a cancel and after keeping the version of the server", async () => {
    const it = onTheLog();
    const old = entry(
      2,
      created,
      { purged: false, parent: null, text: "<p>Old</p>" },
      memo,
      "note",
    );
    it.page(first, 2, [entry(1, created, { purged: false, title: "Old" }), old]);
    const text = (n: number, words: string, base: CommandId) =>
      it.save(n, { type: "note.set_text", note: memo, text: words, base: on(base) });
    const a = madeBy(1);
    text(1, "<p>Rivers</p>", created);
    it.send();
    it.hear(applied(a, 3));
    const b = madeBy(2);
    text(2, "<p>Lakes</p>", a);
    it.send();
    it.hear(applied(b, 4));
    it.restore(second, 3);
    it.send();
    it.hear(conflict(b));
    it.page(second, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, created, { purged: false, parent: null }, memo, "note"),
      entry(3, a, { text: "<p>Rivers</p>" }, memo, "note"),
    ]);
    text(3, "<p>Rivers</p><p>Ponds</p>", a);
    const ponds = [{ state: "waiting", value: JSON.stringify("<p>Rivers</p><p>Ponds</p>") }];
    await it.settle(true);
    expect(it.root.textContent).toContain("Ponds");
    it.press(it.find("button", decide.useMine), "click");
    await it.settle();
    it.press(it.find("button", decide.cancel), "click");
    await it.settle();
    expect(it.outbox()).toEqual(ponds);
    it.press(it.find("button", decide.useTheirs), "click");
    await it.settle();
    it.press(it.find("button", decide.confirm), "click");
    await it.settle();
    expect([it.stateOf(b), it.outbox()]).toEqual(["dismissed", ponds]);
    expect(it.root.textContent).toContain(texts.content.decide.none);
  });

  test("compares with the restored text and offers no version of mine while a deletion of the note waits", async () => {
    const it = onTheLog();
    it.page(first, 2, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, created, { purged: false, parent: null, text: "<p>Old</p>" }, memo, "note"),
    ]);
    const a = madeBy(1);
    it.save(1, { type: "note.set_text", note: memo, text: "<p>Rivers</p>", base: on(created) });
    it.send();
    it.hear(applied(a, 3));
    const b = madeBy(2);
    it.save(2, { type: "note.set_text", note: memo, text: "<p>Lakes</p>", base: on(a) });
    it.send();
    it.hear(applied(b, 4));
    it.restore(second, 3);
    it.send();
    it.hear(conflict(b));
    it.page(second, 3, [
      entry(1, created, { purged: false, title: "Old" }),
      entry(2, created, { purged: false, parent: null }, memo, "note"),
      entry(3, a, { text: "<p>Rivers</p>" }, memo, "note"),
    ]);
    const trash = madeBy(3);
    it.save(3, { type: "record.trash", record: memo, trashed: true, base: on(null) });
    const seen = [
      ["purged", created],
      ["parent", created],
      ["text", a],
      ["trashed", trash],
    ] as unknown as Seen;
    it.save(4, { type: "record.purge", record: memo, seen });
    await it.settle(true);
    expect(it.root.textContent).toContain("Rivers");
    expect(it.root.textContent).toContain(decide.why.conflict);
    expect(() => it.find("button", decide.useMine)).toThrow();
    expect([it.stateOf(b), it.outbox().map(({ state }) => state)]).toEqual([
      "refused",
      ["waiting", "waiting"],
    ]);
  });

  test("offers no version of mine on a change that waits put aside, and offers it once that change has its answer", async () => {
    const it = onTheLog();
    it.page(first, 1, [entry(1, created, { purged: false, title: "Old" })]);
    const a = madeBy(1);
    it.save(1, title("A", on(created)));
    it.send();
    it.hear(applied(a, 2));
    it.restore(second);
    it.send();
    it.aside(a);
    it.page(second, 1, [entry(1, created, { purged: false, title: "Old" })]);
    const b = madeBy(2);
    expect(it.save(2, title("B", on(a)))).toMatchObject({ fate: "refused" });
    await it.settle(true);
    expect(it.root.textContent).toContain("Old (your change that waits: A)");
    expect(() => it.find("button", decide.useMine)).toThrow();
    expect(it.root.textContent).toContain(decide.waitsAside);
    expect(() => it.find("button", decide.useTheirs)).not.toThrow();
    expect(it.outbox()).toEqual([{ state: "aside", value: JSON.stringify("A") }]);
    it.hear(applied(a, 2));
    await it.settle();
    expect(it.root.textContent).not.toContain(decide.waitsAside);
    it.press(it.find("button", decide.useMine), "click");
    await it.settle();
    expect([it.stateOf(a), it.stateOf(b), it.outbox()]).toEqual([
      "applied",
      "dismissed",
      [{ state: "waiting", value: JSON.stringify("B") }],
    ]);
    expect(it.root.textContent).toContain(texts.content.decide.none);
  });
});
