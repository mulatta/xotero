import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { bucket } from "../../test/bucket.ts";
import { connect, online } from "../../test/online.ts";
import { homeId, known } from "../../test/rows.ts";
import { alice } from "../../test/server.ts";
import {
  account,
  air,
  disk,
  openTab,
  pass,
  refusal,
  reset,
  rowsOf,
  type Setup,
  settled,
  type Tab,
  tokens,
  until,
} from "../../test/tabs.ts";
import type { RecordId, StoredFile } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import type { Keeping } from "../core/file.ts";
import type { LocalUpload } from "../core/ids.ts";
import type { Answer, Question } from "../core/read.ts";
import type { Opened } from "./tab.ts";

vi.mock("./disk.ts", async () => (await import("../../test/tabs.ts")).disk.module);
vi.mock("./text.ts", () => ({ textOf: (file: Blob) => file.text() }));

const PDF = "application/pdf";
const none = { version: null } as Base;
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
const paper = (text = "%PDF river", type = PDF) => new File([text], "Paper.pdf", { type });
const states = () =>
  rowsOf<{ state: string }>("select state from upload order by id").map(({ state }) => state);
const stored = async () => (await disk.accounts.get(account)?.bytes.names())?.length;
const textOf = async (opened: Opened) => (opened.file === null ? opened.why : opened.file.text());
const fileAt = (attachment: RecordId) => {
  const cell = online.server.held(homeId, attachment, "file");
  return cell && (JSON.parse(cell.value) as StoredFile);
};

async function ready(setup?: Setup) {
  const one = await tab(setup);
  const libraries = watching(one, { ask: "libraries" });
  await until(() => libraries()?.some((row) => row.library === homeId && row.shown) === true);
  return one;
}

async function create({ client }: Tab): Promise<RecordId> {
  const attachment = client.newRecord(homeId);
  await client.edit(homeId, [
    { type: "attachment.create", attachment, parent: null, values: { title: "A paper" } },
  ]);
  return attachment;
}

async function attached(one: Tab, file = paper()): Promise<RecordId> {
  const attachment = await create(one);
  expect(await one.client.attach(homeId, attachment, none, file)).toEqual({ saved: true });
  await until(() => states().at(-1) === "over", 60_000);
  return attachment;
}

async function keep(one: Tab, added: boolean) {
  const state = watching(one, { ask: "state" });
  await until(() => state() !== undefined);
  const { changes } = known(state()).keeping;
  expect(await one.client.keepAdded({ added, changes })).toEqual({ added, changes: changes + 1 });
}

async function sent(one: Tab, file = paper()): Promise<RecordId> {
  await keep(one, false);
  return attached(one, file);
}

const lose = (path: RegExp) => {
  online.isDown = (asked) => path.test(asked);
};

const untilAborted =
  (fetch: typeof globalThis.fetch, body: ReadableStream<Uint8Array>) =>
  async (address: string, init: RequestInit) => {
    if (!/^\/files\//.test(new URL(String(address)).pathname)) {
      return fetch(address, init);
    }
    const passed = new TransformStream<Uint8Array, Uint8Array>();
    body.pipeTo(passed.writable, { signal: known(init.signal ?? undefined) }).catch(() => {});
    return new Response(passed.readable);
  };

