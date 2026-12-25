import {
  type DragEvent,
  type FormEvent,
  type ReactNode,
  type RefObject,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Creator, type RecordId, routes } from "../api/generated.ts";
import { texts } from "../frame/texts.ts";
import type { Trouble } from "../host/tab.ts";
import { clean, plainOf } from "../note/tree.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import {
  addFound,
  fileNamesIn,
  identifiersOf,
  type Incoming,
  incomingOf,
  linesWithout,
  readReferences,
  type Unread,
} from "./adding.ts";
import { useDesk } from "./desk.ts";
import type { Changed } from "./edits.ts";
import { partsOf } from "./note.tsx";
import { plain, sizeOf } from "./plain.ts";
import { AddFiles } from "./shown.tsx";
import { stopsAll, translate, wordsOf } from "./trouble.ts";
import { useIsOpen, useStay, useTrouble } from "./waiting.ts";

const MOST = 100;
const FEW = 5;
const BEGIN = 2_000;

export interface Adding {
  readonly place: RecordId | null;
  readonly onAdded: (added: Changed & { readonly last: RecordId | null }) => void;
}

const nameOf = ({ name, family, given }: Creator) =>
  name ?? [family, given].filter(Boolean).join(", ");

function Item({ item: { values, tags, notes } }: { item: Incoming }) {
  const { incoming, types, list } = texts;
  const { type = "document", title = "", creators = [], date = "", publication = "" } = values;
  const [first] = creators;
  const about = [
    types[type],
    first && incoming.andMore(plain(nameOf(first), 80), creators.length - 1),
    plain(date, 40),
    plain(publication, 120),
  ];
  const some = tags.slice(0, FEW).map((tag) => plain(tag, 60));
  const words = notes
    .slice(0, FEW)
    .map((text) => plain(plainOf(clean(text.slice(0, BEGIN)).nodes), 160));
  const lines = [
    ...(tags.length > 0
      ? [[incoming.tags, incoming.andMore(some.join(", "), tags.length - some.length)] as const]
      : []),
    ...words.map((words) => [incoming.note, words] as const),
    ...(notes.length > FEW
      ? [[incoming.note, incoming.moreNotes(notes.length - FEW)] as const]
      : []),
  ];
  return (
    <>
      <bdi className={title.trim() === "" ? "untitled" : "incoming-title"}>
        {plain(title, 300) || list.untitled}
      </bdi>
      <bdi className="quiet">{about.filter(Boolean).join(" · ")}</bdi>
      {lines.map(([label, text], n) => (
        <span key={`${n} ${text}`} className="quiet">
          {label} <bdi>{text}</bdi>
        </span>
      ))}
    </>
  );
}

export function LeftOut({ items, places }: { items: readonly Incoming[]; places: number }) {
  const { leavesOut, left } = texts.incoming;
  const [parts, unknown] = useMemo(
    () => [
      partsOf(...items.map(({ removed }) => removed)),
      [...new Set(items.flatMap((item) => item.unknown))].join(", "),
    ],
    [items],
  );
  return (
    <div className="left-out">
      <p>{leavesOut}</p>
      <ul>
        {places > 0 && <li>{left.files(places)}</li>}
        {parts !== null && <li>{left.parts(plain(parts))}</li>}
        {unknown !== "" && <li>{left.unknown(plain(unknown))}</li>}
        <li>{left.other}</li>
      </ul>
    </div>
  );
}

