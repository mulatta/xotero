import { describe, expect, test } from "vitest";
import { testDriver } from "../../test/driver.ts";
import {
  commandId,
  copy,
  edit,
  known,
  library,
  record,
  recordId,
  send,
  type State,
  states,
  step,
} from "../../test/rows.ts";
import type { AccessToken, RefreshToken, Sha256 } from "../api/generated.ts";
import type { Base, Drafted } from "./command.ts";
import { type Db, openDb } from "./db.ts";
import type { StoredBytes } from "./file.ts";
import { bytes, type LocalLibrary, type LocalUpload, type Seq } from "./ids.ts";
import { add, dismiss } from "./log.ts";
import {
  after401,
  earlier,
  going,
  keepSession,
  type Losses,
  leave,
  losses,
  noOrder,
  type Session,
  session,
  takePlace,
  unasked,
} from "./session.ts";
import type { DeviceMs } from "./time.ts";
import { choose } from "./upload.ts";

const live: Session = {
  state: "live",
  access: `xoa${"0".repeat(64)}` as AccessToken,
  refresh: `xor${"0".repeat(64)}` as RefreshToken,
  until: 1000 as DeviceMs,
};
const ended: Session = { state: "ended", refresh: live.refresh };

test("the last session is kept across a new owner", () => {
  const driver = testDriver();
  const db = openDb(driver, () => {});
  expect(db.look(session)).toEqual({ state: "none" });
  expect(db.change((tx) => keepSession(tx, live)).notice.state).toBe(true);
  expect(openDb(driver.reopen(), () => {}).look(session)).toEqual(live);
});

test("a new session takes the place of the old one", () => {
  const db = openDb(testDriver(), () => {});
  db.change((tx) => keepSession(tx, live));
  db.change((tx) => keepSession(tx, ended));
  expect(db.look(session)).toEqual(ended);
});

test("a session whose place a login took is asked until a later login finds it ended", () => {
  const db = openDb(testDriver(), () => {});
  const login = (n: number) => {
    const refresh = `xor${String(n).repeat(64)}` as RefreshToken;
    db.change((tx) => takePlace(tx, { ...live, refresh }));
    return refresh;
  };
  const one = login(1);
  expect(db.look(earlier)).toEqual([]);
  const two = login(2);
  expect(db.look(earlier)).toEqual([{ refresh: one, state: "unheard" }]);
  db.change((tx) => noOrder(tx, one));
  db.change((tx) => noOrder(tx, one));
  expect(db.look(earlier)).toEqual([{ refresh: one, state: "ended" }]);
  const three = login(3);
  expect(db.look(earlier)).toEqual([
    { refresh: one, state: "last" },
    { refresh: two, state: "unheard" },
  ]);
  login(4);
  db.change((tx) => noOrder(tx, one));
  expect(db.look(earlier)).toEqual([
    { refresh: two, state: "unheard" },
    { refresh: three, state: "unheard" },
  ]);
});

test.each([
  ["an order to delete", { code: "delete_copy" }, live, "erase"],
  ["an order to delete after the end", { code: "delete_copy" }, ended, "erase"],
  ["a live session", null, live, "refresh"],
  ["an ended session", null, ended, "login"],
  ["no session", null, { state: "none" }, "login"],
] as const)("a 401 with %s", (_, problem, kept, signal) => {
  expect(after401(problem, kept)).toBe(signal);
});

function device() {
  const db = openDb(testDriver(), () => {});
  const home = db.change((tx) => {
    const home = library(tx);
    copy(tx, home);
    return home;
  }).value;
  return { db, home };
}

const choice = (n: number) => commandId(500 + n) as string;

const save = (db: Db, home: LocalLibrary, n: number) =>
  db.change((tx) => edit(tx, home, n, { at: record(tx, home, n) })).value;

function attach(db: Db, home: LocalLibrary, n: number): LocalUpload {
  const file = { sha256: n.toString(16).padStart(64, "0") as Sha256, size: 9 } as StoredBytes;
  return db.change((tx) => {
    choose(tx, {
      id: choice(n),
      library: home,
      attachment: recordId(100 + n),
      base: { version: null } as Base,
      file,
      filename: "paper.pdf",
      contentType: "application/pdf",
      kept: 1000 as DeviceMs,
    });
    return known(tx.one<{ id: LocalUpload }>("select max(id) as id from upload")).id;
  }).value;
}

const commanded = (db: Db, upload: LocalUpload, n: number, state = "commanded") =>
  db.change((tx) =>
    tx.run(
      "update upload set state = ?, edit = ?, first = 1 where id = ?",
      state,
      bytes(commandId(n)),
      upload,
    ),
  );

const nothing: Losses = { edits: [], files: [] };

