import {
  type DragEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { itemTypes, type LibraryId, limits, type RecordId } from "../api/generated.ts";
import type { Chosen } from "../core/read/chosen.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Spot } from "../core/scope.ts";
import type { Client, Found } from "../host/tab.ts";
import { format, type Here, type InLibrary } from "../ui/address.ts";
import { Button } from "../ui/button.tsx";
import { untilInput } from "../ui/inputs.ts";
import { useAnswer } from "../ui/live.ts";
import { type Choice, Menu, MenuButton, type Point } from "../ui/menu.tsx";
import { afterPress } from "../ui/press.ts";
import { shared } from "../ui/texts.ts";
import { textsOf } from "../ui/typing.ts";
import { lostIn, nearest } from "./arrival.ts";
import { ask } from "./ask.ts";
import { copyTo, duplicate, type Target, toldCopy } from "./copying.ts";
import { type Desk, DeskProvider, type Draft } from "./desk.ts";
import { LinkDialog, PickCollection, PickLibrary, PurgeDialog, SureDialog } from "./dialogs.tsx";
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
import { reading } from "./file.tsx";
import { AddByIdentifier, AddFromFile, type Adding } from "./incoming.tsx";
import { lateReader } from "../reader/dialog.tsx";
import {
  chosenOf,
  draggedFrom,
  droppedOf,
  List,
  type Order,
  orderOf,
  type Sort,
  useChosen,
  useOrder,
} from "./list.tsx";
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
  soleOf,
  type Wish,
  writing,
} from "../ui/selection.ts";
import { Side } from "./side.tsx";
import { texts } from "./texts.ts";

const MESSAGE = 8_000;
const PURGED = 5_000;

interface Look {
  readonly tags: readonly string[];
  readonly match: string;
  readonly sort: Sort;
  readonly down: boolean;
}

interface InFiles {
  readonly words: string;
  readonly found: Found | null;
}

interface Left {
  readonly from: InLibrary;
  readonly to: string;
  readonly arrival: number;
  readonly isStill: () => boolean;
}

type Act = Choice & { readonly icon?: "trash" | "restore" };
type Work = (picked: Selection, chosen: readonly Chosen[]) => unknown;

export type Copier = (to: LibraryId, dragged: string) => void;

const first: Look = { tags: [], match: "", sort: "title", down: false };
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

const selectionOf = (entry: RecordId | null): Selection =>
  entry === null ? nothing : only({ record: entry, index: -1 });

