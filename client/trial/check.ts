import type {
  Command,
  CommandId,
  Epoch,
  LibraryId,
  Outcome,
  RecordId,
  Sha256,
} from "../src/api/generated.ts";
import type { Draft } from "../src/core/command.ts";
import type { Driver } from "../src/core/db.ts";
import { uuid } from "../src/core/ids.ts";

export interface Told {
  device: string;
  library: LibraryId;
  id: CommandId;
  fate: "saved" | "refused";
  draft: Draft;
}

export interface Logged {
  what: "write" | "erase" | "outcome" | "text";
  library: LibraryId;
  record: RecordId | null;
  field: string | null;
  value: string | null;
  command: CommandId;
  number: number | null;
  before: CommandId | null;
  version: CommandId | null;
  result: string | null;
}

export interface ServerCell {
  library: LibraryId;
  record: RecordId;
  field: string;
  value: string;
  command: CommandId;
  number: number;
  account: string;
}

export interface Exchanged {
  device: string;
  epoch: Epoch;
  commands: readonly Command[];
  outcomes: readonly Outcome[] | null;
}

export interface EditRow {
  id: CommandId;
  library: LibraryId;
  record: RecordId;
  cell: string | null;
  base: CommandId | null;
  state: string;
  cause: string | null;
  successor: CommandId | null;
  epoch: Epoch | null;
  number: number | null;
  version: CommandId | null;
  command: string | null;
  again: number;
}

export interface CopyCell {
  library: LibraryId;
  record: RecordId;
  name: string;
  value: string | null;
  version: CommandId;
  number: number;
  account: string;
}

export interface EntryRow {
  library: LibraryId;
  record: RecordId;
  kind: string;
  parent: RecordId | null;
  trashed: number;
  type: string | null;
  title: string | null;
  listed: number;
}

export interface UploadRow {
  library: LibraryId;
  attachment: RecordId;
  sha256: Sha256 | null;
  state: string;
  cause: string | null;
  tries: number;
  became: string | null;
}

export interface Chosen {
  device: string;
  attachment: RecordId;
  sha256: Sha256 | null;
  word: string;
}

export interface Dump {
  uploads: UploadRow[];
  files: Sha256[];
  bytes: Sha256[];
  integrity: string;
  schema?: number;
  term: number;
  copies: { library: LibraryId; epoch: Epoch; cursor: number; skew: number }[];
  edits: EditRow[];
  cells: CopyCell[];
  entries: EntryRow[];
  members: { library: LibraryId; name: string; record: RecordId }[];
}

export interface Past {
  epoch: Epoch;
  lost: Logged[];
}

export interface End {
  epoch: Epoch;
  past?: Past;
  heads: { library: LibraryId; head: number }[];
  kinds: { record: RecordId; kind: string }[];
  cells: ServerCell[];
  log: Logged[];
  seeded: CommandId[];
  wire: Exchanged[];
  told: Told[];
  chosen: Chosen[];
  held: { attachment: RecordId; sha256: Sha256 | null; words: string }[];
  settled: CommandId[];
  devices: { device: string; libraries: LibraryId[]; dump: Dump | null }[];
  witness?: CommandId;
}

export interface Fault {
  rule: string;
  about: string;
  detail?: unknown;
}

export function writesOf(draft: Draft | Command): {
  record: RecordId;
  cells: Record<string, unknown>;
} {
  switch (draft.type) {
    case "item.create":
      return { record: draft.item, cells: { purged: false, ...draft.values } };
    case "note.create":
      return {
        record: draft.note,
        cells: { purged: false, parent: draft.parent, ...draft.values },
      };
    case "attachment.create":
      return {
        record: draft.attachment,
        cells: { purged: false, parent: draft.parent, ...draft.values },
      };
    case "attachment.set_file": {
      const { attachment, content_type, filename, sha256, size } = draft;
      return { record: attachment, cells: { file: { content_type, filename, sha256, size } } };
    }
    case "item.set":
      return { record: draft.item, cells: { [draft.field]: draft.value } };
    case "item.tag":
      return { record: draft.item, cells: { [`tag:${draft.tag}`]: draft.present } };
    case "note.set_text":
      return { record: draft.note, cells: { text: draft.text } };
    case "record.trash":
      return { record: draft.record, cells: { trashed: draft.trashed } };
    case "record.purge":
      return { record: draft.record, cells: { purged: true } };
    default:
      throw new Error(`the trial sends no ${draft.type}`);
  }
}

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
const sorted = (cells: Record<string, unknown>) =>
  Object.entries(cells).sort(([one], [other]) => (one < other ? -1 : 1));

