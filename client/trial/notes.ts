import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { call, type Server } from "../src/api/call.ts";
import type { LibraryId, RecordId } from "../src/api/generated.ts";
import { limits as bytes } from "../src/api/generated.ts";
import { attacks, mulberry, nested } from "../test/hostile.ts";
import { line, pdf } from "../test/pdf.ts";
import type { Tab } from "./browser.ts";
import {
  choose,
  create,
  gridOf,
  groupIn,
  isOpen,
  lineOf,
  newId,
  paneOf,
  press,
  programIn,
  type Sent,
  select,
  ScreenTrial as Trial,
  write,
} from "./devices.ts";
import { bounds, limits, until } from "./limits.ts";
import { askLibraries, options, report, Stage, synced } from "./stage.ts";

declare global {
  interface Window {
    bytes?: string;
    lost?: string[];
    ranBy?: string[];
  }
}

const { values: given } = parseArgs({
  options: {
    ...options,
    runs: { type: "string", default: "5" },
    seed: { type: "string", default: "1" },
  },
});

const names = [
  "hostile notes",
  "hostile text that is pasted",
  "writing by keyboard alone",
  "pasted text",
  "images",
  "a newer version",
  "a note that goes away",
  "an address without its link",
  "an address beside another link",
  "conflicts",
  "no text is lost",
  "a kill while typing",
  "a large note",
  "a note without the right to files",
  "the changes of an annotation",
  "pictures",
] as const;
type Name = (typeof names)[number];
const stage = await Stage.open(given, {
  name: "notes",
  names,
  sites: 3,
  isOpen,
  launch:
    given.browser === "chromium" ? { permissions: ["clipboard-read", "clipboard-write"] } : {},
  prepare: () => {
    const ranBy: string[] = [];
    window.ranBy = ranBy;
    Object.defineProperty(window, "ran", { value: (name: string) => ranBy.push(name) });
  },
});
const { server, programOf } = stage;
const browser = stage.browser.name;
const program = programIn.bind(null, stage);
const group = groupIn.bind(null, stage);

const measured: string[] = [];
const spread = (all: readonly number[]) => {
  const sorted = all.toSorted((a, b) => a - b);
  const middle = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return `${Math.round(middle)} (${Math.round(sorted[0] ?? 0)} to ${Math.round(sorted.at(-1) ?? 0)})`;
};

