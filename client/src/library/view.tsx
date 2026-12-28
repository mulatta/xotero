import { type DragEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { itemTypes, limits, type RecordId } from "../api/generated.ts";
import type { Chosen } from "../core/read/chosen.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Scope } from "../core/scope.ts";
import type { Client, Found } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { untilInput } from "../ui/inputs.ts";
import { useAnswer } from "../ui/live.ts";
import { type Choice, Menu, MenuButton, type Point } from "../ui/menu.tsx";
import { afterPress } from "../ui/press.ts";
import { shared } from "../ui/texts.ts";
import { textsOf } from "../ui/typing.ts";
import { ask } from "./ask.ts";
import { type Desk, DeskProvider } from "./desk.ts";
import { LinkDialog, PickCollection, PurgeDialog, SureDialog } from "./dialogs.tsx";
import {
  addFiles,
  type Changed,
  collect,
  createItem,
  createLink,
  createNote,
  told,
  trash,
} from "./edits.ts";
import { AddByIdentifier, AddFromFile, type Adding } from "./incoming.tsx";
import { lateReader } from "../reader/dialog.tsx";
import { chosenOf, List, type Order, orderOf, type Sort, useChosen, useOrder } from "./list.tsx";
import { whyNot } from "./may.ts";
import { ExportDialog } from "./outgoing.tsx";
import { lateEditor } from "./note-part.tsx";
import { Pane } from "./pane.tsx";
import { plain, whole } from "./plain.ts";
import {
  found as foundAt,
  nothing,
  only,
  type Selection,
  type Wish,
  writing,
} from "../ui/selection.ts";
import { Side } from "./side.tsx";
import { texts } from "./texts.ts";

const MESSAGE = 8_000;
const PURGED = 5_000;

interface Look {
  readonly scope: Scope;
  readonly tags: readonly string[];
  readonly match: string;
  readonly sort: Sort;
  readonly down: boolean;
}

interface InFiles {
  readonly words: string;
  readonly found: Found | null;
}

type Act = Choice & { readonly icon?: "trash" | "restore" };
type Work = (picked: Selection, chosen: readonly Chosen[]) => unknown;

const first: Look = { scope: "all", tags: [], match: "", sort: "title", down: false };
const encoder = new TextEncoder();

function useMessage(): readonly [ReactNode, (said: ReactNode) => void] {
  const [message, setMessage] = useState<ReactNode>(null);
  useEffect(() => {
    if (message === null) {
      return;
    }
    let isDue = true;
    const timer = setTimeout(() => afterPress(() => isDue && setMessage(null)), MESSAGE);
    return () => {
      isDue = false;
      clearTimeout(timer);
    };
  }, [message]);
  return [message, setMessage];
}

export function LibraryView({
  client,
  row,
  side,
  onDecide,
  onListed,
}: {
  client: Client;
  row: LibraryRow;
  side: Element | null;
  onDecide: (file?: RecordId) => void;
  onListed: () => void;
}) {
  const { library, rights } = row;
  const { records: canEdit, readFiles: canSearchFiles, files: canFile } = rights;
  const limit = whyNot(row);
  const at = { client, library };
  const [look, setLook] = useState(first);
  const [typedWords, setTypedWords] = useState("");
  const [inFiles, setInFiles] = useState<InFiles | null>(null);
  const [selection, setSelection] = useState<Selection>(nothing);
  const latest = useRef(selection);
  latest.current = selection;
  const [dialog, showDialog] = useState<ReactNode>(null);
  const opened = useRef<ReactNode>(null);
  const setDialog = (node: ReactNode) => {
    opened.current = node;
    showDialog(node);
  };
  const [menu, setMenu] = useState<{ at: Point; label: string; choices: readonly Choice[] } | null>(
    null,
  );
  const [message, say] = useMessage();
  const [isDropping, setIsDropping] = useState(false);
  const [wish, setWish] = useState<Wish | null>(null);
  const want = (next: Wish | null) => {
    if (next === null || next.standing() !== "gone") {
      setWish(next);
    }
  };
  const grid = useRef<HTMLTableElement>(null);
  const pane = useRef<HTMLElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const heading = useId();
  const collections = useAnswer(client, { ask: "collections", library }) ?? [];
  const typed = textsOf(client, library);

  const found = inFiles?.found?.attachments ?? null;
  const wanted: Order = orderOf(library, found === null ? look.scope : { records: found }, {
    tags: found === null ? look.tags : [],
    match: found === null ? look.match : "",
    sort: look.sort,
    down: look.down,
  });
  const asked = useOrder(client, wanted);
  const order = asked?.order ?? wanted;
  const counted = useAnswer(client, { ask: "list", ...order, from: 0, to: 0 });
  const total = counted?.total ?? asked?.total ?? null;
  const shown = useChosen(client, order, selection, counted);
  const isBusy = JSON.stringify(order) !== JSON.stringify(wanted) || total === null;
  const isEmpty = total === 0 && !isBusy;
  useEffect(() => {
    if (isEmpty) {
      onListed();
    }
  }, [isEmpty, onListed]);

  const toList = () => {
    setTimeout(() => grid.current?.focus({ preventScroll: true }));
  };
  const change = (next: Partial<Look>) => {
    setLook({ ...look, ...next });
    setInFiles(null);
  };
  const go = (scope: Scope) => {
    setSelection(nothing);
    const isElsewhere = found !== null || JSON.stringify(scope) !== JSON.stringify(look.scope);
    if (isElsewhere) {
      setTypedWords("");
    }
    change(isElsewhere ? { scope, match: "", tags: [] } : {});
  };
  const show = (record: RecordId) => setSelection(only({ record, index: -1 }));
  const desk: Desk = useMemo(
    () => ({
      client,
      row,
      typed,
      dialog: setDialog,
      close: () => setDialog(null),
      hasDialog: () => opened.current !== null,
      menu: (at, label, choices) => setMenu({ at, label, choices }),
      say,
      show,
      toList,
      decide: onDecide,
    }),
    [client, row, typed, say, onDecide],
  );

  const inTrash = found === null && look.scope === "trash";
  const place =
    typeof look.scope === "object" && "collection" in look.scope ? look.scope.collection : null;
  const shelf = found === null ? place : null;
  const shelfName = collections.find(({ record }) => record === shelf)?.name;
  const { side: sides, act, search, list } = texts;
  const label =
    found !== null && inFiles !== null
      ? search.found(total ?? 0, inFiles.words)
      : look.scope === "unfiled"
        ? sides.unfiled
        : look.scope === "trash"
          ? sides.trash
          : shelf === null
            ? sides.all
            : null;
  const name = label ?? (plain(shelfName ?? "") || list.untitled);
  const wholeName = whole(label ?? shelfName ?? "") || list.untitled;

  const tell = (changed: Changed, done: (n: number) => string) => say(told(changed, done));
  const goneOf = (picked: Selection, chosen: readonly Chosen[]): Selection => ({
    ...picked,
    records: new Set(chosen.map(({ record }) => record)),
  });
  const afterRemoval = async ({ active, records }: Selection): Promise<RecordId | null> => {
    if (active === null) {
      return null;
    }
    const from = Math.max(0, active.index);
    const part = (from: number, to: number) =>
      ask(client, { ask: "ids", ...order, from: Math.max(0, from), to });
    const stays = (record: RecordId) => !records.has(record);
    const next = (await part(from, from + records.size + 1)).find(stays);
    return next ?? (await part(from - records.size - 1, from)).findLast(stays) ?? null;
  };
  const removing = async (
    picked: Selection,
    gone: Selection,
    work: (records: readonly RecordId[]) => Promise<Changed>,
    done: (n: number) => string,
  ) => {
    const next = await afterRemoval(gone);
    const changed = await work([...gone.records]);
    if (latest.current.records === picked.records) {
      if (changed.why === null) {
        setSelection(next === null ? nothing : only({ record: next, index: -1 }));
      }
      toList();
    }
    tell(changed, done);
  };
  const setTrashed =
    (trashed: boolean): Work =>
    async (picked, chosen) => {
      const done = trashed ? act.done.trash : act.done.restore;
      const work = (records: readonly RecordId[]) => trash(at, records, trashed);
      await removing(picked, goneOf(picked, chosen), work, done);
    };
  const askToPurge: Work = (picked, chosen) => {
    const gone = goneOf(picked, chosen);
    if (gone.records.size > PURGED) {
      say(act.tooMany(PURGED));
    } else {
      setDialog(
        <PurgeDialog
          records={[...gone.records]}
          onPurge={(work) => removing(picked, gone, work, act.done.purge)}
        />,
      );
    }
  };
  const collectInto = async (chosen: readonly Chosen[], collection: RecordId) => {
    const { count, refused, why } = await collect(at, chosen, collection, true);
    const name = collections.find(({ record }) => record === collection)?.name ?? "";
    const done = (shown: string) => act.done.collect(count, shown || list.untitled);
    const rest = told({ count: 0, refused, why }, () => "");
    say(
      count === 0 ? (
        rest
      ) : (
        <>
          <span className="confirmed" title={done(whole(name))}>
            {done(plain(name))}
          </span>
          {rest}
        </>
      ),
    );
  };
  const uncollect =
    (collection: RecordId): Work =>
    async (picked, chosen) => {
      const work = () => collect(at, chosen, collection, false);
      await removing(picked, goneOf(picked, chosen), work, act.done.uncollect);
    };
  const askToUncollect =
    (collection: RecordId): Work =>
    (picked, chosen) => {
      const gone = goneOf(picked, chosen);
      setDialog(
        <SureDialog
          title={texts.ask.uncollect.title(
            gone.records.size,
            plain(shelfName ?? "", 80) || list.untitled,
          )}
          lines={[texts.ask.uncollect.text(gone.records.size)]}
          confirm={act.uncollect}
          onConfirm={() =>
            removing(picked, gone, () => collect(at, chosen, collection, false), act.done.uncollect)
          }
        />,
      );
    };
  const askForCollection = (picked: Selection) => {
    const chosen = chosenOf(client, order, picked.records);
    setDialog(
      <PickCollection
        title={act.collect}
        confirm={texts.ask.add}
        rows={collections}
        onPick={async (collection) =>
          collection === null ? undefined : collectInto(await chosen, collection)
        }
      />,
    );
  };
  const askToExport = () =>
    setDialog(
      <ExportDialog
        chosen={[...shown.records]}
        shelf={shelf === null ? null : { record: shelf, name: plain(shelfName ?? "", 80) }}
      />,
    );
  const isSome = shown.records.size > 0;
  const worksOf = (): (Omit<Act, "run"> & { readonly work: Work })[] =>
    !canEdit
      ? []
      : inTrash
        ? [
            { label: act.restore, work: setTrashed(false), icon: "restore" },
            { label: act.purge, work: askToPurge, isDanger: true },
          ]
        : [
            ...(shelf === null ? [] : [{ label: act.uncollect, work: uncollect(shelf) }]),
            { label: act.trash, work: setTrashed(true), icon: "trash" },
          ];
  const choicesOf = (picked: Selection): Act[] => [
    ...(canEdit && !inTrash && collections.length > 0
      ? [{ label: act.collect, run: () => askForCollection(picked) }]
      : []),
    ...worksOf().map(({ work, ...choice }) => ({
      ...choice,
      run: async () => {
        const chosen = await chosenOf(client, order, picked.records);
        if (chosen.length > 0) {
          await work(picked, chosen);
        }
      },
    })),
  ];

  const choices = choicesOf(selection);

  const showNew = (record: RecordId, isItem: boolean, isStill: () => boolean, isWrite = false) => {
    if (!isStill()) {
      return;
    }
    setTypedWords("");
    setLook((now) => {
      const isHere = now.scope !== "trash" && (isItem || typeof now.scope === "string");
      return { ...now, scope: isHere ? now.scope : "all", match: "", tags: [] };
    });
    setInFiles(null);
    show(record);
    if (isWrite) {
      want(writing(record, isStill));
    }
  };
  const add = async (files: readonly File[]) => {
    if (files.length === 0) {
      return;
    }
    const isStill = untilInput();
    const added = await addFiles(at, null, files);
    if (added.last !== null) {
      showNew(added.last, false, isStill);
    }
    tell(added, act.done.files);
  };
  const typedIdentifiers = useRef("");
  const adding: Adding = {
    place,
    onAdded: (added) => {
      if (added.last !== null) {
        showNew(added.last, true, untilInput());
      }
      tell(added, texts.incoming.added);
    },
  };
  const newChoices: Choice[] = [
    {
      label: texts.incoming.byIdentifier,
      run: () => setDialog(<AddByIdentifier {...adding} typed={typedIdentifiers} />),
    },
    {
      label: texts.incoming.byFile,
      run: () => setDialog(<AddFromFile {...adding} />),
    },
    ...itemTypes.map((type) => ({
      label: shared.types[type],
      run: async () => {
        const isStill = untilInput();
        const { item, why } = await createItem(at, type, place);
        if (why !== null) {
          say(why);
          return;
        }
        showNew(item, true, isStill, true);
      },
    })),
    {
      label: texts.note.create,
      run: async () => {
        const isStill = untilInput();
        const { note, why } = await createNote(at, null);
        if (why !== null) {
          say(why);
          return;
        }
        showNew(note, false, isStill, true);
      },
    },
    ...(canFile ? [{ label: act.file, run: () => chooser.current?.click() }] : []),
    {
      label: act.link,
      run: () =>
        setDialog(
          <LinkDialog
            onAdd={async (link) => {
              const isStill = untilInput();
              const { attachment, why } = await createLink(at, null, link);
              if (why === null) {
                showNew(attachment, false, isStill);
              }
              return why;
            }}
          />,
        ),
    },
  ];
  const isSearching = inFiles !== null && inFiles.found === null;
  const searchFiles = async () => {
    const words = typedWords.trim();
    if (isSearching) {
      return;
    }
    const isLong = encoder.encode(words).length > limits.searchBytes;
    if (words === "" || isLong) {
      say(isLong ? search.long : null);
      return;
    }
    say(null);
    setInFiles({ words, found: null });
    const answer = await client.search(library, words);
    setInFiles((now) =>
      now?.words === words && now.found === null ? { words, found: answer } : now,
    );
    if (answer.attachments !== null) {
      setSelection(nothing);
    }
  };
  const state = useAnswer(client, { ask: "state" });
  const isOnlyHere = state?.stored === false && !isBusy;
  useEffect(() => {
    if (isOnlyHere) {
      void lateEditor.load();
      void lateReader.load();
    }
  }, [isOnlyHere]);
  const whyNoFiles = (): string | null => {
    if (inFiles?.found?.attachments !== null) {
      return null;
    }
    const { why } = inFiles.found;
    if (why === "not reached" && state?.online === false) {
      return search.offline;
    }
    return why in search ? search[why as "slow"] : search.stopped;
  };
  const refusal = inFiles === null ? null : whyNoFiles();
  const isNarrowed = look.match.trim() !== "" || look.tags.length > 0;
  const { empty } = list;
  const nothingHere =
    found !== null || isNarrowed
      ? empty.narrowed
      : shelf !== null
        ? empty.collection
        : empty[look.scope as "all" | "unfiled" | "trash"];

  const isFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const canDrop = (event: DragEvent) => canFile && !inTrash && isFiles(event);
  return (
    <DeskProvider value={desk}>
      {side !== null &&
        createPortal(
          <Side
            collections={collections}
            scope={found === null ? look.scope : null}
            tags={look.tags}
            onScope={go}
            onTags={(tags) => change({ tags })}
            onCollect={collectInto}
          />,
          side,
        )}
      <div className="library">
        <section className="library-list" aria-labelledby={heading}>
          {limit !== null && (
            <p className="limit" role="status">
              {limit}
            </p>
          )}
          <div className="toolbar">
            <h2 id={heading} className={found === null ? undefined : "whole"} title={wholeName}>
              <bdi>{name}</bdi>
            </h2>
            {found !== null && (
              <Button
                variant="outline"
                onClick={() => {
                  setInFiles(null);
                  toList();
                }}
              >
                {search.close}
              </Button>
            )}
            {canEdit && !inTrash && (
              <MenuButton label={act.create} name={act.createLabel} choices={newChoices} />
            )}
            <Button variant="outline" onClick={askToExport}>
              {texts.outgoing.open}
            </Button>
            <search>
              <form
                className="search"
                onSubmit={(event) => {
                  event.preventDefault();
                  void searchFiles();
                }}
              >
                <input
                  type="search"
                  aria-label={search.label}
                  placeholder={search.hint}
                  value={typedWords}
                  onChange={({ target }) => {
                    setTypedWords(target.value);
                    change({ match: target.value });
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                      return;
                    }
                    if (event.key === "ArrowDown" || event.key === "Enter") {
                      event.preventDefault();
                      grid.current?.focus();
                    }
                  }}
                />
                {typedWords.trim() !== "" && canSearchFiles && (
                  <Button
                    type="submit"
                    variant="outline"
                    title={search.filesHint}
                    aria-disabled={isSearching}
                  >
                    {search.files}
                  </Button>
                )}
              </form>
            </search>
            {choices.length > 0 && (
              <div className="toolbar-actions" role="toolbar" aria-label={act.actions}>
                {choices.map(({ label, run, isDanger, icon }) => (
                  <Button
                    key={label}
                    variant={isDanger ? "destructive" : "outline"}
                    disabled={!isSome}
                    aria-label={icon && label}
                    title={icon && label}
                    onClick={run}
                  >
                    {icon === undefined ? label : <span className={`act-icon act-icon-${icon}`} />}
                  </Button>
                ))}
              </div>
            )}
          </div>
          {refusal !== null && (
            <p className="refusal" role="alert">
              {refusal}
            </p>
          )}
          {found !== null && inFiles?.found?.attachments !== null && inFiles?.found?.more && (
            <p className="refusal" role="status">
              {search.more}
            </p>
          )}
          <section
            aria-label={list.label(name)}
            className={isDropping ? "drop drop-now" : "drop"}
            onDragOver={(event) => {
              if (canDrop(event)) {
                event.preventDefault();
                setIsDropping(true);
              }
            }}
            onDragLeave={() => setIsDropping(false)}
            onDrop={(event) => {
              setIsDropping(false);
              if (canDrop(event)) {
                event.preventDefault();
                void add([...event.dataTransfer.files]);
              }
            }}
          >
            <List
              client={client}
              order={order}
              begin={asked?.rows ?? []}
              total={total ?? 0}
              isBusy={isBusy}
              name={name}
              selection={selection}
              entries={shown}
              grid={grid}
              isDraggable={canEdit && !inTrash}
              onSelect={setSelection}
              onShown={onListed}
              onFound={(row) => setSelection((now) => foundAt(now, row))}
              onSort={(sort) =>
                setLook({
                  ...look,
                  sort,
                  down: sort === look.sort ? !look.down : sort === "added",
                })
              }
              onOpen={want}
              onDelete={(picked, chosen) =>
                canEdit && shelf !== null
                  ? askToUncollect(shelf)(picked, chosen)
                  : worksOf().at(-1)?.work(picked, chosen)
              }
              onMenu={(at, chosen) => {
                const choices = choicesOf(chosen);
                if (choices.length > 0 && chosen.records.size > 0) {
                  desk.menu(at, act.actions, choices);
                }
              }}
            />
            {isEmpty && <p className="empty">{nothingHere}</p>}
          </section>
          <footer className="status">
            <span>{total !== null && list.count(total)}</span>
            {shown.records.size > 1 && <span>{list.selected(shown.records.size)}</span>}
            <span role="status">{isSearching ? search.asking : message}</span>
          </footer>
        </section>
        <Pane
          pane={pane}
          selection={shown}
          order={order}
          collections={collections}
          canTag={canEdit && !inTrash}
          wish={wish}
          onWish={want}
        />
        {canFile && (
          <input
            ref={chooser}
            type="file"
            multiple
            hidden
            aria-label={act.file}
            onChange={({ target }) => {
              const files = [...(target.files ?? [])];
              target.value = "";
              void add(files);
            }}
          />
        )}
      </div>
      {dialog}
      {menu !== null && <Menu {...menu} onClose={() => setMenu(null)} />}
    </DeskProvider>
  );
}