describe("a sign-out loses", () => {
  test.each(states)("an edit that is %s only if the server has not taken it", (state: State) => {
    const { db, home } = device();
    const seq = save(db, home, 1);
    if (state !== "waiting") {
      db.change((tx) => step(tx, seq, state === "dismissed" ? "refused" : state));
    }
    if (state === "dismissed") {
      db.change((tx) => dismiss(tx, [commandId(1)]));
    }
    const isLost = ["waiting", "aside", "expired", "refused"].includes(state);
    expect(db.look(losses)).toEqual({ ...nothing, edits: isLost ? [commandId(1)] : [] });
  });

  test("an edit that was sent and has no answer", () => {
    const { db, home } = device();
    const seq = save(db, home, 1);
    db.change((tx) => send(tx, seq));
    expect(db.look(losses).edits).toEqual([commandId(1)]);
  });

  test("one change for the refused texts of a note that were written on one another", () => {
    const { db, home } = device();
    const text = (n: number, base: Base): Drafted => ({
      type: "note.set_text",
      id: commandId(n),
      note: recordId(1),
      text: "A text",
      base,
    });
    db.change((tx) => {
      add(tx, home, [text(1, { version: null } as Base)], []);
      step(tx, known(tx.one<{ seq: Seq }>("select seq from edit")).seq, "refused");
      add(tx, home, [text(2, { version: commandId(1) } as Base)], []);
    });
    expect(db.look(losses).edits).toEqual([commandId(2)]);
  });

  test("the kept texts and files of a library that the account has lost", () => {
    const { db, home } = device();
    save(db, home, 1);
    attach(db, home, 1);
    db.change((tx) => tx.run("update library set state = 'lost'"));
    expect(db.look(losses)).toEqual({ edits: [commandId(1)], files: [choice(1)] });
  });

  test("a file until it is attached, and its command only as this file", () => {
    const { db, home } = device();
    const file = attach(db, home, 1);
    expect(db.look(losses)).toEqual({ ...nothing, files: [choice(1)] });
    const seq = save(db, home, 1);
    commanded(db, file, 1);
    expect(db.look(losses)).toEqual({ ...nothing, files: [choice(1)] });
    db.change((tx) => step(tx, seq, "applied"));
    commanded(db, file, 1, "text");
    expect(db.look(losses)).toEqual(nothing);
  });
});

describe("a file that is still being stored", () => {
  test("is asked about, and once, also when it was stored since", () => {
    const { db, home } = device();
    attach(db, home, 1);
    const storing = [choice(2)];
    const before = db.look(losses);
    const asked = { ...nothing, files: [choice(1), choice(2)] };
    expect(db.look((look) => unasked(look, before, storing))).toEqual(asked);
    expect(db.change((tx) => leave(tx, before, storing)).value).toEqual(asked);
    attach(db, home, 2);
    expect(db.look((look) => losses(look, storing))).toEqual(asked);
    expect(db.change((tx) => leave(tx, asked)).value).toBe("leaving");
  });

  test("does not hold up an order", () => {
    const { db } = device();
    expect(db.change((tx) => leave(tx, "all", [choice(1)])).value).toBe("leaving");
  });
});

describe("a sign-out", () => {
  const isClosed = (db: Db, home: LocalLibrary) => {
    expect(() => save(db, home, 9)).toThrow("the copy is being deleted");
    expect(() => attach(db, home, 9)).toThrow("the copy is being deleted");
  };

  test("that names every loss closes the database for edits and files", () => {
    const { db, home } = device();
    save(db, home, 1);
    attach(db, home, 1);
    const { value, notice } = db.change((tx) => leave(tx, losses(tx)));
    expect(value).toBe("leaving");
    expect(notice.state).toBe(true);
    expect(db.look(going)).toBe("signing out");
    isClosed(db, home);
  });

  test.each([
    ["an edit", (db: Db, home: LocalLibrary) => void save(db, home, 2)],
    ["a file", (db: Db, home: LocalLibrary) => void attach(db, home, 2)],
  ])("asks again about %s that came after the question", (_, more) => {
    const { db, home } = device();
    save(db, home, 1);
    attach(db, home, 1);
    const accepted = db.look(losses);
    more(db, home);
    const now = db.look(losses);
    expect(now).not.toEqual(accepted);
    expect(db.change((tx) => leave(tx, accepted)).value).toEqual(now);
    expect(db.look(going)).toBe(null);
    save(db, home, 3);
    attach(db, home, 3);
  });

  test("does not ask again about an edit that was refused since", () => {
    const { db, home } = device();
    const seq = save(db, home, 1);
    const accepted = db.look(losses);
    db.change((tx) => step(tx, seq, "refused"));
    expect(db.change((tx) => leave(tx, accepted)).value).toBe("leaving");
  });

  test("by order asks nothing", () => {
    const { db, home } = device();
    save(db, home, 1);
    attach(db, home, 1);
    expect(db.change((tx) => leave(tx, "all")).value).toBe("leaving");
    expect(db.look(going)).toBe("deleted by order");
    isClosed(db, home);
  });
});