function png(width: number, height: number, seed: number): Buffer {
  const random = mulberry(seed);
  const [red, green, blue] = [random(), random(), random()].map((part) => 60 + part * 160);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      const shade = ((x >> 4) + (y >> 4)) % 2 === 0 ? 1 : 0.7;
      rows[at] = (red ?? 0) * shade;
      rows[at + 1] = (green ?? 0) * shade;
      rows[at + 2] = (blue ?? 0) * shade;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const EDITOR = "Text of the note";
const editorOf = (tab: Tab) =>
  paneOf(tab).locator(`.ProseMirror[role=textbox][aria-label="${EDITOR}"]`);
const shownOf = (tab: Tab) => paneOf(tab).locator(".note-text").first();
const stateOf = (tab: Tab) => paneOf(tab).locator(".note-state");
const MOD = "Control";

async function saved(tab: Tab): Promise<void> {
  await until("the note is saved on the device", async () => {
    const state = await stateOf(tab)
      .innerText()
      .catch(() => "");
    return state === "Saved on this device";
  });
}

async function newNote(tab: Tab): Promise<void> {
  await press(tab, "New item or file");
  await choose(tab, "Note");
  await until("a new note with the focus in its text", () =>
    editorOf(tab)
      .evaluate((element) => element === document.activeElement)
      .catch(() => false),
  );
}

async function openNote(tab: Tab, title: string): Promise<void> {
  await lineOf(tab, title).click();
  await shownOf(tab).waitFor();
}

interface Pasted {
  readonly html?: string;
  readonly text?: string;
}

const paste = (tab: Tab, given: Pasted) =>
  editorOf(tab).evaluate((element, { html, text }) => {
    const data = new DataTransfer();
    if (html !== undefined) {
      data.setData("text/html", html);
    }
    if (text !== undefined) {
      data.setData("text/plain", text);
    }
    const more = { bubbles: true, cancelable: true };
    let event = new ClipboardEvent("paste", { clipboardData: data, ...more });
    const type = html === undefined ? "text/plain" : "text/html";
    if (event.clipboardData?.getData(type) !== (html ?? text)) {
      const old = { dataType: type, data: html ?? text ?? "", ...more };
      event = new ClipboardEvent("paste", old as ClipboardEventInit);
    }
    element.dispatchEvent(event);
  }, given);

interface Dropped {
  readonly name: string;
  readonly type: string;
  readonly base64: string;
}

const fileOf = (name: string, type: string, bytes: Buffer): Dropped => ({
  name,
  type,
  base64: bytes.toString("base64"),
});

const drop = (tab: Tab, files: readonly Dropped[], html?: string) =>
  editorOf(tab).evaluate(
    (element, { files, html }) => {
      const data = new DataTransfer();
      for (const { name, type, base64 } of files) {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        data.items.add(new File([bytes], name, { type }));
      }
      if (html !== undefined) {
        data.setData("text/html", html);
      }
      const { right, bottom } = element.getBoundingClientRect();
      for (const type of ["dragenter", "dragover", "drop"]) {
        const more = { bubbles: true, cancelable: true, dataTransfer: data };
        const event = new DragEvent(type, { ...more, clientX: right - 12, clientY: bottom - 12 });
        element.dispatchEvent(event);
      }
    },
    { files, html },
  );

const versionOf = async (to: Server, library: LibraryId, note: RecordId) => {
  const read = await call(to, "noteText", { params: { library, note } });
  return read.ok ? read.answer.version : null;
};

const textOf = async (to: Server, library: LibraryId, note: RecordId): Promise<string | null> => {
  const read = await call(to, "noteText", { params: { library, note } });
  return read.ok ? read.answer.text : null;
};

function unsound(): string[] {
  const found: string[] = [];
  const tags =
    "a b blockquote br caption cite code dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strong sub sup table tbody td tfoot th thead tr u ul var";
  const allowed = new Set(tags.split(" "));
  const refused =
    /^(on|style$|id$|name$|srcdoc$|srcset$|action$|formaction$|background$|poster$|ping$|download$|xlink:|is$|form$|usemap$|popover)/;
  const note = document.querySelector<HTMLElement>(".pane .note-text");
  if (note === null) {
    return ["the pane shows no note"];
  }
  const inside = [...note.querySelectorAll<HTMLElement>("*")];
  for (const element of inside.slice(0, 60_000)) {
    const tag = element.localName;
    if (!allowed.has(tag)) {
      found.push(`the element ${tag}`);
    }
    if (tag === "span" && !/note-picture|ProseMirror/.test(element.className)) {
      found.push("a span of the note");
    }
    for (const { name, value } of element.attributes) {
      const isOwn = element === note.firstElementChild && element.classList.contains("ProseMirror");
      if (refused.test(name) && !isOwn) {
        found.push(`the attribute ${name} on ${tag}`);
      }
      if (name === "src" && !value.startsWith("blob:")) {
        found.push(`the address ${value.slice(0, 80)} of an image`);
      }
      if (name === "href" && !/^(https?:\/\/|mailto:)/.test(value)) {
        found.push(`the address ${value.slice(0, 80)} of a link`);
      }
      if (name === "target" && value !== "_blank") {
        found.push(`the target ${value}`);
      }
    }
  }
  for (const element of inside.slice(0, 3_000)) {
    const { position } = getComputedStyle(element);
    if (position !== "static" && position !== "relative") {
      found.push(`the position ${position} of ${element.localName}`);
    }
  }
  if (getComputedStyle(note).contain !== "content") {
    found.push("the area of the note does not contain what is drawn in it");
  }
  const area = note.getBoundingClientRect();
  for (let x = 1; x < 8; x += 1) {
    for (let y = 1; y < 8; y += 1) {
      const [left, top] = [(innerWidth * x) / 8, (innerHeight * y) / 8];
      const isInArea =
        left >= area.left - 2 &&
        left <= area.right + 2 &&
        top >= area.top - 2 &&
        top <= area.bottom + 2;
      const hit = document.elementFromPoint(left, top);
      if (!isInArea && hit !== null && note.contains(hit)) {
        found.push(`the note covers the page at ${left}, ${top}`);
      }
    }
  }
  const pane = document.querySelector(".pane")?.getBoundingClientRect();
  if (pane === undefined || area.left < pane.left - 1 || area.right > pane.right + 1) {
    found.push("the note is wider than its pane");
  }
  if (window.ranBy?.length !== 0) {
    found.push(`these ran: ${window.ranBy?.join(", ")}`);
  }
  if (typeof (window as { ran?: unknown }).ran !== "function") {
    found.push("the name ran of the page is taken");
  }
  if (document.getElementById("root") !== document.body.firstElementChild) {
    found.push("the id root is taken");
  }
  if (document.title !== "xotero") {
    found.push("the page has another title");
  }
  const foreign =
    "iframe, frame, object, embed, style, base, meta[http-equiv], template, svg, math";
  if (document.body.querySelector(foreign) !== null) {
    found.push("the page holds a foreign element");
  }
  return found;
}

async function hostileNotes(at: Trial): Promise<void> {
  const device = at.device(0);
  const to = await program(at.user);
  const reader = await programOf(at.user);
  const longest = nested(bytes.noteTextBytes - 64);
  const all = [...attacks, { name: "the longest note of nesting", html: longest }];
  const item = newId<RecordId>();
  const notes = all.map(({ name, html }) => ({ name, html, note: newId<RecordId>() }));
  await to.send(
    { type: "item.create", item, values: { type: "book", title: "Hostile notes" } },
    ...notes.map(
      ({ note, html }): Sent => ({
        type: "note.create",
        note,
        parent: item,
        values: { text: html },
      }),
    ),
  );
  device.blocked = /Content Security Policy|Content-Security-Policy|Refused to/;
  const tab = await device.open(at.user);
  await select(tab, "Hostile notes");
  await until(
    "each note below its item",
    async () => (await paneOf(tab).locator("[data-child]").count()) === notes.length,
    "sync",
  );
  await synced(tab);
  await paneOf(tab)
    .locator(`[data-child="${notes.at(-1)?.note}"]`)
    .click();
  await until(
    "the text of the longest note on the device",
    async () => {
      const shown = await tab.evaluate(() => document.querySelector(".pane .note-text") !== null);
      return shown && (await paneOf(tab).getByText("on its way").count()) === 0;
    },
    "sync",
  );
  await sleep(2_000);
  const before = device.requests.length;
  const times: number[] = [];
  let edited = 0;
  for (const { name, note } of notes) {
    const back = tab.locator("#pane-back");
    if ((await back.count()) > 0) {
      await back.click();
    }
    const began = Date.now();
    await paneOf(tab).locator(`[data-child="${note}"]`).click();
    await until(`the note ${name} beside the list`, async () => {
      const shown = await tab.evaluate(() => document.querySelector(".pane .note-text") !== null);
      const loading = await paneOf(tab).getByText("on its way").count();
      return shown && loading === 0;
    });
    times.push(Date.now() - began);
    at.equal(await tab.evaluate(unsound), [], `shown and harmless: ${name}`);
    const edit = paneOf(tab).getByRole("button", { name: "Edit without these parts" });
    if ((await edit.count()) > 0) {
      const told = await paneOf(tab).locator(".kept").first().innerText();
      at.holds(
        /Editing removes: \S/.test(told),
        `the user is told what an edit removes: ${name}`,
        told,
      );
      await edit.click();
      await editorOf(tab).waitFor();
      if (edited === 0) {
        await at.focused(tab, "after the button that starts the edit went away");
      }
      edited += 1;
      at.equal(await tab.evaluate(unsound), [], `edited and harmless: ${name}`);
    }
  }
  await sleep(1_500);
  const asked = device.requests.slice(before).filter((address) => {
    const isOwn = address.startsWith(device.way.origin) || address.startsWith(server.bucket);
    return !isOwn && !/\/(sw\.js|config\.json)$/.test(address);
  });
  at.equal(asked, [], "no note asks the network");
  at.holds(edited > 50, "most hostile notes open through the question", edited);
  at.holds(
    Math.max(...times) < bounds.noteOpens,
    "each note opens in time",
    times.toSorted((a, b) => b - a).slice(0, 5),
  );
  for (const { name, html, note } of notes) {
    at.holds(
      (await textOf(reader, to.library, note)) === html,
      `the stored text is whole: ${name}`,
    );
  }
  await create(tab, "Book", "Still usable");
  const slowest = notes[times.indexOf(Math.max(...times))]?.name;
  const opened = `${browser}: ${notes.length} hostile notes open in ${spread(times)} ms, median (range), the slowest is ${slowest}; ${edited} open through the question`;
  measured.push(opened);
  console.log(opened);
}

async function hostilePaste(at: Trial): Promise<void> {
  const device = at.device(0);
  device.blocked = /Content Security Policy|Content-Security-Policy|Refused to/;
  const tab = await device.open(at.user);
  await newNote(tab);
  await sleep(1_000);
  const before = device.requests.length;
  for (const { name, html } of attacks) {
    await paste(tab, { html, text: "plain" });
    at.equal(await tab.evaluate(unsound), [], `pasted and harmless: ${name}`);
    await editorOf(tab).press(`${MOD}+a`);
    await editorOf(tab).press("Backspace");
  }
  const began = Date.now();
  await paste(tab, { html: nested(10_000_000), text: "plain" });
  await until("the end of the nested text in the note", async () =>
    (await editorOf(tab).innerText()).includes("the end"),
  );
  const took = Date.now() - began;
  at.equal(await tab.evaluate(unsound), [], "pasted and harmless: 10 MB of nesting");
  at.holds(took < bounds.pastes, "10 MB of nesting are pasted in time", took);
  await editorOf(tab).press(`${MOD}+a`);
  await editorOf(tab).press("Backspace");
  await tab.keyboard.type("still usable");
  await saved(tab);
  await sleep(1_000);
  const asked = device.requests.slice(before).filter((address) => {
    const isOwn = address.startsWith(device.way.origin) || address.startsWith(server.bucket);
    return !isOwn && !/\/(sw\.js|config\.json)$/.test(address);
  });
  at.equal(asked, [], "no pasted text asks the network");
  const pasted = `${browser}: 10 MB of nesting are pasted in ${took} ms`;
  measured.push(pasted);
  console.log(pasted);
}

const htmlOfEditor = (tab: Tab) =>
  editorOf(tab).evaluate((element) =>
    element.innerHTML
      .replaceAll(/<br class="ProseMirror-trailingBreak">/g, "")
      .replaceAll(/<img class="ProseMirror-separator"[^>]*>/g, "")
      .replaceAll(/ rel="noopener noreferrer"/g, ""),
  );

async function byKeyboard(at: Trial): Promise<void> {
  const [one, two] = [at.device(0), at.device(1)];
  const tab = await one.open(at.user);
  const other = await two.open(at.user);
  const watch = (target: Tab) =>
    target.evaluate(() => {
      window.addEventListener("mousedown", () => window.ranBy?.push("a mouse"), true);
    });
  await watch(tab);
  await tab.getByRole("button", { name: "New item or file" }).focus();
  await tab.keyboard.press("Enter");
  await tab.getByRole("menuitem", { name: "Note", exact: true }).focus();
  await tab.keyboard.press("Enter");
  await until("a new note with the focus in its text", () =>
    editorOf(tab)
      .evaluate((element) => element === document.activeElement)
      .catch(() => false),
  );
  const type = (text: string) => tab.keyboard.type(text);
  const key = (name: string) => tab.keyboard.press(name);
  await type("Reading notes");
  await key(`${MOD}+Alt+1`);
  await key("Enter");
  await type("Plain, ");
  for (const [stroke, word] of [
    ["b", "bold"],
    ["i", "slanted"],
    ["u", "under"],
    ["Shift+x", "struck"],
    ["e", "code"],
  ] as const) {
    await key(`${MOD}+${stroke}`);
    await type(word);
    await key(`${MOD}+${stroke}`);
    await type(" ");
  }
  await type("H");
  await key(`${MOD}+,`);
  await type("2");
  await key(`${MOD}+,`);
  await type("O and x");
  await key(`${MOD}+.`);
  await type("2");
  await key(`${MOD}+.`);
  await key("Enter");
  await key(`${MOD}+Shift+8`);
  await type("first");
  await key("Enter");
  await type("second");
  await key("Tab");
  await key("Enter");
  await key("Enter");
  await key("Enter");
  await key(`${MOD}+Shift+7`);
  await type("one");
  await key("Enter");
  await key("Enter");
  await key(`${MOD}+Shift+9`);
  await type("quoted");
  await key("Shift+Enter");
  await type("line");
  await key("Enter");
  await key("Enter");
  await type("See ");
  await key(`${MOD}+k`);
  await tab.getByLabel("Address of the link").waitFor();
  await type("example.org/paper");
  await key("Enter");
  await sleep(700);
  await type(" mistake");
  await sleep(700);
  await key(`${MOD}+z`);
  const undone = await htmlOfEditor(tab);
  await key(`${MOD}+y`);
  const redone = await htmlOfEditor(tab);
  await key(`${MOD}+z`);
  const wanted =
    "<h1>Reading notes</h1>" +
    "<p>Plain, <strong>bold</strong> <em>slanted</em> <u>under</u> <s>struck</s> <code>code</code> H<sub>2</sub>O and x<sup>2</sup></p>" +
    "<ul><li><p>first</p><ul><li><p>second</p></li></ul></li></ul>" +
    "<ol><li><p>one</p></li></ol>" +
    "<blockquote><p>quoted<br>line</p></blockquote>";
  const made = await htmlOfEditor(tab);
  at.holds(made.startsWith(wanted), "the keys made each form", made);
  at.holds(
    made.includes('<a href="https://example.org/paper">https://example.org/paper</a>'),
    "a key made the link",
    made,
  );
  at.holds(
    !undone.includes("mistake") && undone.includes("example.org"),
    "a key takes the last words back",
    undone,
  );
  at.holds(redone.includes(" mistake"), "a key brings them again", redone);
  await key(`${MOD}+k`);
  await tab.getByLabel("Address of the link").fill("not an address");
  await key("Enter");
  await tab.getByText("A link needs a web address").waitFor();
  await key("Escape");
  await at.becomes(
    () => editorOf(tab).evaluate((element) => element === document.activeElement),
    (is) => is,
    "Escape leaves the address for the note",
  );
  await key("Alt+F10");
  await at.becomes(
    () => tab.evaluate(() => document.activeElement?.closest("[role=toolbar]") !== null),
    (is) => is,
    "a key reaches the bar of the editor",
  );
  await key("ArrowRight");
  await key("ArrowRight");
  await at.becomesEqual(
    () => tab.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    "Italic (Ctrl+I)",
    "the arrows move along the bar",
  );
  await key("Escape");
  await saved(tab);
  await tab.keyboard.type("!");
  await until(
    "the note says that the last key is not saved",
    async () => (await stateOf(tab).innerText()) !== "Saved on this device",
  );
  await saved(tab);
  at.holds(
    await editorOf(tab).evaluate((element) => element === document.activeElement),
    "a pause in the typing saves while the focus stays in the note",
  );
  await tab.evaluate(() => {
    const real = window.setTimeout;
    (window as unknown as { realTimeout: typeof setTimeout }).realTimeout = real;
    window.setTimeout = ((work: TimerHandler, ms?: number, ...rest: unknown[]) =>
      real(work, ms !== undefined && ms >= 500 ? 3_600_000 : ms, ...rest)) as typeof setTimeout;
  });
  await tab.keyboard.type(" hidden");
  await tab.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await saved(tab).catch(() => {
    at.holds(false, "a hidden tab saves without the clock of the pause");
  });
  await tab.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      get: () => "visible",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await editorOf(tab).evaluate((element) => {
    element.focus();
  });
  await tab.keyboard.type(" away");
  await until(
    "the note says that the words before the focus leaves are not saved",
    async () => (await stateOf(tab).innerText()) !== "Saved on this device",
  );
  await key("Alt+F10");
  await saved(tab).catch(() => {
    at.holds(false, "a note whose text loses the focus saves without the clock of the pause");
  });
  await key("Escape");
  await tab.evaluate(() => {
    window.setTimeout = (window as unknown as { realTimeout: typeof setTimeout }).realTimeout;
  });
  await tab.keyboard.type(" left");
  await key("Escape");
  await until("Escape leaves the note for the list", () =>
    tab.evaluate(() => document.activeElement?.closest("[role=grid]") != null),
  );
  at.equal(await tab.evaluate(() => window.ranBy), [], "no mouse was used");
  await at.named(tab, "a note in the editor");
  await synced(tab);
  await openNote(other, "Reading notes");
  await until(
    "the words that were typed when the note was left, on the second device",
    async () => (await textOfEditor(other).catch(() => "")).includes("! hidden away left"),
    "sync",
  ).catch(async () => {
    at.holds(false, "a note that is left is saved", await textOfEditor(other).catch(() => ""));
  });
  await until(
    "the same note on the second device",
    async () => {
      return (
        (await htmlOfEditor(other).catch(() => "")) === (await htmlOfEditor(tab).catch(() => "x"))
      );
    },
    "sync",
  ).catch(async () => {
    at.equal(
      await htmlOfEditor(other),
      await htmlOfEditor(tab),
      "the second device has the same note",
    );
  });
}

const wordProcessor =
  '<html><head><meta charset="utf-8"><style>p.MsoNormal { margin: 0cm }</style><!--[if gte mso 9]><xml><o:p>hidden</o:p></xml><![endif]--></head><body>' +
  '<!--StartFragment--><h2 class="western">Methods</h2><p class="MsoNormal" style="margin-bottom:0cm"><b>Bold</b> and <i>slanted</i> and <u>under</u> and <strike>struck</strike><o:p></o:p></p>' +
  '<ul><li><p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">·</span>first</p></li><li><p>second</p></li></ul>' +
  '<p><font face="Liberation Serif" size="3" style="font-size:12pt">x<sup>2</sup> see <a href="https://example.org/a" class="Internet">a page</a></font></p><!--EndFragment--></body></html>';
const sheets =
  '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr" style="line-height:1.38"><span style="font-size:11pt;font-weight:700;">Heavy</span><span style="font-size:11pt;font-weight:400;"> light </span><span style="font-style:italic;text-decoration:underline">both</span></p></b>';
const webPage =
  '<div class="article" id="main" onclick="ran(\'page\')"><h1 style="color:red">A page</h1><p>Text with <a href="/relative">a relative link</a>, <a href="https://example.org/abs" onclick="ran(\'a\')">a link</a> and <img src="https://evil.example/tracker.gif" alt="tracker"><span class="x"> a span</span>.</p>' +
  '<table><tr><td>cell one</td><td>cell two</td></tr></table><script>ran("pasted script")</script></div>';

async function pastedText(at: Trial): Promise<void> {
  const device = at.device(0);
  const to = await program(at.user);
  await to.send({
    type: "collection.create",
    collection: newId<RecordId>(),
    parent: null,
    values: { name: "Shelf" },
  });
  const tab = await device.open(at.user);
  await tab
    .getByRole("tree", { name: "Collections" })
    .getByRole("treeitem", { name: "Shelf", exact: true })
    .click();
  await until("the list of the collection", async () =>
    ((await gridOf(tab).getAttribute("aria-label")) ?? "").endsWith("Shelf"),
  );
  await newNote(tab);
  await at.becomesEqual(
    () => gridOf(tab).getAttribute("aria-label"),
    "Entries in All entries",
    "a new note is shown where it is, and no collection holds a note",
  );
  const clear = async () => {
    await editorOf(tab).press(`${MOD}+a`);
    await editorOf(tab).press("Backspace");
  };
  await paste(tab, { html: wordProcessor, text: "plain" });
  at.equal(
    await htmlOfEditor(tab),
    "<h2>Methods</h2><p><strong>Bold</strong> and <em>slanted</em> and <u>under</u> and <s>struck</s></p>" +
      "<ul><li><p>·first</p></li><li><p>second</p></li></ul>" +
      '<p>x<sup>2</sup> see <a href="https://example.org/a">a page</a></p>',
    "text of a word processor keeps its form",
  );
  await clear();
  await paste(tab, { html: sheets, text: "plain" });
  at.equal(
    await htmlOfEditor(tab),
    "<p><strong>Heavy</strong> light <em><u>both</u></em></p>",
    "text with its form in styles keeps it",
  );
  await clear();
  const before = device.requests.length;
  await paste(tab, { html: webPage, text: "plain" });
  at.equal(
    await htmlOfEditor(tab),
    '<h1>A page</h1><p>Text with a relative link, <a href="https://example.org/abs">a link</a> and a span.</p><p>cell one</p><p>cell two</p>',
    "text of a page keeps what a note can hold",
  );
  await tab.getByText("of another site").waitFor();
  await sleep(500);
  at.equal(
    device.requests.slice(before).filter((address) => /evil|tracker/.test(address)),
    [],
    "an image of another site is not loaded",
  );
  await clear();
  await paste(tab, { text: "first <b>line</b>\n\nthird & last" });
  at.equal(
    await htmlOfEditor(tab),
    "<p>first &lt;b&gt;line&lt;/b&gt;</p><p></p><p>third &amp; last</p>",
    "plain text is text",
  );
  await clear();
  await tab.keyboard.type("in ");
  await paste(tab, { html: "<b>the</b> middle", text: "the middle" });
  await tab.keyboard.type(" of a line");
  at.equal(
    await htmlOfEditor(tab),
    "<p>in <strong>the</strong> middle of a line</p>",
    "one pasted line joins the line of the cursor",
  );
  await editorOf(tab).press(`${MOD}+z`);
  await editorOf(tab).press(`${MOD}+z`);
  at.holds(!(await htmlOfEditor(tab)).includes("middle"), "undo takes pasted text back");
  await clear();
  const room = bytes.noteTextBytes;
  await paste(tab, { text: "n".repeat(Math.floor(room * 0.95)) });
  await saved(tab);
  await paneOf(tab).getByText("fills 9").waitFor();
  await paste(tab, { text: "m".repeat(Math.floor(room * 0.1)) });
  await paneOf(tab).getByText("This note is too long to be saved").waitFor();
  await at.picture(tab, "too-long");
  await clear();
  await tab.keyboard.type("short again");
  await saved(tab);
  await at.becomesEqual(
    () => paneOf(tab).getByText("too long").count(),
    0,
    "a shorter note is saved again",
  );
}

const picturesOf = (tab: Tab) =>
  tab.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement>(".pane .note-text img.note-picture")].map(
      ({ src, naturalWidth, complete }) => [src.split(":")[0], complete && naturalWidth > 0],
    ),
  );

