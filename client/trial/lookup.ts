import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { call } from "../src/api/call.ts";
import type { RecordId } from "../src/api/generated.ts";
import type { Tab, Upload } from "./browser.ts";
import {
  choose,
  create,
  type ScreenDevice as Device,
  groupIn,
  isOpen,
  lineOf,
  linesOf,
  newId,
  paneOf,
  press,
  programIn,
  type Sent,
  select,
  ScreenTrial as Trial,
  write,
} from "./devices.ts";
import { limits, until } from "./limits.ts";
import { removeFolder } from "./place.ts";
import { isAsked, options, report, Stage, synced } from "./stage.ts";
import { fakeLookups, openFiles, type Reply } from "./translator.ts";

declare global {
  interface Window {
    lost?: string[];
    ran?: string[];
    sendAgain: () => void;
    waits?: (string | null)[];
  }
}

const { values: given } = parseArgs({ options });
const browser = given.browser === "firefox" ? "firefox" : "chromium";

const long = "W".repeat(60_000);
const steals = (what: string) => `(window.ran ??= []).push('${what}')`;
const hostile = {
  title: `<img src=x onerror="${steals("a title")}">Title <b>bold</b>`,
  script: `javascript:${steals("an address")}`,
  tag: "<i>tag</i>",
  note: `<p onclick="${steals("a click")}">Kept words</p><script>${steals("a script")}</script><img src="https://evil.example/pixel.png"><a href="javascript:${steals("a link")}">a link</a>`,
};

const article = {
  key: "AAAA1111",
  version: 0,
  itemType: "journalArticle",
  creators: [
    { firstName: "Jane", lastName: "Doe", creatorType: "author" },
    { name: "Example Consortium", creatorType: "author" },
  ],
  tags: [{ tag: "river", type: 1 }, { tag: "delta" }],
  title: "Rivers of the north",
  DOI: "10.5555/rivers",
  date: "2020",
  publicationTitle: "Journal of Examples",
  libraryCatalog: "Example",
  attachments: 2,
};
const book = { itemType: "book", title: "A book of numbers", ISBN: "9780306406157" };
const held: (() => void)[] = [];
const isAnswered = { slow: false };

function answered(identifier: string): Reply | Promise<Reply> {
  const one = (more: object) => ({ items: [{ itemType: "book", ...more }] });
  switch (identifier) {
    case "10.5555/rivers":
      return {
        items: [article, { itemType: "note", parentItem: "AAAA1111", note: "<p>A found note</p>" }],
      };
    case "9780306406157":
      return { items: [book] };
    case "2301.12345v2":
      return { items: [{ itemType: "preprint", title: "A preprint" }] };
    case "123456":
      return { status: 501, items: [] };
    case "10.5555/unsafe":
      return one({ title: "Unsafe", homepage: "https://example.org" });
    case "10.5555/hostile":
      return {
        items: [
          {
            ...article,
            title: hostile.title,
            url: hostile.script,
            tags: [{ tag: hostile.tag }],
            abstractNote: long,
            creators: [{ name: long, creatorType: "author" }],
          },
          { itemType: "note", parentItem: "AAAA1111", note: hostile.note },
          { itemType: "book", title: long },
        ],
      };
    case "10.5555/held":
      return new Promise((resolve) => held.push(() => resolve(one({ title: "Held" }))));
    case "10.5555/slow":
      return isAnswered.slow ? one({ title: "Slow at first" }) : new Promise(() => {});
    default:
      return one({ title: `Book ${identifier}` });
  }
}

const folder = mkdtempSync(join(tmpdir(), "translators-"));
const lookups = await fakeLookups(folder, answered);
const logs = given.out ?? folder;
mkdirSync(logs, { recursive: true });
const files = await openFiles(folder, logs);
const environment = {
  XOTERO_TRANSLATION_LOOKUP_SOCKET: lookups.socket,
  XOTERO_TRANSLATION_FILES_SOCKET: files,
};
let stage: Stage;
const measured: string[] = [];

const byIdentifier = "By DOI, ISBN, PMID or arXiv id";
const byFile = "From a RIS or BibTeX file";
const dialogOf = (tab: Tab) => tab.getByRole("dialog");
const fieldOf = (tab: Tab) => tab.getByLabel("Identifiers, one on each line");
const alertOf = (tab: Tab) => dialogOf(tab).getByRole("alert");
const foundIn = (tab: Tab) =>
  dialogOf(tab).getByRole("list", { name: "The items that were found" });
const leftOut = (tab: Tab) => dialogOf(tab).locator(".left-out li").allInnerTexts();
const buttonOf = (tab: Tab, name: string) =>
  dialogOf(tab).getByRole("button", { name, exact: true });
const discard = async (tab: Tab) => {
  await press(tab, "Cancel");
  await tab.getByRole("button", { name: "Discard it", exact: true }).click();
  await dialogOf(tab).waitFor({ state: "hidden" });
};
const titlesOf = (tab: Tab) => tab.locator("tr[data-record] .line-title bdi").allInnerTexts();
const lookupsOf = (device: Device) =>
  device.way.asked.filter((what) => /^POST .*\/(lookup|convert|export)$/.test(what)).length;

async function open(tab: Tab, how: string): Promise<void> {
  await press(tab, "New item or file");
  await choose(tab, how);
  await tab.getByRole("dialog", { name: how }).waitFor();
}

async function says(tab: Tab, words: string | RegExp): Promise<void> {
  await dialogOf(tab).getByText(words).first().waitFor();
}

// Playwright waits for a button with aria-disabled to be enabled, and a user can click it.
const pressAnyway = (tab: Tab, name: string) =>
  buttonOf(tab, name).evaluate((button) => button.click());

