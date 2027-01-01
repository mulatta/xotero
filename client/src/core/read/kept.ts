import {
  type Command,
  type CommandId,
  type Kind,
  type LibraryId,
  limits,
  type RecordId,
} from "../../api/generated.ts";
import { type Cell, cellsOf } from "../cells.ts";
import type { Look } from "../db.ts";
import { type LocalRecord, type LocalUpload, type Seq, uuid } from "../ids.ts";
import { type Cause, continued, purging } from "../log.ts";
import { type Id, type Query, shownCopy } from "../question.ts";
import type { DeviceMs, ServerMs } from "../time.ts";
import { ofFile, open, undecided } from "../undecided.ts";
import { everyUpload, keptUpload } from "../upload.ts";

export interface KeptEdit {
  readonly id: CommandId;
  readonly library: LibraryId;
  readonly record: RecordId | LibraryId;
  readonly command: Command;
  readonly why: Cause | "expired" | "lost";
  readonly server: Cell<unknown> | null;
  readonly second: Cell<unknown> | null;
  readonly known: readonly [server: Cell<unknown> | null, second: Cell<unknown> | null];
  readonly entry: {
    readonly kind: Kind;
    readonly title: string;
    readonly parent: RecordId | null;
  } | null;
  readonly made: ServerMs;
  readonly before: readonly { readonly id: CommandId; readonly text: string }[];
  readonly wentAgain: boolean;
  readonly nowUnknown: boolean;
  readonly purging: boolean;
}

export interface KeptFile {
  readonly upload: LocalUpload;
  readonly library: LibraryId;
  readonly attachment: RecordId;
  readonly filename: string;
  readonly why: string;
}

interface KeptAnswer {
  readonly edits: readonly KeptEdit[];
  readonly files: readonly KeptFile[];
}

function kept(look: Look, now: DeviceMs): KeptAnswer {
  const edits = look.all<{
    seq: Seq;
    id: Id;
    library: Id;
    record: Id;
    local: LocalRecord;
    cell: string | null;
    second: string | null;
    command: string;
    why: KeptEdit["why"];
    made: ServerMs;
    base: Id | null;
    isLibrary: number;
    continued: number;
    again: number;
    loading: number;
    purging: number;
  }>(
    `select d.seq, d.id, d.base, ${continued} as continued, l.uid as library, r.uid as record, r.id as local, d.cell, d.command, d.time as made,
       d.state = 'refused' and d.again = 1 as again,
       l.state = 'open' and l.shown is null or exists(select 1 from copy c cross join copy s on s.id = l.shown
         where c.library = l.id and c.epoch > s.epoch and l.state <> 'hidden') as loading,
       (select w.cell from write w where w.edit = d.seq and w.cell is not d.cell) as second,
       case when l.state = 'lost' and d.state in ('waiting', 'aside') then 'lost'
         when d.state = 'aside' and d.time <= ?1 + l.skew - ?2 then 'expired'
         else coalesce(d.cause, d.state) end as why,
       r.uid = l.uid as isLibrary, ${purging("d.record")} as purging
     from ${open} cross join record r on r.id = d.record
     where ${undecided} and not ${ofFile} order by d.seq`,
    now,
    limits.validMillis,
  );
  const files = look.all<
    Omit<KeptFile, "library" | "attachment"> & { library: Id; attachment: Id }
  >(
    `select u.id as upload, l.uid as library, r.uid as attachment, u.filename,
       case when l.state = 'lost' and coalesce(d.state, 'waiting') in ('waiting', 'aside')
           and u.state <> 'stopped' then 'lost'
         else coalesce(u.cause, d.cause, d.state) end as why
     from ${everyUpload} cross join record r on r.id = u.attachment
     where u.state <> 'over' and ${keptUpload} order by u.id`,
  );
  const earlier = new Map(
    edits
      .filter(({ continued }) => continued === 1)
      .map((edit) => [uuid<CommandId>(edit.id), edit] as const),
  );
  const under = (base: Id | null): typeof edits => {
    const edit = base === null ? undefined : earlier.get(uuid(base));
    return edit === undefined ? [] : [edit, ...under(edit.base)];
  };
  const latest = edits.filter(({ continued }) => continued === 0);
  return {
    edits: latest.map(({ seq, local, cell, second, isLibrary, loading, purging, ...edit }) => {
      const before = under(edit.base);
      const first = before.at(-1) ?? edit;
      const library = uuid<LibraryId>(edit.library);
      const copy = loading === 0 ? shownCopy(look, library) : undefined;
      const life = copy && cellsOf(look, copy, local, false).cell<boolean>("purged");
      const isHere = isLibrary === 1 || (life?.text === "here" && life.value === false);
      const serverOf = (name: string | null, isPendingShown = true) =>
        copy === undefined || !isHere || name === null
          ? null
          : cellsOf(look, copy, local, isPendingShown, seq).cell(name);
      const entry = look.one<{ kind: Kind; title: string; parent: Id | null }>(
        `select e.kind, coalesce(e.title, '') as title, p.uid as parent
         from entry e left join record p on p.id = e.parent where e.copy = ? and e.record = ?`,
        copy?.copy ?? null,
        local,
      );
      const known = [
        serverOf(cell, false),
        cell === null ? null : serverOf(second, false),
      ] as const;
      return {
        id: uuid(edit.id),
        library,
        record: uuid(edit.record),
        command: JSON.parse(edit.command),
        why: first.why,
        server: serverOf(cell),
        second: cell === null ? null : serverOf(second),
        known,
        entry:
          entry === undefined ? null : { ...entry, parent: entry.parent && uuid(entry.parent) },
        made: edit.made,
        before: before.map(({ id, command }) => ({
          id: uuid(id),
          text: JSON.parse(command).text,
        })),
        wentAgain: first.again === 1,
        nowUnknown: loading === 1 || known.some((side) => side?.text === "on its way"),
        purging: purging === 1,
      };
    }),
    files: files.map((file) => ({
      ...file,
      library: uuid(file.library),
      attachment: uuid(file.attachment),
    })),
  };
}

export const query: Query<{ readonly ask: "kept" }, KeptAnswer> = {
  answer: (look, _, __, { now }) => kept(look, now),
  concerns: (_, { changes, state }) => state || changes.size > 0,
};