async function images(at: Trial): Promise<void> {
  const [one, two] = [at.device(0), at.device(1)];
  const tab = await one.open(at.user);
  const other = await two.open(at.user);
  await create(tab, "Book", "With pictures");
  await synced(tab);
  await one.connect(tab, false);
  await paneOf(tab).getByRole("button", { name: "Add a note" }).click();
  await editorOf(tab).waitFor();
  await editorOf(tab).click();
  await tab.keyboard.type("Offline picture ");
  const before = one.requests.length;
  await drop(tab, [fileOf("dropped.png", "image/png", png(240, 120, 1))]);
  await until(
    "the dropped image in the note, from the device",
    async () => JSON.stringify(await picturesOf(tab)) === JSON.stringify([["blob", true]]),
  );
  await paneOf(tab)
    .locator("input[type=file][accept^=image]")
    .setInputFiles([{ name: "chosen.png", mimeType: "image/png", buffer: png(160, 160, 2) }]);
  await until("the chosen image in the note", async () => (await picturesOf(tab)).length === 2);
  if (browser === "chromium") {
    await editorOf(tab).evaluate(
      (element, base64) => {
        const data = new DataTransfer();
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        data.items.add(new File([bytes], "image.png", { type: "image/png" }));
        const event = new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        });
        element.dispatchEvent(event);
      },
      png(120, 80, 3).toString("base64"),
    );
    await until("the pasted image in the note", async () => (await picturesOf(tab)).length === 3);
  }
  const data = `<p>from a word processor <img src="data:image/png;base64,${png(64, 64, 4).toString("base64")}"></p>`;
  await paste(tab, { html: data, text: "from a word processor" });
  const count = browser === "chromium" ? 4 : 3;
  const whole = JSON.stringify(Array.from({ length: count }, () => ["blob", true]));
  await until(
    "each image in the note, offline",
    async () => JSON.stringify(await picturesOf(tab)) === whole,
  ).catch(() => {});
  const shownOffline = await picturesOf(tab);
  at.equal(shownOffline, JSON.parse(whole), "each image shows offline");
  await drop(tab, [
    fileOf(
      "script.png",
      "image/png",
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="ran(1)"/>'),
    ),
  ]);
  await tab.getByText("script.png is not added").waitFor();
  await drop(tab, [], `<p><img src="https://evil.example/drop.png"> dropped text</p>`);
  await tab.getByText("of another site").waitFor();
  at.equal(
    one.requests.slice(before).filter((address) => /evil/.test(address)),
    [],
    "no image of another site is loaded",
  );
  at.equal(
    (await picturesOf(tab)).length,
    count,
    "a file that is no picture and a foreign image add none",
  );
  await saved(tab);
  await at.picture(tab, "images-offline");
  await one.connect(tab, true);
  await synced(tab);
  await select(other, "With pictures");
  await until(
    "the note below its item on the second device",
    async () => (await paneOf(other).locator(".kind-note").count()) === 1,
    "sync",
  );
  await paneOf(other)
    .locator(".children li")
    .filter({ hasText: "Offline picture" })
    .locator(".child")
    .click();
  await until(
    "each image on the second device",
    async () =>
      JSON.stringify(await picturesOf(other)) ===
      JSON.stringify(Array.from({ length: count }, () => ["blob", true])),
    "sync",
  ).catch(async () => {
    at.equal(await picturesOf(other), shownOffline, "the second device shows each image");
  });
  one.killBrowser();
  const again = await one.again();
  await one.connect(again, false);
  await select(again, "With pictures");
  await paneOf(again)
    .locator(".children li")
    .filter({ hasText: "Offline picture" })
    .locator(".child")
    .click();
  await until(
    "each image after a restart, offline",
    async () =>
      JSON.stringify(await picturesOf(again)) ===
      JSON.stringify(Array.from({ length: count }, () => ["blob", true])),
  ).catch(async () => {
    at.equal(await picturesOf(again), shownOffline, "each image is there after a restart");
  });

  await one.connect(again, true);
  await again.locator("#pane-back").click();
  const children = paneOf(again).locator(".children li");
  await children.first().waitFor();
  await at.becomesEqual(
    () => children.count(),
    1,
    "the item lists its note and none of the images",
  );
  const note = await children.locator(".child").getAttribute("data-child");
  const below = await server.sql(
    `select string_agg(quote_literal(record_id), ',') from cells
     where field = 'parent' and value = '"${note}"'`,
  );
  const filesOfNote = () =>
    server.sql(`select count(*) from files where attachment_id in (${below})`);
  at.equal(await filesOfNote(), String(count), "each image is below its note at the server");
  await children.getByRole("button", { name: /to the trash$/ }).click();
  await until("the item without its note", async () => (await children.count()) === 0);
  await again.getByRole("button", { name: "Trash", exact: true }).click();
  await lineOf(again, "Offline picture").click();
  await again.getByRole("button", { name: "Delete permanently" }).click();
  const dialog = again.getByRole("dialog");
  await dialog.getByText(`${count} files or links`).waitFor();
  at.equal(
    await dialog.getByText("a part can remain").count(),
    0,
    "a small deletion says nothing about parts",
  );
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await synced(again);
  await until(
    "the images gone with their note at the server",
    async () => (await filesOfNote()) === "0",
    "sync",
  );
  at.equal(await decideOf(again).count(), 0, "the server refuses no deletion of a note");
}

async function withoutFiles(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "none" });
  const tab = await at.device(0).open(at.user);
  const offer = () => paneOf(tab).getByRole("button", { name: "Image", exact: true }).count();
  await newNote(tab);
  await at.becomesEqual(offer, 1, "a library with the right to files offers to add an image");
  await tab.getByRole("button", { name: /^Group / }).click();
  await newNote(tab);
  await at.becomesEqual(offer, 0, "a library without the right to files does not offer it");
  await tab.keyboard.type("No picture ");
  await drop(tab, [fileOf("dropped.png", "image/png", png(40, 40, 5))]);
  await tab
    .getByText("You may not add files to this library, so the image is not added.")
    .waitFor();
  const data = `<p>pasted <img src="data:image/png;base64,${png(40, 40, 6).toString("base64")}"></p>`;
  await paste(tab, { html: data, text: "pasted" });
  await until("the pasted words in the note", async () =>
    (await textOfEditor(tab)).includes("pasted"),
  );
  await saved(tab);
  at.equal(await picturesOf(tab), [], "no image is added without the right to files");
  at.equal(
    await paneOf(tab).locator(".note-text img, .note-text .note-picture").count(),
    0,
    "the note holds no image",
  );
  await synced(tab);
}