async function shows(tab: Tab, ...titles: string[]): Promise<void> {
  let found: string[] = [];
  await until(`the list ${JSON.stringify(titles)}`, async () => {
    found = await titlesOf(tab);
    return JSON.stringify(found) === JSON.stringify(titles);
  }).catch((failure) => {
    throw new Error(`${failure.message}, but ${JSON.stringify(found).slice(0, 500)}`);
  });
}

async function total(tab: Tab, words: string): Promise<void> {
  let found = "";
  await until(`the status ${words}`, async () => {
    found = (await tab.locator(".status").allInnerTexts()).join();
    return found.includes(words);
  }).catch((failure) => {
    throw new Error(`${failure.message}, but ${found}`, { cause: failure });
  });
}

const text = (name: string, content: string | Buffer): Upload => ({
  name,
  mimeType: "text/plain",
  buffer: Buffer.from(content),
});

const chooseFile = (tab: Tab, file: Upload) =>
  dialogOf(tab).locator("input[type=file]").setInputFiles([file]);

const dropFiles = (tab: Tab, content: string, ...names: string[]) =>
  tab.locator(".incoming-form").evaluate(
    (element, { names, content }) => {
      const data = new DataTransfer();
      for (const name of names) {
        data.items.add(new File([content], name));
      }
      for (const type of ["dragenter", "dragover", "drop"]) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data });
        element.dispatchEvent(event);
      }
    },
    { names, content },
  );

const objects = (tab: Tab) =>
  tab.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });

async function valuesOf(tab: Tab, title: string, ...labels: string[]): Promise<unknown[]> {
  await select(tab, title);
  const pane = paneOf(tab);
  const values: unknown[] = [];
  for (const label of labels) {
    values.push(await pane.getByLabel(label, { exact: true }).first().inputValue());
  }
  return values;
}

async function identifiers(at: Trial): Promise<void> {
  const [one, two] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  await press(tab, "New collection");
  await dialogOf(tab).getByLabel("Name").fill("Water");
  await tab.keyboard.press("Enter");
  await tab.getByRole("treeitem", { name: "Water", exact: true }).click();
  await synced(tab);
  const before = one.way.asked.filter((what) => what.endsWith("/commands")).length;

  await open(tab, byIdentifier);
  await at.focused(tab, "in the dialog for identifiers");
  const without = `PMID: 123456\nno identifier\n10.5555/unsafe\n10.5555/a#b\n10.5555/${"x".repeat(1_100)}`;
  await fieldOf(tab).fill(`https://doi.org/10.5555/rivers\nISBN 978-0-306-40615-7\n\n${without}`);
  await at.named(tab, "the dialog for identifiers");
  await press(tab, "Look up");
  await says(tab, "2 items found. Nothing is added yet.");
  await buttonOf(tab, "Try again").waitFor();
  const refused =
    "The service does not take this as a DOI, ISBN, PMID or arXiv id. If it is one, add the item by hand.";
  const seen = async () =>
    (await foundIn(tab).locator("li").allInnerTexts()).map((line) =>
      line.split("\n").filter((part) => part.trim() !== ""),
    );
  await at.becomesEqual(
    seen,
    [
      [
        "10.5555/rivers",
        "Rivers of the north",
        "Article · Doe, Jane and 1 more · 2020 · Journal of Examples",
        "Tags: river, delta",
        "Note: A found note",
      ],
      ["9780306406157", "A book of numbers", "Book"],
      ["123456", "The service found nothing under this identifier."],
      ["no identifier", refused],
      [
        "10.5555/unsafe",
        "xotero refused the answer of the service, because it was broken or unsafe (field).",
      ],
      ["10.5555/a#b", refused],
      [`10.5555/${"x".repeat(192)}`, refused],
    ],
    "each line has its own answer",
  );
  at.equal(
    await leftOut(tab),
    [
      "The service named 2 files, and xotero does not fetch them. Add them to the items by hand.",
      "xotero has no field for these: Library catalog.",
    ],
    "the preview of a lookup names what is left out",
  );
  await at.named(tab, "the preview");
  await sleep(1_000);
  const during = one.way.asked.filter((what) => what.endsWith("/commands")).length;
  at.equal([during, await linesOf(tab).count()], [before, 0], "nothing is stored before the click");
  const asked = lookupsOf(one);
  await press(tab, "Try again");
  await until("the second question", async () => lookupsOf(one) === asked + 1);
  await buttonOf(tab, "Add 2 items").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await at.focused(tab, "after the items were added");
  await tab.getByText("2 items added").waitFor();
  await shows(tab, "A book of numbers", "Rivers of the north");
  await open(tab, byIdentifier);
  await at.becomesEqual(
    () => fieldOf(tab).inputValue(),
    without,
    "the lines without an added item stay",
  );
  await discard(tab);
  await synced(tab);

  await one.connect(tab, false);
  await select(tab, "A book of numbers");
  await write(tab, "Publisher", "Written offline");
  await one.connect(tab, true);
  await synced(tab);

  const other = await two.open(at.user);
  await synced(other);
  await other.getByRole("treeitem", { name: "Water", exact: true }).click();
  await shows(other, "A book of numbers", "Rivers of the north");
  for (const device of [tab, other]) {
    await at.becomesEqual<unknown>(
      () => valuesOf(device, "Rivers of the north", "Type", "DOI", "Date", "Publication"),
      ["article", "10.5555/rivers", "2020", "Journal of Examples"],
      "the fields of a found item",
    );
    await at.becomesEqual<unknown>(
      async () => [
        await paneOf(device).getByLabel("Family name of creator 1").inputValue(),
        await paneOf(device).getByLabel("Name of creator 2").inputValue(),
        (await paneOf(device).locator(".chips bdi").allInnerTexts()).sort(),
      ],
      ["Doe", "Example Consortium", ["Water", "delta", "river"]],
      "the creators, tags and collection of a found item",
    );
    await paneOf(device).locator(".child").first().click();
    await paneOf(device).getByText("A found note").waitFor();
  }
  await at.becomesEqual<unknown>(
    () => valuesOf(other, "A book of numbers", "ISBN", "Publisher"),
    ["9780306406157", "Written offline"],
    "a found item is edited without a connection",
  );
}