function grouped<K, V>(rows: Iterable<V>, key: (row: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) {
      groups.set(key(row), [row]);
    } else {
      group.push(row);
    }
  }
  return groups;
}

const shaOf = ({ value }: { value: string | null }) => JSON.parse(value ?? "{}").sha256 as Sha256;

const heardOfOld = ({ past, devices }: End, command: CommandId, by?: string) =>
  devices.some(
    ({ device, dump }) =>
      (by ?? device) === device &&
      dump?.edits.some(
        ({ id, state, epoch }) => id === command && state === "applied" && epoch === past?.epoch,
      ),
  );

function isFileLost(end: End, { device, attachment, sha256 }: Chosen): boolean {
  const lost = end.past?.lost ?? [];
  return lost.some(
    ({ what, field, record, value, command }) =>
      what === "write" &&
      field === "file" &&
      record === attachment &&
      shaOf({ value }) === sha256 &&
      heardOfOld(end, command, device),
  );
}

function isTextLost(end: End, { record, command, value }: ServerCell): boolean {
  const sha256 = shaOf({ value });
  const isStored = (row: Logged) =>
    row.what === "text" && row.command === command && shaOf(row) === sha256;
  const isUnsent = end.devices.some(({ dump }) =>
    dump?.uploads.some((row) => row.attachment === record && row.state === "text"),
  );
  return (
    (end.past?.lost.some(isStored) ?? false) &&
    !end.log.some(isStored) &&
    !isUnsent &&
    heardOfOld(end, command)
  );
}

// The pool of SQLite logs a file that another worker still holds, and `take` opens it again.
export function isExpected(said: string): boolean {
  return /^[0-9a-f-]{36}: NoModificationAllowedError: /.test(said);
}