async function pictures(at: Trial): Promise<void> {
  const device = at.device(0);
  const to = await program(at.user);
  const item = newId<RecordId>();
  const [plain, foreign] = [newId<RecordId>(), newId<RecordId>()];
  const table =
    "<h2>Sizes</h2><table><thead><tr><th>Sample</th><th>Size</th></tr></thead><tbody><tr><td>one</td><td>12 mm</td></tr><tr><td>two</td><td>15 mm</td></tr></tbody></table>" +
    '<p onclick="ran(1)" style="color:red">A paragraph with <mark>a mark</mark>, <kbd>Ctrl</kbd> and a <span class="x">span</span>.</p><hr><script>ran(2)</script><p><img src="https://evil.example/x.png"></p>';
  await to.send(
    {
      type: "item.create",
      item,
      values: { type: "article", title: "Soil patterns in cold climates" },
    },
    { type: "note.create", note: plain, parent: item, values: {} },
    { type: "note.create", note: foreign, parent: item, values: { text: table } },
  );
  const tab = await device.open(at.user);
  await select(tab, "Soil patterns in cold climates");
  await paneOf(tab).locator(`[data-child="${plain}"]`).click();
  await editorOf(tab).waitFor();
  await at.picture(tab, "note-empty");
  await editorOf(tab).click();
  await tab.keyboard.type("Reading notes");
  await tab.keyboard.press(`${MOD}+Alt+1`);
  await tab.keyboard.press("Enter");
  await tab.keyboard.type("The method uses ");
  await tab.keyboard.press(`${MOD}+b`);
  await tab.keyboard.type("two cohorts");
  await tab.keyboard.press(`${MOD}+b`);
  await tab.keyboard.type(" and an ");
  await tab.keyboard.press(`${MOD}+i`);
  await tab.keyboard.type("older");
  await tab.keyboard.press(`${MOD}+i`);
  await tab.keyboard.type(" model, x");
  await tab.keyboard.press(`${MOD}+.`);
  await tab.keyboard.type("2");
  await tab.keyboard.press(`${MOD}+.`);
  await tab.keyboard.type(".");
  await tab.keyboard.press("Enter");
  await tab.keyboard.press(`${MOD}+Shift+8`);
  await tab.keyboard.type("check the samples");
  await tab.keyboard.press("Enter");
  await tab.keyboard.type("compare with the report");
  await tab.keyboard.press("Enter");
  await tab.keyboard.press("Enter");
  await tab.keyboard.press(`${MOD}+Shift+9`);
  await tab.keyboard.type("A quoted sentence of the paper.");
  await tab.keyboard.press("Enter");
  await tab.keyboard.press("Enter");
  await drop(tab, [fileOf("plot.png", "image/png", png(320, 140, 7))]);
  await until("the image in the note", async () => (await picturesOf(tab)).length === 1);
  await saved(tab);
  await at.picture(tab, "note-written");
  await tab.keyboard.press(`${MOD}+k`);
  await tab.getByLabel("Address of the link").fill("not an address");
  await tab.keyboard.press("Enter");
  await at.picture(tab, "note-link");
  await tab.keyboard.press("Escape");
  await tab.locator("#pane-back").click();
  await paneOf(tab).locator(`[data-child="${foreign}"]`).click();
  await paneOf(tab).getByRole("button", { name: "Edit without these parts" }).waitFor();
  await at.picture(tab, "note-foreign");
}

const textOfEditor = (tab: Tab) => editorOf(tab).innerText();
const decideOf = (tab: Tab) => tab.getByRole("button", { name: /^Changes to decide/ });
const noticeOf = (tab: Tab) => paneOf(tab).locator("p.kept");
const waitingOf = async (tab: Tab): Promise<number> =>
  (await decideOf(tab).count()) === 0
    ? 0
    : Number(await decideOf(tab).locator(".badge").innerText());

async function typeAtEnd(tab: Tab, text: string): Promise<void> {
  await editorOf(tab).click();
  await tab.keyboard.press(`${MOD}+End`);
  await tab.keyboard.type(text);
}

async function newer(at: Trial): Promise<void> {
  const [one, two] = [at.device(0), at.device(1)];
  const to = await program(at.user);
  const note = newId<RecordId>();
  await to.send({
    type: "note.create",
    note,
    parent: null,
    values: { text: "<p>Shared note</p>" },
  });
  const tab = await one.open(at.user);
  const other = await two.open(at.user);
  const reader = await programOf(at.user);
  const shared = async (text: string) => {
    await until(
      `the text${text} at the server`,
      async () => ((await textOf(reader, to.library, note)) ?? "").includes(text),
      "sync",
    );
    await askLibraries(tab);
  };
  await openNote(tab, "Shared note");
  await openNote(other, "Shared note");
  await editorOf(tab).waitFor();
  await lineOf(tab, "Shared note").focus();

  await typeAtEnd(other, " by two");
  await saved(other);
  await shared(" by two");
  await until(
    "a note without a cursor follows the newer version",
    async () => (await textOfEditor(tab)).includes("by two"),
    "sync",
  );
  at.equal(await noticeOf(tab).count(), 0, "a note that follows says nothing");

  await editorOf(tab).click();
  await tab.keyboard.press(`${MOD}+End`);
  await typeAtEnd(other, " again");
  await saved(other);
  await shared(" again");
  await paneOf(tab)
    .getByText("Another device changed this note. The text below is your version.")
    .waitFor();
  at.holds(
    !(await textOfEditor(tab)).includes("again"),
    "the text under the cursor is not replaced",
  );
  const hasFocus = await editorOf(tab).evaluate((element) => element === document.activeElement);
  at.holds(hasFocus, "the cursor stays in the note");
  await at.picture(tab, "newer-version");
  await paneOf(tab).getByRole("button", { name: "Show the newer version" }).click();
  await until("the newer version on request", async () =>
    (await textOfEditor(tab)).includes("again"),
  );
  await at.becomesEqual(() => noticeOf(tab).count(), 0, "the notice goes with the newer version");
  await at.focused(tab, "after the button for the newer version went away");
  await synced(tab);

  await editorOf(tab).click();
  await tab.keyboard.press(`${MOD}+End`);
  await paste(tab, { text: ` unsaved ${"m".repeat(Math.floor(bytes.noteTextBytes * 1.05))}` });
  await paneOf(tab).getByText("This note is too long to be saved").waitFor();
  await typeAtEnd(other, " once more");
  await saved(other);
  await shared(" once more");
  const show = paneOf(tab).getByRole("button", { name: "Show the newer version" });
  await show.click();
  await sleep(1_500);
  at.holds(
    (await textOfEditor(tab)).includes("again unsaved mmm"),
    "a text that could not be saved stays in the editor when the newer version is asked for",
  );
  await editorOf(tab).press(`${MOD}+z`);
  await at.becomesEqual(
    () => paneOf(tab).getByText("This note is too long to be saved").count(),
    0,
    "a note that is back at the stored text has no reason any more",
  );
  await show.click();
  await until("the newer version once the text of the user is gone", async () =>
    (await textOfEditor(tab)).endsWith("once more"),
  );
  await synced(tab);

  await one.connect(tab, false);
  await typeAtEnd(tab, " mine");
  await saved(tab);
  await typeAtEnd(other, " theirs");
  await saved(other);
  await until(
    "the text of the second device at the server",
    async () => ((await textOf(reader, to.library, note)) ?? "").includes("theirs"),
    "sync",
  );
  await one.connect(tab, true);
  await paneOf(tab).getByText("so the server did not take your text").waitFor();
  at.holds((await textOfEditor(tab)).endsWith("mine"), "the text of the user stays in the editor");
  await decideOf(tab).waitFor();
  await at.becomesEqual(
    () => decideOf(tab).locator(".badge").innerText(),
    "1",
    "the refused text waits for a decision",
  );
  await at.picture(tab, "overtaken");
  await typeAtEnd(tab, " and more");
  await saved(tab);
  await synced(tab);
  await sleep(1_000);
  at.equal(
    await decideOf(tab).locator(".badge").innerText(),
    "1",
    "a refused note that the user goes on writing stays one change",
  );
  await editorOf(tab).press(`${MOD}+a`);
  await tab.keyboard.type("Written anew");
  await saved(tab);
  await synced(tab);
  await sleep(1_000);
  at.equal(await waitingOf(tab), 1, "a note that the user writes over stays one change");
  await paneOf(tab).getByText("A change of yours was not taken").waitFor();
  await paneOf(tab).getByRole("button", { name: "Decide" }).first().click();
  const mine = tab.getByRole("region", { name: "Your version" });
  await mine.first().waitFor();
  await at.becomes(
    () => mine.allInnerTexts(),
    (latest) => latest.length === 1 && latest[0]?.includes("Written anew") === true,
    "the change has the latest text of the user",
  );
  const before = await tab.locator(".decide-earlier").allInnerTexts();
  at.holds(
    before.length === 1 && before[0]?.includes("mine") === true && !before[0].includes("and more"),
    "the change has the text that the user saw as saved before the server refused it",
    before,
  );
  await at.named(tab, "a refused note with an earlier text");
  await at.picture(tab, "earlier-text");
  const theirs = tab.getByRole("region", { name: "On the server now" }).first();
  await at.becomes(
    () => theirs.innerText(),
    (text) => text.includes("theirs"),
    "the place shows the text of the server",
  );
  await tab.getByRole("button", { name: "Use my version" }).click();
  await at.becomesEqual(() => waitingOf(tab), 0, "one decision ends the change with all its texts");
  await synced(tab);
  const chosen = (await textOf(reader, to.library, note)) ?? "";
  at.holds(chosen.includes("Written anew"), "the server has the latest text of the user", chosen);
}

async function away(at: Trial): Promise<void> {
  const to = await program(at.user);
  const note = newId<RecordId>();
  await to.send({
    type: "note.create",
    note,
    parent: null,
    values: { text: "<p>Short note</p>" },
  });
  const tab = await at.device(0).open(at.user);
  await openNote(tab, "Short note");
  await editorOf(tab).click();
  await tab.keyboard.press(`${MOD}+End`);
  const typed: string[] = [];
  const key = async () => {
    const next = String.fromCharCode(97 + (typed.length % 26));
    await tab.keyboard.type(next);
    typed.push(next);
  };
  for (let n = 0; n < 5; n += 1) {
    await key();
  }
  const began = Date.now();
  await to.send({ type: "record.trash", record: note, trashed: true, base: null });
  await until(
    "the note of the device is in the trash",
    async () => {
      if ((await editorOf(tab).count()) === 0) {
        return true;
      }
      await key();
      return false;
    },
    "sync",
  );
  const took = Date.now() - began;
  await tab
    .locator(".content .alert")
    .getByText("The entry of this address is in the trash or deleted.")
    .waitFor();
  const words = typed.slice(0, -1).join("");
  const reader = await programOf(at.user);
  await until(
    "the words that were typed when the note went away, at the server",
    async () => ((await textOf(reader, to.library, note)) ?? "").includes(words),
    "sync",
  ).catch(async () => {
    at.holds(false, "a note that goes away is saved", {
      words,
      took,
      server: await textOf(reader, to.library, note),
      shown: await shownOf(tab).innerText(),
    });
  });
  await synced(tab);
  await press(tab, "Trash");
  await lineOf(tab, "Short note").click();
  await paneOf(tab).getByText("This entry is in the trash").waitFor();
  await at.becomes(
    () => shownOf(tab).innerText(),
    (text) => text.includes(words),
    "the note in the trash has the words",
  );
  at.equal(await decideOf(tab).count(), 0, "nothing waits for a decision");
}

