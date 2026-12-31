import { describe, expect, test } from "vitest";
import { Killed, type TestDriver, testDriver } from "../../test/driver.ts";
import { next } from "../../test/migrations/next.ts";
import {
  commandId,
  copy,
  edit,
  epochs,
  group,
  known,
  library,
  record,
  type State,
  send,
  states,
  step,
} from "../../test/rows.ts";
import { type Db, openDb, type Tx } from "./db.ts";
import { bytes, type CopyId, type LocalLibrary, rankOf, type Seq } from "./ids.ts";
import { migrate, NewerSchema, steps, VERSION } from "./schema.ts";

interface Home {
  readonly db: Db;
  readonly home: LocalLibrary;
}

function opened(): Home {
  const db = openDb(testDriver(), () => {});
  const home = db.change((tx) => {
    rankOf(tx, epochs[0]);
    return library(tx);
  }).value;
  return { db, home };
}

type Work = (tx: Tx, home: LocalLibrary) => unknown;

function tried(work: Work): string {
  const { db, home } = opened();
  try {
    db.change((tx) => {
      work(tx, home);
    });
    return "accepted";
  } catch (failure) {
    return String(failure);
  }
}

const id = (n: number) => bytes(commandId(n));

describe("the steps of an edit", () => {
  const from: Record<string, { reach: (tx: Tx, seq: Seq) => void; to: readonly State[] }> = {
    "waiting, not sent": {
      reach: () => {},
      to: ["aside", "applied", "expired", "refused", "replaced"],
    },
    "waiting, sent": { reach: send, to: ["aside", "applied", "expired", "refused"] },
    "waiting for an early time": {
      reach: (tx, seq) => tx.run("update edit set sent = 1, due = 9000 where seq = ?", seq),
      to: ["aside", "applied", "expired", "refused"],
    },
    aside: {
      reach: (tx, seq) => step(tx, seq, "aside"),
      to: ["applied", "expired", "refused", "dismissed"],
    },
    expired: {
      reach: (tx, seq) => step(tx, seq, "expired"),
      to: ["applied", "refused", "dismissed"],
    },
    refused: { reach: (tx, seq) => step(tx, seq, "refused"), to: ["dismissed"] },
    applied: { reach: (tx, seq) => step(tx, seq, "applied"), to: [] },
    replaced: { reach: (tx, seq) => step(tx, seq, "replaced"), to: [] },
    dismissed: {
      reach: (tx, seq) => {
        step(tx, seq, "refused");
        step(tx, seq, "dismissed");
      },
      to: [],
    },
  };

  test.each(Object.entries(from))("%s", (name, { reach, to }) => {
    const self = name.split(/[ ,]/)[0];
    const accepted = states.filter((state) => {
      if (state === self) {
        return false;
      }
      const said = tried((tx, home) => {
        const seq = edit(tx, home, 1);
        reach(tx, seq);
        step(tx, seq, state);
      });
      if (said !== "accepted") {
        expect(said).toMatch(/no such step of an edit|an edit does not change/);
      }
      return said === "accepted";
    });
    expect(accepted).toEqual(to);
  });

  const held = (tx: Tx, seq: Seq, command = "{}") =>
    tx.run(
      "insert into held(edit, rank, time, command, writes, names, version) values(?, 1, 1000, ?, '[]', '[]', zeroblob(16))",
      seq,
      command,
    );

  test.each([
    ["waits", "state = 'waiting'"],
    ["goes aside", "state = 'aside', cause = 'behind'"],
  ])("an applied edit %s again only while the device holds it", (_, to) => {
    const again =
      (isHeld: boolean): Work =>
      (tx, home) => {
        const seq = edit(tx, home, 1);
        step(tx, seq, "applied");
        if (isHeld) {
          held(tx, seq);
        }
        tx.run(
          `update edit set ${to}, sent = 1, again = 1, epoch = null, number = null, version = null where seq = ?`,
          seq,
        );
      };
    expect(tried(again(true))).toBe("accepted");
    expect(tried(again(false))).toContain("no such step");
  });

  test("an applied edit gets back only the text that the device holds", () => {
    const back =
      (text: string): Work =>
      (tx, home) => {
        const seq = edit(tx, home, 1);
        step(tx, seq, "applied");
        held(tx, seq, '{"x":1}');
        tx.run("update edit set command = null where seq = ?", seq);
        tx.run("update edit set command = ? where seq = ?", text, seq);
      };
    expect(tried(back('{"x":1}'))).toBe("accepted");
    expect(tried(back('{"x":2}'))).toContain("an edit does not change");
  });

  test("a waiting edit is dismissed only in a lost library", () => {
    const dismissed =
      (state: string): Work =>
      (tx, home) => {
        const seq = edit(tx, home, 1);
        send(tx, seq);
        tx.run("update library set state = ?", state);
        step(tx, seq, "dismissed");
      };
    expect(tried(dismissed("lost"))).toBe("accepted");
    for (const state of ["open", "hidden", "halted"]) {
      expect(tried(dismissed(state))).toContain("no such step");
    }
  });
});

