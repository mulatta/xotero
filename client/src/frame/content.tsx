import type { RecordId } from "../api/generated.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Client } from "../host/tab.ts";
import { LibraryView } from "../library/view.tsx";
import { texts } from "./texts.ts";

export interface ContentProps {
  readonly client: Client;
  readonly row: LibraryRow;
  readonly side: Element | null;
  readonly onDecide: (file?: RecordId) => void;
  readonly onListed: () => void;
}

export function Content({ client, row, side, onDecide, onListed }: ContentProps) {
  const { loading, halted } = texts.content;
  if (row.state === "halted" || !row.shown) {
    return <p className="empty">{row.state === "halted" ? halted : loading}</p>;
  }
  return (
    <LibraryView
      key={row.library}
      client={client}
      row={row}
      side={side}
      onDecide={onDecide}
      onListed={onListed}
    />
  );
}