async function typedAddress(at: Trial): Promise<void> {
  const { library, send } = await program(at.user);
  await send({ type: "item.create", item: newId(), values: { type: "book", title: "Alpha" } });
  const device = at.device(0);
  const tab = await device.open(at.user);
  await newNote(tab);
  await tab.keyboard.type("Tides");
  await saved(tab);
  await synced(tab);
  const address = tab.getByLabel("Address of the link");
  const mayClose = () =>
    tab.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await tab.keyboard.press(`${MOD}+k`);
  await address.waitFor();
  at.equal(await mayClose(), true, "a field without a text holds nothing");
  await address.fill("https://example.org/typed");
  at.equal(await mayClose(), false, "an address that is typed holds the tab");

  const second = await device.newTab();
  await isOpen(second);
  await press(second, "Sign out");
  const question = second.getByRole("dialog", { name: /^Sign out/ });
  await at.becomesEqual(
    () => question.getByText("1 text in other tabs that could not be saved").count(),
    1,
    "a sign-out in another tab counts it",
  );
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await second.close();

  await select(tab, "Alpha");
  at.equal(await mayClose(), false, "it is no less there when the user leaves the note");
  await openNote(tab, "Tides");
  await at.becomesEqual(
    async () => ((await address.count()) === 0 ? null : address.inputValue()),
    "https://example.org/typed",
    "and is in its field when the user comes back",
  );
  at.equal(
    await address.evaluate((field) => field === document.activeElement),
    false,
    "which does not take the focus from the list",
  );
  await paneOf(tab).getByRole("button", { name: "Link", exact: true }).click();
  at.equal(
    await address.inputValue(),
    "https://example.org/typed",
    "the button of the field does not empty it",
  );
  await editorOf(tab).press(`${MOD}+End`);
  await paneOf(tab).getByRole("button", { name: "Set the link", exact: true }).click();
  await at.becomes(
    () => htmlOfEditor(tab),
    (html) => html.includes('<a href="https://example.org/typed">'),
    "its own button puts it into the note",
  );
  await saved(tab);
  await at.becomesEqual(mayClose, true, "and then it holds nothing");
  await editorOf(tab).press(`${MOD}+End`);
  await tab.keyboard.press(`${MOD}+k`);
  await address.fill("https://example.org/given-up");
  await address.press("Escape");
  await at.becomesEqual(
    async () => [await address.count(), await mayClose()],
    [0, true],
    "Escape in the field gives the address up",
  );
  await synced(tab);

  const edit = paneOf(tab).getByRole("button", { name: "Edit without these parts" });
  const set = paneOf(tab).getByRole("button", { name: "Set the link", exact: true });
  const reader = await programOf(at.user);
  const note = (await lineOf(tab, "Tides").getAttribute("data-record")) as RecordId;
  const stored = await call(reader, "noteText", { params: { library, note } });
  if (!stored.ok) {
    throw new Error("the note is not at the server");
  }
  const { version, text } = stored.answer;
  const withParts = `${text.replace("Tides", "High tides")}<table><tr><td>12</td></tr></table><hr>`;
  await tab.keyboard.press(`${MOD}+k`);
  await address.fill("https://example.org/late");
  await select(tab, "Alpha");
  await send({ type: "note.set_text", note, text: withParts, base: version });
  await lineOf(tab, "High tides").waitFor({ timeout: limits.sync });
  await openNote(tab, "High tides");
  await edit.waitFor();
  at.equal(await editorOf(tab).count(), 0, "an address does not answer the question about parts");
  at.equal(
    [await address.inputValue(), await address.isEditable(), await set.count()],
    ["https://example.org/late", false, 0],
    "beside the question it can be read and not applied",
  );
  await at.named(tab, "an address beside the question about parts");
  await at.picture(tab, "address-beside-parts");
  at.equal(await textOf(reader, library, note), withParts, "and the note keeps its parts");
  await edit.click();
  await editorOf(tab).press(`${MOD}+Home`);
  await set.click();
  await at.becomes(
    () => htmlOfEditor(tab),
    (html) => html.includes('<a href="https://example.org/late">'),
    "it is applied after the user chose to edit",
  );
}