describe("a file that is attached", () => {
  test("reaches the server with its text, and opens on the device without the server", async () => {
    const one = await ready();
    const attachment = await attached(one);
    const file = known(fileAt(attachment));
    expect(file).toMatchObject({ filename: "Paper.pdf", content_type: PDF, size: 10 });
    expect(await online.blobs.get(file.sha256)?.text()).toBe("%PDF river");
    expect(online.server.texts.get(attachment)?.text).toBe("%PDF river");
    await pass(20_000);
    expect(await stored()).toBe(1);
    const record = watching(one, { ask: "record", library: homeId, record: attachment });
    await until(() => record() !== undefined);
    expect(record()?.device).toEqual({ here: true, pinned: false, waiting: null });
    online.isDown = () => true;
    expect(await textOf(await one.client.file(which(attachment)))).toBe("%PDF river");
    expect(online.asked.filter((path) => /^\/files\//.test(path))).toEqual([]);
  }, 60_000);

  test("leaves the device once the server has it and its text, when the setting is off", async () => {
    const one = await ready();
    const attachment = await sent(one);
    const file = known(fileAt(attachment));
    expect(await online.blobs.get(file.sha256)?.text()).toBe("%PDF river");
    expect(online.server.texts.get(attachment)?.text).toBe("%PDF river");
    await pass(5_000);
    expect(await stored()).toBe(0);
  }, 60_000);

  test("offline reaches the server after a restart", async () => {
    const one = await ready();
    online.isDown = () => true;
    const attachment = await create(one);
    await one.client.attach(homeId, attachment, none, paper());
    expect(states()).toEqual(["waiting"]);
    one.client.close();
    tabs = [];
    await settled();
    await tab({ who: { account } });
    await pass(10_000);
    expect(await stored()).toBe(1);
    online.isDown = () => false;
    await until(() => states()[0] === "over", 90_000);
    expect(fileAt(attachment)).toMatchObject({ filename: "Paper.pdf" });
    expect(online.server.texts.get(attachment)?.text).toBe("%PDF river");
  }, 60_000);

  test("waits behind the creation of its attachment", async () => {
    const one = await ready();
    lose(/commands/);
    const { client } = one;
    const attachment = client.newRecord(homeId);
    const values = { title: "A paper" };
    const both = [
      client.edit(homeId, [{ type: "attachment.create", attachment, parent: null, values }]),
      client.attach(homeId, attachment, none, paper()),
    ];
    await Promise.all(both);
    await until(() => states()[0] === "commanded", 60_000);
    expect(rowsOf("select 1 from need")).toHaveLength(1);
    online.isDown = () => false;
    await until(() => fileAt(attachment) !== undefined, 90_000);
  });

  test("waits until the creation of its attachment is saved", async () => {
    lose(new RegExp(homeId));
    const one = await tab();
    const libraries = watching(one, { ask: "libraries" });
    await until(() => libraries()?.some((row) => row.library === homeId) === true);
    const { client } = one;
    const attachment = client.newRecord(homeId);
    const values = { title: "A paper" };
    const both = Promise.all([
      client.edit(homeId, [{ type: "attachment.create", attachment, parent: null, values }]),
      client.attach(homeId, attachment, none, paper()),
    ]);
    await pass(5_000);
    expect(states()).toEqual([]);
    online.isDown = () => false;
    await until(() => fileAt(attachment) !== undefined, 90_000);
    expect(await both).toMatchObject([{ saved: true }, { saved: true }]);
  }, 60_000);

  test("whose answer is lost is stored once, also when the next owner is asked", async () => {
    const one = await ready();
    online.isDown = () => true;
    const attachment = await create(one);
    const two = await tab({ who: { account }, visible: false });
    const putting = vi.spyOn(known(disk.accounts.get(account)).bytes, "put");
    air.drops = ({ is }) => is === "answered";
    const attaching = two.client.attach(homeId, attachment, none, paper());
    await until(() => states().length === 1);
    await pass(3_000);
    one.client.close();
    tabs = [two];
    await pass(3_000);
    air.drops = () => false;
    two.show(true);
    await pass(3_000);
    expect(await attaching).toEqual({ saved: true });
    expect(putting).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(["waiting"]);
  });

  test("that an older build stored is never answered as not saved", async () => {
    const one = await ready();
    online.isDown = () => true;
    const attachment = await create(one);
    air.drops = ({ is }) => is === "answered";
    const attaching = one.client.attach(homeId, attachment, none, paper());
    await until(() => states().length === 1);
    const build = { name: "the next build", began: Date.now() + 1_000 };
    air.drops = ({ is, build: { name } }) => is === "answered" && name !== build.name;
    await tab({ who: { account }, build });
    await pass(3_000);
    expect(await attaching).toEqual({ saved: true });
    expect(states()).toEqual(["waiting"]);
  });

  test("shows as a file on its way", async () => {
    const one = await ready();
    online.isDown = () => true;
    const attachment = await create(one);
    const state = watching(one, { ask: "state" });
    const record = watching(one, { ask: "record", library: homeId, record: attachment });
    await one.client.attach(homeId, attachment, none, paper());
    await until(() => state()?.files === 1);
    await until(() => record()?.device.waiting?.filename === "Paper.pdf");
    expect(await textOf(await one.client.file({ library: homeId, attachment }))).toBe("%PDF river");
  });

  test("is not sent when the bytes do not fit, and says so", async () => {
    const one = await ready();
    const attachment = await create(one);
    disk.fits = 0;
    expect(await one.client.attach(homeId, attachment, none, paper())).toEqual({
      saved: false,
      why: "disk full",
    });
    disk.fits = 1;
    expect(await one.client.attach(homeId, attachment, none, paper())).toEqual({ saved: true });
  });
});

test("a file that the server cannot take is not stored", async () => {
  const one = await ready();
  const attachment = await create(one);
  const sized = (size: number) => Object.defineProperty(paper(), "size", { value: size });
  const answers = [0, 4_294_967_296].map((size) =>
    one.client.attach(homeId, attachment, none, sized(size)),
  );
  expect(await Promise.all(answers)).toEqual([
    { saved: false, why: "empty" },
    { saved: false, why: "too large" },
  ]);
  expect([states(), await stored()]).toEqual([[], 0]);
});

describe("bytes on the disk", () => {
  const strays = async (one: Tab, text: string) => {
    void one;
    return known(disk.accounts.get(account)).bytes.put(new Blob([text]));
  };

  test("that no row names go when an owner starts", async () => {
    const one = await ready();
    const attachment = await create(one);
    online.isDown = () => true;
    await one.client.attach(homeId, attachment, none, paper());
    const { sha256 } = await strays(one, "stray");
    await pass(20_000);
    expect(await stored()).toBe(2);
    one.client.close();
    tabs = [];
    await settled();
    await tab({ who: { account } });
    await pass(1_000);
    expect(disk.dropped).toEqual([sha256]);
    expect(await stored()).toBe(1);
  });

  test("that failed to get a row go at the next heartbeat", async () => {
    const one = await ready();
    const attachment = await create(one);
    disk.full = true;
    const putting = vi.spyOn(known(disk.accounts.get(account)).bytes, "put");
    putting.mockImplementationOnce(async (file) => {
      disk.full = false;
      const kept = await known(disk.accounts.get(account)).bytes.put(file);
      disk.full = true;
      return kept;
    });
    const { saved } = await one.client.attach(homeId, attachment, none, paper());
    expect([saved, await stored()]).toEqual([false, 1]);
    disk.full = false;
    await pass(6_000);
    expect(await stored()).toBe(0);
  });

  test("stay while an attach has not named them yet", async () => {
    const one = await ready();
    const attachment = await create(one);
    const { bytes } = known(disk.accounts.get(account));
    const { put } = bytes;
    disk.fits = 0;
    const failing = one.client.attach(homeId, attachment, none, paper("%PDF coast"));
    expect(await failing).toEqual({ saved: false, why: "disk full" });
    disk.fits = 1;
    const go = Promise.withResolvers<void>();
    vi.spyOn(bytes, "put").mockImplementationOnce(async (file) => {
      const kept = await put(file);
      await go.promise;
      return kept;
    });
    const attaching = one.client.attach(homeId, attachment, none, paper());
    await pass(30_000);
    expect(await stored()).toBe(1);
    go.resolve();
    expect(await attaching).toEqual({ saved: true });
    await until(() => fileAt(attachment) !== undefined, 60_000);
  });

  test("that go at this moment are stored again for a new attach", async () => {
    const one = await ready();
    const { bytes } = known(disk.accounts.get(account));
    const { drop } = bytes;
    const go = Promise.withResolvers<void>();
    const dropping = vi.spyOn(bytes, "drop").mockImplementationOnce(async (sha256) => {
      await go.promise;
      await drop(sha256);
    });
    await sent(one);
    const second = await create(one);
    await until(() => dropping.mock.calls.length === 1);
    const attaching = one.client.attach(homeId, second, none, paper());
    await pass(3_000);
    go.resolve();
    expect(await attaching).toEqual({ saved: true });
    expect(await stored()).toBe(1);
    await until(() => online.server.texts.get(second) !== undefined, 60_000);
  });

  test("that nothing needs keep their row until they are gone", async () => {
    const one = await ready();
    const { bytes } = known(disk.accounts.get(account));
    const { drop } = bytes;
    const go = Promise.withResolvers<void>();
    const dropping = vi.spyOn(bytes, "drop").mockImplementationOnce(async (sha256) => {
      await go.promise;
      await drop(sha256);
    });
    const rows = () => rowsOf("select 1 from file").length;
    await sent(one);
    await until(() => dropping.mock.calls.length === 1);
    expect([await stored(), rows()]).toEqual([1, 1]);
    go.resolve();
    await until(() => rows() === 0);
    expect(await stored()).toBe(0);
  });

  test("that went as their owner ended lose their row to the next owner", async () => {
    const one = await ready();
    const { bytes } = known(disk.accounts.get(account));
    const { drop } = bytes;
    const go = Promise.withResolvers<void>();
    const dropping = vi.spyOn(bytes, "drop").mockImplementationOnce(async (sha256) => {
      await go.promise;
      await drop(sha256);
    });
    const rows = () => rowsOf("select 1 from file").length;
    await sent(one);
    await until(() => dropping.mock.calls.length === 1);
    one.client.close();
    tabs = [];
    await pass(1_000);
    go.resolve();
    await settled();
    expect([await stored(), rows()]).toEqual([0, 1]);
    await tab({ who: { account } });
    await until(() => rows() === 0);
  });

  test("that go at this moment keep the next owner waiting", async () => {
    const one = await ready();
    const place = known(disk.accounts.get(account));
    const { drop } = place.bytes;
    const go = Promise.withResolvers<void>();
    const dropping = vi.spyOn(place.bytes, "drop").mockImplementationOnce(async (sha256) => {
      await go.promise;
      await drop(sha256);
    });
    await sent(one);
    await until(() => dropping.mock.calls.length === 1);
    one.client.close();
    tabs = [];
    await pass(2_000);
    expect(place.held).toBe(true);
    go.resolve();
    await settled();
    expect(place.held).toBe(false);
  }, 60_000);

  test("that were opened stay when a write fails for another reason than room", async () => {
    const one = await ready();
    await one.client.file(which(await attached(one)));
    const empty = await create(one);
    await pass(5_000);
    disk.dropped = [];
    const { bytes } = known(disk.accounts.get(account));
    vi.spyOn(bytes, "put").mockRejectedValueOnce(new Error("the disk is broken"));
    const attaching = one.client.attach(homeId, empty, none, paper("%PDF coast"));
    await expect(attaching).rejects.toThrow("the disk is broken");
    await pass(6_000);
    expect([disk.dropped, await stored()]).toEqual([[], 1]);
  }, 60_000);

  test("that were opened make no room while another attach has just found them", async () => {
    const one = await ready();
    await one.client.file(which(await attached(one)));
    const [second, third] = [await create(one), await create(one)];
    const { bytes } = known(disk.accounts.get(account));
    const { put } = bytes;
    const go = Promise.withResolvers<void>();
    const putting = vi.spyOn(bytes, "put").mockImplementationOnce(async (file) => {
      const kept = await put(file);
      await go.promise;
      return kept;
    });
    const attaching = one.client.attach(homeId, second, none, paper());
    await until(() => putting.mock.calls.length === 1);
    disk.fits = 0;
    const full = { saved: false, why: "disk full" };
    expect(await one.client.attach(homeId, third, none, paper("%PDF coast"))).toEqual(full);
    go.resolve();
    expect(await attaching).toEqual({ saved: true });
    await until(() => fileAt(second) !== undefined, 60_000);
  }, 60_000);

  const givesWay = async (one: Tab, ...texts: string[]) => {
    const opened: RecordId[] = [];
    for (const text of texts) {
      const attachment = await attached(one, paper(text));
      await one.client.file(which(attachment));
      opened.push(attachment);
    }
    await pass(6_000);
    disk.fits = 0;
    disk.dropped = [];
    return opened;
  };
  const heldDrop = () => {
    const go = Promise.withResolvers<void>();
    onTestFinished(() => go.resolve());
    disk.dropping = go.promise;
    const dropping = vi.spyOn(known(disk.accounts.get(account)).bytes, "drop");
    return { go: go.resolve, begins: () => until(() => dropping.mock.calls.length === 1) };
  };

  test("that make room are stored again for an attach that comes meanwhile", async () => {
    const one = await ready();
    const two = await tab({ who: { account }, visible: false });
    await givesWay(one, "%PDF 1", "%PDF 2");
    const [third, again] = [await create(one), await create(one)];
    online.isDown = () => true;
    const { go, begins } = heldDrop();
    const making = one.client.attach(homeId, third, none, paper("%PDF a longer one"));
    await begins();
    disk.fits = 1;
    const attaching = two.client.attach(homeId, again, none, paper("%PDF 2"));
    await pass(3_000);
    go();
    const told = await Promise.allSettled([making, attaching]);
    expect(disk.dropped).toHaveLength(2);
    expect(await textOf(await two.client.file(which(again)))).toBe("%PDF 2");
    expect(told.map((answer) => Object(answer).value)).toEqual([{ saved: true }, { saved: true }]);
    online.isDown = () => false;
    await until(() => fileAt(again) !== undefined, 120_000);
    expect(await online.blobs.get(known(fileAt(again)).sha256)?.text()).toBe("%PDF 2");
  }, 120_000);

  test("that make room are downloaded again for a screen that opens them meanwhile", async () => {
    const one = await ready();
    const [first] = await givesWay(one, "%PDF 1", "%PDF 2");
    const third = await create(one);
    const { go, begins } = heldDrop();
    const making = one.client.attach(homeId, third, none, paper("%PDF a longer one"));
    await begins();
    disk.fits = 1;
    const opening = one.client.file(which(known(first)));
    await pass(3_000);
    go();
    expect([await making, await textOf(await opening)]).toEqual([{ saved: true }, "%PDF 1"]);
    await pass(6_000);
    online.isDown = () => true;
    expect(await textOf(await one.client.file(which(known(first))))).toBe("%PDF 1");
  }, 120_000);

  test("that cannot go let the next attach in, and those that went are not on the device", async () => {
    const one = await ready();
    const [first, second] = await givesWay(one, "%PDF 1", "%PDF 2");
    const [third, fourth] = [await create(one), await create(one)];
    const here = [first, second].map((record) => {
      const shown = watching(one, { ask: "record", library: homeId, record: known(record) });
      return () => shown()?.device.here;
    });
    await until(() => here.every((isHere) => isHere() === true));
    const { bytes } = known(disk.accounts.get(account));
    const { drop } = bytes;
    const go = Promise.withResolvers<void>();
    const dropping = vi
      .spyOn(bytes, "drop")
      .mockImplementationOnce(drop)
      .mockImplementationOnce(async () => {
        await go.promise;
        throw new Error("the file is locked");
      });
    const making = one.client.attach(homeId, third, none, paper("%PDF a longer one"));
    const failing = expect(making).rejects.toThrow("the file is locked");
    await until(() => dropping.mock.calls.length === 2);
    const attaching = one.client.attach(homeId, fourth, none, paper("%PDF 4"));
    await pass(3_000);
    expect(states().at(-1)).toBe("over");
    go.resolve();
    await failing;
    expect(await attaching).toEqual({ saved: true });
    await until(() => here[0]?.() === false);
    expect(here[1]?.()).toBe(true);
    expect(await one.client.file(which(known(second)))).toMatchObject({ file: { size: 6 } });
  }, 120_000);

  test("that make room keep the next owner waiting until their rows are gone", async () => {
    const one = await ready();
    const place = known(disk.accounts.get(account));
    await givesWay(one, "%PDF 1");
    const second = await create(one);
    const { go, begins } = heldDrop();
    void one.client.attach(homeId, second, none, paper("%PDF 2")).catch(() => {});
    await begins();
    one.client.close();
    tabs = [];
    await pass(2_000);
    expect(place.held).toBe(true);
    go();
    await settled();
    expect(place.held).toBe(false);
    expect(disk.dropped).toHaveLength(1);
    expect(rowsOf("select 1 from file_use")).toEqual([]);
  }, 60_000);

  const makingRoom = async (one: Tab) => {
    await givesWay(one, "%PDF 1");
    const next = await create(one);
    const held = heldDrop();
    void one.client.attach(homeId, next, none, paper("%PDF 2")).catch(() => {});
    return held;
  };
  const cleaning = async (one: Tab) => {
    const held = heldDrop();
    await sent(one, paper("%PDF 1"));
    return held;
  };

  test.each([
    ["make room", makingRoom],
    ["nothing needs", cleaning],
  ])(
    "that %s and go slower than a handover are not taken from the next owner",
    async (_, dropping) => {
      const one = await ready();
      const two = await tab({ who: { account }, visible: false });
      const again = await create(one);
      const { go, begins } = await dropping(one);
      await begins();
      online.isDown = () => true;
      one.show(false);
      two.show(true);
      await pass(12_000);
      disk.fits = Number.POSITIVE_INFINITY;
      const attaching = two.client.attach(homeId, again, none, paper("%PDF 1"));
      await pass(3_000);
      go();
      expect(await attaching).toEqual({ saved: true });
      await settled();
      expect(await textOf(await two.client.file(which(again)))).toBe("%PDF 1");
    },
    120_000,
  );
});

const which = (attachment: RecordId) => ({ library: homeId, attachment });

describe("opening a file", () => {
  const downloads = () => online.asked.filter((path) => /^\/files\//.test(path)).length;

  test("downloads it once, and then takes it from the device, also offline", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const record = watching(one, { ask: "record", library: homeId, record: attachment });
    await until(() => record()?.device.here === false);
    const opened = await one.client.file(which(attachment));
    expect(opened.file).toMatchObject({ name: "Paper.pdf", type: "" });
    expect(opened).toMatchObject({ sha256: fileAt(attachment)?.sha256 });
    expect(await textOf(opened)).toBe("%PDF river");
    await until(() => record()?.device.here === true);
    online.isDown = () => true;
    await pass(20_000);
    expect(await textOf(await one.client.file(which(attachment)))).toBe("%PDF river");
    expect(downloads()).toBe(1);
  });

  test("pins it until it is unpinned", async () => {
    const one = await ready();
    const attachment = await sent(one);
    const record = watching(one, { ask: "record", library: homeId, record: attachment });
    await one.client.file(which(attachment), true);
    await one.client.file(which(attachment));
    await until(() => record()?.device.pinned === true);
    await one.client.unpin(homeId, attachment);
    await until(() => record()?.device.pinned === false);
    expect(record()?.device.here).toBe(true);
  });

  test("says why it cannot", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const sha256 = known(fileAt(attachment)).sha256;
    const why = async () => ((await one.client.file(which(attachment))) as { why: string }).why;
    lose(/files/);
    expect(await why()).toBe("not reached");
    online.isDown = () => false;
    online.blobs.set(sha256, new Blob(["something else"]));
    expect(await why()).toBe("damaged");
    expect(await stored()).toBe(0);
    online.server.bucket.clear();
    online.server.save()();
    expect(await why()).toBe("missing");
    const empty = await create(one);
    expect(await one.client.file(which(empty))).toEqual({ file: null, why: "no file" });
    expect(await one.client.file({ upload: 77 as LocalUpload })).toEqual({
      file: null,
      why: "no file",
    });
  }, 60_000);

  const answering = (answer: (path: string) => Response | undefined) => {
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
      const { pathname } = new URL(String(address));
      return answer(pathname) ?? fetch(address, init);
    });
  };
  const fromBucket = (path: string) => /^\/files\//.test(path);
  const later = (one: Tab, attachment: RecordId) => {
    const told: Opened[] = [];
    void one.client.file(which(attachment)).then((opened) => told.push(opened));
    return told;
  };
  const letters = (text: string) => new TextEncoder().encode(text);

  test.each([
    ["denied", 403, "denied", "denied"],
    ["no file", 404, undefined, "no file"],
  ])(
    "says %s when the server does",
    async (_, status, code, why) => {
      const one = await ready();
      const attachment = await sent(one);
      await pass(5_000);
      answering((path) =>
        path.endsWith(`/files/${attachment}`) ? Response.json({ code }, { status }) : undefined,
      );
      expect(await one.client.file(which(attachment))).toEqual({ file: null, why });
    },
    60_000,
  );

  test("stops the client when the server finds it too old", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    answering((path) =>
      path.endsWith(`/files/${attachment}`) ? refusal(426, "client_too_old") : undefined,
    );
    const state = watching(one, { ask: "state" });
    const file = await one.client.file(which(attachment));
    expect(file).toEqual({ file: null, why: "too old" });
    await until(() => state()?.tooOld === true);
    const { sha256 } = known(fileAt(attachment));
    const link = await one.client.link(homeId, attachment, sha256);
    expect(link).toEqual({ url: null, why: "too old" });
  }, 60_000);

  test("does not take the bytes of a refusal", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    answering((path) =>
      fromBucket(path) ? new Response("%PDF river", { status: 503 }) : undefined,
    );
    expect(await one.client.file(which(attachment))).toEqual({ file: null, why: "not reached" });
    expect(await stored()).toBe(0);
  }, 60_000);

  test("names in the console what the disk did to a download", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = known(disk.accounts.get(account));
    const refused = new DOMException("the handle is stale", "InvalidStateError");
    vi.spyOn(bytes, "save").mockRejectedValueOnce(refused);
    expect(await one.client.file(which(attachment))).toEqual({ file: null, why: "not reached" });
    expect(said.mock.calls).toEqual([[refused]]);
    lose(/files/);
    expect(await one.client.file(which(attachment))).toEqual({ file: null, why: "not reached" });
    expect(said).toHaveBeenCalledTimes(1);
  }, 60_000);

  test("shows the full disk that keeps a file pinned", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await one.client.file(which(attachment), true);
    const about = watching(one, { ask: "state" });
    await until(() => about()?.diskFull === false);
    disk.full = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await one.client.unpin(homeId, attachment)).toBe("failed");
    await until(() => about()?.diskFull === true);
  }, 60_000);

  test("goes on for as long as bytes arrive", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    vi.stubGlobal("fetch", untilAborted(globalThis.fetch, readable));
    const told = later(one, attachment);
    const out = writable.getWriter();
    for (const part of ["%PDF", " ri", "ver"]) {
      await pass(4 * 60_000);
      void out.write(letters(part)).catch(() => {});
    }
    void out.close().catch(() => {});
    await until(() => told.length === 1);
    expect(await textOf(known(told[0]))).toBe("%PDF river");
  }, 60_000);

  test("ends when no bytes arrive for five minutes", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    vi.stubGlobal("fetch", untilAborted(globalThis.fetch, readable));
    const told = later(one, attachment);
    void writable
      .getWriter()
      .write(letters("%PDF"))
      .catch(() => {});
    await pass(4 * 60_000);
    expect(told).toEqual([]);
    await pass(2 * 60_000);
    expect(told).toEqual([{ file: null, why: "not reached" }]);
  }, 60_000);

  test("answers while the session cannot be renewed", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    lose(/refresh/);
    answering((path) =>
      path.endsWith(`/files/${attachment}`) ? Response.json({}, { status: 401 }) : undefined,
    );
    const told = later(one, attachment);
    await pass(60_000);
    expect(told).toEqual([{ file: null, why: "not reached" }]);
  }, 60_000);

  test("keeps nothing of a library that was lost meanwhile", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    let isLost = false;
    answering((path) => {
      if (fromBucket(path)) {
        return new Response(readable);
      }
      return isLost && path.endsWith("/libraries")
        ? Response.json({ epoch: online.server.epoch, account: alice, libraries: [] })
        : undefined;
    });
    const told = later(one, attachment);
    await pass(1_000);
    isLost = true;
    await until(() => rowsOf("select 1 from library where state = 'open'").length === 0, 60_000);
    const out = writable.getWriter();
    void out.write(letters("%PDF river"));
    void out.close();
    await until(() => told.length === 1);
    expect(told).toEqual([{ file: null, why: "no file" }]);
    await pass(6_000);
    expect([await stored(), rowsOf("select 1 from file_use")]).toEqual([0, []]);
  }, 60_000);

  test("says that the disk is full while nobody can open the database", async () => {
    const one = await ready();
    const attachment = await create(one);
    const two = await tab({ who: { account }, visible: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.shut = true;
    one.client.close();
    tabs = [two];
    await settled();
    const told = later(two, attachment);
    await pass(2_000);
    expect(told).toEqual([{ file: null, why: "disk full" }]);
    disk.shut = false;
  }, 60_000);

  test("makes room by giving up the file that was opened first", async () => {
    const one = await ready();
    const [first, second, third] = [
      await sent(one, paper("%PDF 1")),
      await sent(one, paper("%PDF 2")),
      await sent(one, paper("%PDF 3")),
    ];
    await pass(5_000);
    await one.client.file(which(first), true);
    await pass(1_000);
    await one.client.file(which(second));
    disk.fits = 0;
    disk.dropped = [];
    expect(await textOf(await one.client.file(which(third)))).toBe("%PDF 3");
    expect(disk.dropped).toEqual([known(fileAt(second)).sha256]);
    await one.client.file(which(third), true);
    expect(await one.client.file(which(second))).toEqual({ file: null, why: "disk full" });
  }, 60_000);

  test("goes on with a new session", async () => {
    const one = await ready();
    const attachment = await sent(one);
    await pass(5_000);
    const { fetch } = globalThis;
    let isOver = true;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
      if (String(address).endsWith("/refresh")) {
        isOver = false;
        return Response.json({ ...tokens(1), refreshToken: tokens(3).refreshToken });
      }
      return isOver ? Response.json({}, { status: 401 }) : fetch(address, init);
    });
    expect(await textOf(await one.client.file(which(attachment)))).toBe("%PDF river");
  });

  test("gives a file that the user has to decide", async () => {
    const one = await ready();
    const attachment = await create(one);
    const kept = watching(one, { ask: "kept" });
    online.server.admit(homeId, alice, true, false);
    await one.client.attach(homeId, attachment, none, paper());
    await until(() => kept()?.files[0]?.why === "denied", 60_000);
    const { upload } = known(kept()?.files[0]);
    expect(await textOf(await one.client.file({ upload }))).toBe("%PDF river");
    await one.client.dismiss({ edits: [], files: [upload] });
    await until(() => kept()?.files.length === 0);
    await pass(6_000);
    expect(await stored()).toBe(0);
  });
});

