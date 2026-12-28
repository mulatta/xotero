import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { live } from "../../test/situations.ts";
import type { Command, CommandId, LibraryId, RecordId } from "../api/generated.ts";
import type { Base } from "../core/command.ts";
import type { KeptEdit } from "../core/read/kept.ts";
import type { LibraryRow } from "../core/read/libraries.ts";
import type { Question } from "../core/read.ts";
import type { ServerMs } from "../core/time.ts";
import type { Client } from "../host/tab.ts";
import { Decide } from "./decide.tsx";
import { texts } from "./texts.ts";

const library = "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6" as LibraryId;
const note = "01a28dc0-1f4b-7d63-9a27-aaaaaaaaaaaa" as RecordId;
const row = {
  library,
  state: "open",
  rights: { records: true, readFiles: true },
} as LibraryRow;

function placeOf(text: string, ...before: string[]): string {
  const id = "e9" as CommandId;
  const edit: KeptEdit = {
    id,
    library,
    record: note,
    command: { id, type: "note.set_text", note, text, base: null } as Command,
    why: "conflict",
    server: {
      text: "here",
      value: "<p>theirs</p>",
      base: { version: "b" } as unknown as Base,
      from: "server",
      kept: [id],
    },
    second: null,
    known: [null, null],
    entry: { kind: "note", title: "theirs", parent: null },
    made: 0 as ServerMs,
    before: before.map((text, n) => ({ id: `e${n}` as CommandId, text })),
  };
  const client = {
    watch: ({ ask }: Question) => live(ask === "kept" ? { edits: [edit], files: [] } : []),
  } as unknown as Client;
  return renderToStaticMarkup(
    <Decide client={client} rows={[row]} nameOf={() => "Mine"} from={undefined} />,
  );
}

describe("a refused text of a note that the user went on writing", () => {
  const { earlier } = texts.decide;

  test("is one change with the latest text and the text before the refusal", () => {
    const html = placeOf("<p>one three</p>", "<p>one two</p>");
    expect(html).toContain("1 change needs your decision.");
    expect(html).toMatch(/<details[^>]* open=""[^>]*><summary>[^<]*<\/summary>/);
    expect(html).toContain(earlier.title);
    expect(html).toMatch(/<mark[^>]*>two<\/mark>/);
  });

  test("keeps the earlier text closed when the latest one has every word of it", () => {
    const html = placeOf("<p>one two three</p>", "<p>one two</p>");
    expect(html).toContain(earlier.title);
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  test("shows no earlier text when there is none", () => {
    expect(placeOf("<p>one</p>")).not.toContain("<details");
  });
});