async function addressBesideLink(at: Trial): Promise<void> {
  const { library, send } = await program(at.user);
  const reader = await programOf(at.user);
  const note = newId<RecordId>();
  const source = '<a href="https://example.org/old">Source</a>';
  const text = `<p>${source} Tides</p><pre>code</pre>`;
  const twins = newId<RecordId>();
  const [first, second] = ["First", "Second"].map((label) => source.replace("Source", label));
  const both = `<p>${first} and ${second}</p>`;
  const more = "<p>From another device</p>";
  await send(
    { type: "note.create", note: twins, parent: null, values: { text: both } },
    { type: "note.create", note: newId(), parent: null, values: { text: "<pre>Only code</pre>" } },
    { type: "item.create", item: newId(), values: { type: "book", title: "Alpha" } },
    { type: "note.create", note, parent: null, values: { text } },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const address = tab.getByLabel("Address of the link");
  const pane = paneOf(tab);
  const set = pane.getByRole("button", { name: "Set the link", exact: true });
  const place = pane.getByText("Put the cursor in the text");
  const leaveWith = async (href: string, title = "Source Tides") => {
    await tab.keyboard.press(`${MOD}+k`);
    await address.fill(href);
    await select(tab, "Alpha");
    await openNote(tab, title);
    await address.waitFor();
  };
  await openNote(tab, "Source Tides");
  await editorOf(tab).press(`${MOD}+Home`);
  await tab.keyboard.press("End");
  await leaveWith("https://example.org/new");
  await set.click();
  at.equal(
    [await address.inputValue(), await htmlOfEditor(tab)],
    ["https://example.org/new", text],
    "an address that came back changes no link before the user puts the cursor somewhere",
  );
  await place.waitFor();
  await editorOf(tab).press(`${MOD}+Home`);
  await set.click();
  const made = '<a href="https://example.org/new">https://example.org/new</a>';
  await at.becomesEqual(
    () => htmlOfEditor(tab),
    text.replace(source, `${made}${source}`),
    "beside another link it becomes a link of its own",
  );
  await tab.keyboard.press(`${MOD}+z`);
  await at.becomesEqual(() => htmlOfEditor(tab), text, "which can be taken back");
  await tab.keyboard.press(`${MOD}+Home`);
  await leaveWith("https://example.org/newer");
  await editorOf(tab).press(`${MOD}+Home`);
  await set.click();
  const newer = text.replace("/old", "/newer");
  await at.becomesEqual(
    () => htmlOfEditor(tab),
    newer,
    "the link that the address was typed for gets it",
  );
  for (const key of ["End", "ArrowLeft", "ArrowLeft", `${MOD}+k`]) {
    await tab.keyboard.press(key);
  }
  at.equal(await address.inputValue(), "", "a cursor in the text after a link is not in the link");
  await address.press("Escape");
  const inCode = async (about: string) => {
    await tab.keyboard.press(`${MOD}+k`);
    await address.fill("https://example.org/code");
    const before = await htmlOfEditor(tab);
    await set.click();
    await pane.getByText("Nothing here can have a link").waitFor();
    at.equal(
      [await address.inputValue(), await htmlOfEditor(tab)],
      ["https://example.org/code", before],
      `an address stays in its field with ${about}`,
    );
    await address.press("Escape");
  };
  await tab.keyboard.press(`${MOD}+End`);
  await inCode("a cursor in code");
  await saved(tab);
  await synced(tab);
  at.equal(await textOf(reader, library, note), newer, "the server has the same note");

  await openNote(tab, "Only code");
  await editorOf(tab).press(`${MOD}+End`);
  await tab.keyboard.press(`${MOD}+Enter`);
  await tab.keyboard.press(`${MOD}+a`);
  await inCode("a selection of code and an empty paragraph");
  await tab.keyboard.press(`${MOD}+End`);
  await tab.keyboard.press("Shift+Enter");
  at.holds((await htmlOfEditor(tab)).includes("<br>"), "the note has a line break");
  await tab.keyboard.press(`${MOD}+a`);
  await inCode("a selection of code and a line break");
  await saved(tab);

  await openNote(tab, "First and Second");
  await editorOf(tab).press(`${MOD}+End`);
  await leaveWith("https://example.org/new", "First and Second");
  await editorOf(tab).press(`${MOD}+End`);
  await address.click();
  const version = await versionOf(reader, library, twins);
  await send({ type: "note.set_text", note: twins, text: both + more, base: version });
  await at.becomesEqual(() => htmlOfEditor(tab), both + more, "a newer text comes in");
  await address.press("Enter");
  await place.waitFor();
  at.equal(await htmlOfEditor(tab), both + more, "the cursor from before it counts no more");
  await editorOf(tab).press(`${MOD}+Home`);
  await tab.keyboard.press("End");
  await set.click();
  const wanted = `${both.replace(`${second}`, `${second}`.replace("/old", "/new"))}${more}`;
  await at.becomesEqual(() => htmlOfEditor(tab), wanted, "the second link has the new address");
  await saved(tab);
}

async function conflicts(at: Trial): Promise<void> {
  const [one, two] = [at.device(0), at.device(1)];
  const to = await program(at.user);
  const reader = await programOf(at.user);
  const [doomed, kept] = [newId<RecordId>(), newId<RecordId>()].toSorted();
  const [shelf, paper, note, binned, under] = Array.from({ length: 5 }, () => newId<RecordId>());
  at.holds(
    doomed !== undefined && kept !== undefined && doomed < kept,
    "the relation is a change of the entry that goes away",
  );
  await to.send(
    {
      type: "item.create",
      item: doomed as RecordId,
      values: { type: "book", title: "Doomed paper" },
    },
    { type: "item.create", item: kept as RecordId, values: { type: "book", title: "Other paper" } },
    {
      type: "collection.create",
      collection: shelf as RecordId,
      parent: null,
      values: { name: "Shelf" },
    },
    {
      type: "item.create",
      item: paper as RecordId,
      values: { type: "article", title: "Shared paper" },
    },
    {
      type: "note.create",
      note: note as RecordId,
      parent: paper as RecordId,
      values: { text: "<h2>Reading</h2><p>The first sentence stays. The second one is here.</p>" },
    },
    { type: "item.tag", item: doomed as RecordId, tag: "soil", present: true, base: null },
    {
      type: "item.collect",
      item: doomed as RecordId,
      collection: shelf as RecordId,
      present: true,
      base: null,
    },
    {
      type: "item.link",
      item: doomed as RecordId,
      other: kept as RecordId,
      present: true,
      base: null,
    },
    {
      type: "item.create",
      item: binned as RecordId,
      values: { type: "book", title: "Binned paper" },
    },
    {
      type: "note.create",
      note: under as RecordId,
      parent: binned as RecordId,
      values: { text: "<p>Below the binned paper</p>" },
    },
    { type: "record.trash", record: binned as RecordId, trashed: true, base: null },
  );
  const tab = await one.open(at.user);
  const other = await two.open(at.user);
  const noteOf = async (target: Tab) => {
    await select(target, "Shared paper");
    await paneOf(target).locator(`[data-child="${note}"]`).click();
    await editorOf(target).waitFor();
  };
  await select(tab, "Doomed paper");
  await paneOf(tab).getByRole("button", { name: "Remove the tag soil" }).waitFor();
  await one.connect(tab, false);
  await write(tab, "Title", "Doomed mine");
  await paneOf(tab).getByRole("button", { name: "Remove the tag soil" }).click();
  await paneOf(tab).getByRole("button", { name: "Remove from the collection Shelf" }).click();
  await paneOf(tab).getByRole("button", { name: "Remove the relation to Other paper" }).click();
  await press(tab, "Trash");
  await lineOf(tab, "Binned paper").click();
  await press(tab, "Restore");
  await tab.getByText("1 entry restored").waitFor();
  await press(tab, "All entries");
  await select(tab, "Shared paper");
  await write(tab, "Title", "Mine title");
  await paneOf(tab)
    .getByLabel("Add files")
    .setInputFiles([
      { name: "refused.txt", mimeType: "text/plain", buffer: Buffer.from("the bytes of the user") },
    ]);
  await paneOf(tab).locator(".children").getByText("refused.txt").first().waitFor();
  await paneOf(tab).locator(`[data-child="${note}"]`).click();
  await editorOf(tab).waitFor();
  await typeAtEnd(tab, " My own words end it.");
  await saved(tab);

  await noteOf(other);
  await editorOf(other).click();
  await other.keyboard.press(`${MOD}+End`);
  await other.keyboard.type(" Their words end it.");
  await saved(other);
  await other.locator("#pane-back").click();
  await write(other, "Title", "Theirs title");
  await lineOf(other, "Doomed paper").click();
  await other.keyboard.press("Delete");
  await other.getByText("1 entry moved to the trash").waitFor();
  await press(other, "Trash");
  await until("the trash on the second device", async () =>
    ((await gridOf(other).getAttribute("aria-label")) ?? "").endsWith("Trash"),
  );
  await lineOf(other, "Doomed paper").click();
  await other.locator('tr[aria-selected="true"]').filter({ hasText: "Doomed paper" }).waitFor();
  await press(other, "Delete permanently");
  await other.getByRole("dialog").getByRole("button", { name: "Delete permanently" }).click();
  await lineOf(other, "Binned paper").click();
  await other.locator('tr[aria-selected="true"]').filter({ hasText: "Binned paper" }).waitFor();
  await press(other, "Restore");
  await other.getByText("1 entry restored").waitFor();
  await press(other, "All entries");
  await lineOf(other, "Binned paper").click();
  await other.keyboard.press("Delete");
  await other.getByText("1 entry moved to the trash").waitFor();
  await press(other, "All entries");
  await until(
    "the text of the second device at the server",
    async () =>
      ((await textOf(reader, to.library, note as RecordId)) ?? "").includes("Their words"),
    "sync",
  );
  await sleep(1_500);
  await synced(other);

  one.way.refuses = { what: /\/uploads/, status: 403, code: "denied" };
  await one.connect(tab, true);
  await until(
    "each refused change waits for a decision",
    async () => {
      const badge = decideOf(tab).locator(".badge");
      return (await badge.count()) === 1 && (await badge.innerText()) === "8";
    },
    "sync",
  ).catch(async (error: unknown) => {
    await decideOf(tab).click();
    const there = await tab.locator(".decide-entry h3").allInnerTexts();
    throw new Error(`${String(error)}, and the list has ${JSON.stringify(there)}`);
  });
  await decideOf(tab).click();
  const entries = tab.locator(".decide-entry");
  const entry = (text: string | RegExp) => entries.filter({ hasText: text }).first();
  await until("the list of the changes", async () => (await entries.count()) === 8);
  const titles = async () => (await tab.locator(".decide-entry h3").allInnerTexts()).toSorted();
  await at.becomesEqual(
    titles,
    [
      "File refused.txt for “refused.txt”",
      "Relation between an entry that is no longer on this device and “Other paper”",
      "Tag “soil” on an entry that is no longer on this device",
      "Text of the note “Reading”",
      "Title of an entry that is no longer on this device",
      "Title of “Theirs title”",
      "Trash state of “Binned paper”",
      "An entry that is no longer on this device in the collection “Shelf”",
    ].toSorted(),
    "each kept change has a line",
  );
  const whole = () => tab.locator(".decide").innerText();
  for (const text of [
    "Another device changed it first.",
    "The entry or the entry above it was deleted.",
    "You may not add files to this library.",
    "Mine title",
    "Doomed mine",
    "removed",
    "My library",
    "Made on 20",
  ]) {
    await at.becomes(whole, (all) => all.includes(text), `the place says: ${text}`);
  }
  const versionBelow = () =>
    server.sql(
      `select command_id from cells where record_id = '${under}' and field = 'trashed' order by number desc limit 1`,
    );
  const before = await versionBelow();
  await entry("Trash state of “Binned paper”")
    .getByRole("button", { name: "Use my version" })
    .click();
  await until("the restore is taken again", async () => (await entries.count()) === 7);
  await at.focused(tab, "after a decision took its entry away");
  await until(
    "a restore that is taken again gives the note below a new version",
    async () => (await versionBelow()) !== before,
    "sync",
  ).catch(() =>
    at.holds(false, "a restore that is taken again gives the note below a new version", before),
  );
  const sides = entry("Text of the note");
  const [mine, theirs] = [
    sides.getByRole("region", { name: "Your version" }),
    sides.getByRole("region", { name: "On the server now" }),
  ];
  await at.becomesEqual(
    () => mine.locator("mark.differs").allInnerTexts(),
    ["My own"],
    "the words of the user are marked",
  );
  await at.becomesEqual(
    () => theirs.locator("mark.differs").allInnerTexts(),
    ["Their"],
    "the words of the server are marked",
  );
  at.holds(
    (await mine.locator("h2").innerText()) === "Reading",
    "the text keeps its form on both sides",
  );
  await at.named(tab, "the place of the changes to decide");
  await at.picture(tab, "decide");

  await sides.getByRole("button", { name: "Copy my text" }).click();
  await sides.getByText(/clipboard|did not let/).waitFor();
  if (browser === "chromium") {
    const copied = await tab.evaluate(() => navigator.clipboard.readText());
    at.holds(
      copied.includes("My own words end it."),
      "the text of the user is on the clipboard",
      copied,
    );
  }
  await entry("Title of “Theirs title”").getByRole("button", { name: "Use my version" }).click();
  await until("the change is settled", async () => (await entries.count()) === 6);
  await sides.getByRole("button", { name: "Keep the version of the server" }).click();
  at.equal(await entries.count(), 6, "nothing goes before the user confirms");
  await at.becomes(
    () =>
      sides
        .getByRole("button", { name: "Cancel" })
        .evaluate((button) => button === document.activeElement),
    (is) => is,
    "the question before a deletion has the focus on Cancel",
  );
  await at.picture(tab, "decide-sure");
  await sides.getByRole("button", { name: "Cancel" }).click();
  await at.becomes(
    () =>
      sides
        .getByRole("button", { name: "Keep the version of the server" })
        .evaluate((button) => button === document.activeElement),
    (is) => is,
    "Cancel gives the focus back",
  );
  await sides.getByRole("button", { name: "Keep the version of the server" }).click();
  await sides.getByRole("button", { name: "Delete my version" }).click();
  await until("the text is given up", async () => (await entries.count()) === 5);
  await at.focused(tab, "after a version was deleted");
  const gone = entries.filter({ hasText: "no longer on this device" });
  at.equal(
    await gone.getByRole("button", { name: "Use my version" }).count(),
    0,
    "a deleted entry takes no version",
  );
  for (let left = 4; left > 0; left -= 1) {
    await gone.first().getByRole("button", { name: "Give up my change" }).click();
    await gone.first().getByRole("button", { name: "Delete my version" }).click();
    await until("a change is given up", async () => (await gone.count()) === left - 1);
  }
  const file = entry("File refused.txt");
  const [download] = await Promise.all([
    tab.waitForEvent("download"),
    file.getByRole("button", { name: "Save the file to the disk" }).click(),
  ]);
  at.equal(
    [download.suggestedFilename(), readFileSync(await download.path(), "utf8")],
    ["refused.txt", "the bytes of the user"],
    "a file that was not attached is saved to the disk",
  );
  await file.getByRole("button", { name: "Give up this file" }).click();
  await file.getByRole("button", { name: "Delete the file" }).click();
  await tab.getByText("No change needs your decision.").waitFor();
  await synced(tab);
  await select(other, "Mine title");
  at.holds(
    (await textOf(reader, to.library, note as RecordId))?.includes("Their words end it.") === true,
    "the server keeps the text that the user kept",
  );
}

const marksOf = (tab: Tab) => tab.locator(".reader-list li[data-row]");
const markOf = (tab: Tab, record: string) => tab.locator(`.reader-list li[data-row="${record}"]`);
const refusedOf = (tab: Tab) => tab.locator(".reader-list .mark-refused");

async function read(tab: Tab, marks: number): Promise<void> {
  await paneOf(tab).getByRole("button", { name: "Open Rivers.pdf" }).click();
  await tab.getByRole("dialog", { name: "Rivers.pdf" }).waitFor();
  await tab.locator('.page[data-page="0"][data-drawn] p.only-read').waitFor({ state: "attached" });
  await until(`${marks} marks in the list`, async () => (await marksOf(tab).count()) === marks);
}

async function comment(tab: Tab, record: string, text: string): Promise<void> {
  const area = markOf(tab, record).getByRole("textbox");
  if ((await area.count()) === 0) {
    await markOf(tab, record).getByRole("button").first().click();
  }
  await area.fill(text);
  await area.press(`${MOD}+Enter`);
}

async function keysTo(tab: Tab, name: string, key: string): Promise<void> {
  for (let pressed = 0; pressed < 40; pressed += 1) {
    if (await tab.evaluate((name) => document.activeElement?.textContent === name, name)) {
      return;
    }
    await tab.keyboard.press(key);
  }
  throw new Error(`the key ${key} does not lead to ${name}`);
}

async function annotations(at: Trial): Promise<void> {
  const [one, two] = [at.device(0), at.device(1)];
  const tab = await one.open(at.user);
  await synced(tab);
  await create(tab, "Article", "Rivers");
  const paper = Buffer.from(pdf([line("The word is estuary")]));
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([{ name: "Rivers.pdf", mimeType: "application/pdf", buffer: paper }]);
  await paneOf(tab).getByRole("button", { name: "Download Rivers.pdf" }).waitFor();
  await read(tab, 0);
  const tools = tab.getByRole("toolbar", { name: "Tools" });
  const [left, top, width] = await tab.locator('.page[data-page="0"]').evaluate((page) => {
    const { left, top, width } = page.getBoundingClientRect();
    return [left, top, width] as const;
  });
  const point = width / 612;
  const records: string[] = [];
  for (const [tool, from, to] of [
    ["Highlight", 73, 92],
    ["Underline", 140, 172],
  ] as const) {
    await tools.getByRole("button", { name: tool, exact: true }).click();
    await tab.mouse.move(left + from * point, top + 68 * point);
    await tab.mouse.down();
    await tab.mouse.move(left + to * point, top + 68 * point, { steps: 6 });
    await tab.mouse.up();
    await until(`a mark made with ${tool}`, async () => {
      const all = await tab.evaluate(() =>
        [...document.querySelectorAll(".reader-list li[data-row]")].map(
          (row) => row.getAttribute("data-row") ?? "",
        ),
      );
      const made = all.filter((record) => !records.includes(record));
      records.push(...made);
      return made.length === 1;
    });
    const button = tools.getByRole("button", { name: tool, exact: true });
    if ((await button.getAttribute("aria-pressed")) === "true") {
      await button.click();
    }
  }
  const [stays, goes] = records as [string, string];
  await comment(tab, stays, "First thought");
  await comment(tab, goes, "Second thought");
  const quote = await markOf(tab, stays).locator(".mark-quote").innerText();
  await synced(tab);

  const other = await two.open(at.user);
  await synced(other);
  await select(other, "Rivers");
  await read(other, 2);
  await markOf(other, goes).getByText("Second thought").waitFor();

  await one.connect(tab, false);
  await comment(tab, stays, "Mine, offline");
  await comment(tab, goes, "Mine under a mark that goes");
  for (const mark of [stays, goes]) {
    await markOf(tab, mark).getByText("Waits for the server", { exact: true }).waitFor();
  }
  await comment(other, stays, "Theirs");
  const inList = (name: string) =>
    other.locator(".reader-list").getByRole("button", { name, exact: true });
  await markOf(other, goes).getByRole("button").first().click();
  await inList("Move to the trash").click();
  await other.getByText("In the trash, 1").click();
  await markOf(other, goes).getByRole("button").first().click();
  await inList("Delete permanently").click();
  await other
    .getByRole("dialog", { name: "Delete this annotation permanently?" })
    .getByRole("button", { name: "Delete permanently", exact: true })
    .click();
  await until(
    "one mark on the second device",
    async () => (await marksOf(other).count()) === 1,
    "sync",
  );
  await synced(other);

  await one.connect(tab, true);
  const badge = decideOf(tab).locator(".badge");
  await until(
    "both changes of annotations wait for a decision",
    async () => (await badge.count()) === 1 && (await badge.innerText()) === "2",
    "sync",
  );
  await tab
    .getByText(/^An annotation of this library was deleted permanently before the server had your/)
    .waitFor({ timeout: limits.sync });
  await markOf(tab, stays)
    .getByText("The server did not take your change of the comment:")
    .waitFor();
  await at.becomes(
    async () => [await refusedOf(tab).count(), Number(await badge.innerText())],
    ([listed, counted]) => listed === counted,
    "the reader lists as many changes as the sidebar counts",
  );
  await at.picture(tab, "reader-refused");
  const toDecide = tab.getByRole("button", { name: "Decide these changes", exact: true });
  const reader = tab.getByRole("dialog", { name: "Rivers.pdf" });
  const focusOf = () =>
    tab.evaluate(() => {
      const { activeElement } = document;
      return activeElement?.getAttribute("aria-label") ?? activeElement?.textContent ?? "";
    });
  await tab.getByText("2 changes need your decision.").waitFor();
  const addressOf = () => tab.evaluate(() => location.search);
  const inReader = await addressOf();
  await tab.goBack();
  await reader.waitFor({ state: "detached" });
  const atList = await addressOf();
  const identifiers = "10.1000/one\n10.1000/two";
  const typedIn = tab.getByLabel("Identifiers, one on each line");
  await press(tab, "New item or file");
  await choose(tab, "By DOI, ISBN, PMID or arXiv id");
  await typedIn.fill(identifiers);
  const asks = (about: string) =>
    until(about, async () => (await tab.locator("dialog.dialog .dialog-discard").count()) === 1);
  await tab.goForward();
  await asks("Forward over typed identifiers asks first");
  await sleep(1_000);
  at.equal(await reader.count(), 0, "Forward opens no file over typed identifiers");
  at.equal(await addressOf(), atList, "the address stays at the list of the typed identifiers");
  await tab.getByRole("button", { name: "Go back", exact: true }).click();
  at.equal(await typedIn.inputValue(), identifiers, "Go back keeps the typed identifiers");
  await tab.goForward();
  await asks("Forward over typed identifiers asks again");
  await tab.getByRole("button", { name: "Discard it", exact: true }).click();
  await until(
    "Discard it closes the dialog of identifiers",
    async () => (await tab.locator("dialog.dialog").count()) === 0,
  );
  at.equal(await addressOf(), atList, "the question over typed identifiers keeps the address");
  await tab.goForward();
  await reader.waitFor();
  at.equal(await addressOf(), inReader, "Forward without a dialog opens the file again");
  await tab.getByText("2 changes need your decision.").waitFor();
  await toDecide.click();
  const entries = tab.locator(".decide-entry");
  await until("both changes in the place to decide", async () => (await entries.count()) === 2);
  await at.becomesEqual(() => reader.count(), 0, "the button of the reader closes the file");
  await at.becomesEqual(
    focusOf,
    `Comment of the annotation “${quote}” in “Rivers.pdf”`,
    "the focus is on the first change of the file that was open",
  );
  await at.becomesEqual(
    async () => (await tab.locator(".decide-entry h3").allInnerTexts()).toSorted(),
    [
      "Comment of an annotation that is no longer on this device",
      `Comment of the annotation “${quote}” in “Rivers.pdf”`,
    ].toSorted(),
    "a change of an annotation has a line that names it and its file",
  );
  const whole = () => tab.locator(".decide").innerText();
  for (const text of ["Mine, offline", "Theirs", "Mine under a mark that goes"]) {
    await at.becomes(whole, (all) => all.includes(text), `the place says: ${text}`);
  }
  await at.named(tab, "the changes of annotations to decide");
  await at.picture(tab, "decide-annotations");
  await entries
    .filter({ hasText: "Rivers.pdf" })
    .getByRole("button", { name: "Use my version" })
    .dblclick();
  await until("the comment is taken again", async () => (await entries.count()) === 1);
  await at.focused(tab, "after the comment was taken again");
  await at.becomesEqual(() => badge.innerText(), "1", "the sidebar counts what is left");

  await tab.locator(".sidebar .entry-button").first().click();
  await select(tab, "Rivers");
  await read(tab, 1);
  await tab.getByText("1 change needs your decision.").waitFor();
  const asked: string[] = [];
  tab.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  });
  const long = `A long comment. ${"word ".repeat(14_000)}`;
  await comment(tab, stays, long);
  await markOf(tab, stays)
    .getByText(/^This is too long\. The server does not take it\./)
    .waitFor();
  await keysTo(tab, "Decide these changes", "Shift+Tab");
  await tab.keyboard.press("Enter");
  await until("a question before the text of a comment is lost", async () => asked.length === 1);
  await sleep(300);
  at.equal(await reader.count(), 1, "the reader stays open with a comment that is not saved");
  at.equal(
    await markOf(tab, stays).getByRole("textbox").inputValue(),
    long,
    "the comment that is not saved is still in its field",
  );
  const withComment = await addressOf();
  await tab.goBack();
  await until(
    "a question at Back before the text of a comment is lost",
    async () => asked.length === 2,
  );
  await sleep(300);
  at.equal(await reader.count(), 1, "Back leaves the reader open with a comment that is not saved");
  at.equal(await addressOf(), withComment, "the address stays at the file with the comment");
  at.equal(
    await markOf(tab, stays).getByRole("textbox").inputValue(),
    long,
    "the comment that is not saved is still in its field after Back",
  );
  await comment(tab, stays, "Mine, shorter");
  await until(
    "the shorter comment is saved",
    async () => (await tab.getByText(/^This is too long\. The server/).count()) === 0,
  );
  await keysTo(tab, "Decide these changes", "Shift+Tab");
  await tab.keyboard.press("Enter");
  await until(
    "the change that is left in the place to decide",
    async () => (await entries.count()) === 1,
  );
  at.equal(asked.length, 2, "a reader with nothing to lose asks nothing");
  await at.becomesEqual(
    focusOf,
    "Changes to decide",
    "the focus is on the place when no change there names the file",
  );
  await tab.keyboard.press("Tab");
  await at.becomesEqual(focusOf, "Give up my change", "the keys go on from the place");
  await tab.keyboard.press("Enter");
  await at.becomesEqual(focusOf, "Cancel", "the question before a deletion has the focus");
  await tab.keyboard.press("Shift+Tab");
  await tab.keyboard.press("Enter");
  await tab.getByText("No change needs your decision.").waitFor();
  await at.focused(tab, "after the last change was given up");

  await tab.locator(".sidebar .entry-button").first().click();
  await select(tab, "Rivers");
  await read(tab, 1);
  await markOf(tab, stays).getByText("Mine, shorter").waitFor();
  await at.becomesEqual(
    () => refusedOf(tab).count(),
    0,
    "a decided change leaves the list of the reader",
  );
  await at.becomesEqual(() => toDecide.count(), 0, "the reader has no button when nothing waits");
  await synced(tab);
  at.equal(await decideOf(tab).count(), 0, "a second click on a decision made no other change");
  await markOf(other, stays).getByText("Mine, shorter").waitFor({ timeout: limits.sync });

  await comment(tab, stays, long);
  await markOf(tab, stays)
    .getByText(/^This is too long\. The server does not take it\./)
    .waitFor();
  const withLong = await addressOf();
  const shown = new URLSearchParams(withLong).get("read") as RecordId;
  const to = await program(at.user);
  await to.send({ type: "record.trash", record: shown, trashed: true, base: null });
  await until(
    "a question before sync closes a file with a comment that is not saved",
    async () => asked.length === 3,
    "sync",
  );
  await sleep(300);
  at.equal(await reader.count(), 1, "the reader stays when sync takes its file and the user stays");
  at.equal(await addressOf(), withLong, "the address stays at the file with the comment");
  at.equal(
    await markOf(tab, stays).getByRole("textbox").inputValue(),
    long,
    "the comment that is not saved is still in its field after sync took the file",
  );
}

