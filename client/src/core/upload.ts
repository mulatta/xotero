import {
  type Calls,
  type CommandId,
  type LibraryId,
  limits,
  type RecordId,
  type Sha256,
  type SignedForm,
  type StoredFile,
  type UploadId,
} from "../api/generated.ts";
import type { Base } from "./command.ts";
import type { Bind, Look, Tx } from "./db.ts";
import { type StoredBytes, store, use } from "./file.ts";
import {
  bytes,
  hex,
  type LocalLibrary,
  type LocalRecord,
  type LocalUpload,
  localRecord,
  uuid,
} from "./ids.ts";
import { add, dismiss } from "./log.ts";
import type { ReplyTo } from "./sync.ts";
import { type DeviceMs, mint, type ServerMs } from "./time.ts";

export interface Choice {
  readonly id: string;
  readonly library: LocalLibrary;
  readonly attachment: RecordId;
  readonly base: Base;
  readonly file: StoredBytes;
  readonly filename: string;
  readonly contentType: string;
  readonly kept: DeviceMs | null;
}

interface Of {
  readonly upload: LocalUpload;
  readonly library: LocalLibrary;
}

type UploadRoute = "askUpload" | "finishUpload" | "fileText";

type Ask<R extends UploadRoute> = Of & {
  readonly route: R;
  readonly request: Calls[R]["request"];
};
type Post = Of & {
  readonly route: "bucket";
  readonly form: SignedForm;
  readonly sha256: Sha256;
};
type Read = Of & { readonly route: "readText"; readonly sha256: Sha256 };

export type UploadCall = { [R in UploadRoute]: Ask<R> }[UploadRoute] | Post | Read;

type Failure = Exclude<ReplyTo<UploadRoute>, { kind: "answer" }>;

export type UploadExchange =
  | {
      [R in UploadRoute]: { readonly to: R; readonly call: Ask<R>; readonly reply: ReplyTo<R> };
    }[UploadRoute]
  | {
      readonly to: "bucket";
      readonly call: Post;
      readonly reply: Failure | { readonly kind: "posted" | "no bytes" | "too slow" };
    }
  | {
      readonly to: "readText";
      readonly call: Read;
      readonly reply:
        | { readonly kind: "read"; readonly text: string | null }
        | { readonly kind: "not started" }
        | { readonly kind: "unread" };
    };

export type Held = { readonly upload: LocalUpload } & (
  | { readonly form: SignedForm }
  | { readonly text: string }
);

export interface Heard {
  readonly then: "go on" | "wait" | "ask libraries";
  readonly held: Held | null;
}

