import type { LibraryRow } from "../core/read.ts";
import type { Client } from "../host/tab.ts";
import { texts } from "./texts.ts";

export interface ContentProps {
  readonly client: Client;
  readonly row: LibraryRow;
}

export function Content({ row }: ContentProps) {
  const { empty, loading, halted } = texts.content;
  return <p className="empty">{row.state === "halted" ? halted : row.shown ? empty : loading}</p>;
}
