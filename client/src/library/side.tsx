import { type DragEvent, type KeyboardEvent, type RefObject, useRef, useState } from "react";
import type { Commands, RecordId } from "../api/generated.ts";
import type { CellOfRecord } from "../core/read/cell.ts";
import type { Chosen } from "../core/read/chosen.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import type { TagRow } from "../core/read/tags.ts";
import type { CollectionRow, Scope, Spot } from "../core/scope.ts";
import { unset } from "../host/tab.ts";
import { keepOpen, openOf } from "../ui/address.ts";
import { untilInput } from "../ui/inputs.ts";
import { useAnswer } from "../ui/live.ts";
import { type Choice, isMenuKey, belowOf as underOf } from "../ui/menu.tsx";
import { stepOf } from "../ui/selection.ts";
import { shared } from "../ui/texts.ts";
import { ask, useLast } from "./ask.ts";
import { useDesk } from "./desk.ts";
import {
  DeleteTagDialog,
  NameDialog,
  PickCollection,
  RenameTagDialog,
  SureDialog,
} from "./dialogs.tsx";
import {
  belowOf,
  cleaned,
  createCollection,
  removeTag,
  retold,
  type Shelved,
  store,
  tagAll,
  told,
  trashShelf,
  whyOf,
} from "./edits.ts";
import { useKeptFocus } from "./focus.ts";
import { DRAGGED, isFrom, markFrom } from "./dragged.ts";
import { droppedOf } from "./list.tsx";
import { plain, spaced, whole } from "./plain.ts";
import { texts } from "./texts.ts";

const SHELF = "application/x-xotero-collection";
const TAGS = 200;

type Shelf = Extract<RecordAnswer, { kind: "collection" }>;

const isShelf = (scope: Scope | null, record: RecordId) =>
  typeof scope === "object" &&
  scope !== null &&
  "collection" in scope &&
  scope.collection === record;

function moveIn(group: RefObject<HTMLElement | null>, event: KeyboardEvent): void {
  const all = [...(group.current?.querySelectorAll<HTMLElement>("[data-stop]") ?? [])];
  const now = all.indexOf(document.activeElement as HTMLElement);
  const next = stepOf(event.key, now, all.length, 10);
  if (next !== null && now !== -1) {
    event.preventDefault();
    all[next]?.focus();
  }
}

interface Node {
  readonly row: CollectionRow;
  readonly level: number;
  readonly hasMore: boolean;
}

function nodesOf(rows: readonly CollectionRow[], open: ReadonlySet<RecordId>): Node[] {
  const below = Map.groupBy(rows, ({ parent }) => parent);
  const nodes: Node[] = [];
  const add = (parent: RecordId | null, level: number) => {
    for (const row of below.get(parent) ?? []) {
      const hasMore = below.has(row.record);
      nodes.push({ row, level, hasMore });
      if (hasMore && open.has(row.record)) {
        add(row.record, level + 1);
      }
    }
  };
  add(null, 1);
  return nodes;
}

export function Side({
  collections,
  scope,
  tags,
  onScope,
  onTags,
  onCollect,
}: {
  collections: readonly CollectionRow[];
  scope: Scope | null;
  tags: readonly string[];
  onScope: (scope: Spot) => void;
  onTags: (tags: readonly string[]) => void;
  onCollect: (chosen: readonly Chosen[], collection: RecordId, name: string) => unknown;
}) {
  const { side } = texts;
  return (
    <div className="side">
      <ul>
        {(["all", "unfiled", "trash"] as const).map((each) => (
          <li key={each}>
            <button
              type="button"
              className="entry-button side-row"
              aria-current={scope === each ? "true" : undefined}
              onClick={() => onScope(each)}
            >
              <span className={`kind kind-${each}`} aria-hidden="true" />
              <span className="side-name">{side[each]}</span>
            </button>
          </li>
        ))}
      </ul>
      <Collections rows={collections} scope={scope} onScope={onScope} onCollect={onCollect} />
      <Tags scope={scope ?? "all"} chosen={tags} onTags={onTags} />
    </div>
  );
}

