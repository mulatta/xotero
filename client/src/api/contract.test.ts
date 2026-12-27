import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { call } from "./call.ts";
import type {
  AccessToken,
  Cells,
  ChangeNumber,
  Command,
  CommandId,
  Commands,
  CommandType,
  Creator,
  Entry,
  Epoch,
  Fields,
  LibraryId,
  Outcome,
  Outcomes,
  Page,
  Problem,
  PurgeDigest,
  RecordId,
  Setting,
  Sha256,
  UserId,
} from "./generated.ts";

const id = "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35" as CommandId;
const base = "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70" as CommandId;
const record = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03" as RecordId;
const other = "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c04" as RecordId;
const sha256 = "ab".repeat(32) as Sha256;

const creators: Creator[] = [
  { role: "author", family: "Doe", given: "Jane" },
  { role: "editor", name: "An institute" },
];

const fields: Fields = {
  item: {
    type: "article",
    creators,
    DOI: "10.1234/example.5678",
    ISBN: "9780000000002",
    ISSN: "0000-0000",
    PMID: "1",
    abstract: "An abstract",
    accessed: "2027-01-07",
    archive: "An archive",
    callNumber: "A 1",
    citationKey: "doe2027",
    date: "2027",
    edition: "2",
    extra: "More",
    institution: "An institute",
    issue: "1",
    language: "en",
    number: "7",
    pages: "10-20",
    place: "A place",
    publication: "Journal of Examples",
    publisher: "A publisher",
    rights: "Some",
    series: "A series",
    shortTitle: "Short",
    title: "A title",
    url: "https://example.org/",
    volume: "3",
  },
  note: { text: "<p>A note</p>" },
  attachment: { accessed: "2027-01-07", title: "A file", url: "https://example.org/a.pdf" },
  annotation: {
    color: "#ff8800",
    comment: "A comment",
    order: "a0",
    page: "3",
    position: "{}",
    text: "Marked",
    type: "highlight",
  },
  collection: { name: "To read" },
};

const commands: Commands = {
  "item.create": { item: record, values: fields.item },
  "item.set": { item: record, field: "creators", value: creators, base },
  "item.tag": { item: record, tag: "to read", present: true, base: null },
  "item.retag": { item: record, tag: "to read", to: "read", base, to_base: null },
  "item.collect": { item: record, collection: other, present: true, base: null },
  "item.link": { item: record, other, present: false, base },
  "note.create": { note: record, parent: other, values: fields.note },
  "note.set_text": { note: record, text: "<p>Another</p>", base },
  "attachment.create": { attachment: record, parent: null, values: fields.attachment },
  "attachment.set": { attachment: record, field: "title", value: "A title", base },
  "attachment.set_file": {
    attachment: record,
    sha256,
    size: 482113,
    filename: "Paper.pdf",
    content_type: "application/pdf",
    base: null,
  },
  "annotation.create": { annotation: record, parent: other, values: fields.annotation },
  "annotation.set": { annotation: record, field: "comment", value: "Another", base },
  "collection.create": { collection: record, parent: null, values: fields.collection },
  "collection.set": { collection: record, field: "name", value: "Read", base },
  "record.trash": { record, trashed: true, base: null },
  "record.move": { record, parent: other, base },
  "record.purge": { record, base: "cd".repeat(32) as PurgeDigest },
  "tag.color": { tag: "to read", color: "#ff8800", base: null },
  "tag.recolor": { tag: "to read", to: "read", color: "#ff8800", base, to_base: null },
};

const outcomes: { [R in Outcome["result"]]: Extract<Outcome, { result: R }> } = {
  applied: { id, result: "applied", number: 1013 as ChangeNumber, version: id },
  conflict: { id, result: "conflict" },
  gone: { id, result: "gone" },
  denied: { id, result: "denied" },
  file_missing: { id, result: "file_missing" },
  invalid: { id, result: "invalid", rule: "limit" },
  early: { id, result: "early" },
  expired: { id, result: "expired" },
};