export function check(end: End): Fault[] {
  const faults: Fault[] = [];
  const fault = (rule: string, about: string, detail?: unknown) =>
    faults.push({ rule, about, detail });

  const rows = new Map(
    end.devices.flatMap(({ device, dump }) =>
      (dump?.edits ?? []).map((edit) => [edit.id, { ...edit, device }] as const),
    ),
  );
  const told = new Map(end.told.map((tell) => [tell.id, tell]));
  const settled = new Set(end.settled);
  const sent = new Map(
    end.wire.flatMap(({ commands }) => commands.map((command) => [command.id, command] as const)),
  );
  const written = end.log.filter(({ what }) => what === "write");
  const writes = grouped(written, ({ command }) => command);
  const outcomes = grouped(
    end.log.filter(({ what }) => what === "outcome"),
    ({ command }) => command,
  );
  const wrote = ({ command, version }: Logged) => version === command;
  const { past } = end;
  const lostWrites = grouped(
    (past?.lost ?? []).filter(({ what }) => what === "write"),
    ({ command }) => command,
  );
  const lostOutcomes = grouped(
    (past?.lost ?? []).filter(({ what }) => what === "outcome"),
    ({ command }) => command,
  );
  const isLost = ({ id, epoch }: Pick<EditRow, "id" | "epoch">) =>
    past !== undefined && epoch === past.epoch && lostOutcomes.has(id);
  const outcomesOf = (edit: EditRow) =>
    (isLost(edit) || (edit.state !== "applied" && !outcomes.has(edit.id))
      ? lostOutcomes
      : outcomes
    ).get(edit.id);
  const writesBy = (edit: EditRow) => (isLost(edit) ? lostWrites : writes).get(edit.id);
  const cellOf = ({ library, record, field }: Logged | ServerCell) =>
    `${library} ${record} ${field}`;

  function theServer() {
    const numbered = end.log.filter((row) => row.what === "write" || wrote(row));
    const takers = grouped(numbered, ({ library, number }) => `${library} ${number}`);
    for (const { library, head } of end.heads) {
      for (let number = 1; number <= head; number += 1) {
        const commands = new Set(takers.get(`${library} ${number}`)?.map(({ command }) => command));
        if (commands.size !== 1) {
          fault("a number belongs to one command", `${library} ${number}`, [...commands]);
        }
      }
    }
    for (const [command, group] of writes) {
      const [outcome] = outcomes.get(command) ?? [];
      if (outcome?.result !== "applied" || outcome.number !== group[0]?.number) {
        fault("a write has its outcome", command, outcome);
      }
    }
    const last = new Map<string, Logged>();
    for (const row of end.log) {
      if (row.what === "write") {
        last.set(cellOf(row), row);
      } else if (row.what === "erase") {
        last.delete(cellOf(row));
      }
    }
    for (const cell of end.cells) {
      const row = last.get(cellOf(cell));
      if (row?.command !== cell.command || row.value !== cell.value) {
        fault("the log holds every change", cellOf(cell));
      }
      last.delete(cellOf(cell));
    }
    for (const cell of last.keys()) {
      fault("the log holds every change", cell);
    }
  }

  function onceOnly() {
    for (const [command, group] of outcomes) {
      if (group.length > 1) {
        fault("a command is decided once", command, group);
      }
    }
    for (const [command, group] of writes) {
      if (new Set(group.map(({ number }) => number)).size > 1) {
        fault("a command is decided once", command, group);
      }
    }
    const answers = end.wire.flatMap(({ epoch, outcomes }) =>
      (outcomes ?? []).filter(({ id }) => epoch !== past?.epoch || !lostOutcomes.has(id)),
    );
    const final = answers.filter(({ result }) => result !== "early" && result !== "expired");
    for (const [command, group] of grouped(final, ({ id }) => id)) {
      const different = new Set(group.map((outcome) => JSON.stringify(outcome)));
      if (different.size > 1) {
        fault("a command is decided once", command, [...different]);
      }
    }
    for (const { device, epoch } of end.wire) {
      if (epoch !== end.epoch && epoch !== past?.epoch) {
        fault("a request names the epoch", device, epoch);
      }
    }
  }

  // The server stores only the last of the writes that one request makes to a cell.
  const writtenOver = (command: CommandId, field: string | null) =>
    (outcomes.get(command) ?? []).some(wrote) &&
    !writes.get(command)?.some((row) => row.field === field);

  function saw(base: CommandId | null, { field, before }: Pick<Logged, "field" | "before">) {
    let at = base;
    const passed = new Set<CommandId>();
    while (at !== before) {
      if (at === null || passed.has(at)) {
        return false;
      }
      const edit = rows.get(at);
      const isUndone = edit !== undefined && edit.state === "applied" && isLost(edit);
      if (edit?.state !== "replaced" && !writtenOver(at, field) && !isUndone) {
        return false;
      }
      passed.add(at);
      at = baseOf(at);
    }
    return true;
  }

  function baseOf(id: CommandId): CommandId | null {
    const draft = told.get(id)?.draft;
    return draft !== undefined && "base" in draft
      ? draft.base.version
      : (rows.get(id)?.base ?? null);
  }

  function nothingUnseen() {
    const seeded = new Set(end.seeded);
    for (const [command, group] of writes) {
      const edit = rows.get(command);
      if (edit === undefined) {
        if (!seeded.has(command)) {
          fault("a device knows each command it sent", command);
        }
        continue;
      }
      const purge = group.some(({ field, value }) => field === "purged" && value === "true");
      if (purge) {
        const draft = told.get(command)?.draft;
        const erased = end.log.filter(
          ({ what, record }) => what === "erase" && record === group[0]?.record,
        );
        const held = new Map([...erased, ...group].map(({ field, before }) => [field, before]));
        const seen = draft?.type === "record.purge" ? new Map(draft.seen) : null;
        const fields = [...held.keys(), ...(seen?.keys() ?? [])] as string[];
        const right = fields.every((field) =>
          saw(seen?.get(field) ?? null, { field, before: held.get(field) ?? null }),
        );
        if (seen !== null && !right) {
          fault("no write replaces an unseen value", command, { held: [...held], seen: [...seen] });
        }
        continue;
      }
      for (const row of group) {
        if (!saw(edit.cell === null ? null : baseOf(command), row)) {
          fault("no write replaces an unseen value", command, row);
        }
      }
    }
  }

  function everyEdit() {
    for (const edit of rows.values()) {
      const [outcome] = outcomesOf(edit) ?? [];
      const local = edit.state === "replaced" || edit.cause === "device";
      if (local && (outcome !== undefined || sent.has(edit.id))) {
        fault("an edit ended on the device is not sent", edit.id, edit.state);
      }
      if (edit.state === "applied") {
        const right =
          outcome?.result === "applied" &&
          outcome.version === edit.version &&
          (edit.number === null || outcome.number === edit.number) &&
          (edit.epoch === end.epoch || edit.epoch === past?.epoch);
        if (!right) {
          fault("device and server agree on the outcome", edit.id, { edit, outcome });
        }
      } else if (edit.state === "refused" && !local) {
        if (outcome === undefined || outcome.result !== edit.cause?.split(":")[0]) {
          fault("device and server agree on the outcome", edit.id, { edit, outcome });
        }
      } else if (edit.state === "dismissed") {
        if (!settled.has(edit.id) && edit.cause !== "file_missing") {
          fault("only the user dismisses an edit", edit.id);
        }
      } else if (edit.state !== "replaced" && edit.state !== "refused") {
        fault("every edit is decided at the end", edit.id, edit.state);
      }
    }
  }

  function everyLostEdit() {
    const wroteOwn = (id: CommandId) =>
      [...(lostOutcomes.get(id) ?? []), ...(outcomes.get(id) ?? [])].some(wrote);
    for (const edit of rows.values()) {
      const tookPlace = [...rows.values()].some(
        (later) =>
          later.device === edit.device &&
          later.base === edit.id &&
          later.record === edit.record &&
          later.cell !== null &&
          later.cell === edit.cell &&
          wroteOwn(later.id),
      );
      if (edit.state === "applied" && isLost(edit) && !tookPlace && edit.cell !== "file") {
        fault("an applied edit that the backup lost goes again", edit.id, edit);
      }
    }
  }

  function aValueBack() {
    const { witness } = end;
    if (past === undefined) {
      return;
    }
    const isApplied = ({ result }: { result: string | null }) => result === "applied";
    const heard = end.wire.some(
      ({ epoch, outcomes }) =>
        epoch === past.epoch &&
        outcomes?.some(({ id, result }) => id === witness && result === "applied"),
    );
    const lost = witness !== undefined && (lostOutcomes.get(witness) ?? []).some(isApplied);
    const again = witness !== undefined && rows.get(witness)?.again === 1;
    const were = (witness !== undefined && lostWrites.get(witness)) || [];
    const back =
      were.length > 0 &&
      were.every((write) =>
        end.cells.some(
          (cell) =>
            cell.command === witness &&
            cell.library === write.library &&
            cell.record === write.record &&
            cell.field === write.field &&
            cell.value === write.value,
        ),
      );
    if (!heard || !lost || !again || !back) {
      fault("the restore puts back a value that the backup lost", String(witness), {
        heard,
        lost,
        again,
        back,
      });
    }
  }

  function everyText() {
    for (const { device, library, id, fate, draft } of end.told) {
      const edit = rows.get(id);
      const { record, cells } = writesOf(draft);
      if (edit?.device !== device || edit.library !== library || edit.record !== record) {
        fault("no edit is lost", id, { device, draft });
        continue;
      }
      if ((fate === "refused") !== (edit.cause === "device")) {
        fault("the user was told the fate", id, { fate, edit });
      }
      if (!kept(edit, record, cells)) {
        fault("no edit is lost", id, { edit, draft });
      }
    }
  }

  function kept(edit: EditRow, record: RecordId, cells: Record<string, unknown>): boolean {
    switch (edit.state) {
      case "dismissed":
        return true;
      case "replaced":
        return standsFor(edit);
      case "applied": {
        const { version } = outcomesOf(edit)?.[0] ?? {};
        return (
          (writesBy(edit) ?? []).every(({ field }) => field !== null && field in cells) &&
          Object.entries(cells).every(([field, value]) =>
            same(valueOf(version, record, field, isLost(edit)), value),
          )
        );
      }
      default: {
        const text = edit.command === null ? null : writesOf(JSON.parse(edit.command));
        return text?.record === record && same(sorted(text.cells), sorted(cells));
      }
    }
  }

  function valueOf(
    command: CommandId | null | undefined,
    record: RecordId,
    field: string,
    isLost: boolean,
  ) {
    const rows = [
      ...((isLost && lostWrites.get(command as CommandId)) || []),
      ...(writes.get(command as CommandId) ?? []),
    ];
    const row = rows.find((row) => row.field === field);
    if (row !== undefined) {
      return row.record === record ? JSON.parse(row.value ?? "null") : undefined;
    }
    const text = sent.get(command as CommandId);
    const writing = text && writesOf(text);
    return writing?.record === record ? writing.cells[field] : undefined;
  }

  function standsFor(edit: EditRow): boolean {
    const passed = new Set<CommandId>();
    let at: EditRow | undefined = edit;
    while (at?.state === "replaced" && at.successor !== null && !passed.has(at.id)) {
      passed.add(at.id);
      if (told.has(at.successor) && baseOf(at.successor) !== at.id) {
        return false;
      }
      at = rows.get(at.successor);
    }
    return (
      at !== undefined &&
      at.state !== "replaced" &&
      at.library === edit.library &&
      at.record === edit.record &&
      at.cell === edit.cell
    );
  }

  function everyCopy() {
    const kinds = new Map(end.kinds.map(({ record, kind }) => [record, kind]));
    for (const { device, libraries, dump } of end.devices) {
      if (dump === null) {
        fault("a device has its database", device);
        continue;
      }
      if (dump.integrity !== "ok") {
        fault("the database is sound", device, dump.integrity);
      }
      for (const library of libraries) {
        const copy = dump.copies.find((row) => row.library === library);
        const head = end.heads.find((row) => row.library === library)?.head;
        if (copy?.epoch !== end.epoch || copy.cursor !== head) {
          fault("a copy ends at the head", device, { library, copy, head });
        }
        const of = <R extends { library: LibraryId }>(table: R[]) =>
          table.filter((row) => row.library === library);
        const cells = of(end.cells);
        const differ = (table: string, wanted: [string, unknown][], found: [string, unknown][]) => {
          const other = new Map(found);
          const wrong = wanted.filter(([key, value]) => !same(other.get(key), value));
          const more = found.length - (wanted.length - wrong.length);
          if (wrong.length > 0 || more > 0) {
            const some = wrong.slice(0, 3).map(([key, value]) => [key, value, other.get(key)]);
            fault(`${table} equals the server`, device, { library, more, some });
          }
        };
        differ(
          "a copy",
          cells.map((cell) => [
            `${cell.record} ${cell.field}`,
            [JSON.parse(cell.value), cell.command, cell.number, cell.account],
          ]),
          of(dump.cells).map((cell) => [
            `${cell.record} ${cell.name}`,
            [
              cell.value === null ? undefined : JSON.parse(cell.value),
              cell.version,
              cell.number,
              cell.account,
            ],
          ]),
        );
        const live = [...grouped(cells, ({ record }) => record)]
          .map(([record, group]) => ({
            record,
            kind: kinds.get(record),
            cells: Object.fromEntries(group.map(({ field, value }) => [field, JSON.parse(value)])),
          }))
          .filter(({ cells }) => cells["purged"] === false);
        const titled = (kind: unknown, title: unknown) => (kind === "item" ? (title ?? "") : null);
        differ(
          "entry",
          live.map(({ record, kind, cells }) => [
            record,
            [
              kind,
              cells["parent"] ?? null,
              cells["trashed"] === true ? 1 : 0,
              kind === "item" ? (cells["type"] ?? null) : null,
              titled(kind, cells["title"]),
              1,
            ],
          ]),
          of(dump.entries).map((row) => [
            row.record,
            [
              row.kind,
              row.parent,
              row.trashed,
              row.kind === "item" ? row.type : null,
              titled(row.kind, row.title),
              row.listed,
            ],
          ]),
        );
        differ(
          "member",
          live.flatMap(({ record, cells }) =>
            Object.entries(cells)
              .filter(([name, value]) => /^(tag|collection|link):/.test(name) && value === true)
              .map(([name]): [string, unknown] => [`${name} ${record}`, true]),
          ),
          of(dump.members).map(({ name, record }) => [`${name} ${record}`, true]),
        );
      }
    }
  }

  const attaches = written.filter(({ field }) => field === "file");

  function everyFile() {
    const uploads = new Map(end.devices.map(({ device, dump }) => [device, dump?.uploads ?? []]));
    for (const [at, { device, attachment, sha256, word }] of end.chosen.entries()) {
      const isAttached = attaches.some((row) => row.record === attachment && shaOf(row) === sha256);
      const rows = uploads.get(device)?.filter((row) => row.attachment === attachment) ?? [];
      const isKept = rows.some((row) => row.sha256 === sha256);
      const isSame = (one: Chosen) => one.device === device && one.attachment === attachment;
      const heard = end.chosen.filter((one) => isSame(one) && one.sha256 !== null);
      const isCancelled = end.chosen
        .slice(at + 1)
        .some((later) => isSame(later) && (later.sha256 !== null || rows.length > heard.length));
      const isLost = isFileLost(end, { device, attachment, sha256, word });
      if (sha256 !== null && !isAttached && !isKept && !isCancelled && !isLost) {
        fault("no file is lost", `${device} ${word}`, { attachment, sha256 });
      }
    }
    for (const { device, dump } of end.devices) {
      const { uploads = [], files = [], bytes = [] } = dump ?? {};
      for (const row of uploads) {
        const isDecided =
          ["over", "stopped", "text"].includes(row.state) ||
          (row.state === "commanded" && row.became === "refused");
        if (!isDecided) {
          fault("every file is decided at the end", device, row);
        }
        if (row.sha256 !== null && !(files.includes(row.sha256) && bytes.includes(row.sha256))) {
          fault("a file that is not attached keeps its bytes", device, row);
        }
      }
      const strays = bytes.filter((sha256) => !files.includes(sha256));
      if (strays.length > 0) {
        fault("no bytes stay without a row", device, strays);
      }
    }
    const words = new Map(end.chosen.map(({ sha256, word }) => [sha256, word]));
    for (const cell of end.cells.filter(({ field }) => field === "file")) {
      const sha256 = shaOf(cell);
      const held = end.held.find(({ attachment }) => attachment === cell.record);
      if (held?.sha256 !== sha256) {
        fault("the server has the bytes of each file", cell.record, { sha256, held });
      }
      if (!held?.words.includes(words.get(sha256) ?? "") && !isTextLost(end, cell)) {
        fault("the text of each file is found", cell.record, { word: words.get(sha256), held });
      }
    }
  }

  theServer();
  everyFile();
  onceOnly();
  nothingUnseen();
  everyEdit();
  everyLostEdit();
  aValueBack();
  everyText();
  everyCopy();
  return faults;
}