const accepted: [string, Work][] = [
  [
    "two waiting edits of two cells",
    (tx, home) => [edit(tx, home, 1), edit(tx, home, 2, { cell: "date" })],
  ],
  [
    "two unsent edits of one cell on two bases, as before and after a rename",
    (tx, home) => {
      edit(tx, home, 1);
      tx.run(
        "insert into edit(id, library, time, command, record, cell, base, state) values(?, ?, 1000, '{}', ?, 'title', ?, 'waiting')",
        ...[bytes(commandId(2)), home, record(tx, home), bytes(commandId(1))],
      );
    },
  ],
  [
    "an edit behind a sent one of its cell",
    (tx, home) => {
      send(tx, edit(tx, home, 1));
      edit(tx, home, 2);
    },
  ],
  [
    "an edit in place of an unsent one",
    (tx, home) => {
      const seq = edit(tx, home, 1);
      tx.run(
        "update edit set state = 'replaced', command = null, successor = ? where seq = ?",
        id(2),
        seq,
      );
      tx.run("delete from write where edit = ?", seq);
      edit(tx, home, 2);
    },
  ],
  [
    "two creations of two records",
    (tx, home) => {
      edit(tx, home, 1, { cell: null });
      edit(tx, home, 2, { cell: null, at: record(tx, home, 2) });
    },
  ],
  [
    "a creation and a purge of one record, both unsent",
    (tx, home) => [edit(tx, home, 1, { cell: null }), edit(tx, home, 2, { cell: null })],
  ],
  ["an edit refused by the device", (tx, home) => begin(tx, home, "refused", "device")],
  ["an edit behind one put aside", (tx, home) => begin(tx, home, "aside", "behind")],
  [
    "an edit behind, tried alone and put aside",
    (tx, home) => {
      begin(tx, home, "aside", "behind");
      tx.run("update edit set sent = 1, cause = '413', due = 5000, tries = 1");
    },
  ],
  [
    "a proof without a number, and the number later",
    (tx, home) => {
      const seq = edit(tx, home, 1);
      tx.run("update edit set state = 'applied', epoch = 1, version = id where seq = ?", seq);
      tx.run("update edit set number = 12 where seq = ?", seq);
    },
  ],
  [
    "an equal value, with the version of the cell",
    (tx, home) =>
      tx.run(
        "update edit set state = 'applied', epoch = 1, number = 12, version = ? where seq = ?",
        id(9),
        edit(tx, home, 1),
      ),
  ],
  [
    "an applied edit without its text",
    (tx, home) => {
      const seq = edit(tx, home, 1);
      step(tx, seq, "applied");
      tx.run("update edit set command = null where seq = ?", seq);
      tx.run("delete from write where edit = ?", seq);
    },
  ],
  ...["conflict", "gone", "denied", "file_missing", "invalid:value"].map(
    (cause): [string, Work] => [
      `the cause ${cause}`,
      (tx, home) =>
        tx.run(
          "update edit set state = 'refused', cause = ? where seq = ?",
          cause,
          edit(tx, home, 1),
        ),
    ],
  ),
  [
    "an edit that needs an earlier one",
    (tx, home) => {
      const first = edit(tx, home, 1);
      tx.run("insert into need values(?, ?)", edit(tx, home, 2, { cell: "date" }), first);
    },
  ],
  ["a cell of a kind that this build does not know", (tx, home) => record(tx, home, 1, "review")],
  [
    "a second copy of one epoch, and one of a later epoch",
    (tx, home) => [copy(tx, home), copy(tx, home), copy(tx, home, epochs[1])],
  ],
  ["a copy that is shown at its goal", (tx, home) => show(tx, home, complete(tx, home))],
  [
    "a copy whose lists were made at the end",
    (tx, home) => {
      const bulk = copy(tx, home, epochs[0], 1);
      tx.run("update copy set cursor = 7, goal = 7 where id = ?", bulk);
      tx.run("update copy set bulk = 0 where id = ?", bulk);
      show(tx, home, bulk);
    },
  ],
  [
    "an empty library",
    (tx, home) => {
      const empty = copy(tx, home);
      tx.run("update copy set goal = 0 where id = ?", empty);
      show(tx, home, empty);
    },
  ],
  [
    "a lost library that shows nothing",
    (tx, home) => {
      show(tx, home, complete(tx, home));
      tx.run("update library set state = 'lost', shown = null");
    },
  ],
  [
    "an upload through all its states",
    (tx, home) => {
      choose(tx, home);
      edit(tx, home, 1, { cell: "file" });
      const command = "state = 'commanded', ticket = null, cause = null, edit = ?, first = 1";
      tx.run("update upload set state = 'posting', ticket = zeroblob(16)");
      tx.run(`update upload set ${command}`, id(1));
      tx.run("update upload set state = 'waiting', edit = null, cause = '403', tries = 3, due = 9");
      tx.run(`update upload set ${command}`, id(1));
      tx.run("update upload set state = 'text'");
      over(tx);
      tx.run("delete from file");
    },
  ],
  [
    "an upload that stopped and was dismissed",
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'stopped', cause = 'denied'");
      over(tx);
    },
  ],
  [
    "another file while the command of the first waits",
    (tx, home) => {
      choose(tx, home);
      edit(tx, home, 1, { cell: "file" });
      tx.run("update upload set state = 'commanded', edit = ?, first = 1", id(1));
      choose(tx, home, 2);
    },
  ],
];

