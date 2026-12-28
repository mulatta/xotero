import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import {
  commandId,
  copy,
  epochs,
  homeId,
  known,
  library,
  record,
  recordId,
} from "../../test/rows.ts";
import {
  type AccessToken,
  type ChangeNumber,
  type Command,
  type CommandId,
  type Outcome,
  type Page,
  type Problem,
  type RefreshToken,
  type Sha256,
  type SignedForm,
  type StoredFile,
  type Timestamp,
  type UploadId,
  type UserId,
} from "../api/generated.ts";
import type { Base } from "./command.ts";
import { type Db, openDb } from "./db.ts";
import { findUnneeded, forget, oldestOpened, type StoredBytes, use } from "./file.ts";
import { bytes, type LocalLibrary, type LocalUpload, localRecord } from "./ids.ts";
import { add } from "./log.ts";
import { type Answer, answer, type Question } from "./read.ts";
import { keepSession } from "./session.ts";
import {
  type Call,
  type Exchange,
  fresh,
  type Lane,
  lanes,
  learn,
  type Memory,
  next,
} from "./sync.ts";
import type { DeviceMs, SteadyMs } from "./time.ts";
import { choose, dismissFiles, unsent } from "./upload.ts";
import { project } from "./view.ts";

const T = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 86_400_000;
const PDF = "application/pdf";
const account = "2f6b1d8c-5a3e-4907-b1c4-8d0e7a9f3b61" as UserId;
const digest = (n: number) => n.toString(16).padStart(64, "0") as Sha256;
const callId = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ticket = (n: number) => `f0000000-0000-4000-8000-${String(n).padStart(12, "0")}` as UploadId;
const form: SignedForm = { url: "https://bucket.example/files", fields: { key: "k" } };
const none = { version: null } as Base;
const denied: Problem = { code: "denied" };

const refused = (
  status: number,
  problem: Problem | null = null,
  retryAfter: number | null = null,
) => ({ kind: "refused", status, problem, retryAfter }) as const;
const unanswered = { kind: "unanswered" } as const;
const said = (answer: unknown) => ({ kind: "answer", answer, date: null }) as const;
const signed = (n: number) =>
  said({ upload: ticket(n), form, expires: "2027-01-07T09:35:00Z" as Timestamp });
const present = said({ present: true });
const finished = said({ finished: true, expires: "2027-01-14T09:31:10Z" as Timestamp });
const posted = { kind: "posted" } as const;

type Reply = { readonly kind: string; readonly [more: string]: unknown };
type Chosen = {
  file?: number;
  base?: Base;
  type?: string;
  name?: string;
  call?: number;
  keeps?: boolean;
};