function Collections({
  rows,
  scope,
  onScope,
  onCollect,
}: {
  rows: readonly CollectionRow[];
  scope: Scope | null;
  onScope: (scope: Spot) => void;
  onCollect: (chosen: readonly Chosen[], collection: RecordId, name: string) => unknown;
}) {
  const desk = useDesk();
  const { client, row: library } = desk;
  const at = { client, library: library.library };
  const { side } = texts;
  const tree = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(() => openOf(at.library));
  const [stop, setStop] = useState<RecordId | null>(null);
  const [over, setOver] = useState<RecordId | "top" | null>(null);
  const shown = useRef({ scope, onScope });
  shown.current = { scope, onScope };
  const nodes = nodesOf(rows, open);
  const tabbed = nodes.some(({ row }) => row.record === stop) ? stop : nodes[0]?.row.record;

  const setIsOpen = (record: RecordId, isOpen: boolean) => {
    const next = new Set(open);
    if (isOpen) {
      next.add(record);
    } else {
      next.delete(record);
    }
    setOpen(next);
    const chosen =
      typeof scope === "object" && scope !== null && "collection" in scope
        ? scope.collection
        : null;
    if (!isOpen && chosen !== null && chosen !== record && belowOf(rows, record).has(chosen)) {
      onScope({ collection: record });
    }
    keepOpen(at.library, next);
  };
  const focus = (record: RecordId | undefined) =>
    setTimeout(() => tree.current?.querySelector<HTMLElement>(`[data-stop="${record}"]`)?.focus());
  const shelfOf = async (record: RecordId): Promise<Shelf | null> => {
    const answer = await ask(client, { ask: "record", library: at.library, record });
    return answer?.kind === "collection" ? answer : null;
  };
  const create = (parent: RecordId | null) =>
    desk.dialog(
      <NameDialog
        title={parent === null ? side.newCollection : side.newBelow}
        confirm={texts.ask.create}
        onName={async (name) => {
          const isStill = untilInput();
          const { collection, why } = await createCollection(at, parent, name);
          if (why === null) {
            if (parent !== null) {
              setIsOpen(parent, true);
            }
            if (isStill()) {
              onScope({ collection });
            }
          }
          return why;
        }}
      />,
    );
  const rename = async ({ record }: CollectionRow) => {
    const isStill = untilInput();
    const cell = (await shelfOf(record))?.cells.name;
    if (cell?.text !== "here" || !isStill()) {
      return;
    }
    desk.dialog(
      <NameDialog
        title={side.rename}
        confirm={texts.ask.save}
        name={cell.value ?? ""}
        onName={async (value) =>
          value === cell.value
            ? null
            : whyOf(
                await store(at, {
                  ...{ type: "collection.set", collection: record, field: "name" },
                  ...{ value, base: cell.base },
                }),
              )
        }
      />,
    );
  };
  const put = async (record: RecordId, parent: RecordId | null): Promise<string | null> => {
    const cell = (await shelfOf(record))?.parent;
    if (
      cell?.text !== "here" ||
      cell.value === parent ||
      belowOf(rows, record).has(parent as RecordId)
    ) {
      return null;
    }
    const why = whyOf(await store(at, { type: "record.move", record, parent, base: cell.base }));
    if (why === null && parent !== null) {
      setIsOpen(parent, true);
    }
    return why;
  };
  const move = ({ record, name }: CollectionRow) => {
    const inside = belowOf(rows, record);
    desk.dialog(
      <PickCollection
        title={`${side.move}: ${plain(name, 60)}`}
        confirm={texts.ask.move}
        rows={rows.filter((row) => !inside.has(row.record))}
        hasTop
        onPick={(parent) => put(record, parent)}
      />,
    );
  };
  const remove = async (
    { record }: CollectionRow,
    gone: ReadonlySet<RecordId>,
    read: Promise<readonly CellOfRecord[]>,
  ): Promise<Shelved> => {
    const isStill = untilInput();
    const index = nodes.findIndex(({ row }) => row.record === record);
    const next = nodes.slice(index).find(({ row }) => !gone.has(row.record)) ?? nodes[index - 1];
    const shelved = await trashShelf(at, record, gone, await read);
    if (shelved.is !== "trashed") {
      return shelved;
    }
    const { changed } = shelved;
    desk.say(told(changed, texts.act.done.trash));
    if (changed.count > 0) {
      const { scope: now, onScope: go } = shown.current;
      if (
        typeof now === "object" &&
        now !== null &&
        "collection" in now &&
        gone.has(now.collection)
      ) {
        go("all");
      }
      if (!isStill()) {
        return shelved;
      }
      if (next === undefined) {
        desk.toList();
      } else {
        focus(next.row.record);
      }
    }
    return shelved;
  };
  const askToRemove = (row: CollectionRow, listed: readonly CollectionRow[] = rows) => {
    const said = texts.ask.shelf;
    const { record } = row;
    const gone = belowOf(listed, record);
    const read = ask(client, {
      ask: "cell",
      library: at.library,
      records: [record],
      cell: "trashed",
    });
    const name = plain(row.name, 80) || texts.list.untitled;
    const confirm = async () => {
      const shelved = await remove(row, gone, read);
      if (shelved.is === "hidden") {
        desk.say(said.hidden(name));
      } else if (shelved.is === "changed" && desk.hasDialog()) {
        desk.say(said.changed(name));
      } else if (shelved.is === "changed") {
        askToRemove(shelved.row, shelved.rows);
      }
    };
    desk.dialog(
      <SureDialog
        title={said.title(name)}
        lines={[...(gone.size > 1 ? [said.inside(gone.size - 1)] : []), said.items]}
        confirm={side.remove}
        onConfirm={confirm}
      />,
    );
  };
  const choicesOf = (row: CollectionRow): Choice[] => [
    { label: side.newBelow, run: () => create(row.record) },
    { label: side.rename, run: () => void rename(row) },
    { label: side.move, run: () => move(row) },
    { label: side.remove, run: () => askToRemove(row) },
  ];
  const showMenu = (row: CollectionRow, at: Element) => {
    const name = plain(row.name) || texts.list.untitled;
    desk.menu(underOf(at), side.actions(name), choicesOf(row));
  };
  const press = (event: KeyboardEvent, { row, hasMore }: Node) => {
    const isOpen = open.has(row.record);
    if (event.key === "Enter" || event.key === " ") {
      onScope({ collection: row.record });
    } else if (event.key === "ArrowRight" && hasMore && !isOpen) {
      setIsOpen(row.record, true);
    } else if (event.key === "ArrowLeft" && hasMore && isOpen) {
      setIsOpen(row.record, false);
    } else if (event.key === "ArrowLeft" && row.parent !== null) {
      focus(row.parent);
    } else if (event.key === "F2" && library.rights.records) {
      void rename(row);
    } else if (event.key === "Delete" && library.rights.records) {
      askToRemove(row);
    } else if (isMenuKey(event) && library.rights.records) {
      showMenu(row, event.currentTarget);
    } else {
      moveIn(tree, event);
      return;
    }
    event.preventDefault();
  };
  const canDrop = (event: DragEvent) =>
    library.rights.records &&
    isFrom(event.dataTransfer, library.library) &&
    event.dataTransfer.types.some((type) => type === DRAGGED || type === SHELF);
  const drop = async (event: DragEvent, target: CollectionRow | null) => {
    setOver(null);
    if (!canDrop(event)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const records = event.dataTransfer.getData(DRAGGED);
    const shelf = event.dataTransfer.getData(SHELF);
    if (records !== "" && target !== null) {
      onCollect(await droppedOf(client, records), target.record, plain(target.name));
    } else if (shelf !== "") {
      desk.say(await put(shelf as RecordId, target?.record ?? null));
    }
  };
  return (
    <section
      aria-label={side.collections}
      onDragOver={(event) => {
        if (canDrop(event) && event.dataTransfer.types.includes(SHELF)) {
          event.preventDefault();
          setOver("top");
        }
      }}
      onDragLeave={() => setOver(null)}
      onDrop={(event) => void drop(event, null)}
      className={over === "top" ? "drop-now" : undefined}
    >
      <div className="side-head">
        <h2>{side.collections}</h2>
        {library.rights.records && (
          <button
            type="button"
            className="icon-button"
            aria-label={side.newCollection}
            title={side.newCollection}
            onClick={() => create(null)}
          >
            +
          </button>
        )}
      </div>
      {rows.length === 0 && <p className="quiet">{side.noCollections}</p>}
      <div ref={tree} role="tree" aria-label={side.collections} className="tree">
        {nodes.map((node) => {
          const { row, level, hasMore } = node;
          const { record } = row;
          const name = plain(row.name) || texts.list.untitled;
          const isOpen = open.has(record);
          return (
            <div
              key={record}
              role="treeitem"
              data-stop={record}
              tabIndex={record === tabbed ? 0 : -1}
              aria-level={level}
              aria-expanded={hasMore ? isOpen : undefined}
              aria-selected={isShelf(scope, record)}
              aria-label={name}
              className={over === record ? "side-row drop-now" : "side-row"}
              style={{ paddingLeft: `${0.25 + Math.min(level, 8) * 0.75}rem` }}
              onFocus={() => setStop(record)}
              onKeyDown={(event) => press(event, node)}
              onClick={() => onScope({ collection: record })}
              onContextMenu={(event) => {
                if (library.rights.records) {
                  event.preventDefault();
                  event.currentTarget.focus();
                  showMenu(row, event.currentTarget);
                }
              }}
              draggable={library.rights.records}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "copyMove";
                event.dataTransfer.setData(SHELF, record);
                markFrom(event.dataTransfer, library.library);
              }}
              onDragOver={(event) => {
                if (canDrop(event)) {
                  event.preventDefault();
                  event.stopPropagation();
                  setOver(record);
                }
              }}
              onDrop={(event) => void drop(event, row)}
            >
              <span
                aria-hidden="true"
                className={hasMore ? "twist" : "twist twist-none"}
                data-open={hasMore && isOpen}
                onClick={(event) => {
                  if (hasMore) {
                    event.stopPropagation();
                    setIsOpen(record, !isOpen);
                  }
                }}
              />
              <span className="kind kind-collection" aria-hidden="true" />
              <bdi className="side-name" title={whole(row.name) || texts.list.untitled}>
                {name}
              </bdi>
              {library.rights.records && (
                <button
                  type="button"
                  className="icon-button side-more"
                  tabIndex={-1}
                  aria-label={side.actions(name)}
                  onClick={(event) => {
                    event.stopPropagation();
                    showMenu(row, event.currentTarget);
                  }}
                >
                  ⋯
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function shownTags(
  rows: readonly TagRow[],
  chosen: readonly string[],
  words: string,
): TagRow[] {
  const none = { text: "here", value: null, base: unset, from: "server", kept: [] } as const;
  const lost = chosen
    .filter((tag) => !rows.some((row) => row.tag === tag))
    .map((tag): TagRow => ({ tag, items: 0, color: none }));
  const wanted = words.trim().toLocaleLowerCase();
  const rank = ({ color }: TagRow) => (color.text === "here" && color.value !== null ? 0 : 1);
  const { compare } = new Intl.Collator(undefined, { numeric: true });
  return [...lost, ...rows]
    .filter(({ tag }) => chosen.includes(tag) || tag.toLocaleLowerCase().includes(wanted))
    .sort((a, b) => rank(a) - rank(b) || compare(a.tag, b.tag));
}

export const listed = (all: readonly TagRow[], chosen: readonly string[]): TagRow[] =>
  all.filter(({ tag }, n) => n < TAGS || chosen.includes(tag));

const colourOf = ({ color }: TagRow): string | null =>
  color.text === "here" && /^#[0-9a-f]{6}$/.test(color.value ?? "") ? color.value : null;

export function Swatch({ colour }: { colour: string | null }) {
  return (
    <span
      className="tag-colour"
      aria-hidden="true"
      style={colour === null ? undefined : { backgroundColor: colour, borderColor: colour }}
    />
  );
}

function Tags({
  scope,
  chosen,
  onTags,
}: {
  scope: Scope;
  chosen: readonly string[];
  onTags: (tags: readonly string[]) => void;
}) {
  const desk = useDesk();
  const { client, row: library } = desk;
  const { side } = texts;
  const place = useRef<HTMLElement>(null);
  useKeptFocus(place);
  const group = useRef<HTMLDivElement>(null);
  const [words, setWords] = useState("");
  const [stop, setStop] = useState<string | null>(null);
  const latest = useRef({ chosen, onTags });
  latest.current = { chosen, onTags };
  const answer = useAnswer(client, { ask: "tags", library: library.library, scope });
  const rows = useLast(answer) ?? [];
  const all = shownTags(rows, chosen, words);
  const shown = listed(all, chosen);
  const tabbed = shown.some(({ tag }) => tag === stop) ? stop : shown[0]?.tag;
  const [over, setOver] = useState<string | null>(null);
  const canDrop = (event: DragEvent) =>
    library.rights.records &&
    isFrom(event.dataTransfer, library.library) &&
    event.dataTransfer.types.includes(DRAGGED);
  const drop = async (event: DragEvent, tag: string) => {
    setOver(null);
    if (!canDrop(event)) {
      return;
    }
    event.preventDefault();
    const chosen = await droppedOf(client, event.dataTransfer.getData(DRAGGED));
    const changed = await tagAll({ client, library: library.library }, chosen, tag);
    desk.say(told(changed, (n) => texts.act.done.tagged(n, spaced(tag, 60))));
  };

  const paint = async ({ tag, color }: TagRow, value: Commands["tag.color"]["color"]) => {
    if (color.text === "here") {
      const at = { client, library: library.library };
      const why = whyOf(
        await store(at, { type: "tag.color", tag, color: value, base: color.base }),
      );
      desk.say(why ?? texts.act.done.colour(spaced(tag, 60)));
    }
  };
  const without = (tag: string, next: readonly string[] = []) => {
    const { chosen, onTags } = latest.current;
    if (chosen.includes(tag)) {
      onTags([...new Set(chosen.flatMap((one) => (one === tag ? next : one)))]);
    }
  };
  const rename = ({ tag }: TagRow) =>
    desk.dialog(
      <RenameTagDialog
        tag={tag}
        onName={async (renamed, name) => {
          const changed = await renamed.save(name);
          const next = cleaned(name);
          if (changed.why === null && next !== tag) {
            desk.say(retold(changed, tag, next));
            if (changed.count > 0) {
              without(tag, [next]);
            }
          }
          return changed.why;
        }}
      />,
    );
  const erase = ({ tag }: TagRow) =>
    desk.dialog(
      <DeleteTagDialog
        tag={tag}
        onDelete={async (found) => {
          const at = { client, library: library.library };
          const changed = await removeTag(at, tag, found);
          if (changed.why === null) {
            desk.say(retold(changed, tag, null));
            without(tag);
          }
          return changed.why;
        }}
      />,
    );
  const showActions = (row: TagRow, at: Element) =>
    desk.menu(underOf(at), side.actions(spaced(row.tag, 60)), [
      { label: side.rename, run: () => rename(row) },
      ...Object.entries(shared.tagColours).map(([colour, label]) => ({
        label,
        mark: <Swatch colour={colour} />,
        run: () => void paint(row, colour as `#${string}`),
      })),
      { label: side.noColour, mark: <Swatch colour={null} />, run: () => void paint(row, null) },
      { label: side.deleteTag, isDanger: true, run: () => erase(row) },
    ]);
  return (
    <section ref={place} tabIndex={-1} aria-label={side.tags} className="side-tags">
      <div className="side-head">
        <h2>{side.tags}</h2>
        {chosen.length > 0 && (
          <button type="button" className="text-button" onClick={() => onTags([])}>
            {side.clear}
          </button>
        )}
      </div>
      {rows.length === 0 && chosen.length === 0 && <p className="quiet">{side.noTags}</p>}
      {(rows.length > 12 || words !== "") && (
        <input
          type="search"
          className="side-filter"
          aria-label={side.filter}
          placeholder={side.filter}
          value={words}
          onChange={({ target }) => setWords(target.value)}
        />
      )}
      <div
        ref={group}
        role="toolbar"
        aria-orientation="vertical"
        aria-label={side.tags}
        className="tree"
        onKeyDown={(event) => moveIn(group, event)}
      >
        {shown.map((row) => {
          const { tag, items } = row;
          const isChosen = chosen.includes(tag);
          const name = spaced(tag, 200);
          return (
            <div
              key={tag}
              className={over === tag ? "side-row tag-row drop-now" : "side-row tag-row"}
            >
              <button
                type="button"
                data-stop={tag}
                tabIndex={tag === tabbed ? 0 : -1}
                aria-pressed={isChosen}
                aria-label={side.tag(name, items)}
                className="tag-button"
                onFocus={() => setStop(tag)}
                onClick={() =>
                  onTags(isChosen ? chosen.filter((one) => one !== tag) : [...chosen, tag])
                }
                onKeyDown={(event) => {
                  if (library.rights.records && isMenuKey(event)) {
                    event.preventDefault();
                    showActions(row, event.currentTarget);
                  } else if (library.rights.records && event.key === "F2") {
                    event.preventDefault();
                    rename(row);
                  }
                }}
                onContextMenu={(event) => {
                  if (library.rights.records) {
                    event.preventDefault();
                    event.currentTarget.focus();
                    showActions(row, event.currentTarget);
                  }
                }}
                onDragOver={(event) => {
                  if (canDrop(event)) {
                    event.preventDefault();
                    setOver(tag);
                  }
                }}
                onDragLeave={() => setOver(null)}
                onDrop={(event) => void drop(event, tag)}
              >
                <Swatch colour={colourOf(row)} />
                <bdi className="side-name" title={spaced(tag)}>
                  {name}
                </bdi>
                <span className="about">{items.toLocaleString("en")}</span>
              </button>
              {library.rights.records && (
                <button
                  type="button"
                  className="icon-button side-more"
                  tabIndex={-1}
                  aria-label={side.actions(name)}
                  title={side.actions(spaced(tag))}
                  onClick={({ currentTarget }) => showActions(row, currentTarget)}
                >
                  ⋯
                </button>
              )}
            </div>
          );
        })}
      </div>
      {all.length > shown.length && <p className="quiet">{side.more(all.length - shown.length)}</p>}
    </section>
  );
}