const ris = (count: number, name = "Paper") =>
  Array.from({ length: count }, (_, n) =>
    [
      "TY  - JOUR",
      `TI  - ${name} ${String(n + 1).padStart(4, "0")}`,
      "AU  - Doe, Jane",
      "PY  - 2021",
      "KW  - imported",
      ...(n === 0 ? ["N1  - A note of the file", "J2  - Ex.", "L1  - file:///home/a.pdf"] : []),
      "ER  - ",
      "",
    ].join("\r\n"),
  ).join("\r\n");

const bibtex = `@book{deltas,
  title = {Deltas},
  author = {Kim, Ada and {A Group}},
  year = {1999},
  publisher = {Example Press},
  keywords = {water, sand},
  file = {Full text:/home/a.pdf:application/pdf}
}
`;

async function aFile(at: Trial): Promise<void> {
  const [one, two] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  await open(tab, byFile);
  await at.focused(tab, "in the dialog for a file");
  await chooseFile(tab, text("refs.ris", ris(130)));
  await says(tab, "130 items found. Nothing is added yet.");
  await says(tab, "30 more items not shown here");
  at.equal(
    await leftOut(tab),
    [
      "The service named 1 file, and xotero does not fetch it. Add it to the items by hand.",
      "xotero has no field for these: Journal abbreviation.",
    ],
    "the preview of a file names what is left out",
  );
  await foundIn(tab).getByText("A note of the file").waitFor();
  at.equal(await linesOf(tab).count(), 0, "nothing of a file is stored before the click");
  await at.named(tab, "the preview of a file");

  await dropFiles(tab, bibtex, "deltas.bib");
  await says(tab, "1 item found. Nothing is added yet.");
  await at.becomesEqual(
    async () => (await foundIn(tab).locator("li").first().innerText()).split("\n"),
    ["Deltas", "Book · Kim, Ada and 1 more · 1999", "Tags: water, sand"],
    "a file that was dropped takes the place of the first",
  );
  await buttonOf(tab, "Add 1 item").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await shows(tab, "Deltas");

  await open(tab, byFile);
  await chooseFile(tab, text("refs.ris", ris(130)));
  await buttonOf(tab, "Add 130 items").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await tab.getByText("130 items added").waitFor();
  await total(tab, "131 entries");
  await synced(tab);

  const other = await two.open(at.user);
  await synced(other);
  await total(other, "131 entries");
  await other.getByRole("button", { name: "imported, 130 items" }).waitFor();
  await at.becomesEqual<unknown>(
    () => valuesOf(other, "Deltas", "Type", "Date", "Publisher"),
    ["book", "1999", "Example Press"],
    "the fields of a BibTeX entry",
  );

  await open(tab, byFile);
  await chooseFile(tab, text("later.ris", ris(400, "Later")));
  await buttonOf(tab, "Add 400 items").click();
  await dialogOf(tab).getByText("Adding the items").waitFor();
  await tab.keyboard.press("Tab");
  const wasAdding = await dialogOf(tab).getByText("Adding the items").count();
  await dialogOf(tab).waitFor({ state: "hidden" });
  at.equal(wasAdding, 1, "the key Tab comes while the dialog adds its items");
  await at.becomesEqual(
    () => paneOf(tab).getByLabel("Title", { exact: true }).first().inputValue(),
    "Later 0400",
    "a dialog that is still open when its items are added selects the last, after a key in it too",
  );
}

async function saved(tab: Tab): Promise<{ name: string; text: string }> {
  const [file] = await Promise.all([tab.waitForEvent("download"), buttonOf(tab, "Export").click()]);
  return { name: file.suggestedFilename(), text: readFileSync(await file.path(), "utf8") };
}
const titlesIn = (text: string) =>
  [...text.matchAll(/^(?:TI {2}- |\ttitle = \{)(.*?)\}?,?$/gm)].map(([, title]) => title);
const askToExport = async (tab: Tab) => {
  await press(tab, "Export");
  await tab.getByRole("dialog", { name: "Export items" }).waitFor();
};
const radio = (tab: Tab, name: string) => dialogOf(tab).getByLabel(name, { exact: true });