function device() {
  const driver = testDriver();
  let db = openDb(driver, project);
  const home = db.change((tx): LocalLibrary => {
    keepSession(tx, {
      state: "live",
      access: `xoa${"0".repeat(64)}` as AccessToken,
      refresh: `xor${"0".repeat(64)}` as RefreshToken,
      until: (T + 1000 * DAY) as DeviceMs,
    });
    const made = library(tx);
    const shown = copy(tx, made);
    tx.run("update copy set goal = 0 where id = ?", shown);
    tx.run("update library set shown = ? where id = ?", shown, made);
    return made;
  }).value;
  let time = 0;
  let calls = 0;
  let minted = 0;
  const memories = new Map<Lane["of"], Memory>();
  const memoryOf = (of: Lane["of"]) => memories.get(of) ?? fresh;
  const now = () => ({
    device: (T + time) as DeviceMs,
    steady: time as SteadyMs,
    chance: 1,
    random: new Uint8Array(10).fill((minted += 1)),
  });
  const it = {
    home,
    get db(): Db {
      return db;
    },
    pass: (ms: number) => {
      time += ms;
    },
    restart: () => {
      db = openDb(driver, project);
      memories.clear();
    },
    ask: <Q extends Question>(question: Q): Answer<Q> =>
      db.look((look) => ({
        is: answer(look, question, new Map(), {
          now: (T + time) as DeviceMs,
          stored: true,
          persistent: true,
          online: true,
          tooOld: false,
          diskFull: false,
          stayed: false,
          listed: null,
        }),
      })).is,
    create: (n: number) => {
      db.change((tx) => {
        const at = record(tx, home, n, "attachment");
        const shown = known(tx.one<{ shown: number }>("select shown from library")).shown;
        tx.run("insert or ignore into account(id, uid) values(1, ?)", bytes(account));
        tx.run(
          "insert into cell values(?, ?, 'purged', 'false', ?, 0, 1, null)",
          shown,
          at,
          bytes(commandId(900 + n)),
        );
        tx.touch(at);
      });
    },
    choose: (
      n: number,
      { file = n, base = none, type = PDF, name = "Paper.pdf", call, keeps = false }: Chosen = {},
    ) =>
      db.change((tx) =>
        choose(tx, {
          id: callId(call ?? (calls += 1)),
          library: home,
          attachment: recordId(n),
          base,
          file: { sha256: digest(file), size: file } as StoredBytes,
          filename: name,
          contentType: type,
          kept: keeps ? ((T + time) as DeviceMs) : null,
        }),
      ),
    open: (n: number, pinned = false, file = n) =>
      db.change((tx) =>
        use(tx, {
          library: home,
          attachment: localRecord(tx, home, recordId(n)),
          file: { sha256: digest(file), size: file } as StoredBytes,
          pinned,
          at: (T + time) as DeviceMs,
        }),
      ),
    makesRoom: () => db.look((look) => oldestOpened(look, 1000)),
    next: (of: Lane["of"] = "upload"): Call | { wait: number | null } => {
      const lane = known(lanes(db).find((each) => each.of === of));
      const step = next(db, lane, memoryOf(of), now()).value;
      return "call" in step ? step.call : step;
    },
    route: (of: Lane["of"] = "upload") => {
      const step = it.next(of);
      return "route" in step ? step.route : step;
    },
    hear: (reply: Reply, of: Lane["of"] = "upload") => {
      const call = it.next(of) as Call;
      if (!("route" in call)) {
        throw new Error(`the lane ${of} waits`);
      }
      return it.learn(call, reply);
    },
    learn: (call: Call, reply: Reply) => {
      const at = (T + time) as DeviceMs;
      const exchange = { to: call.route, call, reply, sent: at, received: at, build: null };
      const { of } = call.lane;
      const { value } = learn(db, exchange as unknown as Exchange, memoryOf(of), now());
      memories.set(of, value.memory);
      return value.signal;
    },
    hears: (...replies: Reply[]) => {
      for (const reply of replies) {
        it.hear(reply);
      }
    },
    decide: (outcome: { result: string; [more: string]: unknown }) => {
      const call = it.next("commands") as Extract<Call, { route: "commands" }>;
      const outcomes = call.request.body.commands.map(
        ({ id }) => ({ id, number: 1, version: id, ...outcome }) as Outcome,
      );
      it.learn(call, said({ epoch: epochs[0], outcomes }));
      return call.request.body.commands;
    },
    page: (changes: object[], after = 0) => {
      const call = {
        route: "changes",
        lane: { of: "changes", library: home },
        request: { params: { library: homeId }, query: { epoch: epochs[0], after } },
      } as unknown as Call;
      const head = after + changes.length;
      const page = { epoch: epochs[0], after, through: head, head, changes } as Page;
      it.learn(call, said(page));
    },
    outbox: () =>
      db.look((look) =>
        look
          .all<{ command: string }>(
            "select command from edit where state = 'waiting' and command is not null order by seq",
          )
          .map(({ command }) => JSON.parse(command) as Command),
      ),
    uploads: () =>
      db.look((look) =>
        look
          .all<{ state: string }>("select state from upload order by id")
          .map(({ state }) => state),
      ),
    kept: () => it.ask({ ask: "kept" }),
    why: () => it.kept().files.map(({ why }) => why),
    needed: () => {
      const all = () => db.look((look) => look.all("select 1 from file")).length;
      db.change((tx) => forget(tx, findUnneeded(tx)));
      return all();
    },
    onDevice: (n: number) =>
      known(it.ask({ ask: "record", library: homeId, record: recordId(n) }) ?? undefined).device,
  };
  return it;
}

type Device = ReturnType<typeof device>;

const setFile = (n: number, more: object = {}) => ({
  type: "attachment.set_file",
  attachment: recordId(n),
  sha256: digest(n),
  size: n,
  filename: "Paper.pdf",
  content_type: PDF,
  base: null,
  ...more,
});

function commanded(it = device(), n = 1, chosen: Chosen = {}): Device {
  it.choose(n, chosen);
  it.hear(present);
  return it;
}

function attached(it = device(), n = 1, chosen: Chosen = {}): Device {
  commanded(it, n, chosen).decide({ result: "applied" });
  return it;
}