const refused: [string, RegExp, Work][] = [
  [
    "an edit that begins as sent",
    /begins on this device/,
    (tx, home) => begin(tx, home, "waiting", null, 1),
  ],
  [
    "an edit that begins as expired",
    /begins on this device/,
    (tx, home) => begin(tx, home, "expired", null),
  ],
  [
    "an edit that begins with a refusal of the server",
    /begins on this device/,
    (tx, home) => begin(tx, home, "refused", "denied"),
  ],
  [
    "an edit that begins aside with a status",
    /begins on this device/,
    (tx, home) => begin(tx, home, "aside", "500", 0, 5),
  ],
  [
    "an edit of a record in another library",
    /have one library/,
    (tx, home) => edit(tx, home, 1, { at: record(tx, group(tx)) }),
  ],
  [
    "an edit after the order to delete",
    /being deleted/,
    (tx, home) => {
      tx.run("insert into meta values('erase', 1)");
      edit(tx, home, 1);
    },
  ],
  [
    "a file after the order to delete",
    /being deleted/,
    (tx, home) => {
      tx.run("insert into meta values('erase', 1)");
      choose(tx, home);
    },
  ],
  [
    "two edits with one id",
    /UNIQUE.*edit\.id/,
    (tx, home) => [edit(tx, home, 1), edit(tx, home, 1, { cell: "date" })],
  ],
  [
    "two unsent edits of one cell on one base",
    /UNIQUE.*edit_unsent/,
    (tx, home) => [edit(tx, home, 1), edit(tx, home, 2)],
  ],
  ...(
    [
      "id = zeroblob(16)",
      "library = 2",
      "time = 5",
      "record = 9",
      "cell = 'date'",
      "second = 'tag:a'",
      "base = zeroblob(16)",
      "seq = 9",
      "names = '[1]'",
    ] as const
  ).map((change): [string, RegExp, Work] => [
    `another ${change.split(" ")[0]} of an edit`,
    /an edit does not change/,
    (tx, home) => tx.run(`update edit set ${change} where seq = ?`, edit(tx, home, 1)),
  ]),
  [
    "another text of an edit",
    /an edit does not change/,
    (tx, home) => tx.run("update edit set command = '{\"x\":1}' where seq = ?", edit(tx, home, 1)),
  ],
  [
    "another value of an edit",
    /an edit does not change/,
    (tx, home) => tx.run("update write set value = '1' where edit = ?", edit(tx, home, 1)),
  ],
  [
    "a lost value of an open edit",
    /keeps its text/,
    (tx, home) => tx.run("delete from write where edit = ?", edit(tx, home, 1)),
  ],
  ...(["waiting", "aside", "expired", "refused"] as const).map((state): [string, RegExp, Work] => [
    `an edit that is ${state} and lost its text`,
    /CHECK/,
    (tx, home) => {
      const seq = edit(tx, home, 1);
      if (state !== "waiting") {
        step(tx, seq, state);
      }
      tx.run("update edit set command = null where seq = ?", seq);
    },
  ]),
  [
    "a replaced edit with its text",
    /CHECK/,
    (tx, home) =>
      tx.run("update edit set state = 'replaced', successor = id where seq = ?", edit(tx, home, 1)),
  ],
  [
    "a dismissed edit with its text",
    /CHECK/,
    (tx, home) => {
      const seq = edit(tx, home, 1);
      step(tx, seq, "refused");
      tx.run("update edit set state = 'dismissed' where seq = ?", seq);
    },
  ],
  [
    "a deleted edit",
    /stays known/,
    (tx, home) => {
      const seq = edit(tx, home, 1);
      step(tx, seq, "replaced");
      tx.run("delete from write where edit = ?", seq);
      tx.run("delete from edit where seq = ?", seq);
    },
  ],
  [
    "a sent edit that is unsent again",
    /stays sent/,
    (tx, home) => {
      const seq = edit(tx, home, 1);
      send(tx, seq);
      tx.run("update edit set sent = 0 where seq = ?", seq);
    },
  ],
  [
    "a replaced edit without a successor",
    /CHECK/,
    (tx, home) =>
      tx.run("update edit set state = 'replaced', command = null where seq = ?", edit(tx, home, 1)),
  ],
  [
    "a successor that does not exist",
    /FOREIGN KEY/,
    (tx, home) =>
      tx.run(
        "update edit set state = 'replaced', command = null, successor = ? where seq = ?",
        id(2),
        edit(tx, home, 1),
      ),
  ],
  [
    "a successor of an edit that was not replaced",
    /CHECK/,
    (tx, home) => tx.run("update edit set successor = id where seq = ?", edit(tx, home, 1)),
  ],
  [
    "an applied edit without its epoch",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'applied'"),
  ],
  [
    "an applied edit without its version",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'applied', epoch = 1, number = 7"),
  ],
  [
    "an equal value without its number",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'applied', epoch = 1, version = zeroblob(16)"),
  ],
  [
    "a number 0",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'applied', epoch = 1, version = id, number = 0"),
  ],
  ["a number of a waiting edit", /CHECK/, (tx, home) => change(tx, home, "number = 7")],
  [
    "an epoch of a waiting edit",
    /CHECK/,
    (tx, home) => change(tx, home, "epoch = 1, version = id"),
  ],
  [
    "an epoch that is not known",
    /FOREIGN KEY/,
    (tx, home) => change(tx, home, "state = 'applied', epoch = 5, number = 7, version = id"),
  ],
  ...(["epoch = 1", "number = 8", "number = null", "version = zeroblob(16)"] as const).map(
    (result): [string, RegExp, Work] => [
      `another result, ${result}`,
      /a result does not change/,
      (tx, home) => {
        rankOf(tx, epochs[1]);
        const seq = edit(tx, home, 1);
        step(tx, seq, "applied");
        tx.run(`update edit set ${result} where seq = ?`, seq);
      },
    ],
  ),
  ["a refusal without a cause", /CHECK/, (tx, home) => change(tx, home, "state = 'refused'")],
  [
    "a refusal with an unknown cause",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'refused', cause = 'late'"),
  ],
  [
    "an invalid edit without its rule",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'refused', cause = 'invalid:'"),
  ],
  [
    "an edit put aside without a cause",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'aside', due = 5"),
  ],
  [
    "an edit put aside for a refusal",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'aside', cause = 'gone', due = 5"),
  ],
  [
    "an edit put aside without its next time",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'aside', cause = '500'"),
  ],
  [
    "a time for an edit behind another",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'aside', cause = 'behind', due = 5"),
  ],
  ["a cause of a waiting edit", /CHECK/, (tx, home) => change(tx, home, "cause = '500'")],
  ["a time for an edit that was not sent", /CHECK/, (tx, home) => change(tx, home, "due = 5")],
  [
    "a time for an expired edit",
    /CHECK/,
    (tx, home) => change(tx, home, "state = 'expired', due = 5"),
  ],
  ["an unknown state", /begins on this device/, (tx, home) => begin(tx, home, "sent", null)],
  ["a step to an unknown state", /no such step/, (tx, home) => change(tx, home, "state = 'sent'")],
  [
    "an edit that needs itself",
    /CHECK/,
    (tx, home) => {
      const seq = edit(tx, home, 1);
      tx.run("insert into need values(?, ?)", seq, seq);
    },
  ],
  [
    "a need of an edit that does not exist",
    /FOREIGN KEY/,
    (tx, home) => tx.run("insert into need values(?, 0)", edit(tx, home, 1)),
  ],
  [
    "a value of an edit that does not exist",
    /FOREIGN KEY/,
    (tx, home) => tx.run("insert into write values(9, ?, 'title', '1')", record(tx, home)),
  ],
  [
    "an id as text",
    /cannot store TEXT/,
    (tx) => tx.run("insert into epoch(uid) values('0123456789abcdef')"),
  ],
  ["an id of another length", /CHECK/, (tx) => tx.run("insert into epoch(uid) values(x'00')")],
  [
    "one record twice",
    /UNIQUE/,
    (tx, home) =>
      [1, 2].map(() => tx.run("insert into record(library, uid) values(?, zeroblob(16))", home)),
  ],
  ["one library twice", /UNIQUE/, (tx) => library(tx)],
  ["a group without its id", /CHECK/, (tx) => tx.run("update library set kind = 'group'")],
  ["an unknown role in a library", /CHECK/, (tx) => tx.run("update library set role = 'guest'")],
  ["an unknown state of a library", /CHECK/, (tx) => tx.run("update library set state = 'gone'")],
  [
    "a lost library that is shown",
    /CHECK/,
    (tx, home) => {
      show(tx, home, complete(tx, home));
      tx.run("update library set state = 'lost'");
    },
  ],
  [
    "a copy that is shown before its first page",
    /once it is complete/,
    (tx, home) => show(tx, home, copy(tx, home)),
  ],
  [
    "a copy that is shown below its goal",
    /once it is complete/,
    (tx, home) => {
      const half = copy(tx, home);
      tx.run("update copy set cursor = 6, goal = 7 where id = ?", half);
      show(tx, home, half);
    },
  ],
  [
    "a copy that is shown before its lists are made",
    /once it is complete/,
    (tx, home) => {
      const bulk = copy(tx, home, epochs[0], 1);
      tx.run("update copy set cursor = 7, goal = 7 where id = ?", bulk);
      show(tx, home, bulk);
    },
  ],
  [
    "a copy that another library shows",
    /once it is complete/,
    (tx, home) => show(tx, group(tx), complete(tx, home)),
  ],
  [
    "a copy that is deleted while it is shown",
    /FOREIGN KEY/,
    (tx, home) => {
      show(tx, home, complete(tx, home));
      tx.run("delete from copy");
    },
  ],
  [
    "a copy of an old epoch",
    /does not return/,
    (tx, home) => [copy(tx, home, epochs[1]), copy(tx, home, epochs[0])],
  ],
  ...(["library = 2", "epoch = 2", "id = 9", "reads = 9"] as const).map(
    (change): [string, RegExp, Work] => [
      `another ${change.split(" ")[0]} of a copy`,
      /keeps its epoch/,
      (tx, home) => {
        group(tx);
        rankOf(tx, epochs[1]);
        copy(tx, home);
        tx.run(`update copy set ${change}`);
      },
    ],
  ),
  [
    "a cursor that goes back",
    /does not go back/,
    (tx, home) => {
      complete(tx, home);
      tx.run("update copy set cursor = cursor - 1");
    },
  ],
  [
    "a cursor without a goal",
    /CHECK/,
    (tx, home) => {
      copy(tx, home);
      tx.run("update copy set cursor = 5");
    },
  ],
  [
    "two waiting files of one attachment",
    /UNIQUE/,
    (tx, home) => [choose(tx, home), choose(tx, home, 2)],
  ],
  [
    "a file that an upload still needs",
    /FOREIGN KEY/,
    (tx, home) => {
      choose(tx, home);
      tx.run("delete from file");
    },
  ],
  [
    "a file that an attachment still uses",
    /FOREIGN KEY/,
    (tx, home) => {
      tx.run("insert into file values(zeroblob(32), 1)");
      tx.run("insert into file_use values(?, ?, zeroblob(32), 1, 1)", home, record(tx, home));
      tx.run("delete from file");
    },
  ],
  ["a file without bytes", /CHECK/, (tx) => tx.run("insert into file values(zeroblob(32), 0)")],
  [
    "a digest of another length",
    /CHECK/,
    (tx) => tx.run("insert into file values(zeroblob(16), 1)"),
  ],
  [
    "an upload that posts without its ticket",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'posting'");
    },
  ],
  [
    "an upload that waits for a command it does not name",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'commanded', first = 1");
    },
  ],
  [
    "an upload whose first command has no time",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      edit(tx, home, 1, { cell: "file" });
      tx.run("update upload set state = 'commanded', edit = ?", id(1));
    },
  ],
  [
    "an upload that is over and names its file",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'over'");
    },
  ],
  [
    "an upload that waits and names no file",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set sha256 = null");
    },
  ],
  [
    "a cause of an upload whose command has one",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      edit(tx, home, 1, { cell: "file" });
      tx.run("update upload set state = 'commanded', edit = ?, first = 1, cause = '403'", id(1));
    },
  ],
  [
    "one call that chooses two files",
    /UNIQUE/,
    (tx, home) => {
      choose(tx, home);
      over(tx);
      choose(tx, home, 2, 1);
    },
  ],
  ...[
    "base = zeroblob(16)",
    "attachment = 9",
    "sha256 = (select max(sha256) from file)",
    "kept = 1",
  ].map((assignment): [string, RegExp, Work] => [
    `another choice in the same upload: ${assignment}`,
    /does not change/,
    (tx, home) => {
      choose(tx, home);
      tx.run("insert into file values(?, 1)", new Uint8Array(32).fill(9));
      tx.run(`update upload set ${assignment}`);
    },
  ]),
  [
    "an upload that is over and goes on",
    /no such step/,
    (tx, home) => {
      choose(tx, home);
      over(tx);
      tx.run("update upload set state = 'stopped', cause = 'denied'");
    },
  ],
  [
    "an upload that stopped and goes on by itself",
    /no such step/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'stopped', cause = 'denied'");
      tx.run("update upload set state = 'waiting', cause = null");
    },
  ],
  [
    "the deletion of an upload",
    /stays known/,
    (tx, home) => {
      choose(tx, home);
      over(tx);
      tx.run("delete from upload");
    },
  ],
  [
    "an upload that stopped without a cause",
    /CHECK/,
    (tx, home) => {
      choose(tx, home);
      tx.run("update upload set state = 'stopped'");
    },
  ],
];

