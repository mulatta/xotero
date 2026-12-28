import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import type { LibraryId, RecordId, StoredFile } from "../api/generated.ts";
import type { Draft, Many } from "../core/command.ts";
import type { AnnotationRow } from "../core/read/annotations.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import type { Book, Goal, Turn } from "../host/book.ts";
import type { Client, Saved } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { textsOf } from "../ui/typing.ts";
import { heard, stored } from "../ui/unsaved.ts";
import { BeforePages, Close, Tool } from "./bar.tsx";
import {
  aloneIn,
  type Chosen,
  none as nothingChosen,
  oneOf,
  settledOf,
  type Targets,
  targetsOf,
} from "./chosen.ts";
import type { ReaderProps } from "./dialog.tsx";
import { type Anchor, LEAST, MOST, type Zoom } from "./layout.ts";
import { useLetters } from "./letters.ts";
import { type Changes, type Fresh, List } from "./list.tsx";
import {
  changeOf,
  colours,
  creationOf,
  isOnPages,
  type Mark,
  marksOf,
  markTypes,
  moveOf,
} from "./marks.ts";
import { useOpening } from "./opening.ts";
import { type Made, Pages, type PagesHandle } from "./pages.tsx";
import { boundsOn, drawn, type MarkType, type Point, pagesOf } from "./position.ts";
import { Queue } from "./queue.ts";
import { saidOf, useSearch } from "./search.ts";
import { Side } from "./side.tsx";
import { texts } from "./texts.ts";
import { type Noting, notingOf } from "./to-note.tsx";
import type { Where } from "./view.ts";

type Early = RefObject<string[] | null>;

export function Reading({
  client,
  library,
  attachment,
  record,
  title,
  early,
  onClose,
  onDecide,
  onHold,
}: ReaderProps & { record: RecordAnswer | null | undefined; title: string; early: Early }) {
  const { opening, again, wanted } = useOpening({ client, library, attachment, record });
  return opening.at === "open" ? (
    <Open
      key={opening.file.sha256}
      client={client}
      library={library}
      attachment={attachment}
      book={opening.book}
      file={opening.file}
      title={title}
      isRemote={opening.isRemote && record?.device.here !== true}
      isReplaced={wanted !== null && wanted.sha256 !== opening.file.sha256}
      early={early}
      onReopen={() => again()}
      onClose={onClose}
      onDecide={onDecide}
      onHold={onHold}
    />
  ) : (
    <BeforePages title={title} onClose={onClose}>
      {opening.at === "opening" && (
        <p role="status">{opening.isStuck ? texts.openingStuck : texts.opening}</p>
      )}
      {opening.at === "locked" && <Locked isWrong={opening.isWrong} onOpen={again} />}
      {opening.at === "failed" && <Failed why={opening.why} onAgain={() => again()} />}
    </BeforePages>
  );
}

function press(keys: readonly string[], target: Element | null): void {
  for (const key of keys) {
    flushSync(() => {
      for (const type of ["keydown", "keyup"]) {
        target?.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
      }
    });
  }
}

function Failed({ why, onAgain }: { why: string; onAgain: () => void }) {
  const { failed } = texts;
  const known: Readonly<Record<string, string>> = { ...shared.notOpened, ...failed };
  return (
    <>
      <h2>{failed.title}</h2>
      <p role="alert">{known[why] ?? shared.notOpened.over}</p>
      {why === "another build" ? (
        <Button onClick={() => location.reload()}>{shared.reload}</Button>
      ) : (
        <Button onClick={onAgain}>{shared.tryAgain}</Button>
      )}
    </>
  );
}

function Locked({ isWrong, onOpen }: { isWrong: boolean; onOpen: (password: string) => void }) {
  const { locked } = texts;
  const [password, setPassword] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onOpen(password);
      }}
    >
      <h2>{locked.title}</h2>
      {isWrong && <p role="alert">{locked.wrong}</p>}
      <label>
        {locked.label}
        <input
          type="password"
          autoComplete="off"
          value={password}
          onChange={({ target }) => setPassword(target.value)}
        />
      </label>
      <p className="quiet">{locked.why}</p>
      <Button type="submit">{locked.open}</Button>
    </form>
  );
}