describe("a chosen file", () => {
  test("is asked for, posted, finished, and only then in the outbox", () => {
    const it = device();
    it.choose(1);
    expect(it.next()).toMatchObject({
      route: "askUpload",
      request: { params: { library: homeId }, body: { sha256: digest(1), size: 1 } },
    });
    it.hear(signed(1));
    expect(it.next()).toMatchObject({ route: "bucket", form, sha256: digest(1) });
    it.hear(posted);
    expect(it.next()).toMatchObject({
      route: "finishUpload",
      request: { params: { library: homeId, upload: ticket(1) } },
    });
    expect(it.outbox()).toEqual([]);
    it.hear(finished);
    expect(it.outbox()).toEqual([expect.objectContaining(setFile(1))]);
    expect(it.next()).toEqual({ wait: null });
  });

  test("that the server has needs no post", () => {
    const it = commanded();
    expect(it.outbox()).toEqual([expect.objectContaining(setFile(1))]);
  });

  test("goes with the base that its user saw", () => {
    const it = commanded(device(), 1, { base: { version: commandId(7) } as Base });
    expect(it.outbox()).toEqual([expect.objectContaining({ base: commandId(7) })]);
  });

  test("gives its command an id in the time of the server", () => {
    const it = device();
    it.db.change((tx) => tx.run("update library set skew = ?", 5 * DAY));
    commanded(it);
    const time = (T + 5 * DAY).toString(16).padStart(12, "0");
    expect(it.outbox()[0]?.id.replace("-", "").slice(0, 12)).toBe(time);
  });

  test("that is chosen twice by one call is stored once", () => {
    const it = device();
    it.choose(1, { call: 1 });
    it.choose(1, { call: 1 });
    expect(it.uploads()).toEqual(["waiting"]);
    it.hear(present);
    it.choose(1, { call: 1 });
    it.decide({ result: "applied" });
    it.hear({ kind: "read", text: null }, "fileText");
    it.choose(1, { call: 1 });
    expect(it.uploads()).toEqual(["over"]);
  });

  test.each([
    ["a control character", "a\nb.pdf", "a_b.pdf"],
    ["half a character", "a\ud800.pdf", "a�.pdf"],
    ["nothing", "", "file"],
    ["more bytes than the server takes", "\u{1f600}".repeat(300), "\u{1f600}".repeat(256)],
    ["more bytes than the server takes in two-byte characters", "é".repeat(600), "é".repeat(512)],
    ["more bytes than the server takes in three-byte characters", "€".repeat(400), "€".repeat(341)],
    ["as many bytes as the server takes", `${"n".repeat(1_020)}.pdf`, `${"n".repeat(1_020)}.pdf`],
  ])("with %s in its name gets a name that the server takes", (_, name, filename) => {
    expect(commanded(device(), 1, { name }).outbox()).toEqual([
      expect.objectContaining({ filename }),
    ]);
  });

  test.each(["", "text/plain; charset=utf-8", "x".repeat(256)])(
    "with the type %j goes as unknown bytes",
    (type) => {
      expect(commanded(device(), 1, { type }).outbox()).toEqual([
        expect.objectContaining({ content_type: "application/octet-stream" }),
      ]);
    },
  );

  test("shows on its attachment until the server has it", () => {
    const it = device();
    it.create(1);
    const file: StoredFile = {
      content_type: PDF,
      filename: "Paper.pdf",
      sha256: digest(1),
      size: 1,
    };
    expect(it.onDevice(1)).toEqual({ here: false, pinned: false, waiting: null });
    it.choose(1);
    expect(it.onDevice(1)).toEqual({ here: true, pinned: false, waiting: file });
    it.hear(present);
    expect(it.onDevice(1)).toMatchObject({ here: true, waiting: file });
    it.decide({ result: "applied" });
    expect(it.onDevice(1)).toMatchObject({ here: true, waiting: null });
  });

  test("waits for its library", () => {
    const it = device();
    it.choose(1);
    it.db.change((tx) => tx.run("update library set state = 'hidden'"));
    expect(it.next()).toEqual({ wait: null });
    expect(it.why()).toEqual([]);
    it.db.change((tx) => tx.run("update library set state = 'open'"));
    expect(it.route()).toBe("askUpload");
  });
});

