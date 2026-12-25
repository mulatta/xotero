import { useEffect, useState } from "react";
import type { Client } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import type { Work } from "../ui/format.ts";
import { texts } from "./texts.ts";

type Losses = Awaited<ReturnType<Client["losses"]>>;

const workOf = ({ edits, files }: Pick<Losses, "edits" | "files">): Work => ({
  changes: edits.length,
  files: files.length,
});
const sum = (one: Work, other: Work): Work => ({
  changes: one.changes + other.changes,
  files: one.files + other.files,
});
const othersOf = ({ others }: Losses): Work =>
  Object.values(others).map(workOf).reduce(sum, { changes: 0, files: 0 });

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
    Promise.all([client.losses(), isStored ? false : hasCopy()]).then(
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

  const said = texts.signOut;
  const own = losses === null ? { changes: 0, files: 0 } : workOf(losses);
  const others = losses === null ? own : othersOf(losses);
  const all = sum(own, others);
  const isLoss = all.changes + all.files > 0;
  const leave = async (accepted: Losses) => {
    setStep("going");
    try {
      const left = await client.signOut(accepted);
      if (left !== "done") {
        setLosses(left);
        setStep("more");
      }
    } catch (failure) {
      console.error(failure);
      setStep("failed");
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
            variant={isLoss ? "destructive" : "default"}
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
        {losses !== null && !isLoss && <p>{isStored ? said.clean : said.cleanOnline}</p>}
        {isLoss && (
          <>
            <ul>
              {own.changes > 0 && <li>{said.changes(own.changes)}</li>}
              {own.files > 0 && <li>{said.files(own.files)}</li>}
              {others.changes + others.files > 0 && <li>{said.others(others)}</li>}
            </ul>
            <p>{isStored ? said.final : said.finalOnline}</p>
          </>
        )}
        {isCopyKept && <p>{said.copyStays}</p>}
      </div>
    </Dialog>
  );
}