interface Row {
  readonly id: LocalUpload;
  readonly library: LocalLibrary;
  readonly attachment: LocalRecord;
  readonly base: Uint8Array | null;
  readonly sha256: Uint8Array;
  readonly filename: string;
  readonly content_type: string;
  readonly kept: DeviceMs | null;
  readonly state: "waiting" | "posting" | "commanded" | "text" | "stopped";
  readonly ticket: Uint8Array | null;
  readonly first: ServerMs | null;
  readonly tries: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHOWN_AFTER = 3;
const READS = 8;
const PDF = "application/pdf";

const goesOn: Heard = { then: "go on", held: null };
const waits: Heard = { then: "wait", held: null };

export const everyUpload = `upload u cross join library l on l.id = u.library left join edit d on d.id = u.edit`;
export const keptUpload = `(u.cause is not null or (l.state = 'lost' and u.state <> 'text')
  or (u.state = 'commanded' and d.state in ('aside', 'expired', 'refused')))`;

function move(tx: Tx, { id, attachment }: Row, assignments: string, ...bind: Bind[]) {
  tx.run(`update upload set ${assignments} where id = ?`, ...bind, id);
  tx.touch(attachment);
  tx.tell();
}

function end(tx: Tx, row: Row): Heard {
  move(
    tx,
    row,
    `state = 'over', sha256 = null, ticket = null, edit = null, cause = null, due = null,
     filename = '', content_type = ''`,
  );
  return goesOn;
}

function stop(tx: Tx, row: Row, cause: string): Heard {
  move(tx, row, "state = 'stopped', ticket = null, due = null, cause = ?", cause);
  return goesOn;
}

const pauseAfter = (tries: number) => (tries === 1 ? 0 : Math.min(HOUR, MINUTE * 2 ** (tries - 2)));

function putOff(tx: Tx, row: Row, cause: string, now: ServerMs): Heard {
  const tries = row.tries + 1;
  move(
    tx,
    row,
    "state = 'waiting', ticket = null, tries = ?, due = ?, cause = ?",
    tries,
    now + pauseAfter(tries),
    tries < SHOWN_AFTER ? null : cause,
  );
  return goesOn;
}

const utf8Bytes = (char: string) => {
  const point = char.codePointAt(0) ?? 0;
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
};

function name(given: string): string {
  const kept: string[] = [];
  let used = 0;
  for (const char of given.toWellFormed().replace(/\p{Cc}/gu, "_")) {
    used += utf8Bytes(char);
    if (used > limits.nameBytes) {
      break;
    }
    kept.push(char);
  }
  return kept.join("") || "file";
}

const type = (given: string) =>
  /^[!-~]+$/.test(given) && given.length <= limits.contentTypeBytes
    ? given
    : "application/octet-stream";

export function isChosen(look: Look, id: string): boolean {
  return look.one("select 1 from upload where uid = ?", bytes(id)) !== undefined;
}

export function chosenFile(look: Look, upload: LocalUpload): StoredFile | null {
  const file = look.one<StoredFile>(
    `select u.content_type, u.filename, lower(hex(u.sha256)) as sha256, f.size
     from upload u cross join file f on f.sha256 = u.sha256 where u.id = ?`,
    upload,
  );
  return file ?? null;
}

export function choose(tx: Tx, choice: Choice): void {
  if (isChosen(tx, choice.id)) {
    return;
  }
  const { library, base, file } = choice;
  const attachment = localRecord(tx, library, choice.attachment, "attachment");
  const before = tx.one<Row>(
    `select * from upload
     where library = ? and attachment = ? and state in ('waiting', 'posting')`,
    library,
    attachment,
  );
  if (before !== undefined) {
    end(tx, before);
  }
  store(tx, file);
  tx.run(
    `insert into upload(uid, library, attachment, base, sha256, filename, content_type, kept, state)
     values(?, ?, ?, ?, ?, ?, ?, ?, 'waiting')`,
    bytes(choice.id),
    library,
    attachment,
    base.version && bytes(base.version),
    bytes(file.sha256),
    name(choice.filename),
    type(choice.contentType),
    choice.kept,
  );
  tx.touch(attachment);
  tx.tell();
}

export function settle(tx: Tx, now: ServerMs): void {
  const ended = tx.all<
    Row & {
      edit: Uint8Array;
      became: string;
      follows: number;
      opened: number;
      size: number;
    }
  >(
    `select u.*, d.state as became, f.size, exists(
         select 1 from upload n where n.library = u.library and n.attachment = u.attachment
           and n.state in ('waiting', 'posting')) as follows,
         exists(select 1 from file_use o where o.library = u.library
           and o.attachment = u.attachment and o.opened > u.kept) as opened
     from upload u cross join edit d on d.id = u.edit cross join file f on f.sha256 = u.sha256
     where u.state <> 'over' and u.state = 'commanded'
       and (d.state in ('applied', 'replaced', 'dismissed') or d.cause = 'file_missing')
     order by u.id`,
  );
  for (const row of ended) {
    if (row.became === "applied" && row.kept !== null && row.opened === 0) {
      const { library, attachment, size, kept: at } = row;
      const file = { sha256: hex(row.sha256), size } as StoredBytes;
      use(tx, { library, attachment, file, pinned: false, at });
    }
    if (row.became === "applied" && row.content_type === PDF) {
      move(tx, row, "state = 'text', tries = 0");
    } else if (row.became !== "refused") {
      end(tx, row);
    } else if (row.follows === 1) {
      dismiss(tx, [uuid(row.edit)]);
      end(tx, row);
    } else {
      dismiss(tx, [uuid(row.edit)]);
      move(tx, row, "edit = null, state = 'waiting'");
      putOff(tx, row, "file_missing", now);
    }
  }
  const late = tx.all<Row>(
    "select * from upload where state in ('waiting', 'posting') and first + ? <= ?",
    limits.validMillis,
    now,
  );
  for (const row of late) {
    stop(tx, row, "file_missing");
  }
}

function baseOf(look: Look, base: Uint8Array | null): CommandId | null {
  const never =
    base &&
    look.one<{ base: Uint8Array | null }>(
      "select base from edit where id = ? and (cause = 'file_missing' or state = 'replaced')",
      base,
    );
  return never ? baseOf(look, never.base) : base && uuid(base);
}

function command(tx: Tx, row: Row, now: ServerMs, random: Uint8Array): Heard {
  const id = mint<CommandId>(now, random);
  const about = tx.one<{ attachment: Uint8Array; size: number }>(
    `select r.uid as attachment, f.size from record r cross join file f
     where r.id = ? and f.sha256 = ?`,
    row.attachment,
    row.sha256,
  );
  if (about === undefined) {
    throw new Error(`the upload ${row.id} has no file`);
  }
  add(
    tx,
    row.library,
    [
      {
        id,
        type: "attachment.set_file",
        attachment: uuid(about.attachment),
        sha256: hex(row.sha256) as Sha256,
        size: about.size,
        filename: row.filename,
        content_type: row.content_type,
        base: { version: baseOf(tx, row.base) } as Base,
      },
    ],
    [],
  );
  move(
    tx,
    row,
    `state = 'commanded', edit = ?, first = coalesce(first, ?), ticket = null, due = null,
     cause = null`,
    bytes(id),
    now,
  );
  settle(tx, now);
  return goesOn;
}

type Next<C> = C | { readonly wait: number | null };

export function nextUpload(
  tx: Tx,
  held: Held | null,
  now: ServerMs,
): Next<Extract<UploadCall, { route: "askUpload" | "finishUpload" | "bucket" }>> {
  settle(tx, now);
  const form = held !== null && "form" in held ? held : null;
  const open = `upload u cross join library l on l.id = u.library and l.state = 'open'
    cross join file f on f.sha256 = u.sha256 where u.state in ('waiting', 'posting')`;
  const row = tx.one<Row & { uid: Uint8Array; size: number }>(
    `select u.*, l.uid, f.size from ${open}
       and (u.due is null or u.due <= ?1 or u.due > ?1 + ${HOUR})
     order by u.id is ?2 desc, coalesce(u.due, 0), u.id limit 1`,
    now,
    form?.upload ?? null,
  );
  if (row === undefined) {
    const later = tx.one<{ wait: number | null }>(
      `select min(u.due) - ? as wait from ${open}`,
      now,
    );
    return { wait: later?.wait ?? null };
  }
  const { id: upload, library, ticket } = row;
  const sha256 = hex(row.sha256) as Sha256;
  const params = { library: uuid<LibraryId>(row.uid) };
  if (ticket === null) {
    const request = { params, body: { sha256, size: row.size } };
    return { route: "askUpload", upload, library, request };
  }
  if (form?.upload === upload) {
    return { route: "bucket", upload, library, form: form.form, sha256 };
  }
  const request = { params: { ...params, upload: uuid<UploadId>(ticket) } };
  return { route: "finishUpload", upload, library, request };
}

export function nextText(
  tx: Tx,
  held: Held | null,
  now: ServerMs,
): Next<Extract<UploadCall, { route: "readText" | "fileText" }>> {
  const lost = tx.all<Row>(
    `select u.* from upload u cross join library l on l.id = u.library and l.state = 'lost'
     where u.state = 'text'`,
  );
  for (const row of lost) {
    end(tx, row);
  }
  const text = held !== null && "text" in held ? held : null;
  const open = `upload u cross join library l on l.id = u.library and l.state = 'open'
    cross join record r on r.id = u.attachment where u.state <> 'over' and u.state = 'text'`;
  const row = tx.one<Row & { uid: Uint8Array; record: Uint8Array }>(
    `select u.*, l.uid, r.uid as record from ${open}
       and (u.due is null or u.due <= ?1 or u.due > ?1 + ${HOUR})
     order by u.id is ?2 desc, u.id limit 1`,
    now,
    text?.upload ?? null,
  );
  if (row === undefined) {
    const later = tx.one<{ wait: number | null }>(
      `select min(u.due) - ? as wait from ${open}`,
      now,
    );
    return { wait: later?.wait ?? null };
  }
  const { id: upload, library } = row;
  const sha256 = hex(row.sha256) as Sha256;
  if (text?.upload === upload) {
    const params = {
      library: uuid<LibraryId>(row.uid),
      attachment: uuid<RecordId>(row.record),
    };
    const request = { params, query: { sha256 }, body: text.text };
    return { route: "fileText", upload, library, request };
  }
  if (row.tries >= READS) {
    end(tx, row);
    return nextText(tx, held, now);
  }
  const tries = row.tries + 1;
  tx.run(
    "update upload set tries = ?, due = ? where id = ?",
    tries,
    now + pauseAfter(tries),
    upload,
  );
  return { route: "readText", upload, library, sha256 };
}

const expected = {
  askUpload: "waiting",
  bucket: "posting",
  finishUpload: "posting",
  readText: "text",
  fileText: "text",
} as const;

const textEnds: readonly number[] = [400, 403, 404, 409, 413, 422];

export function learnUpload(
  tx: Tx,
  exchange: UploadExchange,
  now: ServerMs,
  random: Uint8Array,
): Heard {
  const { upload } = exchange.call;
  const row = tx.one<Row>("select * from upload where id = ?", upload);
  if (row?.state !== expected[exchange.to]) {
    return goesOn;
  }
  switch (exchange.to) {
    case "askUpload": {
      const { reply } = exchange;
      if (reply.kind !== "answer") {
        return refused(tx, row, reply, now);
      }
      if ("present" in reply.answer) {
        return command(tx, row, now, random);
      }
      const { upload: ticket, form } = reply.answer;
      tx.run("update upload set state = 'posting', ticket = ? where id = ?", bytes(ticket), upload);
      return { then: "go on", held: { upload, form } };
    }
    case "bucket": {
      const { reply } = exchange;
      if (reply.kind === "refused" && reply.status < 500) {
        return putOff(tx, row, String(reply.status), now);
      }
      if (reply.kind === "refused") {
        move(tx, row, "state = 'waiting', ticket = null");
      }
      if (reply.kind === "too slow") {
        move(tx, row, "state = 'waiting', ticket = null, due = ?, cause = 'too slow'", now + HOUR);
        return goesOn;
      }
      return reply.kind === "no bytes"
        ? stop(tx, row, "no bytes")
        : reply.kind === "posted"
          ? goesOn
          : takeTurns(tx, row, now);
    }
    case "finishUpload":
      return exchange.reply.kind === "answer"
        ? command(tx, row, now, random)
        : refused(tx, row, exchange.reply, now);
    case "readText": {
      const { reply } = exchange;
      if (reply.kind === "not started") {
        tx.run("update upload set tries = tries - 1, due = null where id = ?", upload);
        return waits;
      }
      if (reply.kind === "unread") {
        return goesOn;
      }
      const { text } = reply;
      if (text === null) {
        return end(tx, row);
      }
      tx.run("update upload set tries = 0, due = null where id = ?", upload);
      return { then: "go on", held: { upload, text } };
    }
    case "fileText": {
      const { reply, call } = exchange;
      const isOver =
        reply.kind === "answer" || (reply.kind === "refused" && textEnds.includes(reply.status));
      return isOver ? end(tx, row) : { then: "wait", held: { upload, text: call.request.body } };
    }
  }
}

function refused(tx: Tx, row: Row, reply: Failure, now: ServerMs): Heard {
  if (reply.kind === "unanswered" || reply.status >= 500) {
    return takeTurns(tx, row, now);
  }
  const { status, problem } = reply;
  if (problem?.code === "denied" || problem?.code === "file_too_large") {
    return stop(tx, row, problem.code);
  }
  return status === 404 && row.state === "waiting"
    ? { then: "ask libraries", held: null }
    : putOff(tx, row, String(status), now);
}

function takeTurns(tx: Tx, { id }: Row, now: ServerMs): Heard {
  tx.run("update upload set due = ? where id = ?", now, id);
  return waits;
}

export function dismissFiles(tx: Tx, uploads: readonly LocalUpload[]): void {
  const kept = tx.all<Row & { edit: Uint8Array | null }>(
    `select u.* from upload u cross join library l on l.id = u.library left join edit d on d.id = u.edit
     where u.id in (select value from json_each(?)) and u.state <> 'over' and ${keptUpload}`,
    JSON.stringify(uploads),
  );
  for (const row of kept) {
    if (row.edit !== null) {
      dismiss(tx, [uuid(row.edit)]);
    }
    end(tx, row);
  }
}

export function unsent(look: Look, of: LocalLibrary | null = null): string[] {
  return look
    .all<{ uid: Uint8Array }>(
      `select uid from upload where state <> 'over' and state <> 'text'
         and library = coalesce(?, library) order by id`,
      of,
    )
    .map(({ uid }) => uuid(uid));
}