async function anExport(at: Trial): Promise<void> {
  const { send } = await programIn(stage, at.user);
  const [first, second, third, shelf] = Array.from({ length: 4 }, () => newId<RecordId>()) as [
    RecordId,
    RecordId,
    RecordId,
    RecordId,
  ];
  const values = { type: "article" as const, date: "2020" };
  const creators = [{ role: "author" as const, family: "Doe", given: "Jane" }];
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "A/B: rivers" } },
    { type: "item.create", item: first, values: { ...values, title: "Alpha", creators } },
    { type: "item.create", item: second, values: { ...values, title: "Beta", creators } },
    { type: "item.create", item: third, values: { type: "book", title: "Gamma 강" } },
    { type: "item.tag", item: second, tag: "wet", present: true, base: null },
    { type: "item.collect", item: second, collection: shelf, present: true, base: null },
    { type: "record.trash", record: third, trashed: true, base: null },
    { type: "note.create", note: newId(), parent: null, values: { text: "<p>Loose note</p>" } },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);

  await askToExport(tab);
  await at.focused(tab, "in the dialog for an export");
  await at.named(tab, "the dialog for an export");
  at.device(0).way.refuses = { what: /\/export$/, status: 413 };
  await buttonOf(tab, "Export").click();
  await says(tab, "The entry “Alpha” is too large for the service. Leave it out.");
  at.device(0).way.refuses = null;
  const whole = await saved(tab);
  await dialogOf(tab).waitFor({ state: "hidden" });
  await tab.getByText("The browser saves library.ris").waitFor();
  await at.focused(tab, "after an export");
  at.equal(
    [whole.name, titlesIn(whole.text)],
    ["library.ris", ["Alpha", "Beta"]],
    "the library has its items without the trash and the notes",
  );
  at.holds(whole.text.includes("KW  - wet"), "an export has the tags", whole.text);

  await tab.getByRole("treeitem", { name: "A/B: rivers", exact: true }).click();
  await shows(tab, "Beta");
  await askToExport(tab);
  await radio(tab, "BibTeX").check();
  const collection = await saved(tab);
  at.equal(
    [collection.name, titlesIn(collection.text), collection.text.includes("@article{")],
    ["A B rivers.bib", ["Beta"], true],
    "a collection as BibTeX",
  );

  await press(tab, "All entries");
  await lineOf(tab, "Alpha").click();
  await askToExport(tab);
  await radio(tab, "The selection (1 entry)").waitFor();
  const chosen = await saved(tab);
  at.equal([chosen.name, titlesIn(chosen.text)], ["selection.ris", ["Alpha"]], "the selection");

  await lineOf(tab, "Loose note").click();
  await askToExport(tab);
  await buttonOf(tab, "Export").click();
  await says(tab, "There is no item among these entries");
  await press(tab, "Cancel");

  at.device(0).way.cut = /\/commands$/;
  await create(tab, "Book", "Not sent yet");
  await askToExport(tab);
  await says(tab, /changes? (has|have) not reached the server/);
  await press(tab, "Cancel");
  at.device(0).way.cut = null;
}