describe("the files that a device adds", () => {
  const about = (one: Tab) => watching(one, { ask: "state" });

  test("stay or not as the setting says, in every tab, also after a restart", async () => {
    const one = await ready();
    const two = await tab({ who: { account }, visible: false });
    const states = [about(one), about(two)];
    await until(() => states.every((state) => state()?.keeping.added === true));
    await keep(two, false);
    await settled();
    expect(states.map((state) => state()?.keeping.added)).toEqual([false, false]);
    one.client.close();
    two.client.close();
    tabs = [];
    await settled();
    const next = about(await tab({ who: { account } }));
    await until(() => next() !== undefined);
    expect(next()?.keeping.added).toBe(false);
  }, 60_000);

  test.each([
    ["stay, as the device kept its files then", true],
    ["leave, as the device let its files go then", false],
  ])(
    "before the setting changed %s, also after a restart",
    async (_, first) => {
      const one = await ready();
      await keep(one, first);
      online.isDown = () => true;
      const attachment = await create(one);
      expect(await one.client.attach(homeId, attachment, none, paper())).toEqual({ saved: true });
      await keep(one, !first);
      one.client.close();
      tabs = [];
      await settled();
      await tab({ who: { account } });
      online.isDown = () => false;
      await until(() => states()[0] === "over", 90_000);
      await pass(6_000);
      expect(await stored()).toBe(first ? 1 : 0);
    },
    60_000,
  );

  test("make room on a full disk, the oldest first, and one that is kept offline does not", async () => {
    const one = await ready();
    const [first, second, third] = [
      await attached(one, paper("%PDF 1")),
      await attached(one, paper("%PDF 2")),
      await attached(one, paper("%PDF 3")),
    ];
    const next = await create(one);
    await one.client.file(which(first), true);
    await pass(6_000);
    disk.fits = 0;
    disk.dropped = [];
    const adding = await one.client.attach(homeId, next, none, paper("%PDF 4"));
    expect(adding).toEqual({ saved: true });
    expect(disk.dropped).toEqual([known(fileAt(second)).sha256]);
    online.isDown = () => true;
    expect(await textOf(await one.client.file(which(first)))).toBe("%PDF 1");
    expect(await textOf(await one.client.file(which(third)))).toBe("%PDF 3");
  }, 60_000);

  test("go when the account loses their library", async () => {
    const one = await ready();
    await attached(one);
    await pass(6_000);
    expect(await stored()).toBe(1);
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit) =>
      new URL(String(address)).pathname.endsWith("/libraries")
        ? Response.json({ epoch: online.server.epoch, account: alice, libraries: [] })
        : fetch(address, init),
    );
    await until(() => rowsOf("select 1 from library where state = 'open'").length === 0, 60_000);
    await pass(6_000);
    expect(await stored()).toBe(0);
  }, 60_000);

  test("do not lose the setting to a full disk, and the tab hears that it was not saved", async () => {
    const one = await ready();
    const state = about(one);
    await until(() => state()?.keeping.added === true);
    disk.full = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await one.client.keepAdded({ added: false, changes: 0 })).toBeNull();
    await until(() => state()?.diskFull === true);
    expect(state()?.keeping.added).toBe(true);
  }, 60_000);

  test("do not follow a choice that comes again after a newer one of another tab", async () => {
    const owner = await ready();
    const [one, two] = [await tab({ visible: false }), await tab({ visible: false })];
    const state = about(two);
    await until(() => state()?.keeping.added === true);
    let first: string | null = null;
    air.drops = (message) => {
      if (message.is === "asked" && message.ask.do === "keep" && first === null) {
        first = message.id;
        return false;
      }
      return "id" in message && message.id === first;
    };
    const late: (Keeping | null)[] = [];
    void one.client.keepAdded({ added: false, changes: 0 }).then((told) => late.push(told));
    await until(() => state()?.keeping.added === false);
    owner.client.close();
    tabs = [one, two];
    await pass(6_000);
    await keep(two, true);
    air.drops = () => false;
    await until(() => late.length === 1);
    await settled();
    const newest = { added: true, changes: 2 };
    expect([late, state()?.keeping]).toEqual([[newest], newest]);
  }, 60_000);
});

