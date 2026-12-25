import { type ExportFormat, limits, type RecordId } from "../api/generated.ts";
import type { Trouble } from "../host/tab.ts";
import type { At } from "./edits.ts";
import { plain } from "./plain.ts";
import { translate } from "./trouble.ts";

const endings = { ris: "ris", bibtex: "bib" } as const satisfies Record<ExportFormat, string>;

export function fileNameOf(name: string, format: ExportFormat): string {
  const kept = plain(name.replace(/[\\/:*?"<>|]/g, " "), 100).replace(/^[. ]+|[. ]+$/g, "");
  return `${kept || "library"}.${endings[format]}`;
}

export class Collected {
  readonly records: readonly RecordId[];
  readonly format: ExportFormat;
  done = 0;
  readonly #parts: string[] = [];
  readonly #keys = new Set<string>();
  #most: number = limits.exportRecords;

  constructor(records: readonly RecordId[], format: ExportFormat) {
    this.records = records;
    this.format = format;
  }

  get part(): readonly RecordId[] {
    return this.records.slice(this.done, this.done + this.#most);
  }

  add(text: string): void {
    this.done += this.part.length;
    if (text !== "") {
      this.#parts.push(this.format === "bibtex" ? this.#withOwnKeys(text) : text);
    }
  }

  halve(): boolean {
    const { length } = this.part;
    this.#most = Math.ceil(length / 2);
    return length > 1;
  }

  text(): string {
    return this.#parts.join("\n");
  }

  #withOwnKeys(text: string): string {
    return text.replace(/^(@\w+\{)([^,\s]+),$/gm, (_, head: string, key: string) => {
      let own = key;
      for (let n = 1; this.#keys.has(own); n += 1) {
        own = `${key}-${n}`;
      }
      this.#keys.add(own);
      return `${head}${own},`;
    });
  }
}

export async function collectExport(
  { client, library }: At,
  collected: Collected,
  goesOn: () => boolean,
): Promise<"done" | "left" | Trouble> {
  const { records, format } = collected;
  while (collected.done < records.length) {
    const body = { records: [...collected.part], format };
    const given = await translate(client, "export", { params: { library }, body });
    if (given.answer !== null) {
      collected.add(given.answer);
    } else if (given.trouble.why !== "too large" || !collected.halve()) {
      return given.trouble;
    }
    if (!goesOn()) {
      return "left";
    }
  }
  return "done";
}
