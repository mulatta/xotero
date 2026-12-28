import type { LibraryId, RecordId } from "../../api/generated.ts";
import {
  type Cell,
  cellsFrom,
  cellsOf,
  type RawCell,
  type RawWrite,
  writeColumns,
} from "../cells.ts";
import type { Base } from "../command.ts";
import type { Look } from "../db.ts";
import { type LocalRecord, uuid } from "../ids.ts";
import { type Id, type Query, type ShownCopy, shownCopy, whenLibraryChanges } from "../question.ts";

interface TaggedQuestion {
  readonly ask: "tagged";
  readonly library: LibraryId;
  readonly tag: string;
}

export interface TaggedItem {
  readonly record: RecordId;
  readonly tags: ReadonlyMap<string, Base>;
  readonly held: ReadonlySet<string>;
}

export interface Tagged {
  readonly items: readonly TaggedItem[];
  readonly holders: ReadonlyMap<string, number>;
  readonly colors: ReadonlyMap<string, Cell<string>>;
}

const holding = `from member m
  cross join entry e on e.copy = m.copy and e.record = m.record and e.kind = 'item'
  cross join record r on r.id = m.record
where m.copy = ?`;

const isTag = (name: string) => `${name} >= 'tag:' and ${name} < 'tag;'`;

function tagged(look: Look, at: ShownCopy, { tag }: TaggedQuestion): Tagged {
  const rows = look.all<{ uid: Id; local: LocalRecord }>(
    `select r.uid, m.record as local ${holding} and m.name = ? order by m.record`,
    at.copy,
    `tag:${tag}`,
  );
  const counted = look.all<{ tag: string; n: number }>(
    `select substr(m.name, 5) as tag, count(*) as n ${holding} and ${isTag("m.name")}
     group by m.name`,
    at.copy,
  );
  const chosen = JSON.stringify(rows.map(({ local }) => local));
  const cells = Map.groupBy(
    look.all<RawCell & { record: LocalRecord }>(
      `select c.record, c.name, c.value, c.version, c.number from json_each(?) i
         cross join cell c on c.copy = ? and c.record = i.value and ${isTag("c.name")}`,
      chosen,
      at.copy,
    ),
    ({ record }) => record,
  );
  const writes = Map.groupBy(
    look.all<RawWrite & { record: LocalRecord }>(
      `select w.record, ${writeColumns} from json_each(?) i
         cross join write w on w.record = i.value and ${isTag("w.cell")}
         cross join edit d on d.seq = w.edit
       where d.state in ('waiting', 'applied') order by w.edit`,
      chosen,
    ),
    ({ record }) => record,
  );
  const colours = look.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    at.library,
    at.uid,
  )?.id;
  const { names, cell } = cellsOf(look, at, colours ?? (0 as LocalRecord));
  return {
    items: rows.map(({ uid, local }) => {
      const { seen, cell } = cellsFrom(at.rank, cells.get(local) ?? [], writes.get(local) ?? []);
      const tags = seen.map(([name, version]) => [name.slice(4), { version } as Base] as const);
      const held = seen.filter(([name]) => {
        const shown = cell<boolean>(name);
        return shown.text === "here" && shown.value === true;
      });
      return {
        record: uuid<RecordId>(uid),
        tags: new Map(tags),
        held: new Set(held.map(([name]) => name.slice(4))),
      };
    }),
    holders: new Map(counted.map(({ tag, n }) => [tag, n])),
    colors: new Map(
      names
        .filter((name) => name.startsWith("color:"))
        .map((name) => [name.slice(6), cell<string>(name)]),
    ),
  };
}

interface HoldersQuestion {
  readonly ask: "holders";
  readonly library: LibraryId;
  readonly tag: string;
}

export const holders: Query<HoldersQuestion, number> = {
  answer: (look, { library, tag }) => {
    const at = shownCopy(look, library);
    const counted =
      at &&
      look.one<{ n: number }>(
        `select count(*) as n ${holding} and m.name = ?`,
        at.copy,
        `tag:${tag}`,
      );
    return counted?.n ?? 0;
  },
  concerns: whenLibraryChanges,
};

const nothing: Tagged = { items: [], holders: new Map(), colors: new Map() };

export const query: Query<TaggedQuestion, Tagged> = {
  answer: (look, question) => {
    const at = shownCopy(look, question.library);
    return at === undefined ? nothing : tagged(look, at, question);
  },
  concerns: whenLibraryChanges,
};