describe("a failure on the way of a file", () => {
  const toPost = () => {
    const it = device();
    it.choose(1);
    it.hear(signed(1));
    return it;
  };
  const toFinish = () => {
    const it = toPost();
    it.hear(posted);
    return it;
  };
  const toAsk = () => {
    const it = device();
    it.choose(1);
    return it;
  };

  test.each([
    ["while it is asked for", toAsk, refused(403, denied), "denied"],
    ["at the end", toFinish, refused(403, denied), "denied"],
    ["for its size", toAsk, refused(413, { code: "file_too_large" }), "file_too_large"],
    ["because its bytes are gone", toPost, { kind: "no bytes" }, "no bytes"],
  ])("that is final %s keeps the file for the user", (_, start, reply, why) => {
    const it = start();
    it.hear(reply);
    expect(it.next()).toEqual({ wait: null });
    expect(it.why()).toEqual([why]);
    expect(it.ask({ ask: "state" })).toMatchObject({ files: 0, undecided: 1 });
    expect(it.needed()).toBe(1);
  });

  test.each([
    ["an ask", toAsk, "askUpload"],
    ["a finish", toFinish, "finishUpload"],
  ])("of the server makes %s wait and go again", (_, start, route) => {
    for (const reply of [refused(500), refused(503), unanswered]) {
      const it = start();
      expect(it.hear(reply)).toBeNull();
      expect(it.next()).toEqual({ wait: 2000 });
      it.pass(2000);
      expect(it.route()).toBe(route);
    }
    const it = start();
    it.hear(refused(503, null, 51));
    expect(it.next()).toEqual({ wait: 51_000 });
  });

  test("a library out of reach asks for the libraries and keeps the file", () => {
    const it = toAsk();
    expect(it.hear(refused(404))).toBe("ask libraries");
    it.pass(2000);
    expect(it.route()).toBe("askUpload");
    expect(it.why()).toEqual([]);
  });

  test("a session that ended is told apart from a refusal of the bucket", () => {
    expect(toAsk().hear(refused(401))).toBe("refresh");
    expect(toAsk().hear(refused(426))).toBe("too old");
    for (const status of [401, 426]) {
      const it = toPost();
      expect(it.hear(refused(status))).toBeNull();
      expect(it.route()).toBe("askUpload");
    }
  });

  test.each([
    ["a refusal of the bucket", toPost, refused(403)],
    ["bytes that did not arrive", toFinish, refused(409, { code: "not_uploaded" })],
    ["an upload that the server forgot", toFinish, refused(404)],
  ])("%s asks for a new form", (_, start, reply) => {
    const it = start();
    it.hear(reply);
    expect(it.route()).toBe("askUpload");
  });

  test.each([500, 503])(
    "a bucket that answers %i makes the lane wait and is no failure of the file",
    (status) => {
      const it = toAsk();
      for (const wait of [2000, 4000, 8000, 16_000, 32_000, MINUTE, MINUTE]) {
        it.hears(signed(1), refused(status));
        expect(it.next()).toEqual({ wait });
        it.pass(wait);
      }
      expect(it.why()).toEqual([]);
      it.hears(signed(1), posted, finished);
      expect(it.outbox()).toHaveLength(1);
    },
  );

  test("a line that is too slow is named at once, and the file goes again after an hour", () => {
    const it = toPost();
    it.choose(2);
    it.hear({ kind: "too slow" });
    expect(it.why()).toEqual(["too slow"]);
    expect(it.next()).toMatchObject({ request: { body: { sha256: digest(2) } } });
    it.hears(present);
    expect(it.next()).toEqual({ wait: HOUR });
    it.pass(HOUR);
    expect(it.route()).toBe("askUpload");
    it.hears(signed(1), posted);
    expect(it.why()).toEqual(["too slow"]);
    it.hear(finished);
    expect(it.why()).toEqual([]);
  });

  test("a bucket that is ill gives the next file its turn", () => {
    const it = toPost();
    it.choose(2);
    it.hear(refused(503));
    it.pass(2000);
    expect(it.next()).toMatchObject({ request: { body: { sha256: digest(2) } } });
  });

  test("a post without an answer is finished before the bytes go again", () => {
    const it = toPost();
    it.hear(unanswered);
    it.pass(2000);
    expect(it.route()).toBe("finishUpload");
    it.hear(finished);
    expect(it.outbox()).toHaveLength(1);
  });

  test("a restart finishes before the bytes go again", () => {
    for (const start of [toPost, toFinish]) {
      const it = start();
      it.restart();
      expect(it.route()).toBe("finishUpload");
      it.hear(refused(409, { code: "not_uploaded" }));
      expect(it.route()).toBe("askUpload");
    }
  });

  test("a file that fails by itself is tried again ever later, and shown after the third time", () => {
    const it = toAsk();
    const pauses = [0, 1, 2, 4, 8, 16, 32, 60, 60];
    for (const [tries, minutes] of pauses.entries()) {
      it.hears(signed(1), refused(400));
      expect(it.next()).toEqual(
        minutes === 0
          ? expect.objectContaining({ route: "askUpload" })
          : { wait: minutes * MINUTE },
      );
      expect(it.why()).toEqual(tries < 2 ? [] : ["400"]);
      it.pass(minutes * MINUTE);
    }
    it.hears(signed(1), posted, finished);
    expect(it.why()).toEqual([]);
    expect(it.outbox()).toHaveLength(1);
  });

  test("a file that is still tried shows on its attachment, however often it failed", () => {
    const it = toAsk();
    it.create(1);
    for (let tries = 0; tries < 5; tries += 1) {
      it.hears(signed(1), refused(400));
      expect(it.onDevice(1)).toMatchObject({ here: true, waiting: { sha256: digest(1) } });
      it.pass(60 * MINUTE);
    }
    expect(it.why()).toEqual(["400"]);
    it.hear(refused(403, denied));
    expect(it.onDevice(1)).toMatchObject({ here: false, waiting: null });
  });

  test("a clock that was set back does not hold a file for longer than an hour", () => {
    const it = toAsk();
    it.pass(5 * DAY);
    it.hears(signed(1), refused(400), signed(1), refused(400));
    expect(it.next()).toEqual({ wait: MINUTE });
    it.pass(-5 * DAY);
    expect(it.route()).toBe("askUpload");
  });

  test("lets the next file go", () => {
    const it = toAsk();
    it.choose(2);
    const asked = () => {
      const call = it.next() as Extract<Call, { route: "askUpload" }>;
      return call.request.body.sha256;
    };
    expect(asked()).toBe(digest(1));
    it.hear(unanswered);
    it.pass(MINUTE);
    expect(asked()).toBe(digest(2));
    it.hears(signed(2), refused(400));
    expect(asked()).toBe(digest(1));
    it.hears(signed(1), refused(400), signed(1), refused(400));
    expect(asked()).toBe(digest(2));
  });

  test("the bytes go with the form that was just signed", () => {
    const it = toAsk();
    it.hears(signed(1), refused(400));
    it.hear(signed(1));
    it.choose(2);
    expect(it.next()).toMatchObject({ route: "bucket", sha256: digest(1) });
  });
});