test.each(accepted)("the schema accepts %s", (_, work) => {
  expect(tried(work)).toBe("accepted");
});

test.each(refused)("the schema refuses %s", (_, message, work) => {
  expect(tried(work)).toMatch(message);
});

test("the id of a deleted copy is not used again", () => {
  const { db, home } = opened();
  const first = db.change((tx) => copy(tx, home)).value;
  db.change((tx) => tx.run("delete from copy"));
  expect(db.change((tx) => copy(tx, home)).value).toBeGreaterThan(first);
});

describe("a migration", () => {
  test("runs once, and keeps what is there", () => {
    const driver = testDriver();
    const first = openDb(driver, () => {});
    first.change((tx) => edit(tx, library(tx), 1));
    const again = openDb(driver.reopen(), () => {});
    expect(again.look((look) => look.one("select count(*) as edits from edit"))).toEqual({
      edits: 1,
    });
  });

  test("writes nothing when the schema is there", () => {
    const driver = testDriver();
    migrate(driver);
    driver.exec("pragma query_only = on");
    expect(() => migrate(driver)).not.toThrow();
  });

  test("refuses a newer schema and changes nothing", () => {
    const driver = testDriver();
    driver.exec(`pragma user_version = ${VERSION + 1}`);
    expect(() => migrate(driver)).toThrow(NewerSchema);
    expect(driver.transacting()).toBe(false);
    expect(driver.prepare("select count(*) as tables from sqlite_schema").all([])).toEqual([
      { tables: 0 },
    ]);
  });

  const everything = (driver: TestDriver) =>
    JSON.stringify([
      driver.prepare("pragma user_version").all([]),
      driver.prepare("select type, name, sql from sqlite_schema order by name").all([]),
      ["edit", "write", "need", "library", "record"].map((name) => {
        const { found } = known(
          driver
            .prepare("select count(*) as found from sqlite_schema where name = ?")
            .all([name])[0],
        );
        return found === 0 ? null : driver.prepare(`select * from ${name}`).all([]);
      }),
    ]);

  const filled = () => {
    const driver = testDriver();
    openDb(driver, () => {}).change((tx) => {
      const home = library(tx);
      const [first, second] = [edit(tx, home, 1), edit(tx, home, 2, { cell: "date" })];
      tx.run("insert into need values(?, ?)", second, first);
      step(tx, first, "refused");
    });
    return driver;
  };

  test.each([
    ["the first schema", testDriver, steps],
    ["the next schema", filled, [...steps, next]],
    ["two schemas at once", testDriver, [...steps, next]],
  ])("leaves all of %s or none of it after a kill at any statement", (_, from, to) => {
    const before = everything(from());
    const migrated = from();
    migrate(migrated, to);
    const after = everything(migrated);
    const left: string[] = [];
    for (let isKilled = true; isKilled; ) {
      const driver = from();
      driver.killAfter(left.length);
      isKilled = false;
      try {
        migrate(driver, to);
      } catch (failure) {
        expect(failure).toBeInstanceOf(Killed);
        isKilled = true;
      }
      const found = everything(driver.reopen());
      expect([before, after]).toContain(found);
      left.push(found);
    }
    expect(left.length).toBeGreaterThan(20);
    expect(left[0]).toBe(before);
    expect(left.at(-1)).toBe(after);
    expect(before).not.toBe(after);
  });

  test("makes a table again that others refer to, and the keys hold afterwards", () => {
    const driver = filled();
    migrate(driver, [...steps, next]);
    expect(() => driver.exec("insert into write values(99, 1, 'title', '1')")).toThrow(
      /FOREIGN KEY/,
    );
  });

  test("that leaves a row without the one that it names changes nothing", () => {
    const driver = filled();
    const before = everything(driver);
    const wrong = "drop trigger edit_stays; delete from edit where seq = 1;";
    expect(() => migrate(driver, [...steps, wrong])).toThrow("refers to nothing");
    expect(everything(driver)).toBe(before);
  });
});

