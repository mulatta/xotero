import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Bind, Look, Settled } from "./db.ts";
import { bytes, uuid } from "./ids.ts";
import type { Id, Orders, ShownCopy } from "./question.ts";
import { SPAN, phrase, runs } from "./view.ts";

export type Scope =
  | "all"
  | "trash"
  | "unfiled"
  | { readonly collection: RecordId }
  | { readonly records: readonly RecordId[] };

export type Spot = Exclude<Scope, { readonly records: readonly RecordId[] }>;

export interface Order {
  readonly library: LibraryId;
  readonly scope: Scope;
  readonly tags: readonly string[];
  readonly match: string;
  readonly sort: "title" | "creators" | "year" | "added";
  readonly down: boolean;
}

export interface Part extends Order {
  readonly from: number;
  readonly to: number;
}

export interface CollectionRow {
  readonly record: RecordId;
  readonly parent: RecordId | null;
  readonly name: string;
}

type Filter = readonly [sql: string, ...bind: Bind[]];

const chosen = {
  items: "e.copy = ? and e.listed = 1 and e.kind = 'item' and e.trashed = 0",
  alone:
    "e.copy = ? and e.listed = 1 and e.kind in ('note', 'attachment') and e.trashed = 0 and e.parent is null",
  trash: `e.copy = ? and e.listed = 1 and e.trashed = 1
    and e.kind in ('item', 'note', 'attachment', 'annotation', 'collection')`,
};
type Among = keyof typeof chosen;

export function filters(
  look: Look,
  at: ShownCopy,
  among: Among,
  { scope, tags }: Pick<Order, "scope" | "tags">,
): Filter[] {
  const found: Filter[] = [[chosen[among], at.copy]];
  const members = new Set(tags.map((tag) => `tag:${tag}`));
  if (scope === "unfiled") {
    const names = collections(look, at).map(({ record }) => `collection:${record}`);
    found.push([
      `e.record not in (select m.record from json_each(?) n
         cross join member m on m.copy = ? and m.name = n.value)`,
      JSON.stringify(names),
      at.copy,
    ]);
  } else if (typeof scope === "object" && "collection" in scope) {
    members.add(`collection:${scope.collection}`);
    found.push([
      `exists(select 1 from record r cross join entry c on c.copy = ? and c.record = r.id
         where r.library = ? and r.uid = ?)`,
      at.copy,
      at.library,
      bytes(scope.collection),
    ]);
  } else if (typeof scope === "object") {
    found.push([
      `e.record in (with recursive above(record) as (
         select r.id from json_each(?) n
           cross join record r on r.library = ? and r.uid = unhex(n.value, '-')
         union select c.parent from above
           cross join entry c on c.copy = ? and c.record = above.record where c.parent is not null)
         select record from above)`,
      JSON.stringify(scope.records),
      at.library,
      at.copy,
    ]);
  }
  if (members.size > 0) {
    found.push([
      `e.record in (select m.record from json_each(?) n
         cross join member m on m.copy = ? and m.name = n.value
         group by m.record having count(*) = ?)`,
      JSON.stringify([...members]),
      at.copy,
      members.size,
    ]);
  }
  return found;
}

export const all = (found: readonly Filter[]) => found.map(([sql]) => sql).join(" and ");
export const bound = (found: readonly Filter[]) => found.flatMap(([, ...bind]) => bind);

const keys: Record<Order["sort"], string> = {
  title: "e.title_key",
  creators: "e.creators_key",
  year: "e.year",
  added: "e.added",
};

function orderBy({ sort, down }: Order): string {
  const way = down ? "desc" : "asc";
  const nulls = sort === "added" ? (down ? "nulls first" : "nulls last") : "";
  return sort === "title" ? `2 ${way}, 1 ${way}` : `2 ${way} ${nulls}, 3, 1`;
}

function compute(look: Look, at: ShownCopy, question: Order): Int32Array {
  const { scope, sort, tags } = question;
  const isShelf = typeof scope === "object" && "collection" in scope;
  const parts: Among[] =
    scope === "trash" ? ["trash"] : isShelf || tags.length > 0 ? ["items"] : ["items", "alone"];
  const index = { items: `entry_${sort}`, alone: "entry_alone", trash: "entry_title" };
  const found = parts.map((among) => ({ among, where: filters(look, at, among, question) }));
  return look.numbers(
    `${found
      .map(
        ({
          among,
          where,
        }) => `select e.record, ${keys[sort]}${sort === "title" ? "" : ", e.title_key"}
         from entry e indexed by ${index[among]} where ${all(where)}`,
      )
      .join(" union all ")} order by ${orderBy(question)}`,
    ...found.flatMap(({ where }) => bound(where)),
  );
}