describe("the command of a file", () => {
  test("that has no file at the server uploads again with the same base", () => {
    const it = commanded(device(), 1, { base: { version: commandId(7) } as Base });
    const [first] = it.decide({ result: "file_missing" });
    expect(it.kept()).toEqual({ edits: [], files: [] });
    expect(it.ask({ ask: "state" })).toMatchObject({ files: 1, undecided: 0, waiting: 0 });
    expect(it.needed()).toBe(1);
    it.hears(signed(2), posted, finished);
    const [second] = it.outbox();
    expect(second).toMatchObject({ ...setFile(1), base: commandId(7) });
    expect(second?.id).not.toBe(first?.id);
    it.decide({ result: "applied" });
    expect(it.uploads()).toEqual(["text"]);
  });

  test("stays valid for 90 days from its first one", () => {
    const it = commanded();
    it.pass(89 * DAY);
    it.decide({ result: "file_missing" });
    expect(it.uploads()).toEqual(["waiting"]);
    it.hear(present);
    it.pass(DAY);
    it.decide({ result: "file_missing" });
    expect(it.why()).toEqual(["file_missing"]);
    expect(it.next()).toEqual({ wait: null });
    expect(it.needed()).toBe(1);
  });

  test("is not made again for a file that waited too long after the first one", () => {
    const it = commanded();
    it.decide({ result: "file_missing" });
    it.pass(90 * DAY);
    expect(it.next()).toEqual({ wait: null });
    expect(it.why()).toEqual(["file_missing"]);
  });

  test.each([
    ["conflict", { result: "conflict" }],
    ["gone", { result: "gone" }],
    ["denied", { result: "denied" }],
    ["invalid:value", { result: "invalid", rule: "value" }],
    ["invalid:parent", { result: "invalid", rule: "parent" }],
    ["expired", { result: "expired" }],
  ])("that ends as %s keeps the file, once", (why, outcome) => {
    const it = commanded();
    it.create(1);
    it.decide(outcome);
    expect(it.onDevice(1).waiting).toBeNull();
    expect(it.kept()).toEqual({
      edits: [],
      files: [{ upload: 1, library: homeId, attachment: recordId(1), filename: "Paper.pdf", why }],
    });
    expect(it.ask({ ask: "state" })).toMatchObject({ files: 0, waiting: 0, undecided: 1 });
    expect(it.needed()).toBe(1);
    it.db.change((tx) => dismissFiles(tx, [1 as LocalUpload]));
    expect(it.kept()).toEqual({ edits: [], files: [] });
    expect(it.needed()).toBe(0);
    expect(it.uploads()).toEqual(["over"]);
  });

  test("that the user gives up with another edit takes its file along", () => {
    const it = commanded();
    const [refusedOne] = it.decide({ result: "conflict" });
    const title = {
      id: commandId(1),
      type: "attachment.set",
      attachment: recordId(1),
      field: "title",
      value: "A",
      base: none,
    } as const;
    it.db.change((tx) => add(tx, it.home, [title], [known(refusedOne).id]));
    it.next();
    expect(it.kept()).toEqual({ edits: [], files: [] });
    expect(it.uploads()).toEqual(["over"]);
    expect(it.needed()).toBe(0);
  });

  test("on an old base is kept, and never sent", () => {
    const it = commanded();
    it.choose(1, { file: 2 });
    it.hear(present);
    expect(it.outbox()).toHaveLength(1);
    expect(it.why()).toEqual(["device"]);
  });

  test("that waits is no edit beside its file", () => {
    expect(commanded().ask({ ask: "state" })).toMatchObject({ files: 1, waiting: 0 });
  });

  test("that is early says that the clock is wrong", () => {
    const it = commanded();
    it.decide({ result: "early" });
    expect(it.ask({ ask: "state" })).toMatchObject({ files: 1, clockWrong: true });
  });

  test("is proved by the feed", () => {
    const it = commanded();
    it.create(1);
    const { id } = known(it.outbox()[0]);
    expect(it.needed()).toBe(1);
    const cells = { file: { sha256: digest(1), size: 1, filename: "a", content_type: PDF } };
    it.page([{ number: 1, command: id, account, record: recordId(1), kind: "attachment", cells }]);
    expect(it.uploads()).toEqual(["text"]);
  });

  test("is proved by a later one", () => {
    const it = commanded();
    const call = it.next("commands") as Extract<Call, { route: "commands" }>;
    const { id } = known(call.request.body.commands[0]);
    it.choose(1, { file: 2, base: { version: id } as Base });
    it.hear(present);
    const later = known(it.outbox()[1]);
    it.learn(
      call,
      said({
        epoch: epochs[0],
        outcomes: [{ id: later.id, result: "applied", number: 2, version: later.id }],
      }),
    );
    expect(it.uploads()).toEqual(["text", "text"]);
  });
});

describe("another file for the same attachment", () => {
  test("cancels the one that waits, and its bytes may go", () => {
    for (const replies of [[], [signed(1)], [signed(1), posted]]) {
      const it = device();
      it.choose(1);
      it.hears(...replies);
      it.choose(1, { file: 2 });
      expect(it.uploads()).toEqual(["over", "waiting"]);
      expect(it.db.change((tx) => findUnneeded(tx)).value).toEqual([digest(1)]);
      expect(it.next()).toMatchObject({ request: { body: { sha256: digest(2) } } });
    }
  });

  test("ignores the late answer to the one that it cancelled", () => {
    const it = device();
    it.choose(1);
    const late = it.next() as Call;
    it.choose(1, { file: 2 });
    it.learn(late, present);
    expect(it.outbox()).toEqual([]);
    expect(it.uploads()).toEqual(["over", "waiting"]);
  });

  test("leaves the files of other attachments and those that the user has to decide", () => {
    const it = device();
    it.choose(1);
    it.hear(refused(403, denied));
    it.choose(2);
    it.choose(1, { file: 3 });
    expect(it.uploads()).toEqual(["stopped", "waiting", "waiting"]);
    expect(it.why()).toEqual(["denied"]);
  });

  test("takes the place of a command that was not sent", () => {
    const it = commanded();
    const { id } = known(it.outbox()[0]);
    it.choose(1, { file: 2, base: { version: id } as Base });
    it.hear(present);
    expect(it.outbox()).toEqual([expect.objectContaining({ sha256: digest(2), base: null })]);
    expect(it.uploads()).toEqual(["over", "commanded"]);
    expect(it.needed()).toBe(1);
  });

  test("takes the base of a command whose file was missing", () => {
    for (const late of [false, true]) {
      const it = commanded(device(), 1, { base: { version: commandId(7) } as Base });
      const { id } = known(it.outbox()[0]);
      const choose = () => it.choose(1, { file: 2, base: { version: id } as Base });
      if (!late) {
        choose();
      }
      it.decide({ result: "file_missing" });
      if (late) {
        choose();
      }
      expect(it.uploads()).toEqual(["over", "waiting"]);
      expect(it.kept()).toEqual({ edits: [], files: [] });
      it.hear(present);
      expect(it.outbox()).toEqual([
        expect.objectContaining({ sha256: digest(2), base: commandId(7) }),
      ]);
    }
  });
});