function begin(
  tx: Tx,
  home: LocalLibrary,
  state: string,
  cause: string | null,
  sent = 0,
  due: number | null = null,
) {
  tx.run(
    "insert into edit(id, library, time, command, record, cell, state, cause, sent, due) values(?, ?, 1, '{}', ?, 'title', ?, ?, ?, ?)",
    id(1),
    home,
    record(tx, home),
    state,
    cause,
    sent,
    due,
  );
}

function change(tx: Tx, home: LocalLibrary, assignments: string) {
  tx.run(`update edit set ${assignments} where seq = ?`, edit(tx, home, 1));
}

function complete(tx: Tx, home: LocalLibrary): CopyId {
  const made = copy(tx, home);
  tx.run("update copy set cursor = 7, goal = 7 where id = ?", made);
  return made;
}

function show(tx: Tx, home: LocalLibrary, shown: CopyId) {
  tx.run("update library set shown = ? where id = ?", shown, home);
}

function over(tx: Tx) {
  tx.run("update upload set state = 'over', sha256 = null, edit = null, cause = null");
}

function choose(tx: Tx, home: LocalLibrary, n = 1, uid = n) {
  const sha256 = new Uint8Array(32).fill(n);
  tx.run("insert into file values(?, 1)", sha256);
  tx.run(
    "insert into upload(uid, library, attachment, sha256, filename, content_type, state) values(?, ?, ?, ?, 'a.pdf', 'application/pdf', 'waiting')",
    id(uid),
    home,
    record(tx, home),
    sha256,
  );
}
