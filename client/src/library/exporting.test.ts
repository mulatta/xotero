import { describe, expect, test } from "vitest";
import { homeId, recordId } from "../../test/rows.ts";
import type { Export, RecordId } from "../api/generated.ts";
import type { Client, Translated } from "../host/tab.ts";
import { Collected, collectExport, fileNameOf } from "./exporting.ts";

const records = (count: number) => Array.from({ length: count }, (_, n) => recordId(n + 1));

function serverWith(answer: (body: Export) => Translated<"export">) {
  const asked: number[] = [];
  const client = {
    translate: async (_: "export", { body }: { body: Export }) => {
      asked.push(body.records.length);
      return answer(body);
    },
  } as unknown as Client;
  return { at: { client, library: homeId }, asked };
}
const ris = ({ records }: Export) => ({
  answer: records.map((record) => `TY  - BOOK\nID  - ${record}\nER  - \n`).join("\n"),
});
const idsIn = (text: string) => [...text.matchAll(/^ID {2}- (.*)$/gm)].map(([, id]) => id);
const troubled = (why: "slow" | "too large") => ({ answer: null, trouble: { why } }) as const;

describe("an export", () => {
  test("above the limit of the route goes out in several requests and is one file", async () => {
    const { at, asked } = serverWith(ris);
    const all = records(1_201);
    const kept = new Collected(all, "ris");
    const done: number[] = [];
    expect(await collectExport(at, kept, () => done.push(kept.done) > 0)).toBe("done");
    expect(asked).toEqual([500, 500, 201]);
    expect(done).toEqual([500, 1_000, 1_201]);
    expect(idsIn(kept.text())).toEqual(all);
  });

  test("goes on after a trouble where it stopped", async () => {
    let left = 1;
    const { at, asked } = serverWith((body) => {
      left -= 1;
      return left === -1 ? troubled("slow") : ris(body);
    });
    const kept = new Collected(records(900), "ris");
    expect(await collectExport(at, kept, () => true)).toEqual({ why: "slow" });
    expect(kept.done).toBe(500);
    expect(await collectExport(at, kept, () => true)).toBe("done");
    expect(asked).toEqual([500, 400, 400]);
    expect(idsIn(kept.text())).toEqual(records(900));
  });

  test("asks for fewer entries when the server finds them too large", async () => {
    const { at, asked } = serverWith((body) =>
      body.records.length > 130 ? troubled("too large") : ris(body),
    );
    const kept = new Collected(records(300), "ris");
    expect(await collectExport(at, kept, () => true)).toBe("done");
    expect(asked).toEqual([300, 150, 75, 75, 75, 75]);
    expect(idsIn(kept.text())).toEqual(records(300));
  });

  test("names the one entry that is too large by itself", async () => {
    const large = recordId(3);
    const { at } = serverWith((body) =>
      body.records.includes(large) ? troubled("too large") : ris(body),
    );
    const kept = new Collected(records(8), "ris");
    expect(await collectExport(at, kept, () => true)).toEqual({ why: "too large" });
    expect(kept.part[0]).toBe(large);
  });

  test("asks for nothing more once the user has left", async () => {
    const { at, asked } = serverWith(ris);
    expect(await collectExport(at, new Collected(records(1_500), "ris"), () => false)).toBe("left");
    expect(asked).toEqual([500]);
  });

  test("gives each entry of a BibTeX file a key of its own", async () => {
    const entry = (key: string) => `\n@article{${key},\n\ttitle = {@article\\{doe,}\n}\n`;
    const parts = [
      [entry("doe"), entry("doe-1"), entry("mine")],
      [entry("doe"), entry("mine"), entry("mine")],
    ];
    const { at } = serverWith(() => ({ answer: (parts.shift() ?? []).join("") }));
    const kept = new Collected(records(600), "bibtex");
    expect(await collectExport(at, kept, () => true)).toBe("done");
    const keys = [...kept.text().matchAll(/^@article\{(.*),$/gm)].map(([, key]) => key);
    expect(keys).toEqual(["doe", "doe-1", "mine", "doe-2", "mine-1", "mine-2"]);
    expect(kept.text().match(/title = \{@article\\\{doe,\}/g)).toHaveLength(6);
  });

  test("of nothing asks nothing", async () => {
    const { at, asked } = serverWith(ris);
    const kept = new Collected([] as RecordId[], "ris");
    expect(await collectExport(at, kept, () => true)).toBe("done");
    expect([asked, kept.text()]).toEqual([[], ""]);
  });
});

test("the file has the name of what it holds, without what a disk refuses", () => {
  expect(fileNameOf("Rivers", "ris")).toBe("Rivers.ris");
  expect(fileNameOf('a/b\\c:d*e?f"g<h>i|j\u202e', "bibtex")).toBe("a b c d e f g h i j.bib");
  expect(fileNameOf(" ..", "ris")).toBe("library.ris");
  expect(fileNameOf("x".repeat(400), "ris")).toHaveLength(104);
});