test("a file that took the place of a command goes again with the base of that command", () => {
  const it = commanded(device(), 1, { base: { version: commandId(7) } as Base });
  const { id } = known(it.outbox()[0]);
  it.choose(1, { file: 2, base: { version: id } as Base });
  it.hear(present);
  it.decide({ result: "file_missing" });
  it.hears(signed(2), posted, finished);
  expect(it.why()).toEqual([]);
  expect(it.outbox()).toEqual([expect.objectContaining({ sha256: digest(2), base: commandId(7) })]);
});

test("a file on a base that another file replaced is kept, and never sent", () => {
  const it = commanded();
  const { id } = known(it.outbox()[0]);
  for (const file of [2, 3]) {
    it.choose(1, { file, base: { version: id } as Base });
    it.hear(present);
  }
  expect(it.outbox()).toEqual([expect.objectContaining({ sha256: digest(2) })]);
  expect(it.why()).toEqual(["device"]);
});

describe("a lost library", () => {
  test("keeps the files that the server has not attached until the user dismisses them", () => {
    const it = attached(device(), 1);
    commanded(it, 2);
    it.choose(3);
    it.db.change((tx) => tx.run("update library set state = 'lost', shown = null"));
    expect(it.next()).toEqual({ wait: null });
    expect(it.kept().edits).toEqual([]);
    expect(it.kept().files.map(({ upload, why }) => [upload, why])).toEqual([
      [2, "lost"],
      [3, "lost"],
    ]);
    it.db.change((tx) => dismissFiles(tx, [1, 2, 3] as LocalUpload[]));
    expect(it.kept()).toEqual({ edits: [], files: [] });
    expect(it.next("fileText")).toEqual({ wait: null });
    expect(it.uploads()).toEqual(["over", "over", "over"]);
    expect(it.needed()).toBe(0);
  });
});

test("a file on its way cannot be dismissed", () => {
  const it = commanded();
  it.choose(2);
  it.db.change((tx) => dismissFiles(tx, [1, 2] as LocalUpload[]));
  expect(it.uploads()).toEqual(["commanded", "waiting"]);
  expect(it.outbox()).toHaveLength(1);
});

test("a sign-out loses each file that is not attached", () => {
  const it = attached();
  commanded(it, 2);
  it.choose(3);
  it.choose(4);
  it.hears(refused(500));
  it.choose(5);
  it.pass(MINUTE);
  it.hears(refused(403, denied));
  const lost = () => it.db.look((look) => ({ is: unsent(look) })).is;
  expect(it.uploads()).toEqual(["text", "commanded", "waiting", "stopped", "waiting"]);
  expect(lost()).toEqual([2, 3, 4, 5].map(callId));
  it.choose(5, { file: 6 });
  expect(lost()).toEqual([2, 3, 4, 6].map(callId));
});

