import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { call } from "../src/api/call.ts";
import { type CommandId, limits as counts, type RecordId } from "../src/api/generated.ts";
import { line, pdf } from "../test/pdf.ts";
import type { Locator, Tab, Upload } from "./browser.ts";
import {
  bytesOn,
  choose,
  create as createBy,
  type ScreenDevice as Device,
  gridOf,
  groupIn,
  isOpen,
  lineOf,
  linesOf,
  mayHoldSaves,
  newId,
  onScreen,
  paneOf,
  programIn,
  type Sent,
  select,
  ScreenTrial as Trial,
  write,
} from "./devices.ts";
import { limits, until } from "./limits.ts";
import { buildClient } from "./site.ts";
import { askLibraries, logIn, options, report, Stage, say, synced, toLogin } from "./stage.ts";

declare global {
  interface Window {
    bytes?: string;
    held?: string[];
    keeps?: (name: string) => boolean;
    letGo?: (name: string) => void;
    letOne?: (names: readonly string[]) => void;
    lost?: string[];
    watched?: {
      readonly moved: Map<Element, string>;
      readonly from: number;
      looks: number;
      isOver: boolean;
    };
    ran?: string[];
    seen?: Set<string>;
    sendSaves?: () => void;
  }
}

const { values: given } = parseArgs({ options });

const names = [
  "the scope, online",
  "the scope, offline",
  "by keyboard alone",
  "the bar of the list",
  "hostile values",
  "the text of files",
  "a word of every part",
  "a library to read",
  "a library without files",
  "two people at one field",
  "the parts of an entry",
  "the keys of a field",
  "keys while a new item is made",
  "a long list",
  "a late deletion",
  "a deletion in parts",
  "a full item",
  "quick hands",
  "a narrow window",
  "the place in the address",
  "Back past a selection and a draft",
  "the place of each account",
  "a place after a sign-out",
  "a link to a group joined elsewhere",
  "a link to a collection made elsewhere",
  "what Back leaves to act on",
  "a click beside a menu",
  "a double click on an entry",
  "a late answer after a double click",
  "a text that comes after a double click",
  "a click after a key that waits",
  "a key that waits for its row",
  "a row that moves while its file waits",
  "a click after a save that waits",
  "a click after the sidebar waits",
  "a press while the page changes",
  "a text that is not saved",
  "a text in a tab that slept through a sign-out",
  "a name that is typed beside a late answer",
  "a note whose save has no answer",
  "a paragraph that comes back beside another",
  "a paragraph in a note with other parts",
  "typing while another tab signs out",
  "a file in the reader",
  "a tag that is renamed",
  "a new name that is not taken",
  "a change of place",
  "delete in a collection",
  "a tag for several entries",
  "the list after a click",
  "a question that waits",
  "a row that leaves a selection",
  "a question whose collection is hidden",
  "a tag that is typed during its save",
  "a deletion that reads once",
  "a tag that reads once",
  "a filing that is refused",
  "the one picked row that is left",
  "a duplicate of an item",
  "a copy without the box",
  "a copy of the rows that the list shows",
  "a menu and a copy that wait for the list",

  "parts that were never opened",
  "files that a device does not keep",
  "added files on a full disk",
  "keys while a part loads",
  "a part that does not load",
  "a part of an older build",
  "parts without the box",
  "pictures",
] as const;
type Name = (typeof names)[number];
const stage = await Stage.open(given, { name: "library", names, sites: 2, isOpen });
const { server, programOf } = stage;
const program = programIn.bind(null, stage);
const group = groupIn.bind(null, stage);

const treeOf = (tab: Tab) => tab.getByRole("tree", { name: "Collections" });
const shelfOf = (tab: Tab, name: string) =>
  treeOf(tab).getByRole("treeitem", { name, exact: true });
const quiet = (tab: Tab) =>
  tab
    .getByText(/^(Nothing waits for the server|Offline)/)
    .first()
    .waitFor();
const push = async (tab: Tab, button: Locator) => {
  await quiet(tab);
  await button.click();
};
const press = (tab: Tab, name: string | RegExp) =>
  push(tab, tab.getByRole("button", { name, exact: true }));
const titlesOf = (tab: Tab) => tab.locator("tr[data-record] .line-title bdi").allInnerTexts();

const mayClose = (tab: Tab) =>
  tab.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

const calm = (tab: Tab) => tab.locator('[role=grid][aria-busy="false"]').waitFor();

async function shows(tab: Tab, ...titles: string[]): Promise<void> {
  let found: string[] = [];
  await until(`the list ${JSON.stringify(titles)}`, async () => {
    await calm(tab);
    found = await titlesOf(tab);
    return JSON.stringify(found) === JSON.stringify(titles);
  }).catch((failure) => {
    throw new Error(`${failure.message}, but ${JSON.stringify(found)}`, { cause: failure });
  });
}

const headOf = (user: string) =>
  server.sql(
    `select l.head from library l join personal_libraries p on p.library_id = l.id
     join users u on u.id = p.user_id where u.username = '${user}'`,
  );

async function told(user: string, from: Tab, to: Tab, change: () => Promise<void>): Promise<void> {
  const before = await headOf(user);
  await change();
  await until("the change at the server", async () => (await headOf(user)) !== before, "sync");
  await synced(from);
  await askLibraries(to);
}

const create = (tab: Tab, type: string, title: string) => createBy(tab, type, title, press);

const unprotected = "The browser may delete the copy on this device";

const selectedOf = (tab: Tab) =>
  tab.locator('tr[aria-selected="true"] .line-title bdi').allInnerTexts();
const searchOf = (tab: Tab) => tab.getByLabel("Search all fields, tags, notes and file names");
const undecided = (tab: Tab) => tab.getByRole("button", { name: /^Changes to decide/ }).count();

const paper = (name: string, words: string): Upload => ({
  name,
  mimeType: "application/pdf",
  buffer: Buffer.from(pdf([line(words)])),
});

const words = {
  subject: ["Adaptive", "Early", "Urban", "Coastal", "Robust", "Microbial", "Neural", "Spatial"],
  thing: ["signal networks", "river deltas", "protein models", "memory theory", "soil patterns"],
  place: ["in cold climates", "under pressure", "across two cohorts", "from sparse data"],
  family: ["Lindqvist", "Okafor", "Marchetti", "Tanaka", "Haugen", "Bianchi", "Novák", "Reyes"],
  given: ["Ada", "Jonas", "Mei", "Tomás", "Ingrid", "Samuel"],
  journal: ["Journal of Examples", "Annals of Made-up Science", "Letters on Samples"],
};

function library(count: number): Sent[] {
  let state = 7;
  const next = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const pick = <T>(from: readonly T[]) => from[next(from.length)] as T;
  const shelves = ["Methods", "Rivers and coasts", "To read", "Thesis"].map((name) => ({
    name,
    id: newId<RecordId>(),
  }));
  const inner = newId<RecordId>();
  const tags = ["to read", "method", "field work", "review", "한국어", "statistics"];
  const colours = ["#d92d20", "#2563eb", "#16a34a"] as const;
  const sent: Sent[] = [
    ...shelves.map(
      ({ name, id }): Sent => ({
        type: "collection.create",
        collection: id,
        parent: null,
        values: { name },
      }),
    ),
    {
      type: "collection.create",
      collection: inner,
      parent: shelves[0]?.id ?? null,
      values: { name: "Sampling" },
    },
    ...colours.map(
      (color, at): Sent => ({ type: "tag.color", tag: tags[at] as string, color, base: null }),
    ),
  ];
  for (let n = 0; n < count; n += 1) {
    const item = newId<RecordId>();
    const type = pick(["article", "article", "article", "book", "thesis", "report"] as const);
    const creators = Array.from({ length: 1 + next(4) }, () => ({
      role: "author" as const,
      family: pick(words.family),
      given: pick(words.given),
    }));
    sent.push({
      type: "item.create",
      item,
      values: {
        type,
        creators,
        title: `${pick(words.subject)} ${pick(words.thing)} ${pick(words.place)}`,
        date: String(1985 + next(40)),
        ...(type === "article" && {
          publication: pick(words.journal),
          volume: String(1 + next(60)),
          issue: String(1 + next(6)),
          pages: `${100 + next(50)}-${160 + next(50)}`,
          DOI: `10.5555/example.${1000 + n}`,
        }),
        url: `https://example.org/${n}`,
        abstract: "A made-up abstract that says what was measured and what limits the result.",
      },
    });
    for (const tag of new Set([pick(tags), pick(tags)])) {
      sent.push({ type: "item.tag", item, tag, present: true, base: null });
    }
    if (next(4) > 0) {
      const collection = pick(shelves).id;
      sent.push({ type: "item.collect", item, collection, present: true, base: null });
    }
    if (next(3) === 0) {
      sent.push({
        type: "attachment.create",
        attachment: newId<RecordId>(),
        parent: item,
        values: { title: "The page of the publisher", url: `https://example.org/${n}` },
      });
    }
  }
  return sent;
}

async function pictures(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  await send(...library(60));
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await at.picture(tab, "1-library");
  const first = (await titlesOf(tab))[3] ?? "";
  await select(tab, first);
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("A paper of a long name for its file.pdf", "The word is river")]);
  await paneOf(tab)
    .getByRole("button", { name: /^Download/ })
    .waitFor();
  await at.picture(tab, "2-item");
  await tab.getByLabel("Add a tag").focus();
  await at.picture(tab, "3-end-of-an-item");
  await press(tab, "Add to collection");
  await at.picture(tab, "4-choose-a-collection");
  await tab.keyboard.press("Escape");
  await write(tab, "Institution", "The institute of rivers");
  await paneOf(tab).getByLabel("Type").selectOption("patent");
  await tab.getByRole("dialog").waitFor();
  await at.picture(tab, "5-change-of-the-type");
  await press(tab, "Cancel");
  await press(tab, "Move to the trash");
  await press(tab, "Trash");
  await lineOf(tab, first).click();
  await at.picture(tab, "6-trash");
  await press(tab, "Delete permanently");
  await tab.getByRole("dialog").getByText("2 files or links").waitFor();
  await at.picture(tab, "7-permanent-deletion");
  await press(tab, "Cancel");
  await press(tab, "All entries");
  await press(tab, "New item or file");
  if (given.pictures !== undefined) {
    await tab.screenshot({ path: join(given.pictures, `8-menu-${stage.browser.name}.png`) });
  }
}

const windows = [480, 721, 800, 1280] as const;
const LEAST = 720;
const MARGIN = 48;
const FLOOR = 160;
const SCROLLBAR = ".content { scrollbar-width: none; border-right: 17px solid transparent; }";
const stops = "button, input, select, textarea, a[href], [role=treeitem], tr[data-record], h1, h2";

async function shot(tab: Tab, name: string): Promise<void> {
  if (given.pictures === undefined) {
    return;
  }
  mkdirSync(given.pictures, { recursive: true });
  const size = await tab.evaluate(() =>
    innerHeight === 800 ? `${innerWidth}` : `${innerWidth}x${innerHeight}`,
  );
  for (const colorScheme of ["light", "dark"] as const) {
    await tab.emulateMedia({ colorScheme });
    await sleep(300);
    const file = `narrow-${size}-${name}-${colorScheme}-${stage.browser.name}.png`;
    await tab.screenshot({ path: join(given.pictures, file) });
  }
  await tab.emulateMedia({ colorScheme: "light" });
}

const watchPlaces = (tab: Tab, absent: string) =>
  tab.evaluate(
    ([stops, absent]) => {
      const placeOf = (one: Element) => {
        const { left, top } = one.getBoundingClientRect();
        return `${Math.round(left)},${Math.round(top)}`;
      };
      const places = new Map(
        [...document.querySelectorAll(stops)]
          .filter((one) => one.checkVisibility())
          .map((one) => [one, placeOf(one)]),
      );
      const watched = {
        moved: new Map<Element, string>(),
        from: performance.now(),
        looks: 0,
        isOver: false,
      };
      const parts = new Map(
        [...places.keys()].map((one) => [one, one.closest("dialog") === null ? "page" : "dialog"]),
      );
      const look = () => {
        watched.looks += 1;
        const others = new Set(
          [...document.querySelectorAll(stops)]
            .filter((one) => !places.has(one) && one.checkVisibility())
            .map((one) => `${one.tagName} ${placeOf(one)}`),
        );
        for (const [one, was] of places) {
          const now = one.isConnected
            ? placeOf(one)
            : others.has(`${one.tagName} ${was}`)
              ? was
              : "no element of its kind in its place";
          if (now !== was && !watched.moved.has(one)) {
            const name = one.getAttribute("aria-label") ?? one.textContent ?? "";
            const after = Math.round(performance.now() - watched.from);
            watched.moved.set(
              one,
              `${parts.get(one)} ${one.tagName} ${name.slice(0, 30)}: ${was} to ${now} after ${after} ms`,
            );
          }
        }
        if (!watched.isOver) {
          requestAnimationFrame(look);
        }
      };
      requestAnimationFrame(look);
      Object.assign(window, { watched });
      return document.querySelector(absent) === null;
    },
    [stops, absent] as const,
  );

const looksOf = (tab: Tab) => tab.evaluate(() => window.watched?.looks ?? 0);

const movedOf = (tab: Tab) =>
  tab.evaluate(() => {
    const { watched } = window;
    if (watched === undefined) {
      return ["nothing was watched"];
    }
    watched.isOver = true;
    return [...watched.moved.values()];
  });

const inWindow = (shown: Locator) =>
  shown.evaluate((element) => {
    const { width, top, left, bottom, right } = element.getBoundingClientRect();
    return (
      width > 0 && top >= 0 && left >= 0 && bottom <= innerHeight + 1 && right <= innerWidth + 1
    );
  });

const roomBelow = (shown: Locator) =>
  shown.evaluate((element) => {
    const { width, top, bottom } = element.getBoundingClientRect();
    return width > 0 && top >= 0 ? Math.floor(innerHeight - bottom) : -1;
  });

const isCutWithoutTitle = (shown: Locator, whole: string) =>
  shown.evaluate((element, whole) => {
    const said = element.closest("[title]")?.getAttribute("title") ?? "";
    return element.scrollWidth > element.clientWidth && said !== whole;
  }, whole);

const endOfEntryIsInView = (tab: Tab) =>
  tab.evaluate(() => {
    const pane = document.querySelector(".pane");
    const last = [...(pane?.querySelectorAll("button, input, select, textarea") ?? [])]
      .filter((one) => one.checkVisibility() && one.getBoundingClientRect().width > 0)
      .at(-1);
    if (pane === null || last === undefined) {
      return false;
    }
    const [within, end] = [pane.getBoundingClientRect(), last.getBoundingClientRect()];
    return end.top >= Math.max(within.top, 0) && end.bottom <= Math.min(within.bottom, innerHeight);
  });

const layoutOf = (tab: Tab) =>
  tab.evaluate(() => {
    const boxOf = (selector: string) =>
      document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect();
    const isOver = (one: string, other: string) => {
      const [a, b] = [boxOf(one), boxOf(other)];
      return (
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
      );
    };
    const parts =
      document.querySelector(".reader") === null
        ? [".sidebar", ".library-list", ".pane"]
        : [".reader-bar", ".pages", ".reader-list"];
    const names = [...document.querySelectorAll<HTMLInputElement>(".creator input")];
    const isAway = (one: string) => {
      const { width, height, top, left, bottom, right } = boxOf(one);
      const isShown =
        document.querySelector(one)?.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        }) === true;
      const isInside =
        top >= 0 && left >= 0 && bottom <= innerHeight + 1 && right <= innerWidth + 1;
      return !isShown || width < 1 || height < 1 || !isInside;
    };
    return {
      away: parts.filter(isAway),
      title: Math.round((100 * boxOf("th.line-title").width) / boxOf("[role=grid]").width),
      over: parts.flatMap((one, n) =>
        parts
          .slice(n + 1)
          .filter((other) => isOver(one, other))
          .map((other) => `${one} over ${other}`),
      ),
      wide: [
        ...document.querySelectorAll<HTMLElement>(
          "html, body, .frame, .sidebar, .pane, .library, .grid, .toolbar, .dialog, .menu, .reader-bar",
        ),
      ]
        .filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth + 1)
        .map(({ className }) => className),
      cut: names
        .filter(
          ({ value, scrollWidth, clientWidth }) => value.length < 13 && scrollWidth > clientWidth,
        )
        .map(({ value }) => value),
      unmarked: names.filter((name) => getComputedStyle(name).textOverflow !== "ellipsis").length,
    };
  });

const listInReach = (tab: Tab) =>
  tab.evaluate(() => {
    const grid = document.querySelector("[role=grid]")?.getBoundingClientRect();
    const head = document.querySelector("[role=grid] thead")?.getBoundingClientRect();
    if (grid === undefined || head === undefined) {
      return { head: false, rows: [] };
    }
    const end = Math.min(grid.bottom, innerHeight) + 1;
    const rows = [...document.querySelectorAll("tr[data-record]")].flatMap((row) => {
      const { top, bottom, left, right } = row.getBoundingClientRect();
      const [x, y] = [(left + right) / 2, (top + bottom) / 2];
      const hit = document.elementFromPoint(x, y);
      const isWhole = top >= Math.max(head.bottom, 0) - 1 && bottom <= end;
      const title = row.querySelector(".line-title bdi")?.textContent ?? "";
      return isWhole && hit !== null && row.contains(hit) ? [{ title, x, y }] : [];
    });
    return { head: head.top >= Math.max(grid.top, 0) - 1 && head.bottom <= end, rows };
  });

const controlsOf = (tab: Tab) =>
  tab.evaluate(() =>
    [...document.querySelectorAll("button, input, select, textarea, a[href]")]
      .filter(
        (one) =>
          one.closest("tr[data-record]") === null &&
          one.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      )
      .map((one) => {
        const labels = "labels" in one ? [...(one.labels as NodeListOf<HTMLLabelElement>)] : [];
        const label = labels.map(({ textContent }) => textContent).join(" ");
        return `${one.tagName} ${one.getAttribute("aria-label") ?? (label || one.textContent)}`;
      })
      .toSorted(),
  );

const outOfReach = (tab: Tab) =>
  tab.evaluate((stops) => {
    const isHeld = (way: string) => way === "hidden" || way === "clip";
    const isCut = (one: Element) => {
      for (let around = one.parentElement; around !== null; around = around.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(around);
        if (
          (isHeld(overflowY) && around.scrollTop !== 0) ||
          (isHeld(overflowX) && around.scrollLeft !== 0)
        ) {
          around.scrollTo(0, 0);
          return true;
        }
      }
      return false;
    };
    return [...document.querySelectorAll(stops)]
      .filter((one) => one.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
      .filter((one) => {
        one.scrollIntoView({ block: "end", inline: "nearest" });
        const { left, right, top, bottom } = one.getBoundingClientRect();
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return isCut(one) || hit === null || !one.contains(hit);
      })
      .map((one) => {
        const name = one.getAttribute("aria-label") ?? one.textContent ?? "";
        return `${one.tagName} ${name.slice(0, 30)}`;
      });
  }, stops);

async function narrowWindow(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [shelf, item] = [newId<RecordId>(), newId<RecordId>()];
  const long = "A shelf for the rivers and coasts of the northern provinces, second series";
  const title = `A book of the rivers and coasts of the northern provinces, second series`;
  const alike = ["X", "Y"].map((end) => ({
    name: `${"a".repeat(500)}\u202e${end}`,
    tag: `${"b".repeat(200)}${end}`,
    drawn: "a".repeat(500),
    whole: `${"a".repeat(500)}${end}`,
  }));
  const tagged = newId<RecordId>();
  const papers = Array.from({ length: 30 }, (_, n) => ({
    item: newId<RecordId>(),
    attachment: newId<RecordId>(),
    title: `A paper about the estuary, number ${n + 1}`,
  }));
  const lastPaper = "A paper about the estuary, number 9";
  const wide = Array.from({ length: 8 }, () => "W".repeat(28)).join(" ");
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  await (await program(owner, "group")).send(
    { type: "collection.create", collection: newId(), parent: null, values: { name: wide } },
    ...papers.flatMap(({ item, attachment, title }): Sent[] => [
      { type: "item.create", item, values: { type: "article", title } },
      {
        type: "attachment.create",
        attachment,
        parent: item,
        values: { title: "The page of the publisher", url: "https://example.org/paper" },
      },
    ]),
  );
  await send(
    ...library(60),
    { type: "collection.create", collection: shelf, parent: null, values: { name: long } },
    {
      type: "item.create",
      item: tagged,
      values: { type: "book", title: "Two tags that are alike" },
    },
    ...alike.flatMap(({ name, tag }): Sent[] => [
      { type: "collection.create", collection: newId(), parent: null, values: { name } },
      { type: "item.tag", item: tagged, tag, present: true, base: null },
    ]),
    {
      type: "item.create",
      item,
      values: {
        type: "book",
        title,
        date: "1999",
        creators: [
          { role: "author", family: "Quillfeather", given: "Rosalind" },
          { role: "editor", family: "Fennimark", given: "Bartholomew" },
          {
            role: "author",
            name: "The society for the rivers and coasts of the northern provinces",
          },
        ],
      },
    },
    { type: "item.collect", item, collection: shelf, present: true, base: null },
  );
  const device = at.device(0);
  await device.launch();
  const tab = await device.newTab();
  await toLogin(tab);
  for (const width of windows) {
    await tab.setViewportSize({ width, height: 800 });
    const fits = await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    at.equal(fits, true, `the sign-in fits a window of ${width}`);
    await shot(tab, "0-sign-in");
  }
  await logIn(tab, at.user);
  await isOpen(tab);
  await synced(tab);
  await select(tab, title);
  const pane = paneOf(tab);
  const marked = `.sidebar [title="${unprotected}"]`;
  const mark = tab.locator(marked);
  const setting = tab.getByRole("dialog", { name: "This device" });
  await pane
    .locator("input[type=file]")
    .setInputFiles([paper("Rivers.pdf", "The word is estuary")]);
  await pane.getByRole("button", { name: "Download Rivers.pdf" }).waitFor();
  await synced(tab);

  const said = await tab.evaluate(() =>
    [...document.querySelectorAll(".sidebar .side-name")]
      .filter(({ textContent }) => /^(a{500}|b{200})/.test(textContent ?? ""))
      .map((name) => name.closest("[title]")?.getAttribute("title") ?? ""),
  );
  const wanted = [...alike.map(({ whole }) => whole), ...alike.map(({ tag }) => tag)];
  at.holds(
    JSON.stringify(said.toSorted()) === JSON.stringify(wanted.toSorted()),
    "the pointer shows the whole name of two collections and two tags that begin alike",
    said.map((name) => `${name.length} letters that end with ${name.slice(-3)}`),
  );
  const actions = await tab.evaluate(() =>
    [...document.querySelectorAll(".sidebar .tag-row")]
      .filter(({ textContent }) => /^b{200}/.test(textContent ?? ""))
      .map((row) => row.querySelector(".side-more")?.getAttribute("title") ?? ""),
  );
  at.holds(
    JSON.stringify(actions.toSorted()) ===
      JSON.stringify(alike.map(({ tag }) => `Actions for ${tag}`).toSorted()),
    "the pointer shows the whole name on the action buttons of two tags that begin alike",
    actions.map((name) => `${name.length} letters that end with ${name.slice(-3)}`),
  );
  for (const [n, { drawn, whole }] of alike.entries()) {
    await shelfOf(tab, drawn).nth(n).click();
    await at.becomes(
      () => tab.locator(".toolbar h2").getAttribute("title"),
      (title) => title === whole,
      `the pointer shows the whole name above the list, for the collection that ends with ${whole.slice(-1)}`,
      "look",
    );
  }
  await press(tab, "All entries");
  await searchOf(tab).fill("abc\u202edef");
  await press(tab, "Search in files");
  await at.becomes(
    () => tab.locator(".toolbar h2").getAttribute("title"),
    (title) => title === "0 entries with “abcdef” in a file",
    "the pointer shows the words of a search in files without the character that turns the direction",
    "look",
  );
  await press(tab, "Back to the list");
  await searchOf(tab).fill("");

  for (const width of windows) {
    const about = `in a window of ${width}`;
    await tab.setViewportSize({ width, height: 800 });
    await until(`a start that the mark for the copy has not reached, ${about}`, async () => {
      await tab.reload();
      await isOpen(tab);
      await synced(tab);
      await calm(tab);
      await lineOf(tab, title).waitFor();
      await tab.locator(".not-offline").waitFor({ state: "detached" });
      await shot(tab, "1-start");
      await press(tab, "This device");
      await setting.waitFor();
      return watchPlaces(tab, marked);
    });
    await shot(tab, "1a-device-before-the-mark");
    await at.becomes(
      () => onScreen(mark),
      (is) => is,
      `the side marks the device whose copy the browser may delete, ${about}`,
      "look",
    );
    const looks = await looksOf(tab);
    await until(
      "three looks at the places after the mark",
      async () => (await looksOf(tab)) >= looks + 3,
    );
    const moved = await movedOf(tab);
    at.equal(
      moved.filter((one) => !one.startsWith("dialog ")),
      [],
      `nothing moves when the mark for the copy is due, ${about}`,
    );
    at.equal(
      moved.filter((one) => one.startsWith("dialog ")),
      [],
      `no control of the open dialog of the device moves when the mark for the copy is due, ${about}`,
    );
    await shot(tab, "1b-device-after-the-mark");
    await tab.keyboard.press("Escape");
    await setting.waitFor({ state: "hidden" });
    await shot(tab, "2-notice");

    await lineOf(tab, title).click();
    await at.becomes(
      () => inWindow(pane.getByLabel("Title", { exact: true }).first()).catch(() => false),
      (is) => is,
      `the entry of a clicked row is in the window, ${about}`,
      "look",
    );
    at.equal(
      await inWindow(lineOf(tab, title)),
      true,
      `the clicked row stays in the window, ${about}`,
    );
    await select(tab, title);
    const { title: share, away, ...seen } = await layoutOf(tab);
    at.holds(share >= 40, `the title has at least 40% of the list, ${about}`, share);
    at.equal(away, [], `the sidebar, the list and the entry are in the window, ${about}`);
    at.equal(
      seen,
      { over: [], wide: [], cut: [], unmarked: 0 },
      `no part covers another, none is too wide and no name is cut, ${about}`,
    );
    await shot(tab, "3-entry");

    await pane.getByRole("button", { name: "Actions for creator 1" }).click();
    at.equal(
      await inWindow(tab.getByRole("menu")),
      true,
      `a menu at the edge is in the window, ${about}`,
    );
    await shot(tab, "4-menu");
    await tab.keyboard.press("Escape");
    await press(tab, "Add to collection");
    at.equal(await inWindow(tab.getByRole("dialog")), true, `a dialog is in the window, ${about}`);
    at.equal((await layoutOf(tab)).wide, [], `a dialog is not too wide, ${about}`);
    await shot(tab, "5-dialog");
    await tab.keyboard.press("Escape");

    await press(tab, "This device");
    await at.becomes(
      () => setting.getByText(unprotected).count(),
      (count) => count === 1,
      `the dialog of the device says that the browser may delete the copy, ${about}`,
      "look",
    );
    await shot(tab, "6-device");
    await tab.keyboard.press("Escape");

    await shelfOf(tab, long).click();
    await lineOf(tab, title).waitFor();
    at.equal(
      [
        await isCutWithoutTitle(shelfOf(tab, long).locator(".side-name"), long),
        await isCutWithoutTitle(tab.locator(".toolbar h2"), long),
      ],
      [false, false],
      `a long name of a collection can be read, ${about}`,
    );
    await shot(tab, "7-collection");

    await select(tab, title);
    await pane.getByRole("button", { name: "Open Rivers.pdf" }).click();
    await read(tab, 0);
    const reader = await layoutOf(tab);
    at.equal(
      reader.away,
      [],
      `the bar, the page and the list of annotations are in the window, ${about}`,
    );
    at.equal(
      [reader.over, reader.wide],
      [[], []],
      `the list of annotations leaves the page free and the bar fits, ${about}`,
    );
    const tools = tab.locator(".reader-bar button");
    const outside: boolean[] = [];
    for (let n = 0; n < (await tools.count()); n += 1) {
      outside.push(!(await inWindow(tools.nth(n))));
    }
    at.equal(
      outside.filter((is) => is).length,
      0,
      `each tool of the reader is in the window, ${about}`,
    );
    await shot(tab, "8-reader");
    const low = `in a window of ${width} by ${FLOOR}`;
    await tab.setViewportSize({ width, height: FLOOR });
    await tab.keyboard.press("Control+f");
    await tab.getByRole("searchbox", { name: "Search in this file" }).fill("estuary");
    await tab.locator(".hit-active").waitFor({ state: "attached" });
    const lines = await tab.locator(".pages").evaluate((pages) => pages.clientHeight);
    at.holds(
      lines >= 48,
      `with the search and the annotations open the pages keep the height of two lines, ${low}`,
      lines,
    );
    const list = await tab.locator(".reader-list").evaluate((list) => ({
      shown: list.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      high: Math.floor(list.getBoundingClientRect().height),
    }));
    at.holds(
      list.shown && list.high >= 32,
      `with the search open the list of the annotations is shown and keeps 32 pixels, ${low}`,
      list,
    );
    const top = await tab.locator(".reader-bar").evaluate((bar) => {
      const { left, right, top } = bar.getBoundingClientRect();
      return { x: (left + right) / 2, y: top + 10 };
    });
    await tab.mouse.move(top.x, top.y);
    await at.becomes(
      async () => {
        const is = await tab.locator(".hit-active").evaluate((hit) => {
          const { top, bottom, height } = hit.getBoundingClientRect();
          const pages = document.querySelector(".pages")?.getBoundingClientRect() ?? new DOMRect();
          return (
            height > 0 &&
            top >= Math.max(pages.top, 0) - 1 &&
            bottom <= Math.min(pages.bottom, innerHeight) + 1
          );
        });
        if (!is) {
          await tab.mouse.wheel(0, 40);
        }
        return is;
      },
      (is) => is,
      `the wheel brings the match of a search in the file into the window, ${low}`,
      "look",
    );
    await shot(tab, "8b-reader-search");
    const contents = tab.getByRole("button", { name: "Contents and pages" });
    await contents.click();
    const pages = tab.getByRole("button", { name: "Pages", exact: true });
    await until(
      "the tab of the pages",
      async () => (await pages.getAttribute("aria-pressed")) === "true",
    );
    await tab.getByRole("button", { name: "Contents", exact: true }).click();
    const side = tab.locator(".reader-side");
    const none = side.getByText("This file has no table of contents.");
    await none.waitFor();
    const middle = await side.evaluate((side) => {
      const { left, right, top, bottom } = side.getBoundingClientRect();
      return { x: (left + right) / 2, y: (Math.max(top, 0) + Math.min(bottom, innerHeight)) / 2 };
    });
    await tab.mouse.move(middle.x, middle.y);
    await at.becomes(
      async () => {
        const is = await none.evaluate((said) => {
          const range = document.createRange();
          range.selectNodeContents(said);
          const end = [...range.getClientRects()].at(-1);
          if (end === undefined || end.height === 0) {
            return false;
          }
          for (let around: Element | null = said; around !== null; around = around.parentElement) {
            const { top, bottom } = around.getBoundingClientRect();
            const isClipped = getComputedStyle(around).overflowY !== "visible";
            if (isClipped && (end.top < top - 1 || end.bottom > bottom + 1)) {
              return false;
            }
          }
          const hit = document.elementFromPoint(
            end.left + end.width / 2,
            (end.top + end.bottom) / 2,
          );
          return (
            end.top >= -1 && end.bottom <= innerHeight + 1 && hit !== null && said.contains(hit)
          );
        });
        if (!is) {
          await tab.mouse.wheel(0, 40);
        }
        return is;
      },
      (is) => is,
      `with the search open the wheel over the contents brings the last line of their message into the window, ${low}`,
      "look",
    );
    await shot(tab, "8c-reader-contents");
    await contents.click();
    await tab.keyboard.press("Escape");
    await tab.setViewportSize({ width, height: 800 });
    await tab.getByRole("button", { name: "Close the file" }).click();
    await tab.getByRole("dialog", { name: "Rivers.pdf" }).waitFor({ state: "hidden" });
    await press(tab, "All entries");
  }

  const fullOf = (width: number, height: number) =>
    `offline after a search in files with more results in a group, in a window of ${width} by ${height}`;
  const fillAbove = async (width: number, height: number) => {
    await tab.setViewportSize({ width, height });
    await tab.evaluate(() => document.querySelector(".content")?.scrollTo(0, 0));
    await searchOf(tab).fill("estuary");
    device.way.edits = {
      what: /\/search\?/,
      edit: (answer) =>
        JSON.stringify({
          ...JSON.parse(answer),
          attachments: papers.map(({ attachment }) => attachment),
          more: true,
        }),
    };
    await press(tab, "Search in files");
    await tab.getByText("More files match than the server names. Add a word.").waitFor();
    device.way.edits = null;
    await device.connect(tab, false);
    await tab.getByText("You are offline").waitFor();
    await tab.locator('[role=grid][aria-busy="false"]').waitFor({ state: "attached" });
    await mark.waitFor();
    await until("no entry beside the results of a new search", async () => {
      return (await pane.getByLabel("Type", { exact: true }).count()) === 0;
    });
  };
  const clearAbove = async () => {
    await device.connect(tab, true);
    await tab.getByText("You are offline").waitFor({ state: "detached" });
    await press(tab, "Back to the list");
    await searchOf(tab).fill("");
  };
  const firstType = () => pane.getByLabel("Type", { exact: true }).first();
  const firstField = () => inWindow(firstType()).catch(() => false);
  const roomOf = () => roomBelow(firstType()).catch(() => -1);
  const shown = new Map<string, string[]>();
  const reachOf = async (about: string) => {
    await pane.locator(".child-file a").waitFor({ state: "attached" });
    shown.set(about, await controlsOf(tab));
    at.equal(
      await outOfReach(tab),
      [],
      `scrolling brings each control to where a click reaches it, ${about}`,
    );
  };

  await tab.evaluate((rule) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rule);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, SCROLLBAR);
  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await lineOf(tab, lastPaper).waitFor({ state: "attached" });
  for (const width of windows) {
    const about = fullOf(width, LEAST);
    await fillAbove(width, LEAST);
    const { head, rows } = await listInReach(tab);
    at.holds(
      head && rows.length > 0,
      `the list keeps its head and a whole row that a click reaches, ${about}`,
      { head, rows: rows.length },
    );
    const over = await tab.evaluate(() => {
      const ends = [".library-list", ".library-list > *"].map((parts) =>
        Math.max(
          ...[...document.querySelectorAll(parts)].map((one) => one.getBoundingClientRect().bottom),
        ),
      );
      return Math.round((ends[1] ?? 0) - (ends[0] ?? 0));
    });
    at.holds(over <= 1, `no part of the list runs over its lower edge, ${about}`, over);
    await shot(tab, "9-full-1-start");
    const [first] = rows;
    if (first !== undefined) {
      await tab.mouse.click(first.x, first.y);
      await at.becomes(
        roomOf,
        (room) => room >= MARGIN,
        `the first field of the entry ends at least ${MARGIN} pixels above the lower edge after one click on a result, ${about}`,
        "look",
      );
      await shot(tab, "9-full-2-entry");
      if (width === windows[0]) {
        const titleOf = () => pane.getByLabel("Title", { exact: true }).first().inputValue();
        const added = await titleOf();
        await press(tab, "Add to collection");
        await tab.getByRole("dialog").getByRole("option").first().click();
        await press(tab, "Add");
        const told = tab.locator(".status [role=status]");
        await told.getByText("1 item added to").waitFor();
        await tab.evaluate(() => {
          document.querySelector(".content")?.scrollTo(0, 0);
          document.querySelector(".grid")?.scrollTo(0, 0);
        });
        const { x, y, height, second } = await tab.evaluate(() => {
          const [one, two] = document.querySelectorAll("tr[data-record]");
          const { left, right, top, bottom } = one?.getBoundingClientRect() ?? new DOMRect();
          const second = two?.querySelector(".line-title bdi")?.textContent ?? "";
          return { x: (left + right) / 2, y: (top + bottom) / 2, height: bottom - top, second };
        });
        await tab.mouse.move(x, y);
        await tab.mouse.wheel(0, height);
        await until("the second result under the pointer", () =>
          tab.evaluate(
            ([x, y, second]) =>
              document
                .elementFromPoint(x, y)
                ?.closest("tr[data-record]")
                ?.querySelector(".line-title bdi")?.textContent === second,
            [x, y, second] as const,
          ),
        );
        await tab.mouse.click(x, y);
        await at.becomes(
          titleOf,
          (shown) => shown === second && shown !== added,
          `a click on the next result while the confirmation is there opens it, ${about}`,
          "look",
        );
        at.equal(
          {
            room: (await roomOf()) >= MARGIN,
            ...(await told.evaluate((element) => {
              const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              const tops = new Set<number>();
              for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
                const range = document.createRange();
                range.selectNodeContents(text);
                for (const { top } of range.getClientRects()) {
                  tops.add(Math.round(top));
                }
              }
              return {
                lines: tops.size,
                title: element.querySelector("[title]")?.getAttribute("title") ?? "",
              };
            })),
          },
          { room: true, lines: 1, title: `1 item added to ${wide}` },
          `a click beside the confirmation of a collection with a long name leaves ${MARGIN} pixels below the first field of the entry, and the confirmation is one line with the whole name in its title, ${about}`,
        );
        await shot(tab, "9-full-2b-confirmation");
        await tab.keyboard.press("ArrowUp");
        await until("the first result again", async () => (await titleOf()) === added);
        const remove = pane.getByRole("button", { name: `Remove from the collection ${wide}` });
        await remove.click();
        await remove.waitFor({ state: "detached" });
        await tab.evaluate(() => document.querySelector(".content")?.scrollTo(0, 0));
        await tab.mouse.move(x, y);
      }
      await at.becomes(
        async () => {
          await tab.mouse.wheel(0, 280);
          const last = (await listInReach(tab)).rows.find(({ title }) => title === lastPaper);
          if (last !== undefined) {
            await tab.mouse.click(last.x, last.y);
          }
          return pane.getByLabel("Title", { exact: true }).first().inputValue();
        },
        (shown) => shown === lastPaper,
        `the wheel over the list reaches the last result, and a click opens it, ${about}`,
        "look",
      );
      await shot(tab, "9-full-3-last-result");
    }
    await reachOf(about);
    await clearAbove();
  }

  for (const width of windows) {
    const about = fullOf(width, FLOOR);
    await fillAbove(width, FLOOR);
    await shot(tab, "9-full-1-start");
    const { x, y } = await tab.evaluate(() => {
      const { top, left, right } =
        document.querySelector(".content")?.getBoundingClientRect() ?? new DOMRect();
      return { x: (left + right) / 2, y: top + 15 };
    });
    await tab.mouse.move(x, y);
    await at.becomes(
      async () => {
        const { head, rows } = await listInReach(tab);
        if (head && rows[0] !== undefined) {
          await tab.mouse.click(rows[0].x, rows[0].y);
          return true;
        }
        await tab.mouse.wheel(0, 60);
        return false;
      },
      (is) => is,
      `the wheel brings the head of the list and a whole row to where a click reaches it, ${about}`,
      "look",
    );
    await shot(tab, "9-full-2-row");
    await tab.mouse.move(x, y);
    await at.becomes(
      async () => {
        const is = await firstField();
        if (!is) {
          const isAbove = await pane
            .getByLabel("Type", { exact: true })
            .first()
            .evaluate((field) => field.getBoundingClientRect().top < 0);
          await tab.mouse.wheel(0, isAbove ? -60 : 60);
        }
        return is;
      },
      (is) => is,
      `the wheel brings the first field of the entry of a clicked result into the window, ${about}`,
      "look",
    );
    await shot(tab, "9-full-3-entry");
    const inEntry = await tab.evaluate(() => {
      const { top, bottom, left, right } =
        document.querySelector(".pane")?.getBoundingClientRect() ?? new DOMRect();
      const middle = (Math.max(top, 0) + Math.min(bottom, innerHeight)) / 2;
      return { x: (left + right) / 2, y: Math.min(middle, innerHeight - 2) };
    });
    await tab.mouse.move(inEntry.x, inEntry.y);
    await at.becomes(
      async () => {
        await tab.mouse.wheel(0, 200);
        return endOfEntryIsInView(tab);
      },
      (is) => is,
      `the wheel over the entry reaches the end of the entry, ${about}`,
      "look",
    );
    await shot(tab, "9-full-4-end-of-the-entry");
    await reachOf(about);
    await clearAbove();
  }
  const every = new Set([...shown.values()].flat());
  for (const [about, controls] of shown) {
    at.equal(
      [...every].filter((one) => !controls.includes(one)),
      [],
      `each control that another window shows is visible, ${about}`,
    );
  }
}

async function wholeOf(tab: Tab): Promise<unknown> {
  const found: Record<string, unknown> = {};
  const { compare } = new Intl.Collator("en");
  await press(tab, "All entries");
  for (const twist of await tab.locator('[role=treeitem][aria-expanded="false"]').allInnerTexts()) {
    await shelfOf(tab, twist.split("\n")[0] ?? "").press("ArrowRight");
  }
  const shelves = await treeOf(tab).getByRole("treeitem").allInnerTexts();
  const names = shelves.map((name) => name.split("\n")[0] ?? "");
  found["collections"] = names;
  found["tags"] = await tab.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".tag-button")].map((tag) => [
      tag.textContent,
      tag.querySelector<HTMLElement>(".tag-colour")?.style.backgroundColor,
    ]),
  );
  for (const place of ["All entries", "Unfiled", "Trash", ...names]) {
    await (names.includes(place) ? shelfOf(tab, place).click() : press(tab, place));
    await calm(tab);
    const total = async () =>
      Number.parseInt(await tab.locator(".status span").first().innerText());
    await until(
      `the list of ${place}`,
      async () => (await linesOf(tab).count()) === (await total()),
    );
    await sleep(100);
    const rows = await linesOf(tab).allInnerTexts();
    found[place] = rows.toSorted(compare);
    if (names.includes(place)) {
      continue;
    }
    const entries: unknown[] = [];
    for (let n = 0; n < rows.length; n += 1) {
      const record = await linesOf(tab).nth(n).getAttribute("data-record");
      await linesOf(tab).nth(n).click();
      await sleep(100);
      await tab.locator('.pane-body:not(:has([aria-busy="true"])) .added').waitFor();
      const seen = await tab.evaluate(() => {
        const texts: string[] = [];
        for (const part of document.querySelectorAll<HTMLElement>(
          ".pane input:not([type=file]), .pane textarea, .pane select, .pane bdi, .pane .added, .pane .field-text",
        )) {
          texts.push("value" in part ? String(part.value) : (part.textContent ?? ""));
        }
        return texts;
      });
      entries.push([record, seen]);
    }
    found[`${place}, each`] = entries;
  }
  return found;
}

const drop = (tab: Tab, selector: string, name: string) =>
  tab.locator(selector).evaluate((element, name) => {
    const data = new DataTransfer();
    data.items.add(new File(["dropped"], name, { type: "text/plain" }));
    for (const type of ["dragenter", "dragover", "drop"]) {
      const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data });
      element.dispatchEvent(event);
    }
  }, name);

async function works(at: Trial, tab: Tab): Promise<void> {
  const pane = paneOf(tab);
  const dialog = tab.getByRole("dialog");
  const closed = async (about: string) => {
    await dialog.waitFor({ state: "hidden" });
    await at.focused(tab, about);
  };
  const focusIs = (role: string) =>
    until(`the focus on a ${role}`, () =>
      tab.evaluate((role) => document.activeElement?.getAttribute("role") === role, role),
    );
  await create(tab, "Article", "Beta rivers");
  await write(tab, "Issue", "4");
  await write(tab, "Date", "May 2019");
  await write(tab, "PMID", "123");
  await create(tab, "Thesis", "Alpha deltas");
  await write(tab, "Date", "2021");
  await press(tab, "Add a creator");
  await tab.getByLabel("Family name of creator 1").fill("Okafor");
  await tab.getByLabel("Given name of creator 1").fill("Ada");
  await press(tab, "Add a creator");
  await tab.getByLabel("Family name of creator 2").fill("Tanaka");
  await tab.getByLabel("Role of creator 2").selectOption("editor");
  await press(tab, "Actions for creator 2");
  await choose(tab, "Move up");
  await at.focused(tab, "after a creator moved");
  await gridOf(tab).focus();
  await lineOf(tab, "Alpha deltas").filter({ hasText: "Okafor" }).waitFor();
  await at.becomesEqual(
    () => tab.getByLabel("Family name of creator 1").inputValue(),
    "Tanaka",
    "the order",
  );
  await shows(tab, "Alpha deltas", "Beta rivers");

  await select(tab, "Beta rivers");
  await write(tab, "PMID", "1234");
  await pane.getByLabel("Type").selectOption("book");
  await tab.getByRole("dialog", { name: "Change the type to Book?" }).waitFor();
  await at.becomesEqual(
    () => dialog.locator("li").allInnerTexts(),
    ["Issue: 4", "PMID: 1234"],
    "a change of the type names what it hides",
  );
  await at.named(tab, "a change of the type");
  await press(tab, "Cancel");
  await closed("after a question");
  await at.becomesEqual(() => pane.getByLabel("Type").inputValue(), "article", "the type stays");
  await pane.getByLabel("Type").selectOption("book");
  await press(tab, "Change the type");
  await closed("after a change of the type");
  await until("the fields of a book", async () => (await pane.getByLabel("Issue").count()) === 0);
  await at.becomesEqual(() => pane.getByLabel("ISBN").count(), 1, "a book has an ISBN");

  await press(tab, "New collection");
  await dialog.getByLabel("Name").fill("Water");
  await tab.keyboard.press("Enter");
  await closed("after a new collection");
  await shelfOf(tab, "Water").waitFor();
  await shelfOf(tab, "Water").click({ button: "right" });
  await choose(tab, "New collection inside");
  await dialog.getByLabel("Name").fill("Ice");
  await press(tab, "Create");
  await closed("after a collection inside another");
  await shelfOf(tab, "Ice").focus();
  await tab.keyboard.press("F2");
  await dialog.getByLabel("Name").fill("Snow");
  await press(tab, "Save");
  await closed("after a new name");
  await shelfOf(tab, "Snow").waitFor();
  await press(tab, "New collection");
  await dialog.getByLabel("Name").fill("Air");
  await press(tab, "Create");
  await shelfOf(tab, "Air").waitFor();
  await shelfOf(tab, "Air").dragTo(shelfOf(tab, "Water"));
  await until("a collection that was dragged", async () => {
    return (await shelfOf(tab, "Air").getAttribute("aria-level")) === "2";
  });
  await shelfOf(tab, "Water").dragTo(shelfOf(tab, "Snow"));
  await sleep(300);
  at.equal(
    await Promise.all(
      ["Water", "Snow"].map((name) => shelfOf(tab, name).getAttribute("aria-level")),
    ),
    ["1", "2"],
    "a collection does not go into one that it holds",
  );
  await shelfOf(tab, "Air").click({ button: "right" });
  await choose(tab, "Move to");
  await tab.getByRole("option", { name: "Not inside another collection" }).click();
  await press(tab, "Move");
  await closed("after a move");
  await until("a collection at the top", async () => {
    return (await shelfOf(tab, "Air").getAttribute("aria-level")) === "1";
  });
  await shelfOf(tab, "Air").focus();
  await tab.keyboard.press("Delete");
  await tab.getByRole("dialog", { name: "Move “Air” to the trash?" }).waitFor();
  await tab.getByRole("dialog").getByRole("button", { name: "Move to the trash" }).click();
  await until("a deleted collection", async () => (await shelfOf(tab, "Air").count()) === 0);
  await focusIs("treeitem");

  await press(tab, "All entries");
  await shows(tab, "Alpha deltas", "Beta rivers");
  await lineOf(tab, "Alpha deltas").click();
  await press(tab, "Add to collection");
  await tab.getByRole("option", { name: "Water", exact: true }).click();
  await press(tab, "Add");
  await closed("after an item went into a collection");
  await tab.getByText("1 item added to Water").waitFor();
  await lineOf(tab, "Beta rivers").dragTo(shelfOf(tab, "Water"));
  await lineOf(tab, "Beta rivers").dragTo(shelfOf(tab, "Snow"));
  await tab.getByText("1 item added to Snow").waitFor();
  await lineOf(tab, "Alpha deltas").click();
  await lineOf(tab, "Beta rivers").click({ modifiers: ["Shift"] });
  await tab.getByText("2 selected").waitFor();
  await lineOf(tab, "Beta rivers").dragTo(shelfOf(tab, "Snow"));
  await shelfOf(tab, "Snow").click();
  await shows(tab, "Alpha deltas", "Beta rivers");
  await shelfOf(tab, "Water").click();
  await shows(tab, "Alpha deltas", "Beta rivers");
  await press(tab, "Unfiled");
  await shows(tab);
  await shelfOf(tab, "Water").click();
  await lineOf(tab, "Beta rivers").click({ button: "right" });
  await at.named(tab, "a menu");
  await choose(tab, "Remove from this collection");
  await shows(tab, "Alpha deltas");
  await focusIs("grid");
  await press(tab, "All entries");

  await select(tab, "Beta rivers");
  for (const tag of ["to read", "하천"]) {
    await pane.getByLabel("Add a tag").fill(tag);
    await pane.getByLabel("Add a tag").press("Enter");
    const chip = pane.getByRole("button", { name: `Remove the tag ${tag}` });
    await push(tab, chip);
    await chip.waitFor({ state: "hidden" });
    await pane.getByLabel("Add a tag").fill(tag);
    await pane.getByLabel("Add a tag").press("Enter");
    await tab.getByRole("button", { name: `${tag}, 1 item` }).waitFor();
  }
  await tab.getByRole("button", { name: "to read, 1 item" }).focus();
  await tab.getByRole("button", { name: "to read, 1 item" }).click({ button: "right" });
  await choose(tab, "Blue");
  await until("the colour of a tag", () =>
    tab
      .getByRole("button", { name: "to read, 1 item" })
      .locator(".tag-colour")
      .evaluate((swatch) => swatch.style.backgroundColor === "rgb(37, 99, 235)"),
  );
  await tab.getByRole("button", { name: "to read, 1 item" }).click();
  await shows(tab, "Beta rivers");
  await press(tab, "Clear the tags");
  await shows(tab, "Alpha deltas", "Beta rivers");
  await select(tab, "Beta rivers");
  await press(tab, "Remove the tag 하천");
  await until("a tag that is gone", async () => {
    return (await tab.getByRole("button", { name: /^하천, / }).count()) === 0;
  });
  const focusOn = (text: string) =>
    until(`the focus on ${text}`, () =>
      tab.evaluate((text) => {
        const { ariaLabel, textContent } = document.activeElement ?? {};
        return (ariaLabel ?? textContent) === text;
      }, text),
    );
  await focusOn("Add a tag");

  await press(tab, "Relate an item");
  await dialog.getByLabel("Find an item").first().fill("alpha");
  await tab.getByRole("option", { name: "Alpha deltas" }).waitFor();
  await press(tab, "Add");
  await closed("after a relation");
  await push(tab, pane.getByRole("button", { name: "Show Alpha deltas" }));
  await pane.getByRole("button", { name: "Remove the relation to Beta rivers" }).waitFor();
  await select(tab, "Alpha deltas");
  await push(tab, pane.getByRole("button", { name: "Remove the relation to Beta rivers" }));
  await until("a relation that is gone", async () => {
    return (await pane.getByRole("button", { name: /^Remove the relation/ }).count()) === 0;
  });
  await focusOn("Related items");
  await select(tab, "Beta rivers");
  await press(tab, "Relate an item");
  await dialog.getByLabel("Find an item").first().fill("alpha");
  await tab.getByRole("option", { name: "Alpha deltas" }).waitFor();
  await press(tab, "Add");
  await closed("after a second relation");

  await press(tab, "Add a link");
  await dialog.getByLabel("Web address").fill("javascript:alert(1)");
  await press(tab, "Add");
  await dialog.getByText("Type an address that begins with http").waitFor();
  await dialog.getByLabel("Web address").fill("https://example.org/rivers");
  await dialog.getByLabel("Title").fill("The page of the rivers");
  await press(tab, "Add");
  await closed("after a web address");
  await pane.getByRole("button", { name: "Show The page of the rivers" }).waitFor();
  const link = pane.getByRole("link", { name: "Open https://example.org/rivers in a new tab" });
  at.equal(
    [await link.getAttribute("target"), await link.getAttribute("rel")],
    ["_blank", "noopener noreferrer"],
    "a web address opens in a new tab without an opener",
  );
  await pane
    .locator("input[type=file]")
    .setInputFiles([paper("Rivers.pdf", "The word is estuary")]);
  await pane.getByRole("button", { name: "Show Rivers.pdf" }).waitFor();
  await drop(tab, ".drop", "Alone.txt");
  await tab.getByText("1 file added").waitFor();
  await shows(tab, "Alone.txt", "Alpha deltas", "Beta rivers");
  await pane.getByText("7 B", { exact: true }).waitFor();
  await press(tab, "Add to collection");
  await tab.getByRole("option", { name: "Water", exact: true }).click();
  await press(tab, "Add");
  await closed("after a file that no collection takes");
  await tab.getByText("A file or a note without an item cannot be in a collection.").waitFor();
  await select(tab, "Alpha deltas");
  await drop(tab, '.pane section.part:has-text("Files, links and notes")', "Onto.txt");
  await pane.getByRole("button", { name: "Show Onto.txt" }).waitFor();

  await create(tab, "Book", "Gamma to delete");
  await pane.locator("input[type=file]").setInputFiles([paper("Gone.pdf", "Nothing")]);
  await pane.getByRole("button", { name: "Show Gone.pdf" }).waitFor();
  await press(tab, "Relate an item");
  await dialog.getByLabel("Find an item").first().fill("al");
  const offered = () => dialog.getByRole("option").allInnerTexts();
  await until("the entries with these letters", async () => {
    const all = (await offered()).join();
    return all.includes("Alpha") && !all.includes("Beta");
  });
  await at.becomesEqual(
    async () => (await offered()).length,
    1,
    "a file is not offered as a related item",
  );
  await press(tab, "Cancel");
  await closed("after a relation that did not happen");
  await shows(tab, "Alone.txt", "Alpha deltas", "Beta rivers", "Gamma to delete");
  await lineOf(tab, "Gamma to delete").click();
  await tab.keyboard.press("Delete");
  await shows(tab, "Alone.txt", "Alpha deltas", "Beta rivers");
  await focusIs("grid");
  await tab.locator('tr[aria-selected="true"]').filter({ hasText: "Beta rivers" }).waitFor();
  await press(tab, "Trash");
  await shows(tab, "Air", "Gamma to delete");
  await lineOf(tab, "Gamma to delete").click();
  await press(tab, "Restore");
  await shows(tab, "Air");
  await focusIs("grid");
  await press(tab, "All entries");
  await lineOf(tab, "Gamma to delete").click();
  await tab.evaluate(() => {
    const one = (selector: string, text: string) =>
      [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
        (element.getAttribute("aria-label") ?? element.textContent)?.includes(text),
      );
    one(".toolbar button", "Move to the trash")?.click();
    one("tr[data-record]", "Alone.txt")?.click();
  });
  await shows(tab, "Alone.txt", "Alpha deltas", "Beta rivers");
  await tab.getByText("1 entry moved to the trash").waitFor();
  await at.becomesEqual(
    () => tab.locator('tr[aria-selected="true"] .line-title').allInnerTexts(),
    ["Alone.txt"],
    "a deletion leaves a newer selection alone",
  );
  await tab.evaluate(() => {
    const seen = new Set<string>();
    window.seen = seen;
    const grid = document.querySelector("[role=grid]");
    const look = () => {
      if (grid?.ariaBusy === "false" && grid.ariaLabel?.endsWith("Trash")) {
        const titles = [...grid.querySelectorAll(".line-title bdi")].map((one) => one.textContent);
        seen.add(titles.join(", "));
      }
    };
    new MutationObserver(look).observe(document.body, {
      ...{ subtree: true, childList: true, attributes: true },
    });
  });
  await press(tab, "Trash");
  await shows(tab, "Air", "Gamma to delete");
  at.equal(
    await tab.evaluate(() => [...(window.seen ?? [])]),
    ["Air, Gamma to delete"],
    "a place never shows the rows of another",
  );
  await lineOf(tab, "Gamma to delete").click();
  const editable = tab.locator(
    ".pane input:not([type=file]), .pane textarea, .pane select, .pane .icon-button",
  );
  await pane.getByText("This entry is in the trash. Restore it to change it.").waitFor();
  await at.becomesEqual(() => editable.count(), 0, "an item in the trash has no field");
  await press(tab, "Show Gone.pdf");
  await tab.locator("#pane-back").waitFor();
  await tab.locator(".pane .file-name").waitFor();
  await at.becomesEqual(() => editable.count(), 0, "a file of an item in the trash has no field");
  await drop(tab, ".drop", "Lost.txt");
  await sleep(300);
  await shows(tab, "Air", "Gamma to delete");
  await lineOf(tab, "Gamma to delete").click();
  await tab.keyboard.press("Delete");
  await tab.getByRole("dialog", { name: "Delete “Gamma to delete” permanently?" }).waitFor();
  await dialog.getByText("1 file or link").waitFor();
  await at.named(tab, "a permanent deletion");
  await press(tab, "Cancel");
  await closed("after a deletion that did not happen");
  await shows(tab, "Air", "Gamma to delete");
  await press(tab, "Delete permanently");
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await shows(tab, "Air");
  await focusIs("grid");
  await press(tab, "All entries");

  const search = searchOf(tab);
  await search.fill("okafor DELTA");
  await shows(tab, "Alpha deltas");
  await search.fill("alon");
  await shows(tab, "Alone.txt");
  await search.fill("nothing like this");
  await tab.getByText("Nothing matches the words and tags.").waitFor();
  await search.fill("");
  await press(tab, "Year");
  await shows(tab, "Alone.txt", "Beta rivers", "Alpha deltas");
  await press(tab, "Year");
  await shows(tab, "Alpha deltas", "Beta rivers", "Alone.txt");
  await press(tab, "Added");
  await shows(tab, "Alone.txt", "Alpha deltas", "Beta rivers");
  await press(tab, "Title");
  await search.fill("okafor");
  await shows(tab, "Alpha deltas");
  await press(tab, "New item or file");
  await choose(tab, "Link");
  await dialog.getByLabel("Web address").fill("https://example.org/loose");
  await dialog.getByLabel("Title").fill("A loose page");
  await press(tab, "Add");
  await closed("after a web address without an item");
  await shows(tab, "A loose page", "Alone.txt", "Alpha deltas", "Beta rivers");
  await at.becomesEqual(() => selectedOf(tab), ["A loose page"], "a new entry is selected");
  await at.named(tab, "the library");
}

async function downloaded(tab: Tab, name: string): Promise<{ name: string; text: string }> {
  const [file] = await Promise.all([tab.waitForEvent("download"), press(tab, name)]);
  return { name: file.suggestedFilename(), text: readFileSync(await file.path(), "latin1") };
}

const scope = (isOnline: boolean) => async (at: Trial) => {
  const [one, other] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  if (!isOnline) {
    await one.connect(tab, false);
    await tab.getByText("You are offline").waitFor();
  }
  await works(at, tab);
  if (!isOnline) {
    await select(tab, "Beta rivers");
    await paneOf(tab).getByText("Waits for the server").first().waitFor();
    await tab.locator(".waits").first().waitFor();
    await tab.getByLabel("Add a tag").focus();
    await at.picture(tab, "waiting");
    const height = () =>
      paneOf(tab)
        .getByRole("region", { name: "Tags" })
        .evaluate(({ offsetHeight }) => offsetHeight);
    const before = await height();
    const early = await downloaded(tab, "Download Rivers.pdf");
    at.holds(early.text.includes("estuary"), "a file that waits opens offline", early.name);
    await one.connect(tab, true);
    await synced(tab);
    await tab.locator(".part > .waits").first().waitFor({ state: "hidden" });
    await at.becomesEqual(height, before, "a change that waits moves nothing");
  }
  await synced(tab);
  if (isOnline) {
    at.equal(await undecided(tab), 0, "the server refuses no change");
  }
  const second = await other.open(at.user);
  await synced(second);
  await until(
    "the last change on the other device",
    async () => {
      return (await second.getByRole("button", { name: "to read, 1 item" }).count()) > 0;
    },
    "sync",
  );
  let mine: unknown;
  await at.becomes(
    async () => {
      mine = await wholeOf(tab);
      return { mine, theirs: await wholeOf(second) };
    },
    ({ mine, theirs }) => JSON.stringify(theirs) === JSON.stringify(mine),
    "two devices are equal",
    "sync",
  );
  at.holds(JSON.stringify(mine).includes("Tanaka"), "the comparison reads the entries", mine);

  await press(second, "All entries");
  await select(second, "Beta rivers");
  const files = paneOf(second);
  await files.getByText("Only at the server").waitFor();
  const { name, text } = await downloaded(second, "Download Rivers.pdf");
  at.equal(name, "Rivers.pdf", "a download has its name");
  at.holds(text.startsWith("%PDF") && text.includes("estuary"), "a download has its bytes");
  await files.getByText("On this device", { exact: true }).waitFor();
  await press(second, "Keep offline: Rivers.pdf");
  await files.getByText("On this device, kept for offline use").waitFor();
  await other.connect(second, false);
  await second.getByText("You are offline").waitFor();
  const offline = await downloaded(second, "Download Rivers.pdf");
  at.holds(offline.text === text, "a kept file opens offline");
  await press(second, "Do not keep: Rivers.pdf");
  await files.getByText("On this device", { exact: true }).waitFor();
  await press(second, "All entries");
  await lineOf(second, "Alone.txt").click();
  await files.getByText("Only at the server").waitFor();
  await press(second, "Download Alone.txt");
  await files
    .getByText("This file is not on this device, and the server did not send it")
    .waitFor();
};

const watchFocus = (tab: Tab) =>
  tab.evaluate(() => {
    const lost: string[] = [];
    window.lost = lost;
    let last = "";
    let ticks = 0;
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
    const label = element?.getAttribute("aria-label");
    const own = element !== null && "labels" in element ? (element as HTMLInputElement).labels : [];
    const text = label ?? own?.[0]?.textContent ?? element?.textContent ?? "";
    return text.replace(/[▴▾]$/, "").trim() === name;
  }, name);

async function tabUntil(tab: Tab, name: string, key = "Tab"): Promise<void> {
  const passed: string[] = [];
  for (let pressed = 0; !(await focusIsAt(tab, name)); pressed += 1) {
    if (pressed === 80) {
      throw new Error(`the key ${key} does not lead to ${name}, but to ${passed.join(", ")}`);
    }
    await tab.keyboard.press(key);
    passed.push(await tab.evaluate(() => document.activeElement?.textContent?.slice(0, 20) ?? ""));
  }
}

async function byKeyboard(at: Trial): Promise<void> {
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const { keyboard } = tab;
  const isAt = (name: string) => focusIsAt(tab, name);
  const tabTo = (name: string, key = "Tab") => tabUntil(tab, name, key);
  const pick = async (name: string) => {
    await tab.getByRole("menuitem", { name, exact: true }).waitFor();
    await tabTo(name, "ArrowDown");
    await keyboard.press("Enter");
  };
  const typeInto = async (name: string, text: string, key = "Tab") => {
    await tabTo(name);
    await keyboard.type(text);
    await keyboard.press(key);
  };
  const isAtList = () => until("the focus on the list", () => isAt("Entries in All entries"));
  tab.on("filechooser", (chooser) => {
    void chooser.setFiles([paper("Paper.pdf", "The word is estuary")]);
  });
  await tabTo("New item or file");
  await watchFocus(tab);
  for (const title of ["One", "Two", "Three"]) {
    await tabTo("New item or file", "Shift+Tab");
    await keyboard.press("Enter");
    await pick("Book");
    await until("the focus in the title", () => isAt("Title"));
    await typeInto("Title", title);
    await typeInto("Date", title === "Two" ? "1999" : "2001");
    await keyboard.press("Escape");
    await isAtList();
  }
  await shows(tab, "One", "Three", "Two");
  await tabTo("New collection", "Shift+Tab");
  await keyboard.press("Enter");
  await typeInto("Name", "Shelf", "Enter");
  await shelfOf(tab, "Shelf").waitFor();
  await tabTo("All entries", "Shift+Tab");
  await keyboard.press("Enter");
  await shows(tab, "One", "Three", "Two");
  await tabTo("Entries in All entries");
  await keyboard.press("Home");
  await keyboard.press("Shift+ArrowDown");
  await tab.getByText("2 selected").waitFor();
  await keyboard.press("Shift+F10");
  await pick("Add to collection");
  await keyboard.type("she");
  await keyboard.press("Enter");
  await tab.getByText("2 items added to Shelf").waitFor();
  await tabTo("Shelf", "Shift+Tab");
  await keyboard.press("Enter");
  await shows(tab, "One", "Three");
  await keyboard.press("F2");
  await tab.getByRole("dialog").waitFor();
  await keyboard.press("Control+a");
  await keyboard.type("Rack");
  await keyboard.press("Enter");
  await shelfOf(tab, "Rack").waitFor();
  await tabTo("Entries in Rack");
  await keyboard.press("End");
  await keyboard.press("Shift+F10");
  await pick("Remove from this collection");
  await shows(tab, "One");
  await tabTo("All entries", "Shift+Tab");
  await keyboard.press("Enter");
  await tabTo("Entries in All entries");
  await keyboard.press("Home");
  await tab.locator('tr[aria-selected="true"]').filter({ hasText: "One" }).waitFor();
  await until("the entry of the row", async () => {
    return (await paneOf(tab).getByLabel("Title").first().inputValue()) === "One";
  });
  await keyboard.press("Enter");
  await until("the focus beside the list", async () => !(await isAt("Entries in All entries")));
  await typeInto("Add a tag", "ice", "Enter");
  await tab.getByRole("button", { name: "ice, 1 item" }).waitFor();
  await tabTo("Remove the tag ice", "Shift+Tab");
  await keyboard.press("Enter");
  await until("a tag that is gone", async () => {
    return (await tab.getByRole("button", { name: "ice, 1 item" }).count()) === 0;
  });
  await typeInto("Add a tag", "snow", "Enter");
  await tab.getByRole("button", { name: "snow, 1 item" }).waitFor();
  await keyboard.press("Escape");
  await isAtList();
  await tabTo("snow, 1 item", "Shift+Tab");
  await keyboard.press("Shift+F10");
  await pick("Green");
  await tab.getByText("The colour of snow is changed").waitFor();
  await keyboard.press("Space");
  await shows(tab, "One");
  await keyboard.press("Space");
  await shows(tab, "One", "Three", "Two");
  await tabTo("Year");
  await keyboard.press("Enter");
  await shows(tab, "Two", "One", "Three");
  await tabTo("Search all fields, tags, notes and file names", "Shift+Tab");
  await keyboard.type("t");
  await shows(tab, "Two", "Three");
  await keyboard.press("Enter");
  await isAtList();
  await keyboard.press("Control+a");
  await tab.getByText("2 selected").waitFor();
  await keyboard.press("Delete");
  await tab.getByText("Nothing matches the words and tags.").waitFor();
  await isAtList();
  await tabTo("Trash", "Shift+Tab");
  await keyboard.press("Enter");
  await shows(tab, "Two", "Three");
  await tabTo("Entries in Trash");
  await keyboard.press("Control+a");
  await keyboard.press("Delete");
  await tab.getByRole("dialog", { name: "Delete 2 entries permanently?" }).waitFor();
  await keyboard.press("Escape");
  await until("the list again", () => isAt("Entries in Trash"));
  await keyboard.press("Delete");
  await tab.getByRole("dialog", { name: "Delete 2 entries permanently?" }).waitFor();
  await tabTo("Delete permanently");
  await keyboard.press("Enter");
  await tab.getByText("The trash is empty.").waitFor();
  await until("the list after the deletion", () => isAt("Entries in Trash"));
  await tabTo("All entries", "Shift+Tab");
  await keyboard.press("Enter");
  await tabTo("New item or file");
  await keyboard.press("Enter");
  await pick("Book");
  await until("the focus in the title", () => isAt("Title"));
  await typeInto("Title", "Four");
  await tabTo("Type", "Shift+Tab");
  await keyboard.press("ArrowDown");
  await until("another type", async () => {
    return (await paneOf(tab).getByLabel("Type").inputValue()) === "chapter";
  });
  await tabTo("Add a creator");
  await keyboard.press("Enter");
  await until("the focus in the name", () => isAt("Family name of creator 1"));
  await keyboard.type("Kim");
  await tabTo("Actions for creator 1");
  await keyboard.press("Enter");
  await pick("Use one name");
  await tabTo("Relate an item");
  await keyboard.press("Enter");
  await keyboard.type("one");
  await tab.getByRole("option", { name: "One" }).waitFor();
  await keyboard.press("Enter");
  await until("the focus after a relation", () => isAt("Relate an item"));
  await tab.getByRole("button", { name: "Remove the relation to One" }).waitFor();
  await tabTo("Add a link", "Shift+Tab");
  await keyboard.press("Enter");
  await typeInto("Web address", "no address");
  await tabTo("Add");
  await keyboard.press("Enter");
  await tab.getByText("Type an address that begins with http").waitFor();
  await until("the focus after a refusal", () => isAt("Add"));
  await tabTo("Web address", "Shift+Tab");
  await keyboard.press("Control+a");
  await keyboard.type("https://example.org/");
  await keyboard.press("Enter");
  await tab.getByRole("button", { name: "Show example.org" }).waitFor();
  await until("the focus after a web address", () => isAt("Add a link"));
  await tabTo("Add files", "Shift+Tab");
  await keyboard.press("Enter");
  await tab.getByRole("button", { name: "Keep offline: Paper.pdf" }).waitFor();
  await tabTo("Download Paper.pdf", "Shift+Tab");
  await Promise.all([tab.waitForEvent("download"), keyboard.press("Enter")]);
  await until("the focus after a download", () => isAt("Download Paper.pdf"));
  await tabTo("Keep offline: Paper.pdf");
  await keyboard.press("Enter");
  await paneOf(tab).getByText("kept for offline use").waitFor();
  await until("the focus on the same button", () => isAt("Do not keep: Paper.pdf"));
  await tabTo("Move example.org to the trash", "Shift+Tab");
  await keyboard.press("Enter");
  await tab.getByRole("button", { name: "Show example.org" }).waitFor({ state: "hidden" });
  await typeInto("Add a tag", "ice", "Enter");
  await tab.getByRole("button", { name: "ice, 1 item" }).waitFor();
  await tabTo("Show One");
  await keyboard.press("Enter");
  await until("the related item", async () => {
    return (await paneOf(tab).getByLabel("Title").first().inputValue()) === "One";
  });
  await tabTo("Remove from the collection Rack");
  await keyboard.press("Enter");
  await tab
    .getByRole("button", { name: "Remove from the collection Rack" })
    .waitFor({ state: "hidden" });
  await until("the focus after a collection is left", () => isAt("The selected entry"));
  await tab.setViewportSize({ width: 480, height: 720 });
  const body = paneOf(tab).locator(".pane-body");
  await body.evaluate((body) => body.scrollTo({ top: body.scrollHeight }));
  await keyboard.press("PageUp");
  await until("Page Up in the entry that has the focus after a collection is left", () =>
    body.evaluate((body) => body.scrollTop < body.scrollHeight - body.clientHeight - 1),
  );
  await tab.setViewportSize({ width: 1280, height: 800 });
  await tabTo("Remove the relation to Four");
  await keyboard.press("Enter");
  await tab
    .getByRole("button", { name: "Remove the relation to Four" })
    .waitFor({ state: "hidden" });
  await keyboard.press("Escape");
  await isAtList();
  await tabTo("snow, 1 item", "Shift+Tab");
  await tabTo("ice, 1 item", "ArrowDown");
  await keyboard.press("Enter");
  await shows(tab, "Four");
  await tabTo("Clear the tags", "Shift+Tab");
  await keyboard.press("Enter");
  await shows(tab, "Four", "One");
  await at.focused(tab, "after the tags are cleared");
  await tabTo("New collection", "Shift+Tab");
  await keyboard.press("Enter");
  await tab.getByLabel("Name", { exact: true }).fill("x".repeat(70_000));
  await tabTo("Create");
  await keyboard.press("Enter");
  await tab.getByText("This is too long. The server does not take it.").waitFor();
  await until("the focus after a name that is too long", () => isAt("Create"));
  await tabTo("Name", "Shift+Tab");
  await keyboard.press("Control+a");
  await keyboard.type("Attic");
  await keyboard.press("Enter");
  await shelfOf(tab, "Attic").waitFor();
  await until("the focus after a new collection", () => isAt("New collection"));
  await tabTo("Rack");
  await tabTo("Attic", "ArrowUp");
  await keyboard.press("Shift+F10");
  await pick("Move to");
  await keyboard.type("rack");
  await keyboard.press("Enter");
  await until("a collection inside another", async () => {
    return (await shelfOf(tab, "Attic").getAttribute("aria-level")) === "2";
  });
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  await tabTo("All entries", "Shift+Tab");
  await keyboard.press("Enter");
  await tabTo("New item or file");
  await keyboard.press("Enter");
  await pick("Book");
  await until("the focus in the title", () => isAt("Title"));
  await typeInto("Title", "Five");
  await keyboard.press("Escape");
  await isAtList();
  await tabTo("Title");
  await keyboard.press("Enter");
  await shows(tab, "Five", "Four", "One");
  await tabTo("Entries in All entries", "Shift+Tab");
  await keyboard.press("Home");
  await keyboard.press("Control+ArrowDown");
  await keyboard.press("Control+ArrowDown");
  await keyboard.press("Control+Space");
  await tab.getByText("2 selected").waitFor();
  await at.becomesEqual(
    () => selectedOf(tab),
    ["Five", "One"],
    "the keys select two rows that are apart",
  );
  await keyboard.press("Control+ArrowUp");
  await keyboard.press("Space");
  await until("one row again", async () => (await selectedOf(tab)).join() === "Four");
  await keyboard.press("Delete");
  await shows(tab, "Five", "One");
  await isAtList();
  await tabTo("Trash", "Shift+Tab");
  await keyboard.press("Enter");
  await tab.locator("tr[data-record]").filter({ hasText: "Four" }).waitFor();
  await tabTo("Entries in Trash");
  await keyboard.press("End");
  await until("a row of the trash", async () => (await selectedOf(tab)).length === 1);
  await tabTo("Restore", "Shift+Tab");
  await keyboard.press("Enter");
  await tab.getByText("1 entry restored").waitFor();
  await tabTo("All entries", "Shift+Tab");
  await keyboard.press("Enter");
  await tabTo("Search all fields, tags, notes and file names");
  await keyboard.type("estuary");
  await tabTo("Search in files");
  await keyboard.press("Enter");
  await tab.getByRole("heading", { name: /with “estuary” in a file$/ }).waitFor();
  await until("the focus after the search", () => isAt("Search in files"));
  await tabTo("Back to the list", "Shift+Tab");
  await keyboard.press("Enter");
  await isAtList();
  const lost = await tab.evaluate(() => window.lost ?? []);
  at.equal(lost, [], "the focus was never lost");
  at.equal(await undecided(tab), 0, "no change is refused");
  await synced(tab);
}

async function theBar(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  await send(...books("Alpha", "Beta", "Gamma"));
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await shows(tab, "Alpha", "Beta", "Gamma");
  const bar = tab.getByRole("toolbar", { name: "Actions for the selection", exact: true });
  const said = (name: string) =>
    bar.getByRole("button", { name, exact: true }).evaluate((one) => {
      const icon = one.querySelector<HTMLElement>(".act-icon");
      const mask = icon === null ? "" : getComputedStyle(icon).maskImage;
      const [, drawn = ""] = /\/([a-z]+)[^/]*\.svg/.exec(mask) ?? [];
      return {
        name: one.getAttribute("aria-label"),
        title: one.getAttribute("title"),
        words: one.textContent,
        icon: (icon?.getBoundingClientRect().width ?? 0) > 12 ? drawn : "",
        isOff: (one as HTMLButtonElement).disabled,
      };
    });
  const icon = (name: string, drawn: string, isOff: boolean) => ({
    ...{ name, title: name, words: "" },
    ...{ icon: drawn, isOff },
  });
  const toTrash = "Move to the trash";
  const outline = () =>
    tab.evaluate(() => {
      const { outlineStyle, outlineWidth } = getComputedStyle(document.activeElement as Element);
      return [outlineStyle, outlineWidth];
    });

  at.equal(await said(toTrash), icon(toTrash, "trash", true), "an icon moves to the trash");
  await lineOf(tab, "Beta").click();
  await at.becomesEqual(
    () => said(toTrash),
    icon(toTrash, "trash", false),
    "the icon is on with a selection",
  );
  await tab.getByRole("grid").focus();
  await tabUntil(tab, toTrash, "Shift+Tab");
  at.equal(await outline(), ["solid", "2px"], "the focus on the icon shows");
  await at.picture(tab, "10-bar");
  await tab.keyboard.press("Enter");
  await tab.getByText("1 entry moved to the trash").waitFor();
  await shows(tab, "Alpha", "Gamma");

  await press(tab, "Trash");
  await shows(tab, "Beta");
  at.equal(await said("Restore"), icon("Restore", "restore", true), "an icon restores");
  await lineOf(tab, "Beta").click({ button: "right" });
  at.equal(
    await tab.getByRole("menuitem").allInnerTexts(),
    ["Restore", "Delete permanently"],
    "the menu keeps its words",
  );
  await tab.keyboard.press("Escape");
  await at.becomesEqual(
    () => said("Restore"),
    icon("Restore", "restore", false),
    "the icon of the trash is on with a selection",
  );
  at.equal(
    await said("Delete permanently"),
    { name: null, title: null, words: "Delete permanently", icon: "", isOff: false },
    "Delete permanently is a word",
  );
  await at.picture(tab, "11-bar-of-the-trash");
  await tab.getByRole("grid").focus();
  await tabUntil(tab, "Restore", "Shift+Tab");
  at.equal(await outline(), ["solid", "2px"], "the focus on the icon of the trash shows");
  await tab.keyboard.press("Enter");
  await tab.getByText("1 entry restored").waitFor();
  await shows(tab);
}

const hostile = {
  title: `<img src=x onerror="(window.ran ??= []).push('title')"><script>window.ran=['script']</script>`,
  long: "W".repeat(5_000),
  turned: "invoice\u202Efdp.exe",
  tag: `"><svg onload="(window.ran ??= []).push('tag')">${"t".repeat(300)}`,
  script: "javascript:(window.ran ??= []).push('address')",
  data: "data:text/html,<script>1</script>",
  file: `..\\../<b onmouseover="window.ran=['file']">\u202Efdp.exe`,
};

async function hostileValues(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [item, long, shelf, note] = Array.from({ length: 4 }, () => newId<RecordId>()) as [
    RecordId,
    RecordId,
    RecordId,
    RecordId,
  ];
  const attach = (parent: RecordId | null, title: string, url: string): Sent => ({
    type: "attachment.create",
    attachment: newId<RecordId>(),
    parent,
    values: { title, url },
  });
  const creators = [{ role: "author" as const, name: hostile.long }];
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: hostile.title } },
    {
      type: "item.create",
      item,
      values: { type: "article", title: hostile.title, url: hostile.script, creators },
    },
    { type: "item.create", item: long, values: { type: "book", title: hostile.long, creators } },
    { type: "item.create", item: newId(), values: { title: hostile.turned, url: hostile.data } },
    { type: "item.tag", item, tag: hostile.tag, present: true, base: null },
    { type: "item.tag", item: long, tag: hostile.long.slice(0, 1_024), present: true, base: null },
    { type: "item.collect", item, collection: shelf, present: true, base: null },
    { type: "item.link", item, other: long, present: true, base: null },
    attach(item, hostile.title, hostile.script),
    attach(item, hostile.long, hostile.data),
    attach(null, "A page", hostile.script),
    { type: "note.create", note, parent: item, values: { text: hostile.title } },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const check = async (about: string) => {
    const seen = await tab.evaluate(() => ({
      ran: window.ran ?? [],
      wide: [
        ...document.querySelectorAll<HTMLElement>(
          "html, body, .frame, .sidebar, .pane, .library, .grid, .toolbar, .dialog, .menu",
        ),
      ]
        .filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth + 1)
        .map(({ className }) => className),
      tall: [...document.querySelectorAll<HTMLElement>("tr[data-record]")].filter(
        ({ offsetHeight }) => offsetHeight !== 28,
      ).length,
      links: [...document.querySelectorAll<HTMLAnchorElement>(".library a")]
        .map(({ protocol, rel, target }) => `${protocol} ${rel} ${target}`)
        .filter((link) => link !== "https: noopener noreferrer _blank"),
      made: document.querySelectorAll(".frame img, .frame script, .frame svg, .frame b").length,
    }));
    at.equal(seen, { ran: [], wide: [], tall: 0, links: [], made: 0 }, `hostile values: ${about}`);
  };
  await until("the hostile items", async () => (await linesOf(tab).count()) === 4);
  await check("the list");
  for (let n = 0; n < 4; n += 1) {
    await linesOf(tab).nth(n).click();
    await sleep(200);
    await check(`the entry ${n}`);
    await at.named(tab, `the entry ${n}`);
  }
  await linesOf(tab).filter({ hasText: "<img" }).click();
  await paneOf(tab).locator(".child").first().waitFor();
  await at.picture(tab, "hostile");
  const file = { name: hostile.file, mimeType: "text/html", buffer: Buffer.from("<script>") };
  await paneOf(tab).locator("input[type=file]").setInputFiles([file]);
  const own = paneOf(tab).locator(".child-file").filter({ hasText: "Download" });
  await own.waitFor();
  await tab.evaluate(() => {
    const make = URL.createObjectURL;
    URL.createObjectURL = (bytes: Blob) => {
      window.bytes = bytes.type;
      return make(bytes);
    };
  });
  const [download] = await Promise.all([
    tab.waitForEvent("download"),
    own.getByRole("button", { name: /^Download/ }).click(),
  ]);
  at.equal(
    await tab.evaluate(() => window.bytes),
    "application/octet-stream",
    "a file has a type that no page runs",
  );
  const name = download.suggestedFilename();
  at.holds(!/[\\/\u202e]/.test(name) && name.endsWith("fdp.exe"), "a file name is plain", name);
  at.holds(tab.url().startsWith("https://"), "a file is not opened as a page", tab.url());
  await check("a file");
  await treeOf(tab).getByRole("treeitem").first().click({ button: "right" });
  await choose(tab, "Move to");
  await check("a dialog");
  await tab.keyboard.press("Escape");
  await press(tab, "All entries");
  await until("all items again", async () => (await linesOf(tab).count()) === 4);
  await linesOf(tab).nth(3).click();
  await press(tab, "Move to the trash");
  await press(tab, "Trash");
  await until("the trash", async () => (await linesOf(tab).count()) === 1);
  await linesOf(tab).first().click();
  await press(tab, "Delete permanently");
  await tab.getByRole("dialog", { name: /W{20}/ }).waitFor();
  await check("a question");
}

async function textOfFiles(at: Trial): Promise<void> {
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  await create(tab, "Article", "A paper about water");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Paper.pdf", "The word is estuary")]);
  await drop(tab, ".drop", "Other.txt");
  await synced(tab);
  const { library } = await program(at.user);
  const to = await programOf(at.user);
  await until(
    "the text of the file at the server",
    async () => {
      const found = await call(to, "search", { params: { library }, query: { q: "estuary" } });
      return found.ok && found.answer.attachments.length === 1;
    },
    "sync",
  );
  const search = searchOf(tab);
  const inFiles = async (words: string) => {
    await search.fill(words);
    await press(tab, "Search in files");
  };
  await search.fill("estuary");
  await tab.getByText("Nothing matches the words and tags.").waitFor();
  await inFiles("ESTUARY");
  await tab.getByRole("heading", { name: "1 entry with “ESTUARY” in a file" }).waitFor();
  await shows(tab, "A paper about water");
  await at.picture(tab, "in-files");
  await press(tab, "Back to the list");
  await inFiles("desert");
  await tab.getByRole("heading", { name: "0 entries with “desert” in a file" }).waitFor();
  at.equal(await tab.locator(".refusal").count(), 0, "an empty answer is no refusal");
  await search.fill("desert sand");
  await at.becomesEqual(
    async () => [
      (await shownIn(tab)).list,
      new URLSearchParams(await tab.evaluate(() => location.search)).has("files"),
    ],
    ["All entries", false],
    "typed words leave a search in files and its address",
  );
  device.way.edits = {
    what: /\/search\?/,
    edit: (answer) => JSON.stringify({ ...JSON.parse(answer), more: true }),
  };
  await inFiles("estuary");
  await tab.getByText("More files match than the server names. Add a word.").waitFor();
  device.way.edits = null;
  await press(tab, "New collection");
  await tab.getByRole("dialog").getByLabel("Name").fill("Shelf");
  await press(tab, "Create");
  await tab.getByRole("heading", { name: "Shelf" }).waitFor();
  await inFiles("estuary");
  await tab.getByRole("heading", { name: "1 entry with “estuary” in a file" }).waitFor();
  await create(tab, "Book", "Begun beside a search");
  await tab.getByRole("heading", { name: "Shelf" }).waitFor();
  await shows(tab, "Begun beside a search");
  await press(tab, "All entries");
  device.way.refuses = { what: /\/search\?/, status: 503 };
  await inFiles("estuary");
  await tab.getByText(/^The search took too long/).waitFor();
  await tab
    .getByRole("alert")
    .getByText(/^The search took too long/)
    .waitFor();
  device.way.refuses = { what: /\/search\?/, status: 403, code: "denied" };
  await inFiles("estuary now");
  await tab.getByText(/^You may not read the files of this library/).waitFor();
  const addressOf = () => tab.evaluate(() => location.search);
  const reader = tab.getByRole("dialog", { name: "Paper.pdf" });
  device.way.refuses = { what: /\/search\?/, status: 503 };
  await inFiles("water");
  await tab
    .getByRole("alert")
    .getByText(/^The search took too long/)
    .waitFor();
  await shows(tab, "A paper about water");
  await lineOf(tab, "A paper about water").click();
  await paneOf(tab).getByRole("button", { name: "Open Paper.pdf" }).click();
  await reader.waitFor();
  await until("the address of the file after a failed search", async () =>
    new URLSearchParams(await addressOf()).has("read"),
  );
  at.equal(
    new URLSearchParams(await addressOf()).has("files"),
    false,
    "an entry chosen after a failed search in files leaves the search",
  );
  device.way.refuses = null;
  await sleep(500);
  await tab.reload();
  await isOpen(tab);
  await at.becomesEqual(
    () => reader.count(),
    1,
    "a reload after a failed search in files opens the file that was open",
  );
  await tab.getByRole("button", { name: "Close the file" }).click();
  await at.becomesEqual(
    async () => {
      const { list, selected } = await shownIn(tab);
      return [list, selected];
    },
    ["All entries", ["A paper about water"]],
    "a reload after a failed search in files shows the entry that was chosen",
  );
  await inFiles(`${"long ".repeat(60)}`);
  await tab.getByText(/^The server takes 256 bytes at most/).waitFor();
  await device.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await inFiles("estuary");
  await tab.getByText(/^Searching in files needs a connection\. This device has none/).waitFor();
  await at.picture(tab, "in-files-offline");
  await search.fill("water");
  await shows(tab, "A paper about water");

  await device.connect(tab, true);
  await press(tab, "Trash");
  await inFiles("estuary");
  const found = tab.getByRole("heading", { name: "1 entry with “estuary” in a file" });
  await found.waitFor();
  await lineOf(tab, "A paper about water").click();
  await paneOf(tab).getByRole("button", { name: "Open Paper.pdf" }).click();
  await reader.waitFor();
  await until("the address of the file", async () =>
    new URLSearchParams(await addressOf()).has("read"),
  );
  const isAmongFound = (about: string) =>
    at.becomesEqual(
      async () => {
        const { list, selected } = await shownIn(tab);
        return [list, selected];
      },
      ["1 entry with “estuary” in a file", ["A paper about water"]],
      about,
    );
  await tab.goBack();
  await reader.waitFor({ state: "detached" });
  await isAmongFound("Back from the file of a search in files shows the entry among its results");
  await tab.goForward();
  await at.becomesEqual(
    () => reader.count(),
    1,
    "Forward opens the file of a search in files again",
  );
  at.equal(
    new URLSearchParams(await addressOf()).get("files"),
    "estuary",
    "the address names the words of the search in files",
  );
  await sleep(500);
  await tab.reload();
  await isOpen(tab);
  await at.becomesEqual(
    () => reader.count(),
    1,
    "a reload opens the file of a search in files from the trash again",
  );
  at.equal(
    await search.inputValue(),
    "estuary",
    "a reload puts the words of the search in files into the search field",
  );
  at.equal(
    await tab.getByText("This place is gone").count(),
    0,
    "a reload of a file found from the trash says nothing is gone",
  );
  const atFile = await addressOf();
  device.way.refuses = { what: /\/search\?/, status: 503 };
  await tab.reload();
  await isOpen(tab);
  await tab
    .getByRole("alert")
    .getByText(/^The search took too long/)
    .waitFor();
  at.equal(await addressOf(), atFile, "a refused search in files keeps the entry and file waiting");
  device.way.refuses = null;
  await press(tab, "Search in files");
  await at.becomesEqual(
    () => reader.count(),
    1,
    "the same search in files after a refusal opens the file of its address",
  );
  await tab.getByRole("button", { name: "Close the file" }).click();
  await isAmongFound("a reload shows the results of the search in files again");
  await press(tab, "Back to the list");
  await tab.getByRole("heading", { name: "Trash" }).waitFor();
  await at.becomesEqual(
    addressOf,
    "?in=trash",
    "the list after a search in files is the place where the search began",
  );

  await press(tab, "All entries");
  await inFiles("estuary");
  await found.waitFor();
  await lineOf(tab, "A paper about water").click();
  await paneOf(tab).getByRole("button", { name: "Open Paper.pdf" }).click();
  await reader.waitFor();
  await until("the address of the file in All entries", async () =>
    new URLSearchParams(await addressOf()).has("read"),
  );
  const inAll = new URLSearchParams(await addressOf());
  const refused = async (link: URLSearchParams) => {
    device.way.refuses = { what: /\/search\?/, status: 503 };
    await tab.goto(`${device.site.origin}/?${link}`);
    await isOpen(tab);
    await tab
      .getByRole("alert")
      .getByText(/^The search took too long/)
      .waitFor();
    device.way.refuses = null;
  };
  const after = async () => [
    await reader.count(),
    (await shownIn(tab)).selected,
    await addressOf(),
  ];
  await refused(inAll);
  await search.fill("");
  await sleep(1_000);
  at.equal(
    await after(),
    [0, [], ""],
    "a refused search in files that the user clears opens nothing and leaves its entry",
  );
  const byField = new URLSearchParams(inAll);
  byField.set("files", "water");
  await refused(byField);
  await lineOf(tab, "A paper about water").click();
  await sleep(1_000);
  at.equal(
    await after(),
    [0, ["A paper about water"], `?entry=${inAll.get("entry")}`],
    "an entry chosen after a refused search in files leaves the search and opens nothing",
  );
}

async function everyPart(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [item, note, alone] = Array.from({ length: 3 }, () => newId<RecordId>()) as [
    RecordId,
    RecordId,
    RecordId,
  ];
  const filler = "A line that says little. ".repeat(60);
  await send(
    {
      type: "item.create",
      item,
      values: {
        type: "book",
        title: "Slow tides",
        creators: [{ role: "editor", family: "Okonkwo", given: "Ada" }],
        date: "2019-03",
        publisher: "Lantern Reach",
        place: "Verrin",
        abstract: "It measures the turbidity of an estuary.",
        edition: "Revised",
        series: "Shore papers",
        volume: "412",
        ISBN: "978-0-00-000000-2",
        url: "https://example.org/tides",
        shortTitle: "Ebb",
        callNumber: "QH 541",
        archive: "Depot nine",
        rights: "CC0",
        extra: "Printed on demand",
        citationKey: "okonkwo2019",
      },
    },
    { type: "item.tag", item, tag: "fieldwork", present: true, base: null },
    { type: "item.create", item: newId(), values: { type: "article", title: "Harbour walls" } },
    {
      type: "note.create",
      note,
      parent: item,
      values: {
        text: `<h1>Plan for the spring survey</h1><p>${filler}</p><p>The <b>still</b>ing basin &amp; its weir</p><p>caf&eacute; marl</p><style>phantom</style><table><tbody><tr><td>red</td><td>wood</td></tr></tbody></table>`,
      },
    },
    {
      type: "note.create",
      note: alone,
      parent: null,
      values: { text: `<p>Loose thoughts</p><p>${filler}</p><p>on quillwort</p>` },
    },
    {
      type: "attachment.create",
      attachment: newId(),
      parent: item,
      values: { title: "Gauge readings", url: "https://example.org/gauge" },
    },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const search = searchOf(tab);
  const none = tab.getByText("Nothing matches the words and tags.");
  const finds = async (all: string[], words: string, titles: string[], about: string) => {
    await search.fill("");
    await shows(tab, ...all);
    await search.fill(words);
    const found = async () => ((await none.count()) > 0 ? [] : (await calm(tab), titlesOf(tab)));
    await at.becomesEqual(found, titles, about);
  };
  const everything = ["Harbour walls", "Loose thoughts", "Slow tides"];
  const others =
    "tides 2019-03 revised shore papers 412 example.org/tides ebb qh 541 depot cc0 demand okonkwo2019";
  const parts = [
    ["lantern reach verrin", "the publisher and the place"],
    ["turbidity", "the abstract"],
    ["ada okonkwo", "a creator"],
    ["978-0-00", "a number"],
    ["fieldwork", "a tag"],
    [others, "every other field"],
    ["stilling", "a note below it, past a thousand letters and across its markup"],
    ["cafe marl", "a letter that the note writes as a reference"],
    ["red wood", "two cells of a table in the note"],
    ["gauge readings", "the title of a link below it"],
    ["okonkwo stilling gauge", "words of the item, its note and its link together"],
  ] as const;
  for (const [words, about] of parts) {
    await finds(everything, words, ["Slow tides"], `${about} finds the item`);
  }
  await finds(everything, "quillwort", ["Loose thoughts"], "a note alone is found by a late word");
  await finds(everything, "book", [], "the type of an item is not read");
  await finds(everything, "example.org/gauge", [], "the address of a file is not read");
  await finds(everything, "&amp;", [], "the markup of a note is not read");
  await finds(everything, "eacute", [], "the name of a reference in a note is not read");
  await finds(everything, "phantom", [], "what the reader of a note hides is not read");
  await finds(everything, "redwood", [], "two cells of a table are not one word");
  await at.named(tab, "a word of every part");

  await search.fill("");
  await select(tab, "Slow tides");
  await write(tab, "Publisher", "Marrow Press");
  await finds(everything, "marrow", ["Slow tides"], "a field is found as soon as it is typed");
  await finds(everything, "lantern", [], "the word that the field had is not found any more");
  await search.fill("");
  await select(tab, "Slow tides");
  const device = at.device(0);
  await device.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("scan-7.pdf", "The word is estuary")]);
  await press(tab, "Show scan-7.pdf");
  const title = paneOf(tab).getByLabel("Title", { exact: true }).first();
  await until("the file scan-7.pdf beside the list", async () => {
    return (await title.inputValue()) === "scan-7.pdf";
  });
  await write(tab, "Title", "Delta sheet");
  const spread = "words of the item, its note and the name of its file together";
  await finds(everything, "delta sheet", ["Slow tides"], "the title of a file finds its item");
  const byName = async (when: string) => {
    await finds(
      everything,
      "scan-7",
      ["Slow tides"],
      `so does its name under another title ${when}`,
    );
    await finds(everything, "okonkwo stilling scan-7", ["Slow tides"], `${spread} find it ${when}`);
  };
  await byName("while the file waits");
  await device.connect(tab, true);
  await synced(tab);
  await byName("after the sync");
  await send({ type: "record.trash", record: note, trashed: true, base: null });
  const late = "a note that went into the trash elsewhere no longer finds its item";
  await at.becomes(
    async () => {
      await search.fill("stilling");
      return (await none.count()) > 0;
    },
    (isGone) => isGone,
    late,
    "sync",
  );
  await search.fill("");
  await press(tab, "Trash");
  const trash = ["Plan for the spring survey"];
  await finds(trash, "stilling", trash, "the note is found in the trash by a word of its text");
  await finds(trash, "okonkwo", [], "the note in the trash is not found by a word of its item");
}

async function toRead(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "admins", fileEditing: "admins" });
  const { send } = await program(owner, "group");
  const [item, other, shelf] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const creators = Array.from({ length: 250 }, (_, n) => ({
    role: "author" as const,
    name: `Person ${n + 1}`,
  }));
  const values = { type: "book" as const, title: "A shared book", date: "2020", creators };
  await send(
    { type: "item.create", item, values },
    { type: "item.create", item: other, values: { type: "book", title: "Second" } },
    { type: "item.tag", item, tag: "shared", present: true, base: null },
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "item.collect", item, collection: shelf, present: true, base: null },
    { type: "item.link", item, other, present: true, base: null },
    {
      type: "attachment.create",
      attachment: newId(),
      parent: item,
      values: { title: "A page", url: "https://example.org/" },
    },
    {
      type: "note.create",
      note: newId(),
      parent: item,
      values: { text: "<p>A note to read</p>" },
    },
  );
  const device = at.device(0);
  const tab = await device.open(at.user);
  await tab.getByRole("button", { name: /^Group .* read only$/i }).click();
  await lineOf(tab, "A shared book").click();
  await paneOf(tab).getByText("2020", { exact: true }).waitFor();
  await paneOf(tab)
    .getByText(/^Added on .* by member /)
    .waitFor();
  await paneOf(tab).getByRole("button", { name: "Show Second" }).waitFor();
  await paneOf(tab).getByText("Shelf", { exact: true }).waitFor();
  const controls = () =>
    tab.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(
          ".library button, .library input, .library select, .library textarea, .side button",
        ),
      ]
        .map((one) => one.getAttribute("aria-label") ?? one.textContent)
        .sort(),
    );
  const around = [
    ...[
      "Added",
      "All entries",
      "Creator",
      "Export",
      "Search all fields, tags, notes and file names",
    ],
    ...["Title▴", "Trash", "Unfiled", "Year", "shared, 1 item"],
  ];
  await at.becomesEqual(
    controls,
    [
      ...around,
      "Show A note to read",
      "Show A page",
      "Show Second",
      "Show all 250 creators",
      "Top",
      "Files and notes 2",
      "Tags 1",
      "Related 1",
    ].sort(),
    "a library to read offers no way to edit",
  );
  await press(tab, "Show all 250 creators");
  await paneOf(tab).getByText("Person 250", { exact: true }).waitFor();
  await at.focused(tab, "after all creators are shown");
  await press(tab, "Show A page");
  await tab.locator("#pane-back").waitFor();
  await paneOf(tab).getByText("https://example.org/", { exact: true }).waitFor();
  await at.becomesEqual(
    controls,
    [...around, "‹ Back to A shared book"].sort(),
    "a link in a library to read has no field",
  );
  await tab.locator("#pane-back").click();
  await press(tab, "Show A note to read");
  await paneOf(tab).locator(".note-text").getByText("A note to read").waitFor();
  await at.becomesEqual(
    controls,
    [...around, "‹ Back to A shared book"].sort(),
    "a note in a library to read has no editor",
  );
  const drags = tab.locator('.library [draggable="true"], .side [draggable="true"]');
  at.equal(await drags.count(), 0, "nothing can be dragged in a library to read");
  await lineOf(tab, "A shared book").click();
  await tab.keyboard.press("Delete");
  await tab.getByRole("button", { name: "shared, 1 item" }).focus();
  await tab.keyboard.press("Shift+F10");
  await sleep(200);
  at.equal(await tab.getByRole("menu").count(), 0, "no key colours a tag in a library to read");
  await shelfOf(tab, "Shelf").focus();
  await tab.keyboard.press("Delete");
  await tab.keyboard.press("F2");
  await tab.keyboard.press("Shift+F10");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await sleep(500);
  const opened = (await tab.getByRole("dialog").count()) + (await tab.getByRole("menu").count());
  at.equal(opened, 0, "no key edits a library to read");
  await shows(tab, "A shared book", "Second");
  at.equal(await tab.locator(".status").innerText(), "2 entries", "no key tries to edit");
  await at.picture(tab, "read-only");
  await synced(tab);
}

async function withoutFiles(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "none" });
  const tab = await at.device(0).open(at.user);
  await tab.getByRole("button", { name: /^Group / }).click();
  await press(tab, "New item or file");
  await tab.getByRole("menuitem", { name: "Note", exact: true }).waitFor();
  const addFile = tab.getByRole("menuitem", { name: "File", exact: true });
  at.equal(await addFile.count(), 0, "no file from the menu");
  await tab.keyboard.press("Escape");
  await create(tab, "Book", "A book");
  await press(tab, "Add a link");
  await press(tab, "Cancel");
  at.equal(await tab.getByRole("button", { name: "Add files" }).count(), 0, "no file by a button");
  await drop(tab, ".drop", "Dropped.txt");
  await sleep(500);
  await create(tab, "Book", "Added after the drop");
  await shows(tab, "A book", "Added after the drop");
  await synced(tab);

  await press(tab, "My library");
  await create(tab, "Book", "A book with a file");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Paper.pdf", "The word is estuary")]);
  await synced(tab);
  await paneOf(tab).getByRole("button", { name: "Download Paper.pdf" }).waitFor();
  await searchOf(tab).fill("book");
  await tab.getByRole("button", { name: "Search in files" }).waitFor();
  at.device(0).way.edits = {
    what: /\/v1\/libraries$/,
    edit: (answer) => answer.replaceAll('"files":true', '"files":false'),
  };
  await at.device(0).connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await at.device(0).connect(tab, true);
  await tab
    .getByRole("button", { name: "Download Paper.pdf" })
    .waitFor({ state: "hidden", timeout: limits.sync });
  await searchOf(tab).fill("book");
  await shows(tab, "A book with a file");
  await at.becomesEqual(
    () => tab.getByRole("button", { name: "Search in files" }).count(),
    0,
    "no search in files without the right to read them",
  );
}

async function twoAtOnce(at: Trial): Promise<void> {
  const [one, other] = at.devices as [Device, Device];
  const first = await one.open(at.user);
  await create(first, "Book", "The first title");
  await synced(first);
  const second = await other.open(at.user);
  await select(second, "The first title");
  await other.connect(second, false);
  await write(second, "Title", "Written offline");
  await write(second, "Date", "2002");
  await write(first, "Title", "Written online");
  await until(
    "the title at the server",
    async () => {
      return (
        (await server.sql(`select count(*) from cells where value = '"Written online"'`)) === "1"
      );
    },
    "sync",
  );
  await other.connect(second, true);
  await lineOf(second, "Written online").waitFor();
  const pane = paneOf(second);
  await pane.getByText("A change of yours was not taken").waitFor();
  await write(second, "Extra", "x".repeat(70_000));
  await pane.getByText("This is too long. The server does not take it.").waitFor();
  await at.becomesEqual(
    () => pane.getByLabel("Date").inputValue(),
    "2002",
    "another field is not touched",
  );
  await at.picture(second, "not-taken");
  await press(second, "Decide");
  await second.getByRole("heading", { name: "Changes to decide" }).waitFor();
  await sleep(300);
  at.equal(await mayClose(second), false, "a text that is not saved holds the tab in any place");
  await until(
    "the date on the first device",
    async () => {
      return (await paneOf(first).getByLabel("Date").inputValue()) === "2002";
    },
    "sync",
  );

  const title = paneOf(first).getByLabel("Title", { exact: true });
  await title.fill("x".repeat(70_000));
  await title.press("Tab");
  await paneOf(first).getByText("This is too long. The server does not take it.").waitFor();
  await at.becomesEqual(
    () => title.getAttribute("aria-invalid"),
    "true",
    "a field says that it is wrong",
  );
  await at.picture(first, "too-long");
  await synced(first);
  const isKept = await first.evaluate(
    () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
  at.holds(isKept, "a tab with a text that is not stored objects to being closed");
  await create(first, "Book", "Another");
  await lineOf(first, "Written online").click();
  await until("the text that was not stored", async () => {
    return (await title.inputValue()).length === 70_000;
  });
  await title.fill("하");
  await title.evaluate((field) =>
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }),
    ),
  );
  at.equal(await title.inputValue(), "하", "a key of an input method does not end the text");
  await first.keyboard.press("Escape");
  await at.becomesEqual(
    () => title.inputValue(),
    "Written online",
    "Escape brings the stored value back",
  );
}

const books = (...titles: string[]): Sent[] =>
  titles.map((title) => ({ type: "item.create", item: newId(), values: { type: "book", title } }));

async function longList(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const titles = Array.from({ length: 300 }, (_, n) => `T${String(n).padStart(3, "0")}`);
  const notes = Array.from({ length: 5_001 }, () => newId<RecordId>());
  await send(
    { type: "collection.create", collection: newId(), parent: null, values: { name: "Shelf" } },
    ...books(...titles),
    ...notes.map((note): Sent => ({ type: "note.create", note, parent: null, values: {} })),
    ...notes.map((record): Sent => ({ type: "record.trash", record, trashed: true, base: null })),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await lineOf(tab, "T000").waitFor();
  const seen = () =>
    tab.evaluate(() => {
      const grid = document.querySelector<HTMLElement>("[role=grid]");
      const { left = 0, top = 0, bottom = 0 } = grid?.getBoundingClientRect() ?? {};
      const middle = document.elementFromPoint(left + 40, (top + bottom) / 2);
      const active = document.getElementById(grid?.getAttribute("aria-activedescendant") ?? "");
      const place = active?.getBoundingClientRect();
      return {
        middle: middle?.closest("tr[data-record]")?.querySelector("bdi")?.textContent ?? null,
        drawn: document.querySelectorAll("tr[data-record]").length,
        active: active?.querySelector("bdi")?.textContent ?? null,
        isVisible: place !== undefined && place.top >= top && place.bottom <= bottom + 1,
      };
    });
  const isActive = (title: string) => async () => {
    const { active, isVisible } = await seen();
    return active === title && isVisible;
  };
  at.holds((await seen()).drawn <= 100, "only the rows near the window are drawn", await seen());
  await gridOf(tab).evaluate((grid) => {
    grid.scrollTop = 200 * 28;
  });
  await until("a row after a long way", async () => /^T2/.test((await seen()).middle ?? ""));
  await gridOf(tab).focus();
  await tab.keyboard.press("End");
  await until("the last row in sight", isActive("T299"));
  await tab.keyboard.press("Home");
  await until("the first row in sight", isActive("T000"));
  await tab.keyboard.press("ArrowDown");
  await until("the second row", isActive("T001"));
  await send(...books("A new first row"));
  await lineOf(tab, "A new first row").waitFor();
  await until("the same row at another place", isActive("T001"));
  await tab.keyboard.press("ArrowDown");
  await until("the row after it", isActive("T002"));

  const keys = (...all: [key: string, shiftKey: boolean][]) =>
    tab.evaluate((all) => {
      const grid = document.querySelector<HTMLElement>("[role=grid]");
      grid?.focus();
      for (const [key, shiftKey] of all) {
        const event = { key, shiftKey, bubbles: true, cancelable: true };
        grid?.dispatchEvent(new KeyboardEvent("keydown", event));
      }
    }, all);
  await keys(["End", false], ["ArrowUp", true]);
  await tab.getByText("2 selected").waitFor();
  await until("the two last rows", async () => {
    return JSON.stringify(await selectedOf(tab)) === '["T298","T299"]';
  });
  await tab.evaluate(async () => {
    const seen = new Set<string>();
    window.seen = seen;
    const grid = document.querySelector("[role=grid]");
    const look = () => {
      if (grid?.ariaLabel?.endsWith("All entries")) {
        seen.add(document.querySelector(".drop .empty")?.textContent ?? "no word");
        seen.add(grid.ariaRowCount === "1" ? "no rows" : "rows");
      }
    };
    new MutationObserver(look).observe(document.body, {
      ...{ subtree: true, childList: true, attributes: true },
    });
    const one = (selector: string, text: string) =>
      [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
        element.textContent?.includes(text),
      );
    one("[role=treeitem]", "Shelf")?.click();
    for (let turn = 0; turn < 20; turn += 1) {
      await Promise.resolve();
    }
    one(".side button", "All entries")?.click();
  });
  await calm(tab);
  const words = () => tab.evaluate(() => [...(window.seen ?? [])].sort());
  await at.becomesEqual(words, ["no word", "rows"], "a place that was left does not come back");
  await shelfOf(tab, "Shelf").click();
  await tab.getByText(/^This collection is empty/).waitFor();
  await tab.getByRole("button", { name: "All entries", exact: true }).evaluate((place) => {
    place.click();
    const grid = document.querySelector<HTMLElement>("[role=grid]");
    for (const [key, shiftKey] of [
      ["Home", false],
      ["ArrowDown", true],
    ] as const) {
      const event = { key, shiftKey, bubbles: true, cancelable: true };
      grid?.dispatchEvent(new KeyboardEvent("keydown", event));
    }
  });
  await until("the two first rows of another place", async () => {
    return JSON.stringify(await selectedOf(tab)) === '["A new first row","T000"]';
  });
  at.holds(!(await words()).join().includes("empty"), "no list is called empty too early");

  await press(tab, "Trash");
  await tab.getByText("5,001 entries").waitFor();
  await gridOf(tab).focus();
  await tab.keyboard.press("Control+a");
  await tab.getByText("5,001 selected").waitFor();
  await tab.keyboard.press("Delete");
  await tab.getByText("Delete at most 5,000 entries at once.").waitFor();
  at.equal(await tab.getByRole("dialog").count(), 0, "a deletion of too many asks nothing");
}

async function asked(at: Trial, tab: Tab, wanted: readonly object[], about: string) {
  await press(tab, /^Changes to decide/);
  await tab.getByRole("heading", { name: "Changes to decide" }).waitFor();
  await at.becomesEqual<readonly object[]>(() => changesOf(tab, wanted.length), wanted, about);
}

async function changesOf(tab: Tab, changes: number) {
  const entries = tab.locator(".decide-entry");
  await until(`${changes} changes to decide`, async () => (await entries.count()) === changes);
  const found = [];
  for (let n = 0; n < changes; n += 1) {
    const entry = entries.nth(n);
    const why = await entry.locator("h3 + p").innerText();
    found.push({
      what: await entry.locator("h3").innerText(),
      why: why.replace(/ Made on .*$/, ""),
      values: await entry.locator("dd").allInnerTexts(),
      buttons: await entry.getByRole("button").allInnerTexts(),
    });
  }
  return found.toSorted((a, b) => (a.what + a.values[0] < b.what + b.values[0] ? -1 : 1));
}

async function giveUp(tab: Tab): Promise<void> {
  const entries = tab.locator(".decide-entry");
  for (let left = await entries.count(); left > 0; left -= 1) {
    await entries.first().getByRole("button", { name: "Give up my change" }).click();
    await entries.first().getByRole("button", { name: "Delete my version" }).click();
    await until("a change is given up", async () => (await entries.count()) === left - 1);
  }
  await tab.getByText("No change needs your decision.").waitFor();
  await press(tab, "My library");
  await gridOf(tab).waitFor();
}

async function lateDeletion(at: Trial): Promise<void> {
  const [one, other] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  await create(tab, "Article", "Rivers");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Rivers.pdf", "The word is estuary")]);
  await paneOf(tab).getByRole("button", { name: "Show Rivers.pdf" }).waitFor();
  await lineOf(tab, "Rivers").click();
  await press(tab, "Move to the trash");
  await create(tab, "Book", "Lakes");
  await lineOf(tab, "Lakes").click();
  await press(tab, "Move to the trash");
  await tab.getByText("1 entry moved to the trash").waitFor();
  for (const name of ["Bays", "Coves", "Deltas", "Fjords"]) {
    await create(tab, "Article", name);
    await paneOf(tab)
      .locator("input[type=file]")
      .setInputFiles([paper(`${name}.pdf`, "The word is estuary")]);
    await paneOf(tab)
      .getByRole("button", { name: `Show ${name}.pdf` })
      .waitFor();
  }
  await synced(tab);
  const second = await other.open(at.user);
  await synced(second);
  const restore = async (title: string) => {
    await press(second, "Trash");
    await lineOf(second, title).click();
    await press(second, "Restore");
    await lineOf(second, title).waitFor({ state: "hidden" });
    await synced(second);
  };
  await press(tab, "Trash");
  await lineOf(tab, "Lakes").click();
  await told(at.user, second, tab, () => restore("Lakes"));
  await shows(tab, "Rivers");
  await tab
    .locator(".content .alert")
    .getByText("The entry of this address is no longer in the trash.")
    .waitFor();
  at.equal(
    await tab
      .getByRole("button", { name: "Delete permanently", exact: true })
      .getAttribute("disabled"),
    "",
    "an entry that another device restores leaves nothing to delete in the trash",
  );

  await one.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await lineOf(tab, "Rivers").click();
  await press(tab, "Delete permanently");
  const dialog = tab.getByRole("dialog");
  await dialog.getByText("1 file or link").waitFor();
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await shows(tab);
  await restore("Rivers");
  await one.connect(tab, true);
  await until("a deletion that is refused", async () => (await undecided(tab)) > 0, "sync");
  await press(tab, "All entries");
  await told(at.user, tab, second, () => create(tab, "Book", "Added later"));
  await press(second, "All entries");
  await lineOf(second, "Added later").waitFor();
  for (const [device, name] of [
    [tab, "the device that deleted"],
    [second, "the device that restored"],
  ] as const) {
    await shows(device, "Added later", "Bays", "Coves", "Deltas", "Fjords", "Lakes", "Rivers");
    await select(device, "Rivers");
    const { text } = await downloaded(device, "Download Rivers.pdf");
    at.holds(text.includes("estuary"), "a restored item keeps its file", name);
  }

  const both = [
    [tab, "the device that deleted"],
    [second, "the device that changed"],
  ] as const;
  const unknown = "This device does not have the present version.";
  const buttons = ["Give up my change", "Copy my text"];
  const refused = (title: string) => ({
    what: `Permanent deletion of “${title}”`,
    why: "Another device changed it first.",
    values: ["deleted permanently", unknown],
    buttons,
  });
  await asked(at, tab, [refused("Rivers")], "a deletion after a restore is asked about");
  await giveUp(tab);

  const heldOf = async (name: string) => {
    const item = await lineOf(tab, name).getAttribute("data-record");
    const file = await server.sql(
      `select record_id from cells where field = 'parent' and value = '"${item}"'`,
    );
    const count = (table: string, where: string) =>
      server.sql(`select count(*) from ${table} where ${where}`);
    const records = `record_id in ('${item}', '${file}')`;
    return async () => ({
      lives: await count("cells", `${records} and field = 'purged' and value = 'false'`),
      cells: await count("cells", records),
      files: await count("files", `attachment_id = '${file}'`),
    });
  };
  const retitled = async (name: string, isFile: boolean) => {
    const title = isFile ? `${name} of the other.pdf` : `${name} of the other`;
    await select(second, name);
    if (isFile) {
      await press(second, `Show ${name}.pdf`);
      const shown = paneOf(second).getByLabel("Title", { exact: true }).first();
      const isThere = async () => (await shown.inputValue()) === `${name}.pdf`;
      await until(`the file ${name}.pdf beside the list`, isThere);
    }
    await write(second, "Title", title);
    return title;
  };
  const deleted = async (...names: string[]) => {
    for (const name of names) {
      await lineOf(tab, name).click();
      await press(tab, "Move to the trash");
      await lineOf(tab, name).waitFor({ state: "hidden" });
    }
    await press(tab, "Trash");
    await shows(tab, ...names);
    await gridOf(tab).focus();
    await tab.keyboard.press("Control+a");
    await tab.getByText("2 selected").waitFor();
    await press(tab, "Delete permanently");
    await dialog.getByText("2 files or links").waitFor();
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await tab.getByText("2 entries deleted permanently").waitFor();
    await shows(tab);
  };
  const ends = async (about: string, trash: string[], ...library: string[]) => {
    for (const [device, name] of both) {
      await press(device, "Trash");
      await shows(device, ...trash);
      await press(device, "All entries");
      await shows(device, ...library);
      await at.becomesEqual(
        () => undecided(device),
        0,
        `${about}: nothing is left to decide on ${name}`,
      );
    }
  };

  const later = "a title that changed after the deletion";
  const [deltas, fjords] = [await heldOf("Deltas"), await heldOf("Fjords")];
  await other.connect(second, false);
  await second.getByText("You are offline").waitFor();
  const lost = [await retitled("Deltas", false), await retitled("Fjords", true)];
  await deleted("Deltas", "Fjords");
  await synced(tab);
  await until("the deletion at the server", async () => (await fjords()).lives === "0", "sync");
  await other.connect(second, true);
  await until("two changes that are refused", async () => (await undecided(second)) > 0, "sync");
  const gone = lost.map((mine) => ({
    what: "Title of an entry that is no longer on this device",
    why: "The entry or the entry above it was deleted.",
    values: [mine, unknown],
    buttons,
  }));
  await asked(at, second, gone, later);
  await giveUp(second);
  const nothing = { lives: "0", cells: "2", files: "0" };
  await at.becomesEqual(
    async () => [await deltas(), await fjords()],
    [nothing, nothing],
    `${later}: the server has none`,
  );
  await ends(later, [], "Added later", "Bays", "Coves", "Lakes", "Rivers");

  const earlier = "a title that changed before the deletion";
  const [bays, coves] = [await heldOf("Bays"), await heldOf("Coves")];
  await one.connect(tab, false);
  await tab.getByText("You are offline").waitFor();
  await deleted("Bays", "Coves");
  const kept = [await retitled("Bays", false), await retitled("Coves", true)] as const;
  await until(
    "the titles at the server",
    async () => {
      const titles = kept.map((title) => `'"${title}"'`).join(", ");
      return (await server.sql(`select count(*) from cells where value in (${titles})`)) === "2";
    },
    "sync",
  );
  await told(at.user, tab, second, () => one.connect(tab, true));
  await until("two deletions that are refused", async () => (await undecided(tab)) > 0, "sync");
  await asked(at, tab, [refused(kept[0]), refused("Coves")], earlier);
  await giveUp(tab);
  for (const [device, on] of both) {
    await press(device, "Trash");
    await shows(device, kept[0], "Coves");
    for (const [title, file] of [
      [kept[0], "Bays.pdf"],
      ["Coves", kept[1]],
    ] as const) {
      await lineOf(device, title).click();
      const { text } = await downloaded(device, `Download ${file}`);
      at.holds(text.includes("estuary"), `${earlier}: ${title} keeps its file`, on);
    }
  }
  const held = async () => [await bays(), await coves()].map(({ lives, files }) => [lives, files]);
  await at.becomesEqual(held, Array(2).fill(["2", "1"]), `${earlier}: the server has all`);
  await ends(earlier, [kept[0], "Coves"], "Added later", "Lakes", "Rivers");
}

async function inParts(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [large, small, paper] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const items = [
    [large, "Many marks"],
    [small, "One file"],
  ] as const;
  const fileOf = (parent: RecordId, attachment = newId<RecordId>()): Sent => ({
    type: "attachment.create",
    attachment,
    parent,
    values: { title: "A file" },
  });
  const marks = Math.ceil(counts.purgedCells / 9);
  const values = {
    type: "highlight",
    color: "#ffd400",
    comment: "A comment",
    order: "0",
    page: "1",
    position: "{}",
    text: "A text",
  };
  await send(
    ...items.map(([item, title]): Sent => ({ type: "item.create", item, values: { title } })),
    ...items.map(
      ([record]): Sent => ({
        ...{ type: "record.trash", record, trashed: true, base: null },
      }),
    ),
    fileOf(small),
    fileOf(large, paper),
    ...Array.from(
      { length: marks },
      (): Sent => ({ type: "annotation.create", annotation: newId(), parent: paper, values }),
    ),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await press(tab, "Trash");
  await shows(tab, "Many marks", "One file");
  const dialog = tab.getByRole("dialog");
  const line = dialog.getByText("a part can remain if another device changes something meanwhile");
  await lineOf(tab, "One file").click();
  await press(tab, "Delete permanently");
  await dialog.getByText("1 file or link").waitFor();
  at.equal(await line.count(), 0, "a deletion in one command says nothing about parts");
  await press(tab, "Cancel");
  await lineOf(tab, "Many marks").click();
  await press(tab, "Delete permanently");
  await dialog.getByText(`${marks.toLocaleString("en")} annotations`).waitFor();
  await at.becomesEqual(() => line.count(), 1, "a deletion in parts says that a part can remain");
  await at.picture(tab, "deletion-in-parts");
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await lineOf(tab, "Many marks").waitFor({ state: "hidden", timeout: limits.sync });
  await shows(tab, "One file");
  await synced(tab);
  await until(
    "the deletion of every part at the server",
    async () => {
      const lives = `field = 'purged' and value = 'false' and record_id in ('${large}', '${paper}')`;
      const below = `field = 'parent' and value in ('"${large}"', '"${paper}"')`;
      const left = `select count(*) from cells where (${lives}) or (${below})`;
      return (await server.sql(left)) === "0";
    },
    "sync",
  );
  at.equal(await undecided(tab), 0, "the server refuses no part");
}

async function fullItem(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [item, other] = [newId<RecordId>(), newId<RecordId>()].sort() as [RecordId, RecordId];
  const tagged = (tag: string, present: boolean): Sent => ({
    type: "item.tag",
    item,
    tag,
    present,
    base: null,
  });
  await send(
    { type: "item.create", item, values: { title: "Full" } },
    { type: "item.create", item: other, values: { title: "Other" } },
    tagged("kept", true),
    ...Array.from({ length: counts.purgedCells - 4 }, (_, n) => tagged(`removed ${n}`, false)),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await select(tab, "Full");
  const pane = paneOf(tab);
  await pane.getByLabel("Add a tag").fill("one more");
  await pane.getByLabel("Add a tag").press("Enter");
  await pane.getByText("A change of yours was not taken").waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    () => pane.locator(".chip bdi").allInnerTexts(),
    ["kept"],
    "a full item does not show the tag that the server refused",
  );
  await at.picture(tab, "full-item");

  await select(tab, "Other");
  await press(tab, "Relate an item");
  const dialog = tab.getByRole("dialog");
  await dialog.getByLabel("Find an item").first().fill("full");
  await tab.getByRole("option", { name: "Full" }).waitFor();
  await press(tab, "Add");
  const related = pane.locator('section.part:has-text("Related items")');
  await related.getByText("A change of yours was not taken").waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    () => related.getByRole("button", { name: /^(Show|Remove the relation to) Full$/ }).count(),
    0,
    "the item where a relation to a full item was added does not show the relation",
  );
  await at.picture(tab, "full-item-relation");
  await press(tab, "Move to the trash");
  await press(tab, "Trash");
  await shows(tab, "Other");
  await lineOf(tab, "Other").click();
  const inTrash = pane.getByText("This entry is in the trash. Restore it to change it.");
  await inTrash.waitFor();
  await related.getByText("A change of yours was not taken").waitFor({ timeout: limits.sync });
  at.equal(
    await related.getByRole("button", { name: /^(Show|Remove the relation to) Full$/ }).count(),
    0,
    "the item in the trash does not show the relation that the server refused",
  );
  await at.picture(tab, "full-item-relation-in-trash");
  await push(tab, related.getByRole("button", { name: "Decide" }));
  await tab.getByRole("heading", { name: "Changes to decide" }).waitFor();
  const most = counts.purgedCells.toLocaleString("en");
  const why = `An entry holds at most ${most} fields, tags, collections and relations together, and a removed tag, collection or relation still counts. This entry has no room for one more.`;
  const buttons = ["Keep the version of the server", "Copy my text"];
  const refused = [
    { what: "Relation between “Full” and “Other”", why, values: ["added", "not there"], buttons },
    { what: "Tag “one more” on “Full”", why, values: ["added", "not there"], buttons },
  ];
  await at.becomesEqual<readonly object[]>(
    () => changesOf(tab, refused.length),
    refused,
    "the changes to decide name the limit of an entry",
  );
  const entries = tab.locator(".decide-entry");
  for (let left = refused.length; left > 0; left -= 1) {
    await entries.first().getByRole("button", { name: "Keep the version of the server" }).click();
    await entries.first().getByRole("button", { name: "Delete my version" }).click();
    await until("a change is dismissed", async () => (await entries.count()) === left - 1);
  }
  await tab.getByText("No change needs your decision.").waitFor();
  await press(tab, "My library");
  await press(tab, "Trash");
  await shows(tab, "Other");
  await lineOf(tab, "Other").click();
  await inTrash.waitFor();
  await at.becomesEqual(
    () => related.count(),
    0,
    "a dismissed relation is gone from the item in the trash",
  );
  await press(tab, "Restore");
  await shows(tab);
  await press(tab, "All entries");
  await select(tab, "Other");
  await related.waitFor();
  await at.becomesEqual(
    () => related.getByText("A change of yours was not taken").count(),
    0,
    "a dismissed relation is gone from the item where it was added",
  );
  await select(tab, "Full");
  await press(tab, "Remove the tag kept");
  await at.becomesEqual(() => pane.locator(".chip").count(), 0, "a full item lets a tag go");
  await press(tab, "Move to the trash");
  await press(tab, "Trash");
  await shows(tab, "Full");
  await lineOf(tab, "Full").click();
  await at.becomesEqual(
    () => server.sql(`select count(*) from cells where record_id = '${item}'`),
    String(counts.purgedCells),
    "a full item in the trash has as many cells as one command may delete",
  );
  await press(tab, "Delete permanently");
  await tab.getByRole("dialog").getByRole("button", { name: "Delete permanently" }).click();
  await lineOf(tab, "Full").waitFor({ state: "hidden", timeout: limits.sync });
  await synced(tab);
  await at.becomesEqual(
    () =>
      server.sql(
        `select string_agg(field || ' ' || value, ',') from cells where record_id = '${item}'`,
      ),
    "purged true",
    "the server has nothing of a full item after its deletion",
  );
  at.equal(await undecided(tab), 0, "the server refuses nothing else of a full item");
}

async function quickHands(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [item, shelf] = [newId<RecordId>(), newId<RecordId>()];
  const other = newId<RecordId>();
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "item.create", item, values: { type: "book", title: "Alpha to keep" } },
    { type: "item.create", item: other, values: { type: "book", title: "Beta wanted" } },
    {
      type: "item.create",
      item: newId(),
      values: {
        ...{ type: "book", title: "Gamma wanted" },
        creators: Array.from({ length: 40 }, (_, n) => ({ role: "author", name: `Person ${n}` })),
      },
    },
    { type: "item.tag", item, tag: "old", present: true, base: null },
    { type: "item.collect", item, collection: shelf, present: true, base: null },
    { type: "item.link", item, other, present: true, base: null },
    {
      type: "attachment.create",
      attachment: newId(),
      parent: item,
      values: { title: "A page", url: "https://example.org/" },
    },
    ...books("Zeta to go"),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await lineOf(tab, "Zeta to go").click();
  await tab.getByRole("button", { name: "Move to the trash", exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await shows(tab, "Alpha to keep", "Beta wanted", "Gamma wanted");
  await select(tab, "Alpha to keep");
  const pane = paneOf(tab);
  await pane.getByLabel("Add a tag").focus();
  await tab.keyboard.type("new");
  await tab.keyboard.press("Enter");
  await tab.keyboard.press("Tab");
  await pane.getByRole("button", { name: "Remove the tag new" }).waitFor();
  for (const name of [
    "Remove the tag old",
    "Remove from the collection Shelf",
    "Remove the relation to Beta wanted",
    "Move A page to the trash",
  ]) {
    const button = pane.getByRole("button", { name });
    await button.evaluate((button) => {
      button.click();
      button.click();
    });
    await button.waitFor({ state: "hidden" });
  }
  await pane.getByLabel("Type").evaluate((select) => {
    for (const value of ["thesis", "report"]) {
      (select as HTMLSelectElement).value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await until("the newest type", async () => {
    return (await pane.getByLabel("Type").inputValue()) === "report";
  });
  await synced(tab);
  await sleep(1_000);
  at.equal(await undecided(tab), 0, "two quick clicks are no conflict");

  await searchOf(tab).fill("wanted");
  await shows(tab, "Beta wanted", "Gamma wanted");
  await searchOf(tab).press("Enter");
  await tab.keyboard.press("Delete");
  await sleep(500);
  await shows(tab, "Beta wanted", "Gamma wanted");
  await pane.getByText("Select an entry to see it here.").waitFor();
  await searchOf(tab).fill("");
  await tab.getByRole("button", { name: "new, 1 item" }).click();
  await shows(tab, "Alpha to keep");
  await select(tab, "Alpha to keep");
  await press(tab, "Remove the tag new");
  await shows(tab);
  await gridOf(tab).focus();
  await tab.keyboard.press("Delete");
  await sleep(500);
  await press(tab, "Clear the tags");
  await shows(tab, "Alpha to keep", "Beta wanted", "Gamma wanted");
  await select(tab, "Gamma wanted");
  await pane.getByRole("button", { name: "Show all 40 creators" }).press("Enter");
  await until("the focus in the first new name", () =>
    pane
      .getByLabel("Name of creator 31")
      .evaluate((name) => name === document.activeElement)
      .catch(() => false),
  );
}

const laterSaves = (device: Device): Promise<void> =>
  device.context.addInitScript(() => {
    const { postMessage } = BroadcastChannel.prototype;
    const late: (() => void)[] = [];
    Object.assign(window, {
      sendSaves: () => {
        Reflect.deleteProperty(window, "keepsSaves");
        for (const send of late.splice(0)) {
          send();
        }
      },
    });
    BroadcastChannel.prototype.postMessage = function (message) {
      const send = () => postMessage.call(this, message);
      if (message.is === "asked" && message.ask.do === "edit" && "keepsSaves" in window) {
        late.push(send);
      } else {
        send();
      }
    };
  });

const keepSaves = (tab: Tab) => tab.evaluate(() => Object.assign(window, { keepsSaves: true }));
const sendSaves = (tab: Tab) => tab.evaluate(() => window.sendSaves?.());

async function withLateSaves(at: Trial): Promise<Tab> {
  const device = at.device(0);
  await synced(await device.open(at.user));
  await laterSaves(device);
  const tab = await device.newTab();
  await isOpen(tab);
  return tab;
}

async function entryParts(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [item, other, alone] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const values = {
    type: "article" as const,
    title: "Tides by parts",
    publication: "Shore papers",
    volume: "12",
    issue: "3",
    pages: "41-58",
    date: "2021",
    abstract: "A line that says little. ".repeat(40),
    url: "https://example.org/tides",
  };
  await send(
    { type: "item.create", item, values },
    { type: "item.create", item: other, values: { type: "book", title: "Moon tables" } },
    {
      type: "item.create",
      item: alone,
      values: { type: "article", title: "Tides alone", abstract: values.abstract },
    },
    { type: "item.tag", item, tag: "shore", present: true, base: null },
    { type: "item.link", item, other, present: true, base: null },
    {
      type: "attachment.create",
      attachment: newId(),
      parent: item,
      values: { title: "A page", url: "https://example.org/" },
    },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const parts = pane.getByRole("navigation", { name: "Parts of this entry" });
  const isAt = (name: string) => focusIsAt(tab, name);
  const named = async () =>
    (await parts.getByRole("button").allInnerTexts()).map((name) => name.replace(/\s+/g, " "));
  const focusName = () =>
    tab.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      const own =
        element !== null && "labels" in element ? (element as HTMLInputElement).labels : null;
      const text =
        element?.getAttribute("aria-label") ?? own?.[0]?.textContent ?? element?.textContent;
      return (text ?? "").replace(/\s+/g, " ").trim();
    });
  const body = pane.locator(".pane-body");
  const scrolled = () => body.evaluate((body) => body.scrollTop);
  const partIn = (heading: string) =>
    pane.evaluate((pane, heading) => {
      const isIn = (one: Element | null | undefined, around: Element | null) => {
        const { top, bottom } = one?.getBoundingClientRect() ?? new DOMRect();
        const box = around?.getBoundingClientRect() ?? new DOMRect();
        return top >= box.top - 1 && bottom <= Math.min(box.bottom, innerHeight) + 1;
      };
      const shown = [...pane.querySelectorAll("h3")].find((one) => one.textContent === heading);
      const { left, right, top, bottom } = shown?.getBoundingClientRect() ?? new DOMRect();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return {
        isFocused: shown !== undefined && shown === document.activeElement,
        isSeen:
          isIn(pane.querySelector("nav"), pane) &&
          isIn(shown, pane) &&
          hit !== null &&
          shown?.contains(hit) === true,
      };
    }, heading);
  for (const [width, height] of [
    [1280, 800],
    [480, 720],
  ] as const) {
    const about = `in a window of ${width} by ${height}`;
    await tab.setViewportSize({ width, height });
    await select(tab, "Tides by parts");
    await gridOf(tab).focus();
    await tab.keyboard.press("Enter");
    await at.becomesEqual(
      () => isAt("Top"),
      true,
      `Enter on a row puts the focus on the parts of its entry, ${about}`,
    );
    at.equal(
      await named(),
      ["Top", "Files and notes 1", "Tags 1", "Related 1"],
      `the parts of an entry say how much each holds, ${about}`,
    );
    const stops: string[] = [];
    for (let pressed = 0; pressed < 4; pressed += 1) {
      await tab.keyboard.press("Tab");
      stops.push(await focusName());
    }
    at.equal(
      stops,
      ["Files and notes 1", "Tags 1", "Related 1", "Type"],
      `Tab leads from Top through each part to the type, ${about}`,
    );
    const back: string[] = [];
    for (let pressed = 0; pressed < 4; pressed += 1) {
      await tab.keyboard.press("Shift+Tab");
      back.push(await focusName());
    }
    at.equal(
      back,
      ["Related 1", "Tags 1", "Files and notes 1", "Top"],
      `Shift+Tab leads from the type back through each part to Top, ${about}`,
    );
    for (const [name, heading, next] of [
      ["Files and notes 1", "Files, links and notes", "Show A page"],
      ["Tags 1", "Tags", "Remove the tag shore"],
      ["Related 1", "Related items", "Show Moon tables"],
    ] as const) {
      await parts.getByRole("button", { name, exact: true }).focus();
      await tab.keyboard.press("Enter");
      await at.becomesEqual(
        () => partIn(heading),
        { isFocused: true, isSeen: true },
        `Enter on ${name} shows its part beside the parts and puts the focus on its heading, ${about}`,
      );
      await tab.keyboard.press("Tab");
      await at.becomesEqual(
        () => isAt(next),
        true,
        `Tab after ${name} goes into its part, ${about}`,
      );
    }
    await parts.getByRole("button", { name: "Top", exact: true }).click();
    const type = pane.getByLabel("Type", { exact: true });
    await at.becomesEqual(
      async () => [await isAt("Type"), await inWindow(type), await scrolled()],
      [true, true, 0],
      `a click on Top scrolls the entry to its start and puts the focus on the type, ${about}`,
    );
  }
  const second = await at.device(1).open(at.user);
  await synced(second);
  const related = pane.getByRole("button", { name: "Show Moon tables", exact: true });
  const toTrash = async (title: string) => {
    await lineOf(second, title).click();
    await told(at.user, second, tab, async () => {
      await press(second, "Move to the trash");
      await lineOf(second, title).waitFor({ state: "hidden" });
    });
  };
  await toTrash("Moon tables");
  await at.becomesEqual(
    async () => [await named(), await related.count()],
    [["Top", "Files and notes 1", "Tags 1", "Related 0"], 0],
    "Related counts no item in the trash, while the entry stays open",
    "sync",
  );
  await toTrash("Tides by parts");
  await toTrash("Tides alone");
  await press(tab, "Trash");
  await lineOf(tab, "Tides by parts").click();
  await pane.getByText("This entry is in the trash. Restore it to change it.").waitFor();
  await at.becomesEqual(
    named,
    ["Top", "Files and notes 1", "Tags 1"],
    "an entry in the trash names no related item while that item is in the trash too",
  );
  await body.evaluate((body) => body.scrollTo({ top: body.scrollHeight }));
  await parts.getByRole("button", { name: "Top", exact: true }).focus();
  await tab.keyboard.press("Enter");
  const shownType = () =>
    pane.evaluate((pane) => {
      const label = [...pane.querySelectorAll("label")].find((one) => one.textContent === "Type");
      const type = label === undefined ? null : document.getElementById(label.htmlFor);
      const { top, bottom } = type?.getBoundingClientRect() ?? new DOMRect();
      return {
        isFocused: type !== null && type === document.activeElement,
        isSeen: bottom > top && top >= 0 && bottom <= innerHeight,
      };
    });
  await at.becomesEqual(
    async () => [await shownType(), await scrolled()],
    [{ isFocused: true, isSeen: true }, 0],
    "Top puts the focus on the type of an entry in the trash, in a window of 480 by 720",
  );
  await tab.setViewportSize({ width: 480, height: 160 });
  await tab.evaluate(() => {
    const content = document.querySelector(".content");
    const bar = document.querySelector(".pane .parts");
    if (content !== null && bar !== null) {
      content.scrollTop += bar.getBoundingClientRect().bottom + 20 - innerHeight;
    }
  });
  at.equal(
    (await shownType()).isSeen,
    false,
    "the type is below a window of 480 by 160 that shows the bar of the parts at its lower edge",
  );
  await parts.getByRole("button", { name: "Top", exact: true }).click();
  await at.becomesEqual(
    shownType,
    { isFocused: true, isSeen: true },
    "a click on Top brings the type into a window of 480 by 160 and puts the focus on it",
  );
  await press(second, "Trash");
  await lineOf(second, "Moon tables").click();
  await told(at.user, second, tab, async () => {
    await press(second, "Restore");
    await lineOf(second, "Moon tables").waitFor({ state: "hidden" });
  });
  await at.becomesEqual(
    async () => [await named(), await related.count()],
    [["Top", "Files and notes 1", "Tags 1", "Related 1"], 1],
    "a related item that comes back from the trash counts again, while the entry stays open",
    "sync",
  );
  await tab.setViewportSize({ width: 480, height: 720 });
  await lineOf(tab, "Tides alone").click();
  await pane.getByText("Tides alone", { exact: true }).waitFor();
  at.equal(
    await parts.count(),
    0,
    "an entry in the trash without files, tags and relations has no bar",
  );
  await gridOf(tab).focus();
  await tab.keyboard.press("Enter");
  await at.becomesEqual(
    () => isAt("The selected entry"),
    true,
    "Enter on the row of an entry in the trash without a control puts the focus on the entry",
  );
  at.holds(
    await body.evaluate((body) => body.scrollTop === 0 && body.scrollHeight > body.clientHeight),
    "the entry without a control is longer than its place in a window of 480 by 720",
  );
  await tab.keyboard.press("PageDown");
  await at.becomes(
    scrolled,
    (top) => top > 0,
    "Page Down shows more of an entry in the trash without a control, in a window of 480 by 720",
  );
}

async function fieldKeys(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  await send(
    { type: "collection.create", collection: newId(), parent: null, values: { name: "Shelf" } },
    ...books("Alpha"),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const { keyboard } = tab;
  const pane = paneOf(tab);
  const isAt = (name: string) => focusIsAt(tab, name);
  await select(tab, "Alpha");

  const abstract = pane.getByLabel("Abstract", { exact: true });
  await abstract.focus();
  await keyboard.type("first line");
  await keyboard.press("Enter");
  await keyboard.type("second line");
  await at.becomesEqual(
    () => abstract.inputValue(),
    "first line\nsecond line",
    "Enter in the abstract begins a line",
  );
  await keyboard.press("Shift+Enter");
  await at.becomesEqual(() => mayClose(tab), true, "Shift+Enter in the abstract saves it");
  at.equal(
    [await abstract.inputValue(), await isAt("Abstract")],
    ["first line\nsecond line", true],
    "Shift+Enter in the abstract adds no line and keeps the focus",
  );
  const extra = pane.getByLabel("Extra", { exact: true });
  await extra.focus();
  await keyboard.type("one");
  await keyboard.press("Enter");
  await keyboard.type("two");
  await keyboard.press("Shift+Enter");
  await at.becomesEqual(
    async () => [await extra.inputValue(), await mayClose(tab)],
    ["one\ntwo", true],
    "Enter in Extra begins a line and Shift+Enter saves it",
  );
  const rights = pane.getByLabel("Rights", { exact: true });
  await rights.focus();
  await keyboard.type("one");
  await keyboard.press("Shift+Enter");
  await keyboard.type("two");
  await keyboard.press("Enter");
  await at.becomesEqual(
    async () => [await rights.inputValue(), await mayClose(tab)],
    ["one\ntwo", true],
    "Shift+Enter in Rights begins a line and Enter saves it",
  );
  const title = pane.getByLabel("Title", { exact: true });
  await title.focus();
  await keyboard.press("End");
  await keyboard.type(" two");
  await keyboard.press("Enter");
  await at.becomesEqual(() => titlesOf(tab), ["Alpha two"], "Enter in the title saves it");
  at.equal(await title.inputValue(), "Alpha two", "Enter in the title begins no line");

  await shelfOf(tab, "Shelf").click();
  await keyboard.press("F2");
  await tab.getByRole("dialog").waitFor();
  await keyboard.type("Rack");
  await keyboard.press("Enter");
  await at.becomesEqual(
    () => shelfOf(tab, "Rack").count(),
    1,
    "a name typed into the dialog replaces the old name",
  );
  at.equal(await undecided(tab), 0, "no change is refused");
  await synced(tab);
}

async function keysAfterNew(at: Trial): Promise<void> {
  const tab = await withLateSaves(at);
  const { keyboard } = tab;
  const menu = tab.getByRole("menu");
  await tab.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen, keepsSaves: true });
    const look = () => {
      for (const one of document.querySelectorAll("[role=menu], dialog[open]")) {
        seen.add(one.getAttribute("aria-label") ?? one.tagName);
      }
    };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
  });
  await tab.getByRole("button", { name: "New item or file", exact: true }).click();
  await choose(tab, "Book");
  await menu.waitFor({ state: "detached" });
  await tab.evaluate(() => window.seen?.clear());
  await keyboard.type("A b");
  await keyboard.press("Enter");
  await sendSaves(tab);
  await at.becomesEqual(
    () => titlesOf(tab),
    ["Untitled"],
    "keys typed while a new item is made make no other entry",
  );
  await synced(tab);
  at.equal(
    await tab.evaluate(() => [...(window.seen ?? [])]),
    [],
    "keys typed while a new item is made open no menu and no dialog",
  );
  at.equal(await selectedOf(tab), [], "keys typed while a new item is made leave it unselected");

  const isInList = () => focusIsAt(tab, "Entries in All entries");
  await lineOf(tab, "Untitled").click();
  await gridOf(tab).focus();
  await keepSaves(tab);
  await keyboard.press("Shift+F10");
  await choose(tab, "Move to the trash");
  await menu.waitFor({ state: "detached" });
  at.equal(await isInList(), true, "the list has the focus again after a choice of its menu");
  await keyboard.press("Enter");
  await at.becomesEqual(
    () => focusIsAt(tab, "Top"),
    true,
    "Enter opens the entry from the list while a choice of its menu runs",
  );
  await gridOf(tab).focus();
  await keyboard.press("Tab");
  at.equal(await isInList(), false, "Tab leaves the list while a choice of its menu runs");
  await sendSaves(tab);
  await shows(tab);
  await synced(tab);
}

const marksOf = (tab: Tab) => tab.locator(".reader-list li[data-row]");

async function read(tab: Tab, marks: number): Promise<void> {
  await tab.getByRole("dialog", { name: "Rivers.pdf" }).waitFor();
  await tab.locator('.page[data-page="0"][data-drawn] p.only-read').waitFor({ state: "attached" });
  await until(`${marks} marks in the list`, async () => (await marksOf(tab).count()) === marks);
}

async function highlight(tab: Tab): Promise<void> {
  await tab
    .getByRole("toolbar", { name: "Tools" })
    .getByRole("button", { name: "Highlight", exact: true })
    .click();
  const [left, top, width] = await tab.locator('.page[data-page="0"]').evaluate((page) => {
    const { left, top, width } = page.getBoundingClientRect();
    return [left, top, width] as const;
  });
  const point = width / 612;
  await tab.mouse.move(left + 73 * point, top + 68 * point);
  await tab.mouse.down();
  await tab.mouse.move(left + 150 * point, top + 68 * point, { steps: 6 });
  await tab.mouse.up();
}

async function inReader(at: Trial): Promise<void> {
  const [one, other] = at.devices as [Device, Device];
  const tab = await one.open(at.user);
  await synced(tab);
  const { keyboard } = tab;
  const pane = paneOf(tab);
  const isBack = (device: Tab, how: string) =>
    until(`the focus on the button that opened the file, ${how}`, () =>
      focusIsAt(device, "Open Rivers.pdf"),
    );
  await create(tab, "Article", "Rivers");
  for (const file of [
    paper("Rivers.pdf", "The word is estuary"),
    { name: "Notes.txt", mimeType: "text/plain", buffer: Buffer.from("Plain words") },
  ]) {
    await pane.locator("input[type=file]").setInputFiles([file]);
    await pane.getByRole("button", { name: `Download ${file.name}` }).waitFor();
  }
  const opens = await pane.getByRole("button", { name: /^Open / }).allInnerTexts();
  at.equal(opens.length, 1, "only a PDF opens in the reader");
  const plain = await downloaded(tab, "Download Notes.txt");
  at.equal(plain, { name: "Notes.txt", text: "Plain words" }, "another file is downloaded");
  await pane.getByRole("button", { name: "Keep offline: Rivers.pdf" }).waitFor();

  await pane.getByRole("button", { name: "Open Rivers.pdf" }).click();
  await watchFocus(tab);
  await read(tab, 0);
  await highlight(tab);
  await read(tab, 1);
  await at.picture(tab, "9-reader");
  await tab.getByRole("button", { name: "Close the file" }).click();
  await isBack(tab, "after a click");

  await keyboard.press("Enter");
  await read(tab, 1);
  await keyboard.press("c");
  await keyboard.press("Control+Shift+ArrowRight");
  await tab.locator(".selected polygon").first().waitFor({ state: "attached" });
  await keyboard.press("u");
  await read(tab, 2);
  await keyboard.press("Delete");
  await tab.getByText("In the trash, 1").waitFor();
  await tabUntil(tab, "Close the file", "Shift+Tab");
  await keyboard.press("Enter");
  await isBack(tab, "after a key");
  at.equal(await tab.evaluate(() => window.lost ?? []), [], "the focus was never lost");
  at.equal(await tab.getByRole("dialog").count(), 0, "the reader is closed");
  await synced(tab);

  const second = await other.open(at.user);
  await synced(second);
  await select(second, "Rivers");
  await paneOf(second).getByRole("button", { name: "Open Rivers.pdf" }).click();
  await read(second, 2);
  await second.getByRole("button", { name: "Close the file" }).click();
  await isBack(second, "on the other device");
  await second.keyboard.press("Enter");
  await read(second, 2);
  await told(at.user, tab, second, () => press(tab, "Move Rivers.pdf to the trash"));
  const gone = { state: "detached", timeout: limits.sync } as const;
  await second.locator("dialog.reader").waitFor(gone);
  at.equal(
    await second.evaluate(() => new URLSearchParams(location.search).has("read")),
    false,
    "the address follows a file that sync takes away",
  );
  await second
    .locator(".content .alert")
    .getByText("The file of this address does not open in the reader.")
    .waitFor();
  await until("the focus on the list when the file went away", () =>
    focusIsAt(second, "Entries in All entries"),
  );
  await press(second, "Trash");
  await shows(second, "Rivers.pdf", "The");

  await lineOf(tab, "Rivers").click();
  await press(tab, "Move to the trash");
  await press(tab, "Trash");
  await shows(tab, "Rivers", "Rivers.pdf", "The");
  await lineOf(tab, "Rivers").click();
  await press(tab, "Delete permanently");
  const dialog = tab.getByRole("dialog");
  await dialog.getByText("2 files or links").waitFor();
  await dialog.getByText("2 annotations").waitFor();
  await told(at.user, tab, second, async () => {
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await shows(tab);
  });
  await lineOf(second, "Rivers").waitFor(gone);
  await shows(second);
  await press(second, "All entries");
  await shows(second);
  await synced(second);
  for (const device of [tab, second]) {
    at.equal(await undecided(device), 0, "the server refuses no deletion");
    await press(device, "Trash");
    await shows(device);
  }

  await press(tab, "All entries");
  await tab.locator(".library > input[type=file]").setInputFiles([paper("Lone.pdf", "It stands")]);
  await lineOf(tab, "Lone.pdf").waitFor();
  await synced(tab);
  const { library } = await program(at.user);
  const to = await programOf(at.user);
  await until(
    "the text of Lone.pdf at the server",
    async () => {
      const found = await call(to, "search", { params: { library }, query: { q: "stands" } });
      return found.ok && found.answer.attachments.length === 1;
    },
    "sync",
  );
  await askLibraries(second);
  await searchOf(second).fill("stands");
  await press(second, "Search in files");
  const results = (n: number) => `${n === 1 ? "1 entry" : `${n} entries`} with “stands” in a file`;
  await second.getByRole("heading", { name: results(1) }).waitFor();
  await lineOf(second, "Lone.pdf").click();
  await paneOf(second).getByRole("button", { name: "Open Lone.pdf" }).click();
  await second.getByRole("dialog", { name: "Lone.pdf" }).waitFor();
  await lineOf(tab, "Lone.pdf").click();
  await told(at.user, tab, second, () => press(tab, "Move to the trash"));
  const screen = async () => {
    const { list, selected } = await shownIn(second);
    const reader = await second.locator("dialog.reader").count();
    const address = new URLSearchParams(await second.evaluate(() => location.search));
    return { list, selected, reader, address: [...address.keys()] };
  };
  const after = { list: results(0), selected: [], reader: 0, address: ["in", "files"] };
  await at.becomesEqual(
    async () => ({
      ...(await screen()),
      lost: await second.getByText("The entry of this address is in the trash or deleted.").count(),
    }),
    { ...after, lost: 1 },
    "sync that trashes a file found from the trash closes it",
    "sync",
  );
  await sleep(500);
  await second.reload();
  await isOpen(second);
  await at.becomesEqual(screen, after, "a reload after sync trashed a file found from the trash");
}

async function inTheAddress(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const shared = { type: "collection.create", parent: null, values: { name: "Shared shelf" } };
  await (await program(owner, "group")).send({ ...shared, collection: newId() } as Sent);
  const { send } = await program(at.user);
  const [shelf, inner, alpha] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const beta = newId<RecordId>();
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "collection.create", collection: inner, parent: shelf, values: { name: "Inner" } },
    ...[alpha, beta].flatMap((item, n): Sent[] => [
      { type: "item.create", item, values: { type: "book", title: n === 0 ? "Alpha" : "Beta" } },
      { type: "item.collect", item, collection: inner, present: true, base: null },
    ]),
  );
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  const addressOf = () => tab.evaluate(() => location.search);
  const placeOf = () =>
    tab.evaluate(() => ({
      library: document.querySelector(".content .heading h1")?.textContent,
      list: document.querySelector(".library-list .toolbar h2")?.textContent,
      selected: [...document.querySelectorAll('tr[aria-selected="true"] .line-title bdi')].map(
        ({ textContent }) => textContent,
      ),
      reader: document.querySelector("dialog.reader")?.getAttribute("aria-label") ?? null,
      tree: [...document.querySelectorAll("[role=treeitem]")].map((row) =>
        row.getAttribute("aria-label"),
      ),
      lost:
        [...document.querySelectorAll(".content .alert")]
          .find((alert) => alert.querySelector("h2")?.textContent === "This place is gone")
          ?.querySelector("p")?.textContent ?? null,
    }));
  const isAt = (about: string, place: object) =>
    at.becomes(
      placeOf,
      (found) => JSON.stringify({ ...found, ...place }) === JSON.stringify(found),
      about,
    );
  const mine = ["Shelf", "Inner"];
  const all = { list: "All entries", selected: [], reader: null };
  const inInner = { library: "My library", list: "Inner", selected: ["Alpha"], tree: mine };
  at.equal(await addressOf(), "", "the first place keeps the plain address");

  await shelfOf(tab, "Shelf").press("ArrowRight");
  await shelfOf(tab, "Inner").click();
  await lineOf(tab, "Alpha").click();
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Rivers.pdf", "Estuary")]);
  await paneOf(tab).getByRole("button", { name: "Open Rivers.pdf" }).click();
  await read(tab, 0);
  const reading = await addressOf();
  at.holds(
    ["collection", "entry", "read"].every((key) => new URLSearchParams(reading).has(key)),
    "the address names the collection, the entry and the file",
    reading,
  );
  await tab.reload();
  await isAt("a reload keeps the library, the collection, the entry and the reader", {
    ...inInner,
    reader: "Rivers.pdf",
  });
  await read(tab, 0);
  await tab.goBack();
  await isAt("Back closes the reader", { ...inInner, reader: null });
  await lineOf(tab, "Beta").click();
  await at.becomes(
    addressOf,
    (found) => new URLSearchParams(found).get("entry") === beta,
    "the address follows a choice below the reader",
  );
  await tab.goForward();
  await read(tab, 0);
  await isAt("Forward opens the reader again", { ...inInner, reader: "Rivers.pdf" });
  await tab.getByRole("button", { name: "Close the file" }).click();
  await isAt("the reader closes to its entry", { ...inInner, reader: null });
  const atAlpha = await addressOf();
  await tab.goBack();
  await isAt("Back goes to the place before the collection", { ...all, tree: mine });
  await tab.goForward();
  await isAt("Forward comes back to the entry", { ...inInner, reader: null });
  at.equal(await addressOf(), atAlpha, "the closed reader left no step of its own");

  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await isAt("a click on a group shows its library", { library: "Group of the trial", ...all });
  await shelfOf(tab, "Shared shelf").click();
  await isAt("the group has a collection", { list: "Shared shelf" });
  await tab.goBack();
  await isAt("Back stays in the group", { library: "Group of the trial", ...all });
  await tab.goBack();
  await isAt("Back leaves the group for the place in My library", inInner);
  await tab.goForward();
  await isAt("Forward goes to the group again", { library: "Group of the trial", ...all });
  await tab.getByRole("button", { name: /^My library/ }).click();
  await isAt("My library opens where it was, with the same collections open", inInner);
  await lineOf(tab, "Alpha").click();
  for (let n = 0; n < 241; n += 1) {
    await tab.keyboard.press(n % 2 === 0 ? "ArrowDown" : "ArrowUp");
  }
  await isAt("a held arrow key ends on its row", { ...inInner, selected: ["Beta"] });
  await at.becomes(
    addressOf,
    (found) => new URLSearchParams(found).get("entry") === beta,
    "the address follows a held arrow key to its last row",
  );
  await tab.reload();
  await isAt("a reload after a held arrow key shows its last row", {
    ...inInner,
    selected: ["Beta"],
  });

  await tab.locator(".not-offline").waitFor({ state: "detached", timeout: limits.sync });
  at.offline();
  for (const [address, place] of [
    ["?in=trash", { list: "Trash" }],
    [atAlpha, inInner],
  ] as const) {
    const about = `a start offline opens the place of ${address}`;
    const isLoaded = await tab.goto(`${device.site.origin}/${address}`).then(
      () => true,
      () => false,
    );
    at.holds(isLoaded, about);
    await isOpen(tab);
    await isAt(about, place);
  }
  await at.online();
  await synced(tab);

  await send({ type: "record.trash", record: alpha, trashed: true, base: null });
  await askLibraries(tab);
  await linesOf(tab)
    .filter({ hasText: "Alpha" })
    .waitFor({ state: "detached", timeout: limits.sync });
  await isAt("an entry that sync takes away leaves its collection shown and says so", {
    ...inInner,
    selected: [],
    lost: "The entry of this address is in the trash or deleted.",
  });
  await at.becomesEqual(
    addressOf,
    `?collection=${inner}`,
    "the address follows an entry that sync takes away",
  );
  await tab.goto(`${device.site.origin}/${atAlpha}`);
  await isAt("an entry in the trash leaves its collection shown and says so", {
    ...inInner,
    selected: [],
    lost: "The entry of this address is in the trash or deleted.",
  });
  at.equal(await addressOf(), `?collection=${inner}`, "the address names the place that is shown");
  const inTrash = `?in=trash&entry=${alpha}`;
  await tab.goto(`${device.site.origin}/${inTrash}`);
  await isAt("an entry in the trash is chosen in the trash", {
    list: "Trash",
    selected: ["Alpha"],
  });
  const trashedBy = await server.sql(
    `select command_id from cells where record_id = '${alpha}' and field = 'trashed' order by number desc limit 1`,
  );
  await send({
    type: "record.trash",
    record: alpha,
    trashed: false,
    base: trashedBy as CommandId,
  });
  await askLibraries(tab);
  await linesOf(tab)
    .filter({ hasText: "Alpha" })
    .waitFor({ state: "detached", timeout: limits.sync });
  await isAt(
    "an entry that sync takes out of the trash is not chosen there, and the trash says so",
    {
      list: "Trash",
      selected: [],
      lost: "The entry of this address is no longer in the trash.",
    },
  );
  await at.becomesEqual(
    addressOf,
    "?in=trash",
    "the address follows an entry that sync takes out of the trash",
  );
  at.equal(
    await paneOf(tab).getByLabel("Title", { exact: true }).count(),
    0,
    "an entry that sync takes out of the trash is not edited beside it",
  );
  await tab.goto(`${device.site.origin}/${inTrash}`);
  await isAt("an entry that left the trash is not chosen in the trash, and the trash says so", {
    list: "Trash",
    selected: [],
    lost: "The entry of this address is no longer in the trash.",
  });
  await at.becomesEqual(
    addressOf,
    "?in=trash",
    "the address leaves out an entry that left the trash",
  );

  await tab.goto(`${device.site.origin}/?collection=${inner}`);
  await isAt("the collection is shown again", { ...inInner, selected: [] });
  const trashInner = async (trashed: boolean) => {
    const base = await cellOf(inner, "trashed");
    await send({ type: "record.trash", record: inner, trashed, base });
    await askLibraries(tab);
    await shelfOf(tab, "Inner").waitFor({
      state: trashed ? "detached" : "visible",
      timeout: limits.sync,
    });
  };
  const goneFor =
    "The collection of this address is in the trash or deleted. This is the whole library.";
  await lineOf(tab, "Beta").click();
  await at.becomes(
    addressOf,
    (found) => new URLSearchParams(found).get("entry") === beta,
    "the address names Beta in Inner",
  );
  const atBeta = await addressOf();
  await trashInner(true);
  await isAt("a collection that sync takes away for a moment leaves for the whole library", {
    ...all,
    lost: goneFor,
  });
  await trashInner(false);
  await isAt("a collection that comes back brings its place back", {
    ...inInner,
    selected: ["Beta"],
    lost: null,
  });
  await at.becomesEqual(addressOf, atBeta, "the address comes back with its collection");
  await trashInner(true);
  await isAt("a collection that goes again leaves again", { ...all, lost: goneFor });
  await searchOf(tab).click();
  await tab.keyboard.type("Be");
  await shows(tab, "Beta");
  await trashInner(false);
  await sleep(1_000);
  at.equal(
    [(await placeOf()).list, await searchOf(tab).inputValue(), await addressOf()],
    ["All entries", "Be", ""],
    "a collection that comes back after the user typed elsewhere leaves the place of the typing",
  );
  await tab.goto(`${device.site.origin}/`);
  await isAt("All entries comes before the collection", { ...all, lost: null });
  await shelfOf(tab, "Inner").click();
  await lineOf(tab, "Beta").click();
  await at.becomesEqual(addressOf, atBeta, "the address names Beta in Inner again");
  await trashInner(true);
  await isAt("the collection goes after a step from All entries", { ...all, lost: goneFor });
  await tab.goBack();
  await isAt("Back to the step before the collection drops the notice", { ...all, lost: null });
  await trashInner(false);
  await sleep(1_000);
  at.equal(
    [(await placeOf()).list, (await placeOf()).selected, await addressOf()],
    ["All entries", [], ""],
    "a collection that comes back after Back to the same address stays behind",
  );
  await tab.goto(`${device.site.origin}/?collection=${inner}`);
  await isAt("the collection is shown once more", { ...inInner, selected: [] });
  await trashInner(true);
  await isAt("a collection that sync takes away leaves the whole library shown and says so", {
    library: "My library",
    ...all,
    lost: "The collection of this address is in the trash or deleted. This is the whole library.",
  });
  await at.becomesEqual(addressOf, "", "the address follows a collection that sync takes away");
  await tab.goto(`${device.site.origin}/${atAlpha}`);
  await isAt("a collection in the trash leaves the whole library shown and says so", {
    library: "My library",
    ...all,
    lost: "The collection of this address is in the trash or deleted. This is the whole library.",
  });
  await tab.goto(`${device.site.origin}/?library=${newId()}&in=trash`);
  await isAt("a library that is not there leaves My library shown and says so", {
    library: "My library",
    ...all,
    lost: "The library of this address is not among yours. This is My library.",
  });
  at.equal(await addressOf(), "", "the address names the place that is shown");
}

const shownIn = (tab: Tab) =>
  tab.evaluate(() => ({
    library: document.querySelector(".content .heading h1")?.textContent,
    list: document.querySelector(".library-list .toolbar h2")?.textContent,
    selected: [...document.querySelectorAll('tr[aria-selected="true"] .line-title bdi')].map(
      ({ textContent }) => textContent,
    ),
    many:
      [...document.querySelectorAll(".library-list .status span")]
        .map(({ textContent }) => textContent)
        .find((text) => text?.endsWith(" selected")) ?? null,
    canTrash:
      document.querySelector<HTMLButtonElement>('.toolbar-actions [aria-label="Move to the trash"]')
        ?.disabled === false,
    tree: [...document.querySelectorAll("[role=treeitem]")].map((row) =>
      row.getAttribute("aria-label"),
    ),
    dialog: document.querySelector("dialog.dialog h2")?.textContent ?? null,
    typed:
      document.querySelector<HTMLTextAreaElement>("dialog.dialog[open] textarea")?.value ?? null,
    named: document.querySelector<HTMLInputElement>("dialog.dialog[open] input")?.value ?? null,
    asks: document.querySelector("dialog.dialog[open] .dialog-discard") !== null,
  }));

const isShown = (at: Trial, tab: Tab, about: string, place: object) =>
  at.becomes(
    () => shownIn(tab),
    (found) => JSON.stringify({ ...found, ...place }) === JSON.stringify(found),
    about,
  );

async function pastWork(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const { send } = await program(at.user);
  const [shelf, inner] = [newId<RecordId>(), newId<RecordId>()];
  const [alpha, beta] = [newId<RecordId>(), newId<RecordId>()];
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "collection.create", collection: inner, parent: null, values: { name: "Inner" } },
    ...[alpha, beta].flatMap((item, n): Sent[] => [
      { type: "item.create", item, values: { type: "book", title: n === 0 ? "Alpha" : "Beta" } },
      { type: "item.collect", item, collection: inner, present: true, base: null },
    ]),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const addressOf = () => tab.evaluate(() => location.search);

  await shelfOf(tab, "Shelf").click();
  await isShown(at, tab, "a collection without entries", { list: "Shelf", selected: [] });
  await shelfOf(tab, "Inner").click();
  await isShown(at, tab, "a collection with two entries", { list: "Inner", selected: [] });
  await tab
    .getByRole("searchbox", { name: "Search all fields, tags, notes and file names" })
    .focus();
  await tab.keyboard.press("ArrowDown");
  await tab.keyboard.press("ControlOrMeta+a");
  await isShown(at, tab, "every entry of the collection is chosen", {
    list: "Inner",
    selected: ["Alpha", "Beta"],
    many: "2 selected",
    canTrash: true,
  });
  await tab.goBack();
  await isShown(at, tab, "Back to a place without an entry chooses nothing", {
    list: "Shelf",
    selected: [],
    many: null,
    canTrash: false,
  });
  await tab.goForward();
  await isShown(at, tab, "Forward to a place without an entry chooses nothing", {
    list: "Inner",
    selected: [],
    many: null,
    canTrash: false,
  });

  const identifiers = "10.1000/one\n10.1000/two";
  const lookUp = async () => {
    await press(tab, "New item or file");
    await choose(tab, "By DOI, ISBN, PMID or arXiv id");
    await tab.getByLabel("Identifiers, one on each line").fill(identifiers);
  };
  const atInner = await addressOf();
  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await isShown(at, tab, "a click on a group shows it", { library: "Group of the trial" });
  const inGroup = await addressOf();
  const typedIn = { dialog: "By DOI, ISBN, PMID or arXiv id", typed: identifiers };
  const goBack = () => tab.getByRole("button", { name: "Go back", exact: true }).click();
  const discards = async (about: string, library: string, address: string) => {
    await isShown(at, tab, about, { library, ...typedIn, asks: true });
    await tab.getByRole("button", { name: "Discard it", exact: true }).click();
    await isShown(at, tab, `Discard it closes the dialog of identifiers in ${library}`, {
      library,
      dialog: null,
    });
    await sleep(1_000);
    at.equal(await addressOf(), address, `the question in ${library} keeps the address`);
  };
  await lookUp();
  await tab.goBack();
  await isShown(at, tab, "Back over typed identifiers asks first and keeps their library", {
    library: "Group of the trial",
    ...typedIn,
    asks: true,
  });
  await goBack();
  await isShown(at, tab, "Go back keeps the typed identifiers", {
    library: "Group of the trial",
    ...typedIn,
    asks: false,
  });
  await tab.goBack();
  await isShown(at, tab, "Back over typed identifiers asks again", { ...typedIn, asks: true });
  await tab.goBack();
  await isShown(at, tab, "a second Back over the question keeps the typed identifiers", {
    library: "Group of the trial",
    ...typedIn,
    asks: false,
  });
  await sleep(1_000);
  at.equal(await addressOf(), inGroup, "the address stays at the library of the dialog");
  await tab.goBack();
  await discards("Back asks before it drops typed identifiers", "Group of the trial", inGroup);
  await tab.goBack();
  await isShown(at, tab, "Back without a dialog goes back", {
    library: "My library",
    list: "Inner",
  });
  await lookUp();
  await tab.goForward();
  await discards("Forward over typed identifiers asks first", "My library", atInner);
  await tab.goForward();
  await isShown(at, tab, "Forward without a dialog goes forward", {
    library: "Group of the trial",
  });

  await press(tab, "New collection");
  await tab.getByRole("dialog", { name: "New collection" }).getByLabel("Name").fill("Water");
  await tab.goBack();
  await isShown(at, tab, "Back asks first about a typed name", {
    library: "Group of the trial",
    dialog: "New collection",
    named: "Water",
    asks: true,
  });
  await tab.getByRole("button", { name: "Go back", exact: true }).click();
  await isShown(at, tab, "going back to the name keeps the dialog and its library", {
    library: "Group of the trial",
    named: "Water",
    asks: false,
  });
  at.equal(await addressOf(), inGroup, "the address stays at the library of the typed name");
  await tab.goBack();
  await isShown(at, tab, "Back asks again", { asks: true });
  await tab.getByRole("button", { name: "Discard it", exact: true }).click();
  await isShown(at, tab, "a discarded name closes its dialog and keeps the place", {
    library: "Group of the trial",
    dialog: null,
  });
  await sleep(1_000);
  at.equal(await addressOf(), inGroup, "the address stays after a discarded name");
  await tab.goBack();
  await isShown(at, tab, "the next Back goes back", { library: "My library", list: "Inner" });
  await tab.goForward();
  await isShown(at, tab, "the group has no new collection", {
    library: "Group of the trial",
    tree: [],
  });
}

async function eachAccount(at: Trial): Promise<void> {
  const second = `${at.user}b`;
  await server.addUser(second);
  await group(at.user, second, { libraryEditing: "members", fileEditing: "members" });
  const [shelf, inner, gamma, delta] = [
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
  ];
  await (await program(at.user, "group")).send(
    {
      type: "collection.create",
      collection: shelf,
      parent: null,
      values: { name: "Shared shelf" },
    },
    {
      type: "collection.create",
      collection: inner,
      parent: shelf,
      values: { name: "Shared inner" },
    },
    { type: "item.create", item: gamma, values: { type: "book", title: "Gamma" } },
    { type: "item.collect", item: gamma, collection: inner, present: true, base: null },
  );
  await (await program(second)).send({
    type: "item.create",
    item: delta,
    values: { type: "book", title: "Delta" },
  });
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  const addressOf = () => tab.evaluate(() => location.search);
  const names = (record: RecordId) => async () =>
    new URLSearchParams(await addressOf()).get("entry") === record;

  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await shelfOf(tab, "Shared shelf").press("ArrowRight");
  await shelfOf(tab, "Shared inner").click();
  await lineOf(tab, "Gamma").click();
  await at.becomes(names(gamma), (is) => is, "the address names the entry of the group");
  await tab.getByRole("button", { name: /^My library/ }).click();
  await at.becomes(
    addressOf,
    (found) => !new URLSearchParams(found).has("library"),
    "the address is in My library",
  );
  await press(tab, "Switch account");
  await tab.getByRole("heading", { name: "Choose an account" }).waitFor();
  await device.signIn(tab, second);
  await synced(tab);
  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await isShown(at, tab, "another account opens the group at its first place", {
    library: "Group of the trial",
    list: "All entries",
    selected: [],
    tree: ["Shared shelf"],
  });

  // In Firefox under Playwright a page whose reload the user stopped reloads no more, so this comes last.
  await tab.getByRole("button", { name: /^My library/ }).click();
  await select(tab, "Delta");
  await at.becomes(names(delta), (is) => is, "the address names the chosen entry");
  const atDelta = await addressOf();
  const title = paneOf(tab).getByLabel("Title", { exact: true });
  await title.fill("x".repeat(70_000));
  await title.press("Tab");
  await paneOf(tab).getByText("This is too long. The server does not take it.").waitFor();
  const asked: string[] = [];
  tab.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await tab.getByRole("button", { name: "Switch account", exact: true }).click();
  await until("the question of the browser", async () => asked.length === 1);
  await sleep(1_000);
  await isShown(at, tab, "a switch that the user cancels keeps the entry", {
    library: "My library",
    selected: ["Delta"],
  });
  at.equal(await addressOf(), atDelta, "a switch that the user cancels keeps the address");
}

async function afterSignOut(at: Trial): Promise<void> {
  const guest = `${at.user}guest`;
  await server.addUser(guest);
  for (const [n, way] of (["chosen", "reloaded"] as const).entries()) {
    const device = at.device(n);
    const tab = await device.open(at.user);
    await synced(tab);
    const addressOf = () => tab.evaluate(() => location.search);
    await press(tab, "Switch account");
    await tab.getByRole("heading", { name: "Choose an account" }).waitFor();
    await device.signIn(tab, guest, false);
    await synced(tab);
    await press(tab, "Unfiled");
    await press(tab, "Trash");
    await isShown(at, tab, "the tab without the box is in its trash", { list: "Trash" });
    await at.becomesEqual(addressOf, "?in=trash", "the address names the trash");
    if (way === "reloaded") {
      await tab.reload();
    } else {
      await press(tab, "Sign out");
      const question = tab.getByRole("dialog", { name: "Sign out?" });
      await question.getByRole("button", { name: "Sign out", exact: true }).click();
      await tab.getByRole("heading", { name: "Choose an account" }).waitFor();
      await tab.getByRole("button", { name: /^Account / }).click();
    }
    await synced(tab);
    await isShown(
      at,
      tab,
      `the stored account ${way} after a tab without the box is at its first place`,
      {
        library: "My library",
        list: "All entries",
      },
    );
    await at.becomesEqual(addressOf, "", `the address of the stored account ${way} is plain`);
    if (way === "chosen") {
      await tab.goBack();
      await sleep(1_000);
      await isShown(at, tab, "Back does not go to a place of the account before", {
        library: "My library",
        list: "All entries",
      });
      await at.becomesEqual(addressOf, "", "the address after Back is plain");
    }
  }
}

async function joinedElsewhere(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  const device = at.device(0);
  const first = await device.open(at.user);
  await synced(first);
  await first.close();
  const made = await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const { library } = await program(at.user, "group");
  for (const way of ["joined on another device", "joined again"]) {
    const list = device.way.hold(/^GET \/v1\/libraries$/);
    const tab = await device.newTab(`/?library=${library}`);
    await list.caught;
    await sleep(2_000);
    at.equal(
      await tab.getByText("This place is gone").count(),
      0,
      `a link to a group ${way} waits for the server`,
    );
    at.holds(
      (await tab.evaluate(() => location.search)) === `?library=${library}`,
      `the link to a group ${way} waits in the address`,
    );
    list.release();
    await isShown(at, tab, `a link to a group ${way} opens the group`, {
      library: "Group of the trial",
      list: "All entries",
    });
    at.equal(
      await tab.evaluate(() => location.search),
      `?library=${library}`,
      `the address keeps the link to a group ${way}`,
    );
    at.equal(
      await tab.getByText("This place is gone").count(),
      0,
      `a link to a group ${way} says nothing is gone`,
    );
    if (way === "joined again") {
      break;
    }
    const groups = await stage.groupsOf(owner);
    const member = await server.sql(`select id from users where username = '${at.user}'`);
    await groups("DELETE", `/${made}/members/${member}`);
    await tab.getByText("You no longer reach Group of the trial").waitFor({ timeout: limits.sync });
    await synced(tab);
    await tab.close();
    await groups("PUT", `/${made}/members/${member}`, { role: "member" });
  }
}

async function madeElsewhere(at: Trial): Promise<void> {
  const device = at.device(0);
  const first = await device.open(at.user);
  await synced(first);
  await first.close();
  const { library, send } = await program(at.user);
  const fresh = newId<RecordId>();
  await send({
    type: "collection.create",
    collection: fresh,
    parent: null,
    values: { name: "Fresh" },
  });
  const changes = device.way.hold(new RegExp(`^GET .*/${library}/changes$`));
  const tab = await device.newTab(`/?collection=${fresh}`);
  await changes.caught;
  await sleep(2_000);
  at.equal(
    await tab.getByText("This place is gone").count(),
    0,
    "a link to a collection made elsewhere waits for sync",
  );
  at.equal(
    await tab.evaluate(() => location.search),
    `?collection=${fresh}`,
    "the link to a collection made elsewhere waits in the address",
  );
  changes.release();
  await isShown(at, tab, "a link to a collection made elsewhere opens it", { list: "Fresh" });
  at.equal(
    await tab.getByText("This place is gone").count(),
    0,
    "a link to a collection made elsewhere says nothing is gone",
  );

  await tab.close();
  const other = await at.device(1).open(at.user);
  await synced(other);
  await create(other, "Article", "A new paper");
  await paneOf(other)
    .locator("input[type=file]")
    .setInputFiles([paper("New.pdf", "New words")]);
  await paneOf(other).getByRole("button", { name: "Open New.pdf" }).click();
  await other.getByRole("dialog", { name: "New.pdf" }).waitFor();
  const linkOf = () => other.evaluate(() => location.search);
  await until("the address of New.pdf", async () =>
    new URLSearchParams(await linkOf()).has("read"),
  );
  const link = await linkOf();
  await synced(other);
  const later = device.way.hold(new RegExp(`^GET .*/${library}/changes$`));
  const late = await device.newTab(`/${link}`);
  await later.caught;
  await sleep(2_000);
  at.equal(
    [
      await late.getByText("This place is gone").count(),
      await late.evaluate(() => location.search),
    ],
    [0, link],
    "a link to a paper made elsewhere waits for sync in the address",
  );
  later.release();
  await at.becomesEqual(
    () => late.getByRole("dialog", { name: "New.pdf" }).count(),
    1,
    "a link to a paper made elsewhere opens its file",
    "sync",
  );
  at.equal(
    await late.getByText("This place is gone").count(),
    0,
    "a link to a paper made elsewhere says nothing is gone",
  );

  await synced(late);
  await device.connect(late, false);
  await late.getByText("You are offline").waitFor();
  await other.getByRole("button", { name: "Close the file" }).click();
  await create(other, "Article", "A newer paper");
  await paneOf(other)
    .locator("input[type=file]")
    .setInputFiles([paper("Newer.pdf", "Newer words")]);
  await paneOf(other).getByRole("button", { name: "Open Newer.pdf" }).click();
  await other.getByRole("dialog", { name: "Newer.pdf" }).waitFor();
  const before = new URLSearchParams(link).get("read");
  await until("the address of Newer.pdf", async () => {
    const read = new URLSearchParams(await linkOf()).get("read");
    return read !== null && read !== before;
  });
  const newer = await linkOf();
  await synced(other);
  const offline = await device.newTab(`/${newer}`);
  await isOpen(offline);
  await sleep(2_000);
  at.equal(
    [
      await offline.getByText("This place is gone").count(),
      await offline.evaluate(() => location.search),
    ],
    [0, newer],
    "a link to a paper made elsewhere waits in a second tab of a device that is offline",
  );
  await device.connect(offline, true);
  await say(late, true);
  await at.becomesEqual(
    () => offline.getByRole("dialog", { name: "Newer.pdf" }).count(),
    1,
    "a link to a paper made elsewhere opens its file once the device is online again",
    "sync",
  );
  at.equal(
    await offline.getByText("This place is gone").count(),
    0,
    "a link opened offline beside another tab says nothing is gone",
  );
}

async function leftBehind(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [first, second, third] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const [alpha, one, two, gamma] = [
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
  ];
  await send(
    { type: "collection.create", collection: first, parent: null, values: { name: "First" } },
    { type: "collection.create", collection: second, parent: null, values: { name: "Second" } },
    { type: "collection.create", collection: third, parent: null, values: { name: "Third" } },
    ...(
      [
        [alpha, "Alpha", first],
        [one, "Beta One", first],
        [gamma, "Gamma", first],
        [two, "Beta Two", second],
      ] as const
    ).flatMap(([item, title, collection]): Sent[] => [
      { type: "item.create", item, values: { type: "book", title } },
      { type: "item.collect", item, collection, present: true, base: null },
    ]),
    { type: "item.link", item: alpha, other: two, present: true, base: null },
  );
  const device = at.device(0);
  const tab = await device.open(at.user);
  await synced(tab);
  const addressOf = () => tab.evaluate(() => location.search);
  const names = (record: RecordId) => async () =>
    new URLSearchParams(await addressOf()).get("entry") === record;
  const pane = paneOf(tab);
  const selectedOf = () =>
    tab.evaluate(() =>
      [...document.querySelectorAll('tr[aria-selected="true"] .line-title bdi')].map(
        ({ textContent }) => textContent ?? "",
      ),
    );
  const inFirst = async () => {
    await shelfOf(tab, "First").click();
    await lineOf(tab, "Alpha").click();
    await at.becomes(names(alpha), (is) => is, "the address names Alpha in First");
  };

  await inFirst();
  await shelfOf(tab, "Second").click();
  await lineOf(tab, "Beta Two").click({ button: "right" });
  await tab.getByRole("menu").waitFor();
  await tab.goBack();
  await isShown(at, tab, "Back from an open menu shows Alpha in First", {
    list: "First",
    selected: ["Alpha"],
  });
  await sleep(500);
  at.equal(await tab.getByRole("menu").count(), 0, "an arrival closes the menu of a row");
  const left = tab.getByRole("menuitem", { name: "Move to the trash", exact: true });
  if ((await left.count()) > 0) {
    await left.click();
  }
  await shelfOf(tab, "Second").click();
  await calm(tab);
  await at.becomesEqual(() => titlesOf(tab), ["Beta Two"], "Beta Two stays in Second");
  await press(tab, "Trash");
  await calm(tab);
  await at.becomesEqual(() => titlesOf(tab), [], "the menu of a row left trashes nothing");

  await inFirst();
  await shelfOf(tab, "Second").click();
  await lineOf(tab, "Beta Two").click();
  await at.becomes(names(two), (is) => is, "the address names Beta Two in Second");
  const atTwo = await addressOf();
  await pane.locator("input[type=file]").setInputFiles([paper("Two.pdf", "The word is weir")]);
  await pane.getByRole("button", { name: "Open Two.pdf" }).waitFor();
  const linkForm = tab.getByRole("dialog", { name: "Add a link" });
  const addLink = () => pane.getByRole("button", { name: "Add a link", exact: true }).click();
  const atBetaTwo = { list: "Second", selected: ["Beta Two"] };
  await addLink();
  await linkForm.waitFor();
  await tab.goBack();
  await isShown(at, tab, "Back closes the form of a link and keeps its entry", {
    ...atBetaTwo,
    dialog: null,
  });
  await sleep(500);
  at.equal(await addressOf(), atTwo, "Back that closes a form keeps the address");
  const url = "https://example.org/beta-two";
  await addLink();
  await linkForm.getByLabel("Web address").fill(url);
  await tab.goBack();
  await isShown(at, tab, "Back asks first about a typed web address", {
    ...atBetaTwo,
    asks: true,
  });
  await tab.getByRole("button", { name: "Go back", exact: true }).click();
  await linkForm.getByRole("button", { name: "Add", exact: true }).click();
  await linkForm.waitFor({ state: "detached" });
  await synced(tab);
  await at.becomesEqual(
    () =>
      server.sql(
        `select value from cells where field = 'parent' and record_id in
           (select record_id from cells where field = 'url' and value = '"${url}"')`,
      ),
    `"${two}"`,
    "a link added after Back belongs to the entry that its form was opened for",
  );
  at.equal(await addressOf(), atTwo, "a form that stayed keeps the address");
  await tab.goBack();
  await isShown(at, tab, "the next Back moves", { list: "First", selected: ["Alpha"] });
  await tab.goForward();
  await isShown(at, tab, "Forward shows Beta Two again", atBetaTwo);
  const toolbar = tab.getByRole("toolbar", { name: "Actions for the selection" });
  const picker = tab.getByRole("dialog", { name: "Add to collection" });
  await toolbar.getByRole("button", { name: "Add to collection", exact: true }).click();
  await picker.waitFor();
  await tab.goBack();
  await isShown(at, tab, "Back closes the picker of a collection and keeps its entry", {
    ...atBetaTwo,
    dialog: null,
  });
  await sleep(500);
  at.equal(await addressOf(), atTwo, "Back that closes a picker keeps the address");
  await toolbar.getByRole("button", { name: "Add to collection", exact: true }).click();
  await picker.getByRole("option", { name: /^Third/ }).click();
  await picker.getByRole("button", { name: "Add", exact: true }).click();
  await picker.waitFor({ state: "detached" });
  await synced(tab);
  const membersOf = (collection: RecordId) => () =>
    server.sql(
      `select string_agg(record_id::text, ',' order by record_id::text) from cells
       where field = 'collection:${collection}' and value = 'true'`,
    );
  await at.becomesEqual(
    membersOf(third),
    two,
    "the picker after Back adds the entry that it was opened for",
  );
  at.equal(
    await membersOf(first)(),
    [alpha, one, gamma].toSorted().join(","),
    "the collection that a related item is shown from does not hold it",
  );
  at.equal(await membersOf(second)(), two, "the collection left behind keeps its entry");

  const reader = tab.getByRole("dialog", { name: "Two.pdf" });
  const inAll = { list: "All entries", selected: ["Beta Two"] };
  await inFirst();
  await pane.getByRole("button", { name: "Show Beta Two" }).click();
  await isShown(at, tab, "a related item is shown in All entries", inAll);
  await at.becomesEqual(addressOf, `?entry=${two}`, "the address of a related item is All entries");
  await pane.getByRole("button", { name: "Open Two.pdf" }).click();
  await reader.waitFor();
  await tab.goBack();
  await reader.waitFor({ state: "detached" });
  await isShown(at, tab, "Back from the file of a related item keeps it in All entries", inAll);
  await tab.goBack();
  await isShown(at, tab, "Back from a related item shows the entry it was shown from", {
    list: "First",
    selected: ["Alpha"],
  });
  await tab.goForward();
  await isShown(at, tab, "Forward shows the related item again", inAll);
  await tab.goForward();
  await reader.waitFor();
  await sleep(500);
  await tab.reload();
  await isOpen(tab);
  await at.becomesEqual(() => reader.count(), 1, "a reload opens the file of a related item again");
  at.equal(
    await tab.getByText("This place is gone").count(),
    0,
    "a reload of the file of a related item says nothing is gone",
  );
  await tab.getByRole("button", { name: "Close the file" }).click();
  await isShown(at, tab, "the reloaded related item is in All entries", inAll);

  await inFirst();
  await shelfOf(tab, "Second").click();
  await searchOf(tab).fill("Beta");
  await shows(tab, "Beta Two");
  await tab.goBack();
  await isShown(at, tab, "Back shows First", { list: "First" });
  await calm(tab);
  await at.becomesEqual(
    async () => [await searchOf(tab).inputValue(), await selectedOf()],
    ["", ["Alpha"]],
    "Back to First clears the words and chooses the entry of its address",
  );
  await lineOf(tab, "Beta One").click({ modifiers: ["ControlOrMeta"] });
  const chosen = await selectedOf();
  await tab
    .getByRole("toolbar", { name: "Actions for the selection" })
    .getByRole("button", { name: "Move to the trash" })
    .click();
  await searchOf(tab).fill("");
  await press(tab, "Trash");
  await calm(tab);
  await at.becomesEqual(
    () => titlesOf(tab),
    chosen.toSorted(),
    "the trash holds only the entries that the list showed chosen",
  );
  for (const title of chosen) {
    await lineOf(tab, title).click();
    await tab
      .getByRole("toolbar", { name: "Actions for the selection" })
      .getByRole("button", { name: "Restore" })
      .click();
    await lineOf(tab, title).waitFor({ state: "detached" });
  }
  await sleep(500);
  at.equal(
    await tab.getByText("This place is gone").count(),
    0,
    "a restore from the list says nothing is gone",
  );

  await shelfOf(tab, "First").click();
  await lineOf(tab, "Gamma").click();
  await at.becomes(names(gamma), (is) => is, "the address names Gamma in First");
  const atGamma = await addressOf();
  await tab
    .getByRole("toolbar", { name: "Actions for the selection" })
    .getByRole("button", { name: "Remove from this collection" })
    .click();
  await lineOf(tab, "Gamma").waitFor({ state: "detached" });
  await synced(tab);
  await tab.goto(`${device.site.origin}/${atGamma}`);
  await isShown(at, tab, "a link to an entry that left its collection chooses nothing", {
    list: "First",
    selected: [],
    many: null,
    canTrash: false,
  });
  await at.becomesEqual(
    () =>
      tab.evaluate(
        () =>
          [...document.querySelectorAll(".content .alert")]
            .find((alert) => alert.querySelector("h2")?.textContent === "This place is gone")
            ?.querySelector("p")?.textContent ?? null,
      ),
    "The entry of this address is not in this list.",
    "a link to an entry that left its collection says so",
  );
  await at.becomesEqual(
    addressOf,
    `?collection=${first}`,
    "the address leaves out an entry that is not in the list",
  );
}

async function besideMenu(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const item = newId<RecordId>();
  await send(
    { type: "collection.create", collection: newId(), parent: null, values: { name: "Rack" } },
    { type: "collection.create", collection: newId(), parent: null, values: { name: "Shelf" } },
    { type: "item.create", item, values: { type: "book", title: "Alpha" } },
    { type: "item.create", item: newId(), values: { type: "book", title: "Beta" } },
    { type: "item.create", item: newId(), values: { type: "book", title: "Gamma to go" } },
    { type: "item.tag", item, tag: "old", present: true, base: null },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await shows(tab, "Alpha", "Beta", "Gamma to go");
  const { keyboard } = tab;
  const menu = tab.getByRole("menu");
  const menuOf = (name: string) => tab.getByRole("menu", { name, exact: true });
  const button = (name: string) => tab.getByRole("button", { name, exact: true });
  const closes = async (about: string) => {
    await at.becomesEqual(() => menu.count(), 0, `${about} closes the menu`, "look");
    await searchOf(tab).click();
    await menu.waitFor({ state: "hidden" });
  };
  const escapes = async (name: string) => {
    await keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await until(`the focus on ${name} after Escape`, () => focusIsAt(tab, name));
  };
  const rows = menuOf("Actions for the selection");
  const list = "Entries in All entries";

  await lineOf(tab, "Beta").click({ button: "right" });
  await rows.waitFor();
  await lineOf(tab, "Alpha").click();
  await closes("a click on another row");
  await at.becomesEqual(
    () => selectedOf(tab),
    ["Alpha"],
    "a click beside the menu selects its row",
  );
  await lineOf(tab, "Beta").click({ button: "right" });
  await rows.waitFor();
  await gridOf(tab).getByRole("button", { name: "Year" }).click();
  await closes("a click on the head of the list");
  await gridOf(tab).getByRole("button", { name: "Title" }).click();
  await shows(tab, "Alpha", "Beta", "Gamma to go");

  await lineOf(tab, "Gamma to go").click({ button: "right" });
  await rows.waitFor();
  await lineOf(tab, "Beta").click({ button: "right" });
  await at.becomesEqual(() => selectedOf(tab), ["Beta"], "a right click on another row selects it");
  await rows.waitFor();
  at.equal(await menu.count(), 1, "a right click on another row leaves one menu");
  await escapes(list);
  await lineOf(tab, "Gamma to go").click({ button: "right" });
  await rows.waitFor();
  await lineOf(tab, "Beta").click({ button: "right" });
  await choose(tab, "Move to the trash");
  await shows(tab, "Alpha", "Gamma to go");
  await until("the focus on the list after a choice", () => focusIsAt(tab, list));
  for (const key of ["Shift+F10", "ContextMenu"]) {
    await keyboard.press(key);
    await rows.waitFor();
    await escapes(list);
  }
  await at.becomesEqual(() => selectedOf(tab), ["Gamma to go"], "the next row is selected");
  await keyboard.press("ContextMenu");
  await rows.waitFor();
  await keyboard.press("End");
  await keyboard.press("Enter");
  await shows(tab, "Alpha");
  await until("the focus on the list after a choice by keys", () => focusIsAt(tab, list));

  const kinds = menuOf("New item or file");
  await button("New item or file").click();
  await kinds.waitFor();
  await button("New item or file").click();
  await closes("a second click on the button of a menu");
  await button("New item or file").click();
  await kinds.waitFor();
  await button("All entries").click();
  await closes("a click beside the menu of a button");
  await button("New item or file").click();
  await kinds.waitFor();
  await escapes("New item or file");

  const shelf = menuOf("Actions for Shelf");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await shelf.waitFor();
  await shelfOf(tab, "Shelf").click();
  await closes("a click on the collection of the menu");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await shelf.waitFor();
  await shelfOf(tab, "Rack").click({ button: "right" });
  await menuOf("Actions for Rack").waitFor();
  at.equal(await menu.count(), 1, "a right click on another collection leaves one menu");
  await escapes("Rack");
  const name = tab.getByRole("dialog").getByLabel("Name");
  const renames = (collection: string, about: string) =>
    at.becomesEqual(() => name.inputValue(), collection, about, "look");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await shelf.waitFor();
  await shelfOf(tab, "Rack").click({ button: "right" });
  await choose(tab, "Rename");
  await renames("Rack", "the menu of the second collection renames the second");
  await name.fill("Stand");
  await press(tab, "Save");
  await shelfOf(tab, "Stand").waitFor();
  at.equal(
    [await shelfOf(tab, "Shelf").count(), await shelfOf(tab, "Rack").count()],
    [1, 0],
    "the first collection keeps its name",
  );
  await shelfOf(tab, "Shelf").focus();
  await keyboard.press("Shift+F10");
  await shelf.waitFor();
  await escapes("Shelf");
  await keyboard.press("ContextMenu");
  await shelf.waitFor();
  await keyboard.press("ArrowDown");
  await keyboard.press("Enter");
  await renames("Shelf", "the menu that a key opened renames its collection");
  await press(tab, "Cancel");
  await shelfOf(tab, "Shelf").getByRole("button", { name: "Actions for Shelf" }).click();
  await shelf.waitFor();
  await shelfOf(tab, "Stand").click();
  await closes("a click on another collection");
  await button("All entries").click();
  await shows(tab, "Alpha");

  const old = button("old, 1 item");
  const actions = menuOf("Actions for old");
  await old.click({ button: "right" });
  await actions.waitFor();
  await old.click();
  await closes("a click on the tag of the menu");
  await shows(tab, "Alpha");
  await old.focus();
  await keyboard.press("ContextMenu");
  await actions.waitFor();
  await escapes("old, 1 item");
  await old.click({ button: "right" });
  await choose(tab, "Green");
  await tab.getByText("The colour of old is changed").waitFor();
  await until("the focus on the tag after a choice", () => focusIsAt(tab, "old, 1 item"));
}

const chosenTags = (tab: Tab) => tab.locator('.side-tags [aria-pressed="true"]').count();
const toDecide = async (tab: Tab) => {
  const button = tab.getByRole("button", { name: /^Changes to decide/ });
  return (await button.count()) === 0 ? 0 : Number(await button.locator(".badge").innerText());
};
const tagsSent = (device: Device) => {
  const commands = new Map(
    device.way.bodies
      .flatMap((body) => (JSON.parse(body) as { commands: (Sent & { id: string })[] }).commands)
      .map((command) => [command.id, command] as const),
  );
  return [...commands.values()].flatMap((command) =>
    command.type === "item.tag" ? [command] : [],
  );
};
const cellOf = async (record: RecordId, field: string) =>
  ((await server.sql(
    `select command_id from cells where record_id = '${record}' and field = '${field}'`,
  )) || null) as CommandId | null;

async function changeOfPlace(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const outer = newId<RecordId>();
  const inner = newId<RecordId>();
  const alpha = newId<RecordId>();
  const gamma = newId<RecordId>();
  await send(
    { type: "collection.create", collection: outer, parent: null, values: { name: "Outer" } },
    { type: "collection.create", collection: inner, parent: outer, values: { name: "Inner" } },
    { type: "item.create", item: alpha, values: { type: "book", title: "Alpha" } },
    { type: "item.create", item: newId(), values: { type: "book", title: "Beta" } },
    { type: "item.create", item: gamma, values: { type: "book", title: "Gamma" } },
    { type: "item.collect", item: alpha, collection: inner, present: true, base: null },
    { type: "item.collect", item: gamma, collection: outer, present: true, base: null },
    { type: "item.tag", item: alpha, tag: "ice", present: true, base: null },
    ...["Delta", "Delta bis", "Epsilon"].flatMap((title): Sent[] => {
      const item = newId<RecordId>();
      const dew: Sent = { type: "item.tag", item, tag: "dew", present: true, base: null };
      return [
        { type: "item.create", item, values: { type: "book", title } },
        ...(title === "Delta bis" ? [] : [dew]),
      ];
    }),
  );
  const everything = ["Alpha", "Beta", "Delta", "Delta bis", "Epsilon", "Gamma"];
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await shows(tab, ...everything);
  const button = (name: string) => tab.getByRole("button", { name, exact: true });
  const cleared = async (about: string) => {
    await at.becomesEqual(() => searchOf(tab).inputValue(), "", `${about} clears the words`);
    at.equal(await chosenTags(tab), 0, `${about} clears the chosen tags`);
  };

  await searchOf(tab).fill("Alpha");
  await shows(tab, "Alpha");
  await shelfOf(tab, "Outer").click();
  await shows(tab, "Gamma");
  await cleared("a collection");
  await button("All entries").click();
  await shows(tab, ...everything);
  await button("ice, 1 item").click();
  await shows(tab, "Alpha");
  await button("Unfiled").click();
  await shows(tab, "Beta", "Delta", "Delta bis", "Epsilon");
  await cleared("Unfiled");
  await button("dew, 2 items").click();
  await searchOf(tab).fill("Delta");
  await shows(tab, "Delta");
  await button("Unfiled").click();
  await sleep(300);
  await shows(tab, "Delta");
  at.equal(await searchOf(tab).inputValue(), "Delta", "the place that is shown keeps the words");
  at.equal(await chosenTags(tab), 1, "the place that is shown keeps the chosen tag");
  await button("All entries").click();
  await shows(tab, ...everything);
  await cleared("All entries");
  await button("ice, 1 item").click();
  await searchOf(tab).fill("Al");
  await shows(tab, "Alpha");
  await button("Trash").click();
  await tab.getByText("The trash is empty.").waitFor();
  await cleared("the trash");

  await shelfOf(tab, "Outer").locator(".twist").click();
  await shelfOf(tab, "Inner").click();
  await shows(tab, "Alpha");
  await searchOf(tab).fill("Al");
  await shelfOf(tab, "Outer").locator(".twist").click();
  await shelfOf(tab, "Inner").waitFor({ state: "hidden" });
  await at.becomesEqual(
    () => shelfOf(tab, "Outer").getAttribute("aria-selected"),
    "true",
    "the collection that closes over the chosen one is chosen",
  );
  await tab.getByRole("heading", { name: "Outer", exact: true }).waitFor();
  await shows(tab, "Gamma");
  await cleared("a collection that closes over the chosen one");
  await searchOf(tab).fill("Gam");
  await shows(tab, "Gamma");
  await tab.goBack();
  await tab.getByRole("heading", { name: "Inner", exact: true }).waitFor();
  await shows(tab, "Alpha");
  await cleared("Back to another place");
  await shelfOf(tab, "Outer").locator(".twist").click();
  await lineOf(tab, "Alpha").click();
  await at.becomes(
    async () => new URLSearchParams(await tab.evaluate(() => location.search)).get("entry"),
    (entry) => entry === alpha,
    "the address names Alpha in Inner",
  );
  await sleep(300);
  await shelfOf(tab, "Inner").click();
  await at.becomesEqual(() => selectedOf(tab), [], "a click on the collection that is shown");
  await tab.goBack();
  await at.becomes(
    () => shownIn(tab),
    ({ list, selected }) => list !== "Inner" && selected.length === 0,
    "Back after a click on the collection that is shown leaves the collection",
  );
}

async function deleteInCollection(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const [shelf, rack] = [newId<RecordId>(), newId<RecordId>()];
  const items = ["Alpha", "Beta", "Gamma"].map((title) => ({ title, item: newId<RecordId>() }));
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "collection.create", collection: newId(), parent: shelf, values: { name: "Inner" } },
    { type: "collection.create", collection: rack, parent: null, values: { name: "Rack" } },
    { type: "item.create", item: newId(), values: { type: "book", title: "Delta" } },
    ...items.flatMap(({ title, item }): Sent[] => [
      { type: "item.create", item, values: { type: "book", title } },
      { type: "item.collect", item, collection: shelf, present: true, base: null },
    ]),
    {
      type: "item.collect",
      item: items[0]?.item as RecordId,
      collection: rack,
      present: true,
      base: null,
    },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const { keyboard } = tab;
  const dialog = tab.getByRole("dialog");
  const asks = (name: string) => tab.getByRole("dialog", { name, exact: true }).waitFor();
  const confirm = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
  const button = (name: string) => tab.getByRole("button", { name, exact: true });
  const trashIs = async (...titles: string[]) => {
    await button("Trash").click();
    if (titles.length === 0) {
      await tab.getByText("The trash is empty.").waitFor();
    } else {
      await shows(tab, ...titles);
    }
  };

  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Alpha", "Beta", "Gamma");
  await lineOf(tab, "Alpha").click();
  await keyboard.press("Delete");
  await asks("Remove 1 item from “Shelf”?");
  await dialog.getByText("It stays in the library and in its other collections.").waitFor();
  await keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await sleep(300);
  await shows(tab, "Alpha", "Beta", "Gamma");
  await keyboard.press("Delete");
  await asks("Remove 1 item from “Shelf”?");
  await confirm("Remove from this collection");
  await shows(tab, "Beta", "Gamma");
  await tab.getByText("1 item removed from the collection").waitFor();
  await shelfOf(tab, "Rack").click();
  await shows(tab, "Alpha");
  await trashIs();
  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Beta", "Gamma");
  await lineOf(tab, "Beta").click();
  await lineOf(tab, "Gamma").click({ modifiers: ["Control"] });
  await keyboard.press("Delete");
  await asks("Remove 2 items from “Shelf”?");
  await dialog.getByText("They stay in the library and in their other collections.").waitFor();
  await confirm("Remove from this collection");
  await tab.getByText("This collection is empty.", { exact: false }).waitFor();
  await trashIs();
  await button("All entries").click();
  await shows(tab, "Alpha", "Beta", "Delta", "Gamma");
  await lineOf(tab, "Delta").click();
  await keyboard.press("Delete");
  await shows(tab, "Alpha", "Beta", "Gamma");
  at.equal(await dialog.count(), 0, "Delete in the library asks nothing");
  await trashIs("Delta");

  await shelfOf(tab, "Rack").focus();
  await keyboard.press("Delete");
  await asks("Move “Rack” to the trash?");
  await keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await sleep(300);
  at.equal(await shelfOf(tab, "Rack").count(), 1, "Escape keeps the collection");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await choose(tab, "Move to the trash");
  await asks("Move “Shelf” to the trash?");
  await dialog.getByText("1 collection inside it goes with it.").waitFor();
  await dialog.getByText("The items in it stay in the library.").waitFor();
  await confirm("Move to the trash");
  await shelfOf(tab, "Shelf").waitFor({ state: "hidden" });
  await shows(tab, "Delta", "Shelf");
  await shelfOf(tab, "Rack").focus();
  await keyboard.press("Delete");
  await asks("Move “Rack” to the trash?");
  at.equal(
    await dialog.getByText("inside it", { exact: false }).count(),
    0,
    "a collection without collections inside names none",
  );
  await keyboard.press("Tab");
  await keyboard.press("Enter");
  await shelfOf(tab, "Rack").waitFor({ state: "hidden" });
  await shows(tab, "Delta", "Rack", "Shelf");
  await button("All entries").click();
  await shows(tab, "Alpha", "Beta", "Gamma");
}

async function questionThatWaits(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const named = ["Shelf", "Rack", "Loose", "Box", "Attic"] as const;
  const [shelf, rack, loose, box, attic] = named.map(() => newId<RecordId>()) as RecordId[] as [
    RecordId,
    RecordId,
    RecordId,
    RecordId,
    RecordId,
  ];
  const [alpha, beta, gamma] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const peg = newId<RecordId>();
  const [crate, lid, spare] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  await send(
    ...[shelf, rack, loose, box, attic].map(
      (collection, n): Sent => ({
        ...{ type: "collection.create", collection, parent: null },
        values: { name: named[n] as string },
      }),
    ),
    { type: "collection.create", collection: newId(), parent: shelf, values: { name: "Inner" } },
    { type: "collection.create", collection: peg, parent: rack, values: { name: "Peg" } },
    { type: "collection.create", collection: crate, parent: null, values: { name: "Crate" } },
    { type: "collection.create", collection: lid, parent: crate, values: { name: "Lid" } },
    { type: "collection.create", collection: spare, parent: null, values: { name: "Spare" } },
    ...(
      [
        [alpha, "Alpha", attic],
        [beta, "Beta", shelf],
        [gamma, "Gamma", shelf],
        [newId<RecordId>(), "Delta", box],
      ] as const
    ).flatMap(([item, title, collection]): Sent[] => [
      { type: "item.create", item, values: { type: "book", title } },
      { type: "item.collect", item, collection, present: true, base: null },
    ]),
  );
  const device = at.device(0);
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const { keyboard } = tab;
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  const dialog = tab.getByRole("dialog");
  const asks = (name: string) => tab.getByRole("dialog", { name, exact: true }).waitFor();
  const confirm = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
  const versionOf = async (record: RecordId, field: string) =>
    (await server.sql(
      `select command_id from cells where record_id = '${record}' and field = '${field}'`,
    )) || null;
  const filed = `collection:${shelf}`;

  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Beta", "Gamma");
  await lineOf(tab, "Gamma").click();
  await keyboard.press("Delete");
  await asks("Remove 1 item from “Shelf”?");
  const before = await versionOf(gamma, filed);
  await change({
    type: "item.collect",
    item: gamma,
    collection: shelf,
    present: false,
    base: before as CommandId,
  });
  await shows(tab, "Beta");
  const between = await versionOf(gamma, filed);
  await change({
    type: "item.collect",
    item: gamma,
    collection: shelf,
    present: true,
    base: between as CommandId,
  });
  await shows(tab, "Beta", "Gamma");
  const after = await versionOf(gamma, filed);
  await confirm("Remove from this collection");
  await at.becomesEqual(
    () => toDecide(tab),
    1,
    "an old question to remove from a collection comes back as a conflict",
    "sync",
  );
  at.equal(await versionOf(gamma, filed), after, "the server keeps the newer filing of the other");
  await at.becomesEqual(
    () => titlesOf(tab),
    ["Beta", "Gamma"],
    "the entry stays in the collection",
  );

  await shelfOf(tab, "Rack").focus();
  await keyboard.press("Delete");
  await asks("Move “Rack” to the trash?");
  await dialog.getByText("1 collection inside it goes with it.").waitFor();
  const [pegAbove, looseAbove] = [await cellOf(peg, "parent"), await cellOf(loose, "parent")];
  await change(
    { type: "record.move", record: peg, parent: null, base: pegAbove },
    { type: "record.move", record: loose, parent: rack, base: looseAbove },
  );
  await shelfOf(tab, "Loose").waitFor({ state: "hidden", timeout: limits.sync });
  await shelfOf(tab, "Peg").waitFor({ timeout: limits.sync });
  const rackTrashed = await cellOf(rack, "trashed");
  await confirm("Move to the trash");
  await sleep(1_000);
  at.equal(
    [
      await dialog.getByText("1 collection inside it goes with it.").count(),
      await shelfOf(tab, "Rack").count(),
      await cellOf(rack, "trashed"),
    ],
    [1, 1, rackTrashed],
    "a question asks again when other collections are inside the one that it named, as many as before",
  );
  if ((await dialog.count()) > 0) {
    await confirm("Move to the trash");
  }
  await shelfOf(tab, "Rack").waitFor({ state: "hidden" });
  at.equal(await shelfOf(tab, "Peg").count(), 1, "the collection that moved out stays");

  await shows(tab, "Beta", "Gamma");
  const swap = async (out: RecordId, into: RecordId) => {
    const [outAbove, intoAbove] = [await cellOf(out, "parent"), await cellOf(into, "parent")];
    await change(
      { type: "record.move", record: out, parent: null, base: outAbove },
      { type: "record.move", record: into, parent: crate, base: intoAbove },
    );
  };
  const crateTrashed = await cellOf(crate, "trashed");
  await hold(tab, "edit");
  await lineOf(tab, "Gamma").dragTo(shelfOf(tab, "Crate"));
  await keeps(tab, "edit");
  await shelfOf(tab, "Crate").focus();
  await keyboard.press("Delete");
  await asks("Move “Crate” to the trash?");
  await dialog.getByText("1 collection inside it goes with it.").waitFor();
  await confirm("Move to the trash");
  await dialog.waitFor({ state: "hidden" });
  await tab.getByRole("button", { name: "New collection", exact: true }).click();
  const coasts = tab.getByRole("dialog", { name: "New collection" }).getByLabel("Name");
  await coasts.fill("Coasts");
  await swap(lid, spare);
  await shelfOf(tab, "Spare").waitFor({ state: "hidden", timeout: limits.sync });
  await shelfOf(tab, "Lid").waitFor({ timeout: limits.sync });
  await letGo(tab, "edit");
  await at.becomesEqual(
    () =>
      tab
        .getByText("The collections inside “Crate” changed. Nothing went to the trash.", {
          exact: true,
        })
        .count(),
    1,
    "a question that would ask again while another dialog is open says that nothing went",
  );
  at.equal(
    [
      await coasts.inputValue(),
      await dialog.getByText("1 collection inside it goes with it.").count(),
      await shelfOf(tab, "Crate").count(),
      await cellOf(crate, "trashed"),
    ],
    ["Coasts", 0, 1, crateTrashed],
    "a question that would ask again leaves another dialog as it is, and trashes nothing",
  );
  await tab.getByRole("button", { name: "Cancel", exact: true }).click();
  await tab.getByRole("button", { name: "Discard it", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  await hold(tab, "edit");
  await lineOf(tab, "Beta").dragTo(shelfOf(tab, "Crate"));
  await keeps(tab, "edit");
  await shelfOf(tab, "Crate").focus();
  await keyboard.press("Delete");
  await asks("Move “Crate” to the trash?");
  await dialog.getByText("1 collection inside it goes with it.").waitFor();
  await confirm("Move to the trash");
  await dialog.waitFor({ state: "hidden" });
  await swap(spare, lid);
  await shelfOf(tab, "Lid").waitFor({ state: "hidden", timeout: limits.sync });
  await shelfOf(tab, "Spare").waitFor({ timeout: limits.sync });
  await letGo(tab, "edit");
  await sleep(1_000);
  at.equal(
    [
      await dialog.getByText("1 collection inside it goes with it.").count(),
      await shelfOf(tab, "Crate").count(),
      await cellOf(crate, "trashed"),
    ],
    [1, 1, crateTrashed],
    "a question looks at its set again when the edits before it have ended",
  );
  if ((await dialog.count()) > 0) {
    await confirm("Move to the trash");
  }
  await shelfOf(tab, "Crate").waitFor({ state: "hidden" });
  at.equal(
    await shelfOf(tab, "Spare").count(),
    1,
    "the collection that moved out while the edits waited stays",
  );

  await shelfOf(tab, "Box").focus();
  await keyboard.press("Delete");
  await asks("Move “Box” to the trash?");
  const shown = await versionOf(box, "trashed");
  await change({
    type: "record.trash",
    record: box,
    trashed: true,
    base: shown as CommandId | null,
  });
  await shelfOf(tab, "Box").waitFor({ state: "hidden", timeout: limits.sync });
  const trashed = await versionOf(box, "trashed");
  await change({ type: "record.trash", record: box, trashed: false, base: trashed as CommandId });
  await shelfOf(tab, "Box").waitFor({ timeout: limits.sync });
  const restored = await versionOf(box, "trashed");
  await confirm("Move to the trash");
  await at.becomesEqual(
    () => toDecide(tab),
    2,
    "an old question to trash a collection comes back as a conflict",
    "sync",
  );
  at.equal(await versionOf(box, "trashed"), restored, "the server keeps the restored collection");
  await at.becomesEqual(() => shelfOf(tab, "Box").count(), 1, "the restored collection stays");

  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Beta", "Gamma");
  await hold(tab, "edit");
  await shelfOf(tab, "Shelf").focus();
  await keyboard.press("Delete");
  await asks("Move “Shelf” to the trash?");
  await confirm("Move to the trash");
  await keeps(tab, "edit");
  await shelfOf(tab, "Attic").click();
  await shows(tab, "Alpha");
  await searchOf(tab).fill("Al");
  await shows(tab, "Alpha");
  await letGo(tab, "edit");
  await shelfOf(tab, "Shelf").waitFor({ state: "hidden" });
  await sleep(500);
  at.equal(
    [await searchOf(tab).inputValue(), await tab.getByRole("heading", { name: "Attic" }).count()],
    ["Al", 1],
    "a collection that goes to the trash late leaves the place and the words that came after",
  );

  await tab.getByRole("button", { name: "All entries", exact: true }).click();
  await shows(tab, "Alpha", "Beta", "Delta", "Gamma");
  await searchOf(tab).fill("Alpha");
  await shows(tab, "Alpha");
  await hold(tab, "edit");
  await shelfOf(tab, "Attic").click({ button: "right" });
  await choose(tab, "Move to the trash");
  await asks("Move “Attic” to the trash?");
  await confirm("Move to the trash");
  await keeps(tab, "edit");
  await shelfOf(tab, "Attic").click();
  await shows(tab, "Alpha");
  await searchOf(tab).fill("Beta");
  await shows(tab);
  await letGo(tab, "edit");
  await shelfOf(tab, "Attic").waitFor({ state: "hidden" });
  await sleep(500);
  at.equal(
    [
      await searchOf(tab).inputValue(),
      await tab.getByRole("heading", { name: "All entries", exact: true }).count(),
      await titlesOf(tab),
    ],
    ["", 1, ["Alpha", "Beta", "Delta", "Gamma"]],
    "a collection that goes to the trash late while the list shows it leaves for All entries",
  );

  await shelfOf(tab, "Box").click();
  await shows(tab, "Delta");
  await searchOf(tab).fill("De");
  await shows(tab, "Delta");
  await shelfOf(tab, "Box").focus();
  await keyboard.press("Delete");
  await asks("Move “Box” to the trash?");
  await device.connect(tab, false);
  const second = await device.newTab();
  await isOpen(second);
  await say(second, false);
  await shelfOf(second, "Box").click({ button: "right" });
  await choose(second, "Move to the trash");
  const elsewhere = second.getByRole("dialog", { name: "Move “Box” to the trash?", exact: true });
  await elsewhere.getByRole("button", { name: "Move to the trash", exact: true }).click();
  await shelfOf(second, "Box").waitFor({ state: "hidden" });
  await second.getByRole("button", { name: "Trash", exact: true }).click();
  await lineOf(second, "Box").click();
  await second.getByRole("button", { name: "Restore", exact: true }).click();
  await shelfOf(second, "Box").waitFor();
  await second.close();
  await shelfOf(tab, "Box").waitFor();
  await confirm("Move to the trash");
  await tab
    .getByText("A change of yours was not taken. It is kept under “Changes to decide”.", {
      exact: true,
    })
    .waitFor();
  await sleep(300);
  at.equal(
    [await searchOf(tab).inputValue(), await tab.getByRole("heading", { name: "Box" }).count()],
    ["De", 1],
    "a trash that the device refuses keeps the collection and its words",
  );
  await device.connect(tab, true);
  await synced(tab);
  await at.becomesEqual(() => toDecide(tab), 3, "the refused trash waits to be decided", "sync");
}

async function tagForSeveral(at: Trial): Promise<void> {
  const to = await program(at.user);
  const titles = ["Alpha", "Beta", "Gamma"] as const;
  const items = titles.map(() => newId<RecordId>());
  const [alpha, beta, gamma] = items as [RecordId, RecordId, RecordId];
  const tagged = (item: RecordId, tag: string): Sent => ({
    ...{ type: "item.tag", item, tag },
    ...{ present: true, base: null },
  });
  await to.send(
    ...titles.map((title, n): Sent => {
      const values = { type: "book" as const, title };
      return { type: "item.create", item: items[n] as RecordId, values };
    }),
    tagged(gamma, "ice"),
    tagged(gamma, "dew"),
    tagged(gamma, "mist"),
    { type: "note.create", note: newId(), parent: null, values: { text: "<p>Loose words</p>" } },
    { type: "note.create", note: newId(), parent: null, values: { text: "<p>Dry words</p>" } },
  );
  const device = at.device(0);
  device.way.keeps = /^POST .*\/commands$/;
  const tab = await device.open(at.user);
  await synced(tab);
  await shows(tab, "Alpha", "Beta", "Dry words", "Gamma", "Loose words");
  const { keyboard } = tab;
  const button = (name: string) => tab.getByRole("button", { name, exact: true });
  const pane = paneOf(tab);
  const field = pane.getByLabel("Add a tag");
  const notesHaveNone = "A file or a note without an item cannot have a tag.";
  const holders = async (tag: string) =>
    (await tagsOf(tab)).filter((name) => name?.startsWith(`${tag}, `));
  const versionOf = (item: RecordId, tag: string) =>
    server.sql(`select command_id from cells where record_id = '${item}' and field = 'tag:${tag}'`);
  const sent = () => tagsSent(device);
  const sentFor = (item: RecordId, tag: string) =>
    sent().flatMap((command) =>
      command.item === item && command.tag === tag ? [command.base] : [],
    );

  await tabUntil(tab, "Entries in All entries");
  await keyboard.press("Control+a");
  await pane.getByText("5 entries selected").waitFor();
  await searchOf(tab).fill("Alpha");
  await shows(tab, "Alpha");
  await at.becomesEqual(
    () => pane.getByText(/entries selected$/).count(),
    0,
    "a search takes the rows that it hides out of a selection without an active row",
  );
  await lineOf(tab, "Alpha").dragTo(button("dew, 1 item"));
  await at.becomesEqual(
    () => holders("dew"),
    ["dew, 2 items"],
    "a drop after a search tags only the row that the list shows",
  );
  await searchOf(tab).fill("");
  await shows(tab, "Alpha", "Beta", "Dry words", "Gamma", "Loose words");

  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Beta").click({ modifiers: ["Control"] });
  await lineOf(tab, "Alpha").dragTo(button("ice, 1 item"));
  await button("ice, 3 items").waitFor();
  await tab.getByText("2 items now have the tag ice").waitFor();
  at.equal(await selectedOf(tab), ["Alpha", "Beta"], "the rows stay selected after the drop");

  await lineOf(tab, "Gamma").click({ modifiers: ["Control"] });
  await pane.getByText("3 entries selected").waitFor();
  await pane.getByLabel("Add a tag").fill("snow");
  await pane.getByLabel("Add a tag").press("Enter");
  await button("snow, 3 items").waitFor();
  await tab.getByText("3 items now have the tag snow").waitFor();
  await at.becomesEqual(() => pane.getByLabel("Add a tag").inputValue(), "", "the field is empty");

  await field.fill("frost");
  await field.press("Escape");
  await at.becomesEqual(() => field.inputValue(), "", "Escape takes back the tag for several");
  await sleep(500);
  at.equal(await holders("frost"), [], "Escape gives the tag to no entry");
  at.equal(await focusIsAt(tab, "Add a tag"), true, "Escape leaves the focus in the field");
  await field.press("Escape");
  await until("the focus on the list after Escape in an empty field", () =>
    gridOf(tab).evaluate((grid) => grid === document.activeElement),
  );

  await lineOf(tab, "Loose words").click({ modifiers: ["Control"] });
  await pane.getByText("4 entries selected").waitFor();
  await pane.getByLabel("Add a tag").fill("hail");
  await pane.getByLabel("Add a tag").press("Enter");
  await button("hail, 3 items").waitFor();
  await tab.getByText(`3 items now have the tag hail. ${notesHaveNone}`).waitFor();
  await lineOf(tab, "Loose words").click();
  await lineOf(tab, "Alpha").click({ modifiers: ["Control"] });
  await lineOf(tab, "Loose words").dragTo(button("ice, 3 items"));
  await tab.getByText(notesHaveNone, { exact: true }).waitFor();
  await sleep(300);
  at.equal(await button("ice, 3 items").count(), 1, "a drop gives nothing twice");

  await lineOf(tab, "Loose words").click();
  await lineOf(tab, "Dry words").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await field.fill("rime");
  await field.press("Enter");
  await at.becomesEqual(
    () => field.inputValue(),
    "",
    "a tag that no selected entry can have is not kept for another try",
  );
  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Beta").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  at.equal(await field.inputValue(), "", "the field of other entries is empty");
  await lineOf(tab, "Gamma").click();
  await sleep(500);
  at.equal(await holders("rime"), [], "a tag that notes cannot have goes to no other entry");

  const long = "y".repeat(5_000);
  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Beta").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await field.fill(long);
  await field.press("Enter");
  await pane.getByText(/^This is too long\./).waitFor();
  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Dry words").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await sleep(300);
  at.equal(await field.inputValue(), "", "a tag that is not taken stays with its entries");
  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Beta").click({ modifiers: ["Control"] });
  await at.becomesEqual(
    () => field.inputValue(),
    long,
    "a tag that is not taken comes back with its entries",
  );
  await field.fill("");
  await field.press("Enter");
  await at.becomesEqual(() => mayClose(tab), true, "a tag that is taken back holds nothing");

  await field.fill("sl");
  await (await program(at.user)).send(tagged(beta, "sleet"));
  await askLibraries(tab);
  await tagOf(tab, "sleet, 1 item").waitFor({ timeout: limits.sync });
  const added = await versionOf(beta, "sleet");
  await (await program(at.user)).send({
    ...{ type: "item.tag", item: beta, tag: "sleet" },
    ...{ present: false, base: added as CommandId },
  });
  await askLibraries(tab);
  await tagOf(tab, "sleet, 1 item").waitFor({ state: "hidden", timeout: limits.sync });
  const removed = await versionOf(beta, "sleet");
  await keyboard.type("eet");
  await field.press("Enter");
  await tab.getByText("2 items now have the tag sleet").waitFor();
  await at.becomesEqual(
    () => toDecide(tab),
    1,
    "the other removal comes back as a conflict",
    "sync",
  );
  at.equal(
    [sentFor(alpha, "sleet"), sentFor(beta, "sleet")],
    [[null], [null]],
    "a save after pages sends the versions that the field began with",
  );
  at.equal(await versionOf(beta, "sleet"), removed, "the server keeps the removal of the other");
  await at.becomesEqual(() => holders("sleet"), ["sleet, 1 item"], "only Alpha has sleet");

  await device.connect(tab, false);
  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Loose words").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await field.fill("mist");
  const second = await device.newTab();
  await isOpen(second);
  await say(second, false);
  await select(second, "Gamma");
  const chip = paneOf(second).getByRole("button", { name: "Remove the tag mist" });
  await chip.click();
  await chip.waitFor({ state: "hidden" });
  await field.press("Enter");
  const refused = `A change of yours was not taken. It is kept under “Changes to decide”. ${notesHaveNone}`;
  await at.becomesEqual(
    () => tab.getByText(refused, { exact: true }).count(),
    1,
    "a refusal beside a note is said with the way to the change",
  );
  await second.close();
  await device.connect(tab, true);
  await synced(tab);
  await at.becomesEqual(() => toDecide(tab), 2, "the refused tag waits to be decided", "sync");

  at.equal(
    sent()
      .map(
        ({ item, tag, present }) => `${titles[items.indexOf(item)]} ${tag}${present ? "" : " off"}`,
      )
      .sort(),
    [
      ...["Alpha dew", "Alpha hail", "Alpha ice", "Alpha sleet", "Alpha snow"],
      ...["Beta hail", "Beta ice", "Beta sleet", "Beta snow"],
      ...["Gamma hail", "Gamma mist off", "Gamma snow"],
    ].sort(),
    "each entry gets each tag once, and none goes out for a note",
  );

  const other = await at.device(1).open(at.user);
  await synced(other);
  await shows(other, "Alpha", "Beta", "Dry words", "Gamma", "Loose words");
  for (const [tag, n] of [
    ["ice", 3],
    ["snow", 3],
    ["hail", 3],
    ["dew", 2],
  ] as const) {
    await other.getByRole("button", { name: `${tag}, ${n} items`, exact: true }).waitFor();
  }
  await other.getByRole("button", { name: "sleet, 1 item", exact: true }).waitFor();
  at.equal(
    (await tagsOf(other)).filter((name) => name?.startsWith("mist, ")),
    [],
    "the tag that the other tab took off stays off",
  );
}

async function rowThatLeaves(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const [shelf, box] = [newId<RecordId>(), newId<RecordId>()];
  const titles = ["Gamma", "Oak", "Rivers", "Yew", "Zeta"] as const;
  const items = titles.map(() => newId<RecordId>());
  const item = (title: (typeof titles)[number]) => items[titles.indexOf(title)] as RecordId;
  const filed = `collection:${shelf}`;
  const into = (
    title: (typeof titles)[number],
    present: boolean,
    base: CommandId | null,
  ): Sent => ({
    ...{ type: "item.collect", item: item(title), collection: shelf },
    ...{ present, base },
  });
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "collection.create", collection: box, parent: null, values: { name: "Box" } },
    ...titles.flatMap((title): Sent[] => [
      { type: "item.create", item: item(title), values: { type: "book", title } },
      ...(title === "Oak" ? [] : [into(title, true, null)]),
    ]),
    { type: "item.tag", item: item("Gamma"), tag: "ice", present: true, base: null },
  );
  const device = at.device(0);
  device.way.keeps = /^POST .*\/commands$/;
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  const many = () => pane.getByText(/entries selected$/).allInnerTexts();
  const gotTag = (tag: string) =>
    tagsSent(device)
      .flatMap((command) => (command.tag === tag ? [titles[items.indexOf(command.item)]] : []))
      .sort();

  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Gamma", "Rivers", "Yew", "Zeta");
  await lineOf(tab, "Rivers").click();
  await lineOf(tab, "Zeta").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await change(into("Rivers", false, await cellOf(item("Rivers"), filed)));
  await shows(tab, "Gamma", "Yew", "Zeta");
  await at.becomesEqual(many, [], "a row that leaves the list leaves the selection", "look");
  await lineOf(tab, "Zeta").dragTo(tagOf(tab, "ice, 1 item"));
  await tagOf(tab, "ice, 2 items").waitFor();
  await at.becomesEqual(
    () => gotTag("ice"),
    ["Zeta"],
    "a drop after a row left gives the tag only to rows of the list",
    "sync",
  );

  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
  await lineOf(tab, "Zeta").click({ modifiers: ["Control"] });
  await pane.getByText("3 entries selected").waitFor();
  await change(into("Gamma", false, await cellOf(item("Gamma"), filed)), into("Oak", true, null));
  await shows(tab, "Oak", "Yew", "Zeta");
  await at.becomesEqual(
    many,
    ["2 entries selected"],
    "a row that leaves the list leaves the selection when another takes its place",
    "look",
  );
  const field = pane.getByLabel("Add a tag");
  await field.fill("dew");
  await field.press("Enter");
  await tab.getByText(/ now ha(s|ve) the tag dew$/).waitFor();
  await at.becomesEqual(
    () => gotTag("dew"),
    ["Yew", "Zeta"],
    "a tag that is typed after a row left goes only to rows of the list",
    "sync",
  );
  await field.fill("sl");
  await change(into("Oak", false, await cellOf(item("Oak"), filed)));
  await shows(tab, "Yew", "Zeta");
  await sleep(500);
  at.equal(
    [
      await field.inputValue(),
      await field.evaluate((input) => input === document.activeElement),
      gotTag("sl"),
    ],
    ["sl", true, []],
    "a row that leaves without being picked keeps a tag that is typed open",
  );
  await field.press("Escape");
  await sleep(500);
  at.equal(
    [await field.inputValue(), gotTag("sl")],
    ["", []],
    "Escape then takes the tag back and sends nothing",
  );
  await change(into("Oak", true, await cellOf(item("Oak"), filed)));
  await shows(tab, "Oak", "Yew", "Zeta");

  const title = async () => {
    const field = pane.getByLabel("Title", { exact: true });
    return (await field.count()) > 0 ? await field.inputValue().catch(() => null) : null;
  };
  const bar = tab.getByRole("toolbar", { name: "Actions for the selection", exact: true });
  const isOff = (name: string) =>
    bar
      .getByRole("button", { name, exact: true })
      .evaluate((button) => (button as HTMLButtonElement).disabled);
  await lineOf(tab, "Oak").click();
  await at.becomesEqual(title, "Oak", "a click shows the row beside the list", "look");
  await change(
    into("Oak", false, await cellOf(item("Oak"), filed)),
    into("Gamma", true, await cellOf(item("Gamma"), filed)),
  );
  await shows(tab, "Gamma", "Yew", "Zeta");
  await sleep(500);
  at.equal(
    [await title(), await isOff("Move to the trash")],
    ["Oak", false],
    "a lone row that leaves the list stays in the entry beside it, and the bar acts on that entry",
  );
  await gridOf(tab).focus();
  await tab.keyboard.press("Delete");
  await sleep(500);
  at.equal(
    [await tab.getByRole("dialog").count(), await titlesOf(tab)],
    [0, ["Gamma", "Yew", "Zeta"]],
    "Delete in the list acts on no row that left it",
  );
  const reads = ["ids", "chosen"];
  for (const name of reads) {
    await hold(tab, name);
  }
  await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
  await lineOf(tab, "Zeta").click({ modifiers: ["Control"] });
  await keeps(tab, "ids");
  at.equal(
    [await selectedOf(tab), await title(), await many()],
    [["Yew", "Zeta"], "Oak", []],
    "while the list looks at new picks, the entry beside it stays that of the last answer",
  );
  await press(tab, "Export");
  await at.becomesEqual(
    () => tab.getByRole("dialog").locator("fieldset").first().locator("label").allInnerTexts(),
    ["The selection (1 entry)", "The collection Shelf", "The whole library, without the trash"],
    "the export offers the entries of the last answer, as the entry beside the list",
    "look",
  );
  await tab.keyboard.press("Escape");
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  await lineOf(tab, "Yew").dragTo(tagOf(tab, "ice, 2 items"));
  await bar.getByRole("button", { name: "Add to collection", exact: true }).click();
  await sleep(300);
  at.equal(
    await tab.getByRole("dialog", { name: "Add to collection" }).count(),
    1,
    "Add to collection opens at once, while the list looks",
  );
  for (const name of reads) {
    await letGo(tab, name);
  }
  await at.becomesEqual(
    many,
    ["2 entries selected"],
    "rows added to a lone row that left count without it",
    "look",
  );
  await tab.getByRole("option", { name: "Box", exact: true }).click();
  await tab.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();
  await tab.getByRole("dialog").waitFor({ state: "hidden" });
  await field.fill("frost");
  await field.press("Enter");
  await tagOf(tab, "frost, 2 items").waitFor();
  await at.becomesEqual(
    () => gotTag("frost"),
    ["Yew", "Zeta"],
    "a tag typed after the list has looked goes only to rows of the list",
    "sync",
  );
  await tagOf(tab, "ice, 3 items").waitFor();
  await at.becomesEqual(
    () => gotTag("ice"),
    ["Yew", "Zeta"],
    "a drop of rows added to a lone row that left gives the tag only to rows of the list",
    "sync",
  );
  await at.becomesEqual(
    async () => [
      Boolean(await cellOf(item("Oak"), `collection:${box}`)),
      Boolean(await cellOf(item("Yew"), `collection:${box}`)),
      Boolean(await cellOf(item("Zeta"), `collection:${box}`)),
    ],
    [false, true, true],
    "a choice of the bar before the list has looked acts only on rows of the list",
    "sync",
  );

  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await change(into("Gamma", false, await cellOf(item("Gamma"), filed)));
  await shows(tab, "Yew", "Zeta");
  await at.becomesEqual(title, "Yew", "the row that is left is the entry beside the list", "look");
  await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
  await sleep(500);
  at.equal(
    [await selectedOf(tab), await title(), await isOff("Move to the trash")],
    [[], null, true],
    "a click with the control key on the last row that the list shows leaves nothing picked",
  );
  await change(into("Gamma", true, await cellOf(item("Gamma"), filed)));
  await shows(tab, "Gamma", "Yew", "Zeta");
  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Zeta").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await change(into("Gamma", false, await cellOf(item("Gamma"), filed)));
  await shows(tab, "Yew", "Zeta");
  await at.becomesEqual(title, "Zeta", "the row that is left is the entry beside the list", "look");
  await gridOf(tab).focus();
  await tab.keyboard.press("Control+Space");
  await sleep(500);
  at.equal(
    [await selectedOf(tab), await title(), await isOff("Move to the trash")],
    [[], null, true],
    "Control and Space on the last row that the list shows leave nothing picked",
  );

  await tab.getByRole("button", { name: "All entries", exact: true }).click();
  await shows(tab, "Gamma", "Oak", "Rivers", "Yew", "Zeta");
  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Rivers").click({ modifiers: ["Shift"] });
  await pane.getByText("3 entries selected").waitFor();
  await hold(tab, "edit");
  await tab.keyboard.press("Delete");
  await keeps(tab, "edit");
  await change({
    ...{ type: "record.trash", record: item("Rivers"), trashed: true },
    base: await cellOf(item("Rivers"), "trashed"),
  });
  await shows(tab, "Gamma", "Oak", "Yew", "Zeta");
  await at.becomesEqual(many, ["2 entries selected"], "a row that goes elsewhere leaves", "look");
  await letGo(tab, "edit");
  await shows(tab, "Yew", "Zeta");
  await at.becomesEqual(
    () =>
      pane
        .getByLabel("Title", { exact: true })
        .inputValue()
        .catch(() => null),
    "Yew",
    "a deletion selects the next row when the selection lost rows while it waited",
    "look",
  );
}

async function hiddenCollection(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const [parent, shelf, loose] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  await send(
    { type: "collection.create", collection: parent, parent: null, values: { name: "Parent" } },
    { type: "collection.create", collection: shelf, parent, values: { name: "Shelf" } },
    { type: "collection.create", collection: loose, parent: null, values: { name: "Loose" } },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  const dialog = tab.getByRole("dialog", { name: "Move “Shelf” to the trash?", exact: true });

  await shelfOf(tab, "Parent").locator(".twist").click();
  await shelfOf(tab, "Shelf").focus();
  await tab.keyboard.press("Delete");
  await dialog.waitFor();
  const before = await cellOf(shelf, "trashed");
  await change(
    { type: "record.move", record: loose, parent: shelf, base: await cellOf(loose, "parent") },
    { type: "record.trash", record: parent, trashed: true, base: await cellOf(parent, "trashed") },
  );
  await shelfOf(tab, "Parent").waitFor({ state: "hidden", timeout: limits.sync });
  await shelfOf(tab, "Loose").waitFor({ state: "hidden" });
  await dialog.getByRole("button", { name: "Move to the trash", exact: true }).click();
  await at.becomesEqual(
    () =>
      tab
        .getByText("“Shelf” is no longer among the collections. Nothing went to the trash.", {
          exact: true,
        })
        .count(),
    1,
    "a question whose collection is hidden says so",
    "look",
  );
  await sleep(500);
  at.equal(await cellOf(shelf, "trashed"), before, "a hidden collection does not go to the trash");
  await change({
    ...{ type: "record.trash", record: parent, trashed: false },
    base: await cellOf(parent, "trashed"),
  });
  await shelfOf(tab, "Parent").waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    () => shelfOf(tab, "Shelf").count(),
    1,
    "the collection that the question named comes back with its parent",
    "look",
  );
  if ((await shelfOf(tab, "Shelf").count()) > 0) {
    await shelfOf(tab, "Shelf").locator(".twist").click();
  }
  await at.becomesEqual(
    () => shelfOf(tab, "Loose").count(),
    1,
    "the collection that moved into it comes back too",
    "look",
  );
}

async function typedDuringSave(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const titles = ["Alpha", "Beta", "Gamma"] as const;
  const items = titles.map(() => newId<RecordId>());
  const beta = items[1] as RecordId;
  await send(
    ...titles.map((title, n): Sent => {
      const values = { type: "book" as const, title };
      return { type: "item.create", item: items[n] as RecordId, values };
    }),
  );
  const device = at.device(0);
  device.way.keeps = /^POST .*\/commands$/;
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  await shows(tab, ...titles);
  const pane = paneOf(tab);
  const field = pane.getByLabel("Add a tag");
  const holders = async (tag: string) =>
    (await tagsOf(tab)).filter((name) => name?.startsWith(`${tag}, `));
  const sentFor = (item: RecordId, tag: string) =>
    tagsSent(device).flatMap((command) =>
      command.item === item && command.tag === tag ? [command.base] : [],
    );

  await tabUntil(tab, "Entries in All entries");
  await tab.keyboard.press("Control+a");
  await pane.getByText("3 entries selected").waitFor();
  await hold(tab, "edit");
  await field.fill("ice");
  await field.press("Enter");
  await field.press("Enter");
  await keeps(tab, "edit");
  await field.fill("r");
  await letGo(tab, "edit");
  await tagOf(tab, "ice, 3 items").waitFor();
  await sleep(500);
  at.equal(await field.inputValue(), "r", "a text that is typed during a save stays in the field");
  at.equal(
    [await holders("r"), sentFor(beta, "r")],
    [[], []],
    "a second Enter during a save gives what is typed next to no entry",
  );

  await field.fill("");
  await at.becomesEqual(() => mayClose(tab), true, "an empty field holds nothing");
  await hold(tab, "edit");
  await field.fill("hail");
  await field.press("Enter");
  await keeps(tab, "edit");
  await field.press("Escape");
  await letGo(tab, "edit");
  await tagOf(tab, "hail, 3 items").waitFor();
  await at.becomesEqual(() => mayClose(tab), true, "Escape during a save leaves nothing open");
  await change({ type: "item.tag", item: beta, tag: "sleet", present: true, base: null });
  await tagOf(tab, "sleet, 1 item").waitFor({ timeout: limits.sync });
  await change({
    ...{ type: "item.tag", item: beta, tag: "sleet" },
    ...{ present: false, base: await cellOf(beta, "tag:sleet") },
  });
  await tagOf(tab, "sleet, 1 item").waitFor({ state: "hidden", timeout: limits.sync });
  const removed = await cellOf(beta, "tag:sleet");
  await field.fill("sleet");
  await field.press("Enter");
  await tab.getByText(/ now ha(s|ve) the tag sleet$/).waitFor();
  await at.becomesEqual(
    () => sentFor(beta, "sleet"),
    [removed],
    "a text after Escape during a save begins on the versions of its first key",
    "sync",
  );
  await at.becomesEqual(
    () => holders("sleet"),
    ["sleet, 3 items"],
    "the tag goes to the entry whose tag was taken off before the first key",
    "sync",
  );
  at.equal(await toDecide(tab), 0, "nothing waits to be decided");

  await hold(tab, "edit");
  await field.fill("rain");
  await field.press("Enter");
  await keeps(tab, "edit");
  await tab.keyboard.type("s");
  await field.press("Enter");
  await tab.keyboard.press("Backspace");
  await letGo(tab, "edit");
  await at.becomesEqual(
    () => holders("rains"),
    ["rains, 3 items"],
    "an Enter that waits goes out when the field comes back to the words before it",
    "look",
  );
  at.equal(await field.inputValue(), "rain", "the words typed after an Enter that waits stay");

  await field.fill("");
  await at.becomesEqual(() => mayClose(tab), true, "an emptied field holds nothing");
  await hold(tab, "edit");
  await field.fill("art");
  await field.press("Enter");
  await keeps(tab, "edit");
  await tab.keyboard.type("s");
  await letGo(tab, "edit");
  await tagOf(tab, "art, 3 items").waitFor();
  await change({ type: "item.tag", item: beta, tag: "artist", present: true, base: null });
  await tagOf(tab, "artist, 1 item").waitFor({ timeout: limits.sync });
  await change({
    ...{ type: "item.tag", item: beta, tag: "artist" },
    ...{ present: false, base: await cellOf(beta, "tag:artist") },
  });
  await tagOf(tab, "artist, 1 item").waitFor({ state: "hidden", timeout: limits.sync });
  const away = await cellOf(beta, "tag:artist");
  at.equal(await field.inputValue(), "arts", "the letter typed during a save stays");
  await tab.keyboard.press("Backspace");
  await tab.keyboard.type("ist");
  await field.press("Enter");
  await at.becomesEqual(
    () => sentFor(beta, "artist"),
    [null],
    "a text that comes back to the saved words keeps the versions of its first key",
    "sync",
  );
  await at.becomesEqual(
    () => toDecide(tab),
    1,
    "the removal of the other comes back as a conflict",
    "sync",
  );
  at.equal(await cellOf(beta, "tag:artist"), away, "the server keeps the removal of the other");

  await at.becomesEqual(() => field.inputValue(), "", "the field rests empty after its saves");
  await hold(tab, "edit");
  await field.fill("hue");
  await field.press("Enter");
  await keeps(tab, "edit");
  await tab.keyboard.type("s");
  await letGo(tab, "edit");
  await tagOf(tab, "hue, 3 items").waitFor();
  await change({
    ...{ type: "item.tag", item: beta, tag: "hue" },
    ...{ present: false, base: await cellOf(beta, "tag:hue") },
  });
  await tagOf(tab, "hue, 2 items").waitFor({ timeout: limits.sync });
  const taken = await cellOf(beta, "tag:hue");
  await hold(tab, "edit");
  await field.press("Enter");
  await keeps(tab, "edit");
  await field.press("Escape");
  at.equal(await field.inputValue(), "", "Escape during a second save leaves the field empty");
  await letGo(tab, "edit");
  await tagOf(tab, "hues, 3 items").waitFor();
  await sleep(500);
  await tab.keyboard.press("Tab");
  await sleep(500);
  at.equal(
    [sentFor(beta, "hue"), await cellOf(beta, "tag:hue")],
    [[null], taken],
    "Escape after several saves sends none of the tags before again",
  );
  await at.becomesEqual(() => mayClose(tab), true, "Escape after several saves holds nothing");

  const long = "y".repeat(5_000);
  await hold(tab, "edit");
  await field.fill("fog");
  await field.press("Enter");
  await keeps(tab, "edit");
  await field.fill(long);
  await field.press("Enter");
  await field.fill("dusk");
  await field.press("Enter");
  await letGo(tab, "edit");
  await tagOf(tab, "dusk, 3 items").waitFor();
  await at.becomesEqual(
    () => field.inputValue(),
    long,
    "a tag that is not taken comes back when a later one is taken",
    "look",
  );
  at.equal(
    await pane.getByText(/^This is too long\./).count(),
    1,
    "a tag that is not taken comes back with its reason",
  );
  await field.press("Escape");
  await at.becomesEqual(() => mayClose(tab), true, "a tag that is taken back holds nothing");
}

async function listAfterClick(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const alpha = newId<RecordId>();
  const outer = newId<RecordId>();
  await send(
    { type: "collection.create", collection: outer, parent: null, values: { name: "Outer" } },
    { type: "collection.create", collection: newId(), parent: outer, values: { name: "Inner" } },
    { type: "item.create", item: alpha, values: { type: "book", title: "Alpha", date: "1990" } },
    { type: "note.create", note: newId(), parent: alpha, values: { text: "<p>Wet note</p>" } },
    ...Array.from(
      { length: 40 },
      (_, n): Sent => ({
        type: "item.create",
        item: newId(),
        values: { type: "book", title: `Item ${String(n + 10)}`, date: String(2000 + n) },
      }),
    ),
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await calm(tab);
  await lineOf(tab, "Item 49").waitFor({ state: "attached" });
  const { keyboard } = tab;
  const grid = gridOf(tab);
  const pane = paneOf(tab);
  const menu = tab.getByRole("menu");

  await tabUntil(tab, "Entries in All entries");
  const ring = await grid.evaluate((grid) => {
    const { outlineStyle, outlineWidth, boxShadow } = getComputedStyle(grid);
    return (outlineStyle !== "none" && Number.parseFloat(outlineWidth) > 0) || boxShadow !== "none";
  });
  at.holds(ring, "the list without a cursor shows that it has the focus");

  await lineOf(tab, "Item 15").click();
  await grid.getByRole("button", { name: "Year" }).click();
  await keyboard.press("ArrowDown");
  await at.becomesEqual(
    () => selectedOf(tab),
    ["Item 16"],
    "an arrow key after a click on the head moves in the list",
  );

  await lineOf(tab, "Item 16").click({ button: "right" });
  await menu.waitFor();
  await lineOf(tab, "Item 12").hover();
  await tab.mouse.wheel(0, 200);
  await at.becomesEqual(() => menu.count(), 0, "the wheel over the list closes the menu");

  await grid.getByRole("button", { name: "Title" }).click();
  await lineOf(tab, "Alpha").click();
  await pane.getByRole("button", { name: "Show Wet note" }).click();
  await tab.locator("#pane-back").waitFor();
  await keyboard.press("Escape");
  await lineOf(tab, "Alpha").click();
  await tab.locator("#pane-back").waitFor({ state: "hidden" });
  await at.becomesEqual(
    () => pane.getByLabel("Title", { exact: true }).inputValue(),
    "Alpha",
    "a click on the row of the entry shows the entry",
  );

  await shelfOf(tab, "Outer").locator(".twist").click();
  await shelfOf(tab, "Inner").click({ button: "right" });
  await choose(tab, "Move to");
  await tab.getByRole("option", { name: "Not inside another collection" }).click();
  await press(tab, "Move");
  await until("Inner at the top", async () => {
    return (await shelfOf(tab, "Inner").getAttribute("aria-level")) === "1";
  });
  await at.becomesEqual(
    () =>
      shelfOf(tab, "Outer")
        .locator(".twist")
        .evaluate((twist) => getComputedStyle(twist, "::before").content),
    '""',
    "a collection without collections inside shows no twist",
  );
}

async function deletionReadOnce(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const shelf = newId<RecordId>();
  const [gamma, yew] = [newId<RecordId>(), newId<RecordId>()];
  const filed = `collection:${shelf}`;
  const into = async (present: boolean): Promise<Sent> => ({
    ...{ type: "item.collect", item: gamma, collection: shelf, present },
    base: await cellOf(gamma, filed),
  });
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "item.create", item: gamma, values: { type: "book", title: "Gamma" } },
    { type: "item.create", item: yew, values: { type: "book", title: "Yew" } },
  );
  const device = at.device(0);
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  const pane = paneOf(tab);
  const reads = ["ids", "chosen"];
  const title = () => pane.getByLabel("Title", { exact: true }).inputValue();

  await tab.getByRole("button", { name: "Unfiled", exact: true }).click();
  await shows(tab, "Gamma", "Yew");
  await lineOf(tab, "Gamma").click();
  await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await change(await into(true));
  await shows(tab, "Yew");
  await at.becomesEqual(
    async () => [await selectedOf(tab), await title()],
    [["Yew"], "Yew"],
    "a picked row that leaves leaves the entry beside the list",
    "look",
  );
  for (const name of reads) {
    await hold(tab, name);
  }
  await gridOf(tab).focus();
  await tab.keyboard.press("Delete");
  await keepsOne(tab, reads);
  await letOne(tab, reads);
  await sleep(300);
  await change(await into(false));
  await until("the row that came back", async () => (await titlesOf(tab)).includes("Gamma"));
  for (const name of reads) {
    await letGo(tab, name);
  }
  await at.becomesEqual(
    () => titlesOf(tab),
    ["Gamma"],
    "Delete moves to the trash only what the list showed at the key, also when a row comes back",
    "look",
  );
  await tab.getByRole("button", { name: "Trash", exact: true }).click();
  await at.becomesEqual(() => titlesOf(tab), ["Yew"], "the trash holds only that row", "look");
}

async function tagReadOnce(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const [alpha, gamma] = [newId<RecordId>(), newId<RecordId>()];
  await send(
    { type: "item.create", item: alpha, values: { type: "book", title: "Alpha" } },
    { type: "item.create", item: gamma, values: { type: "book", title: "Gamma" } },
    { type: "item.tag", item: gamma, tag: "mist", present: true, base: null },
    { type: "item.tag", item: gamma, tag: "haze", present: true, base: null },
    { type: "item.tag", item: gamma, tag: "fog", present: true, base: null },
  );
  const device = at.device(0);
  device.way.keeps = /^POST .*\/commands$/;
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const change = async (...commands: Sent[]) => {
    await send(...commands);
    await askLibraries(tab);
  };
  const pane = paneOf(tab);
  const field = pane.getByLabel("Add a tag");
  const reads = ["ids", "chosen", "tagsOf"];
  const sentFor = (item: RecordId, tag: string) =>
    tagsSent(device).flatMap((command) =>
      command.item === item && command.tag === tag ? [command.base] : [],
    );
  const takenOff = async (tag: string) => {
    const before = await cellOf(gamma, `tag:${tag}`);
    await change({ type: "item.tag", item: gamma, tag, present: false, base: before });
    await tagOf(tab, `${tag}, 1 item`).waitFor({ state: "hidden", timeout: limits.sync });
    return { before, after: await cellOf(gamma, `tag:${tag}`) };
  };

  await shows(tab, "Alpha", "Gamma");
  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Gamma").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  for (const name of reads) {
    await hold(tab, name);
  }
  await field.press("m");
  await keepsOne(tab, reads);
  await letOne(tab, reads);
  await sleep(300);
  const mist = await takenOff("mist");
  for (const name of reads) {
    await letGo(tab, name);
  }
  await tab.keyboard.type("ist");
  await field.press("Enter");
  await at.becomesEqual(() => sentFor(gamma, "mist").length, 1, "the tag goes out", "sync");
  await synced(tab);
  at.equal(
    sentFor(gamma, "mist"),
    [mist.before],
    "the first key of a tag reads the entries and the versions of their tags in one answer",
  );
  await at.becomesEqual(
    () => toDecide(tab),
    1,
    "a removal between the two looks of the first key comes back as a conflict",
    "look",
  );
  at.equal(await cellOf(gamma, "tag:mist"), mist.after, "the server keeps that removal");

  await hold(tab, "edit");
  await lineOf(tab, "Alpha").dragTo(tagOf(tab, "haze, 1 item"));
  await keeps(tab, "edit");
  const haze = await takenOff("haze");
  await letGo(tab, "edit");
  await at.becomesEqual(
    () => sentFor(alpha, "haze"),
    [null],
    "the drop tags the other entry",
    "sync",
  );
  await sleep(500);
  at.equal(
    [sentFor(gamma, "haze"), await cellOf(gamma, "tag:haze")],
    [[], haze.after],
    "a drop leaves out an entry that has the tag when its edit is made",
  );

  await hold(tab, "cell");
  await lineOf(tab, "Alpha").dragTo(tagOf(tab, "fog, 1 item"));
  await keeps(tab, "cell");
  const fog = await takenOff("fog");
  await letGo(tab, "cell");
  await at.becomesEqual(
    () => [sentFor(alpha, "fog"), sentFor(gamma, "fog")],
    [[null], [fog.before]],
    "a drop sends the versions that it read with its entries, also after a removal between its two looks",
    "sync",
  );
  await at.becomesEqual(
    () => toDecide(tab),
    2,
    "a removal between the two looks of a drop comes back as a conflict",
    "sync",
  );
  at.equal(
    await cellOf(gamma, "tag:fog"),
    fog.after,
    "the server keeps the removal before the drop",
  );
}

async function refusedFiling(at: Trial): Promise<void> {
  const send = async (...commands: Sent[]) => (await program(at.user)).send(...commands);
  const box = newId<RecordId>();
  const [alpha, gamma, yew] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  await send(
    { type: "collection.create", collection: box, parent: null, values: { name: "Box" } },
    ...(
      [
        [alpha, "Alpha"],
        [gamma, "Gamma"],
        [yew, "Yew"],
      ] as const
    ).map(
      ([item, title]): Sent => ({ type: "item.create", item, values: { type: "book", title } }),
    ),
    ...[gamma, yew].map(
      (item): Sent => ({ type: "item.collect", item, collection: box, present: true, base: null }),
    ),
  );
  const device = at.device(0);
  await device.launch();
  await mayHold(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const dialog = tab.getByRole("dialog");
  const refused = "A change of yours was not taken. It is kept under “Changes to decide”.";
  const said = () =>
    tab.locator('.status [role="status"]').evaluate((status) => status.textContent);
  const unfile = async (title: string) => {
    const second = await device.newTab();
    await isOpen(second);
    await say(second, false);
    await shelfOf(second, "Box").click();
    await lineOf(second, title).click();
    await second.keyboard.press("Delete");
    const asked = second.getByRole("dialog");
    await asked.getByRole("button", { name: "Remove from this collection", exact: true }).click();
    await lineOf(second, title).waitFor({ state: "hidden" });
    await second.close();
  };

  await shows(tab, "Alpha", "Gamma", "Yew");
  await device.connect(tab, false);
  await lineOf(tab, "Alpha").click();
  await lineOf(tab, "Gamma").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await tab.getByRole("button", { name: "Add to collection", exact: true }).click();
  await dialog.getByRole("option", { name: "Box", exact: true }).waitFor();
  await unfile("Gamma");
  await dialog.getByRole("option", { name: "Box", exact: true }).click();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await at.becomesEqual(
    said,
    `1 item added to Box${refused}`,
    "an addition to a collection says how many were not taken and where they wait",
    "look",
  );

  await lineOf(tab, "Yew").click();
  await pane.getByLabel("Title", { exact: true }).waitFor();
  await hold(tab, "cell");
  await lineOf(tab, "Yew").dragTo(shelfOf(tab, "Box"));
  await keeps(tab, "cell");
  await unfile("Yew");
  await letGo(tab, "cell");
  await at.becomesEqual(
    said,
    refused,
    "a drop on a collection that is not taken says so and where it waits",
    "look",
  );
  await device.connect(tab, true);
  await synced(tab);
  await at.becomesEqual(
    () => toDecide(tab),
    2,
    "both refused additions wait to be decided",
    "sync",
  );
}

async function soleRowLeft(at: Trial): Promise<void> {
  const twig = newId<RecordId>();
  const { tab, pane, opens } = await withFiles(at, undefined, [
    { type: "item.create", item: twig, values: { type: "book", title: "Twig" } },
  ]);
  const { send } = await program(at.user);
  const two = pane.getByText("2 entries selected");
  const away = async (is: boolean) => {
    const base = await cellOf(twig, "trashed");
    await send({ type: "record.trash", record: twig, trashed: is, base });
    await askLibraries(tab);
    await lineOf(tab, "Twig").waitFor({ state: is ? "hidden" : "visible", timeout: limits.sync });
  };
  const trashed = async (is: boolean) => {
    await away(is);
    await two.waitFor({ state: is ? "hidden" : "visible" });
  };

  await lineOf(tab, "Lone.pdf").click();
  await lineOf(tab, "Twig").click({ modifiers: ["Control"] });
  await pane.getByText("2 entries selected").waitFor();
  await trashed(true);
  await gridOf(tab).focus();
  await tab.keyboard.press("Enter");
  await opens("Enter on the one picked row that the list still shows", "Lone.pdf");
  await trashed(false);
  await trashed(true);
  await lineOf(tab, "Lone.pdf").dblclick();
  await opens("a double click on the one picked row that the list still shows", "Lone.pdf");

  await away(false);
  await tab.getByRole("button", { name: "Trash", exact: true }).click();
  await tab.getByRole("button", { name: "All entries", exact: true }).click();
  await lineOf(tab, "Lone.pdf").click();
  await lineOf(tab, "Twig").click({ modifiers: ["Control"] });
  await two.waitFor();
  await away(true);
  await at.becomes(
    () => tab.evaluate(() => new URLSearchParams(location.search).has("entry")),
    (is) => is,
    "the address names the one picked row that is left",
  );
  await sleep(500);
  await tab.goBack();
  await tab.getByRole("heading", { name: "Trash", exact: true }).waitFor();
  await calm(tab);
  await sleep(500);
  at.equal(
    [await selectedOf(tab), await two.count()],
    [[], 0],
    "Back from the one picked row that is left to a step without an entry chooses nothing",
  );
  await tab.goForward();
  await tab.getByRole("heading", { name: "All entries", exact: true }).waitFor();
  await at.becomesEqual(
    () => selectedOf(tab),
    ["Lone.pdf"],
    "Forward to the step of the one row that is left chooses that row",
  );
  await away(false);
  await sleep(500);
  at.equal(
    [await selectedOf(tab), await two.count()],
    [["Lone.pdf"], 0],
    "the row that left before a Back is not chosen again when it comes back",
  );

  await lineOf(tab, "Twig").click({ modifiers: ["Control"] });
  await two.waitFor();
  await trashed(true);
  await gridOf(tab).focus();
  await tab.keyboard.press("Enter");
  const reader = tab.getByRole("dialog", { name: "Lone.pdf" });
  await reader.waitFor();
  await away(false);
  await sleep(500);
  await tab.getByRole("button", { name: "Close the file" }).click();
  await reader.waitFor({ state: "detached" });
  await at.becomesEqual(
    async () => [await selectedOf(tab), await two.count()],
    [["Lone.pdf", "Twig"], 1],
    "a file closed after the other picked row came back keeps both picks",
  );
  await at.becomes(
    () => tab.evaluate(() => new URLSearchParams(location.search).has("entry")),
    (is) => !is,
    "the address names no entry beside two picked rows",
  );
}

const mayHold = (device: Device): Promise<void> =>
  device.context.addInitScript(() => {
    const { postMessage } = BroadcastChannel.prototype;
    const kept: { name: string; send: () => void }[] = [];
    window.held = [];
    BroadcastChannel.prototype.postMessage = function (message) {
      const { do: work, question } = message?.ask ?? {};
      const names = [work, question?.ask, `${question?.ask} ${question?.record}`];
      const name = window.held?.find((held) => names.includes(held));
      if (name === undefined) {
        postMessage.call(this, message);
      } else {
        kept.push({ name, send: () => postMessage.call(this, message) });
      }
    };
    window.keeps = (name) => kept.some((one) => one.name === name);
    window.letGo = (name) => {
      window.held = (window.held ?? []).filter((held) => held !== name);
      for (const { send } of kept.filter((one) => one.name === name)) {
        send();
      }
      kept.splice(0, kept.length, ...kept.filter((one) => one.name !== name));
    };
    window.letOne = (names) => {
      const at = kept.findIndex((one) => names.includes(one.name));
      kept.splice(at, at < 0 ? 0 : 1).forEach(({ send }) => send());
    };
  });

const hold = (tab: Tab, name: string) => tab.evaluate((name) => void window.held?.push(name), name);
const letGo = (tab: Tab, name: string) => tab.evaluate((name) => window.letGo?.(name), name);
const keeps = (tab: Tab, name: string) =>
  until(`a request of the kind ${name} that waits`, () =>
    tab.evaluate((name) => window.keeps?.(name) === true, name),
  );
const keepsOne = (tab: Tab, names: readonly string[]) =>
  until(`a request of one of the kinds ${names.join(", ")} that waits`, () =>
    tab.evaluate((names) => names.some((name) => window.keeps?.(name) === true), names),
  );
const letOne = (tab: Tab, names: readonly string[]) =>
  tab.evaluate((names) => window.letOne?.(names), names);

async function withFiles(
  at: Trial,
  prepare?: (device: Device) => Promise<void>,
  more: readonly Sent[] = [],
) {
  const { send } = await program(at.user);
  await send(
    { type: "item.create", item: newId(), values: { type: "book", title: "Bare" } },
    { type: "note.create", note: newId(), parent: null, values: { text: "<p>Loose words</p>" } },
    ...more,
  );
  const device = at.device(0);
  await device.launch();
  await prepare?.(device);
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const reader = tab.getByRole("dialog");
  const closeFile = async () => {
    await tab.getByRole("button", { name: "Close the file" }).click();
    await until("the focus on the list after the file", () =>
      gridOf(tab).evaluate((grid) => grid === document.activeElement),
    );
  };
  const opensNothing = async (about: string) => {
    await sleep(500);
    const opened = await reader.count();
    at.equal(opened, 0, `${about} opens nothing`);
    if (opened > 0) {
      await closeFile();
    }
  };
  const opens = async (about: string, name = "Rivers.pdf") => {
    await at.becomesEqual(() => tab.getByRole("dialog", { name }).count(), 1, about, "look");
    if ((await reader.count()) > 0) {
      await closeFile();
    }
  };
  await create(tab, "Article", "Rivers");
  for (const file of [
    { name: "Notes.txt", mimeType: "text/plain", buffer: Buffer.from("Plain words") },
    paper("Old.pdf", "Words of an old file"),
    paper("Rivers.pdf", "The word is estuary"),
  ]) {
    await pane.locator("input[type=file]").setInputFiles([file]);
    await pane.getByRole("button", { name: `Download ${file.name}` }).waitFor();
  }
  await press(tab, "Move Old.pdf to the trash");
  await pane.getByRole("button", { name: "Open Old.pdf" }).waitFor({ state: "hidden" });
  const alone = paper("Lone.pdf", "A word that stands alone");
  await tab.locator(".library > input[type=file]").setInputFiles([alone]);
  await lineOf(tab, "Lone.pdf").waitFor();
  return { device, tab, pane, reader, closeFile, opensNothing, opens };
}

const isIn = (place: Locator) =>
  place.evaluate((place) => place.contains(document.activeElement)).catch(() => false);

async function doubleClick(at: Trial): Promise<void> {
  const { tab, pane, reader, closeFile, opensNothing, opens } = await withFiles(at);
  const { keyboard } = tab;
  const goesTo = (about: string, isThere: () => Promise<boolean>) =>
    at.becomes(isThere, (is) => is, about, "look");

  await lineOf(tab, "Rivers").dblclick();
  await until("a file after a double click", async () => (await reader.count()) === 1, "look");
  await read(tab, 0);
  await closeFile();
  await lineOf(tab, "Lone.pdf").dblclick();
  await tab.getByRole("dialog", { name: "Lone.pdf" }).waitFor();
  await closeFile();

  for (const key of ["Control", "Shift"]) {
    await lineOf(tab, "Rivers").click();
    await lineOf(tab, "Rivers").dblclick({ modifiers: [key] });
    await opensNothing(`a double click with ${key}`);
  }
  await lineOf(tab, "Bare").click({ modifiers: ["Control"] });
  await tab.getByText("2 selected").waitFor();
  await lineOf(tab, "Rivers").dblclick({ modifiers: ["Control"] });
  await tab.getByText("2 selected").waitFor();
  await opensNothing("a double click with Control on one of two selected rows");
  await keyboard.press("Enter");
  await opensNothing("the key Enter with two selected rows");
  at.equal(await isIn(gridOf(tab)), true, "the key Enter with two selected rows keeps the focus");
  await lineOf(tab, "Rivers").dblclick();
  await at.becomesEqual(() => selectedOf(tab), ["Rivers"], "a double click selects its row");
  await opensNothing("a double click on one of two selected rows");
  await lineOf(tab, "Rivers").click();
  await gridOf(tab).getByRole("button", { name: "Title" }).dblclick();
  await opensNothing("a double click on the head");
  await shows(tab, "Bare", "Lone.pdf", "Loose words", "Rivers");

  await gridOf(tab).focus();
  await keyboard.press("Control+Enter");
  await opensNothing("the key Enter with Control");
  await gridOf(tab).focus();
  await keyboard.press("Enter");
  await opens("the key Enter opens the PDF of the selected item");
  await tabUntil(tab, "Type");
  at.equal(await isIn(pane), true, "the key Tab leads from the list into the entry");

  await lineOf(tab, "Loose words").dblclick();
  await until("the focus in the editor of a note", () => isIn(editorOf(tab)));
  await keyboard.type("Typed after a double click. ");
  await atServer("Typed after a double click");
  await lineOf(tab, "Loose words").click();
  await keyboard.press("Enter");
  await goesTo("the key Enter puts the focus into the editor of a note", () => isIn(editorOf(tab)));
  await lineOf(tab, "Bare").dblclick();
  await until("the focus in the entry of an item without a file", () => isIn(pane));
  at.equal(await focusIsAt(tab, "Top"), true, "an item without a file gets the focus in its entry");
  await opensNothing("a double click on an item without a file");
  await lineOf(tab, "Bare").click();
  await keyboard.press("Enter");
  await goesTo("the key Enter puts the focus into the entry of an item without a file", () =>
    focusIsAt(tab, "Top"),
  );
  await select(tab, "Rivers");
  await press(tab, "Move Rivers.pdf to the trash");
  await pane.getByRole("button", { name: "Open Rivers.pdf" }).waitFor({ state: "hidden" });
  await lineOf(tab, "Bare").click();
  await lineOf(tab, "Rivers").dblclick();
  await until("the focus in the entry of an item whose PDFs are in the trash", () => isIn(pane));
  await opensNothing("a double click on an item whose PDFs are in the trash");

  for (const title of ["Bare", "Loose words"]) {
    await lineOf(tab, title).click();
    await press(tab, "Move to the trash");
    await lineOf(tab, title).waitFor({ state: "detached" });
  }
  await press(tab, "Trash");
  const onEntry = () => focusIsAt(tab, "The selected entry");
  for (const title of ["Loose words", "Bare"]) {
    await lineOf(tab, title).dblclick();
    await goesTo(`a double click puts the focus on the entry of ${title} in the trash`, onEntry);
  }
  await lineOf(tab, "Bare").click();
  await keyboard.press("Enter");
  await goesTo("the key Enter puts the focus on an entry in the trash", onEntry);

  await press(tab, "All entries");
  await select(tab, "Rivers");
  await pane.getByRole("button", { name: "Add a creator", exact: true }).click();
  await pane.getByLabel("Given name of creator 1").fill("Solo");
  await pane.getByLabel("Given name of creator 1").press("Enter");
  await pane.getByText("A creator with a given name also needs a family name.").waitFor();
  await press(tab, "Move Notes.txt to the trash");
  await pane.getByRole("button", { name: "Download Notes.txt" }).waitFor({ state: "hidden" });
  await press(tab, "Move to the trash");
  await lineOf(tab, "Rivers").waitFor({ state: "detached" });
  await press(tab, "Trash");
  await lineOf(tab, "Rivers").dblclick();
  await goesTo("a double click passes over a control that takes no input", () =>
    focusIsAt(tab, "Family name of creator 1"),
  );
}

async function lateAfterDoubleClick(at: Trial): Promise<void> {
  const { tab, pane, reader, closeFile, opensNothing } = await withFiles(at, mayHold);
  const marks = (about: string, wanted: number) =>
    at.becomesEqual(() => marksOf(tab).count(), wanted, about, "look");
  const drawn = tab.locator('.page[data-page="0"][data-drawn] p.only-read');
  await select(tab, "Rivers");
  const below = pane.locator("[data-child]").filter({ hasText: "Notes.txt" });
  const notes = `record ${await below.getAttribute("data-child")}`;
  const rivers = `record ${await lineOf(tab, "Rivers").getAttribute("data-record")}`;
  const loose = `record ${await lineOf(tab, "Loose words").getAttribute("data-record")}`;
  const asks = async (held: string, title = "Rivers") => {
    await lineOf(tab, "Bare").click();
    await hold(tab, held);
    await lineOf(tab, title).dblclick();
  };

  await asks(rivers);
  for (const selected of [2, 1]) {
    await lineOf(tab, "Bare").click({ modifiers: ["Control"] });
    await until(
      `${selected} selected rows`,
      async () => (await selectedOf(tab)).length === selected,
    );
  }
  await letGo(tab, rivers);
  await until("the entry of the row beside the list", async () => {
    const title = pane.getByLabel("Title", { exact: true });
    return (await title.count()) > 0 && (await title.first().inputValue()) === "Rivers";
  });
  await opensNothing("a double click on a row that was then selected with another");

  await asks(notes);
  await pane.getByRole("button", { name: "Download Rivers.pdf" }).waitFor();
  await tab.keyboard.press("Tab");
  await until("the focus after the key Tab", () => focusIsAt(tab, "Title"));
  await letGo(tab, notes);
  await pane.getByRole("button", { name: "Download Notes.txt" }).waitFor();
  await opensNothing("a double click before another key");
  at.equal(await focusIsAt(tab, "Title"), true, "the focus stays where the key Tab put it");
  await lineOf(tab, "Bare").click();
  await hold(tab, notes);
  await lineOf(tab, "Rivers").click();
  await tab.keyboard.press("Enter");
  await tab.keyboard.press("Control+ArrowDown");
  await letGo(tab, notes);
  await opensNothing("the key Enter before another key of the list");

  await asks(notes);
  await lineOf(tab, "Lone.pdf").dblclick();
  await tab.getByRole("dialog", { name: "Lone.pdf" }).waitFor();
  await drawn.waitFor({ state: "attached" });
  await letGo(tab, notes);
  await highlight(tab);
  await marks("a highlight in the file of the later double click", 1);
  at.equal(
    await reader.getAttribute("aria-label"),
    "Lone.pdf",
    "the reader keeps the file of the later double click",
  );
  await closeFile();
  await lineOf(tab, "Lone.pdf").dblclick();
  await drawn.waitFor({ state: "attached" });
  await marks("the highlight is below the file of the later double click", 1);
  await closeFile();
  await lineOf(tab, "Rivers").dblclick();
  await drawn.waitFor({ state: "attached" });
  await marks("the file of the earlier double click has no highlight", 0);
  await closeFile();

  await asks(rivers);
  await sleep(300);
  await letGo(tab, rivers);
  await at.becomesEqual(
    () => reader.count(),
    1,
    "a double click opens the file of an entry that answers late",
    "look",
  );
  await closeFile();
  await asks(loose, "Loose words");
  await sleep(300);
  await letGo(tab, loose);
  await until("the focus in the editor of a note that answers late", () => isIn(editorOf(tab)));
  await tab.keyboard.type("Typed after a late answer. ");
  await atServer("Typed after a late answer");
}

async function lateTextAfterDoubleClick(at: Trial): Promise<void> {
  const note = newId<RecordId>();
  const text = `<p>A long note</p>${"<p>Words of a long note.</p>".repeat(2_600)}`;
  const { send } = await program(at.user);
  await send({ type: "note.create", note, parent: null, values: { text } });
  const device = at.device(0);
  await device.launch();
  const held: (() => Promise<void>)[] = [];
  let isHeld = true;
  await device.context.route("**/notes/*/text", (asked) => {
    const go = () => asked.continue();
    if (isHeld) {
      held.push(go);
    } else {
      void go();
    }
  });
  const tab = await device.newTab();
  await device.signIn(tab, at.user);
  const line = tab.locator(`tr[data-record="${note}"]`);
  await line.waitFor();
  await until("the question for the text of the note", async () => held.length > 0, "sync");
  await line.dblclick();
  await paneOf(tab).getByText("on its way").waitFor();
  await sleep(300);
  isHeld = false;
  for (const go of held.splice(0)) {
    await go();
  }
  await at.becomes(
    () => isIn(editorOf(tab)),
    (is) => is,
    "a double click puts the focus into the editor of a note whose text comes after it",
    "look",
  );
  if (await isIn(editorOf(tab))) {
    await tab.keyboard.type("Typed after the text came. ");
    await atServer("Typed after the text came");
  }
}

async function withWaiting(at: Trial, more: readonly Sent[] = []) {
  const made = await withFiles(at, mayHold, more);
  const { tab } = made;
  const rivers = await lineOf(tab, "Rivers").getAttribute("data-record");
  const bare = await lineOf(tab, "Bare").getAttribute("data-record");
  const stays = async (titles: readonly string[], about: string) => {
    await sleep(500);
    at.equal(await selectedOf(tab), titles, about);
  };
  const begin = async () => {
    await gridOf(tab).evaluate((grid) => {
      grid.scrollTop = 0;
    });
    await lineOf(tab, "Rivers").click();
    await select(tab, "Bare");
  };
  const asks = async () => {
    await hold(tab, `record ${rivers}`);
    await lineOf(tab, "Rivers").dblclick();
  };
  const answers = () => letGo(tab, `record ${rivers}`);
  return { ...made, bare, stays, begin, asks, answers };
}

async function clickAfterKey(at: Trial): Promise<void> {
  const { tab, pane, opensNothing, opens, begin, asks, answers } = await withWaiting(
    at,
    books(...Array.from({ length: 160 }, (_, n) => `T${String(n).padStart(3, "0")}`)),
  );
  const { keyboard } = tab;
  const waits = async (then: () => Promise<void>) => {
    await begin();
    await hold(tab, "ids");
    await keyboard.press("End");
    await keyboard.press("Enter");
    await then();
    await letGo(tab, "ids");
  };

  await begin();
  await hold(tab, "ids");
  await keyboard.press("End");
  await keyboard.press("Enter");
  await letGo(tab, "ids");
  await until("the entry of the last row beside the list", async () => {
    const title = pane.getByLabel("Title", { exact: true });
    return (await title.count()) > 0 && (await title.first().inputValue()) === "T159";
  });
  await at.becomes(
    () => focusIsAt(tab, "Top"),
    (is) => is,
    "the key Enter after the key End opens the row that End selects",
    "look",
  );
  await waits(() => lineOf(tab, "Rivers").click());
  await opensNothing("the key Enter before a click on another row");
  at.equal(await selectedOf(tab), ["Rivers"], "a click after the key End keeps its row");
  await waits(asks);
  await answers();
  await opens("a double click opens its file when the keys End and Enter before it end after it");
  await select(tab, "Rivers");
  const below = pane.locator("[data-child]").filter({ hasText: "Notes.txt" });
  const notes = `record ${await below.getAttribute("data-child")}`;
  await begin();
  await hold(tab, notes);
  await hold(tab, "ids");
  await keyboard.press("End");
  await keyboard.press("Enter");
  await lineOf(tab, "Rivers").dblclick();
  await keeps(tab, notes);
  await hold(tab, "place");
  await letGo(tab, "ids");
  await sleep(500);
  await letGo(tab, notes);
  await opens("a double click opens its file when the key Enter before it ends after it");
  await letGo(tab, "place");
}

async function rowFarAway(at: Trial): Promise<void> {
  const { device, tab, pane, opens, opensNothing, begin } = await withWaiting(
    at,
    books(...Array.from({ length: 160 }, (_, n) => `T${String(n).padStart(3, "0")}`)),
  );
  await select(tab, "Rivers");
  const below = pane.locator("[data-child]").filter({ hasText: "Notes.txt" });
  const notes = `record ${await below.getAttribute("data-child")}`;
  const file = pane.locator("[data-child]").filter({ hasText: "Rivers.pdf" });
  const pdf = `record ${await file.getAttribute("data-child")}`;
  const other = await device.newTab();
  await isOpen(other);
  const waits = async () => {
    await begin();
    await hold(tab, notes);
    await lineOf(tab, "Rivers").dblclick();
    await keeps(tab, notes);
  };

  await waits();
  await gridOf(tab).evaluate((grid) => {
    grid.scrollTop = grid.scrollHeight;
  });
  await lineOf(tab, "Rivers").waitFor({ state: "detached" });
  await letGo(tab, notes);
  await opens("a double click opens its row after the list is scrolled away from it");

  await waits();
  await select(other, "Rivers");
  await write(other, "Title", "Zz Rivers");
  await until("the new title in the list", async () => !(await titlesOf(tab)).includes("Rivers"));
  await letGo(tab, notes);
  await opens("a double click opens its row after another tab moves it to the end of the list");
  await write(other, "Title", "Rivers");

  const narrows = async (words: string) => {
    await begin();
    await hold(tab, notes);
    await hold(tab, "list");
    await searchOf(tab).fill(words);
    await lineOf(tab, "Rivers").dblclick();
    await keeps(tab, notes);
  };
  await narrows("Rivers");
  await letGo(tab, "list");
  await shows(tab, "Rivers");
  await letGo(tab, notes);
  await opens("a double click opens its row when the words before it keep the row");
  await searchOf(tab).fill("");
  await begin();
  await select(tab, "Rivers");
  await pane.getByRole("button", { name: "Download Rivers.pdf" }).waitFor();
  await quiet(tab);
  await hold(tab, "list");
  await searchOf(tab).fill("Rivers");
  await hold(tab, pdf);
  await lineOf(tab, "Rivers").dblclick();
  await keeps(tab, pdf);
  await sleep(300);
  await hold(tab, "place");
  await letGo(tab, "list");
  await shows(tab, "Rivers");
  await letGo(tab, pdf);
  await sleep(300);
  await letGo(tab, "place");
  await opens(
    "a double click opens its row when its place in the order of new words follows its file",
  );
  await searchOf(tab).fill("");
  await narrows("T00");
  await hold(tab, "place");
  await letGo(tab, "list");
  await shows(tab, ...Array.from({ length: 10 }, (_, n) => `T00${n}`));
  await letGo(tab, notes);
  await opensNothing("a double click on a row that the words before it take out");
  await letGo(tab, "place");
  await searchOf(tab).fill("");
}

async function keyAfterItsRow(at: Trial): Promise<void> {
  const [shelf, zeta] = [newId<RecordId>(), newId<RecordId>()];
  const { device, tab, pane, opensNothing, begin } = await withWaiting(at, [
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "item.create", item: zeta, values: { type: "book", title: "Zeta" } },
    { type: "item.collect", item: zeta, collection: shelf, present: true, base: null },
  ]);
  const { keyboard } = tab;
  const search = searchOf(tab);
  await select(tab, "Rivers");
  const file = pane.locator("[data-child]").filter({ hasText: "Rivers.pdf" });
  const pdf = `record ${await file.getAttribute("data-child")}`;
  const narrows = async () => {
    await begin();
    await lineOf(tab, "Rivers").click({ modifiers: ["Control"] });
    await tab.getByText("2 selected").waitFor();
    await hold(tab, "ids");
    await search.fill("s");
    await keeps(tab, "ids");
  };

  await narrows();
  await gridOf(tab).focus();
  await keyboard.press("Enter");
  await letGo(tab, "ids");
  await opensNothing("the key Enter on two rows, before the list takes out one of them,");
  await search.fill("");
  await narrows();
  await hold(tab, "place");
  await letGo(tab, "ids");
  await keeps(tab, "place");
  await lineOf(tab, "Loose words").click();
  await keyboard.press("Enter");
  await letGo(tab, "place");
  await at.becomes(
    () => isIn(editorOf(tab)),
    (is) => is,
    "the key Enter opens the row that was clicked while the list took out another",
    "look",
  );
  await opensNothing("the key Enter after a click while the list takes out a row");
  at.equal(await selectedOf(tab), ["Loose words"], "a click while the list takes out a row stays");
  await search.fill("");
  await narrows();
  await hold(tab, "place");
  await letGo(tab, "ids");
  await keeps(tab, "place");
  await search.fill("sx");
  await shows(tab);
  await letGo(tab, "place");
  await at.becomesEqual(
    () => paneOf(tab).getByText("Select an entry to see it here.").count(),
    1,
    "the list takes out of the selection what a later order no longer has",
  );
  await search.fill("");

  for (const isAlone of [false, true]) {
    await select(tab, "Bare");
    await lineOf(tab, "Rivers").click({ modifiers: ["Control"] });
    await tab.getByText("2 selected").waitFor();
    if (isAlone) {
      await lineOf(tab, "Rivers").click({ modifiers: ["Control"] });
      await until("Bare alone selected", async () => (await selectedOf(tab)).join() === "Bare");
    }
    await hold(tab, "ids");
    await lineOf(tab, "Rivers").click({ modifiers: ["Shift"] });
    await keeps(tab, "ids");
    await keyboard.press("Enter");
    await letGo(tab, "ids");
    await at.becomesEqual(
      () => selectedOf(tab),
      ["Rivers"],
      "a click with Shift selects its range",
    );
    await opensNothing(
      `the key Enter on ${isAlone ? "an item without a file" : "two rows"}, before a click with Shift selects Rivers,`,
    );
  }

  const collects = async (on: Tab) => {
    await press(on, "Add to collection");
    await on.getByRole("option", { name: "Shelf", exact: true }).click();
    await press(on, "Add");
    await on.getByText("1 item added to Shelf").waitFor();
  };
  await select(tab, "Rivers");
  await collects(tab);
  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Rivers", "Zeta");
  await select(tab, "Rivers");
  await press(tab, "Remove from the collection Shelf");
  await shows(tab, "Zeta");
  await keyboard.press("Escape");
  await until("the focus on the list that lost its entry", () =>
    gridOf(tab).evaluate((grid) => grid === document.activeElement),
  );
  await keyboard.press("Enter");
  await opensNothing("the key Enter on an entry that left the list");

  const other = await device.newTab();
  await isOpen(other);
  await shelfOf(other, "Shelf").click();
  const leaves = async () => {
    await select(other, "Rivers");
    await press(other, "Remove from the collection Shelf");
    await shows(tab, "Zeta");
  };
  const comesBack = async () => {
    await press(other, "All entries");
    await select(other, "Rivers");
    await collects(other);
    await shelfOf(other, "Shelf").click();
    await shows(tab, "Rivers", "Zeta");
  };
  const asks = async (how: string) => {
    await select(tab, "Rivers");
    await pane.getByRole("button", { name: "Download Rivers.pdf" }).waitFor();
    await quiet(tab);
    await hold(tab, pdf);
    if (how === "the key Enter") {
      await keyboard.press("Enter");
    } else {
      await lineOf(tab, "Rivers").dblclick();
    }
    await keeps(tab, pdf);
  };
  for (const how of ["the key Enter", "a double click"]) {
    await collects(tab);
    await shows(tab, "Rivers", "Zeta");
    await asks(how);
    await sleep(300);
    await hold(tab, "place");
    await leaves();
    await letGo(tab, pdf);
    await opensNothing(
      `${how} on an entry that leaves the list in another tab while its place waits`,
    );
    await letGo(tab, "place");
    await opensNothing(`${how} on an entry that left the list in another tab, after its place`);
    await comesBack();
    await opensNothing(`${how} on an entry that comes back to the list after its place said none`);
    await asks(how);
    await leaves();
    await sleep(300);
    await letGo(tab, pdf);
    await opensNothing(`${how} on an entry that leaves the list in another tab before its file`);
    await comesBack();
    await select(other, "Rivers");
    await write(other, "Title", "Rivers anew");
    await shows(tab, "Rivers anew", "Zeta");
    await opensNothing(`${how} on an entry that comes back to the list and changes`);
    await write(other, "Title", "Rivers");
    await shows(tab, "Rivers", "Zeta");
    await asks(how);
    await leaves();
    await sleep(300);
    await comesBack();
    await letGo(tab, pdf);
    await opensNothing(
      `${how} on an entry that leaves the list and comes back while its file waits`,
    );
    await leaves();
  }

  await comesBack();
  await select(tab, "Rivers");
  await pane.getByRole("button", { name: "Remove from the collection Shelf" }).click();
  await shows(tab, "Zeta");
  await pane.getByRole("button", { name: "Open Rivers.pdf" }).click();
  const screen = async () => {
    const { list, selected } = await shownIn(tab);
    const reader = await tab.locator("dialog.reader").count();
    return { list, selected, reader, address: await tab.evaluate(() => location.search) };
  };
  const atShelf = { list: "Shelf", selected: [], reader: 0, address: `?collection=${shelf}` };
  await at.becomesEqual(
    async () => ({
      ...(await screen()),
      lost: await tab.getByText("The entry of this address is not in this list.").count(),
    }),
    { ...atShelf, lost: 1 },
    "the file of an entry that left the list does not open in that list",
  );
  await sleep(500);
  await tab.reload();
  await isOpen(tab);
  await calm(tab);
  await at.becomesEqual(screen, atShelf, "a reload shows the list that the entry left, as before");
}

async function clickAfterSide(at: Trial): Promise<void> {
  const shelf = newId<RecordId>();
  const { tab, closeFile, stays, begin, asks, answers } = await withWaiting(at, [
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
  ]);
  const dialog = tab.getByRole("dialog");
  const file = tab.getByRole("dialog", { name: "Rivers.pdf" });

  await begin();
  await press(tab, "New collection");
  await dialog.getByLabel("Name").fill("Late shelf");
  await hold(tab, "edit");
  await press(tab, "Create");
  await press(tab, "Cancel");
  await press(tab, "Discard it");
  await dialog.waitFor({ state: "hidden" });
  await lineOf(tab, "Rivers").click();
  await letGo(tab, "edit");
  await shelfOf(tab, "Late shelf").waitFor();
  await stays(["Rivers"], "a new collection that is saved after a click does not move the list");
  await press(tab, "All entries");

  await begin();
  await hold(tab, `record ${shelf}`);
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await choose(tab, "Rename");
  await asks();
  await answers();
  await file.waitFor();
  await letGo(tab, `record ${shelf}`);
  await sleep(500);
  at.equal(
    await file.count(),
    1,
    "a name that is answered after a double click leaves the reader open",
  );
  if ((await file.count()) === 0) {
    await press(tab, "Cancel");
  } else {
    await closeFile();
  }

  await begin();
  await hold(tab, "edit");
  await shelfOf(tab, "Shelf").click({ button: "right" });
  await choose(tab, "Move to the trash");
  await dialog.getByRole("button", { name: "Move to the trash" }).click();
  await lineOf(tab, "Loose words").dblclick();
  await until("the focus in the editor of the note", () => isIn(editorOf(tab)));
  await letGo(tab, "edit");
  await shelfOf(tab, "Shelf").waitFor({ state: "detached" });
  await sleep(500);
  at.equal(
    await isIn(editorOf(tab)),
    true,
    "a collection that goes to the trash after a double click leaves the focus in the note",
  );
}

async function clickAfterSave(at: Trial): Promise<void> {
  const { tab, pane, bare, opens, stays, begin, asks, answers } = await withWaiting(at);
  const title = pane.getByLabel("Title", { exact: true });
  const notes = `select count(*) from cells where field = 'parent' and value = '"${bare}"'`;
  const noted = (count: number) =>
    until(
      `${count} notes at the server`,
      async () => (await server.sql(notes)) === `${count}`,
      "sync",
    );
  const addNote = async () => {
    await begin();
    await hold(tab, "edit");
    await pane.getByRole("button", { name: "Add a note", exact: true }).click();
  };

  await addNote();
  await asks();
  await letGo(tab, "edit");
  await noted(1);
  await answers();
  await opens("a double click opens its file when the save of a note ends after it");

  await addNote();
  await title.click();
  await letGo(tab, "edit");
  await noted(2);
  await sleep(500);
  at.equal(
    await focusIsAt(tab, "Title"),
    true,
    "a note that is saved after a click into its item is not opened",
  );

  await begin();
  await hold(tab, "attach");
  await tab
    .locator(".library > input[type=file]")
    .setInputFiles([paper("Late.pdf", "A word that is late"), paper("Later.pdf", "A later word")]);
  await lineOf(tab, "Late.pdf").waitFor();
  await asks();
  await letGo(tab, "attach");
  await tab.getByText("2 files added").waitFor();
  await answers();
  await opens("a double click opens its file when a new file is stored after it");

  for (const [kind, count] of [
    ["Book", 7],
    ["Note", 8],
  ] as const) {
    await begin();
    await hold(tab, "edit");
    await press(tab, "New item or file");
    await choose(tab, kind);
    await lineOf(tab, "Rivers").click();
    await letGo(tab, "edit");
    await tab.getByText(`${count} entries`).waitFor();
    await stays(["Rivers"], `a new ${kind} whose save ends after a click is not selected`);
  }

  await begin();
  await press(tab, "New item or file");
  await choose(tab, "Link");
  const dialog = tab.getByRole("dialog");
  await dialog.getByLabel("Web address").fill("https://example.org/late");
  await hold(tab, "edit");
  await press(tab, "Add");
  await press(tab, "Cancel");
  await press(tab, "Discard it");
  await dialog.waitFor({ state: "hidden" });
  await lineOf(tab, "Rivers").click();
  await letGo(tab, "edit");
  await lineOf(tab, "example.org").waitFor();
  await stays(["Rivers"], "a new link whose save ends after a click is not selected");
}

const holdDown = (tab: Tab, button: Locator) =>
  until("a press on the button", async () => {
    const { x, y } = await button.evaluate((button) => {
      button.scrollIntoView({ block: "center" });
      const { left, top, width, height } = button.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    });
    await tab.mouse.up();
    await tab.mouse.move(x, y);
    await tab.mouse.down();
    return button.evaluate((button) => button.matches(":active"));
  });

async function slowPress(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  const shelf = `${"Rivers ".repeat(30)}and coasts`;
  await send({
    type: "collection.create",
    collection: newId(),
    parent: null,
    values: { name: shelf },
  });
  const tab = await at.device(0).open(at.user);
  await create(tab, "Book", "Alpha");
  await synced(tab);
  const mark = tab.locator(`.sidebar [title="${unprotected}"]`);
  await until("a press that begins before the mark for the copy is due", async () => {
    await holdDown(tab, tab.getByRole("button", { name: "Relate an item" }));
    if ((await mark.count()) === 0) {
      return true;
    }
    await tab.mouse.up();
    await tab.reload();
    await isOpen(tab);
    await synced(tab);
    await select(tab, "Alpha");
    return false;
  });
  await drop(tab, '.pane section.part:has-text("Files, links and notes")', "One.txt");
  await sleep(11_000);
  const added = tab.getByText("1 file added");
  at.equal(await added.count(), 0, "the page does not change under the mouse");
  at.equal(await mark.count(), 0, "the mark for the copy does not come under the mouse");
  await tab.mouse.up();
  await tab.getByRole("dialog", { name: "Relate an item" }).waitFor();
  await press(tab, "Cancel");
  await added.waitFor();
  await paneOf(tab).getByRole("button", { name: "Show One.txt" }).waitFor();
  await mark.waitFor();

  await press(tab, "Add to collection");
  await tab.getByRole("option", { name: shelf, exact: true }).click();
  await press(tab, "Add");
  const told = tab.getByText(`1 item added to ${shelf}`);
  await told.waitFor();
  const from = Date.now();
  await holdDown(tab, tab.getByRole("button", { name: "Relate an item" }));
  await sleep(from + 9_000 - Date.now());
  at.equal(await told.count(), 1, "the confirmation of a collection does not go under the mouse");
  await tab.mouse.up();
  await tab.getByRole("dialog", { name: "Relate an item" }).waitFor();
  await press(tab, "Cancel");
  await told.waitFor({ state: "detached" });
}

async function sleeper(device: Device): Promise<Tab> {
  await device.context.addInitScript(() => {
    if ("wakeUp" in window) {
      return;
    }
    const { BroadcastChannel: Channel } = window;
    const missed: (() => void)[] = [];
    Object.assign(window, {
      isAsleep: false,
      wakeUp: () => {
        Object.assign(window, { isAsleep: false });
        for (const hear of missed.splice(0)) {
          hear();
        }
      },
      BroadcastChannel: class extends Channel {
        override set onmessage(hear: ((event: MessageEvent) => unknown) | null) {
          super.onmessage = (event) => {
            if ((window as unknown as { isAsleep: boolean }).isAsleep) {
              missed.push(() => hear?.call(this, event));
            } else {
              hear?.call(this, event);
            }
          };
        }
      },
    });
  });
  return device.newTab();
}

const fallAsleep = (tab: Tab) => tab.evaluate(() => Object.assign(window, { isAsleep: true }));
const wakeUp = (tab: Tab) =>
  tab.evaluate(() => (window as unknown as { wakeUp: () => void }).wakeUp());

const inputsOf = (tab: Tab) =>
  tab.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement>("dialog input")].map(({ value }) => value),
  );

async function lateAnswer(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "none" });
  const device = at.device(0);
  await synced(await device.open(at.user));
  const tab = await sleeper(device);
  await isOpen(tab);
  const mine = tab.getByRole("button", { name: /^My library/ });
  const theirs = tab.getByRole("button", { name: /^Group of the trial/ });
  const name = tab.getByRole("dialog").getByLabel("Name");
  for (const [where, library] of [
    ["the same library", mine],
    ["another library", theirs],
  ] as const) {
    await mine.click();
    await press(tab, "New collection");
    await name.fill(`Sent before ${where}`);
    await fallAsleep(tab);
    await tab.getByRole("button", { name: "Create", exact: true }).click();
    await press(tab, "Cancel");
    await press(tab, "Discard it");
    await library.click();
    await press(tab, "New collection");
    await name.fill("Typed meanwhile");
    const sent = `select count(*) from cells where value = '"Sent before ${where}"'`;
    await until("the name at the server", async () => (await server.sql(sent)) === "1", "sync");
    await wakeUp(tab);
    await sleep(1_000);
    at.equal(
      await inputsOf(tab),
      ["Typed meanwhile"],
      `a late answer leaves a dialog alone that was opened since in ${where}`,
    );
    at.equal(await mayClose(tab), false, `and what is typed there counts, in ${where}`);
    await press(tab, "Cancel");
    await press(tab, "Discard it");
  }
}

async function lateText(at: Trial): Promise<void> {
  const { send } = await program(at.user);
  await send(...books("Alpha"));
  const device = at.device(0);
  const one = await device.open(at.user);
  await synced(one);
  const [two, three] = [await sleeper(device), await sleeper(device)];
  for (const tab of [two, three]) {
    await isOpen(tab);
    await select(tab, "Alpha");
  }
  const guest = await sleeper(device);
  await isOpen(guest);
  await press(guest, "Switch account");
  await device.signIn(guest, at.user, false);
  await select(guest, "Alpha");
  const long = "x".repeat(70_000);
  for (const tab of [three, guest]) {
    await write(tab, "Extra", long);
    await paneOf(tab)
      .getByText(/^This is too long\./)
      .waitFor();
    await fallAsleep(tab);
  }
  await press(one, "Sign out");
  const question = one.getByRole("dialog", { name: "Sign out?" });
  const silent =
    "2 other tabs did not answer. They may hold text that is not saved, and may stay signed in.";
  await question.getByText(silent).waitFor();
  await question.getByRole("button", { name: "Sign out", exact: true }).click();
  await question.getByRole("button", { name: "Signing out", exact: true }).waitFor();
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await question.waitFor({ state: "detached" });
  await sleep(4_000);
  await synced(one);
  at.equal(
    await one.getByRole("button", { name: "Sign out", exact: true }).count(),
    1,
    "a sign-out that is cancelled while it waits for a tab is not carried out",
  );
  await press(one, "Sign out");
  await question.getByText(silent).waitFor();
  const logout = device.way.hold(/^POST .*logout$/);
  await question.getByRole("button", { name: "Sign out", exact: true }).click();
  await logout.caught;
  await sleep(6_000);
  logout.release();
  const toldIn = (tab: Tab) => tab.getByRole("alert").innerText();
  for (const tab of [one, two]) {
    await tab.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
    await at.becomes(
      () => toldIn(tab),
      (told) => told.includes("1 other tab stayed open"),
      "the sign-in names the tab without the box that stayed, however long the sign-out takes",
    );
  }
  await wakeUp(three);
  await at.becomes(
    () => toldIn(one),
    (told) => told.includes("2 other tabs stayed open"),
    "and one that says later that it stays",
  );
  await at.picture(one, "sign-in-with-tabs-that-stayed");
  await three.getByRole("heading", { name: "You signed out in another tab" }).waitFor();
  at.equal(
    await paneOf(three).getByLabel("Extra", { exact: true }).inputValue(),
    long,
    "a tab that nobody could count keeps its page and its text, and says why",
  );
  at.equal(await mayClose(three), false, "and holds the tab");
  await at.picture(three, "text-kept-after-sign-out");
  await at.named(three, "a page that kept a text after the sign-out");
  await wakeUp(guest);
  await guest.getByRole("heading", { name: "This tab is still signed in" }).waitFor();
}

async function notSaved(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "none" });
  const { send } = await program(at.user);
  const beta = newId<RecordId>();
  await send(...books("Alpha"), {
    type: "item.create",
    item: beta,
    values: { type: "book", title: "Beta" },
  });
  const device = at.device(0);
  let tab = await device.open(at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const tooLong = /^This is too long\. The server does not take it\./;

  await select(tab, "Alpha");
  await write(tab, "Extra", "x".repeat(70_000));
  await pane.getByText(tooLong).waitFor();
  await tab.getByRole("button", { name: /^Group of the trial/ }).click();
  await shows(tab);
  await sleep(300);
  at.equal(await mayClose(tab), false, "a text that is not saved holds the tab in any library");
  await tab.getByRole("button", { name: /^My library/ }).click();
  await select(tab, "Alpha");
  await pane.getByText(tooLong).waitFor();
  await press(tab, "Sign out");
  const question = tab.getByRole("dialog", { name: "Sign out and lose 1 change?" });
  await question.getByText("1 text that could not be saved").waitFor();
  await at.picture(tab, "sign-out-with-a-text");
  await press(tab, "Cancel");
  const extra = pane.getByLabel("Extra", { exact: true });
  await extra.press("Escape");
  await until("the stored value", async () => (await extra.inputValue()) === "");
  await at.becomesEqual(() => mayClose(tab), true, "a tab with nothing to lose may close");

  const second = await device.newTab();
  await isOpen(second);
  await select(second, "Beta");
  await write(second, "Extra", "x".repeat(70_000));
  await paneOf(second).getByText(tooLong).waitFor();
  await paneOf(second).getByLabel("Date", { exact: true }).fill("1999");
  const dated = () =>
    server.sql(`select count(*) from cells where record_id = '${beta}' and value = '"1999"'`);
  await sleep(1_500);
  at.equal(await dated(), "0", "a field that the user has not left is not saved yet");
  await press(tab, "Sign out");
  const elsewhere = tab.getByRole("dialog", { name: /^Sign out and lose/ });
  await elsewhere.getByText("1 text in other tabs that could not be saved").waitFor();
  await at.picture(tab, "sign-out-with-a-text-elsewhere");
  await press(tab, "Cancel");
  await until(
    "the date that the other tab saved for the question",
    async () => (await dated()) === "1",
    "sync",
  );
  await press(second, "New collection");
  await second.getByRole("dialog").getByLabel("Name").fill("Typed and not created");
  await press(tab, "Sign out");
  await at.becomesEqual(
    () => elsewhere.getByText("2 texts in other tabs that could not be saved").count(),
    1,
    "the question counts a name that is typed in a dialog of another tab",
  );
  const third = await sleeper(device);
  await isOpen(third);
  await select(third, "Alpha");
  await write(third, "Extra", "z".repeat(70_000));
  await paneOf(third).getByText(tooLong).waitFor();
  await press(tab, "Cancel");
  await press(tab, "Sign out");
  await elsewhere.getByText("3 texts in other tabs that could not be saved").waitFor();
  await press(second, "Cancel");
  await press(second, "Discard it");
  await press(second, "New collection");
  await second.getByRole("dialog").getByLabel("Name").fill("In the place of the other");
  await press(tab, "Delete and sign out");
  await elsewhere.getByText(/^Something was added since the question\./).waitFor();
  await elsewhere.getByText("3 texts in other tabs that could not be saved").waitFor();
  at.equal(
    await second.getByRole("dialog").getByLabel("Name").inputValue(),
    "In the place of the other",
    "a text in the place of one that the user accepted is asked about again",
  );
  await press(tab, "Cancel");
  await second.close();
  await third.close();
  await synced(tab);
  await press(tab, "Sign out");
  await at.becomes(
    () => tab.getByRole("dialog").innerText(),
    (said) => said.includes("Everything is on the server."),
    "a tab that was closed is not asked about",
  );
  await press(tab, "Cancel");

  const tag = pane.getByLabel("Add a tag");
  await tag.focus();
  await tab.keyboard.type("river");
  at.equal(await mayClose(tab), false, "a tag that is being added keeps the tab open");
  await tag.press("Enter");
  await pane.getByRole("button", { name: "Remove the tag river", exact: true }).waitFor();
  await at.becomesEqual(() => tag.inputValue(), "", "a tag that is stored leaves its field");
  await holdDown(tab, tab.getByRole("button", { name: "Relate an item" }));
  await tag.focus();
  await tab.keyboard.type("ice");
  await tab.keyboard.press("Enter");
  await sleep(300);
  await tab.keyboard.type(" and snow");
  const typed = await tag.inputValue();
  await tab.mouse.move(640, 5);
  await tab.mouse.up();
  await pane.getByRole("button", { name: "Remove the tag ice", exact: true }).waitFor();
  await sleep(300);
  at.equal(await tag.inputValue(), typed, "what is typed while a tag is stored stays");

  const long = "y".repeat(5_000);
  await tag.fill(long);
  await lineOf(tab, "Beta").click();
  await select(tab, "Beta");
  await sleep(300);
  await select(tab, "Alpha");
  await at.becomesEqual(() => tag.inputValue(), long, "a tag that is not taken comes back");
  await pane.getByText(tooLong).waitFor();
  await tag.fill("");
  await tag.press("Enter");
  await at.becomesEqual(() => mayClose(tab), true, "a tag that is taken back holds nothing");

  await press(tab, "New collection");
  const name = tab.getByRole("dialog").getByLabel("Name");
  await name.fill("Coasts");
  at.equal(await mayClose(tab), false, "a name in a dialog keeps the tab open");
  await press(tab, "Cancel");
  await tab.getByRole("alertdialog", { name: /^What you typed here is not saved\./ }).waitFor();
  await press(tab, "Go back");
  at.equal(await name.inputValue(), "Coasts", "the dialog asks before it drops the name");
  await name.press("Escape");
  await press(tab, "Discard it");
  await at.becomesEqual(() => mayClose(tab), true, "a name that is given up holds nothing");

  const isAtServer = async (text: string) =>
    (await server.sql(`select count(*) from cells where value = '"${text}"'`)) === "1";
  await select(tab, "Beta");
  await extra.fill("Typed when the entry went");
  await send({ type: "record.trash", record: beta, trashed: true, base: null });
  await until("a field that is gone", async () => (await extra.count()) === 0, "sync");
  await at.becomes(
    () => isAtServer("Typed when the entry went"),
    (is) => is,
    "the text of a field that went away is stored",
    "sync",
  );
  await select(tab, "Alpha");

  const asked: string[] = [];
  tab.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await extra.fill("Typed before the end");
  await tab.close({ runBeforeUnload: true });
  await until("the question of the browser", async () => asked.length === 1);
  await until(
    "the text of a field that has the focus, at the server",
    () => isAtServer("Typed before the end"),
    "sync",
  );
  await write(tab, "Date", "2001");
  await press(tab, "Add a creator");
  await pane.getByLabel("Family name of creator 1").fill("Tanaka");
  await tab.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await sleep(1_000);
  device.killBrowser();
  tab = await device.again();
  await select(tab, "Alpha");
  const family = paneOf(tab).getByLabel("Family name of creator 1");
  await at.becomesEqual(
    async () => ((await family.count()) === 0 ? "" : family.inputValue()),
    "Tanaka",
    "a creator that was typed is there after a kill of the hidden tab",
  );
  at.equal(
    await paneOf(tab).getByLabel("Date").inputValue(),
    "2001",
    "so is a field that was left",
  );
}

async function unansweredSave(at: Trial): Promise<void> {
  const editor = Promise.withResolvers<void>();
  at.site.slow = (path) => (/\/assets\/note-/.test(path) ? editor.promise : null);
  const { send } = await program(at.user);
  const note = newId<RecordId>();
  await send(...books("Alpha"), {
    type: "note.create",
    note,
    parent: null,
    values: { text: `<p>${brook}</p>` },
  });
  const device = at.device(0);
  const one = await device.open(at.user);
  await synced(one);
  await mayHoldSaves(device);
  const two = await device.newTab();
  await isOpen(two);
  await two.evaluate(() => Object.assign(window, { holdsSaves: true }));
  await lineOf(two, brook).click();
  await earlyOf(two).locator("textarea").fill("Typed and left");
  await lineOf(two, "Alpha").click();
  await earlyOf(two).waitFor({ state: "detached" });
  await press(one, "Sign out");
  const question = one.getByRole("dialog", { name: /^Sign out/ });
  await at.becomesEqual(
    () => question.getByText("1 text in other tabs that could not be saved").count(),
    1,
    "the question counts a paragraph that was left and whose save has no answer yet",
  );
  await press(one, "Cancel");
  await two.evaluate(() => Reflect.deleteProperty(window, "holdsSaves"));
  await atServer("Typed and left");
  await synced(one);
  await press(one, "Sign out");
  await question.getByText("Everything is on the server.").waitFor();
  editor.resolve();
}

async function cameBack(at: Trial): Promise<void> {
  const editor = Promise.withResolvers<void>();
  at.site.slow = (path) => (/\/assets\/note-/.test(path) ? editor.promise : null);
  const { send } = await program(at.user);
  await send(...books("Alpha"), {
    type: "note.create",
    note: newId<RecordId>(),
    parent: null,
    values: { text: `<p>${brook}</p>` },
  });
  const device = at.device(0);
  await synced(await device.open(at.user));
  await mayHoldSaves(device);
  const tab = await device.newTab();
  await isOpen(tab);
  const { keyboard } = tab;
  const box = earlyOf(tab).locator("textarea");
  const tooLong = paneOf(tab).getByText("This note is too long to be saved.");
  const long = "Too long. ".repeat(counts.noteTextBytes / 10 + 1);
  const shown = () => box.evaluate((field) => (field as HTMLTextAreaElement).value.slice(-20));
  const comeBack = async (typed: string) => {
    await tab.evaluate(() => Object.assign(window, { holdsSaves: true }));
    await box.fill(long);
    await lineOf(tab, "Alpha").click();
    await earlyOf(tab).waitFor({ state: "detached" });
    await lineOf(tab, brook).click();
    await box.focus();
    await keyboard.type(typed);
  };
  const letGo = () => tab.evaluate(() => Reflect.deleteProperty(window, "holdsSaves"));
  await lineOf(tab, brook).click();
  await comeBack("BD");
  await keyboard.press("ArrowLeft");
  const isChromium = stage.browser.name === "chromium";
  const session = isChromium ? await tab.context().newCDPSession(tab) : null;
  await session?.send("Input.imeSetComposition", {
    text: "하",
    selectionStart: 1,
    selectionEnd: 1,
  });
  await letGo();
  if (session !== null) {
    await sleep(3_000);
    at.equal(await shown(), "B하D", "a letter in the making is left alone");
    await session.send("Input.insertText", { text: "하천" });
  }
  const typed = isChromium ? "B하천D" : "BD";
  await at.becomesEqual(
    shown,
    `${long}${typed}`.slice(-20),
    "a paragraph that was not saved comes back before what was typed since",
  );
  await at.becomesEqual(
    async () => [await onScreen(box), await onScreen(tooLong)],
    [true, true],
    "both are on the screen, with the reason",
  );
  await at.picture(tab, "f-a-paragraph-that-came-back");
  await keyboard.type("C");
  const whole = `${long}${typed.replace("D", "CD")}`;
  at.equal(await shown(), whole.slice(-20), "the cursor stays where the user types");
  await lineOf(tab, "Alpha").click();
  await earlyOf(tab).waitFor({ state: "detached" });
  await lineOf(tab, brook).click();
  await at.becomes(
    () => box.inputValue(),
    (value) => value === whole,
    "the next key drops nothing",
  );
  for (const [about, before, after, wanted] of [
    ["a cursor at the start", ["Home"], ["C"], "CBDF"],
    ["a cursor in the middle", ["Home", "ArrowRight"], ["C"], "BCDF"],
    ["a selection at the start", ["Home", "Shift+ArrowRight"], ["C"], "CDF"],
    ["a selection in the middle", ["ArrowLeft", "Shift+ArrowLeft"], ["C"], "BCF"],
    ["a selection over everything", ["Control+a"], ["C"], "C"],
    ["a selection to the left", ["Shift+ArrowLeft"], ["Shift+ArrowLeft", "C"], "BC"],
  ] as const) {
    await comeBack("BDF");
    for (const key of before) {
      await keyboard.press(key);
    }
    await letGo();
    await at.becomesEqual(
      shown,
      `${long}BDF`.slice(-20),
      `the paragraph comes back beside ${about}`,
    );
    for (const key of after) {
      await keyboard.press(key);
    }
    at.equal(await shown(), `${long}${wanted}`.slice(-20), `${about} stays where it was`);
  }
  await box.fill("");
  await at.becomesEqual(() => mayClose(tab), true, "a text that is taken back holds nothing");
  editor.resolve();
}

async function besideParts(at: Trial): Promise<void> {
  const editor = Promise.withResolvers<void>();
  at.site.slow = (path) => (/\/assets\/note-/.test(path) ? editor.promise : null);
  const { send } = await program(at.user);
  await send(...books("Alpha"), {
    type: "note.create",
    note: newId<RecordId>(),
    parent: null,
    values: { text: `<p>${brook}</p><!--a remark-->` },
  });
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  const pane = paneOf(tab);
  const box = earlyOf(tab).locator("textarea");
  const why = pane.getByText("This text is not saved, because the note has parts");
  await lineOf(tab, brook).click();
  await box.fill("Typed early");
  at.equal(await onScreen(box), true, "what is typed while the editor loads is on the screen");
  await lineOf(tab, "Alpha").click();
  await earlyOf(tab).waitFor({ state: "detached" });
  await lineOf(tab, brook).click();
  await at.becomesEqual(
    async () => [await box.inputValue(), await onScreen(box), await onScreen(why)],
    ["Typed early", true, true],
    "a paragraph that would remove a part is there again with the reason",
  );
  editor.resolve();
  const edit = pane.getByRole("button", { name: "Edit without these parts" });
  await edit.waitFor();
  at.equal(await mayClose(tab), false, "it counts beside the question about the parts");
  await at.becomesEqual(
    async () => [await box.inputValue(), await box.isEditable(), await onScreen(box)],
    ["Typed early", false, true],
    "and is on the screen there",
  );
  at.equal(await onScreen(why), true, "with its reason");
  await at.named(tab, "a paragraph beside the question about the parts");
  await at.picture(tab, "g-a-paragraph-beside-the-question");
  await edit.click();
  await editorOf(tab).getByText("Typed early").waitFor();
  await atServer("Typed early");
  await at.becomesEqual(() => mayClose(tab), true, "it is saved once the user edits the note");
}

async function typingAtTheEnd(at: Trial): Promise<void> {
  const device = at.device(0);
  const one = await device.open(at.user);
  await synced(one);
  const two = await device.newTab();
  await isOpen(two);
  await press(two, "New collection");
  const name = two.getByRole("dialog").getByLabel("Name");
  await holdDown(two, name);
  await press(one, "Sign out");
  const question = one.getByRole("dialog", { name: "Sign out?" });
  await question.getByText("Everything is on the server.").waitFor();
  await question.getByRole("button", { name: "Sign out", exact: true }).click();
  await one.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
  await two.keyboard.type("Typed after the decision");
  await at.becomesEqual(
    () => inputsOf(two),
    [],
    "a page that has decided to leave takes no input, also while the mouse is down",
  );
  await two.mouse.move(640, 5);
  await two.mouse.up();
  await two.getByRole("heading", { name: "Sign in to xotero" }).waitFor();
}

const parts = /\/assets\/(note|reader)-[^/]*\.js$/;
const noModule = /Loading module from|loading dynamically imported module/;
const editorOf = (tab: Tab) => paneOf(tab).locator(".ProseMirror");
const earlyOf = (tab: Tab) => paneOf(tab).locator(".note-early");
const readerOf = (tab: Tab) => tab.getByRole("dialog", { name: "Rivers.pdf" });
const brook = "First line of the brook";
const partsIn = (tab: Tab) =>
  tab.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map(({ name }) => name)
      .filter((name) => /\/assets\/(note|reader)-[^/]*\.js$/.test(name)),
  );
const buildOf = (tab: Tab) =>
  tab.evaluate(() => document.querySelector<HTMLMetaElement>("meta[name=build]")?.content);
const isStored = (tab: Tab) =>
  until("a stored client", () =>
    tab.evaluate(async () => {
      const found = await navigator.serviceWorker.getRegistration();
      return found?.active?.state === "activated";
    }),
  );

async function nextBuild(at: Trial): Promise<string> {
  const folder = join(stage.work, `next-${at.n}`);
  await buildClient(folder, () => [
    {
      name: "trial: the next build",
      transform: (code, id) =>
        /src\/main\.tsx$/.test(id) ? `${code}\nwindow.lost = ["the next build"];` : null,
    },
  ]);
  return folder;
}

async function withPaper(at: Trial, device: Device): Promise<Tab> {
  const to = await program(at.user);
  await to.send({
    type: "note.create",
    note: newId<RecordId>(),
    parent: null,
    values: { text: `<p>${brook}</p><p>Second line of the brook</p>` },
  });
  const tab = await device.open(at.user);
  await lineOf(tab, brook).waitFor({ timeout: limits.sync });
  await create(tab, "Article", "Rivers");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Rivers.pdf", "The word is estuary")]);
  await paneOf(tab).getByRole("button", { name: "Open Rivers.pdf" }).waitFor();
  await synced(tab);
  return tab;
}

async function openPaper(tab: Tab): Promise<void> {
  await select(tab, "Rivers");
  await paneOf(tab).getByRole("button", { name: "Open Rivers.pdf" }).click();
}

async function atServer(words: string): Promise<void> {
  const holds = `select count(*) from cells where field = 'text' and value like '%${words}%'`;
  await until(`"${words}" at the server`, async () => (await server.sql(holds)) !== "0", "sync");
}

async function neverOpened(at: Trial): Promise<void> {
  const [device] = at.devices as [Device];
  let tab = await withPaper(at, device);
  const opensBoth = async (words: string) => {
    await isStored(tab);
    at.equal(await partsIn(tab), [], `the page asked for no part, before ${words}`);
    await device.closeBrowser();
    at.offline();
    tab = await device.again();
    await lineOf(tab, brook).click();
    await editorOf(tab).click();
    await tab.keyboard.press("Control+End");
    await tab.keyboard.type(` ${words}`);
    await openPaper(tab);
    await read(tab, 0);
    await tab.getByRole("button", { name: "Close the file" }).click();
    await at.online();
    await atServer(words);
    await synced(tab);
  };
  await opensBoth("written offline");

  await tab.reload();
  await isOpen(tab);
  const before = await buildOf(tab);
  at.site.folder = await nextBuild(at);
  await tab.evaluate(async () => {
    await (await navigator.serviceWorker.getRegistration())?.update();
  });
  await tab.getByRole("heading", { name: "An update is ready" }).waitFor();
  await tab.getByRole("button", { name: "Update now" }).click();
  await until("the page of the next build", async () => {
    const now = await buildOf(tab).catch(() => before);
    return now !== undefined && now !== before;
  });
  await isOpen(tab);
  await opensBoth("written after the update");
}

async function notKept(at: Trial): Promise<void> {
  const [device] = at.devices as [Device];
  let tab = await withPaper(at, device);
  const pane = paneOf(tab);
  await at.becomesEqual(() => bytesOn(tab), 1, "a file that the device added stays on it");
  const settingOf = (tab: Tab) => tab.getByRole("dialog", { name: "This device" });
  const isTicked = (tab: Tab) =>
    settingOf(tab)
      .getByRole("checkbox", { name: "Keep the files that I add on this device" })
      .evaluate((box) => (box as HTMLInputElement).checked);
  const setting = settingOf(tab);
  await press(tab, "This device");
  await setting.getByText("stays on this device and opens offline").waitFor();
  at.holds(await isTicked(tab), "a device keeps the files that are added on it by default");
  await at.picture(tab, "the-device-keeps-its-files");
  await setting.getByText("Keep the files that I add on this device").click();
  await setting.getByText("does not keep the files that you add here").waitFor();
  await at.picture(tab, "the-device-lets-its-files-go");
  await setting.getByRole("button", { name: "Close" }).click();

  await create(tab, "Article", "Delta");
  await pane.locator("input[type=file]").setInputFiles([paper("Delta.pdf", "The word is silt")]);
  await pane.getByRole("button", { name: "Keep offline: Delta.pdf" }).waitFor();
  await synced(tab);
  await at.becomesEqual(() => bytesOn(tab), 1, "a file leaves the device that does not keep it");
  await select(tab, "Rivers");
  await pane.getByText("On this device", { exact: true }).waitFor();
  await select(tab, "Delta");
  await pane.getByText("Only at the server").waitFor();

  await isStored(tab);
  await device.closeBrowser();
  at.offline();
  tab = await device.again();
  await openPaper(tab);
  await read(tab, 0);
  await tab.getByRole("button", { name: "Close the file" }).click();
  await select(tab, "Delta");
  await paneOf(tab).getByRole("button", { name: "Open Delta.pdf" }).click();
  await tab
    .getByText("This file is not on this device. It opens when you are connected.")
    .waitFor();
  await tab.getByRole("button", { name: "Close the file" }).click();
  await press(tab, "This device");
  await settingOf(tab).getByText("does not keep the files that you add here").waitFor();
  at.holds(!(await isTicked(tab)), "the setting is still off after a restart");
  await at.online();
}

async function addedOnFullDisk(at: Trial): Promise<void> {
  at.expects(/quota|full/i);
  const [device] = at.devices as [Device];
  const tab = await withPaper(at, device);
  const pane = paneOf(tab);
  await press(tab, "Keep offline: Rivers.pdf");
  await pane.getByText("On this device, kept for offline use").waitFor();
  const plain = (name: string, bytes: number): Upload => ({
    name,
    mimeType: "text/plain",
    buffer: Buffer.alloc(bytes, `${name} `),
  });
  const add = async (title: string, file: Upload) => {
    await create(tab, "Article", title);
    await synced(tab);
    await pane.locator("input[type=file]").setInputFiles([file]);
  };
  await add("Delta", plain("Delta.txt", 2_000_000));
  await pane.getByRole("button", { name: "Keep offline: Delta.txt" }).waitFor();
  await synced(tab);
  await at.becomesEqual(() => bytesOn(tab), 2, "the device keeps both files that it added");

  const session = await tab.context().newCDPSession(tab);
  const { origin } = device.site;
  const quota = "Storage.overrideQuotaForOrigin";
  const used = await tab.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  await session.send(quota, { origin, quotaSize: used + 400_000 });
  await add("Marsh", plain("Marsh.txt", 1_000_000));
  await press(tab, "Keep offline: Marsh.txt");
  await pane.getByText("On this device, kept for offline use").waitFor();
  await synced(tab);
  await select(tab, "Delta");
  await pane.getByText("Only at the server").waitFor();

  await add("Fen", plain("Fen.txt", 2_000_000));
  await tab.getByText("The disk is full, so this is not saved.").waitFor();
  at.equal(await bytesOn(tab), 2, "a full disk takes no file that the user keeps offline");
  for (const title of ["Rivers", "Marsh"]) {
    await select(tab, title);
    await pane.getByText("On this device, kept for offline use").waitFor();
  }
  await session.send(quota, { origin });
}

async function keysWhileLoading(at: Trial): Promise<void> {
  const [editor, reader] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  at.site.slow = (path) =>
    !parts.test(path) ? null : /\/note-/.test(path) ? editor.promise : reader.promise;
  const [device] = at.devices as [Device];
  const tab = await withPaper(at, device);
  const { keyboard, mouse } = tab;
  await press(tab, "New item or file");
  await choose(tab, "Note");
  await earlyOf(tab).waitFor();
  await until("the focus in the new note", () =>
    earlyOf(tab)
      .locator("textarea")
      .evaluate((field) => field === document.activeElement),
  );
  await keyboard.type("left before the editor");
  await lineOf(tab, brook).click();
  await atServer("left before the editor");

  const second = earlyOf(tab).locator("p").filter({ hasText: "Second line" });
  await paneOf(tab).getByText("The editor is loading. You can type.").waitFor();
  await at.named(tab, "while the editor loads");
  await at.picture(tab, "a-the-editor-loads");
  const [x, y] = await second.evaluate((line) => {
    const { left, top, height } = line.getBoundingClientRect();
    return [left + 1, top + height / 2] as const;
  });
  await mouse.click(x, y);
  await keyboard.type("Typed early. ");
  const places = () =>
    paneOf(tab).evaluate((pane) =>
      [
        ...pane.querySelectorAll(
          ".note-bar, .note-bar button, .note-text, .note-text p:first-child, .note-state",
        ),
      ].map((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return [left, top, width, height].map(Math.round);
      }),
    );
  const before = await places();
  let wanted = `${brook}|Typed early. Second line of the brook`;
  if (stage.browser.name === "chromium") {
    const session = await tab.context().newCDPSession(tab);
    await session.send("Input.imeSetComposition", {
      text: "하",
      selectionStart: 1,
      selectionEnd: 1,
    });
    editor.resolve();
    await until("the editor in the page", async () => (await partsIn(tab)).length > 0);
    await sleep(500);
    at.equal(await editorOf(tab).count(), 0, "the editor waits for a letter in the making");
    await session.send("Input.insertText", { text: "하천 " });
    wanted = wanted.replace("early. ", "early. 하천 ");
  }
  editor.resolve();
  await editorOf(tab).waitFor();
  const linesOfNote = () => editorOf(tab).locator("p").allInnerTexts();
  at.equal((await linesOfNote()).join("|"), wanted, "the editor has what was typed, at its place");
  at.equal(await places(), before, "nothing moves when the editor comes");
  await keyboard.type("Typed late. ");
  const whole = wanted.replace("Second", "Typed late. Second");
  at.equal((await linesOfNote()).join("|"), whole, "the keys go on where they were");
  await atServer("Typed late. Second");

  await openPaper(tab);
  await readerOf(tab).getByText("Opening the file").waitFor();
  const isOn = (tab: Tab) => tab.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  at.equal(await isOn(tab), "Close the file", "the focus while the reader loads");
  await at.picture(tab, "b-the-reader-loads");
  await keyboard.press("+");
  await keyboard.press("+");
  await keyboard.press("h");
  reader.resolve();
  await read(tab, 0);
  await at.becomesEqual(() => isOn(tab), "Pages", "the reader takes the focus");
  const tool = tab.getByRole("button", { name: "Highlight", exact: true });
  await at.becomesEqual(() => tool.getAttribute("aria-pressed"), "true", "an early key works");
  const scale = () =>
    tab
      .getByLabel("Zoom", { exact: true })
      .locator("option[value=number]")
      .evaluate((option) => Number.parseInt(option.textContent ?? "", 10));
  const early = await scale();
  await keyboard.press("0");
  await at.becomes(
    async () => early / (await scale()),
    (times) => times > 1.4 && times < 1.48,
    "each of two early keys makes the page 1.2 times as large",
  );
  await tab.getByRole("button", { name: "Close the file" }).click();

  await tab.evaluate(() => {
    const lost: string[] = [];
    window.lost = lost;
    new MutationObserver(() => {
      if (document.querySelector(".note-early") !== null) {
        lost.push("the editor loads again");
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  await lineOf(tab, brook).click();
  await editorOf(tab).waitFor();
  at.equal(await tab.evaluate(() => window.lost), [], "the second time nothing loads");
}

async function doesNotLoad(at: Trial): Promise<void> {
  const { site } = at;
  at.expects(noModule);
  site.missing = parts;
  const [device] = at.devices as [Device];
  const tab = await withPaper(at, device);
  const again = tab.getByRole("button", { name: "Try again" });
  const broken = tab.getByText("This part of xotero did not load. Try again.");
  const away = tab.getByText(/This part of xotero is not on this device, and the server did not/);

  await openPaper(tab);
  await broken.waitFor();
  await at.focused(tab, "after a reader that did not load");
  await again.click();
  await broken.waitFor();
  await tab.getByRole("button", { name: "Close the file" }).click();
  await until("the focus on the button that opened the file", () =>
    focusIsAt(tab, "Open Rivers.pdf"),
  );

  await lineOf(tab, brook).click();
  await broken.waitFor();
  await paneOf(tab).getByText("Second line of the brook").waitFor();
  await at.named(tab, "a part that did not load");
  await at.picture(tab, "c-the-editor-did-not-load");
  const gate = Promise.withResolvers<void>();
  site.slow = (path) => (parts.test(path) ? gate.promise : null);
  site.missing = null;
  await again.click();
  await earlyOf(tab).locator("p").first().click();
  await tab.keyboard.press("End");
  await tab.keyboard.type("Kept words. ");
  site.stop();
  gate.resolve();
  await away.waitFor();
  await tab.keyboard.type("Not taken. ");
  at.equal(
    await earlyOf(tab).locator("textarea").inputValue(),
    "Kept words. ",
    "the typed text is shown while the editor is away",
  );
  at.equal(await onScreen(earlyOf(tab).locator("textarea")), true, "and can be seen");
  await at.picture(tab, "d-the-server-did-not-answer");
  await site.start();
  await again.click();
  await editorOf(tab).waitFor();
  at.holds((await editorOf(tab).innerText()).includes("Kept words. "), "the typed text is kept");
  await atServer("Kept words. ");
  await openPaper(tab);
  await read(tab, 0);
}

async function olderBuild(at: Trial): Promise<void> {
  const { site } = at;
  at.expects(noModule);
  site.missing = /\.bcmap$/;
  const [device] = at.devices as [Device];
  const tab = await withPaper(at, device);
  const old = await buildOf(tab);
  site.folder = await nextBuild(at);
  site.missing = null;
  const gone = tab.getByText(/^The server has a newer version of xotero/);
  await lineOf(tab, brook).click();
  await gone.waitFor();
  await paneOf(tab).getByText("Second line of the brook").waitFor();
  await at.picture(tab, "e-a-part-of-an-older-build");
  await openPaper(tab);
  await gone.waitFor();
  await at.picture(tab, "f-the-reader-of-an-older-build");
  await readerOf(tab).getByRole("button", { name: "Reload" }).click();
  await until("the page of the next build", async () => {
    const now = await buildOf(tab).catch(() => old);
    return now !== undefined && now !== old;
  });
  await isOpen(tab);
  await read(tab, 0);
  await readerOf(tab).getByRole("button", { name: "Close the file" }).click();
  await lineOf(tab, brook).click();
  await editorOf(tab).waitFor();
  await openPaper(tab);
  await read(tab, 0);
}

async function withoutTheBox(at: Trial): Promise<void> {
  const [device] = at.devices as [Device];
  await device.launch();
  const tab = await device.newTab();
  await device.signIn(tab, at.user, false);
  await until("both parts in the page", async () => (await partsIn(tab)).length === 2);
  at.site.stop();
  await press(tab, "New item or file");
  await choose(tab, "Note");
  await editorOf(tab).waitFor();
  await tab.keyboard.type("no box, no page server");
  await atServer("no box, no page server");
}

const tagOf = (tab: Tab, name: string) => tab.getByRole("button", { name, exact: true });
const tagsOf = (tab: Tab) =>
  tab.evaluate(() => [...document.querySelectorAll(".tag-button")].map((one) => one.ariaLabel));
const focusOf = (tab: Tab) => tab.evaluate(() => document.activeElement?.ariaLabel ?? null);
const nameIn = (tab: Tab) => tab.getByRole("dialog", { name: "Rename" }).getByLabel("Name");
const whyNot = (tab: Tab) => tab.getByRole("dialog").getByRole("alert").allInnerTexts();
const toldIn = async (tab: Tab) => {
  const told = await nameIn(tab).getAttribute("aria-describedby");
  return told === null ? [] : tab.locator(`[id="${told}"] p`).allInnerTexts();
};

async function fits(at: Trial, tab: Tab, name: string): Promise<void> {
  const { given: asked, browser } = at.stage;
  for (const width of [360, 1280]) {
    await tab.setViewportSize({ width, height: 800 });
    const dialog = tab.getByRole("dialog");
    await at.becomesEqual(
      () => dialog.evaluate((box) => box.scrollWidth <= box.clientWidth),
      true,
      `the longest name is wrapped inside the dialog at ${width} pixels, ${name}`,
    );
    if (asked.pictures !== undefined) {
      const file = (part: string) =>
        join(asked.pictures as string, `${name}-${width}-${part}-${browser.name}.png`);
      await tab.screenshot({ path: file("begin") });
      await dialog.evaluate((box) => box.scrollTo(0, box.scrollHeight));
      await tab.screenshot({ path: file("end") });
    }
  }
}

async function renamedTag(at: Trial): Promise<void> {
  const [one, other] = at.devices as [Device, Device];
  const to = await program(at.user);
  const titles = ["Alpha", "Beta", "Gamma"];
  const items = titles.map(() => newId<RecordId>());
  const tagged = (n: number, tag: string): Sent => ({
    ...{ type: "item.tag", item: items[n] as RecordId, tag },
    ...{ present: true, base: null },
  });
  await to.send(
    ...titles.map((title, n): Sent => {
      const values = { type: "book" as const, title };
      return { type: "item.create", item: items[n] as RecordId, values };
    }),
    ...[tagged(0, "method"), tagged(1, "method"), tagged(2, "method"), tagged(2, "review")],
    { type: "tag.color", tag: "method", color: "#2563eb", base: null },
  );
  const first = await one.open(at.user);
  const second = await other.open(at.user);
  for (const tab of [first, second]) {
    await tagOf(tab, "method, 3 items").waitFor();
  }

  await other.connect(second, false);
  await tagOf(second, "method, 3 items").click({ button: "right" });
  await at.named(second, "the menu of a tag");
  const { given: asked, browser } = at.stage;
  for (const colorScheme of asked.pictures === undefined ? [] : (["dark", "light"] as const)) {
    await second.emulateMedia({ colorScheme });
    const file = `tag-menu-${colorScheme}-${browser.name}.png`;
    await second.screenshot({ path: join(asked.pictures as string, file) });
  }
  await choose(second, "Rename");
  const name = nameIn(second);
  at.equal(await name.inputValue(), "method", "the dialog begins with the old name");
  at.equal(
    await name.evaluate((input) => input === document.activeElement),
    true,
    "the name has the focus",
  );
  await at.named(second, "the dialog for the new name of a tag");
  await name.fill("methods");
  await at.becomesEqual(
    () => toldIn(second),
    [
      "When this dialog opened, “method” was on 3 items, counting the trash.",
      "When this dialog opened, no item had “methods”.",
      "Save takes “method” off 3 items.",
      "3 of them get “methods”.",
      "“method” loses the colour Blue, and “methods” gets it.",
    ],
    "the dialog says how many items have each name and which colour moves, from what it read at its opening",
  );
  await at.picture(second, "tag-new-name");
  await second.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await sleep(500);
  await name.press("Escape");
  await second.getByRole("alertdialog", { name: /^What you typed here is not saved\./ }).waitFor();
  await press(second, "Go back");
  at.equal(
    [await name.inputValue(), await tagsOf(second)],
    ["methods", ["method, 3 items", "review, 1 item"]],
    "the dialog asks before it drops the name, and no tag has it, also when the tab was hidden",
  );
  await name.press("Enter");
  await second.getByText("3 items now have the tag methods").waitFor();
  await at.becomesEqual(
    () => tagsOf(second),
    ["methods, 3 items", "review, 1 item"],
    "the device shows the new name on every item while it is offline",
  );
  await at.becomesEqual(() => focusOf(second), "Tags", "the focus is at the tags after a rename");
  await until("the colour of the new name", () =>
    tagOf(second, "methods, 3 items")
      .locator(".tag-colour")
      .evaluate((swatch) => swatch.style.backgroundColor === "rgb(37, 99, 235)"),
  );
  at.equal(
    await second.getByLabel("State of the sync").innerText(),
    "Offline. 4 changes wait for the server",
    "one change for each of the three items and one for the colour wait",
  );
  at.equal(
    await tagsOf(first),
    ["method, 3 items", "review, 1 item"],
    "the other device has the old name",
  );

  await select(first, "Alpha");
  const chip = paneOf(first).getByRole("button", { name: "Remove the tag method" });
  await push(first, chip);
  await chip.waitFor({ state: "hidden" });
  await paneOf(first).getByLabel("Add a tag").fill("method");
  await paneOf(first).getByLabel("Add a tag").press("Enter");
  await chip.waitFor();
  await synced(first);

  await told(at.user, second, first, () => other.connect(second, true));
  for (const tab of [first, second]) {
    await at.becomesEqual(
      () => tagsOf(tab),
      ["methods, 2 items", "method, 1 item", "review, 1 item"],
      "the item that the other device changed keeps the old tag alone, and every other item has the new one",
    );
  }
  await press(second, /^Changes to decide/);
  await second.getByRole("heading", { name: "Changes to decide" }).waitFor();
  const [refused] = await changesOf(second, 1);
  at.holds(
    refused !== undefined &&
      refused.what.includes("Alpha") &&
      refused.what.includes("“method”") &&
      refused.what.includes("“methods”"),
    "the change to decide names the item and both tags",
    refused,
  );
  await at.picture(second, "tag-to-decide");
  await told(at.user, second, first, async () => {
    await second.locator(".decide-entry").getByRole("button", { name: "Use my version" }).click();
    await second.getByText("No change needs your decision.").waitFor();
  });
  await press(second, "My library");
  await gridOf(second).waitFor();
  for (const tab of [second, first]) {
    await at.becomesEqual(
      () => tagsOf(tab),
      ["methods, 3 items", "review, 1 item"],
      "the user's version renames the tag on the last item",
    );
  }

  const review = tagOf(first, "review, 1 item");
  await review.click();
  await shows(first, "Gamma");
  await review.press("F2");
  const next = nameIn(first);
  await next.fill("reviews");
  await next.press("Enter");
  await at.becomesEqual(
    () => tagOf(first, "reviews, 1 item").getAttribute("aria-pressed"),
    "true",
    "a chosen tag stays chosen under its new name",
  );
  await shows(first, "Gamma");
  await press(first, "Clear the tags");

  const both = ["methods, 3 items", "reviews, 1 item"];
  await tagOf(first, "reviews, 1 item").press("F2");
  await next.fill("x".repeat(1_025));
  await next.press("Enter");
  await at.becomes(
    () => whyNot(first),
    ([why, ...more]) => more.length === 0 && why?.includes("too long") === true,
    "a name that is too long stays in the dialog with the reason",
  );
  at.equal(await next.inputValue(), "x".repeat(1_025), "the dialog keeps the refused name");
  await next.fill(" methods ");
  await at.becomesEqual(
    () => toldIn(first),
    [
      "When this dialog opened, “reviews” was on 1 item, counting the trash.",
      "When this dialog opened, “methods” was on 3 items, so the two tags become one.",
      "Save takes “reviews” off 1 item.",
      "None of them gets “methods”, which it has already.",
    ],
    "the dialog says before the first press that the two tags become one",
  );
  await next.press("Enter");
  await at.becomesEqual(
    () => whyNot(first),
    [
      "Now “methods” is already a tag, on 3 items. Press Save again and “reviews” becomes one with it. That cannot be taken back.",
    ],
    "the dialog says that two tags become one",
  );
  await at.picture(first, "tag-merge");
  await sleep(500);
  at.equal(await tagsOf(first), both, "the first press merges nothing");
  await next.fill("methods  ");
  await sleep(500);
  at.equal(
    await whyNot(first),
    [
      "Now “methods” is already a tag, on 3 items. Press Save again and “reviews” becomes one with it. That cannot be taken back.",
    ],
    "the question stays for the same name with other spaces around it",
  );
  await next.fill("methodical");
  await at.becomesEqual(
    () => whyNot(first),
    [],
    "the question about the name before goes when the name changes",
  );
  await next.press("Enter");
  await at.becomesEqual(
    () => tagsOf(first),
    ["methods, 3 items", "methodical, 1 item"],
    "another name after the question is only a new name",
  );
  await tagOf(first, "methodical, 1 item").press("F2");
  await next.fill("methods");
  await next.press("Enter");
  await first.getByRole("dialog").getByText("is already a tag").waitFor();
  await told(at.user, first, second, () => press(first, "Save"));
  for (const tab of [first, second]) {
    await at.becomesEqual(
      () => tagsOf(tab),
      ["methods, 3 items"],
      "a rename into a name that exists leaves one tag, and an item with both has it once",
    );
  }

  await tagOf(first, "methods, 3 items").click({ button: "right" });
  await choose(first, "Delete the tag");
  const question = first.getByRole("dialog", { name: "Delete the tag?" });
  await question.getByText("“methods” is taken off 3 items, also in the trash.").waitFor();
  await at.named(first, "the question before a tag is deleted");
  await at.picture(first, "tag-delete");
  await told(at.user, first, second, async () => {
    await question.getByRole("button", { name: "Delete the tag", exact: true }).click();
    await first.getByText("The tag methods is taken off 3 items").waitFor();
  });
  for (const tab of [first, second]) {
    await at.becomesEqual(() => tagsOf(tab), [], "a deleted tag is on no item of any device");
  }
  await synced(first);

  const twins = ["y", "z"].map((end) => `${"x".repeat(counts.nameBytes - 1)}${end}`);
  await to.send(...twins.map((tag, n) => tagged(n, tag)));
  await askLibraries(first);
  const rows = first.locator(".tag-button");
  await until("two tags with long names", async () => (await rows.count()) === 2, "sync");
  await rows.first().press("F2");
  const from = await next.inputValue();
  const into = twins.find((tag) => tag !== from) ?? "";
  await next.fill(into);
  await next.press("Enter");
  await at.becomesEqual(
    () => whyNot(first),
    [
      `Now “${into}” is already a tag, on 1 item. Press Save again and “${from}” becomes one with it. That cannot be taken back.`,
    ],
    "two names that differ in their last letter alone stand whole in the question",
  );
  await fits(at, first, "tag-merge-long");
  await press(first, "Save");
  await until("one tag of the two", async () => (await rows.count()) === 1);
  await rows.first().click({ button: "right" });
  await choose(first, "Delete the tag");
  await question.getByText(`“${into}” is taken off 2 items`).waitFor();
  await fits(at, first, "tag-delete-long");
  await question.getByRole("button", { name: "Delete the tag", exact: true }).click();
  await until("no tag", async () => (await rows.count()) === 0);
  await synced(first);

  const many = 1_500;
  const more = Array.from({ length: many }, () => newId<RecordId>());
  await to.send(
    ...more.map((item): Sent => {
      const values = { type: "book" as const, title: "One of many" };
      return { type: "item.create", item, values };
    }),
    ...more.map(
      (item): Sent => ({ type: "item.tag", item, tag: "many", present: true, base: null }),
    ),
  );
  await askLibraries(first);
  await tagOf(first, "many, 1,500 items").press("F2");
  await next.fill("most");
  await next.press("Enter");
  const save = first.getByRole("button", { name: "Save", exact: true });
  await at.becomesEqual(
    async () => [await save.getAttribute("aria-disabled"), await next.getAttribute("readonly")],
    ["true", ""],
    "the dialog is busy while the edits are stored",
  );
  await first.getByRole("button", { name: "Cancel", exact: true }).click();
  await first.getByText("A save is on its way and may still go through.").waitFor();
  await first.getByRole("button", { name: "Discard it", exact: true }).click();
  await first.getByRole("button", { name: "New collection", exact: true }).click();
  const shelf = first.getByRole("dialog", { name: "New collection" }).getByLabel("Name");
  await shelf.fill("Coasts");
  at.holds(
    (await tagsOf(first)).includes("most, 1,500 items") === false,
    "the rename is under way while another dialog is open",
  );
  await at.becomesEqual(
    () => tagsOf(first),
    ["most, 1,500 items"],
    "a rename goes on when its dialog is closed",
    "sync",
  );
  await first.getByText("1,500 items now have the tag most").waitFor();
  at.equal(await shelf.inputValue(), "Coasts", "a rename that ends leaves another dialog alone");
}

async function nameNotTaken(at: Trial): Promise<void> {
  const [one, other] = at.devices as [Device, Device];
  const to = await program(at.user);
  const item = newId<RecordId>();
  await to.send(
    { type: "item.create", item, values: { type: "book", title: "Alpha" } },
    { type: "item.tag", item, tag: "ice", present: true, base: null },
  );
  const first = await one.open(at.user);
  const second = await other.open(at.user);
  for (const tab of [first, second]) {
    await tagOf(tab, "ice, 1 item").waitFor();
  }
  await other.connect(second, false);
  await tagOf(second, "ice, 1 item").press("F2");
  const name = nameIn(second);
  await name.fill("snow");
  await name.press("Enter");
  await at.becomesEqual(() => tagsOf(second), ["snow, 1 item"], "the device shows the new name");

  await select(first, "Alpha");
  const pane = paneOf(first);
  await pane.getByLabel("Add a tag").fill("snow");
  await pane.getByLabel("Add a tag").press("Enter");
  const chip = pane.getByRole("button", { name: "Remove the tag snow" });
  await chip.waitFor();
  await synced(first);
  await push(first, chip);
  await chip.waitFor({ state: "hidden" });
  await synced(first);

  await other.connect(second, true);
  await until("a new name that is refused", async () => (await undecided(second)) > 0, "sync");
  const refused = {
    what: "Tags “ice” and “snow” on “Alpha”",
    why: "Another device changed it first.",
    values: ["“snow” in place of “ice”", "“ice” there, “snow” not there"],
    buttons: ["Use my version", "Keep the version of the server", "Copy my text"],
  };
  await asked(at, second, [refused], "the change to decide names both names");
  await at.picture(second, "tag-not-taken");
  await first.reload();
  await isOpen(first);
  await press(second, "My library");
  for (const tab of [second, first]) {
    await at.becomesEqual(
      () => tagsOf(tab),
      ["ice, 1 item"],
      "an item whose new tag is refused keeps the old one",
    );
  }
  await press(second, /^Changes to decide/);
  await told(at.user, second, first, async () => {
    await second.locator(".decide-entry").getByRole("button", { name: "Use my version" }).click();
    await second.getByText("No change needs your decision.").waitFor();
  });
  await press(second, "My library");
  for (const tab of [second, first]) {
    await at.becomesEqual(
      () => tagsOf(tab),
      ["snow, 1 item"],
      "the user's version puts the new tag on and takes the old one off",
    );
  }

  await select(second, "Alpha");
  const own = paneOf(second);
  await own.getByLabel("Add a tag").fill("ice");
  await own.getByLabel("Add a tag").press("Enter");
  await synced(second);
  await at.becomesEqual(
    () =>
      at.stage.server.sql(
        `select value from cells where record_id = '${item}' and field = 'tag:ice'`,
      ),
    "true",
    "the server has the old tag again",
    "sync",
  );
  await other.connect(second, false);
  await mayHoldSaves(other);
  const third = await other.newTab();
  await isOpen(third);
  await tagOf(third, "ice, 1 item").click();
  await tagOf(third, "ice, 1 item").press("F2");
  await nameIn(third).fill("snow");
  await nameIn(third).press("Enter");
  await third.getByRole("dialog").getByText("is already a tag").waitFor();
  await third.evaluate(() => Object.assign(window, { holdsSaves: true }));
  await press(third, "Save");
  await own.getByRole("button", { name: "Remove the tag snow" }).click();
  await at.becomesEqual(() => tagsOf(third), ["ice, 1 item"], "the other tab took the new tag off");
  await third.evaluate(() => Reflect.deleteProperty(window, "holdsSaves"));
  await third.getByRole("dialog").waitFor({ state: "detached" });
  await at.becomesEqual(
    () => third.getByText("“Changes to decide”").allInnerTexts(),
    ["A change of yours was not taken. It is kept under “Changes to decide”."],
    "a rename that the device refuses counts no item and names the place of the change",
  );
  at.equal(
    [await tagsOf(third), await tagOf(third, "ice, 1 item").getAttribute("aria-pressed")],
    [["ice, 1 item"], "true"],
    "the item keeps the old tag, and the filter does not leave it",
  );
  const waits = {
    what: "Tags “ice” and “snow” on “Alpha”",
    why: "An earlier change of yours to the same place was still undecided, so xotero did not send this one.",
    values: [
      "“snow” in place of “ice”",
      "“ice” there, “snow” there (your change that waits: not there)",
    ],
    buttons: ["Use my version", "Keep the version of the server", "Copy my text"],
  };
  await asked(
    at,
    third,
    [waits],
    "the server's values stay under its heading, and the removal waits",
  );
  await other.connect(second, true);

  const beta = newId<RecordId>();
  await to.send(
    { type: "item.create", item: beta, values: { type: "book", title: "Beta" } },
    { type: "item.tag", item: beta, tag: "hail", present: true, base: null },
  );
  await askLibraries(second);
  await tagOf(second, "hail, 1 item").waitFor({ timeout: limits.sync });
  const versionOf = (tag: string) =>
    at.stage.server.sql(
      `select command_id from cells where record_id = '${beta}' and field = 'tag:${tag}'`,
    );
  const opened = await versionOf("hail");
  await tagOf(second, "hail, 1 item").press("F2");
  await nameIn(second).fill("sleet");
  await select(first, "Beta");
  const field = paneOf(first).getByLabel("Add a tag");
  await field.fill("sleet");
  const sleet = paneOf(first).getByRole("button", { name: "Remove the tag sleet" });
  await told(at.user, first, second, async () => {
    await field.press("Enter");
    await sleet.waitFor();
  });
  const hasSleet = async () => (await tagsOf(second)).includes("sleet, 1 item");
  await at.becomesEqual(
    hasSleet,
    true,
    "the page with the new name comes under the dialog",
    "sync",
  );
  await told(at.user, first, second, async () => {
    await push(first, sleet);
    await sleet.waitFor({ state: "hidden" });
  });
  await at.becomesEqual(hasSleet, false, "the page without it comes under the dialog", "sync");
  const taken = await versionOf("sleet");
  other.way.keeps = /^POST .*\/commands$/;
  await nameIn(second).press("Enter");
  await second.getByText("1 item now has the tag sleet").waitFor();
  await synced(second);
  other.way.keeps = null;
  const sent = other.way.bodies
    .flatMap((body) => (JSON.parse(body) as { commands: Sent[] }).commands)
    .flatMap((command) =>
      command.type === "item.retag" && command.item === beta
        ? [[command.base, command.to_base]]
        : [],
    );
  at.equal(
    sent,
    [[opened, null]],
    "a save after pages sends the versions that the dialog opened with",
  );
  at.equal(
    [await versionOf("hail"), await versionOf("sleet")],
    [opened, taken],
    "the server keeps the removal of the other device, and the old tag",
  );
  await at.becomesEqual(
    async () => (await tagsOf(second)).filter((tag) => /^(hail|sleet)/.test(tag ?? "")),
    ["hail, 1 item"],
    "the item keeps the old tag on the device that saved",
    "sync",
  );
}

async function copiedWithoutTheBox(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const { send } = await program(at.user);
  await send({ type: "item.create", item: newId(), values: { type: "book", title: "Plain" } });
  const [device] = at.devices as [Device];
  await device.launch();
  const tab = await device.newTab();
  await device.signIn(tab, at.user, false);
  await lineOf(tab, "Plain").waitFor();
  await tab.locator(".library > input[type=file]").setInputFiles([
    {
      name: "Rivers.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(pdf([line("A river")])),
    },
  ]);
  await lineOf(tab, "Rivers.pdf").waitFor();
  await synced(tab);
  const copy = async (title: string) => {
    await lineOf(tab, title).click({ button: "right" });
    await choose(tab, "Copy to library");
    await tab.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
  };
  const plain = `select count(*) from cells where field = 'title' and value = '"Plain"'`;
  await lineOf(tab, "Plain").click();
  await lineOf(tab, "Rivers.pdf").click({ modifiers: ["Shift"] });
  await copy("Rivers.pdf");
  await tab
    .getByText(
      "This tab keeps files only while it is open, so it copies none. Sign in with “Remember this device” to copy files.",
    )
    .waitFor();
  await at.picture(tab, "copy-without-the-box");
  at.equal(
    await server.sql(plain),
    "1",
    "a tab without the box copies nothing of a selection with a file",
  );
  await select(tab, "Plain");
  await copy("Plain");
  await tab.getByText("1 entry copied to Group of the trial.").waitFor();
  await synced(tab);
  await at.becomesEqual(
    () => server.sql(plain),
    "2",
    "a tab without the box copies an entry without a file",
    "sync",
  );
}

type Dragged = readonly [kind: string, data: string];

async function copiedAsShown(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const theirs = await server.sql(
    `select g.library_id from groups g cross join users u
     where u.id = g.owner_user_id and u.username = '${owner}'`,
  );
  const { send, library } = await program(at.user);
  const [shelf, box] = [newId<RecordId>(), newId<RecordId>()];
  const [gamma, yew] = [newId<RecordId>(), newId<RecordId>()];
  const shelved: Sent = {
    ...{ type: "collection.create", collection: shelf, parent: null },
    values: { name: "Shelf" },
  };
  await send(
    shelved,
    { type: "collection.create", collection: box, parent: null, values: { name: "Box" } },
    { type: "item.create", item: gamma, values: { type: "book", title: "Gamma" } },
    { type: "item.create", item: yew, values: { type: "book", title: "Yew" } },
    { type: "item.tag", item: yew, tag: "ice", present: true, base: null },
  );
  await (await program(at.user, "group")).send(shelved, {
    type: "item.create",
    item: gamma,
    values: { type: "book", title: "Gamma" },
  });
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await select(tab, "Gamma");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Private.pdf", "The word is private")]);
  await synced(tab);
  const pane = paneOf(tab);
  const status = () =>
    tab.locator('.status [role="status"]').evaluate((element) => element.textContent);
  const menu = async () => {
    await tab.getByRole("menu").waitFor();
    return tab.getByRole("menuitem").allInnerTexts();
  };
  const actions = ["Duplicate", "Copy to library", "Add to collection", "Move to the trash"];
  const target = tab
    .getByRole("navigation", { name: "Libraries" })
    .getByRole("button", { name: /^Group of the trial/ });
  const titlesThere = () =>
    server.sql(
      `select string_agg(value, ' ' order by value collate "C") from cells
       where library_id = '${theirs}' and field = 'title'`,
    );

  const filed = async (present: boolean) => {
    await send({
      ...{ type: "item.collect", item: gamma, collection: shelf, present },
      base: await cellOf(gamma, `collection:${shelf}`),
    });
    await askLibraries(tab);
  };
  const hidden = async () => {
    await shows(tab, "Gamma", "Yew");
    await lineOf(tab, "Gamma").click();
    await lineOf(tab, "Yew").click({ modifiers: ["Control"] });
    await pane.getByText("2 entries selected").waitFor();
    await filed(true);
    await shows(tab, "Yew");
    await at.becomesEqual(
      async () => [
        await selectedOf(tab),
        await pane.getByLabel("Title", { exact: true }).inputValue(),
      ],
      [["Yew"], "Yew"],
      "a picked row that leaves the list leaves the entry beside it",
      "look",
    );
  };
  const again = async () => {
    await filed(false);
    await hidden();
  };

  const elsewhere = {
    library: theirs,
    scope: "all",
    tags: [],
    match: "",
    sort: "title",
    down: false,
  };
  const theirRows: Dragged = [
    "application/x-xotero-records",
    JSON.stringify({ records: [gamma], order: elsewhere }),
  ];
  const theirShelf: Dragged = ["application/x-xotero-collection", shelf];
  const fromTheirs = (on: Locator, [kind, data]: Dragged, steps: string[]) =>
    on.evaluate(
      async (element, { kind, data, library, steps }) => {
        const moved = new DataTransfer();
        moved.setData(kind, data);
        moved.setData(`application/x-xotero-library-${library}`, library);
        let isTaken = false;
        for (const step of steps) {
          const event = new DragEvent(step, {
            bubbles: true,
            cancelable: true,
            dataTransfer: moved,
          });
          element.dispatchEvent(event);
          isTaken ||= step === "dragover" && event.defaultPrevented;
        }
        await new Promise((done) => setTimeout(done, 300));
        const isLit = document.querySelector(".drop-now") !== null;
        element.dispatchEvent(new DragEvent("dragleave", { bubbles: true, dataTransfer: moved }));
        return { isTaken, isLit };
      },
      { kind, data, library: theirs, steps },
    );
  const passing = ["dragenter", "dragover"];
  const dropTheirs = (on: Locator, dragged = theirRows) =>
    fromTheirs(on, dragged, [...passing, "drop"]);
  const tagOfIce = tagOf(tab, "ice, 1 item");
  const collections = tab.getByRole("region", { name: "Collections" });
  at.equal(
    [
      await fromTheirs(shelfOf(tab, "Shelf"), theirRows, passing),
      await fromTheirs(tagOfIce, theirRows, passing),
      await fromTheirs(shelfOf(tab, "Box"), theirShelf, passing),
      await fromTheirs(collections, theirShelf, passing),
    ],
    Array(4).fill({ isTaken: false, isLit: false }),
    "a collection, a tag and the list of collections take no drag of another library and stay dark",
  );
  await dropTheirs(tagOfIce);
  await dropTheirs(shelfOf(tab, "Box"), theirShelf);
  await sleep(2_000);
  await synced(tab);
  at.equal(
    await cellOf(gamma, "tag:ice"),
    null,
    "a drop of the group's row onto a tag gives the tag to no entry with its id",
  );
  at.equal(
    await shelfOf(tab, "Shelf").getAttribute("aria-level"),
    "1",
    "a drop of the group's collection onto a collection moves no collection with its id",
  );
  await shelfOf(tab, "Shelf").dragTo(shelfOf(tab, "Box"));
  await until("the personal Shelf under Box", async () => {
    return (await shelfOf(tab, "Shelf").getAttribute("aria-level")) === "2";
  });
  await dropTheirs(collections, theirShelf);
  await sleep(2_000);
  await synced(tab);
  at.equal(
    await shelfOf(tab, "Shelf").getAttribute("aria-level"),
    "2",
    "a drop of the group's collection onto the list of collections moves no collection with its id",
  );
  await dropTheirs(shelfOf(tab, "Shelf"));
  await sleep(2_000);
  at.equal(
    /added to/.test((await status()) ?? ""),
    false,
    "a drop of rows that the list of another library holds onto a collection adds nothing",
  );
  await synced(tab);
  at.equal(
    await cellOf(gamma, `collection:${shelf}`),
    null,
    "a drop of the group's row onto a collection adds no entry with its id to the collection",
  );

  await press(tab, "Unfiled");
  await hidden();
  await dropTheirs(target);
  await sleep(2_000);
  at.equal(
    /copied|there already/.test((await status()) ?? ""),
    false,
    "a drop of rows that the list of another library holds copies nothing",
  );
  await synced(tab);
  at.equal(
    await titlesThere(),
    '"Gamma"',
    "a drop of the group's row with the id of a personal entry adds nothing to the group",
  );
  at.equal(
    await server.sql(`select count(*) from files where library_id = '${theirs}'`),
    "0",
    "a drop of the group's row with the id of a personal entry sends no file of that entry",
  );

  await gridOf(tab).focus();
  await tab.keyboard.press("Shift+F10");
  at.equal(
    await menu(),
    actions,
    "the key Menu offers Duplicate for the one item that the list shows",
  );
  await tab.keyboard.press("Escape");
  await tab.getByRole("menu").waitFor({ state: "detached" });
  await lineOf(tab, "Yew").click({ button: "right" });
  at.equal(await menu(), actions, "the menu of the one item that the list shows offers Duplicate");
  await choose(tab, "Copy to library");
  await tab.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
  await at.becomesEqual(
    status,
    "1 entry copied to Group of the trial.",
    "the menu copies the row that the list shows",
  );
  await at.becomesEqual(
    titlesThere,
    '"Gamma" "Yew"',
    "the group gets no entry that left the list",
    "sync",
  );
  await synced(tab);
  at.equal(
    await server.sql(`select count(*) from files where library_id = '${theirs}'`),
    "0",
    "the file of an entry that left the list stays behind",
  );

  await again();
  await lineOf(tab, "Yew").dragTo(target);
  await at.becomesEqual(
    status,
    "1 entry was there already.",
    "a drop copies the rows that the list showed when the drag began",
  );
  await synced(tab);
  at.equal(await titlesThere(), '"Gamma" "Yew"', "a drop brings no entry that left the list");

  await again();
  await gridOf(tab).focus();
  await tab.keyboard.press("Shift+F10");
  await choose(tab, "Duplicate");
  await until("the title of the duplicate in edit", () => focusIsAt(tab, "Title"));
  at.equal(
    await pane.getByLabel("Title", { exact: true }).first().inputValue(),
    "Yew",
    "Duplicate copies the one item that the list shows",
  );
  await write(tab, "Title", "Yew 2");
  await shows(tab, "Yew", "Yew 2");
  await synced(tab);
  at.equal(
    await server.sql(
      `select string_agg(value, ' ' order by value collate "C") from cells
       where library_id = '${library}' and field = 'title' and value <> '"Private.pdf"'`,
    ),
    '"Gamma" "Yew 2" "Yew"',
    "Duplicate makes one item and none of the row that left the list",
  );
}

const holdAsked = (tab: Tab, ask: "chosen" | "place", record: RecordId | null) =>
  tab.evaluate(
    ([ask, record]) => {
      type Held = { ask: string; record: string | null; asked: number; sends: (() => void)[] };
      const at = window as unknown as { held?: Held };
      if (at.held === undefined) {
        const held: Held = { ask, record: null, asked: 0, sends: [] };
        at.held = held;
        const real = BroadcastChannel.prototype.postMessage;
        BroadcastChannel.prototype.postMessage = function (this: BroadcastChannel, message) {
          const question =
            message?.is === "asked" && message.ask?.do === "ask" && message.ask.question;
          const isHeld =
            question?.ask === held.ask &&
            held.record !== null &&
            (question.record === held.record || question.records?.includes(held.record));
          if (isHeld) {
            held.asked += 1;
            held.sends.push(() => Reflect.apply(real, this, [message]));
            return;
          }
          Reflect.apply(real, this, [message]);
        };
      }
      at.held.ask = ask;
      at.held.record = record;
      if (record === null) {
        for (const send of at.held.sends.splice(0)) {
          send();
        }
      }
    },
    [ask, record] as const,
  );

const askedHeld = (tab: Tab) =>
  tab.evaluate(() => (window as unknown as { held?: { asked: number } }).held?.asked ?? 0);

async function copiedLate(at: Trial): Promise<void> {
  const owner = `${at.user}owner`;
  await server.addUser(owner);
  await group(owner, at.user, { libraryEditing: "members", fileEditing: "members" });
  const theirs = await server.sql(
    `select g.library_id from groups g cross join users u
     where u.id = g.owner_user_id and u.username = '${owner}'`,
  );
  const { send } = await program(at.user);
  const [first, second, alpha, two] = [
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
    newId<RecordId>(),
  ];
  await send(
    { type: "collection.create", collection: first, parent: null, values: { name: "First" } },
    { type: "collection.create", collection: second, parent: null, values: { name: "Second" } },
    { type: "item.create", item: alpha, values: { type: "book", title: "Alpha" } },
    { type: "item.collect", item: alpha, collection: first, present: true, base: null },
    { type: "item.create", item: two, values: { type: "book", title: "Beta Two" } },
    { type: "item.collect", item: two, collection: second, present: true, base: null },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await shelfOf(tab, "Second").click();
  await select(tab, "Beta Two");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Two.pdf", "The word is weir")]);
  await synced(tab);
  const status = () =>
    tab.locator('.status [role="status"]').evaluate((element) => element.textContent);
  const target = tab
    .getByRole("navigation", { name: "Libraries" })
    .getByRole("button", { name: /^Group of the trial/ });
  const there = async () => [
    await server.sql(
      `select string_agg(value, ' ' order by value collate "C") from cells
       where library_id = '${theirs}' and field = 'title'`,
    ),
    await server.sql(`select count(*) from files where library_id = '${theirs}'`),
  ];

  await shelfOf(tab, "First").click();
  await select(tab, "Alpha");
  await shelfOf(tab, "Second").click();
  await shows(tab, "Beta Two");
  await holdAsked(tab, "chosen", two);
  await lineOf(tab, "Beta Two").click({ button: "right" });
  await until("the menu asks which rows it acts on", async () => (await askedHeld(tab)) > 0);
  const backToAlpha = async (about: string) => {
    await tab.goBack();
    await isShown(at, tab, about, { list: "First", selected: ["Alpha"] });
  };
  await backToAlpha("Back while the menu waits shows Alpha in First");
  await holdAsked(tab, "chosen", null);
  await sleep(1_000);
  at.equal(
    await tab.getByRole("menu").count(),
    0,
    "a menu whose answer comes after Back does not open",
  );
  const byKey = async (meanwhile: () => Promise<void>, about: string) => {
    await shelfOf(tab, "Second").click();
    await shows(tab, "Beta Two");
    await select(tab, "Beta Two");
    await gridOf(tab).focus();
    const asked = await askedHeld(tab);
    await holdAsked(tab, "place", two);
    await tab.keyboard.press("Shift+F10");
    await until(
      "the key Menu asks whether the list holds its row",
      async () => (await askedHeld(tab)) > asked,
    );
    await meanwhile();
    await holdAsked(tab, "place", null);
    await sleep(1_000);
    at.equal(await tab.getByRole("menu").count(), 0, about);
  };
  await byKey(
    () => backToAlpha("Back while the key Menu waits shows Alpha in First"),
    "a menu of the key Menu whose answer comes after Back does not open",
  );
  await byKey(
    () => lineOf(tab, "Beta Two").click(),
    "a menu of the key Menu whose answer comes after a click does not open",
  );
  await sleep(2_000);
  at.equal(
    await there(),
    ["", "0"],
    "Back or a click before the menu copies nothing into the group",
  );

  await shelfOf(tab, "Second").click();
  await shows(tab, "Beta Two");
  await select(tab, "Beta Two");
  const before = await askedHeld(tab);
  await holdAsked(tab, "chosen", two);
  await lineOf(tab, "Beta Two").dragTo(target);
  await until("the drop asks which rows it copies", async () => (await askedHeld(tab)) > before);
  at.equal(
    await mayClose(tab),
    false,
    "the tab warns before it closes while a drop reads its rows",
  );
  await holdAsked(tab, "chosen", null);
  await at.becomesEqual(status, "1 entry copied to Group of the trial.", "the drop copies");
  await synced(tab);
  await at.becomesEqual(
    there,
    ['"Beta Two" "Two.pdf"', "1"],
    "the drop brings Beta Two and its file",
    "sync",
  );

  await at.becomes(
    () => mayClose(tab),
    (is) => is,
    "the tab closes freely after the copy",
  );
  await lineOf(tab, "Beta Two").click({ button: "right" });
  await tab.getByRole("menu").waitFor();
  const asked = await askedHeld(tab);
  await holdAsked(tab, "chosen", two);
  await choose(tab, "Copy to library");
  await until("the choice asks which rows it copies", async () => (await askedHeld(tab)) > asked);
  await tab.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
  await sleep(500);
  at.equal(
    await mayClose(tab),
    false,
    "the tab warns before it closes from the confirmation of a copy while it reads its rows",
  );
  await holdAsked(tab, "chosen", null);
  await at.becomesEqual(status, "1 entry was there already.", "the confirmed copy finds its copy");
  await tab.getByRole("dialog").waitFor({ state: "detached" });
}

async function duplicated(at: Trial): Promise<void> {
  const { send, library } = await program(at.user);
  const [alpha, other, shelf] = [newId<RecordId>(), newId<RecordId>(), newId<RecordId>()];
  const creators = [{ role: "author" as const, family: "Verrin", given: "Ada" }];
  await send(
    { type: "collection.create", collection: shelf, parent: null, values: { name: "Shelf" } },
    { type: "item.create", item: alpha, values: { type: "book", title: "Alpha", creators } },
    { type: "item.create", item: other, values: { type: "book", title: "Other" } },
    { type: "item.tag", item: alpha, tag: "river", present: true, base: null },
    { type: "item.collect", item: alpha, collection: shelf, present: true, base: null },
    { type: "item.link", item: alpha, other, present: true, base: null },
    { type: "note.create", note: newId(), parent: alpha, values: { text: "<p>Below</p>" } },
    { type: "note.create", note: newId(), parent: null, values: { text: "<p>Loose</p>" } },
  );
  const tab = await at.device(0).open(at.user);
  await synced(tab);
  await shows(tab, "Alpha", "Loose", "Other");
  const menuAt = async (title: string) => {
    await lineOf(tab, title).click({ button: "right" });
    await tab.getByRole("menu").waitFor();
    const said = await tab.getByRole("menuitem").allInnerTexts();
    await tab.keyboard.press("Escape");
    await tab.getByRole("menu").waitFor({ state: "detached" });
    return said;
  };
  at.equal(
    await menuAt("Loose"),
    ["Add to collection", "Move to the trash"],
    "the menu of a note has no Duplicate",
  );
  await lineOf(tab, "Other").click();
  await lineOf(tab, "Alpha").click({ modifiers: ["Shift"] });
  at.equal(
    await menuAt("Alpha"),
    ["Add to collection", "Move to the trash"],
    "the menu of two items has no Duplicate",
  );
  at.equal(
    await tab
      .getByRole("toolbar", { name: "Actions for the selection", exact: true })
      .getByRole("button")
      .allInnerTexts(),
    ["Add to collection", ""],
    "the bar above the list keeps its actions",
  );
  await select(tab, "Alpha");
  await lineOf(tab, "Alpha").click({ button: "right" });
  await choose(tab, "Duplicate");
  await until("the title of the duplicate in edit", () => focusIsAt(tab, "Title"));
  at.equal(
    await paneOf(tab).getByLabel("Title", { exact: true }).first().inputValue(),
    "Alpha",
    "the duplicate opens with the title of the original in edit",
  );
  await at.picture(tab, "duplicate-title");
  await write(tab, "Title", "Alpha 2");
  await shows(tab, "Alpha", "Alpha 2", "Loose", "Other");
  await synced(tab);
  const idOf = (title: string) =>
    server.sql(`select record_id from cells where field = 'title' and value = '"${title}"'`);
  const second = await idOf("Alpha 2");
  const cellsOf = async (record: string) =>
    (
      await server.sql(
        `select field || '=' || value from cells where record_id = '${record}'
         and field not in ('purged', 'trashed', 'title') order by field`,
      )
    ).split("\n");
  at.equal(
    await cellsOf(second),
    [`creators=${JSON.stringify(creators)}`, "tag:river=true", 'type="book"'],
    "the duplicate has the fields, creators and tags, and no collection outside one",
  );
  at.equal(
    await server.sql(`select count(*) from cells where field = 'parent' and value = '"${second}"'`),
    "0",
    "the duplicate has no notes",
  );
  at.equal(
    await server.sql(
      `select count(*) from cells where value = 'true' and (
         (record_id = '${second}' and field = 'link:${other}')
         or (record_id = '${other}' and field = 'link:${second}'))`,
    ),
    "1",
    "the duplicate is related to the items of the original",
  );

  await shelfOf(tab, "Shelf").click();
  await shows(tab, "Alpha");
  await gridOf(tab).focus();
  await tab.keyboard.press("Home");
  await tab.keyboard.press("Shift+F10");
  await choose(tab, "Duplicate");
  await until("the title of the second duplicate in edit", () => focusIsAt(tab, "Title"));
  await write(tab, "Title", "Alpha 3");
  await shows(tab, "Alpha", "Alpha 3");
  await synced(tab);
  const third = await idOf("Alpha 3");
  at.equal(
    await server.sql(
      `select count(*) from cells where record_id = '${third}' and field = 'collection:${shelf}'`,
    ),
    "1",
    "a duplicate in a collection is in that collection",
  );

  await select(tab, "Alpha");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Paper.pdf", "The word is estuary")]);
  await synced(tab);
  const to = await programOf(at.user);
  await until(
    "the text of the file at the server",
    async () => {
      const found = await call(to, "search", { params: { library }, query: { q: "estuary" } });
      return found.ok && found.answer.attachments.length === 1;
    },
    "sync",
  );
  await searchOf(tab).fill("estuary");
  await press(tab, "Search in files");
  await tab.getByRole("heading", { name: "1 entry with “estuary” in a file" }).waitFor();
  await lineOf(tab, "Alpha").click({ button: "right" });
  await choose(tab, "Duplicate");
  await until("the title of the duplicate of a found entry in edit", () => focusIsAt(tab, "Title"));
  await write(tab, "Title", "Alpha 4");
  await tab.getByRole("heading", { name: "All entries" }).waitFor();
  await shows(tab, "Alpha", "Alpha 2", "Alpha 3", "Alpha 4", "Loose", "Other");
  at.equal(
    await selectedOf(tab),
    ["Alpha 4"],
    "a duplicate made among the results of a search in files is shown among all entries",
  );

  await select(tab, "Other");
  await paneOf(tab)
    .locator("input[type=file]")
    .setInputFiles([paper("Other.pdf", "The word is lagoon")]);
  await synced(tab);
  await until(
    "the text of the second file at the server",
    async () => {
      const found = await call(to, "search", { params: { library }, query: { q: "lagoon" } });
      return found.ok && found.answer.attachments.length === 1;
    },
    "sync",
  );
  await press(tab, "Unfiled");
  await tab.getByRole("heading", { name: "Unfiled" }).waitFor();
  await searchOf(tab).fill("lagoon");
  await press(tab, "Search in files");
  await tab.getByRole("heading", { name: "1 entry with “lagoon” in a file" }).waitFor();
  await lineOf(tab, "Other").click({ button: "right" });
  await choose(tab, "Duplicate");
  await until("the title of the duplicate of an unfiled entry in edit", () =>
    focusIsAt(tab, "Title"),
  );
  await write(tab, "Title", "Other 2");
  await tab.getByRole("heading", { name: "Unfiled" }).waitFor();
  await lineOf(tab, "Other 2").waitFor();
  at.equal(
    await selectedOf(tab),
    ["Other 2"],
    "a duplicate made in a search in files of Unfiled is shown in Unfiled",
  );
}

const scenarios: Partial<Record<Name, (at: Trial) => Promise<void>>> = {
  "the scope, online": scope(true),
  "the scope, offline": scope(false),
  "by keyboard alone": byKeyboard,
  "the bar of the list": theBar,
  "hostile values": hostileValues,
  "the text of files": textOfFiles,
  "a word of every part": everyPart,
  "a library to read": toRead,
  "a library without files": withoutFiles,
  "two people at one field": twoAtOnce,
  "the parts of an entry": entryParts,
  "the keys of a field": fieldKeys,
  "keys while a new item is made": keysAfterNew,
  "a long list": longList,
  "a late deletion": lateDeletion,
  "a deletion in parts": inParts,
  "a full item": fullItem,
  "quick hands": quickHands,
  "a file in the reader": inReader,
  "the place in the address": inTheAddress,
  "Back past a selection and a draft": pastWork,
  "the place of each account": eachAccount,
  "a place after a sign-out": afterSignOut,
  "a link to a group joined elsewhere": joinedElsewhere,
  "a link to a collection made elsewhere": madeElsewhere,
  "what Back leaves to act on": leftBehind,
  "a click beside a menu": besideMenu,
  "a double click on an entry": doubleClick,
  "a late answer after a double click": lateAfterDoubleClick,
  "a text that comes after a double click": lateTextAfterDoubleClick,
  "a click after a key that waits": clickAfterKey,
  "a key that waits for its row": keyAfterItsRow,
  "a row that moves while its file waits": rowFarAway,
  "a click after a save that waits": clickAfterSave,
  "a click after the sidebar waits": clickAfterSide,
  "a press while the page changes": slowPress,
  "a text that is not saved": notSaved,
  "a text in a tab that slept through a sign-out": lateText,
  "a name that is typed beside a late answer": lateAnswer,
  "a note whose save has no answer": unansweredSave,
  "a paragraph that comes back beside another": cameBack,
  "a paragraph in a note with other parts": besideParts,
  "typing while another tab signs out": typingAtTheEnd,
  "a narrow window": narrowWindow,
  "a tag that is renamed": renamedTag,
  "a new name that is not taken": nameNotTaken,
  "a change of place": changeOfPlace,
  "delete in a collection": deleteInCollection,
  "a tag for several entries": tagForSeveral,
  "the list after a click": listAfterClick,
  "a question that waits": questionThatWaits,
  "a row that leaves a selection": rowThatLeaves,
  "a question whose collection is hidden": hiddenCollection,
  "a tag that is typed during its save": typedDuringSave,
  "a deletion that reads once": deletionReadOnce,
  "a tag that reads once": tagReadOnce,
  "a filing that is refused": refusedFiling,
  "the one picked row that is left": soleRowLeft,
  "a duplicate of an item": duplicated,
  "a copy without the box": copiedWithoutTheBox,
  "a copy of the rows that the list shows": copiedAsShown,
  "a menu and a copy that wait for the list": copiedLate,
  "parts that were never opened": neverOpened,
  "files that a device does not keep": notKept,
  // Only Chromium lets a trial set the space of a site.
  ...(stage.browser.name === "chromium" ? { "added files on a full disk": addedOnFullDisk } : {}),
  "keys while a part loads": keysWhileLoading,
  "a part that does not load": doesNotLoad,
  "a part of an older build": olderBuild,
  "parts without the box": withoutTheBox,
  ...(given.pictures === undefined ? {} : { pictures }),
};
await stage.run(scenarios, (name) => new Trial(stage, name));
report(given, [stage], []);