const problems: { [C in Problem["code"]]: Extract<Problem, { code: C }> } = {
  malformed: { code: "malformed" },
  epoch_changed: { code: "epoch_changed" },
  denied: { code: "denied" },
  client_too_old: { code: "client_too_old", lowest: 2 },
  delete_copy: { code: "delete_copy" },
  file_too_large: { code: "file_too_large" },
  not_uploaded: { code: "not_uploaded" },
  file_missing: { code: "file_missing" },
  file_changed: { code: "file_changed" },
  too_many_words: { code: "too_many_words" },
  text_too_slow: { code: "text_too_slow" },
  identifier: { code: "identifier" },
  file_unreadable: { code: "file_unreadable" },
  translation_missing: { code: "translation_missing" },
  translation_busy: { code: "translation_busy" },
  translation_slow: { code: "translation_slow" },
  translation_refused: { code: "translation_refused", rule: "shape" },
};

const state = { purged: false, trashed: false };
const cells: { [K in keyof Cells]: Required<Cells[K]> } = {
  item: { ...fields.item, ...state, "tag:to read": true, [`link:${other}`]: true },
  note: { ...fields.note, ...state, parent: other },
  attachment: {
    ...fields.attachment,
    ...state,
    parent: null,
    file: { content_type: "application/pdf", filename: "Paper.pdf", sha256, size: 482113 },
  },
  annotation: { ...fields.annotation, ...state, parent: other },
  collection: { ...fields.collection, ...state, parent: null },
  library: { "color:to read": "#ff8800" },
};

const epoch = "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17" as Epoch;
const library = "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02" as LibraryId;
const account = "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83" as UserId;
const server = { origin: "https://xotero.example.org", token: "xoa" as AccessToken };
const params = { library };

function answering(body: unknown, status = 200): RequestInit[] {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", (_: URL, init: RequestInit) => {
    requests.push(init);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a request carries a command of every type and gets every result", async () => {
  const sent = Object.entries(commands).map(
    ([type, keys]) => ({ id, type: type as CommandType, ...keys }) as Command,
  );
  const answer: Outcomes = { epoch, outcomes: Object.values(outcomes) };
  const requests = answering(answer);
  const result = await call(server, "commands", { params, body: { epoch, commands: sent } });
  expect(JSON.parse(String(requests[0]?.body))).toEqual({ epoch, commands: sent });
  expect(result).toMatchObject({ ok: true, answer });
});

test("a page carries the cells of every kind", async () => {
  const number = 1 as ChangeNumber;
  const changes = Object.entries(cells).map(
    ([kind, cells]) =>
      ({
        number,
        command: id,
        record: kind === "library" ? library : record,
        kind,
        account,
        cells,
      }) as Entry,
  );
  const after = 0 as ChangeNumber;
  const answer: Page = { epoch, after, through: number, head: number, changes };
  answering(answer);
  const result = await call(server, "changes", { params, query: { epoch, after } });
  expect(result).toMatchObject({ ok: true, answer });
});

test.each(Object.values(problems))("a refusal tells the code $code", async (problem) => {
  answering(problem, 400);
  const result = await call(server, "libraries", {});
  expect(result).toMatchObject({ ok: false, failure: { kind: "refused", problem } });
});

test("the types keep apart what the server keeps apart", () => {
  expectTypeOf<RecordId>().not.toExtend<CommandId>();
  expectTypeOf<ChangeNumber>().not.toExtend<CommandId>();
  expectTypeOf<number>().not.toExtend<ChangeNumber>();
  expectTypeOf<string>().not.toExtend<RecordId>();
  expectTypeOf<PurgeDigest>().not.toExtend<Sha256>();
  expectTypeOf<{ field: "title"; value: Creator[] }>().not.toExtend<Setting<"item">>();
  expectTypeOf<{ field: "text"; value: string }>().not.toExtend<Setting<"collection">>();
  expectTypeOf<{ role: "author"; name: string; family: string }>().not.toExtend<Creator>();
});