function IncomingDialog({
  title,
  place,
  onAdded,
  onStored,
  items,
  places = 0,
  said,
  isAsking,
  trouble,
  onSubmit,
  onFiles,
  children,
  preview,
}: Adding & {
  title: string;
  onStored?: (stored: ReadonlySet<Incoming>) => void;
  items: readonly Incoming[];
  places?: number;
  said: string | null;
  isAsking: boolean;
  trouble: string | null;
  onSubmit: () => void;
  onFiles?: (files: readonly File[]) => void;
  children: ReactNode;
  preview: ReactNode;
}) {
  const { client, row, close, say } = useDesk();
  const { incoming, ask } = texts;
  const isOpen = useIsOpen();
  const [stored, setStored] = useState<ReadonlySet<Incoming>>(new Set());
  const [isAdding, setIsAdding] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const [isDropping, setIsDropping] = useState(false);
  const canAdd = row.rights.records;
  const left = items.filter((item) => !stored.has(item));
  const canStore = canAdd && !isAdding && !isAsking && left.length > 0;
  const add = async () => {
    if (!canStore) {
      return;
    }
    setIsAdding(true);
    setWhy(null);
    const added = await addFound({ client, library: row.library }, left, place);
    const all = new Set([...stored, ...left.slice(0, added.count)]);
    onStored?.(all);
    if (added.why === null) {
      onAdded(isOpen.current ? added : { ...added, last: null });
      if (isOpen.current) {
        close();
      }
      return;
    }
    const words = incoming.partly(added.count, added.why);
    if (!isOpen.current) {
      say(words);
    }
    setStored(all);
    setWhy(words);
    setIsAdding(false);
  };
  const alert = canAdd ? (why ?? trouble) : incoming.noRight;
  const holdsFiles = (event: DragEvent) =>
    onFiles !== undefined && event.dataTransfer.types.includes("Files");
  return (
    <Dialog
      title={title}
      onClose={close}
      actions={
        <>
          <Button variant="outline" onClick={close}>
            {ask.cancel}
          </Button>
          <Button aria-disabled={!canStore} onClick={() => void add()}>
            {incoming.add(left.length)}
          </Button>
        </>
      }
    >
      <form
        className={isDropping ? "ask incoming-form drop-now" : "ask incoming-form"}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
        onDragOver={(event) => {
          if (holdsFiles(event)) {
            event.preventDefault();
            setIsDropping(true);
          }
        }}
        onDragLeave={() => setIsDropping(false)}
        onDrop={(event) => {
          setIsDropping(false);
          if (holdsFiles(event)) {
            event.preventDefault();
            onFiles?.([...event.dataTransfer.files]);
          }
        }}
      >
        {children}
        {alert !== null && (
          <p className="why" role="alert">
            {alert}
          </p>
        )}
        <p className="quiet" role="status">
          {isAdding ? incoming.adding : said}
        </p>
        {preview}
        {items.length > 0 && <LeftOut items={items} places={places} />}
      </form>
    </Dialog>
  );
}

type Answered = readonly Incoming[] | Trouble;
const isFound = (answer: Answered | undefined): answer is readonly Incoming[] =>
  Array.isArray(answer);
const isFinal = (answer: Answered | undefined) =>
  isFound(answer) || answer?.why === "identifier" || answer?.why === "too large";

function answerWords(answer: Answered | undefined): string | null {
  const { incoming, trouble } = texts;
  if (answer === undefined) {
    return incoming.waits;
  }
  if (isFound(answer)) {
    return answer.length === 0 ? incoming.nothing : null;
  }
  return answer.why === "too large" ? trouble.identifier : wordsOf(answer, "lookup");
}

export function AddByIdentifier({ typed, ...adding }: Adding & { typed: RefObject<string> }) {
  const { client, row } = useDesk();
  const { incoming, trouble: again } = texts;
  const hint = useId();
  const isOpen = useIsOpen();
  const { trouble, canAsk, setTrouble } = useTrouble();
  const [text, setText] = useState(typed.current);
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answered>>(new Map());
  const [asking, setAsking] = useState<{ n: number; all: number } | null>(null);
  useStay(text.trim() !== "");
  const identifiers = useMemo(() => identifiersOf(text), [text]);
  const items = useMemo(
    () =>
      identifiers.flatMap((one) => {
        const answer = answers.get(one);
        return isFound(answer) ? answer : [];
      }),
    [identifiers, answers],
  );
  const open = identifiers.filter((one) => !isFinal(answers.get(one)));
  const wasAsked = identifiers.some((one) => answers.has(one));
  const canLookUp = canAsk && row.rights.records && asking === null && open.length > 0;
  const lookUp = async () => {
    if (!canLookUp) {
      return;
    }
    setTrouble(null);
    for (const [n, identifier] of open.entries()) {
      setAsking({ n: n + 1, all: open.length });
      const given = await translate(client, "lookup", { body: { identifier } });
      if (!isOpen.current) {
        return;
      }
      if (given.answer === null && stopsAll(given.trouble)) {
        setTrouble(given.trouble);
        break;
      }
      const answer = given.answer === null ? given.trouble : given.answer.items.map(incomingOf);
      setAnswers((now) => new Map(now).set(identifier, answer));
    }
    setAsking(null);
  };
  const isAgain = trouble !== null || open.some((one) => answers.has(one));
  return (
    <IncomingDialog
      {...adding}
      title={incoming.byIdentifier}
      onStored={(stored) => {
        typed.current = linesWithout(typed.current, (one) => {
          const answer = answers.get(one);
          return isFound(answer) && answer.length > 0 && answer.every((item) => stored.has(item));
        });
        setText(typed.current);
      }}
      items={items}
      isAsking={asking !== null}
      said={
        asking !== null
          ? incoming.lookingUp(asking.n, asking.all)
          : wasAsked
            ? incoming.found(items.length)
            : null
      }
      trouble={trouble && wordsOf(trouble, "lookup")}
      onSubmit={() => void lookUp()}
      preview={
        (wasAsked || asking !== null) && (
          <ul className="incoming" aria-label={incoming.list}>
            {identifiers.map((one) => {
              const answer = answers.get(one);
              const words = answerWords(answer);
              return (
                <li key={one}>
                  <bdi className="identifier">{plain(one, 200)}</bdi>
                  {words !== null && <span className="quiet">{words}</span>}
                  {isFound(answer) &&
                    answer
                      .slice(0, MOST)
                      .map((item, n) => <Item key={`${one} ${n}`} item={item} />)}
                </li>
              );
            })}
          </ul>
        )
      }
    >
      <label className="ask-field">
        {incoming.identifiers}
        <textarea
          rows={Math.min(8, Math.max(2, text.split("\n").length))}
          value={text}
          aria-describedby={hint}
          spellCheck={false}
          onChange={({ target }) => {
            setText(target.value);
            typed.current = target.value;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void lookUp();
            }
          }}
        />
      </label>
      <div className="incoming-ask">
        <span id={hint} className="quiet">
          {incoming.keys}
        </span>
        <Button
          type="submit"
          variant={items.length > 0 ? "outline" : "default"}
          aria-disabled={!canLookUp}
        >
          {isAgain ? again.again : incoming.lookUp}
        </Button>
      </div>
    </IncomingDialog>
  );
}