test("a file whose upload the server forgot goes again", async () => {
  const one = await ready();
  const attachment = await create(one);
  await until(() => online.server.held(homeId, attachment, "title") !== undefined, 60_000);
  lose(/commands/);
  await one.client.attach(homeId, attachment, none, paper());
  await until(() => states()[0] === "commanded", 60_000);
  online.server.uploads.clear();
  online.server.bucket.clear();
  online.blobs.clear();
  online.isDown = () => false;
  await until(() => fileAt(attachment) !== undefined, 120_000);
  expect(bucket.posts).toHaveLength(2);
  expect(online.blobs.size).toBe(1);
  expect(states()[0]).toMatch(/text|over/);
}, 60_000);

test("without the box a file is saved once the server has it, and nothing is stored", async () => {
  const one = await ready({ who: { tokens: tokens(1, false) } });
  const state = watching(one, { ask: "state" });
  const attachment = await create(one);
  lose(/uploads/);
  await one.client.attach(homeId, attachment, none, paper());
  await pass(5_000);
  expect(state()?.saved).toBe(false);
  online.isDown = () => false;
  await until(() => state()?.saved === true, 90_000);
  expect(fileAt(attachment)).toBeDefined();
  expect(disk.accounts.size).toBe(0);
  await pass(6_000);
  const record = watching(one, { ask: "record", library: homeId, record: attachment });
  await until(() => record()?.device.here === false);
}, 60_000);