export function across(end: End): Record<string, number> {
  const { epoch, past, wire, log, told, devices, chosen, cells } = end;
  const files = cells.filter(({ field }) => field === "file");
  const counts = {
    applied: 0,
    "lost with the backup": 0,
    "ended otherwise": 0,
    "sent again": 0,
    "decided again": 0,
    "applied again": 0,
    "files lost with the backup": chosen.filter((file) => isFileLost(end, file)).length,
    "texts of files lost with the backup": files.filter((cell) => isTextLost(end, cell)).length,
  };
  const rows = new Map(
    devices.flatMap(({ dump }) => (dump?.edits ?? []).map((edit) => [edit.id, edit] as const)),
  );
  const decided = (rows: Logged[] = []) =>
    new Set(rows.filter(({ what }) => what === "outcome").map(({ command }) => command));
  const [lost, kept] = [decided(past?.lost), decided(log)];
  const appliedAgain = new Set(
    log
      .filter(({ what, result }) => what === "outcome" && result === "applied")
      .map(({ command }) => command),
  );
  const sentIn = (of: Epoch | undefined) =>
    new Set(
      wire
        .filter(({ epoch }) => epoch === of)
        .flatMap(({ commands }) => commands.map(({ id }) => id)),
    );
  const [before, after] = [sentIn(past?.epoch), sentIn(epoch)];
  for (const { id } of told) {
    const row = rows.get(id);
    const isApplied = row?.state === "applied";
    const isLost = isApplied && row.epoch === past?.epoch && lost.has(id);
    counts[isLost ? "lost with the backup" : isApplied ? "applied" : "ended otherwise"] += 1;
    counts["sent again"] += before.has(id) && after.has(id) ? 1 : 0;
    counts["decided again"] += lost.has(id) && kept.has(id) ? 1 : 0;
    counts["applied again"] += lost.has(id) && appliedAgain.has(id) ? 1 : 0;
  }
  return counts;
}

