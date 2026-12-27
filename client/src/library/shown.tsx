import { useId } from "react";
import type { Cell } from "../core/cells.ts";
import type { RecordAnswer } from "../core/read/record.ts";
import { Button } from "../ui/button.tsx";
import { addressOf, plain } from "./plain.ts";
import { texts } from "./texts.ts";

export type Shown<K extends RecordAnswer["kind"]> = Extract<RecordAnswer, { kind: K }>;

export const textOf = (cell: Cell<string>): string =>
  cell.text === "here" ? (cell.value ?? "") : "";

export const isTrue = (cell: Cell<boolean> | undefined): boolean =>
  cell?.text === "here" && cell.value === true;

export function OpenAddress({ address }: { address: string }) {
  const { item } = texts;
  if (address.trim() === "") {
    return null;
  }
  const found = addressOf(address);
  return found === null ? (
    <span className="field-after quiet">{item.noUrl}</span>
  ) : (
    <a
      className="field-after"
      href={found.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={item.openUrlLong(plain(found.href, 200))}
    >
      {item.openUrl}
    </a>
  );
}

export function AddFiles({
  label = texts.below.addFile,
  isOne = false,
  onFiles,
}: {
  label?: string;
  isOne?: boolean;
  onFiles: (files: readonly File[]) => Promise<void>;
}) {
  const id = useId();
  return (
    <>
      <Button variant="outline" onClick={() => document.getElementById(id)?.click()}>
        {label}
      </Button>
      <input
        id={id}
        type="file"
        multiple={!isOne}
        hidden
        aria-label={label}
        onChange={({ target }) => {
          const files = [...(target.files ?? [])];
          target.value = "";
          void onFiles(files);
        }}
      />
    </>
  );
}
