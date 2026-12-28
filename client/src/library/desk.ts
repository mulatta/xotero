import { createContext, type ReactNode, useContext } from "react";
import type { RecordId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Client } from "../host/tab.ts";
import type { Choice, Point } from "../ui/menu.tsx";
import type { Texts } from "../ui/typing.ts";

export interface Draft {
  holds(): boolean;
  mayDiscard(): Promise<boolean>;
}

export interface Desk {
  readonly client: Client;
  readonly row: LibraryRow;
  readonly typed: Texts;
  dialog(node: ReactNode): void;
  close(): void;
  hasDialog(): boolean;
  read(attachment: RecordId, opener: HTMLElement | null): void;
  menu(at: Point, label: string, choices: readonly Choice[]): void;
  say(text: string | null): void;
  show(record: RecordId): void;
  toList(): void;
  decide(file?: RecordId): void;
  hold(draft: Draft): () => void;
}

const Shared = createContext<Desk | null>(null);

export const DeskProvider = Shared.Provider;

export function useDesk(): Desk {
  const desk = useContext(Shared);
  if (desk === null) {
    throw new Error("no library is open");
  }
  return desk;
}