async function killed(at: Trial): Promise<void> {
  const device = at.device(0);
  const to = await program(at.user);
  const note = newId<RecordId>();
  await to.send({
    type: "note.create",
    note,
    parent: null,
    values: { text: "<p>Typing note</p>" },
  });
  const random = mulberry(Number(given.seed));
  const runs = Number(given.runs);
  let tab = await device.open(at.user);
  const lostMs: number[] = [];
  const lostChars: number[] = [];
  for (let run = 0; run < runs * 2; run += 1) {
    await openNote(tab, "Typing note");
    await editorOf(tab).waitFor();
    await typeAtEnd(tab, " ");
    const rests = run % 2 === 1;
    const lasts = rests ? 1_500 : 1_500 + random() * 8_000;
    const rest = rests ? ([0, 300, 700, 1_000, 1_300, 2_000][(run >> 1) % 6] ?? 0) : 0;
    const typed: { token: string; began: number }[] = [];
    const from = Date.now();
    while (Date.now() - from < lasts) {
      const token = `r${run}w${typed.length} `;
      typed.push({ token, began: Date.now() });
      await tab.keyboard.type(token);
      await sleep(60);
    }
    await sleep(rest);
    const state = rests
      ? await stateOf(tab)
          .innerText()
          .catch(() => "")
      : "";
    const end = Date.now();
    device.killBrowser();
    tab = await device.again();
    await openNote(tab, "Typing note");
    await editorOf(tab).waitFor();
    const text = await textOfEditor(tab);
    const kept = typed.map(({ token }) => text.includes(token.trim()));
    const first = kept.indexOf(false);
    at.holds(
      first === -1 || !kept.slice(first).includes(true),
      "a kill loses only the end of the typing",
      kept,
    );
    const lost = first === -1 ? [] : typed.slice(first);
    const ms = lost[0] === undefined ? 0 : end - lost[0].began;
    lostMs.push(ms);
    lostChars.push(lost.reduce((sum, { token }) => sum + token.length, 0));
    at.holds(ms <= bounds.typingLost, "a kill costs the typing of the last seconds at most", {
      run,
      ms,
      rest,
    });
    if (state === "Saved on this device") {
      at.equal(lost.length, 0, `text that the user saw as saved is there after a kill: run ${run}`);
    }
  }
  const said = `${browser}: a kill while typing lost ${spread(lostMs)} ms and ${spread(lostChars)} characters, median (range) of ${lostMs.length} kills`;
  measured.push(said);
  console.log(said);
}