export function dumpOf(driver: Driver): Dump {
  const all = <R>(sql: string) =>
    driver
      .prepare(sql)
      .all([])
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [
            name,
            value instanceof Uint8Array ? uuid(value) : value,
          ]),
        ),
      ) as R[];
  const shown = "library l join copy c on c.id = l.shown";
  const files = all<{ sha256: Sha256 }>("select lower(hex(sha256)) as sha256 from file").map(
    ({ sha256 }) => sha256,
  );
  return {
    files,
    bytes: files,
    uploads: all(
      `select l.uid as library, r.uid as attachment, nullif(lower(hex(u.sha256)), '') as sha256, u.state,
         u.cause, u.tries, d.state as became
       from upload u join library l on l.id = u.library join record r on r.id = u.attachment
         left join edit d on d.id = u.edit
       order by u.id`,
    ),
    integrity: all<{ integrity_check: string }>("pragma integrity_check")
      .map(({ integrity_check }) => integrity_check)
      .join("; "),
    schema: all<{ user_version: number }>("pragma user_version")[0]?.user_version ?? 0,
    term: all<{ term: number }>("select value as term from meta where key = 'term'")[0]?.term ?? 0,
    copies: all(
      `select l.uid as library, e.uid as epoch, c.cursor, l.skew
       from ${shown} join epoch e on e.rank = c.epoch`,
    ),
    edits: all(
      `select d.id, l.uid as library, r.uid as record, d.cell, d.base, d.state, d.cause,
         d.successor, e.uid as epoch, d.number, d.version, d.command, d.again
       from edit d join library l on l.id = d.library join record r on r.id = d.record
         left join epoch e on e.rank = d.epoch
       order by d.seq`,
    ),
    cells: all(
      `select l.uid as library, r.uid as record, x.name, x.value, x.version, x.number,
         a.uid as account
       from ${shown} join cell x on x.copy = c.id join record r on r.id = x.record
         join account a on a.id = x.account`,
    ),
    entries: all(
      `select l.uid as library, r.uid as record, n.kind, p.uid as parent, n.trashed, n.type,
         n.title, n.listed
       from ${shown} join entry n on n.copy = c.id join record r on r.id = n.record
         left join record p on p.id = n.parent`,
    ),
    members: all(
      `select l.uid as library, m.name, r.uid as record
       from ${shown} join member m on m.copy = c.id join record r on r.id = m.record`,
    ),
  };
}
