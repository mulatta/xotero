import type { LibraryId, RecordId } from "../api/generated.ts";
import type { Client, Quoted } from "../host/tab.ts";
import { useAnswer } from "../ui/live.ts";
import { MenuButton } from "../ui/menu.tsx";
import { shared } from "../ui/texts.ts";
import { whyNot } from "../ui/unsaved.ts";
import type { Queue } from "./queue.ts";
import { htmlOfQuote, type Quotation } from "./quote.ts";
import { texts } from "./texts.ts";

export interface Asked {
  readonly of: string;
  readonly quotation: () => Promise<Quotation | null>;
}

export interface Noting {
  readonly client: Client;
  readonly library: LibraryId;
  readonly item: RecordId;
  put(asked: Asked, note: RecordId | null, title: string): Promise<string | null>;
}

export function notingOf({
  client,
  library,
  attachment,
  item,
  queue,
  isOpen,
  onTrouble,
}: {
  client: Client;
  library: LibraryId;
  attachment: RecordId;
  item: RecordId;
  queue: Queue;
  isOpen: () => boolean;
  onTrouble: (why: string | null) => void;
}): Noting {
  const { toNote } = texts;
  const saidOf = (answer: Quoted, note: RecordId | null, title: string): string | null => {
    if (answer.saved) {
      onTrouble(null);
      const [fate] = answer.fates;
      if (fate?.fate !== "saved") {
        return toNote.kept(title);
      }
      return note === null ? toNote.made : toNote.added(title);
    }
    switch (answer.why) {
      case "moved":
        return toNote.moved;
      case "gone":
        return toNote.gone(title);
      case "away":
        onTrouble(toNote.away);
        return null;
      default:
        onTrouble(whyNot(answer));
        return null;
    }
  };
  const put = async ({ quotation }: Asked, note: RecordId | null, title: string) => {
    const quoted = await quotation();
    if (quoted === null || !isOpen()) {
      return null;
    }
    const html = htmlOfQuote(quoted);
    try {
      const answer = await client.quote(library, {
        attachment,
        item,
        note,
        html,
      });
      return saidOf(answer, note, title);
    } catch (failure) {
      console.error(failure);
      onTrouble(shared.unsaved.failed);
      return null;
    }
  };
  return {
    client,
    library,
    item,
    put: (asked, note, title) =>
      queue.once(JSON.stringify([asked.of, item, note]), () => put(asked, note, title)),
  };
}

const nameOf = (title: string) =>
  title.replace(/[؜‎‏‪-‮⁦-⁩]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);

export function ToNote({
  noting: { client, library, item },
  onChoose,
}: {
  noting: Noting;
  onChoose: (note: RecordId | null, title: string) => Promise<void>;
}) {
  const answer = useAnswer(client, { ask: "record", library, record: item });
  const { toNote } = texts;
  const notes = (answer?.children ?? []).filter(({ kind, trashed }) => kind === "note" && !trashed);
  const named = notes.map(({ record, title }) => ({
    record,
    own: nameOf(title) || toNote.untitled,
  }));
  const isShared = (name: string) =>
    named.filter(({ own }) => own === name).length + (name === toNote.fresh ? 1 : 0) > 1;
  const taken = new Set([toNote.fresh, ...named.map(({ own }) => own)]);
  const numbered = (own: string) => {
    let nth = 1;
    while (taken.has(toNote.nth(own, nth))) {
      nth += 1;
    }
    taken.add(toNote.nth(own, nth));
    return toNote.nth(own, nth);
  };
  const choices = [
    ...named.map(({ record, own }) => {
      const name = isShared(own) ? numbered(own) : own;
      return { key: record, label: name, run: () => onChoose(record, name) };
    }),
    { label: toNote.fresh, run: () => onChoose(null, toNote.fresh) },
  ];
  return (
    <MenuButton
      label={toNote.label}
      name={toNote.label}
      choices={choices}
      variant="ghost"
      scope={item}
    />
  );
}