async function large(at: Trial): Promise<void> {
  const device = at.device(0);
  const to = await program(at.user);
  const note = newId<RecordId>();
  const random = mulberry(Number(given.seed));
  const words = [
    "soil",
    "river",
    "cohort",
    "signal",
    "pattern",
    "model",
    "delta",
    "sample",
    "and",
    "the",
  ];
  const paragraph = () =>
    `<p>${Array.from({ length: 90 }, () => words[Math.floor(random() * words.length)]).join(" ")}.</p>`;
  let text = "<h1>The longest note</h1>";
  while (text.length < bytes.noteTextBytes * 0.97) {
    text += paragraph();
  }
  text += "<p>the last line</p>";
  await to.send({
    type: "item.create",
    item: newId<RecordId>(),
    values: { type: "book", title: "A book" },
  });
  await to.send({ type: "note.create", note, parent: null, values: { text } });
  let tab = await device.open(at.user);
  await synced(tab);
  await until(
    "the text of the large note on the device",
    async () => {
      await lineOf(tab, "The longest note").click();
      await sleep(300);
      return (
        (await paneOf(tab).getByText("on its way").count()) === 0 &&
        (await editorOf(tab).count()) === 1
      );
    },
    "sync",
  );
  const runs = Number(given.runs);
  const opens: number[] = [];
  const again: number[] = [];
  const keysAtEnd: number[] = [];
  const keysAtStart: number[] = [];
  const watch = () =>
    tab.evaluate(() => {
      const times: number[] = [];
      (window as unknown as { keyTimes: number[] }).keyTimes = times;
      window.addEventListener(
        "keydown",
        () => {
          const began = performance.now();
          requestAnimationFrame(() => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => times.push(performance.now() - began);
            channel.port2.postMessage(null);
          });
        },
        true,
      );
    });
  const keyTimes = () =>
    tab.evaluate(() => (window as unknown as { keyTimes: number[] }).keyTimes.splice(0));
  const open = async () => {
    const began = Date.now();
    await lineOf(tab, "The longest note").click();
    await until("the end of the large note", () =>
      tab.evaluate(
        () =>
          document
            .querySelector(".pane [role=textbox]")
            ?.lastElementChild?.textContent?.startsWith("the last line") === true,
      ),
    );
    return Date.now() - began;
  };
  for (let run = 0; run < runs; run += 1) {
    device.killBrowser();
    tab = await device.again();
    await lineOf(tab, "A book").waitFor();
    opens.push(await open());
    await lineOf(tab, "A book").click();
    await paneOf(tab).getByLabel("Title", { exact: true }).waitFor();
    again.push(await open());
    await watch();
    await editorOf(tab).click();
    await tab.keyboard.press(`${MOD}+End`);
    await keyTimes();
    for (const key of "typed at the end") {
      await tab.keyboard.type(key);
      await sleep(40);
    }
    keysAtEnd.push(...(await keyTimes()));
    await tab.keyboard.press(`${MOD}+Home`);
    await keyTimes();
    for (const key of "typed at the start") {
      await tab.keyboard.type(key);
      await sleep(40);
    }
    keysAtStart.push(...(await keyTimes()));
    const began = Date.now();
    await saved(tab);
    at.holds(
      Date.now() - began < bounds.noteSaves,
      "the large note is saved in time",
      Date.now() - began,
    );
  }
  await paneOf(tab)
    .getByText(/fills 9\d%/)
    .waitFor();
  const reader = await programOf(at.user);
  await synced(tab);
  const stored = (await textOf(reader, to.library, note)) ?? "";
  at.holds(
    stored.includes("typed at the end") && stored.includes("typed at the start"),
    "the edits of the large note reach the server",
  );
  at.holds(
    stored.length > bytes.noteTextBytes * 0.97,
    "the large note keeps its length",
    stored.length,
  );
  const said = [
    `${browser}: the longest note, ${text.length} bytes, ${runs} runs, median (range) in ms`,
    `open after a start ${spread(opens)}`,
    `open again ${spread(again)}`,
    `a key to the screen at the end ${spread(keysAtEnd)} of ${keysAtEnd.length} keys`,
    `a key to the screen at the start ${spread(keysAtStart)} of ${keysAtStart.length} keys`,
  ].join("; ");
  measured.push(said);
  console.log(said);
  at.holds(
    Math.max(...keysAtEnd, ...keysAtStart) < bounds.keyShows,
    "a key in the large note reaches the screen",
    said,
  );
}

async function nothingLost(at: Trial): Promise<void> {
  const to = await program(at.user);
  const reader = await programOf(at.user);
  const random = mulberry(Number(given.seed) + 17);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)] as T;
  const [paper, first, second, one, two] = Array.from({ length: 5 }, () => newId<RecordId>()) as [
    RecordId,
    RecordId,
    RecordId,
    RecordId,
    RecordId,
  ];
  await to.send(
    { type: "item.create", item: paper, values: { type: "book", title: "Paper of the notes" } },
    { type: "note.create", note: first, parent: paper, values: { text: "<p>first note</p>" } },
    { type: "note.create", note: second, parent: paper, values: { text: "<p>second note</p>" } },
    { type: "item.create", item: one, values: { type: "book", title: "Field one" } },
    { type: "item.create", item: two, values: { type: "book", title: "Field two" } },
  );
  const notes = [first, second];
  const fields = [one, two];
  const tabs: Tab[] = [];
  const online = at.devices.map(() => true);
  for (const device of at.devices) {
    tabs.push(await device.open(at.user));
  }
  const saw: { device: number; token: string }[] = [];
  const steps: string[] = [];
  let made = 0;
  const openNoteOf = async (tab: Tab, note: RecordId) => {
    await tab.locator(`tr[data-record="${paper}"]`).click();
    const back = tab.locator("#pane-back");
    if ((await back.count()) > 0) {
      await back.click();
    }
    await paneOf(tab).locator(`[data-child="${note}"]`).click();
    await editorOf(tab).waitFor();
  };
  for (let step = 0; step < 45; step += 1) {
    const device = Math.floor(random() * at.devices.length);
    const tab = tabs[device] as Tab;
    const roll = random();
    const token = `d${device}t${made}`;
    if (roll < 0.45) {
      made += 1;
      await openNoteOf(tab, pick(notes));
      const show = paneOf(tab).getByRole("button", { name: "Show the newer version" });
      if ((await show.count()) > 0 && random() < 0.5) {
        await show.click();
        await sleep(300);
      }
      await typeAtEnd(tab, ` ${token}`);
      if (random() < 0.2) {
        steps.push(`${device} types ${token} and is killed`);
        at.device(device).killBrowser();
        tabs[device] = await at.device(device).again();
        await at.device(device).connect(tabs[device] as Tab, online[device] === true);
        continue;
      }
      await saved(tab);
      saw.push({ device, token });
      steps.push(`${device} saves ${token} in a note`);
    } else if (roll < 0.7) {
      made += 1;
      const item = pick(fields);
      await tab.locator(`tr[data-record="${item}"]`).click();
      const field = paneOf(tab).getByLabel("Title", { exact: true });
      await field.waitFor();
      await until("the title of the item", async () =>
        (await field.inputValue()).startsWith("Field"),
      );
      const before = await waitingOf(tab);
      await field.fill(`${await field.inputValue()} ${token}`);
      await field.press("Tab");
      await until(
        "the list shows the stored title, or the title waits for a decision",
        async () =>
          (await tab.locator(`tr[data-record="${item}"]`).innerText()).includes(token) ||
          (await waitingOf(tab)) > before,
      );
      at.holds(
        await tab.evaluate(() => document.querySelector(".pane [aria-invalid=true]") === null),
        "the title is taken",
      );
      saw.push({ device, token });
      steps.push(`${device} saves ${token} in a field`);
    } else if (roll < 0.9) {
      online[device] = online[device] !== true;
      await at.device(device).connect(tab, online[device] === true);
      steps.push(`${device} is ${online[device] === true ? "online" : "offline"}`);
      await sleep(400);
    } else {
      steps.push(`${device} is killed`);
      at.device(device).killBrowser();
      tabs[device] = await at.device(device).again();
      await at.device(device).connect(tabs[device] as Tab, online[device] === true);
    }
  }
  for (const [device, tab] of tabs.entries()) {
    await at.device(device).connect(tab, true);
  }
  for (const tab of tabs) {
    await tab.getByText(/Nothing waits for the server/).waitFor({ timeout: limits.sync });
  }
  const texts = [
    (await textOf(reader, to.library, first)) ?? "",
    (await textOf(reader, to.library, second)) ?? "",
  ];
  for (const item of fields) {
    const title = `select value from cells where record_id = '${item}' and field = 'title'`;
    texts.push(await server.sql(title));
  }
  const atServer = texts.join("\n");
  const kept: string[] = [];
  for (const tab of tabs) {
    const decide = decideOf(tab);
    if ((await decide.count()) === 0) {
      kept.push("");
      continue;
    }
    await decide.click();
    await until("every change to decide", async () => {
      const many = await tab.locator(".decide-entry").count();
      return many > 0 && many === (await waitingOf(tab));
    });
    const mine = await tab
      .locator('.decide-entry [aria-label="Your version"], .decide-values dd:first-of-type')
      .allInnerTexts();
    kept.push(mine.join("\n"));
  }
  const lost = saw.filter(({ device, token }) => {
    const has = (text: string) => new RegExp(`${token}(?!\\d)`).test(text);
    return !has(atServer) && !has(kept[device] ?? "");
  });
  at.equal(lost, [], "each text that a user saw as saved is at the server or waits for a decision");
  at.holds(saw.length > 15, "the trial saved texts", saw.length);
  const waits = kept.filter((text) => text !== "").length;
  const said = `${browser}: seed ${given.seed}, ${saw.length} saved texts, ${lost.length} lost, ${waits} devices with changes to decide`;
  measured.push(said);
  console.log(said);
  if (lost.length > 0) {
    console.log(steps.join("\n"));
    console.log(JSON.stringify({ atServer, kept }, null, 1).slice(0, 6_000));
  }
}

const scenarios: Partial<Record<Name, (at: Trial) => Promise<void>>> = {
  "hostile notes": hostileNotes,
  "hostile text that is pasted": hostilePaste,
  "writing by keyboard alone": byKeyboard,
  "pasted text": pastedText,
  images,
  "a newer version": newer,
  "a note that goes away": away,
  "an address without its link": typedAddress,
  "an address beside another link": addressBesideLink,
  conflicts,
  "no text is lost": nothingLost,
  "a kill while typing": killed,
  "a large note": large,
  "a note without the right to files": withoutFiles,
  "the changes of an annotation": annotations,
  ...(given.pictures === undefined ? {} : { pictures }),
};

await stage.run(scenarios, (name) => new Trial(stage, name));
report(given, [stage], measured);