const BELOW =
  "entry e indexed by entry_parent where e.copy = ?1 and e.parent is not null and e.trashed = 0";
const ABOVE = `select e.record from ${BELOW} union all select e.parent from ${BELOW}`;

function parentsOf(look: Look, at: ShownCopy): Int32Array {
  const both = look.numbers(ABOVE, at.copy);
  const below = both.subarray(0, both.length / 2);
  const parents = new Int32Array(below.reduce((most, record) => Math.max(most, record), 0) + 1);
  below.forEach((record, place) => {
    parents[record] = both[below.length + place] as number;
  });
  return parents;
}

const HOLDING = `
select rowid - ?1 * ${SPAN} from search
where search match ?2 and rowid between ?1 * ${SPAN} and ?1 * ${SPAN} + ${SPAN - 1}`;

function holding(
  look: Look,
  at: ShownCopy,
  words: readonly string[],
  parents: Int32Array,
  all: Int32Array,
): Int32Array {
  const limit = all.reduce((most, record) => Math.max(most, record + 1), parents.length);
  const met = new Int32Array(limit);
  const walked = new Int32Array(limit);
  for (const [before, word] of words.entries()) {
    const holders = look.numbers(HOLDING, at.copy, phrase(word));
    if (holders.length === 0) {
      return new Int32Array();
    }
    for (let record of holders) {
      while (record > 0 && record < limit && walked[record] !== before + 1) {
        walked[record] = before + 1;
        if (met[record] === before) {
          met[record] = before + 1;
        }
        record = parents[record] ?? 0;
      }
    }
  }
  return all.filter((record) => met[record] === words.length);
}

interface Ordered {
  readonly records: Int32Array;
  readonly isKnown: boolean;
  forget(): void;
}

export function ordered(
  look: Settled,
  at: ShownCopy,
  question: Order,
  orders: Orders,
  isOfThisCommit = false,
): Ordered {
  const { scope, tags, sort, down } = question;
  const words = runs(question.match);
  const list = JSON.stringify([at.copy, scope, tags, sort, down]);
  const parents = JSON.stringify([at.copy, "above"]);
  const kept = (key: string, isOfThisCommit: boolean, make: () => Int32Array) => {
    const before = orders.get(key);
    const known = isOfThisCommit && before?.commit !== look.commit ? undefined : before;
    const now = known ?? { records: make(), commit: look.commit };
    orders.delete(key);
    orders.set(key, now);
    return { records: now.records, isKnown: known !== undefined };
  };
  const all = (isOfThisCommit: boolean) =>
    kept(list, isOfThisCommit, () => compute(look, at, question));
  if (words.length === 0) {
    return { ...all(isOfThisCommit), forget: () => orders.delete(list) };
  }
  const search = JSON.stringify([list, words]);
  const found = kept(search, true, () => {
    const rows = all(true);
    const above = kept(parents, true, () => parentsOf(look, at));
    return holding(look, at, words, above.records, rows.records);
  });
  const forget = () => {
    for (const key of [search, parents, list]) {
      orders.delete(key);
    }
  };
  return { ...found, forget };
}

export function collections(look: Look, at: ShownCopy): CollectionRow[] {
  return look
    .all<{ uid: Id; parent: Id | null; name: string }>(
      `with recursive live(record, parent) as (
         select e.record, null from entry e indexed by entry_title
           where e.copy = ?1 and e.listed = 1 and e.kind = 'collection' and e.trashed = 0
             and not exists(select 1 from entry p where p.copy = ?1 and p.record = e.parent)
         union select e.record, live.record from live
           cross join entry e indexed by entry_parent on e.copy = ?1 and e.parent = live.record
           where e.kind = 'collection' and e.trashed = 0)
       select r.uid, p.uid as parent, coalesce(e.title, '') as name
       from live cross join entry e on e.copy = ?1 and e.record = live.record
         cross join record r on r.id = live.record left join record p on p.id = live.parent
       order by e.title_key, e.record`,
      at.copy,
    )
    .map(({ uid, parent, name }) => ({ record: uuid(uid), parent: parent && uuid(parent), name }));
}