export function LibraryView({
  client,
  row,
  here,
  address,
  arrival,
  side,
  targets,
  copier,
  onDecide,
  onListed,
}: {
  client: Client;
  row: LibraryRow;
  here: Here;
  address: InLibrary;
  arrival: number;
  side: Element | null;
  targets: readonly Target[];
  copier: RefObject<Copier | null>;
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
  const { spot, files } = address;
  const unfilter = () => {
    setTypedWords("");
    setLook((now) => ({ ...now, match: "", tags: [] }));
  };
  const spotKey = JSON.stringify(spot);
  const [lookAt, setLookAt] = useState(spotKey);
  if (lookAt !== spotKey) {
    setLookAt(spotKey);
    unfilter();
  }
  const [selection, setSelection] = useState<Selection>(nothing);
  const awaited = useRef(address.entry);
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
  const state = useAnswer(client, { ask: "state" });

  const searched = inFiles?.words === files ? inFiles : null;
  const found = searched?.found?.attachments ?? null;
  const wanted: Order = orderOf(library, found === null ? spot : { records: found }, {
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
  const ours = (): InLibrary | null => {
    const now = here.get().address;
    return now.at === "library" && now.library === address.library ? now : null;
  };
  const change = (next: Partial<Look>) => {
    setLook({ ...look, ...next });
    const now = ours();
    if (now?.files != null) {
      if (found === null) {
        awaited.current = null;
      }
      here.fix({ ...now, files: null, ...(found === null && { entry: null, reading: null }) });
    }
  };
  const goTo = (more: Partial<InLibrary>) => {
    const now = ours();
    if (now !== null) {
      here.go({ ...now, ...more });
    }
  };
  const go = (scope: Spot) => {
    setSelection(nothing);
    if (found !== null) {
      unfilter();
    }
    const now = ours();
    if (now?.files === null && JSON.stringify(now.spot) === JSON.stringify(scope)) {
      here.fix({ ...now, entry: null });
    } else {
      goTo({ spot: scope, files: null, entry: null, reading: null });
    }
  };
  const lookInFiles = async (words: string) => {
    setInFiles({ words, found: null });
    const answer = await client.search(library, words);
    setInFiles((now) =>
      now?.words === words && now.found === null ? { words, found: answer } : now,
    );
  };
  useEffect(() => {
    if (files !== null && inFiles?.words !== files) {
      void lookInFiles(files);
    }
  }, [files]);
  const opener = useRef<HTMLElement | null>(null);
  const [readable, setReadable] = useState<RecordId | null>(null);
  const read = (attachment: RecordId, from: HTMLElement | null) => {
    opener.current = from;
    setReadable(attachment);
    goTo({ reading: attachment });
  };
  const closeReader = () => {
    setReadable(null);
    const now = ours();
    if (now !== null) {
      here.back({ ...now, reading: null });
    }
  };
  const sole = soleOf(shown);
  useEffect(() => {
    const now = ours();
    const isWaiting = awaited.current !== null;
    if (now === null || (isWaiting ? sole === null : now.reading !== null)) {
      return;
    }
    awaited.current = null;
    if (now.entry !== sole || isWaiting) {
      const reading = isWaiting ? null : now.reading;
      here.fix({ ...now, entry: sole, files: sole && !found ? null : now.files, reading });
    }
  }, [sole]);
  const checked = useRef(0);
  const spotNow = JSON.stringify([spot, files]);
  const spotBefore = useRef(spotNow);
  useEffect(() => {
    setMenu(null);
    const isKept =
      address.entry !== null && shown.records.has(address.entry) && spotBefore.current === spotNow;
    awaited.current = isKept ? null : address.entry;
    const now = ours();
    if (!isKept) {
      setSelection(nothing);
    } else if (now !== null && now.reading === null && now.entry !== sole) {
      here.fix({ ...now, entry: sole });
    }
    if (files !== null) {
      setTypedWords(files);
      setLook((now) => ({ ...now, match: files }));
    }
    if (address.reading !== readable) {
      setReadable(null);
    }
  }, [arrival]);
  useEffect(() => {
    spotBefore.current = spotNow;
  });
  const place = typeof spot === "object" ? spot.collection : null;
  const isSure = files === null || found !== null;
  const held = useRef<Draft | null>(null);
  const mayLeave = () => !held.current?.holds() || held.current.mayDiscard();
  useEffect(() => here.hold(mayLeave), [here]);
  const left = useRef<Left | null>(null);
  const isFallen = left.current?.arrival === arrival && left.current.to === format(address);
  const aim = isFallen && left.current !== null ? left.current.from : address;
  const aimed = typeof aim.spot === "object" ? aim.spot.collection : null;
  const isInTree = collections.some(({ record }) => record === aimed);
  const watched = [aim.entry, aim.reading].filter((record) => record !== null);
  const cells = useAnswer(client, { ask: "cell", library, records: watched, cell: "trashed" });
  const fates = `${watched}|${JSON.stringify(cells)}|${isInTree}`;
  const seen = useRef(fates);
  const isFree = dialog === null;
  const isListedSince = (state?.listed ?? 0) >= here.get().since;
  useEffect(() => {
    const isFirst = checked.current !== arrival;
    if (!isFirst && !isFree) {
      return;
    }
    const isChanged = seen.current !== fates && cells !== undefined;
    seen.current = fates;
    if (isFirst ? !isSure : !isChanged) {
      return;
    }
    const { since } = here.get();
    const isCurrent = async () => {
      const { listed } = await ask(client, { ask: "state" });
      const rows = await ask(client, { ask: "libraries" });
      const isFresh = arrival > 1 || (listed ?? 0) >= since;
      return isFresh && rows.some((each) => each.library === library && each.current);
    };
    const lostOf = (target: InLibrary, isListed: (entry: RecordId) => Promise<boolean>) =>
      lostIn(
        target,
        ask(client, { ask: "collections", library }),
        (record) => ask(client, { ask: "record", library, record }),
        row.rights.readFiles,
        isListed,
      );
    void (isFirst ? isCurrent() : Promise.resolve(true)).then(async (isCurrent) => {
      const lost = await lostOf(
        address,
        async (record) =>
          (!isFirst && address.reading === null) ||
          (await ask(client, { ask: "place", ...wanted, record })) !== null,
      );
      const isOpening = checked.current !== arrival;
      if (here.get().arrival !== arrival || (isOpening && lost !== null && !isCurrent)) {
        return;
      }
      checked.current = arrival;
      const now = ours();
      const next = now === null || lost === null ? null : nearest(now, lost, address);
      const isBack =
        now !== null &&
        left.current?.arrival === arrival &&
        left.current.to === format(now) &&
        left.current.isStill();
      const back = isBack ? left.current : null;
      if (next !== null) {
        if (next.reading === now?.reading || (await mayLeave())) {
          here.fix(next, lost ?? undefined);
          if (!isOpening && now !== null) {
            const to = format(next);
            const after = here.get().arrival;
            left.current = { from: back?.from ?? now, to, arrival: after, isStill: untilInput() };
          }
        }
        return;
      }
      if (!isOpening) {
        if (back === null) {
          left.current = null;
        } else if ((await lostOf(back.from, async () => true)) === null) {
          if (left.current === back && back.isStill() && here.get().arrival === arrival) {
            left.current = null;
            here.fix(back.from, null);
          }
        }
        return;
      }
      const isAwaited = awaited.current !== null;
      awaited.current = null;
      const { entry, reading } = address;
      if (lost !== null || now?.entry !== entry || now.spot !== spot) {
        return;
      }
      if (isAwaited) {
        setSelection(selectionOf(entry));
      }
      if (reading !== null && now.reading === reading) {
        opener.current = null;
        setReadable(reading);
      }
    });
  }, [arrival, fates, isSure, row.current, isFree, isListedSince]);
  const toEntry = (record: RecordId, isAway: (spot: Spot) => boolean) => {
    unfilter();
    const now = ours();
    if (now !== null) {
      const spot = isAway(now.spot) ? "all" : now.spot;
      if (spot !== now.spot || now.files !== null) {
        here.go({ ...now, spot, files: null, entry: record, reading: null });
      }
    }
    setSelection(selectionOf(record));
  };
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
      read,
      show: (record) => toEntry(record, () => true),
      toList,
      decide: onDecide,
      hold: (draft) => {
        held.current = draft;
        return () => {
          held.current = null;
        };
      },
    }),
    [client, row, typed, say, onDecide],
  );

  const inTrash = found === null && spot === "trash";
  const shelf = found === null ? place : null;
  const shelfName = collections.find(({ record }) => record === shelf)?.name;
  const { side: sides, act, search, list } = texts;
  const label =
    found !== null && searched !== null
      ? search.found(total ?? 0, searched.words)
      : spot === "unfiled"
        ? sides.unfiled
        : spot === "trash"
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
  const duplicateOf = async (picked: Selection) => {
    const isStill = untilInput();
    const [one, ...more] = await chosenOf(client, order, picked.records);
    if (one === undefined || more.length > 0) {
      return;
    }
    const { item, why } = await duplicate(at, one.record, shelf);
    if (item === null) {
      say(why);
      return;
    }
    showNew(item, shelf !== null, isStill, true);
  };
  const copyInto = (to: Target, chosen: Promise<readonly Chosen[]>) =>
    client.saving(
      (async () => {
        const records = (await chosen).map(({ record }) => record);
        if (records.length > 0) {
          say(toldCopy(await copyTo(client, library, to.library, records), to.name));
        }
      })(),
    );
  useEffect(() => {
    copier.current = (to, dragged) => {
      const target = targets.find(({ library }) => library === to);
      if (target !== undefined && draggedFrom(dragged) === library) {
        void copyInto(target, droppedOf(client, dragged));
      }
    };
    return () => {
      copier.current = null;
    };
  });
  const askToCopy = (picked: Selection) => {
    const chosen = chosenOf(client, order, picked.records);
    setDialog(<PickLibrary rows={targets} onPick={(to) => copyInto(to, chosen)} />);
  };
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
  const menuOf = async (picked: Selection): Promise<Act[]> => {
    if (inTrash) {
      return choicesOf(picked);
    }
    const [one, ...more] = canEdit ? await chosenOf(client, order, picked.records) : [];
    return [
      ...(one?.kind === "item" && more.length === 0
        ? [{ label: act.duplicate, run: () => duplicateOf(picked) }]
        : []),
      ...(targets.length > 0 ? [{ label: texts.copy.act, run: () => askToCopy(picked) }] : []),
      ...choicesOf(picked),
    ];
  };

  const showNew = (record: RecordId, isItem: boolean, isStill: () => boolean, isWrite = false) => {
    if (!isStill()) {
      return;
    }
    toEntry(record, (spot) => spot === "trash" || (!isItem && typeof spot === "object"));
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
  const isSearching = files !== null && !searched?.found;
  const searchFiles = () => {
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
    if (words !== files) {
      setSelection(nothing);
      goTo({ files: words, entry: null, reading: null });
    }
    void lookInFiles(words);
  };
  const isOnlyHere = state?.stored === false && !isBusy;
  useEffect(() => {
    if (isOnlyHere) {
      void lateEditor.load();
      void lateReader.load();
    }
  }, [isOnlyHere]);
  const whyNoFiles = (): string | null => {
    if (searched?.found?.attachments !== null) {
      return null;
    }
    const { why } = searched.found;
    if (why === "not reached" && state?.online === false) {
      return search.offline;
    }
    return why in search ? search[why as "slow"] : search.stopped;
  };
  const refusal = whyNoFiles();
  const isNarrowed = look.match.trim() !== "" || look.tags.length > 0;
  const { empty } = list;
  const nothingHere =
    found !== null || isNarrowed
      ? empty.narrowed
      : shelf !== null
        ? empty.collection
        : empty[spot as "all" | "unfiled" | "trash"];

  const isFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const canDrop = (event: DragEvent) => canFile && !inTrash && isFiles(event);
  return (
    <DeskProvider value={desk}>
      {side !== null &&
        createPortal(
          <Side
            collections={collections}
            scope={found === null ? spot : null}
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
                  goTo({ files: null });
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
                  searchFiles();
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
          {found !== null && searched?.found?.attachments !== null && searched?.found?.more && (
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
              onMenu={async (menu) => {
                const isStill = untilInput();
                const from = here.get().arrival;
                const shown = await menu;
                const choices = shown === null ? [] : await menuOf(shown.chosen);
                const isHere = here.get().arrival === from;
                const isSome = shown !== null && shown.chosen.records.size > 0;
                if (isSome && isStill() && isHere && choices.length > 0) {
                  desk.menu(shown.at, act.actions, choices);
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
      {readable !== null &&
        address.reading === readable &&
        reading(readable, opener.current, closeReader)}
      {dialog}
      {menu !== null && <Menu {...menu} onClose={() => setMenu(null)} />}
    </DeskProvider>
  );
}