interface Read {
  readonly items: readonly Incoming[];
  readonly places: number;
}

function unreadWords(why: Unread, { name, size }: File): string {
  const { unread } = texts.incoming;
  const shown = plain(name, 100);
  return why === "too large"
    ? unread[why](shown, sizeOf(size), sizeOf(routes.convert.bytes))
    : unread[why](shown);
}

export function AddFromFile(adding: Adding) {
  const { client, row } = useDesk();
  const { incoming, trouble: again } = texts;
  const isOpen = useIsOpen();
  const { trouble, canAsk, setTrouble } = useTrouble();
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [read, setRead] = useState<Read | null>(null);
  const [isReading, setIsReading] = useState(false);
  const last = useRef<File | null>(null);
  useStay(file !== null);
  const convert = async (chosen: File) => {
    const isLast = () => isOpen.current && last.current === chosen;
    setIsReading(true);
    setTrouble(null);
    const references = await readReferences(chosen);
    if (!isLast()) {
      return;
    }
    if ("why" in references) {
      setProblem(unreadWords(references.why, chosen));
    } else if (canAsk && row.rights.records) {
      const given = await translate(client, "convert", { body: references.text });
      if (!isLast()) {
        return;
      }
      if (given.answer === null) {
        setTrouble(given.trouble);
      } else {
        const places = fileNamesIn(references.text);
        setRead({ items: given.answer.items.map(incomingOf), places });
      }
    }
    setIsReading(false);
  };
  const choose = (files: readonly File[]) => {
    const [chosen, ...others] = files;
    if (chosen === undefined) {
      return;
    }
    if (others.length > 0) {
      setProblem(incoming.several);
      return;
    }
    last.current = chosen;
    setFile(chosen);
    setProblem(null);
    setRead(null);
    void convert(chosen);
  };
  const name = plain(file?.name ?? "", 100);
  const items = read?.items ?? [];
  return (
    <IncomingDialog
      {...adding}
      title={incoming.byFile}
      items={items}
      places={read?.places ?? 0}
      isAsking={isReading}
      said={
        isReading
          ? incoming.reading(name)
          : read === null
            ? null
            : items.length === 0
              ? incoming.noEntries(name)
              : incoming.found(items.length)
      }
      trouble={problem ?? (trouble && wordsOf(trouble, "convert"))}
      onSubmit={() => {}}
      onFiles={choose}
      preview={
        items.length > 0 && (
          <ul className="incoming" aria-label={incoming.list}>
            {items.slice(0, MOST).map((item, n) => (
              <li key={`${n}`}>
                <Item item={item} />
              </li>
            ))}
            {items.length > MOST && <li className="quiet">{incoming.more(items.length - MOST)}</li>}
          </ul>
        )
      }
    >
      <div className="incoming-ask">
        <AddFiles label={incoming.choose} isOne onFiles={async (files) => choose(files)} />
        <bdi className="incoming-file">{name || incoming.drop}</bdi>
        {file !== null && read === null && problem === null && !isReading && (
          <Button aria-disabled={!canAsk} onClick={() => canAsk && void convert(file)}>
            {again.again}
          </Button>
        )}
      </div>
    </IncomingDialog>
  );
}
