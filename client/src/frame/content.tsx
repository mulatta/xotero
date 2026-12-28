import type { RefObject } from "react";
import type { RecordId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import { late } from "../host/late.ts";
import type { Client } from "../host/tab.ts";
import type { Target } from "../library/copying.ts";
import type { Copier } from "../library/view.tsx";
import { NotLoaded, useLate } from "../ui/late.tsx";
import type { Here, InLibrary } from "../ui/address.ts";
import { texts } from "./texts.ts";

export const lateLibrary = late(() => import("../library/view.tsx"));

export interface ContentProps {
  readonly client: Client;
  readonly row: LibraryRow;
  readonly here: Here;
  readonly address: InLibrary;
  readonly arrival: number;
  readonly side: Element | null;
  readonly targets: readonly Target[];
  readonly copier: RefObject<Copier | null>;
  readonly onDecide: (file?: RecordId) => void;
  readonly onListed: () => void;
}

export function Content({ row, ...given }: ContentProps) {
  const library = useLate(lateLibrary);
  const { loading, halted } = texts.content;
  if (row.state === "halted") {
    return <p className="empty">{halted}</p>;
  }
  if (library.at === "failed") {
    return (
      <div className="empty">
        <NotLoaded why={library.why} onAgain={() => void lateLibrary.load()} />
      </div>
    );
  }
  if (!row.shown || library.at === "coming") {
    return <p className="empty">{loading}</p>;
  }
  return <library.part.LibraryView key={row.library} row={row} {...given} />;
}