describe("the text of a file", () => {
  const read = (text: string | null) => ({ kind: "read", text });
  const stored = said(null);
  const lane = "fileText";

  test("is read and sent once its file is attached", () => {
    const it = commanded();
    expect(it.next(lane)).toEqual({ wait: null });
    it.decide({ result: "applied" });
    expect(it.next(lane)).toMatchObject({ route: "readText", sha256: digest(1) });
    it.hear(read("river delta"), lane);
    expect(it.next(lane)).toMatchObject({
      route: "fileText",
      request: {
        params: { library: homeId, attachment: recordId(1) },
        query: { sha256: digest(1) },
        body: "river delta",
      },
    });
    expect(it.needed()).toBe(1);
    it.hear(stored, lane);
    expect(it.uploads()).toEqual(["over"]);
    expect(it.needed()).toBe(0);
    expect(it.next(lane)).toEqual({ wait: null });
  });

  test("is asked of a PDF only", () => {
    expect(attached(device(), 1, { type: "text/plain" }).uploads()).toEqual(["over"]);
  });

  test("does not count as a file on its way", () => {
    expect(attached().ask({ ask: "state" })).toMatchObject({ files: 0, undecided: 0 });
  });

  test("that cannot be read is given up", () => {
    const it = attached();
    it.hear(read(null), lane);
    expect(it.uploads()).toEqual(["over"]);
  });

  test.each([400, 403, 404, 409, 413, 422])("is not sent again after a %i", (status) => {
    const it = attached();
    it.hear(read("river"), lane);
    it.hear(refused(status), lane);
    expect(it.uploads()).toEqual(["over"]);
  });

  test.each([refused(500), refused(503), refused(429), unanswered])(
    "is sent again after $kind $status, and not read again",
    (reply) => {
      const it = attached();
      it.hear(read("river"), lane);
      it.hear(reply, lane);
      expect(it.next(lane)).toEqual({ wait: 2000 });
      it.pass(2000);
      expect(it.next(lane)).toMatchObject({ route: "fileText", request: { body: "river" } });
    },
  );

  test("whose reading ends the client waits longer each time, and the next one goes", () => {
    const it = attached();
    attached(it, 2);
    const isRead = (n: number) =>
      expect(it.next(lane)).toMatchObject({ route: "readText", sha256: digest(n) });
    isRead(1);
    it.restart();
    isRead(1);
    it.restart();
    isRead(2);
    it.hear(read("coast"), lane);
    it.hear(stored, lane);
    expect(it.next(lane)).toEqual({ wait: MINUTE });
    it.pass(MINUTE);
    isRead(1);
    it.restart();
    expect(it.next(lane)).toEqual({ wait: 2 * MINUTE });
  });

  test("whose reading ends the client eight times is given up", () => {
    const it = attached();
    for (const _ of [1, 2, 3, 4, 5, 6, 7, 8]) {
      expect(it.next(lane)).toMatchObject({ route: "readText" });
      it.restart();
      it.pass(60 * MINUTE);
    }
    expect(it.next(lane)).toEqual({ wait: null });
    expect(it.uploads()).toEqual(["over"]);
  });

  test("that was read after an interruption is sent before the ones that wait", () => {
    const it = attached();
    attached(it, 2);
    it.next(lane);
    it.restart();
    it.next(lane);
    it.restart();
    it.hear(read("coast"), lane);
    it.pass(MINUTE);
    expect(it.next(lane)).toMatchObject({ route: "fileText", request: { body: "coast" } });
  });

  test("does not wait longer than an hour after the clock was set back", () => {
    const it = attached();
    it.pass(5 * DAY);
    for (const _ of [1, 2]) {
      it.next(lane);
      it.restart();
    }
    expect(it.next(lane)).toEqual({ wait: MINUTE });
    it.pass(-5 * DAY);
    expect(it.route(lane)).toBe("readText");
  });

  test("whose reader did not start is read later, however often that happens", () => {
    const it = attached();
    for (let left = 10; left > 0; left -= 1) {
      it.hear({ kind: "not started" }, lane);
      expect(it.next(lane)).toEqual({ wait: expect.any(Number) });
      it.pass(5 * MINUTE);
    }
    expect(it.uploads()).toEqual(["text"]);
  });

  test("whose bytes cannot be read makes way for the next one, and is given up after eight", () => {
    const it = attached();
    attached(it, 2);
    it.hear({ kind: "unread" }, lane);
    it.hear({ kind: "unread" }, lane);
    expect(it.next(lane)).toMatchObject({ route: "readText", sha256: digest(2) });
    it.hear(read(null), lane);
    expect(it.next(lane)).toEqual({ wait: MINUTE });
    for (const _ of [3, 4, 5, 6, 7, 8]) {
      expect(it.uploads()).toEqual(["text", "over"]);
      it.pass(60 * MINUTE);
      it.hear({ kind: "unread" }, lane);
    }
    it.pass(60 * MINUTE);
    expect(it.next(lane)).toEqual({ wait: null });
    expect(it.uploads()).toEqual(["over", "over"]);
  });

  test("that was read is read again after each restart", () => {
    const it = attached();
    for (const _ of [1, 2, 3, 4, 5]) {
      it.hear(read("river"), lane);
      it.restart();
    }
    expect(it.uploads()).toEqual(["text"]);
  });

  test("does not hold up the files that wait", () => {
    const it = attached();
    it.choose(2);
    expect(it.route(lane)).toBe("readText");
    expect(it.route()).toBe("askUpload");
  });
});