const places = new WeakMap<Client, Map<string, Anchor>>();

function placesOf(client: Client): Map<string, Anchor> {
  const kept = places.get(client) ?? new Map<string, Anchor>();
  places.set(client, kept);
  return kept;
}

const none: readonly AnnotationRow[] = [];
const nothingKept: readonly KeptEdit[] = [];
const noRecords: ReadonlySet<RecordId> = new Set();

function Open({
  client,
  library,
  attachment,
  book,
  file,
  title,
  isRemote,
  isReplaced,
  early,
  onReopen,
  onClose,
  onDecide,
  onHold,
}: {
  client: Client;
  library: LibraryId;
  attachment: RecordId;
  book: Book;
  file: StoredFile;
  title: string;
  isRemote: boolean;
  isReplaced: boolean;
  early: Early;
  onReopen: () => void;
  onClose: () => void;
  onDecide: (() => void) | undefined;
  onHold: ReaderProps["onHold"];
}) {
  const [zoom, setZoom] = useState<Zoom>("width");
  const [turn, setTurn] = useState<Turn>(0);
  const [view, setView] = useState({ current: 0, scale: 1 });
  const [tool, setTool] = useState<MarkType | null>(null);
  const [colour, setColour] = useState<string>(colours[0]);
  const [isCursor, setIsCursor] = useState(false);
  const [panels, setPanels] = useState({ side: false, list: true, search: false });
  const [picked, setPicked] = useState<Chosen>(nothingChosen);
  const [fresh, setFresh] = useState<Fresh | null>(null);
  const choices = useRef(0);
  const select = (next: Chosen, note: RecordId | null = null) => {
    choices.current += 1;
    setPicked(next);
    setFresh(note === null ? null : { record: note, from: document.activeElement });
  };
  const [trouble, setTrouble] = useState<string | null>(null);
  const [way, setWay] = useState<readonly Where[]>([]);
  const onJump = useCallback((from: Where) => setWay((now) => [...now, from]), []);
  const back = () => {
    const last = way.at(-1);
    if (last !== undefined) {
      setWay(way.slice(0, -1));
      pages.current?.go(last);
    }
  };
  const comments = textsOf(client, attachment);
  const unsaved = useSyncExternalStore(comments.subscribe, comments.refused);
  const pages = useRef<PagesHandle>(null);
  const letters = useLetters(book);
  const search = useSearch(book, view.current);
  const reading = useAnswer(client, { ask: "annotations", library, attachment });
  const kept = useAnswer(client, { ask: "kept" })?.edits ?? nothingKept;
  const libraries = useAnswer(client, { ask: "libraries" });
  const row = libraries?.find((one) => one.library === library);
  const canMark = row?.rights.records === true;
  const self = useAnswer(client, { ask: "record", library, record: attachment });
  const item = self?.parent.text === "here" ? self.parent.value : null;

  const before = useRef<readonly Mark[]>([]);
  const marks = useMemo(() => {
    before.current = marksOf(reading ?? none, before.current);
    return before.current;
  }, [reading]);
  const chosen = useMemo(() => settledOf(picked, marks), [picked, marks]);
  if (chosen !== picked) {
    setPicked(chosen);
  }
  const onPage = chosen.part === "alive" ? chosen.selection.records : noRecords;
  const alone = chosen.part === "alive" ? aloneIn(chosen) : null;

  useEffect(() => {
    pages.current?.focus();
    return () => {
      early.current = [];
    };
  }, [early]);
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  const isKnown = libraries !== undefined;
  useEffect(() => {
    if (isKnown) {
      // React refuses flushSync while it runs an effect.
      queueMicrotask(() => {
        const keys = early.current ?? [];
        early.current = null;
        press(keys, document.activeElement);
      });
    }
  }, [isKnown, early]);

  const { pages: count, labels } = book.contents;
  const left = placesOf(client);
  const placeKey = `${library} ${attachment}`;
  const [start] = useState<Anchor>(() => {
    const { page, share } = left.get(placeKey) ?? { page: 0, share: 0 };
    return page < count ? { page, share } : { page: count - 1, share: 0 };
  });
  const onPlace = useCallback((place: Anchor) => left.set(placeKey, place), [left, placeKey]);
  const labelOf = (page: number) => labels?.[page] ?? String(page + 1);
  const isOther = useCallback(
    (mark: Mark) => mark.place !== null && mark.file !== null && mark.file !== file.sha256,
    [file],
  );
  const canChange = useCallback((mark: Mark) => canMark && mark.row.mine, [canMark]);
  const queue = useMemo(
    () => new Queue((drafts) => client.edit(library, drafts)),
    [client, library],
  );
  const outcome = useCallback(async (saving: Promise<Saved>): Promise<"saved" | "kept" | null> => {
    const { why, fates } = await heard(saving);
    setTrouble(why);
    if (why !== null) {
      return null;
    }
    return fates.every(({ fate }) => fate === "saved") ? "saved" : "kept";
  }, []);
  const save = useCallback(
    async (drafts: Many<Draft> | null) =>
      drafts !== null && (await outcome(queue.send(drafts))) === "saved",
    [queue, outcome],
  );
  const toNote = useMemo<Noting | null>(
    () =>
      canMark && item !== null
        ? notingOf({
            client,
            library,
            attachment,
            item,
            queue,
            isOpen: () => isOpen.current,
            onTrouble: setTrouble,
          })
        : null,
    [canMark, item, client, library, attachment, queue],
  );
  const isBehind = useCallback(
    ({ record, row: { cells } }: Mark) => {
      const { position } = cells;
      return position.text === "here" && queue.isBehind(record, "position", position.base);
    },
    [queue],
  );
  const mayLeave = async () => {
    await comments.save();
    await queue.settled();
    if (comments.isOpen && !confirm(texts.notSaved.leave)) {
      return false;
    }
    comments.cancel();
    return true;
  };
  const leave = async (go: () => void) => {
    if (await mayLeave()) {
      go();
    }
  };
  const held = useRef(mayLeave);
  held.current = mayLeave;
  useLayoutEffect(
    () => onHold?.({ holds: () => comments.isOpen, mayDiscard: () => held.current() }),
    [onHold, comments],
  );
  const changes = useMemo<Changes>(() => {
    const change = (draft: Draft | null) => void save(draft === null ? null : [draft]);
    return {
      comments,
      comment: (annotation) => (value, base) =>
        stored(queue.send([{ type: "annotation.set", annotation, field: "comment", value, base }])),
      colour: (mark, colour) => change(changeOf(mark, "color", colour)),
      leave: () => pages.current?.focus(),
    };
  }, [comments, queue, save]);
  const remove = async ({ how, drafts }: Targets): Promise<boolean> => {
    const sent = await queue.sendAll(drafts);
    if (sent === null) {
      return false;
    }
    const { saved, left, why } = sent;
    const { done, partly } = texts.list;
    setTrouble(why !== null && saved > 0 ? partly(done[how], saved, left, why) : why);
    return why === null;
  };

  const make = async ({ place, text, order }: Made): Promise<RecordId | null> => {
    const annotation = client.newRecord(library);
    const [page = 0] = pagesOf(place);
    const drafts = creationOf({
      annotation,
      attachment,
      place,
      file: file.sha256,
      colour,
      text,
      page: labelOf(page),
      order,
    });
    if (drafts === null) {
      setTrouble(texts.notSaved.tooLong);
      return null;
    }
    const isTyped = place.type === "note" || place.type === "text";
    select(oneOf(annotation, marks), isTyped ? annotation : null);
    if (!(await save(drafts))) {
      setPicked((now) => (aloneIn(now) === annotation ? nothingChosen : now));
      return null;
    }
    performance.mark("xotero:marked");
    if (isTyped) {
      setTool(null);
      setPanels((now) => ({ ...now, list: true }));
    }
    return annotation;
  };
  const move = (mark: Mark, { place, order }: Made) =>
    save(moveOf(mark, place, file.sha256, order));
  const ink = (strokes: readonly (readonly Point[])[], page: number, width: number) =>
    drawn(strokes, page, width, file.sha256);

  const showMark = (mark: Mark) => {
    const [page] = mark.place === null ? [] : pagesOf(mark.place);
    if (mark.place !== null && page !== undefined && isOnPages(mark.place, count)) {
      pages.current?.jump(page, boundsOn(mark.place, page));
    }
  };
  const goTo = (goal: Goal) => {
    if ("page" in goal) {
      const [x, , X] = book.contents.first.view;
      pages.current?.jump(goal.page, goal.y === null ? null : [x, goal.y, X, goal.y]);
    }
  };
  const closeSearch = () => {
    if (search.hit !== null) {
      pages.current?.take(search.hit);
    }
    setPanels({ ...panels, search: false });
    search.ask("");
    pages.current?.focus();
  };

  const scaleNow = () => pages.current?.scale() ?? view.scale;
  const act: Readonly<Record<string, () => void>> = {
    "+": () => setZoom(Math.min(MOST, scaleNow() * 1.2)),
    "=": () => setZoom(Math.min(MOST, scaleNow() * 1.2)),
    "-": () => setZoom(Math.max(LEAST, scaleNow() / 1.2)),
    "0": () => setZoom("width"),
    r: () => setTurn(((turn + 90) % 360) as Turn),
    c: () => setIsCursor(!isCursor),
    "Ctrl+f": () => setPanels({ ...panels, search: true }),
    Escape: () => (tool === null ? setIsCursor(false) : setTool(null)),
    Delete: () => {
      const at = choices.current;
      void remove(targetsOf("trash", chosen, marks, canChange)).then((isDone) => {
        if (isDone && choices.current === at) {
          setPicked(nothingChosen);
        }
      });
    },
    "Alt+ArrowLeft": back,
    Home: () => pages.current?.show(0),
    End: () => pages.current?.show(count - 1),
  };
  const keysOfTools: Readonly<Record<string, MarkType>> = {
    h: "highlight",
    u: "underline",
    n: "note",
    t: "text",
    a: "image",
    d: "ink",
  };
  const onKey = (key: string): boolean => {
    const next = keysOfTools[key];
    if (next !== undefined && canMark) {
      setTool(tool === next ? null : next);
      return true;
    }
    act[key]?.();
    return key in act;
  };
  const { bar } = texts;

  return (
    <>
      <header className="reader-bar">
        <Close onClick={() => void leave(onClose)} />
        <Tool
          icon="contents"
          label={bar.contents}
          isOn={panels.side}
          onClick={() => setPanels({ ...panels, side: !panels.side })}
        />
        <h1 title={title}>{title}</h1>
        <div className="reader-group" role="toolbar" aria-label={bar.view}>
          <Tool icon="left" label={bar.back} disabled={way.length === 0} onClick={back} />
          <Tool
            icon="up"
            label={bar.previous}
            disabled={view.current === 0}
            onClick={() => pages.current?.show(view.current - 1)}
          />
          <Tool
            icon="down"
            label={bar.next}
            disabled={view.current >= count - 1}
            onClick={() => pages.current?.show(view.current + 1)}
          />
          <PageNumber
            label={labelOf(view.current)}
            count={count}
            top={() => pages.current?.show(view.current)}
            find={(text) => {
              const at = labels?.indexOf(text) ?? -1;
              const page = at >= 0 ? at : Number(text) - 1;
              if (Number.isInteger(page) && page >= 0 && page < count) {
                pages.current?.jump(page);
              }
            }}
          />
          <Tool icon="minus" label={bar.smaller} onClick={() => act["-"]?.()} />
          <select
            aria-label={bar.zoom}
            value={typeof zoom === "string" ? zoom : "number"}
            onChange={({ target }) =>
              setZoom(
                target.value === "width" || target.value === "page"
                  ? target.value
                  : Number(target.value),
              )
            }
          >
            <option value="number" hidden>
              {Math.round(view.scale * 100)}%
            </option>
            <option value="width">{bar.width}</option>
            <option value="page">{bar.whole}</option>
            {[0.5, 0.75, 1, 1.5, 2, 2.5, 3, 5].map((share) => (
              <option key={share} value={share}>
                {share * 100}%
              </option>
            ))}
          </select>
          <Tool icon="plus" label={bar.larger} onClick={() => act["+"]?.()} />
          <Tool icon="turn" label={bar.turn} onClick={() => act["r"]?.()} />
          <Tool
            icon="cursor"
            label={bar.cursor}
            isOn={isCursor}
            onClick={() => {
              setIsCursor(!isCursor);
              pages.current?.focus();
            }}
          />
        </div>
        {canMark && (
          <div className="reader-group" role="toolbar" aria-label={bar.tools}>
            {markTypes.map((type) => (
              <Tool
                key={type}
                icon={type}
                label={texts.tool[type]}
                isOn={tool === type}
                onClick={() => {
                  setTool(tool === type ? null : type);
                  pages.current?.focus();
                }}
              />
            ))}
            <Colours colour={colour} onChoose={setColour} />
          </div>
        )}
        <div className="reader-group">
          <Tool
            icon="search"
            label={texts.search.label}
            isOn={panels.search}
            onClick={() => (panels.search ? closeSearch() : setPanels({ ...panels, search: true }))}
          />
          <Tool
            icon="list"
            label={bar.list}
            isOn={panels.list}
            onClick={() => {
              setPanels({ ...panels, list: !panels.list });
              setPicked(chosen.part === "deleted" ? nothingChosen : chosen);
            }}
          />
        </div>
      </header>
      {panels.search && <SearchBar search={search} onClose={closeSearch} />}
      <Said
        client={client}
        library={library}
        attachment={attachment}
        book={book}
        file={file}
        isRemote={isRemote}
        isReplaced={isReplaced}
        onReopen={() => void leave(onReopen)}
        isReadOnly={row !== undefined && !canMark}
        trouble={trouble}
      />
      <div className="reader-body">
        {panels.side && <Side book={book} turn={turn} current={view.current} onGoal={goTo} />}
        <Pages
          ref={pages}
          book={book}
          letters={letters}
          zoom={zoom}
          turn={turn}
          tool={tool}
          colour={colour}
          isCursor={isCursor}
          canMark={canMark}
          marks={marks}
          chosen={alone}
          selected={onPage}
          search={search}
          isOther={isOther}
          canChange={canChange}
          isBehind={isBehind}
          onView={setView}
          toNote={toNote}
          start={start}
          onPlace={onPlace}
          onJump={onJump}
          onMake={make}
          onMove={move}
          onChoose={(record) => select(record === null ? nothingChosen : oneOf(record, marks))}
          onKey={onKey}
          drawInk={ink}
          onTrouble={setTrouble}
        />
        {panels.list && (
          <List
            marks={marks}
            kept={kept}
            unsaved={unsaved}
            library={library}
            attachment={attachment}
            pages={count}
            chosen={chosen}
            fresh={fresh}
            canMark={canMark}
            isOther={isOther}
            canChange={canChange}
            changes={changes}
            onSelect={select}
            onFocused={() => setFresh(null)}
            onShow={showMark}
            toNote={toNote}
            onRemove={remove}
            onRest={() => pages.current?.focus()}
            onDecide={onDecide && (() => void leave(onDecide))}
          />
        )}
      </div>
    </>
  );
}

