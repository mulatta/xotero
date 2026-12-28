import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { ItemType, RecordId } from "../api/generated.ts";
import type { FamilyRow } from "../core/read/family.ts";
import type { Tagged } from "../core/read/tagged.ts";
import type { CollectionRow } from "../core/scope.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, useGuard } from "../ui/dialog.tsx";
import { type Form, useForm } from "../ui/form.ts";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { textsOf } from "../ui/typing.ts";
import { useLast } from "./ask.ts";
import type { Target } from "./copying.ts";
import { useDesk } from "./desk.ts";
import {
  type Changed,
  countOf,
  familyOf,
  goesInParts,
  inTrash,
  purge,
  type Renaming,
  renamingOf,
} from "./edits.ts";
import { orderOf } from "./list.tsx";
import { addressOf, plain, spaced } from "./plain.ts";
import { stepOf } from "../ui/selection.ts";
import { texts } from "./texts.ts";
import type { TextField } from "./types.ts";
import { useIsOpen } from "./waiting.ts";

type Done = string | null | undefined;

const nothing: Pick<Form<unknown>, "isOpen" | "cancel" | "value"> = {
  isOpen: false,
  cancel: () => {},
  value: undefined,
};

const useWritten = <V,>(first: V, isTyped?: (value: V) => boolean) =>
  useForm(textsOf(useDesk().client, "dialog"), useId(), first, isTyped);

function FormDialog({
  title,
  confirm,
  isDanger = false,
  isReady = true,
  written = nothing,
  topic = written.value,
  onConfirm,
  children,
}: {
  title: string;
  confirm: string;
  isDanger?: boolean;
  isReady?: boolean;
  written?: typeof nothing;
  topic?: unknown;
  onConfirm: () => Promise<Done> | Done;
  children: ReactNode | ((isBusy: boolean) => ReactNode);
}) {
  const { close, say } = useDesk();
  const isOpen = useIsOpen();
  const form = useId();
  const [why, setWhy] = useState<{ readonly text: string; readonly about: unknown } | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const guard = useGuard(written, isBusy, close);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isReady || isBusy) {
      return;
    }
    setIsBusy(true);
    const about = topic;
    let answer: Done;
    try {
      answer = await onConfirm();
    } catch (failure) {
      console.error(failure);
      answer = shared.unsaved.failed;
    }
    setIsBusy(false);
    if (answer != null) {
      if (isOpen.current) {
        setWhy({ text: answer, about });
      } else {
        say(answer);
      }
      return;
    }
    written.cancel();
    if (isOpen.current) {
      close();
    }
  };
  return (
    <Dialog
      title={title}
      onClose={close}
      guard={guard}
      actions={
        <>
          <Button variant="outline" onClick={() => void guard.close()}>
            {texts.ask.cancel}
          </Button>
          <Button
            type="submit"
            form={form}
            variant={isDanger ? "destructive" : "default"}
            disabled={!isReady}
            aria-disabled={isBusy}
          >
            {confirm}
          </Button>
        </>
      }
    >
      <form id={form} className="ask" onSubmit={(event) => void submit(event)}>
        {typeof children === "function" ? children(isBusy) : children}
        {why !== null && why.about === topic && (
          <p className="why" role="alert">
            {why.text}
          </p>
        )}
      </form>
    </Dialog>
  );
}