describe("a link to the bytes of a file", () => {
  const linkOf = async (one: Tab, attachment: RecordId, sha256 = fileAt(attachment)?.sha256) =>
    one.client.link(homeId, attachment, known(sha256));

  test("reads a part of it, and a file that another one replaced gives none", async () => {
    const one = await ready();
    const attachment = await attached(one);
    const { sha256 } = known(fileAt(attachment));
    const { url } = await linkOf(one, attachment);
    expect(new URL(known(url ?? undefined)).pathname.endsWith(sha256)).toBe(true);
    const cell = known(online.server.held(homeId, attachment, "file"));
    const next = paper("%PDF delta");
    await one.client.attach(homeId, attachment, { version: cell.version } as Base, next);
    await until(() => fileAt(attachment)?.sha256 !== sha256, 60_000);
    expect(await linkOf(one, attachment, sha256)).toEqual({ url: null, why: "replaced" });
  });

  test("says why there is none", async () => {
    const one = await ready();
    const attachment = await attached(one);
    const { sha256 } = known(fileAt(attachment));
    lose(/files/);
    expect(await linkOf(one, attachment)).toEqual({ url: null, why: "not reached" });
    online.isDown = () => false;
    const empty = await create(one);
    expect(await linkOf(one, empty, sha256)).toEqual({ url: null, why: "no file" });
  });
});
