import { useEffect, useMemo, useState } from "react";
import type { Client } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import type { Work } from "../ui/format.ts";
import { saveTexts } from "../ui/typing.ts";
import { texts } from "./texts.ts";

type Losses = Awaited<ReturnType<Client["losses"]>>;

const none: Work = { changes: 0, files: 0 };
const workOf = ({ edits, files }: Pick<Losses, "edits" | "files">): Work => ({
  changes: edits.length,
  files: files.length,
});
const sum = (one: Work, other: Work): Work => ({
  changes: one.changes + other.changes,
  files: one.files + other.files,
});

export function lostIn(losses: Losses | null) {
  const own = losses === null ? none : workOf(losses);
  const others = Object.values(losses?.others ?? {})
    .map(workOf)
    .reduce(sum, none);
  const texts = Object.entries(losses?.texts ?? {});
  const openIn = (isOwn: boolean) =>
    texts.reduce(
      (n, [tab, held]) => n + ((tab === losses?.tab) === isOwn ? (held?.open ?? 0) : 0),
      0,
    );
  const [unsaved, elsewhere] = [openIn(true), openIn(false)];
  const silent = texts.filter(([, held]) => held === null).length;
  const all = sum(sum(own, others), { changes: unsaved + elsewhere, files: 0 });
  return {
    own,
    others,
    unsaved,
    elsewhere,
    silent,
    all,
    isLoss: all.changes + all.files > 0,
    isUnsure: silent > 0,
  };
}

export function Lost({ lost, isStored }: { lost: ReturnType<typeof lostIn>; isStored: boolean }) {
  const said = texts.signOut;
  const { own, others, unsaved, elsewhere, silent, isLoss, isUnsure } = lost;
  return (
    <>
      {!isLoss && !isUnsure && <p>{isStored ? said.clean : said.cleanOnline}</p>}
      {isLoss && (
        <>
          <ul>
            {own.changes > 0 && <li>{said.changes(own.changes)}</li>}
            {own.files > 0 && <li>{said.files(own.files)}</li>}
            {unsaved > 0 && <li>{said.texts(unsaved)}</li>}
            {others.changes + others.files > 0 && <li>{said.others(others)}</li>}
            {elsewhere > 0 && <li>{said.textsElsewhere(elsewhere)}</li>}
          </ul>
          <p>{isStored ? said.final : said.finalOnline}</p>
        </>
      )}
      {isUnsure && <p>{said.silent(silent)}</p>}
    </>
  );
}

export function SignOut({
  client,
  hasCopy,
  isStored,
  onClose,
}: {
  client: Client;
  hasCopy: () => Promise<boolean>;
  isStored: boolean;
  onClose: () => void;
}) {
  const [losses, setLosses] = useState<Losses | null>(null);
  const [isCopyKept, setIsCopyKept] = useState(false);
  const [step, setStep] = useState<"ask" | "more" | "going" | "failed">("ask");
  useEffect(() => {
    const look = async () => {
      await saveTexts(client);
      return Promise.all([client.losses(), isStored ? false : hasCopy()]);
    };
    look().then(
      ([losses, isKept]) => {
        setIsCopyKept(isKept);
        setLosses(losses);
      },
      (failure) => {
        console.error(failure);
        setStep("failed");
      },
    );
  }, [client, hasCopy, isStored]);

  const stop = useMemo(() => new AbortController(), []);
  useEffect(() => () => stop.abort(), [stop]);

  const said = texts.signOut;
  const lost = lostIn(losses);
  const { all, isLoss, isUnsure } = lost;
  const leave = async (accepted: Losses) => {
    setStep("going");
    try {
      const left = await client.signOut(accepted, stop.signal);
      if (left === "done") {
        onClose();
      } else {
        setLosses(left);
        setStep("more");
      }
    } catch (failure) {
      if (!stop.signal.aborted) {
        console.error(failure);
        setStep("failed");
      }
    }
  };

  return (
    <Dialog
      title={isLoss ? said.lose(all) : said.title}
      onClose={onClose}
      actions={
        <>
          <Button
            variant="outline"
            onClick={({ currentTarget }) => currentTarget.closest("dialog")?.close()}
          >
            {said.cancel}
          </Button>
          <Button
            variant={isLoss || isUnsure ? "destructive" : "default"}
            disabled={losses === null || step === "going"}
            onClick={() => losses !== null && void leave(losses)}
          >
            {step === "going" ? said.going : isLoss ? said.confirmLoss : said.confirm}
          </Button>
        </>
      }
    >
      <div aria-live="polite">
        {step === "failed" && <p className="told">{said.failed}</p>}
        {step === "more" && <p className="told">{said.more}</p>}
        {losses === null && step !== "failed" && <p>{said.asking}</p>}
        {losses !== null && <Lost lost={lost} isStored={isStored} />}
        {isCopyKept && <p>{said.copyStays}</p>}
      </div>
    </Dialog>
  );
}