function PageNumber({
  label,
  count,
  top,
  find,
}: {
  label: string;
  count: number;
  top: () => void;
  find: (text: string) => void;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const go = () => {
    if (typed !== null) {
      find(typed.trim());
      setTyped(null);
    }
  };
  return (
    <span className="page-number">
      <input
        aria-label={texts.bar.number}
        value={typed ?? label}
        onChange={({ target }) => setTyped(target.value)}
        onFocus={({ target }) => target.select()}
        onBlur={go}
        onKeyDown={({ key }) => {
          if (key === "Enter" && typed === null) {
            top();
          } else if (key === "Enter") {
            go();
          }
        }}
      />
      <span>{texts.bar.of(count)}</span>
    </span>
  );
}

function Colours({ colour, onChoose }: { colour: string; onChoose: (colour: string) => void }) {
  return (
    <fieldset className="swatches">
      <legend className="only-read">{texts.bar.colour}</legend>
      {colours.map((one) => (
        <button
          key={one}
          type="button"
          className="swatch"
          style={{ backgroundColor: one }}
          aria-label={shared.colours[one]}
          aria-pressed={colour === one}
          title={shared.colours[one]}
          onClick={() => onChoose(one)}
        />
      ))}
    </fieldset>
  );
}

function SearchBar({
  search,
  onClose,
}: {
  search: ReturnType<typeof useSearch>;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { total, ask, step } = search;
  useEffect(() => input.current?.focus(), []);
  const { search: said } = texts;
  return (
    <search className="reader-search">
      <input
        ref={input}
        type="search"
        aria-label={said.label}
        placeholder={said.label}
        onChange={({ target }) => ask(target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      />
      <Tool icon="up" label={said.previous} disabled={total === 0} onClick={() => step(-1)} />
      <Tool icon="down" label={said.next} disabled={total === 0} onClick={() => step(1)} />
      <p role="status">{saidOf(search)}</p>
      <Tool icon="close" label={said.close} onClick={onClose} />
    </search>
  );
}

function Said({
  client,
  library,
  attachment,
  book,
  file: { sha256, size },
  isRemote,
  isReplaced,
  isReadOnly,
  trouble,
  onReopen,
}: {
  client: Client;
  library: LibraryId;
  attachment: RecordId;
  book: Book;
  file: StoredFile;
  isRemote: boolean;
  isReplaced: boolean;
  isReadOnly: boolean;
  trouble: string | null;
  onReopen: () => void;
}) {
  const { said } = texts;
  const [state, setState] = useState(book.state.get());
  const [keeping, setKeeping] = useState<"now" | "failed" | null>(null);
  useEffect(() => book.state.subscribe(() => setState(book.state.get())), [book]);
  const keep = async () => {
    setKeeping("now");
    const opened = await client.file({ library, attachment }, true);
    if (opened.file !== null && opened.sha256 === sha256) {
      book.take(opened.file);
    }
    setKeeping(opened.file === null ? "failed" : null);
  };
  const isLost = state !== undefined && state.lost !== null;
  return (
    <div className="reader-said">
      {isReplaced && (
        <p role="status">
          {said.replaced}
          <Button variant="outline" onClick={onReopen}>
            {said.reopen}
          </Button>
        </p>
      )}
      {!isReplaced && isLost && (
        <p role="alert">
          {said.lost}
          <Button variant="outline" onClick={onReopen}>
            {shared.tryAgain}
          </Button>
        </p>
      )}
      {!isLost && state?.stuck === true && <p role="status">{said.stuck}</p>}
      {isRemote && !isReplaced && (
        <p>
          {said.remote(size)}
          {keeping === "failed" && ` ${said.notKept}`}
          <Button variant="outline" disabled={keeping === "now"} onClick={() => void keep()}>
            {keeping === "now" ? said.keeping : said.keep}
          </Button>
        </p>
      )}
      {isReadOnly && <p role="status">{said.readOnly}</p>}
      {trouble !== null && <p role="alert">{trouble}</p>}
    </div>
  );
}