export function NameDialog({
  title,
  confirm,
  name: first = "",
  asking = null,
  about,
  onName,
}: {
  title: string;
  confirm: string;
  name?: string;
  asking?: string | null;
  about?: ((name: string) => readonly string[]) | undefined;
  onName: (name: string) => Promise<Done>;
}) {
  const written = useWritten(first);
  const name = written.value;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const described = useId();
  const lines = asking === null ? (about?.(name) ?? []) : [];
  return (
    <FormDialog
      title={title}
      confirm={confirm}
      isReady={asking === null && name.trim() !== ""}
      written={written}
      topic={name.trim()}
      onConfirm={() => onName(name.trim())}
    >
      {(isBusy) => (
        <>
          <label className="ask-field">
            {texts.ask.name}
            <input
              ref={input}
              value={name}
              readOnly={isBusy || asking !== null}
              aria-describedby={lines.length > 0 ? described : undefined}
              onChange={({ target }) => written.change(target.value)}
            />
          </label>
          {asking !== null && <p>{asking}</p>}
          {lines.length > 0 && (
            <div id={described}>
              {lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}

export function RenameTagDialog({
  tag,
  onName,
}: {
  tag: string;
  onName: (rename: Renaming, name: string) => Promise<Done>;
}) {
  const { client, row } = useDesk();
  const [rename, setRename] = useState<Renaming>();
  useEffect(() => {
    void renamingOf({ client, library: row.library }, tag).then(setRename);
  }, [client, row.library, tag]);
  return (
    <NameDialog
      title={texts.side.rename}
      confirm={texts.ask.save}
      name={tag}
      asking={rename === undefined ? texts.ask.tagged(spaced(tag)) : null}
      about={rename?.shows}
      onName={async (name) => (rename === undefined ? null : onName(rename, name))}
    />
  );
}

const noLink = { url: "", words: "" };

export function LinkDialog({
  onAdd,
}: {
  onAdd: (link: { url: string; title: string }) => Promise<Done>;
}) {
  const { title, address, name, wrong } = texts.ask.link;
  const written = useWritten(noLink, ({ url, words }) => url + words !== "");
  const { url, words } = written.value;
  const write = (more: Partial<typeof noLink>) => written.change({ ...written.value, ...more });
  const add = async () => {
    const found = addressOf(url);
    return found === null ? wrong : onAdd({ url: url.trim(), title: words.trim() });
  };
  return (
    <FormDialog
      title={title}
      confirm={texts.ask.add}
      isReady={url.trim() !== ""}
      written={written}
      onConfirm={add}
    >
      {(isBusy) => (
        <>
          <label className="ask-field">
            {address}
            <input
              inputMode="url"
              value={url}
              readOnly={isBusy}
              onChange={({ target }) => write({ url: target.value })}
            />
          </label>
          <label className="ask-field">
            {name}
            <input
              value={words}
              readOnly={isBusy}
              onChange={({ target }) => write({ words: target.value })}
            />
          </label>
        </>
      )}
    </FormDialog>
  );
}

export function TypeDialog({
  type,
  hidden,
  onConfirm,
}: {
  type: ItemType;
  hidden: readonly (readonly [TextField, string])[];
  onConfirm: () => Promise<Done>;
}) {
  const { title, text, confirm } = texts.ask.type;
  return (
    <FormDialog title={title(shared.types[type])} confirm={confirm} onConfirm={onConfirm}>
      <p>{text}</p>
      <ul>
        {hidden.map(([field, value]) => (
          <li key={field}>
            {shared.fields[field]}: <bdi>{plain(value, 80)}</bdi>
          </li>
        ))}
      </ul>
    </FormDialog>
  );
}

export function SureDialog({
  title,
  lines,
  confirm,
  onConfirm,
}: {
  title: string;
  lines: readonly string[];
  confirm: string;
  onConfirm: () => unknown;
}) {
  return (
    <FormDialog
      title={title}
      confirm={confirm}
      onConfirm={() => {
        void onConfirm();
        return null;
      }}
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </FormDialog>
  );
}

export function DeleteTagDialog({
  tag,
  onDelete,
}: {
  tag: string;
  onDelete: (found: Tagged) => Promise<Done>;
}) {
  const { client, row } = useDesk();
  const found = useAnswer(client, { ask: "tagged", library: row.library, tag });
  const said = texts.ask.deleteTag;
  const name = spaced(tag);
  return (
    <FormDialog
      title={said.title}
      confirm={texts.side.deleteTag}
      isDanger
      isReady={found !== undefined}
      onConfirm={() => found && onDelete(found)}
    >
      <p>{found === undefined ? texts.ask.tagged(name) : said.text(name, found.items.length)}</p>
      <p>{said.final}</p>
    </FormDialog>
  );
}

export function PurgeDialog({
  records,
  onPurge,
}: {
  records: readonly RecordId[];
  onPurge: (work: () => Promise<Changed>) => Promise<void>;
}) {
  const { client, row, close } = useDesk();
  const at = { client, library: row.library };
  const [found, setFound] = useState<{
    readonly chosen: readonly RecordId[];
    readonly family: readonly FamilyRow[];
  } | null>(null);
  useEffect(() => {
    void inTrash(at, records).then(async (chosen) =>
      setFound({ chosen, family: await familyOf(at, chosen) }),
    );
  }, []);
  const said = texts.ask.purge;
  const { chosen, family } = found ?? { chosen: records, family: null };
  const asked = new Set(chosen);
  const others = (family ?? []).filter(({ record }) => !asked.has(record));
  const isShelf = (family ?? []).some(({ kind }) => kind === "collection");
  const only = family?.find(({ record }) => record === chosen[0]);
  if (chosen.length === 0) {
    return (
      <FormDialog
        title={said.confirm}
        confirm={said.confirm}
        isReady={false}
        onConfirm={() => null}
      >
        <p>{said.gone}</p>
      </FormDialog>
    );
  }
  return (
    <FormDialog
      title={said.title(chosen.length, plain(only?.title ?? "", 80) || texts.list.untitled)}
      confirm={said.confirm}
      isDanger
      isReady={family !== null && family.length > 0}
      onConfirm={() => {
        close();
        void onPurge(() => purge(at, chosen, family ?? []));
        return null;
      }}
    >
      {family === null && <p>{said.asking}</p>}
      {others.length > 0 && (
        <>
          <p>{said.also}</p>
          <ul>
            {countOf(others).map(([kind, n]) => (
              <li key={kind}>{said.parts[kind](n)}</li>
            ))}
          </ul>
        </>
      )}
      {isShelf && <p>{said.shelves}</p>}
      {goesInParts(chosen, family ?? []) && <p>{said.inParts}</p>}
      <p>{said.final}</p>
    </FormDialog>
  );
}

interface Option<V> {
  readonly value: V;
  readonly text: string;
  readonly about?: string;
}

function Options<V>({
  label,
  options,
  chosen,
  onChoose,
  words,
  onWords,
}: {
  label: string;
  options: readonly Option<V>[];
  chosen: number;
  onChoose: (index: number) => void;
  words: string;
  onWords: (words: string) => void;
}) {
  const list = useId();
  const press = (event: KeyboardEvent) => {
    const next = /^Arrow|^Page/.test(event.key)
      ? stepOf(event.key, chosen, options.length, 8)
      : null;
    if (next !== null) {
      event.preventDefault();
      onChoose(next);
      document.getElementById(`${list}-${next}`)?.scrollIntoView({ block: "nearest" });
    }
  };
  return (
    <>
      <input
        role="combobox"
        aria-label={label}
        placeholder={label}
        aria-expanded
        aria-controls={list}
        aria-activedescendant={options.length > 0 ? `${list}-${chosen}` : undefined}
        value={words}
        onChange={({ target }) => onWords(target.value)}
        onKeyDown={press}
      />
      <div id={list} role="listbox" aria-label={label} className="options" tabIndex={-1}>
        {options.map(({ text, about }, index) => (
          <button
            key={`${index}-${text}`}
            id={`${list}-${index}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === chosen}
            className="option"
            onClick={() => onChoose(index)}
          >
            <bdi>{text}</bdi>
            {about !== undefined && <bdi className="about">{about}</bdi>}
          </button>
        ))}
        {options.length === 0 && <p className="quiet">{texts.ask.noChoice}</p>}
      </div>
    </>
  );
}

const pathOf = (row: CollectionRow, rows: ReadonlyMap<RecordId, CollectionRow>): string => {
  const names: string[] = [];
  let next = row.parent === null ? undefined : rows.get(row.parent);
  while (next !== undefined && names.length < 5) {
    names.unshift(plain(next.name, 40));
    next = next.parent === null ? undefined : rows.get(next.parent);
  }
  return names.join(" / ");
};

export function PickCollection({
  title,
  confirm,
  rows,
  hasTop = false,
  onPick,
}: {
  title: string;
  confirm: string;
  rows: readonly CollectionRow[];
  hasTop?: boolean;
  onPick: (collection: RecordId | null, name: string) => Promise<unknown> | undefined;
}) {
  const [words, setWords] = useState("");
  const [chosen, setChosen] = useState(0);
  const all = new Map(rows.map((row) => [row.record, row]));
  const wanted = words.toLocaleLowerCase();
  const options: Option<RecordId | null>[] = [
    ...(hasTop && wanted === "" ? [{ value: null, text: texts.ask.top }] : []),
    ...rows
      .filter(({ name }) => name.toLocaleLowerCase().includes(wanted))
      .map((row) => ({
        value: row.record,
        text: plain(row.name) || texts.list.untitled,
        about: pathOf(row, all),
      })),
  ].slice(0, 200);
  const option = options[chosen];
  return (
    <FormDialog
      title={title}
      confirm={confirm}
      isReady={option !== undefined}
      onConfirm={async () => {
        const answer = option && (await onPick(option.value, option.text));
        return typeof answer === "string" ? answer : null;
      }}
    >
      <Options
        label={texts.ask.filter}
        options={options}
        chosen={chosen}
        onChoose={setChosen}
        words={words}
        onWords={(next) => {
          setWords(next);
          setChosen(0);
        }}
      />
    </FormDialog>
  );
}

export function PickLibrary({
  rows,
  onPick,
}: {
  rows: readonly Target[];
  onPick: (target: Target) => Promise<unknown>;
}) {
  const { copy } = texts;
  const [words, setWords] = useState("");
  const [chosen, setChosen] = useState(0);
  const wanted = words.toLocaleLowerCase();
  const options = rows
    .filter(({ name }) => name.toLocaleLowerCase().includes(wanted))
    .map((row) => ({ value: row, text: row.name, about: row.about }));
  const option = options[chosen];
  return (
    <FormDialog
      title={copy.act}
      confirm={copy.confirm}
      isReady={option !== undefined}
      onConfirm={async () => {
        if (option !== undefined) {
          await onPick(option.value);
        }
        return null;
      }}
    >
      <Options
        label={copy.filter}
        options={options}
        chosen={chosen}
        onChoose={setChosen}
        words={words}
        onWords={(next) => {
          setWords(next);
          setChosen(0);
        }}
      />
    </FormDialog>
  );
}

export function PickItem({
  title,
  confirm,
  without,
  onPick,
}: {
  title: string;
  confirm: string;
  without: ReadonlySet<RecordId>;
  onPick: (item: RecordId) => Promise<Done>;
}) {
  const { client, row } = useDesk();
  const [words, setWords] = useState("");
  const [chosen, setChosen] = useState(0);
  const order = orderOf(row.library, "all", { match: words });
  const answer = useLast(useAnswer(client, { ask: "list", ...order, from: 0, to: 60 }));
  const options = (answer?.rows ?? [])
    .filter(({ record, kind }) => kind === "item" && !without.has(record))
    .map(({ record, title, creators, year }) => ({
      value: record,
      text: plain(title) || texts.list.untitled,
      about: [plain(creators, 60), year].filter(Boolean).join(", "),
    }));
  const option = options[chosen];
  return (
    <FormDialog
      title={title}
      confirm={confirm}
      isReady={option !== undefined}
      onConfirm={() => option && onPick(option.value)}
    >
      <Options
        label={texts.linked.find}
        options={options}
        chosen={chosen}
        onChoose={setChosen}
        words={words}
        onWords={(next) => {
          setWords(next);
          setChosen(0);
        }}
      />
    </FormDialog>
  );
}
