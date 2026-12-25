import { type FormEvent, useId, useRef, useState } from "react";
import type { ExportFormat, RecordId } from "../api/generated.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { useAnswer } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import { ask } from "./ask.ts";
import { useDesk } from "./desk.ts";
import { familyOf } from "./edits.ts";
import { Collected, collectExport, fileNameOf } from "./exporting.ts";
import { orderOf } from "./list.tsx";
import { download, plain } from "./plain.ts";
import { texts } from "./texts.ts";
import { wordsOf } from "./trouble.ts";
import { useIsOpen, useTrouble } from "./waiting.ts";

type What = "chosen" | "collection" | "library";
const formats: readonly ExportFormat[] = ["ris", "bibtex"];

function Radios<V extends string>({
  legend,
  options,
  value,
  isBusy,
  onChange,
}: {
  legend: string;
  options: readonly (readonly [V, string])[];
  value: V;
  isBusy: boolean;
  onChange: (value: V) => void;
}) {
  const name = useId();
  return (
    <fieldset className="radios" aria-disabled={isBusy}>
      <legend>{legend}</legend>
      {options.map(([each, label]) => (
        <label key={each}>
          <input
            type="radio"
            name={name}
            value={each}
            checked={each === value}
            onChange={() => !isBusy && onChange(each)}
          />
          <bdi>{label}</bdi>
        </label>
      ))}
    </fieldset>
  );
}

export function ExportDialog({
  chosen,
  shelf,
}: {
  chosen: readonly RecordId[];
  shelf: { readonly record: RecordId; readonly name: string } | null;
}) {
  const { client, row, close, say } = useDesk();
  const { library } = row;
  const { outgoing } = texts;
  const form = useId();
  const isOpen = useIsOpen();
  const { trouble, canAsk, setTrouble } = useTrouble();
  const state = useAnswer(client, { ask: "state" });
  const options: readonly (readonly [What, string])[] = [
    ...(chosen.length > 0 ? [["chosen", outgoing.chosen(chosen.length)] as const] : []),
    ...(shelf === null
      ? []
      : [["collection", outgoing.collection(shelf.name || texts.list.untitled)] as const]),
    ["library", outgoing.library],
  ];
  const [what, setWhat] = useState<What>(options[0]?.[0] ?? "library");
  const [format, setFormat] = useState<ExportFormat>("ris");
  const [progress, setProgress] = useState<string | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const begun = useRef<Collected | null>(null);
  const change = () => {
    begun.current = null;
    setWhy(null);
    setTrouble(null);
  };
  const recordsOf = (): Promise<readonly RecordId[]> | readonly RecordId[] => {
    if (what === "chosen") {
      return chosen;
    }
    const scope = what === "collection" && shelf !== null ? { collection: shelf.record } : "all";
    const order = orderOf(library, scope);
    return ask(client, { ask: "ids", ...order, from: 0, to: Number.MAX_SAFE_INTEGER });
  };
  const run = async () => {
    if (!canAsk || isBusy) {
      return;
    }
    setIsBusy(true);
    setWhy(null);
    setTrouble(null);
    begun.current ??= new Collected(await recordsOf(), format);
    const collected = begun.current;
    const { records } = collected;
    const isHere = () => {
      if (isOpen.current) {
        setProgress(outgoing.asking(collected.done, records.length));
      }
      return isOpen.current;
    };
    isHere();
    const end = await collectExport({ client, library }, collected, isHere);
    if (!isOpen.current) {
      return;
    }
    setProgress(null);
    setIsBusy(false);
    if (end === "left") {
      return;
    }
    if (end !== "done") {
      const large = end.why === "too large" ? collected.part[0] : undefined;
      if (large === undefined) {
        setTrouble(end);
        return;
      }
      const [entry] = await familyOf({ client, library }, [large]).then((family) =>
        family.filter(({ record }) => record === large),
      );
      setWhy(outgoing.entry(plain(entry?.title ?? "", 80) || texts.list.untitled));
      return;
    }
    const text = collected.text();
    if (text.trim() === "") {
      begun.current = null;
      setWhy(outgoing.empty);
      return;
    }
    const title =
      what === "collection" ? (shelf?.name ?? "") : what === "chosen" ? outgoing.selectionName : "";
    const name = fileNameOf(title, format);
    download(new File([text], name), name);
    close();
    say(outgoing.done(name));
  };
  const unsent = { changes: state?.waiting ?? 0, files: 0 };
  const alert = why ?? (trouble && wordsOf(trouble, "export"));
  return (
    <Dialog
      title={outgoing.title}
      onClose={close}
      actions={
        <>
          <Button variant="outline" onClick={close}>
            {texts.ask.cancel}
          </Button>
          <Button type="submit" form={form} aria-disabled={!canAsk || isBusy}>
            {trouble !== null ? shared.tryAgain : outgoing.begin}
          </Button>
        </>
      }
    >
      <form
        id={form}
        className="ask"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void run();
        }}
      >
        <Radios
          legend={outgoing.what}
          options={options}
          value={what}
          isBusy={isBusy}
          onChange={(next) => {
            change();
            setWhat(next);
          }}
        />
        <Radios
          legend={outgoing.format}
          options={formats.map((each) => [each, outgoing.formats[each]] as const)}
          value={format}
          isBusy={isBusy}
          onChange={(next) => {
            change();
            setFormat(next);
          }}
        />
        <p className="quiet">{outgoing.items}</p>
        {unsent.changes > 0 && <p className="kept">{outgoing.waiting(unsent)}</p>}
        {alert !== null && (
          <p className="why" role="alert">
            {alert}
          </p>
        )}
        <p className="quiet" role="status">
          {progress}
        </p>
      </form>
    </Dialog>
  );
}