describe("a file that the device keeps", () => {
  const plain = { type: "text/plain", keeps: true };
  const opened = { here: true, pinned: false, waiting: null };
  const away = { here: false, pinned: false, waiting: null };
  const made = (...files: number[]) => {
    const it = device();
    for (const n of files) {
      it.create(n);
    }
    return it;
  };

  test("counts as opened once the server has it", () => {
    const it = commanded(made(1), 1, plain);
    expect(it.makesRoom()).toEqual([]);
    it.decide({ result: "applied" });
    expect(it.uploads()).toEqual(["over"]);
    expect([it.needed(), it.onDevice(1), it.makesRoom()]).toEqual([1, opened, [digest(1)]]);
  });

  test("counts as opened when it is a PDF, after its text went to the server", () => {
    const it = attached(made(1), 1, { keeps: true });
    expect(it.makesRoom()).toEqual([]);
    it.hear({ kind: "read", text: "river delta" }, "fileText");
    it.hear(said(null), "fileText");
    expect(it.uploads()).toEqual(["over"]);
    expect([it.needed(), it.onDevice(1), it.makesRoom()]).toEqual([1, opened, [digest(1)]]);
  });

  test("makes room in the order of the clock of the device, whatever the server says", () => {
    const it = made(1, 2, 3);
    it.db.change((tx) => tx.run("update library set skew = ?", 5 * DAY));
    it.open(3);
    it.pass(1000);
    attached(it, 1, plain);
    it.pass(1000);
    it.open(2);
    expect(it.makesRoom()).toEqual([3, 1, 2].map(digest));
  });

  test.each([
    ["opened since", [2, 1]],
    ["not opened since", [1, 2]],
  ] as const)(
    "goes by the time at which it was added, %s, and not by the answer",
    (since, order) => {
      const it = commanded(made(1, 2), 1, plain);
      it.pass(1000);
      it.open(2);
      it.pass(1000);
      if (since === "opened since") {
        it.open(1);
      }
      it.pass(1000);
      it.decide({ result: "applied" });
      expect(it.makesRoom()).toEqual(order.map(digest));
    },
  );

  test("takes the place of the file that it replaces, also when that one is pinned", () => {
    const it = made(1);
    it.open(1, true);
    attached(it, 1, { ...plain, file: 2 });
    expect([it.needed(), it.onDevice(1).pinned, it.makesRoom()]).toEqual([1, true, []]);
    expect(it.db.look((look) => look.all("select size from file"))).toEqual([{ size: 2 }]);
  });

  test.each([
    ["never opened", false],
    ["opened before the answer", true],
  ])("is the last one that was chosen for its attachment, %s", (_, isOpened) => {
    const it = commanded(made(1), 1, plain);
    const send = () => it.next("commands") as Extract<Call, { route: "commands" }>;
    const first = send();
    const { id } = known(first.request.body.commands[0]);
    commanded(it, 1, { ...plain, file: 2, base: { version: id } as Base });
    if (isOpened) {
      it.open(1, false, 2);
    }
    it.learn(first, unanswered);
    it.pass(MINUTE);
    const call = send();
    const outcomes = call.request.body.commands.map(({ id }, n) => ({
      ...{ id, result: "applied", number: n + 1, version: id },
    }));
    expect(outcomes).toHaveLength(2);
    it.learn(call, said({ epoch: epochs[0], outcomes }));
    expect(it.uploads()).toEqual(["over", "over"]);
    expect([it.needed(), it.makesRoom()]).toEqual([1, [digest(2)]]);
  });

  test("leaves the file that the user pinned since in its place, whenever the answer comes", () => {
    const it = commanded(made(1), 1, plain);
    it.pass(1000);
    it.open(1, true, 2);
    it.pass(1000);
    it.decide({ result: "applied" });
    expect([it.needed(), it.makesRoom()]).toEqual([1, []]);
    expect(it.db.look((look) => look.all("select size from file"))).toEqual([{ size: 2 }]);
  });

  test.each([true, false])("leaves the next one that the user opened since, kept %s", (keeps) => {
    const it = commanded(made(1, 3), 1, plain);
    const send = () => it.next("commands") as Extract<Call, { route: "commands" }>;
    const applied = (call: Call, number: number) => {
      const { id } = known((call as ReturnType<typeof send>).request.body.commands[0]);
      const outcome = { id, result: "applied", number, version: id };
      it.learn(call, said({ epoch: epochs[0], outcomes: [outcome] }));
      return id;
    };
    const first = send();
    const { id } = known(first.request.body.commands[0]);
    it.pass(1000);
    commanded(it, 1, { ...plain, keeps, file: 2, base: { version: id } as Base });
    it.pass(1000);
    it.open(1, false, 2);
    it.pass(1000);
    it.open(3);
    it.pass(1000);
    applied(first, 1);
    applied(send(), 2);
    expect([it.needed(), it.makesRoom()]).toEqual([2, [digest(2), digest(3)]]);
  });

  test("changes nothing when the server refuses it", () => {
    const it = made(1);
    it.open(1);
    commanded(it, 1, { ...plain, file: 2 });
    it.decide({ result: "conflict" });
    it.db.change((tx) => dismissFiles(tx, [1] as LocalUpload[]));
    expect(it.uploads()).toEqual(["over"]);
    expect([it.needed(), it.makesRoom()]).toEqual([1, [digest(1)]]);
  });

  test("changes nothing when another one takes its place before the server has it", () => {
    const it = made(1);
    it.open(1);
    commanded(it, 1, { ...plain, file: 2 });
    const { id } = known(it.outbox()[0]);
    commanded(it, 1, { ...plain, file: 3, base: { version: id } as Base });
    expect(it.uploads()).toEqual(["over", "commanded"]);
    expect([it.needed(), it.makesRoom()]).toEqual([2, [digest(1)]]);
  });

  test("leaves once the server has it, when it was chosen not to stay", () => {
    const it = attached(made(1), 1, { ...plain, keeps: false });
    expect(it.uploads()).toEqual(["over"]);
    expect([it.needed(), it.onDevice(1)]).toEqual([0, away]);
  });
});

test("an edit of the title does not wait for the file", () => {
  const it = device();
  it.choose(1);
  const id = commandId(1);
  it.db.change((tx) =>
    add(
      tx,
      it.home,
      [
        {
          id,
          type: "attachment.set",
          attachment: recordId(1),
          field: "title",
          value: "A",
          base: none,
        },
      ],
      [],
    ),
  );
  expect(it.outbox().map((command) => command.id)).toEqual([id as CommandId]);
  it.decide({ result: "applied", number: 1 as ChangeNumber });
  expect(it.route()).toBe("askUpload");
});
