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

export const hidden: Shown = {
  opening: 0,
  isShown: false,
  isFailed: false,
};

export const opens = ({ opening }: Shown, isFailed = false): Shown => ({
  opening: opening + 1,
  isShown: true,
  isFailed,
});

export const closes = (now: Shown, opening: number): Shown =>
  now.opening === opening ? { ...now, isShown: false } : now;

export const told = (now: Shown, isFailed: boolean, isOpen: boolean): Shown =>
  !isFailed ? { ...now, isFailed: false } : isOpen ? { ...now, isFailed: true } : opens(now, true);

export function Device({
  client,
  saved,
  isUnprotected,
  isFailed,
  onTold,
  onClose,
}: {
  client: Client;
  saved: Keeping;
  isUnprotected: boolean;
  isFailed: boolean;
  onTold: (isFailed: boolean, isOpen: boolean) => void;
  onClose: () => void;
}) {
  const said = texts.device;
  const { unprotected } = texts.notices;
  const [warns] = useState(isUnprotected);
  const [known, setKnown] = useState(saved);
  const [wanted, setWanted] = useState<boolean | null>(null);
  const { added, changes } = known.changes > saved.changes ? known : saved;
  const keeps = wanted ?? added;
  const keep = async (isTicked: boolean, dialog: HTMLDialogElement | null) => {
    if (wanted !== null) {
      return;
    }
    setWanted(isTicked);
    const answer = await client.keepAdded({ added: isTicked, changes });
    setKnown(answer ?? known);
    onTold(answer === null, dialog?.open === true);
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
      {warns && (
        <div className="box device-unprotected">
          <h3>{unprotected.title}</h3>
          <p>{unprotected.text}</p>
        </div>
      )}
      <label className="device-check">
        <input
          type="checkbox"
          checked={keeps}
          aria-disabled={wanted !== null}
          onChange={({ target }) => void keep(target.checked, target.closest("dialog"))}
        />
        {said.keep}
      </label>
      <p>{keeps ? said.kept : said.notKept}</p>
      <p>{said.later}</p>
      <div aria-live="polite">{isFailed && <p className="told">{said.failed}</p>}</div>
    </Dialog>
  );
}
