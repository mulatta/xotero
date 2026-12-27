import { useState } from "react";
import type { Keeping } from "../core/file.ts";
import type { Client } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { texts } from "./texts.ts";

export interface Shown {
  readonly opening: number;
  readonly isShown: boolean;
  readonly isFailed: boolean;
}

export const hidden: Shown = { opening: 0, isShown: false, isFailed: false };

export const opens = ({ opening }: Shown, isFailed = false): Shown => ({
  opening: opening + 1,
  isShown: true,
  isFailed,
});

export const closes = (now: Shown, opening: number): Shown =>
  now.opening === opening ? { ...now, isShown: false } : now;

export const told = (now: Shown, isFailed: boolean): Shown =>
  isFailed ? opens(now, true) : { ...now, isFailed: false };

export function Device({
  client,
  saved,
  isFailed,
  onTold,
  onClose,
}: {
  client: Client;
  saved: Keeping;
  isFailed: boolean;
  onTold: (isFailed: boolean) => void;
  onClose: () => void;
}) {
  const said = texts.device;
  const [known, setKnown] = useState(saved);
  const [wanted, setWanted] = useState<boolean | null>(null);
  const { added, changes } = known.changes > saved.changes ? known : saved;
  const keeps = wanted ?? added;
  const keep = async (isTicked: boolean) => {
    if (wanted !== null) {
      return;
    }
    setWanted(isTicked);
    const answer = await client.keepAdded({ added: isTicked, changes });
    setKnown(answer ?? known);
    onTold(answer === null);
    setWanted(null);
  };
  return (
    <Dialog
      title={said.title}
      onClose={onClose}
      actions={
        <Button
          variant="outline"
          onClick={({ currentTarget }) => currentTarget.closest("dialog")?.close()}
        >
          {said.close}
        </Button>
      }
    >
      <label className="device-check">
        <input
          type="checkbox"
          checked={keeps}
          aria-disabled={wanted !== null}
          onChange={({ target }) => void keep(target.checked)}
        />
        {said.keep}
      </label>
      <p>{keeps ? said.kept : said.notKept}</p>
      <p>{said.later}</p>
      <div aria-live="polite">{isFailed && <p className="told">{said.failed}</p>}</div>
    </Dialog>
  );
}