async function largeExport(at: Trial): Promise<void> {
  const { send } = await programIn(stage, at.user);
  const count = 620;
  await send(
    ...Array.from(
      { length: count },
      (_, n): Sent => ({
        type: "item.create",
        item: newId<RecordId>(),
        values: {
          type: "article",
          title: `Same rivers`,
          date: "2020",
          extra: `number ${n}`,
          creators: [{ role: "author", family: "Doe", given: "Jane" }],
        },
      }),
    ),
  );
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  const stopsAfterTheFirstPart = async () => {
    const first = device.way.hold(/^POST .*\/export$/);
    await buttonOf(tab, "Export").click();
    await first.caught;
    await says(tab, /(^|\D)0 of 620 entries/);
    const second = device.way.hold(/^POST .*\/export$/);
    first.release();
    await second.caught;
    await says(tab, "500 of 620 entries");
    device.way.refuses = { what: /\/export$/, status: 504, code: "translation_slow" };
    second.release();
    await says(tab, "The service took too long.");
    device.way.refuses = null;
  };
  await askToExport(tab);
  await radio(tab, "BibTeX").check();
  await stopsAfterTheFirstPart();
  const asked = lookupsOf(device);
  const [file] = await Promise.all([
    tab.waitForEvent("download"),
    buttonOf(tab, "Try again").click(),
  ]);
  const content = readFileSync(await file.path(), "utf8");
  const keys = [...content.matchAll(/^@article\{(.*),$/gm)].map(([, key]) => key);
  at.equal(
    [keys.length, new Set(keys).size],
    [count, count],
    "a library above the limit of a request is one file, and each key is there once",
  );
  at.equal(lookupsOf(device) - asked, 1, "a new try asks only for the part that is missing");

  await askToExport(tab);
  await stopsAfterTheFirstPart();
  await radio(tab, "BibTeX").check();
  const { name, text: other } = await saved(tab);
  const starts = [/^TY {2}- /gm, /^@article\{/gm].map((start) => [...other.matchAll(start)].length);
  at.equal([name, ...starts], ["library.bib", 0, count], "another format begins a new file");
}

async function wrongIdentifier(at: Trial): Promise<void> {
  const device = at.device(0);
  const { way } = device;
  const tab = await device.open(at.user);
  await synced(tab);
  const lines = "10.5555/one\n9780306406157";
  const keeps = async (about: string) => {
    at.equal(await fieldOf(tab).inputValue(), lines, `the identifiers stay: ${about}`);
    at.equal(await linesOf(tab).count(), 0, `nothing is stored: ${about}`);
  };
  await open(tab, byIdentifier);
  await fieldOf(tab).fill(lines);
  await device.connect(tab, false);
  await says(tab, "You are offline. This needs the server");
  await pressAnyway(tab, "Try again");
  await fieldOf(tab).press("Enter");
  await sleep(500);
  at.equal(lookupsOf(device), 0, "nothing is sent without a connection");
  await keeps("offline");
  await device.connect(tab, true);
  await alertOf(tab).waitFor({ state: "detached" });
  await sleep(3_000);
  at.equal(lookupsOf(device), 0, "nothing is sent later by itself");

  way.cut = /\/lookup$/;
  await buttonOf(tab, "Look up").click();
  await says(tab, "The server did not answer. Check the connection.");
  await keeps("no answer");
  way.cut = null;

  await tab.keyboard.press("Escape");
  await tab.getByRole("button", { name: "Go back", exact: true }).click();
  await keeps("after Escape and Go back");
  await buttonOf(tab, "Try again").click();
  await says(tab, "2 items found.");
  await at.becomesEqual(() => alertOf(tab).count(), 0, "no trouble is left");
  await at.becomesEqual(() => objects(tab), true, "the tab objects while the dialog holds work");
  await device.connect(tab, false);
  await buttonOf(tab, "Add 2 items").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await shows(tab, "A book of numbers", "Book 10.5555/one");
  await device.connect(tab, true);

  await open(tab, byIdentifier);
  await at.becomesEqual(
    () => fieldOf(tab).inputValue(),
    "",
    "the field is empty once each line is added",
  );
  await fieldOf(tab).fill("10.5555/three\ndoi:10.5555/four\n10.5555/five");
  const hold = way.hold(/^POST .*\/lookup$/);
  await buttonOf(tab, "Look up").click();
  await hold.caught;
  way.cut = /\/lookup$/;
  hold.release();
  await says(tab, "The server did not answer. Check the connection.");
  way.cut = null;
  await buttonOf(tab, "Add 1 item").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await open(tab, byIdentifier);
  await at.becomesEqual(
    () => fieldOf(tab).inputValue(),
    "doi:10.5555/four\n10.5555/five",
    "the lines that were not looked up stay",
  );
  await discard(tab);
  await synced(tab);
}

async function whileItAdds(at: Trial): Promise<void> {
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await create(tab, "Book", "Here before");
  const count = 5_000;
  const addAndCancel = async () => {
    await open(tab, byFile);
    await chooseFile(tab, text("refs.ris", ris(count)));
    await buttonOf(tab, "Add 5,000 items").click();
    await press(tab, "Cancel");
    await dialogOf(tab).waitFor({ state: "hidden" });
  };
  const isAdded = tab.getByText("5,000 items added");
  await addAndCancel();
  await select(tab, "Here before");
  const title = paneOf(tab).getByLabel("Title", { exact: true });
  await title.focus();
  at.equal(await isAdded.count(), 0, "the file is still being added");
  await isAdded.waitFor({ timeout: limits.file });
  await sleep(500);
  at.equal(
    [await title.inputValue(), await focusIsAt(tab, "Title")],
    ["Here before", true],
    "the end of an add leaves the user where he works",
  );

  await addAndCancel();
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/one");
  await fieldOf(tab).press("Enter");
  await says(tab, "1 item found.");
  await buttonOf(tab, "Add 1 item").click();
  await says(tab, "Adding the items");
  await press(tab, "Cancel");
  await at.becomesEqual(
    () => dialogOf(tab).getByText("A save is on its way and may still go through.").count(),
    1,
    "Cancel while the items are added says that they may still be added",
    "look",
  );
  await tab.getByRole("button", { name: "Go back", exact: true }).click();
  await fieldOf(tab).fill("10.5555/one\n10.5555/two");
  await dialogOf(tab).waitFor({ state: "hidden", timeout: limits.file });
  await open(tab, byIdentifier);
  await at.becomesEqual(
    () => fieldOf(tab).inputValue(),
    "10.5555/two",
    "a line typed during an add stays",
  );
  await discard(tab);
}

async function fullDisk(at: Trial): Promise<void> {
  const device = at.device(0);
  device.blocked = /quota|full/i;
  const tab = await device.open(at.user);
  await synced(tab);
  await open(tab, byFile);
  await chooseFile(tab, text("refs.ris", ris(3_000)));
  await says(tab, "3,000 items found.");
  const session = await tab.context().newCDPSession(tab);
  const usage = await tab.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  const { origin } = device.site;
  const quota = "Storage.overrideQuotaForOrigin";
  await session.send(quota, { origin, quotaSize: usage + 1_500_000 });
  await tab.evaluate(() => {
    const { postMessage } = BroadcastChannel.prototype;
    const sent: (() => void)[] = [];
    BroadcastChannel.prototype.postMessage = function (message) {
      const send = () => postMessage.call(this, message);
      sent.push(send);
      send();
    };
    window.sendAgain = () => sent.forEach((send) => send());
  });
  await buttonOf(tab, "Add 3,000 items").click();
  await says(tab, /^[\d,]+ items added, and the others not\. The disk is full/);
  await session.send(quota, { origin });
  await tab.evaluate(() => window.sendAgain());
  await dialogOf(tab).getByRole("button", { name: /^Add / }).click();
  await dialogOf(tab).waitFor({ state: "hidden", timeout: limits.file });
  await synced(tab);
  await total(tab, "3,000 entries");
}

async function wrongFile(at: Trial): Promise<void> {
  const device = at.device(0);
  const { way } = device;
  const tab = await device.open(at.user);
  await synced(tab);
  await open(tab, byFile);
  for (const [file, words] of [
    [text("large.ris", ris(1) + " ".repeat(1_048_576)), "large.ris has 1 MB, and the server takes"],
    [text("empty.ris", ""), "empty.ris is empty."],
    [
      text("old.bib", Buffer.from("@book{a, title = {Caf\xe9}}", "latin1")),
      "is not stored as UTF-8",
    ],
    [text("letter.txt", "Dear reader,\nthis is a letter."), "letter.txt is no RIS or BibTeX file."],
  ] as const) {
    await chooseFile(tab, file);
    await says(tab, words);
  }
  at.equal(lookupsOf(device), 0, "a file that cannot be taken is not sent");
  await dropFiles(tab, ris(1), "one.ris", "two.ris");
  await says(tab, "One file at a time.");
  at.equal(lookupsOf(device), 0, "two files at once are not sent");
  await chooseFile(tab, text("style.bib", "@media (max-width: 1px) { a { color: red } }"));
  await says(tab, "style.bib has no entries that the service could read.");
  await chooseFile(tab, text("broken.ris", "TY-JOUR\nTI-Broken"));
  await says(tab, "The service could not read this file.");
  at.equal(await buttonOf(tab, "Try again").count(), 0, "a broken file is not tried again");
  await chooseFile(tab, text("names.bib", "@string{a = }\n@article{b, title = {T}}"));
  await says(
    tab,
    "The service failed on this file. The file may be damaged, or the service has a fault. Try again.",
  );
  await buttonOf(tab, "Try again").waitFor();

  const asked = lookupsOf(device);
  await device.connect(tab, false);
  await says(tab, "You are offline. This needs the server");
  await chooseFile(tab, text("refs.ris", ris(3)));
  await says(tab, "refs.ris");
  await sleep(500);
  at.equal(lookupsOf(device), asked, "no file is sent without a connection");
  await device.connect(tab, true);
  way.cut = /\/convert$/;
  await buttonOf(tab, "Try again").click();
  await says(tab, "The server did not answer. Check the connection.");
  way.cut = null;
  await says(tab, "refs.ris");
  await buttonOf(tab, "Try again").click();
  await says(tab, "3 items found.");
  await at.becomesEqual(() => objects(tab), true, "the tab objects while the dialog holds a file");
  await press(tab, "Cancel");
  await at.becomesEqual(() => objects(tab), false, "the tab closes when no dialog holds work");
  at.equal(await linesOf(tab).count(), 0, "nothing is stored without the click");
}

async function withoutService(at: Trial): Promise<void> {
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  await create(tab, "Book", "Here before");
  await synced(tab);
  const missing = "This server has no translation service, or the service is not running.";
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/one\n10.5555/two");
  await buttonOf(tab, "Look up").click();
  await says(tab, missing);
  await foundIn(tab).waitFor({ state: "detached" });
  at.equal(lookupsOf(device), 1, "a missing service is asked once and not once for each line");
  at.equal(
    await fieldOf(tab).inputValue(),
    "10.5555/one\n10.5555/two",
    "the identifiers stay: no service",
  );
  await discard(tab);
  await open(tab, byFile);
  await chooseFile(tab, text("refs.ris", ris(1)));
  await says(tab, missing);
  await says(tab, "refs.ris");
  await buttonOf(tab, "Try again").waitFor();
  await press(tab, "Cancel");
  await askToExport(tab);
  await buttonOf(tab, "Export").click();
  await says(tab, missing);
  await press(tab, "Cancel");
  await shows(tab, "Here before");
}

async function busyAndSlow(at: Trial): Promise<void> {
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  const to = await stage.programOf(at.user);
  const others = [1, 2].map(() => call(to, "lookup", { body: { identifier: "10.5555/held" } }));
  await until("two lookups that are held", async () => held.length === 2);
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/after");
  await dialogOf(tab).evaluate((dialog) => {
    const waits: (string | null)[] = [];
    window.waits = waits;
    new MutationObserver(() => {
      if (dialog.querySelector("[role=alert]")?.textContent?.includes("busy")) {
        waits.push(dialog.querySelector("[type=submit]")?.getAttribute("aria-disabled") ?? null);
      }
    }).observe(dialog, { attributes: true, childList: true, subtree: true });
  });
  await fieldOf(tab).press("Enter");
  await says(tab, "The service is busy with other requests. Try again in 1 second.");
  const asked = lookupsOf(device);
  await sleep(3_000);
  at.equal(lookupsOf(device), asked, "a busy service is not asked again by itself");
  await at.becomes(
    () => tab.evaluate(() => window.waits ?? []),
    (waits) => waits.includes("true") && waits.at(-1) === "false",
    "the button waits as long as the server says",
  );
  at.equal(await fieldOf(tab).inputValue(), "10.5555/after", "the identifier stays: busy");
  for (const release of held.splice(0)) {
    release();
  }
  await Promise.all(others);
  await buttonOf(tab, "Try again").click();
  await says(tab, "1 item found.");
  at.equal(lookupsOf(device), asked + 1, "one click asks once");

  await fieldOf(tab).fill("10.5555/slow\n10.5555/after");
  await fieldOf(tab).press("Enter");
  await says(tab, "The service took too long.");
  await foundIn(tab).getByText("Book 10.5555/after").waitFor();
  isAnswered.slow = true;
  await buttonOf(tab, "Try again").click();
  await says(tab, "2 items found.");
}

async function endedSession(at: Trial): Promise<void> {
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/one");
  const to = await stage.programOf(at.user);
  const listed = await call(to, "sessions", {});
  const id = listed.ok ? listed.answer.find(({ remember }) => remember)?.id : undefined;
  if (id === undefined) {
    throw new Error("no session of a device");
  }
  await call(to, "endSession", { params: { id }, query: {} });
  await buttonOf(tab, "Look up").click();
  await says(tab, "You are signed out. Copy what you typed");
  at.equal(await fieldOf(tab).inputValue(), "10.5555/one", "the identifier stays: signed out");
  await discard(tab);
  await askToExport(tab);
  await says(tab, "You are signed out.");
}

async function toRead(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await stage.server.addUser(owner);
  await groupIn(stage, owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const { send } = await programIn(stage, owner, "group");
  const values = { type: "book" as const, title: "A shared book" };
  await send({ type: "item.create", item: newId<RecordId>(), values });
  const device = at.device(0);
  const tab = await device.open(at.user);
  await tab.getByRole("button", { name: /^Group / }).click();
  await shows(tab, "A shared book");
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/one");
  await buttonOf(tab, "Look up").click();
  await says(tab, "1 item found.");
  await stage.server.sql("update groups set library_editing = 'admins', version = version + 1");
  await device.connect(tab, false);
  await device.connect(tab, true);
  await says(tab, "You may not add items to this library.");
  await pressAnyway(tab, "Add 1 item");
  await sleep(500);
  at.equal(await fieldOf(tab).inputValue(), "10.5555/one", "the identifier stays: no right");
  await discard(tab);
  await shows(tab, "A shared book");
  const add = tab.getByRole("button", { name: "New item or file" });
  await at.becomesEqual(() => add.count(), 0, "a library to read has no way to add");
  await askToExport(tab);
  at.equal(titlesIn((await saved(tab)).text), ["A shared book"], "a reader may export");
}

async function hostileAnswers(at: Trial): Promise<void> {
  const [one, two] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  const check = async (tab: Tab, about: string) => {
    const seen = await tab.evaluate(() => ({
      ran: window.ran ?? [],
      wide: [
        ...document.querySelectorAll<HTMLElement>("html, body, .frame, .pane, .dialog, .incoming"),
      ]
        .filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth + 1)
        .map(({ className }) => className),
      links: [...document.querySelectorAll<HTMLAnchorElement>(".frame a, .dialog a")].length,
      made: document.querySelectorAll(
        ".frame img, .frame script, .frame b, .dialog img, .dialog script, .dialog b, .dialog i",
      ).length,
    }));
    at.equal(seen, { ran: [], wide: [], links: 0, made: 0 }, `hostile answers: ${about}`);
  };
  await open(tab, byIdentifier);
  await fieldOf(tab).fill("10.5555/hostile");
  await buttonOf(tab, "Look up").click();
  await says(tab, "2 items found.");
  await says(tab, "Kept words");
  await says(
    tab,
    "From the notes: the attribute onclick, the element script, the attribute src, images of other sites, links that are no web address.",
  );
  await check(tab, "the preview");
  await at.picture(tab, "hostile");
  await buttonOf(tab, "Add 2 items").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await synced(tab);
  let stored = "";
  await until(
    "the note on the server",
    async () => {
      stored = await stage.server.sql(
        "select value from cells where field = 'text' and value like '%Kept words%'",
      );
      return stored !== "";
    },
    "sync",
  );
  at.equal(stored, '"<p>Kept words</p>a link"', "the note is stored without its hostile parts");
  const other = await two.open(at.user);
  await synced(other);
  for (const device of [tab, other]) {
    await lineOf(device, "Title <b>bold</b>").click();
    await paneOf(device).getByText("Not a web address, so it cannot be opened").waitFor();
    await check(device, "the entry");
    await paneOf(device).locator(".child").first().click();
    await paneOf(device).getByText("Kept words").click();
    await check(device, "the note");
  }
  const strange = [...one.requests, ...two.requests].filter((url) => url.includes("evil.example"));
  at.equal(strange, [], "no request leaves for another site");
}

async function largeFile(at: Trial): Promise<void> {
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await open(tab, byFile);
  let content = "";
  let count = 0;
  while (content.length < 1_040_000) {
    count += 1;
    content += `TY  - BOOK\nTI  - Short ${count}\nER  - \n`;
  }
  const shown = count.toLocaleString("en");
  const began = Date.now();
  await chooseFile(tab, text("large.ris", content));
  await dialogOf(tab).getByText(`${shown} items found.`).waitFor({ timeout: limits.file });
  const read = Date.now();
  await buttonOf(tab, `Add ${shown} items`).click();
  await dialogOf(tab).waitFor({ state: "hidden", timeout: limits.file });
  const added = Date.now();
  await total(tab, `${shown} entries`);
  await tab.getByText("Nothing waits for the server").waitFor({ timeout: limits.file });
  const user = `select id from users where username = '${at.user}'`;
  const inServer = await stage.server.sql(
    `select count(*) from cells c join personal_libraries p on p.library_id = c.library_id
     where p.user_id = (${user}) and field = 'title'`,
  );
  at.equal(Number(inServer), count, "each item of the largest file reaches the server");
  const seconds = (from: number, to: number) => ((to - from) / 1000).toFixed(1);
  measured.push(
    `${shown} items: preview ${seconds(began, read)} s, stored ${seconds(read, added)} s, sent ${seconds(added, Date.now())} s`,
  );
}

const watchFocus = (tab: Tab) =>
  tab.evaluate(() => {
    const lost: string[] = [];
    window.lost = lost;
    let [last, ticks] = ["", 0];
    setInterval(() => {
      const { activeElement } = document;
      if (activeElement === null || activeElement === document.body) {
        ticks += 1;
        if (ticks === 10) {
          lost.push(last);
        }
      } else {
        ticks = 0;
        last = activeElement.outerHTML.slice(0, 120);
      }
    }, 20);
  });

const focusIsAt = (tab: Tab, name: string) =>
  tab.evaluate((name) => {
    const element = document.activeElement as HTMLElement | null;
    const own = element !== null && "labels" in element ? (element as HTMLInputElement).labels : [];
    const label = element?.getAttribute("aria-label") ?? own?.[0]?.textContent;
    return (label ?? element?.textContent ?? "").trim() === name;
  }, name);

async function tabTo(tab: Tab, name: string, key = "Tab"): Promise<void> {
  for (let pressed = 0; !(await focusIsAt(tab, name)); pressed += 1) {
    if (pressed === 80) {
      throw new Error(`the key ${key} does not lead to ${name}`);
    }
    await tab.keyboard.press(key);
  }
}

async function byKeyboard(at: Trial): Promise<void> {
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const { keyboard } = tab;
  tab.on("filechooser", (chooser) => {
    void chooser.setFiles([text("deltas.bib", bibtex)]);
  });
  await tabTo(tab, "New item or file");
  await watchFocus(tab);
  const pick = async (name: string) => {
    await tabTo(tab, "New item or file", "Shift+Tab");
    await keyboard.press("Enter");
    await tab.getByRole("menuitem", { name, exact: true }).waitFor();
    await tabTo(tab, name, "ArrowDown");
    await keyboard.press("Enter");
    await tab.getByRole("dialog", { name }).waitFor();
  };
  await pick(byIdentifier);
  await keyboard.type("10.5555/one");
  await keyboard.press("Shift+Enter");
  await keyboard.type("10.5555/two");
  await at.becomesEqual(
    () => fieldOf(tab).inputValue(),
    "10.5555/one\n10.5555/two",
    "Shift+Enter is a new line",
  );
  await keyboard.press("Enter");
  await says(tab, "2 items found.");
  await tabTo(tab, "Add 2 items");
  await keyboard.press("Enter");
  await dialogOf(tab).waitFor({ state: "hidden" });
  await shows(tab, "Book 10.5555/one", "Book 10.5555/two");
  await until("the focus on the button", () => focusIsAt(tab, "New item or file"));

  await pick(byFile);
  await tabTo(tab, "Choose a file");
  await keyboard.press("Enter");
  await says(tab, "1 item found.");
  await tabTo(tab, "Add 1 item");
  await keyboard.press("Enter");
  await shows(tab, "Book 10.5555/one", "Book 10.5555/two", "Deltas");
  await synced(tab);

  await tabTo(tab, "Entries in All entries");
  await keyboard.press("Home");
  await keyboard.press("Shift+ArrowDown");
  await tab.getByText("2 selected").waitFor();
  await tabTo(tab, "Export", "Shift+Tab");
  await keyboard.press("Enter");
  await tabTo(tab, "The selection (2 entries)");
  await keyboard.press("ArrowDown");
  await until("the next choice", () => focusIsAt(tab, "The whole library, without the trash"));
  await tabTo(tab, "RIS");
  await keyboard.press("ArrowDown");
  await tabTo(tab, "Export");
  const [file] = await Promise.all([tab.waitForEvent("download"), keyboard.press("Enter")]);
  at.equal(file.suggestedFilename(), "library.bib", "the keys choose what and how to export");
  await dialogOf(tab).waitFor({ state: "hidden" });
  await until("the focus on Export", () => focusIsAt(tab, "Export"));
  at.equal(await tab.evaluate(() => window.lost ?? []), [], "the focus was never lost");
}

async function pictures(at: Trial): Promise<void> {
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await at.picture(tab, "1-empty");
  await open(tab, byIdentifier);
  await at.picture(tab, "2-identifier");
  await fieldOf(tab).fill(
    "https://doi.org/10.5555/rivers\nISBN 978-0-306-40615-7\nPMID: 123456\nno identifier",
  );
  await buttonOf(tab, "Look up").click();
  await says(tab, "2 items found.");
  await at.picture(tab, "3-found");
  await at.device(0).connect(tab, false);
  await says(tab, "You are offline.");
  await at.picture(tab, "4-offline");
  await at.device(0).connect(tab, true);
  await discard(tab);
  await open(tab, byFile);
  await at.picture(tab, "5-file");
  await chooseFile(tab, text("refs.ris", ris(130)));
  await says(tab, "130 items found.");
  await at.picture(tab, "6-file-found");
  await buttonOf(tab, "Add 130 items").click();
  await dialogOf(tab).waitFor({ state: "hidden" });
  await askToExport(tab);
  await at.picture(tab, "7-export");
}

const plays: readonly {
  readonly environment: Record<string, string>;
  readonly scenarios: Readonly<Record<string, (at: Trial) => Promise<void>>>;
}[] = [
  {
    environment,
    scenarios: {
      "by identifier": identifiers,
      "from a file": aFile,
      "an export": anExport,
      "a large export": largeExport,
      "what can go wrong with an identifier": wrongIdentifier,
      "what can go wrong with a file": wrongFile,
      "while it adds": whileItAdds,
      // Only Chromium lets a trial set the space of a site.
      ...(browser === "chromium" ? { "a full disk": fullDisk } : {}),
      "a session that ended": endedSession,
      "a library to read": toRead,
      "hostile answers": hostileAnswers,
      "the largest file": largeFile,
      "by keyboard alone": byKeyboard,
      ...(given.pictures === undefined ? {} : { pictures }),
    },
  },
  { environment: {}, scenarios: { "no translation service": withoutService } },
  {
    environment: {
      ...environment,
      XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS: "2",
      XOTERO_TRANSLATION_TIMEOUT_SECONDS: "8",
    },
    scenarios: { "a busy and a slow service": busyAndSlow },
  },
];
const stages: Stage[] = [];
for (const [n, { environment, scenarios }] of plays.entries()) {
  const names = Object.keys(scenarios);
  if (names.some((name) => isAsked(given, name))) {
    const out = join(logs, String(n));
    stage = await Stage.open(
      { ...given, out },
      { name: "lookup", names, sites: 2, isOpen, environment },
    );
    stages.push(stage);
    await stage.run(scenarios, (name) => new Trial(stage, name));
  }
}
lookups.close();
await removeFolder(folder);
report(given, stages, measured);
