import type { LibraryId, RecordId } from "../../api/generated.ts";
import { type Cell, cellsOf, isTag, membersOf } from "../cells.ts";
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
  const of = membersOf(
    look,
    at,
    rows.map(({ local }) => local),
    isTag,
  );
  const colours = look.one<{ id: LocalRecord }>(
    "select id from record where library = ? and uid = ?",
    at.library,
    at.uid,
  )?.id;
  const { names, cell } = cellsOf(look, at, colours ?? (0 as LocalRecord));
  return {
    items: rows.map(({ uid, local }) => {
      const { members, held } = of(local);
      return {
        record: uuid<RecordId>(uid),
        tags: new Map([...members].map(([name, base]) => [name.slice(4), base])),
        held: new Set([...held].map((name) => name.slice(4))),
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
