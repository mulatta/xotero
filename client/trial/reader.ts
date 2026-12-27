import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Plugin } from "vite";
import type { RecordId } from "../src/api/generated.ts";
import type { AnnotationRow } from "../src/core/read/annotations.ts";
import type { Shape, Turn } from "../src/host/book.ts";
import { matrixOf, toScreen } from "../src/reader/layout.ts";
import type { MarkType } from "../src/reader/position.ts";
import {
  marks as areas,
  hebrew,
  japanese,
  kinds,
  type PaperKind,
  review,
  target,
} from "../test/papers.ts";
import { askPage, type Tab } from "./browser.ts";
import { bounds, limits, until, within } from "./limits.ts";
import { childrenOf } from "./place.ts";
import type { ReaderTrial } from "./reader-screen.tsx";
import { buildClient } from "./site.ts";
import { Device, options, report, Stage, Trial } from "./stage.ts";

const { values: given } = parseArgs({
  options: { ...options, numbers: { type: "string", default: "0" } },
});
const runs = Number(given.numbers);
const marksOfMany = 2_000;

const numbers: Record<string, unknown> = {};

const withReader = (): Plugin[] => [
  {
    name: "trial: the reader in the place of the content",
    transform: (_, id) =>
      /src\/frame\/content\.tsx$/.test(id)
        ? `export { Content } from ${JSON.stringify(join(import.meta.dirname, "reader-screen.tsx"))};`
        : null,
  },
];

const names = [
  "each kind on each page",
  "a finger",
  "the keyboard",
  "keys before the pages and the rights",
  "the mouse",
  "what a drag takes",
  "where the keys go",
  "a comment",
  "two devices",
  "a group",
  "a kill",
  "a large file",
  "another version",
  "a hostile file",
  "hostile annotations",
  "a picture with much behind it",
  "a file without an end",
  "numbers",
] as const;
type Name = (typeof names)[number];

async function isLoaded(tab: Tab): Promise<void> {
  await tab.getByText("The library is loaded").first().waitFor({ timeout: limits.sync });
  await until("a stored client", () =>
    tab.evaluate(async () => {
      const found = await navigator.serviceWorker.getRegistration();
      return found?.active?.state === "activated";
    }),
  );
}
const stage = await Stage.open(given, {
  name: "reader",
  names,
  build: (folder) => buildClient(folder, withReader),
  isOpen: isLoaded,
  viewport: { width: 1440, height: 900 },
});
const { server } = stage;
const browser = stage.browser.name;

type Box = readonly [x: number, y: number, X: number, Y: number];
type Ink = "red" | "blue" | "cyan" | "magenta" | "green";

class Reader extends Device {
  #tab: Tab | null = null;
  readonly popups: Tab[] = [];
  readonly dialogs: string[] = [];
  agrees = true;

  get tab(): Tab {
    if (this.#tab === null) {
      throw new Error("no browser runs");
    }
    return this.#tab;
  }

  override async launch(): Promise<void> {
    await super.launch();
    const tab = await this.newTab();
    tab.on("popup", (popup) => this.popups.push(popup));
    tab.on("dialog", (dialog) => {
      this.dialogs.push(dialog.message());
      void (this.agrees ? dialog.accept() : dialog.dismiss());
    });
    this.#tab = tab;
  }

  loaded(): Promise<void> {
    return isLoaded(this.tab);
  }

  async start(user: string): Promise<this> {
    await this.launch();
    await this.signIn(this.tab, user);
    return this;
  }

  use<K extends keyof ReaderTrial>(
    name: K,
    ...args: Parameters<ReaderTrial[K]>
  ): Promise<Awaited<ReturnType<ReaderTrial[K]>>> {
    const limit = name === "add" || name === "give" ? "file" : "page";
    return askPage(this.tab, "readerOfTrial", name, args, limit) as never;
  }

  async add(...paper: Parameters<ReaderTrial["add"]>): Promise<RecordId> {
    const attachment = await this.use("add", ...paper);
    await until(`the file ${paper[0]} at the server`, () => this.use("isSent", attachment), "file");
    return attachment;
  }

  async ask(attachment: RecordId): Promise<void> {
    await until("the attachment on the device", async () => {
      const found = await this.use("isHere", attachment).catch(() => undefined);
      return found !== undefined;
    });
    await this.use("open", attachment);
  }

  async drawn(): Promise<void> {
    await this.tab.locator(".page[data-drawn]").first().waitFor();
  }

  async open(attachment: RecordId): Promise<void> {
    await this.ask(attachment);
    await this.drawn();
  }

  async goTo(label: string): Promise<void> {
    await this.tab.getByLabel("Page number").fill(label);
    await this.tab.getByLabel("Page number").press("Enter");
  }

  async page(): Promise<string> {
    return this.tab.getByLabel("Page number").inputValue();
  }

  async copies(): Promise<() => Promise<string | null>> {
    await this.tab.evaluate(() => {
      const said = window as { copied?: string };
      navigator.clipboard.writeText = async (text) => {
        said.copied = text;
      };
    });
    return () => this.tab.evaluate(() => (window as { copied?: string }).copied ?? null);
  }

  async tryToLeave(): Promise<void> {
    await this.tab.getByRole("button", { name: "Close the file" }).click();
  }

  async leave(): Promise<void> {
    await this.tryToLeave();
    await this.tab.locator("dialog.reader").waitFor({ state: "detached" });
  }

  async annotations(attachment: RecordId): Promise<readonly AnnotationRow[]> {
    return this.use("annotations", attachment);
  }

  async view(label: string, page: number, zoom: string, turn: Turn): Promise<void> {
    const { tab } = this;
    await tab.getByLabel("Zoom", { exact: true }).selectOption(zoom);
    for (let tries = 0; (await this.turn()) !== turn && tries < 8; tries += 1) {
      const before = await this.turn();
      await tab.getByRole("button", { name: "Turn the pages" }).click();
      await until("another turn of the pages", async () => (await this.turn()) !== before);
    }
    const number = tab.getByLabel("Page number");
    await number.fill(label);
    await number.press("Enter");
    const wanted =
      zoom === "width" || zoom === "page" ? null : `${Number(zoom).toFixed(4)}/${turn}`;
    await until(`page ${label} at ${zoom}, turned by ${turn}`, () =>
      this.tab.evaluate(
        ([page, wanted]) => {
          const found = document.querySelector<HTMLElement>(`.page[data-page="${page}"]`);
          const isRead = found?.querySelector("p.only-read") !== null;
          return (
            isRead &&
            found?.dataset["drawn"] !== undefined &&
            (wanted === null || found.dataset["drawn"] === wanted)
          );
        },
        [page, wanted] as const,
      ),
    );
    await sleep(60);
  }

  async turn(): Promise<Turn> {
    return this.tab.evaluate(() =>
      Number(document.querySelector<HTMLElement>(".pages")?.dataset["turn"] ?? 0),
    ) as Promise<Turn>;
  }

  async ink(page: number, ink: Ink, layer = ".page-whole"): Promise<Box | null> {
    return this.tab.evaluate(
      ([page, ink, layer]) => {
        const inks = {
          red: (r: number, g: number, b: number) => r > 150 && r - g > 50 && r - b > 50 && b < 120,
          blue: (r: number, g: number, b: number) => r < 60 && g < 60 && b > 200,
          magenta: (r: number, g: number, b: number) => r > 200 && g < 60 && b > 200,
          cyan: (r: number, g: number, b: number) => r < 60 && g > 200 && b > 200,
          green: (r: number, g: number, b: number) => r < 70 && g > 120 && g < 200 && b < 70,
        };
        const drawn = document.querySelector<HTMLCanvasElement>(
          `.page[data-page="${page}"] ${layer}`,
        );
        if (drawn === null) {
          return null;
        }
        const copy = new OffscreenCanvas(drawn.width, drawn.height);
        const context = copy.getContext("2d", { willReadFrequently: true });
        context?.drawImage(drawn, 0, 0);
        const dots = context?.getImageData(0, 0, copy.width, copy.height).data ?? [];
        const isInk = inks[ink];
        let [x, y, X, Y] = [Infinity, Infinity, -1, -1];
        for (let at = 0; at < dots.length; at += 4) {
          if (isInk(dots[at] ?? 0, dots[at + 1] ?? 0, dots[at + 2] ?? 0)) {
            const n = at / 4;
            const [a, b] = [n % copy.width, Math.floor(n / copy.width)];
            [x, y, X, Y] = [Math.min(x, a), Math.min(y, b), Math.max(X, a), Math.max(Y, b)];
          }
        }
        const edge = drawn.getBoundingClientRect();
        const [k, l] = [edge.width / copy.width, edge.height / copy.height];
        return X < 0
          ? null
          : ([
              edge.left + x * k,
              edge.top + y * l,
              edge.left + (X + 1) * k,
              edge.top + (Y + 1) * l,
            ] as const);
      },
      [page, ink, layer] as const,
    );
  }

  async sheet(page: number): Promise<Box> {
    return this.tab.evaluate((page) => {
      const { left, top, right, bottom } =
        document.querySelector(`.page[data-page="${page}"]`)?.getBoundingClientRect() ??
        new DOMRect();
      return [left, top, right, bottom] as const;
    }, page);
  }

  async shape(record: RecordId, page?: number): Promise<Box | null> {
    return this.tab.evaluate(
      ([record, page]) => {
        const within = page === undefined ? "" : `.page[data-page="${page}"] `;
        const shapes = [
          ...document.querySelectorAll<SVGGraphicsElement>(
            `${within}[data-mark="${record}"] :is(polygon, line, rect, path)`,
          ),
        ];
        const lines = shapes.filter(({ tagName }) => tagName === "line");
        // Firefox adds room for a stroke that nobody sees, so the geometry counts, and the width of a pen.
        const corners = (lines.length > 0 ? lines : shapes).flatMap((shape) => {
          const matrix = shape.getScreenCTM();
          if (matrix === null) {
            return [];
          }
          const { x, y, width, height } = shape.getBBox();
          const pen = shape.classList.contains("mark-ink")
            ? (Number(shape.getAttribute("stroke-width")) / 2) * Math.hypot(matrix.a, matrix.b)
            : 0;
          return [
            [x, y],
            [x + width, y + height],
          ].flatMap(([a = 0, b = 0]) => {
            const { x, y } = new DOMPoint(a, b).matrixTransform(matrix);
            return [
              [x - pen, y - pen],
              [x + pen, y + pen],
            ] as const;
          });
        });
        const [xs, ys] = [corners.map(([x]) => x), corners.map(([, y]) => y)];
        return corners.length === 0
          ? null
          : ([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const);
      },
      [record, page] as const,
    );
  }

  async found(page: number, find: () => Promise<Box | null>): Promise<Box> {
    let box: Box | null = null;
    await until(`what the trial looks for on page ${page}`, async () => {
      box = await find();
      return box !== null;
    });
    return box as unknown as Box;
  }

  async reveal(page: number, find: () => Promise<Box | null>): Promise<Box> {
    for (let tries = 0; ; tries += 1) {
      const box = await this.found(page, find);
      const isThere = await this.tab.evaluate(([x, y, X, Y]) => {
        const pages = document.querySelector<HTMLElement>(".pages");
        const edge = pages?.getBoundingClientRect();
        if (pages === null || edge === undefined) {
          return false;
        }
        const [a, b] = [(x + X) / 2, (y + Y) / 2];
        const isInside =
          x > edge.left + 20 && X < edge.right - 20 && y > edge.top + 20 && Y < edge.bottom - 60;
        if (!isInside) {
          pages.scrollBy(a - (edge.left + edge.right) / 2, b - (edge.top + edge.bottom) / 2);
        }
        return isInside;
      }, box);
      if (isThere || tries > 6) {
        return box;
      }
      await sleep(80);
    }
  }

  async drag(points: readonly (readonly [number, number])[]): Promise<void> {
    const [[x, y] = [0, 0], ...more] = points;
    await this.tab.mouse.move(x, y);
    await this.tab.mouse.down();
    for (const [a, b] of more) {
      await this.tab.mouse.move(a, b, { steps: 6 });
    }
    await this.tab.mouse.up();
  }

  async pick(name: string): Promise<void> {
    await this.tab
      .getByRole("toolbar", { name: "Tools" })
      .getByRole("button", { name, exact: true })
      .click();
  }

  picture(name: string): Promise<void> {
    return this.trial.picture(this.tab, name);
  }

  setOffline(isOffline: boolean): Promise<void> {
    return this.context.setOffline(isOffline);
  }

  memory(): number {
    const all = (pid: number): number[] => [pid, ...childrenOf(pid).flatMap(all)];
    const pids = this.processes().flatMap(all);
    const own = pids.map((pid) => {
      const said = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      return Number(/^Pss:\s+(\d+)/m.exec(said)?.[1] ?? 0);
    });
    return Math.round(own.reduce((sum, n) => sum + n, 0) / 1024);
  }
}

const letterPage: Shape = { view: [0, 0, 612, 792], turn: 0, unit: 1 };
const cropped = [50, 80, 650, 830] as const;
const shapes: Record<PaperKind, Shape> = {
  columns: letterPage,
  vertical: letterPage,
  "right to left": letterPage,
  rotated: { view: cropped, turn: 90, unit: 1 },
  cropped: { view: cropped, turn: 0, unit: 1.5 },
  scan: letterPage,
};
const labels: Record<PaperKind, string> = {
  columns: "i",
  vertical: "ii",
  "right to left": "1",
  rotated: "2",
  cropped: "3",
  scan: "4",
};
const words: Partial<Record<PaperKind, string>> = {
  columns: target,
  vertical: japanese.target,
  "right to left": hebrew.target,
  rotated: target,
  cropped: target,
};
const wayOf: Partial<Record<PaperKind, readonly [number, number]>> = {
  vertical: [0, 1],
  "right to left": [-1, 0],
};
const underOf: Partial<Record<PaperKind, readonly [number, number]>> = { vertical: [1, 0] };
const turnedWay = ([x, y]: readonly [number, number], turn: Turn): readonly [number, number] => {
  const [c, s] = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] }[turn] as [number, number];
  return [x * c - y * s, x * s + y * c];
};

const LIMIT = 2.2;

const middle = ([x, y, X, Y]: Box) => [(x + X) / 2, (y + Y) / 2] as const;
const types: readonly MarkType[] = ["highlight", "underline", "note", "text", "image", "ink"];
const toolNames: Record<MarkType, string> = {
  highlight: "Highlight",
  underline: "Underline",
  note: "Note",
  text: "Text",
  image: "Area",
  ink: "Draw",
};
const onText = (type: MarkType) => type === "highlight" || type === "underline";

async function make(
  device: Reader,
  attachment: RecordId,
  kind: PaperKind,
  type: MarkType,
  { scale, turn }: { scale: number; turn: Turn },
): Promise<RecordId> {
  const page = kinds.indexOf(kind);
  const before = new Set((await device.annotations(attachment)).map(({ record }) => record));
  await device.pick(toolNames[type]);
  if (onText(type)) {
    const box = await device.reveal(page, () => device.ink(page, "red"));
    const [x, y] = middle(box);
    const [a, b] = turnedWay(wayOf[kind] ?? [1, 0], turn);
    const half = (Math.abs(a) * (box[2] - box[0]) + Math.abs(b) * (box[3] - box[1])) / 2 - 2;
    await device.drag([
      [x - a * half, y - b * half],
      [x, y],
      [x + a * half, y + b * half],
    ]);
  } else if (type === "ink") {
    await device.reveal(page, () => device.ink(page, "green"));
    const matrix = matrixOf(shapes[kind], turn);
    const edge = await device.tab.evaluate((page) => {
      const { left, top } = document
        .querySelector(`.page[data-page="${page}"]`)
        ?.getBoundingClientRect() ?? { left: 0, top: 0 };
      return [left, top] as const;
    }, page);
    const shift = kind === "rotated" ? 60 : 0;
    await device.drag(
      areas.ink.map(([x, y]) => {
        const [a, b] = toScreen(matrix, [x + shift, y + shift]);
        return [edge[0] + a * scale, edge[1] + b * scale] as const;
      }),
    );
  } else {
    const ink = { image: "blue", text: "cyan", note: "magenta" } as const;
    const box = await device.reveal(page, () => device.ink(page, ink[type as "note"]));
    if (type === "note") {
      await device.tab.mouse.click(...middle(box));
    } else {
      await device.drag([
        [box[0], box[1]],
        [box[2], box[3]],
      ]);
    }
  }
  let made: RecordId | undefined;
  await until(`a stored ${type} on ${kind}`, async () => {
    made = (await device.annotations(attachment)).find(({ record }) => !before.has(record))?.record;
    return made !== undefined;
  });
  const button = device.tab
    .getByRole("toolbar", { name: "Tools" })
    .getByRole("button", { name: toolNames[type], exact: true });
  const isPressed = async () => (await button.getAttribute("aria-pressed")) === "true";
  if (type === "note" || type === "text") {
    await until(`the end of the tool ${type}`, async () => !(await isPressed()));
  } else if (await isPressed()) {
    await button.click();
  }
  if (type === "text" && made !== undefined) {
    const area = device.tab.getByLabel("Text on the page");
    await area.fill("typed");
    await area.press("Control+Enter");
  }
  return made as RecordId;
}

interface Worst {
  readonly pt: number;
  readonly at: string;
}

async function measure(
  device: Reader,
  kind: PaperKind,
  made: ReadonlyMap<MarkType, RecordId>,
  { scale, turn }: { scale: number; turn: Turn },
  note: (about: string, pt: number) => void,
): Promise<void> {
  const at = device.trial;
  const page = kinds.indexOf(kind);
  const point = scale * (96 / 72) * shapes[kind].unit;
  const say = (type: MarkType, about: string, pixels: number) =>
    note(`${type}, ${about}`, pixels / point);
  let isMoving = true;
  for (const [type, record] of made) {
    const ink = {
      highlight: "red",
      underline: "red",
      image: "blue",
      text: "cyan",
      note: "magenta",
      ink: "green",
    } as const;
    const read = async () =>
      [await device.shape(record, page), await device.ink(page, ink[type])] as const;
    let seen = await read();
    const isDrawn = async () => {
      const before = JSON.stringify(seen);
      seen = isMoving || seen.includes(null) ? await read() : seen;
      return !seen.includes(null) && JSON.stringify(seen) === before;
    };
    await at.becomes(isDrawn, (is) => is, `a ${type} on ${kind} is drawn`);
    isMoving = false;
    const [shape, truth] = seen;
    if (shape === null || truth === null) {
      throw new Error(`at ${scale}, turned by ${turn}: ${JSON.stringify(seen)}`);
    }
    if (type === "note") {
      const [a, b] = [middle(shape), middle(truth)];
      say(type, "place", Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])));
    } else if (!onText(type)) {
      say(type, "place", Math.max(...shape.map((n, side) => Math.abs(n - (truth[side] ?? 0)))));
    } else {
      const [ux] = turnedWay(wayOf[kind] ?? [1, 0], turn);
      const axis = Math.abs(ux) > 0.5 ? 0 : 1;
      const ends = [axis, axis + 2] as const;
      say(
        type,
        "along the text",
        Math.max(...ends.map((side) => Math.abs((shape[side] ?? 0) - (truth[side] ?? 0)))),
      );
      const [vx, vy] = turnedWay(underOf[kind] ?? [0, 1], turn);
      const side = vx > 0.5 ? 2 : vy > 0.5 ? 3 : vx < -0.5 ? 0 : 1;
      if (type === "underline") {
        const below =
          (vx + vy > 0 ? 1 : -1) * ((middle(shape)[side % 2] ?? 0) - (truth[side] ?? 0));
        say(type, "below the text", Math.abs(below / point - 1.8) * point);
      } else {
        const missed = Math.max(
          0,
          shape[0] - truth[0],
          shape[1] - truth[1],
          truth[2] - shape[2],
          truth[3] - shape[3],
        );
        say(type, "ink outside", missed);
      }
    }
  }
}

async function eachKind(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const attachment = await device.add("kinds");
  await device.open(attachment);
  const made = new Map<string, Map<MarkType, RecordId>>();
  const states = [
    { scale: 1, turn: 0 },
    { scale: 1.5, turn: 90 },
  ] as const;
  for (const kind of kinds) {
    for (const { scale, turn } of states) {
      const state = { scale: kind === "cropped" ? { 0: 0.75, 90: 1 }[turn] : scale, turn };
      await device.view(labels[kind], kinds.indexOf(kind), String(state.scale), state.turn);
      const own = new Map<MarkType, RecordId>();
      for (const type of types) {
        if (kind !== "scan" || !onText(type)) {
          own.set(type, await make(device, attachment, kind, type, state));
        }
      }
      made.set(`${kind}/${state.turn}`, own);
    }
  }
  const rows = new Map((await device.annotations(attachment)).map((row) => [row.record, row]));
  for (const [name, own] of made) {
    const kind = name.split("/")[0] as PaperKind;
    for (const [type, record] of own) {
      const cells = rows.get(record)?.cells;
      const text = cells?.text.text === "here" ? cells.text.value : undefined;
      const page = cells?.page.text === "here" ? cells.page.value : undefined;
      at.holds(page === labels[kind], "a mark names its page", { name, type, page });
      at.holds(text === (onText(type) ? words[kind] : null), "a mark has the text under it", {
        name,
        type,
        text,
      });
    }
  }
  await device.picture("each-kind");
  await device.closeBrowser();
  await device.launch();
  await device.loaded();
  await device.open(attachment);
  const worst = new Map<string, Worst>();
  for (const kind of kinds) {
    for (const scale of [0.5, 1, 2.5]) {
      for (const turn of [0, 90, 180, 270] as const) {
        await device.view(labels[kind], kinds.indexOf(kind), String(scale), turn);
        for (const state of states) {
          await measure(
            device,
            kind,
            made.get(`${kind}/${state.turn}`) ?? new Map(),
            { scale, turn },
            (about, pt) => {
              const name = `${kind}: ${about}`;
              if (!((worst.get(name)?.pt ?? -1) >= pt)) {
                worst.set(name, {
                  pt: Math.round(pt * 100) / 100,
                  at: `${scale * 100}% at ${turn}, made at ${state.turn}`,
                });
              }
            },
          );
        }
      }
    }
  }
  await device.view("i", 0, "5", 0);
  const big = made.get("columns/0")?.get("highlight") as RecordId;
  await device.reveal(0, () => device.shape(big, 0));
  const sharp = ".page-picture:not(.page-whole, [hidden])";
  await until("the part in the window at its full size", async () => {
    const [shape, truth] = [await device.shape(big, 0), await device.ink(0, "red", sharp)];
    const off =
      shape === null || truth === null
        ? Infinity
        : Math.max(Math.abs(shape[0] - truth[0]), Math.abs(shape[2] - truth[2])) / (5 * (96 / 72));
    if (off <= 1.2) {
      worst.set("a part at 500%: highlight, along the text", { pt: off, at: "500% at 0" });
    }
    return off <= 1.2;
  });
  for (const [about, { pt, at: where }] of worst) {
    at.holds(pt <= LIMIT, "a mark is where it was made", { about, pt, where });
  }
  numbers["the worst distance in points"] = Object.fromEntries(
    [...worst].map(([about, { pt, at }]) => [about, `${pt} (${at})`]),
  );
}

const own = (row: AnnotationRow, field: keyof AnnotationRow["cells"]) => {
  const cell = row.cells[field];
  return cell.text === "here" ? cell.value : undefined;
};
const isDeleted = ({ trashed }: AnnotationRow) => trashed.text === "here" && trashed.value === true;

const agreed = (rows: readonly AnnotationRow[]) =>
  JSON.stringify(
    rows
      .map((row) => [
        row.record,
        isDeleted(row),
        ...(["type", "color", "comment", "text", "position", "page", "order"] as const).map(
          (field) => own(row, field),
        ),
      ])
      .toSorted((one, other) => String(one[0]).localeCompare(String(other[0]))),
  );

async function highlight(device: Reader, attachment: RecordId, kind: PaperKind = "columns") {
  await device.view(labels[kind], kinds.indexOf(kind), "1", 0);
  return make(device, attachment, kind, "highlight", { scale: 1, turn: 0 });
}

const rowOf = (device: Reader, record: RecordId) => device.tab.locator(`[data-row="${record}"]`);

async function comment(device: Reader, record: RecordId, text: string): Promise<void> {
  const area = rowOf(device, record).getByRole("textbox");
  if ((await area.count()) === 0) {
    await rowOf(device, record).getByRole("button").first().click();
  }
  await area.fill(text);
  await area.press("Control+Enter");
}

async function aFinger(at: Trial): Promise<void> {
  const device = await new Reader(at, { hasTouch: true }).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  await device.open(attachment);
  await device.view("i", 0, "1", 0);
  const session = browser === "chromium" ? await tab.context().newCDPSession(tab) : null;
  if (session === null) {
    // Playwright gives Firefox no finger that moves, so its events come from the page.
    await tab.evaluate(() => {
      Element.prototype.setPointerCapture = () => {};
    });
  }
  const touch = async (points: readonly (readonly [number, number])[], hold = 0): Promise<void> => {
    const steps = points.flatMap(([X, Y], n) => {
      const [x, y] = points[n - 1] ?? [X, Y];
      return Array.from({ length: n === 0 ? 1 : 8 }, (_, step): [number, number] => [
        x + ((X - x) * (step + 1)) / (n === 0 ? 1 : 8),
        y + ((Y - y) * (step + 1)) / (n === 0 ? 1 : 8),
      ]);
    });
    const send = async (what: "Start" | "Move" | "End", [x, y]: readonly [number, number]) => {
      if (session !== null) {
        const touchPoints = what === "End" ? [] : [{ x, y }];
        await session.send("Input.dispatchTouchEvent", { type: `touch${what}`, touchPoints });
        return;
      }
      await tab.evaluate(
        ([what, x, y]) => {
          const type = { Start: "pointerdown", Move: "pointermove", End: "pointerup" }[what];
          const under = document.elementFromPoint(x, y);
          const about = { bubbles: true, cancelable: true, isPrimary: true, pointerId: 7 };
          under?.dispatchEvent(
            new PointerEvent(type, { ...about, clientX: x, clientY: y, pointerType: "touch" }),
          );
        },
        [what, x, y] as const,
      );
    };
    const [from = [0, 0] as const, ...more] = steps;
    await send("Start", from);
    await sleep(hold);
    for (const step of more) {
      await send("Move", step);
      await sleep(16);
    }
    await send("End", steps.at(-1) ?? from);
  };
  const reading = () => device.annotations(attachment);
  const red = await device.reveal(0, () => device.ink(0, "red"));
  const y = middle(red)[1];

  await device.pick("Highlight");
  await touch([
    [red[0] + 2, y],
    [red[2] - 2, y],
  ]);
  await until("a highlight by finger", async () => (await reading()).length === 1);
  at.holds(
    own((await reading())[0] as AnnotationRow, "text") === target,
    "a finger marks the text",
  );
  await device.pick("Highlight");

  await device.pick("Draw");
  await touch([
    [red[0], y + 40],
    [red[0] + 60, y + 70],
    [red[0] + 120, y + 40],
  ]);
  await until("a drawing by finger", async () => (await reading()).length === 2);
  await device.pick("Draw");

  await device.pick("Note");
  await tab.touchscreen.tap(red[0], y + 100);
  await until("a note by finger", async () => (await reading()).length === 3);

  const top = () => tab.evaluate(() => document.querySelector(".pages")?.scrollTop ?? 0);
  if (session !== null) {
    const before = await top();
    await touch([
      [red[0], y + 60],
      [red[0], y - 140],
    ]);
    await at.becomes(top, (now) => now > before + 100, "a finger scrolls the page");
    at.holds((await reading()).length === 3, "a finger that scrolls marks nothing");
    await until("a page that stands still", async () => {
      const place = await top();
      await sleep(500);
      return place === (await top());
    });
  }
  const again = await device.reveal(0, () => device.ink(0, "red"));
  await touch([[again[0] + 12, middle(again)[1]]], 800);
  const bar = tab.getByRole("toolbar", { name: "The selected text" });
  await bar.waitFor();
  await bar.getByRole("button", { name: "Underline" }).click();
  await until("an underlined word", async () => (await reading()).length === 4);
  const word = (await reading()).find((row) => own(row, "type") === "underline");
  at.holds(
    word !== undefined && own(word, "text") === "TARGET",
    "a finger that stays takes a word",
    word,
  );
}

async function keysInOrder(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  await device.use("hold", "the file");
  await device.use("hold", "the rights");
  await device.ask(attachment);
  await tab.getByText("Opening the file").waitFor();
  await tab.keyboard.press("+");
  await tab.keyboard.press("+");
  await tab.keyboard.press("h");
  await device.use("release", "the file");
  await until("the focus on the pages", () =>
    tab.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Pages"),
  );
  await tab.keyboard.press("0");
  await tab.keyboard.press("c");
  await device.use("release", "the rights");
  const tool = tab.getByRole("button", { name: "Highlight", exact: true });
  await at.becomesEqual(() => tool.getAttribute("aria-pressed"), "true", "the last early key");
  const cursor = tab.getByRole("button", { name: "Text cursor for the keyboard" });
  const found = {
    zoom: await tab.getByLabel("Zoom", { exact: true }).inputValue(),
    cursor: await cursor.getAttribute("aria-pressed"),
  };
  at.equal(found, { zoom: "width", cursor: "true" }, "the keys are done once, in their order");
}

async function theKeyboard(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  await device.open(attachment);
  const copied = await device.copies();
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      await tab.keyboard.press(key);
      await sleep(40);
    }
  };
  const page = () => device.page();
  const reading = () => device.annotations(attachment);
  const ready = (n: number) =>
    until(`page ${n} with its text`, () =>
      tab.evaluate(
        (n) => document.querySelector(`.page[data-page="${n}"] p.only-read`) !== null,
        n,
      ),
    );

  await ready(0);
  await press("End");
  await until("the last page", async () => (await page()) === "4");
  await press("Home");
  await until("the first page", async () => (await page()) === "i");
  const drawn = () =>
    tab.evaluate(
      () => document.querySelector<HTMLElement>(`.page[data-page="0"]`)?.dataset["drawn"],
    );
  await until("the first page drawn", async () => (await drawn()) !== undefined);
  const before = Number((await drawn())?.split("/")[0]);
  await press("+", "r");
  await until("a larger page, turned", async () => {
    const [scale, turn] = (await drawn())?.split("/") ?? [];
    return Number(scale) > before && turn === "90";
  });
  await press("r", "r", "r", "0");

  await press("Control+f");
  await until("the cursor in the search", () =>
    tab.evaluate(() => document.activeElement?.matches("input[type=search]") === true),
  );
  await tab.keyboard.type("target words");
  await tab.getByText(/^1 of 3$/).waitFor();
  await press("Enter");
  await tab.getByText(/^2 of 3$/).waitFor();
  await until("the page of the second match", async () => (await page()) === "2");
  await press("Shift+Enter");
  await until("the page of the first match", async () => (await page()) === "i");
  await device.picture("search");
  const copies = (what: string, wanted: string) =>
    until(what, async () => {
      await press("Control+c");
      return (await copied()) === wanted;
    });
  await press("Escape");
  await copies("a copied match", target);
  await press(
    "Shift+ArrowRight",
    "Shift+ArrowRight",
    "Shift+ArrowRight",
    "Shift+ArrowRight",
    "Shift+ArrowRight",
  );
  await copies("a longer copy", `${target} stay`);
  await press("h");
  await until("a highlight by key", async () => (await reading()).length === 1);
  at.holds(
    own((await reading())[0] as AnnotationRow, "text") === `${target} stay`,
    "a key marks the selection",
  );

  await press("Escape", "Home", "c", "ArrowRight", "Control+Shift+ArrowRight");
  await copies("a word by the cursor", "paper");
  await press("u");
  await until("an underline by key", async () => (await reading()).length === 2);
  const line = (await reading()).find((row) => own(row, "type") === "underline");
  at.holds(line !== undefined && own(line, "text") === "paper", "the cursor selects a word", line);
  await press("Escape", "c", "n", "Enter");
  await until("a note by key", async () => (await reading()).length === 3);
  await until("the cursor in the text of the note", () =>
    tab.evaluate(() => document.activeElement?.matches(".mark-editor textarea") === true),
  );
  await tab.keyboard.type("Written by hand");
  await press("Escape");
  const note = async () =>
    (await reading()).find((row) => own(row, "type") === "note") as AnnotationRow;
  await until(
    "the text of the note",
    async () => own(await note(), "comment") === "Written by hand",
  );
  const place = own(await note(), "position");
  await tab.locator(".pages").press("ArrowRight");
  await until("a note that moved", async () => own(await note(), "position") !== place);
  const x = async () => JSON.parse(own(await note(), "position") as string).point[0] as number;
  const from = await x();
  for (let times = 0; times < 5; times += 1) {
    await tab.locator(".pages").press("ArrowRight");
  }
  for (let times = 0; times < 5; times += 1) {
    await tab.keyboard.down("ArrowRight");
  }
  await tab.keyboard.up("ArrowRight");
  await until("ten steps to the right", async () => Math.abs((await x()) - from - 75) < 0.01);
  at.holds((await device.use("kept")).length === 0, "no step is refused", await device.use("kept"));
  await press("Delete");
  await until("a deleted note", async () => isDeleted(await note()));
  await tab.getByText("In the trash, 1").click();
  await rowOf(device, (await note()).record)
    .getByRole("button", { name: "Restore" })
    .click();
  await until("a note that is back", async () => !isDeleted(await note()));
  at.holds(own(await note(), "comment") === "Written by hand", "a deletion keeps the text");

  const swatches = rowOf(device, (await note()).record);
  await swatches.getByRole("button", { name: "Red" }).click();
  await swatches.getByRole("button", { name: "Green" }).click();
  await until("the last colour", async () => own(await note(), "color") === "#30a46c");
  await tab.locator(".pages").press("Escape");
  await press("a", "Enter");
  const area = async () => (await reading()).find((row) => own(row, "type") === "image");
  await until("an area by key", async () => (await area()) !== undefined);
  const wide = async () =>
    JSON.parse(own((await area()) as AnnotationRow, "position") as string).box[2] as number;
  const width = await wide();
  await press("Escape");
  await rowOf(device, ((await area()) as AnnotationRow).record)
    .getByRole("button")
    .first()
    .click();
  await tab.locator(".pages").press("Shift+ArrowRight");
  await until("a wider area", async () => Math.abs((await wide()) - width - 7.5) < 0.01);
  at.holds((await device.use("kept")).length === 0, "nothing is refused", await device.use("kept"));

  await tab.getByRole("button", { name: "Contents and pages" }).click();
  await tab.getByRole("button", { name: "The scan" }).click();
  await until("the page of a heading", async () => (await page()) === "4");
  await device.picture("contents");
  await tab.getByRole("button", { name: "Pages", exact: true }).click();
  await until("the pages in small", () =>
    tab.evaluate(() =>
      [...document.querySelectorAll<HTMLCanvasElement>(".thumbs canvas")].some(
        ({ width }) => width > 0 && width < 300,
      ),
    ),
  );
  await device.picture("pages-in-small");
}

const selected = (device: Reader) => device.tab.getByRole("toolbar", { name: "The selected text" });
async function clickText(device: Reader, times: number): Promise<void> {
  const red = await device.reveal(0, () => device.ink(0, "red"));
  await device.tab.mouse.click(red[0] + 12, middle(red)[1], { clickCount: times });
}

async function theMouse(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  await device.open(attachment);
  const copied = await device.copies();
  const shows = (label: string) =>
    until(`page ${label}`, async () => (await device.page()) === label);

  await device.view("4", 5, "1", 0);
  const area = await make(device, attachment, "scan", "image", { scale: 1, turn: 0 });
  const first = await highlight(device, attachment);
  await until("the list in the order of the document", async () => {
    const rows = await tab.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".reader-list li")].map(
        ({ dataset }) => dataset["row"],
      ),
    );
    return rows.join() === [first, area].join();
  });
  await rowOf(device, area).getByRole("button").first().click();
  await shows("4");
  const box = async (): Promise<number[]> => {
    const rows = await device.annotations(attachment);
    const row = rows.find(({ record }) => record === area) as AnnotationRow;
    return JSON.parse(own(row, "position") as string).box;
  };
  const isOff = (now: readonly number[], before: readonly number[], by: readonly number[]) =>
    now.some((n, side) => Math.abs(n - (before[side] ?? 0) - (by[side] ?? 0)) > 0.01);
  const made = await box();
  const [x, y] = middle(await device.reveal(5, () => device.shape(area, 5)));
  await device.drag([
    [x, y],
    [x + 40, y + 20],
  ]);
  await until("an area that moved", async () => !isOff(await box(), made, [30, -15]));
  const moved = await box();
  const [a, b] = await tab.evaluate(() => {
    const { left, top, width, height } =
      document.querySelector("[data-handle]")?.getBoundingClientRect() ?? new DOMRect();
    return [left + width / 2, top + height / 2] as const;
  });
  await device.drag([
    [a, b],
    [a + 40, b + 20],
  ]);
  await until("a larger area", async () => !isOff(await box(), moved, [0, -15, 30, 0, 0, 15]));

  await tab.locator(".pages").press("Escape");
  await device.view("i", 0, "1", 0);
  const shapeOfSelection = () =>
    tab.evaluate(() =>
      [...document.querySelectorAll(".selected polygon")]
        .map((part) => part.getAttribute("points"))
        .join(),
    );
  const copies = async (what: string, times: number, wanted: string) => {
    const before = await shapeOfSelection();
    await clickText(device, times);
    await until(`another selection: ${what}`, async () => {
      return !["", before].includes(await shapeOfSelection());
    });
    await selected(device).getByRole("button", { name: "Copy" }).click();
    await until(what, async () => (await copied()) === wanted);
  };
  await copies("a word by two clicks", 2, "TARGET");
  await copies("a line by three clicks", 3, `so that the ${target} stay here`);
  await tab.locator(".page button.page-link").first().click();
  await shows("4");
  await tab.getByRole("button", { name: "Contents and pages" }).click();
  await tab.getByRole("button", { name: "Pages", exact: true }).click();
  await tab.locator(".thumbs").getByRole("button", { name: "1", exact: true }).click();
  await shows("1");
  await device.leave();

  const many = await device.add("rows");
  await device.open(many);
  await device.view("1", 0, "page", 0);
  await device.pick("Highlight");
  const sheet = await device.sheet(0);
  const point = (sheet[2] - sheet[0]) / 612;
  await device.drag(
    [755, 400, 40].map((up) => [sheet[0] + 76 * point, sheet[1] + (792 - up) * point] as const),
  );
  await tab.getByText("This is too long for one annotation. Mark a shorter part.").waitFor();
  at.holds((await device.annotations(many)).length === 0, "a mark that is too long is not stored");
}

async function whatADragTakes(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("review");
  const older = await device.use("newRecord");
  const stored = {
    type: "highlight",
    color: "#f5c400",
    page: "1",
    order: "000000|000012|000324",
    text: "picture",
    position: JSON.stringify({
      v: 1,
      file: await device.use("digest", attachment),
      parts: [{ page: 0, boxes: [[123.7, 537.9, 30, 0, 0, 11.2]] }],
    }),
  };
  await device.use("edit", [
    { type: "annotation.create", annotation: older, parent: attachment, values: stored },
  ]);
  await device.open(attachment);
  const copied = await device.copies();
  const pages = tab.locator(".pages");
  const reading = () => device.annotations(attachment);
  const rowOfOlder = async () => agreed((await reading()).filter(({ record }) => record === older));
  type Place = readonly [x: number, y: number];
  const on = async (page: number) => {
    const [left, top, right] = await device.sheet(page);
    const point = (right - left) / 612;
    return ([x, y]: Place) => [left + x * point, top + (792 - y) * point] as const;
  };
  const swipe = async (from: Place, to: Place) => {
    await tab.mouse.move(...from);
    await tab.mouse.down();
    await tab.mouse.move(...to, { steps: 1 });
    await tab.mouse.up();
  };
  const nothing = async (about: string) => {
    await tab.evaluate(() => {
      delete (window as { copied?: string }).copied;
    });
    await sleep(400);
    await pages.press("Control+c");
    await sleep(100);
    at.equal(
      [
        await tab.locator(".selected polygon").count(),
        await selected(device).count(),
        await copied(),
      ],
      [0, 0, null],
      about,
    );
  };
  const copies = async (wanted: string, about: string) => {
    await tab.evaluate(() => {
      delete (window as { copied?: string }).copied;
    });
    await at.becomesEqual(
      async () => {
        await pages.press("Control+c");
        return copied();
      },
      wanted,
      about,
    );
    await pages.press("Escape");
  };
  const inside: readonly Place[] = [
    [85, 575],
    [270, 575],
    [270, 615],
    [85, 615],
  ];
  const margin: Place = [40, 543];
  const deep: Place = [150, 640];
  const after: Place = [250, 544];

  await device.view("1", 0, "1", 0);
  const place = await on(0);
  const before = await rowOfOlder();
  const mark = await device.found(0, () => device.shape(older, 0));
  await device.drag([place([102, 579]), place([257, 681])]);
  await nothing("a drag over a picture selects nothing");
  await device.drag(inside.map(place));
  await nothing("a drag round a picture selects nothing");
  await swipe(place(margin), place(after));
  await copies(review.caption, "a quick drag from the margin takes the line beside it");
  await device.drag([place(margin), place(deep)]);
  await nothing("a drag from the margin into the picture selects nothing");
  await device.drag([place([123.7, 640]), place([123.7, 544]), place(after)]);
  await copies(
    review.caption.slice(12),
    "a drag out of the picture begins where it first comes on text",
  );

  await device.view("1", 0, "2", 0);
  const large = await on(0);
  await tab.mouse.click(...large([242, 543.5]), { clickCount: 3 });
  await copies(review.caption, "three clicks on the last letter of a line take that line");
  await device.view("1", 0, "1", 0);

  await pages.press("c");
  await tab.mouse.click(...place([73, 543]));
  await tab.mouse.click(...place([20, 515]));
  await pages.press("Shift+ArrowRight");
  await pages.press("Shift+ArrowRight");
  await copies("of", "a click in the margin puts the text cursor before the line beside it");
  await pages.press("c");

  const hits = () => tab.locator(".hit polygon").count();
  await pages.press("Control+f");
  await tab.keyboard.type("this sheet The review");
  await tab.getByText(/^1 of 1$/).waitFor();
  await at.becomes(hits, (count) => count > 0, "a counted match has its place on the page");
  await tab.keyboard.press("Escape");
  await copies(
    "this sheet The review",
    "a match over the end of the columns is what the search counted",
  );
  await pages.press("Control+f");
  await tab.keyboard.type("this sheet Printed");
  await tab.getByText("Nothing found").waitFor();
  at.equal(await hits(), 0, "a phrase that the search does not count has no place on the page");
  await tab.keyboard.press("Escape");

  await device.view("1", 0, "0.5", 0);
  await pages.press("-");
  await pages.press("-");
  await until("a page at a third of its size", () =>
    tab.evaluate(
      () =>
        document
          .querySelector<HTMLElement>('.page[data-page="0"]')
          ?.dataset["drawn"]?.startsWith("0.3472") === true,
    ),
  );
  const small = await on(0);
  await device.pick("Highlight");
  await device.drag(inside.map(small));
  await sleep(500);
  at.equal(
    (await reading()).map(({ record }) => record),
    [older],
    "a drag round a small picture marks nothing",
  );
  await device.view("1", 0, "1", 0);
  await device.drag([place([73, 640]), place([73, 544]), place(after)]);
  const fresh = async (known: readonly RecordId[]) =>
    (await reading()).find(({ record }) => !known.includes(record));
  await until(
    "a highlight that began on a picture",
    async () => (await fresh([older])) !== undefined,
  );
  await device.pick("Highlight");
  const begun = (await fresh([older])) as AnnotationRow;
  type Parts = { page: number; boxes: number[][] }[];
  const partsOf = (row: AnnotationRow) =>
    (JSON.parse(own(row, "position") as string) as { parts: Parts }).parts.map(
      ({ page, boxes }) => [page, boxes.map((box) => box.map(Math.round))] as const,
    );
  at.equal(
    [own(begun, "text"), partsOf(begun), (own(begun, "order") as string).slice(0, 14)],
    [review.caption, [[0, [[72, 538, 171, 0, 0, 11]]]], "000000|000000|"],
    "a highlight that began on a picture is the text that the drag touched, counted from its first letter",
  );
  await at.becomesEqual(
    () =>
      tab.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".reader-list li")].map(
          ({ dataset }) => dataset["row"],
        ),
      ),
    [begun.record, older],
    "a mark of the older client stands in the list after a new one that begins before it",
  );
  at.equal(
    [await rowOfOlder(), await device.found(0, () => device.shape(older, 0))],
    [before, mark],
    "a mark of the older client keeps what is stored and where it is drawn",
  );

  const reds = async () =>
    [
      await device.found(0, () => device.ink(0, "red")),
      await device.found(1, () => device.ink(1, "red")),
    ] as const;
  await device.reveal(0, () => device.ink(0, "red"));
  const [above, below] = await reds();
  await pages.evaluate(
    (element, middle) => {
      const { top, height } = element.getBoundingClientRect();
      element.scrollBy(0, middle - (top + height / 2));
    },
    (above[1] + below[3]) / 2,
  );
  await sleep(300);
  const [from, to] = await reds();
  const [first, second] = [await on(0), await on(1)];
  const { last, first: begins, feet, heads } = review;
  await pages.press("Escape");
  await swipe(first([150, 20]), second([250, 780]));
  await nothing("a drag over a page break that touches no text selects nothing");
  await swipe(first([330, 85]), [to[2] - 2, (to[1] + to[3]) / 2]);
  const rest = ` ${begins[0]}${begins[1]}`;
  await at.becomes(
    async () => {
      await pages.press("Control+c");
      return (await copied()) ?? "";
    },
    (text) => text.endsWith(rest) && text !== rest && feet[0].endsWith(text.slice(0, -rest.length)),
    "a quick drag from white over a page break begins at the foot that it crosses",
  );
  await pages.press("Escape");
  await tab.mouse.click(from[0] + 12, (from[1] + from[3]) / 2, { clickCount: 2 });
  await selected(device).getByRole("button", { name: "Highlight" }).click();
  await until(
    "a highlight of a word",
    async () => (await fresh([older, begun.record])) !== undefined,
  );
  const word = (await fresh([older, begun.record])) as AnnotationRow;
  const known = [older, begun.record, word.record];
  await device.drag([
    [from[0] + 2, (from[1] + from[3]) / 2],
    [to[2] - 2, (to[1] + to[3]) / 2],
  ]);
  await selected(device).getByRole("button", { name: "Highlight" }).click();
  await until("a highlight over two pages", async () => (await fresh(known)) !== undefined);
  const made = (await fresh(known)) as AnnotationRow;
  at.equal(
    [own(word, "text"), own(made, "text")],
    ["LAST", `${last[1]}${last[2]} ${heads[0]} ${feet[0]} ${begins[0]}${begins[1]}`],
    "a highlight over two pages has what the file has between its ends",
  );
  const lines = partsOf(made).map(
    ([page, boxes]) => [page, boxes.map(([x = 0, y = 0]) => [x > 320 ? "right" : x, y])] as const,
  );
  at.equal(
    lines,
    [
      [
        0,
        [
          ["right", 110],
          [72, 750],
          [250, 46],
        ],
      ],
      [1, [[72, 698]]],
    ],
    "a highlight over two pages has one box for each line between its ends",
  );
  const listed = `000000|${String(review.lastAt).padStart(6, "0")}|`;
  at.equal(
    [own(made, "page"), ...[word, made].map((row) => (own(row, "order") as string).slice(0, 14))],
    ["1", listed, listed],
    "a highlight is listed at the place that its first letter has in the file",
  );
  await device.picture("drag-over-two-pages");
  await pages.press("Escape");
  await device.view("1", 0, "2", 0);
  const near = await on(0);
  await device.drag([near([121.5, 542]), near([152, 542])]);
  await selected(device).getByRole("button", { name: "Highlight" }).click();
  const marked = [...known, made.record];
  await until("a highlight from a blank", async () => (await fresh(marked)) !== undefined);
  const blank = (await fresh(marked)) as AnnotationRow;
  at.equal(
    [own(blank, "text"), (own(blank, "order") as string).slice(0, 14)],
    ["picture", "000000|000012|"],
    "a highlight that begins on a blank is counted from its first letter",
  );
  await device.leave();

  await device.open(await device.add("masks"));
  await tab.getByLabel("Page number").fill("2");
  await tab.getByLabel("Page number").press("Enter");
  await tab.getByText("This page cannot be drawn.").waitFor();
  const [left, top] = await device.sheet(1);
  await device.drag([
    [left + 100, top + 100],
    [left + 200, top + 160],
  ]);
  await at.becomesEqual(
    () => tab.getByText("The text of this page could not be read").count(),
    1,
    "a drag on a page whose text cannot be read says so",
  );
}

async function whereTheKeysGo(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const pages = tab.locator(".pages");
  const top = () => tab.evaluate(() => document.querySelector(".pages")?.scrollTop ?? 0);
  const focused = () => tab.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  const under = async (page: number) => {
    const edge = await pages.evaluate((element) => element.getBoundingClientRect().top);
    return Math.round((await device.sheet(page))[1] - edge);
  };

  const twice = await device.add("twice");
  await device.open(twice);
  await tab.getByLabel("Zoom", { exact: true }).selectOption("1");
  await pages.evaluate((element) => element.scrollTo(0, 2600));
  await until("a place inside the third page", async () => (await under(2)) < -300);
  at.equal(await device.page(), "1", "the third page has the label of the first");
  await tab.getByLabel("Page number").focus();
  await tab.keyboard.press("Enter");
  await at.becomesEqual(
    () => under(2),
    0,
    "Enter in the number that is shown leads to the top of the page that is shown",
  );
  await tab.getByLabel("Page number").fill("2");
  await tab.keyboard.press("Enter");
  await at.becomesEqual(() => under(1), 0, "a typed label leads to the first page that has it");
  await device.leave();

  const attachment = await device.add("review");
  await device.open(attachment);
  await device.view("2", 1, "1", 0);
  const start = await top();
  await pages.evaluate((element) => element.scrollBy(0, 150));
  await until("a place inside the second page", async () => (await top()) > start + 100);
  at.equal(await device.page(), "2", "the place is inside the second page");
  await pages.focus();
  await tab.getByLabel("Page number").click();
  await tab.keyboard.type("2");
  await tab.keyboard.press("Enter");
  await at.becomesEqual(top, start, "the number of the page that is shown leads to its top");

  const red = await device.reveal(1, () => device.ink(1, "red"));
  await tab.mouse.click(red[0] + 12, (red[1] + red[3]) / 2, { clickCount: 2 });
  await selected(device).getByRole("button", { name: "Highlight" }).click();
  let made: RecordId | undefined;
  await until("a highlight by the button of the selection", async () => {
    made = (await device.annotations(attachment))[0]?.record;
    return made !== undefined;
  });
  await at.becomesEqual(focused, "Pages", "after a highlight the keys go to the pages");
  await rowOf(device, made as RecordId)
    .getByRole("textbox")
    .click();
  await tab.keyboard.type("A word");
  await tab.keyboard.press("Escape");
  await at.becomesEqual(focused, "Pages", "after Escape in a comment the keys go to the pages");
  await at.becomesEqual(
    async () => own((await device.annotations(attachment))[0] as AnnotationRow, "comment"),
    "A word",
    "Escape keeps the comment",
  );
}

async function aComment(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  await device.open(attachment);
  const long = await highlight(device, attachment);
  const typed = await highlight(device, attachment, "vertical");
  const field = (record: RecordId) => rowOf(device, record).getByRole("textbox");
  const commentOf = async (record: RecordId) => {
    const row = (await device.annotations(attachment)).find((one) => one.record === record);
    return row && own(row, "comment");
  };
  const warns = () =>
    device.tab.evaluate(
      () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    );

  await rowOf(device, long).getByRole("button").first().click();
  const text = `The start of a long comment. ${"word ".repeat(14_000)}`;
  await field(long).fill(text);
  await rowOf(device, typed).getByRole("button").first().hover();
  await tab.mouse.down();
  await sleep(1_500);
  await tab.mouse.up();
  await until("the other annotation", async () => (await field(typed).count()) === 1);
  await rowOf(device, long)
    .getByText(/^This is too long\. The server does not take it\. The text is still in the field/)
    .waitFor();
  await device.picture("a-text-that-is-not-saved");
  await rowOf(device, long).getByRole("button").first().click();
  await at.becomesEqual(
    () => field(long).inputValue(),
    text,
    "a text that was not saved is still there",
  );
  device.agrees = false;
  await device.tryToLeave();
  await until("a question before the text is lost", () => device.dialogs.length === 1);
  await sleep(300);
  at.holds((await field(long).inputValue()) === text, "the reader stays open with the text");
  await field(long).fill("A short one");
  await until("the short text", async () => (await commentOf(long)) === "A short one");
  await at.becomesEqual(
    () => tab.getByText(/^This is too long\. The server/).count(),
    0,
    "a text that is saved needs no notice",
  );

  await rowOf(device, typed).getByRole("button").first().click();
  await field(typed).click();
  const thought = "A thought that takes a while, because its writer looks for each word of it.";
  let warned = false;
  for (const letter of thought) {
    await tab.keyboard.type(letter);
    warned ||= await warns();
    await sleep(letter === " " ? 250 : 20);
    if (letter === ",") {
      await sleep(1_500);
    }
  }
  at.holds(warned, "a tab with a text that is not saved asks before it closes");
  await until(
    "the text without a key or a click",
    async () => (await commentOf(typed)) === thought,
  );
  at.holds((await field(typed).inputValue()) === thought, "saving does not disturb the writer");
  await until("a tab that may close", async () => !(await warns()));
  device.killBrowser();
  await device.launch();
  await device.loaded();
  await device.open(attachment);
  await rowOf(device, typed).getByText(thought).waitFor();
  await device.tab.evaluate(() => {
    const set = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, ms = 0) =>
      ms === 1_000 ? 0 : set(run, ms)) as typeof window.setTimeout;
  });
  await rowOf(device, typed).getByRole("button").first().click();
  await field(typed).fill("Written, and the field left");
  await sleep(300);
  at.holds((await commentOf(typed)) === thought, "the clock of the field stands still");
  await field(typed).press("Escape");
  await until(
    "the text of a field that was left",
    async () => (await commentOf(typed)) === "Written, and the field left",
  );
  await field(typed).fill("Written, and the tab hidden");
  await device.tab.evaluate(() => {
    const show = (state: string) => {
      const get = () => state;
      Object.defineProperty(document, "visibilityState", { get, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    show("hidden");
    show("visible");
  });
  await until(
    "the text of a tab that was hidden",
    async () => (await commentOf(typed)) === "Written, and the tab hidden",
  );
  let isStored = false;
  for (let n = 0; n < 40 && !isStored; n += 1) {
    await field(typed).press("a");
    await sleep(200);
    isStored = (await commentOf(typed)) !== "Written, and the tab hidden";
  }
  at.holds(isStored, "a comment is stored while its writer does not rest");
  await device.leave();
  at.holds(device.dialogs.length === 1, "a reader with nothing to lose closes", device.dialogs);

  await device.open(attachment);
  await rowOf(device, typed).getByRole("button").first().click();
  const stored = await field(typed).inputValue();
  await field(typed).fill(text);
  device.agrees = true;
  await device.leave();
  at.holds(device.dialogs.length === 2, "a question comes before the text is given up");
  at.holds(!(await warns()), "a text that was given up does not hold the tab");
  await device.open(attachment);
  await rowOf(device, typed).getByRole("button").first().click();
  await at.becomesEqual(
    () => field(typed).inputValue(),
    stored,
    "a text that was given up does not come back",
  );
}

async function twoDevices(at: Trial): Promise<void> {
  const one = await new Reader(at).start(at.user);
  const attachment = await one.add("kinds");
  const two = await new Reader(at).start(at.user);
  await one.open(attachment);
  await two.open(attachment);
  const both = [one, two];
  const same = (many: number, what: string) =>
    until(
      what,
      async () => {
        const [a = [], b = []] = await Promise.all(
          both.map((device) => device.annotations(attachment)),
        );
        return (
          a.length === many &&
          agreed(a) === agreed(b) &&
          ![...a, ...b].some(({ waiting }) => waiting)
        );
      },
      "sync",
    );

  const [first, second] = await Promise.all([
    highlight(one, attachment, "columns"),
    highlight(two, attachment, "vertical"),
  ]);
  await same(2, "two marks that were made at once");
  await comment(one, first, "One wrote this");
  await same(2, "a comment on both devices");
  await rowOf(two, first).getByText("One wrote this").waitFor({ timeout: limits.sync });

  await one.setOffline(true);
  await two.setOffline(true);
  await Promise.all([highlight(one, attachment, "rotated"), highlight(two, attachment, "cropped")]);
  await comment(one, first, "One, offline");
  await comment(two, first, "Two, offline");
  await rowOf(one, second).getByRole("button").first().click();
  await rowOf(one, second).getByRole("button", { name: "Move to the trash" }).click();
  await comment(two, second, "Two wrote this under a mark that One deletes");
  await one.setOffline(false);
  await until(
    "the work of the first device at the server",
    async () => !(await one.annotations(attachment)).some(({ waiting }) => waiting),
  );
  await two.setOffline(false);
  await same(4, "the same marks on both devices after both were offline");

  const rows = new Map((await two.annotations(attachment)).map((row) => [row.record, row]));
  const [a, b] = [rows.get(first), rows.get(second)] as [AnnotationRow, AnnotationRow];
  at.holds(own(a, "comment") === "One, offline", "the first change counts", own(a, "comment"));
  await two.tab
    .getByText("The server did not take your change of the comment:")
    .waitFor({ timeout: limits.sync });
  await rowOf(two, first).getByText("Two, offline").waitFor({ timeout: limits.sync });
  at.holds((await two.use("kept")).length === 1, "one change is kept", await two.use("kept"));
  at.holds(
    (await one.use("kept")).length === 0,
    "the first device keeps nothing",
    await one.use("kept"),
  );
  at.holds(
    isDeleted(b) && own(b, "comment") === "Two wrote this under a mark that One deletes",
    "a change of a deleted mark is not lost",
    b,
  );
  await two.picture("a-refused-change");
  await one.tab.getByText("In the trash, 1").click();
  await one.tab.getByText("Two wrote this under a mark that One deletes").waitFor();
  await one.picture("a-deleted-mark");
  await rowOf(one, second).getByRole("button", { name: "Delete for good" }).click();
  await same(3, "a mark that is gone for good");

  await two.setOffline(true);
  await comment(two, first, "Two wrote this under a mark that is gone");
  await until("the comment without a connection", async () =>
    (await two.annotations(attachment)).some(
      (row) => own(row, "comment") === "Two wrote this under a mark that is gone",
    ),
  );
  await rowOf(one, first).getByRole("button").first().click();
  await rowOf(one, first).getByRole("button", { name: "Move to the trash" }).click();
  await one.tab.getByText("In the trash, 1").click();
  await rowOf(one, first).getByRole("button", { name: "Delete for good" }).click();
  await until("the deletion at the server", async () => {
    const { waiting } = await one.use("state");
    return waiting === 0 && (await one.annotations(attachment)).length === 2;
  });
  await two.setOffline(false);
  await same(2, "another mark that is gone for good");
  const isNamed = async () => {
    await two.tab
      .getByText(/^An annotation of this library was deleted for good before the server had your/)
      .first()
      .waitFor({ timeout: limits.sync });
    await two.tab
      .getByText("Two wrote this under a mark that is gone")
      .waitFor({ timeout: limits.sync });
  };
  await isNamed();
  await two.picture("a-change-of-a-mark-that-is-gone");
  await two.leave();
  await two.open(attachment);
  await isNamed();
}

async function aGroup(at: Trial): Promise<void> {
  const member = `${at.user}b`;
  await server.addUser(member);
  const groups = await stage.groupsOf(at.user);
  const { groupID } = await groups("POST", "", {
    groupID: crypto.randomUUID(),
    name: "Group of the trial",
    libraryEditing: "members",
    fileEditing: "members",
  });
  const id = await server.sql(`select id from users where username = '${member}'`);
  await groups("PUT", `/${groupID}/members/${id}`, { role: "member" });

  const inGroup = async (user: string) => {
    const device = await new Reader(at).start(user);
    await device.tab.getByRole("button", { name: /^Group / }).click();
    await until("the library of the group", () => device.use("isLoaded"));
    return device;
  };
  const owner = await inGroup(at.user);
  const attachment = await owner.add("kinds");
  await owner.open(attachment);
  const theirs = await highlight(owner, attachment);
  await comment(owner, theirs, "From the owner");
  const other = await inGroup(member);
  await other.open(attachment);
  await rowOf(other, theirs).getByText("From the owner").waitFor({ timeout: limits.sync });
  await rowOf(other, theirs)
    .getByText(/^By member [0-9a-f]{6}$/)
    .waitFor();
  await rowOf(other, theirs).getByRole("button").first().click();
  await sleep(300);
  at.holds(
    (await rowOf(other, theirs).getByRole("textbox").count()) === 0,
    "nobody edits the mark of somebody else",
  );
  at.holds(
    (await rowOf(other, theirs).getByRole("button", { name: "Move to the trash" }).count()) === 0,
    "nobody deletes it either",
  );
  await other.tab.locator(".pages").press("Delete");
  const mine = await highlight(other, attachment, "vertical");
  await comment(other, mine, "From the member");
  await rowOf(owner, mine).getByText("From the member").waitFor({ timeout: limits.sync });
  at.holds(
    !isDeleted(
      (await owner.annotations(attachment)).find(
        ({ record }) => record === theirs,
      ) as AnnotationRow,
    ),
    "the key deletes nothing of others",
  );
  await other.picture("a-mark-of-somebody-else");

  const fresh = await inGroup(member);
  await fresh.open(attachment);
  await rowOf(fresh, mine).getByText("From the member").waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    () =>
      rowOf(fresh, mine)
        .getByText(/^By member [0-9a-f]{6}$/)
        .count(),
    0,
    "a new device knows the marks of its user",
  );
  await comment(fresh, mine, "From a new device");
  await rowOf(owner, mine).getByText("From a new device").waitFor({ timeout: limits.sync });

  await groups("PATCH", `/${groupID}`, { libraryEditing: "admins" });
  await other.tab
    .getByText("You may read this library and not change it")
    .waitFor({ timeout: limits.sync });
  await at.becomesEqual(
    () => other.tab.getByRole("toolbar", { name: "Tools" }).count(),
    0,
    "a reader gets no tools",
  );
  await rowOf(other, mine).getByRole("button").first().click();
  at.holds((await rowOf(other, mine).getByRole("textbox").count()) === 0, "a reader edits nothing");
  await rowOf(other, theirs).getByText("From the owner").waitFor({ timeout: limits.sync });
  await other.picture("read-only");
  const many = (await other.annotations(attachment)).length;
  await other.view("i", 0, "1", 0);
  await other.tab.locator(".pages").press("n");
  await other.tab.locator(".pages").press("Enter");
  at.holds((await other.tab.locator(".pages-tool").count()) === 0, "a key takes no tool either");
  await clickText(other, 2);
  await selected(other).getByRole("button", { name: "Copy" }).waitFor();
  at.holds(
    (await selected(other).getByRole("button").count()) === 1,
    "a selection can be copied and not marked",
  );
  await other.tab.locator(".pages").press("h");
  await sleep(1_500);
  at.holds(
    (await other.annotations(attachment)).length === many && (await other.use("kept")).length === 0,
    "no key marks the selection",
  );
}

async function aKill(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const attachment = await device.add("kinds");
  await device.open(attachment);
  await device.tab.reload();
  await device.loaded();
  at.offline();
  await device.open(attachment);
  const made = [
    await highlight(device, attachment),
    await highlight(device, attachment, "right to left"),
  ];
  await comment(device, made[1] as RecordId, "Written without a connection");
  await until("a stored comment", async () =>
    (await device.annotations(attachment)).some(
      (row) => own(row, "comment") === "Written without a connection",
    ),
  );
  const before = agreed(await device.annotations(attachment));
  device.killBrowser();
  await device.launch();
  await device.loaded();
  await device.open(attachment);
  at.holds(
    agreed(await device.annotations(attachment)) === before,
    "the marks are there after a kill",
  );
  await at.becomes(
    () => device.shape(made[0] as RecordId),
    (shape) => shape !== null,
    "a mark is on its page after a kill",
  );
  await rowOf(device, made[1] as RecordId)
    .getByText("Written without a connection")
    .waitFor();
  await device.picture("offline");
  await at.online();
  const sent = `select count(*) from cells c where field = 'comment' and value = '"Written without a connection"'`;
  await until("the marks at the server", async () => (await server.sql(sent)) === "1", "sync");
}

function watchBucket(sha256: string): {
  bytes: number;
  ranges: number;
  refuse: Set<string>;
  isDown: boolean;
  stop(): void;
} {
  const seen = { bytes: 0, ranges: 0, refuse: new Set<string>(), isDown: false, stop: () => {} };
  server.files.meet = (request, response) => {
    if (request.method !== "GET" || request.url?.includes(sha256) !== true) {
      return false;
    }
    const signature =
      new URL(request.url ?? "/", "http://bucket").searchParams.get("X-Amz-Signature") ?? "";
    if (seen.isDown) {
      request.socket.destroy();
      return true;
    }
    if (seen.refuse.has(signature) || seen.refuse.has("all so far")) {
      if (seen.refuse.delete("all so far")) {
        seen.refuse.add(signature);
      }
      response.writeHead(403, { "Access-Control-Allow-Origin": "*" }).end();
      return true;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    seen.ranges += range === null ? 0 : 1;
    seen.bytes +=
      range === null ? Number.MAX_SAFE_INTEGER : Number(range[2]) - Number(range[1]) + 1;
    return false;
  };
  seen.stop = () => {
    server.files.meet = () => false;
  };
  return seen;
}

async function aLargeFile(at: Trial): Promise<void> {
  const one = await new Reader(at).start(at.user);
  const large = { pages: 300, bytes: 40_000_000 };
  const attachment = await one.add("large", large);
  const digest = await one.use("digest", attachment);
  await one.closeBrowser();
  const two = await new Reader(at).start(at.user);
  const { tab } = two;
  const seen = watchBucket(digest);
  seen.isDown = true;
  await two.ask(attachment);
  await tab.getByText(/^The server does not send this file\./).waitFor();
  await two.picture("the-bucket-is-away-at-the-start");
  seen.isDown = false;
  await two.drawn();
  at.holds(
    seen.ranges > 0 && seen.bytes < 1_200_000,
    "the first page needs a small part of the file",
    seen,
  );
  numbers["KB for the first page of 40 MB"] = seen.bytes / 1_000;
  await tab.getByText(/^This file has 40 MB and is read from the server in parts/).waitFor();
  await two.picture("by-range");
  await two.view("200", 199, "1", 0);
  at.holds(seen.bytes < 6_000_000, "a page in the middle needs a small part too", seen);
  at.holds(
    (await two.use("isHere", attachment)) === false,
    "a file that is read by range is not stored",
  );

  seen.refuse.add("all so far");
  await two.view("100", 99, "1", 0);
  at.holds(
    seen.refuse.size === 1 && !seen.refuse.has("all so far"),
    "an address that ended is asked for again",
    [...seen.refuse],
  );

  seen.isDown = true;
  await tab.getByLabel("Page number").fill("250");
  await tab.getByLabel("Page number").press("Enter");
  await tab.getByText(/^The server does not answer/).waitFor();
  await two.picture("the-bucket-is-away");
  seen.isDown = false;
  await two.view("250", 249, "1", 0);
  await tab.getByText(/^The server does not answer/).waitFor({ state: "hidden" });

  const isLost = (is: boolean) =>
    server.sql(`update files set missing = ${is} where sha256 = '${digest}'`);
  await isLost(true);
  seen.refuse.add("all so far");
  await two.goTo("30");
  await tab.getByText(/^The rest of this file cannot be read any more/).waitFor();
  await tab.getByRole("button", { name: "Try again" }).click();
  await tab.getByText(/^The server has lost this file/).waitFor();
  await isLost(false);
  await tab.getByRole("button", { name: "Try again" }).click();
  await two.drawn();
  await two.leave();

  await two.setOffline(true);
  await two.use("open", attachment);
  await tab
    .getByText("This file is not on this device. It opens when you are connected.")
    .waitFor();
  await two.picture("not-on-this-device");
  await two.setOffline(false);
  await tab.locator(".page[data-drawn]").first().waitFor();
  await tab.getByRole("button", { name: "Keep offline" }).click();
  await until(
    "the whole file on the device",
    async () => (await two.use("isHere", attachment)) === true,
  );
  await at.becomesEqual(
    () => two.use("isPinned", attachment),
    true,
    "a file that is kept is pinned",
  );
  await tab.getByText(/is read from the server in parts/).waitFor({ state: "hidden" });
  await two.setOffline(true);
  await two.view("150", 149, "1", 0);
  await two.leave();
  seen.stop();
  await two.open(attachment);
  await two.view("299", 298, "1", 0);
  await two.setOffline(false);
}

async function anotherVersion(at: Trial): Promise<void> {
  const one = await new Reader(at).start(at.user);
  const attachment = await one.add("kinds");
  const two = await new Reader(at).start(at.user);
  await one.open(attachment);
  const made = [await highlight(one, attachment), await highlight(one, attachment, "cropped")];
  await until(
    "the marks on the other device",
    async () => (await two.annotations(attachment).catch(() => [])).length === 2,
  );
  await two.use("give", attachment, "another version");
  await one.tab
    .getByText("Another version of this file is there.")
    .waitFor({ timeout: limits.sync });
  await sleep(2_000);
  at.holds((await one.shape(made[1] as RecordId)) !== null, "the old version stays on the screen");
  const strength = (record: RecordId | undefined) =>
    one.tab.evaluate((record) => {
      const mark = document.querySelector(`[data-mark="${record}"]`);
      return mark === null ? null : Number(getComputedStyle(mark).opacity);
    }, record);
  at.holds((await strength(made[1])) === 1, "a mark of this version has its full colour");
  await one.picture("another-version");
  await one.tab.getByRole("button", { name: "Open the new version" }).click();
  await one.tab.locator(".page[data-drawn]").first().waitFor();
  await until("one page", () =>
    one.tab.evaluate(() => document.querySelectorAll(".page").length === 1),
  );
  at.holds((await one.annotations(attachment)).length === 2, "no mark is dropped");
  for (const record of made) {
    await rowOf(one, record as RecordId)
      .getByText("Made on another version of this file.")
      .waitFor();
  }
  await rowOf(one, made[1] as RecordId)
    .getByText("This file has no such page.")
    .waitFor();
  await at.becomes(
    () => one.shape(made[0] as RecordId),
    (shape) => shape !== null,
    "a mark of the old version shows on the page that is there",
  );
  await at.becomes(
    () => strength(made[0]),
    (opacity) => (opacity ?? 1) < 1,
    "a mark of another version is fainter",
  );
  await one.picture("marks-of-another-version");
}

async function aHostileFile(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const asked: string[] = [];
  tab.context().on("request", (request) => asked.push(request.url()));
  const attachment = await device.add("hostile");
  await device.open(attachment);
  await sleep(1_500);
  at.holds(
    (await device.ink(0, "blue")) === null,
    "a picture that needs too much memory is not drawn",
  );
  await at.becomes(
    () =>
      tab.evaluate(() =>
        [...document.querySelectorAll<HTMLAnchorElement>(".page a, .page button")].map((link) => [
          link.getAttribute("href"),
          link.target,
          link.rel,
        ]),
      ),
    (links) =>
      links.length === 2 &&
      links.every(
        ([href, ...rest]) =>
          /^https:/.test(href ?? "") && rest.join() === "_blank,noopener noreferrer",
      ),
    "only an address of the web is a link, and it opens in a window of its own",
  );
  at.holds(
    (await tab.evaluate(() => (window as { ran?: string[] }).ran ?? null)) === null,
    "no script of the file ran",
  );
  at.holds(
    device.dialogs.length === 0 && device.popups.length === 0,
    "the file opens no window",
    device.dialogs,
  );
  const own = [at.site.origin, at.way.origin, server.bucket];
  at.holds(
    asked.length > 0 &&
      asked.every(
        (url) => /^(blob|data):/.test(url) || own.some((origin) => url.startsWith(origin)),
      ),
    "the file fetches nothing",
    asked.filter((url) => !own.some((origin) => url.startsWith(origin))),
  );
  await device.leave();

  await device.open(await device.add("masks"));
  const inks = async () => {
    const found = [];
    for (const ink of ["blue", "cyan", "magenta"] as const) {
      const [box, edge] = [await device.ink(0, ink), await device.sheet(0)];
      const scale = (edge[2] - edge[0]) / 612;
      found.push(
        box?.map((n, side) => {
          const at = (n - (edge[side % 2] ?? 0)) / scale;
          return Math.round(side % 2 === 0 ? at : 792 - at);
        }) ?? null,
      );
    }
    return JSON.stringify(found);
  };
  await at.becomesEqual(
    inks,
    "[[100,700,200,600],[200,500,300,400],[100,300,200,200]]",
    "a picture shows through its mask",
  );
  await tab.getByLabel("Page number").fill("2");
  await tab.getByLabel("Page number").press("Enter");
  await tab.getByText("This page cannot be drawn.").waitFor();
  await device.leave();

  await device.use("open", await device.add("locked"));
  await tab.getByLabel("Password of the file").fill("lake");
  await tab.getByRole("button", { name: "Open", exact: true }).click();
  await tab.getByText("The file did not open with this password.").waitFor();
  await device.picture("a-password");
  await tab.getByLabel("Password of the file").fill("river");
  await tab.getByRole("button", { name: "Open", exact: true }).click();
  await tab.locator(".page[data-drawn]").first().waitFor();
  await device.leave();

  await device.ask(await device.add("lying"));
  await tab.getByText("This file needs too much memory.").waitFor();
  const pause = await within("the client beside a file that lies", longestPause(tab, 5_000));
  at.holds(
    pause < bounds.pause,
    "a file that lies about its pages does not hold the client",
    pause,
  );
  await device.leave();
}

const long = (text: string, times: number) => text.repeat(times);
async function hostileAnnotations(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("kinds");
  const script = `<img src="/none" onerror="(window.ran ??= []).push('a comment')"><script>(window.ran ??= []).push('a script')</script>`;
  const box = [100, 600, 200, 0, 0, 40];
  const position = (more: object) =>
    JSON.stringify({ v: 1, file: long("ab", 32), page: 0, ...more });
  const marks: Record<string, string>[] = [
    { type: "text", comment: script, position: position({ box, size: 12 }) },
    {
      type: "highlight",
      text: script,
      comment: script,
      position: position({ parts: [{ page: 0, boxes: [box] }] }),
    },
    {
      type: "ink",
      position: position({
        width: 100,
        paths: Array(40).fill(Array.from({ length: 300 }, (_, n) => (n * 37) % 600)),
      }),
    },
    { type: "ink", position: position({ width: 2, paths: [Array(20).fill(1e300)] }) },
    { type: "ink", position: position({ width: 2, paths: [Array(20).fill(1e6)] }) },
    { type: "image", position: position({ box: [-1e6, -1e6, 1e6, 0, 0, 1e6] }) },
    { type: "image", position: "{" },
    { type: "note", position: position({ page: 999_999, point: [1, 2] }) },
    { type: "note", position: position({ page: 1e9, point: [1, 2] }) },
    { type: "sticker", position: "null", comment: "A kind that nobody knows" },
    {
      type: "note",
      color: "red;background:url(https://foreign.example/)",
      position: position({ point: [300, 300] }),
    },
    {
      type: "highlight",
      position: position({ parts: Array(1_000).fill({ page: 0, boxes: [[1, 2, 3, 0, 0, 4]] }) }),
    },
    { comment: "No other field" },
    {
      type: "underline",
      order: long("9", 60_000),
      page: long("page ", 12_000),
      position: position({ parts: [{ page: 0, boxes: [box] }] }),
    },
  ];
  for (const values of marks) {
    const annotation = await device.use("newRecord");
    const answer = await device.use("edit", [
      { type: "annotation.create", annotation, parent: attachment, values },
    ]);
    at.holds(answer.saved, "a strange annotation is stored", {
      values: JSON.stringify(values).slice(0, 200),
      answer,
    });
  }
  const million = await device.use("newRecord");
  const huge = position({
    width: 2,
    paths: [Array.from({ length: 2_000_000 }, (_, n) => n % 600)],
  });
  const refused = await device.use("edit", [
    {
      type: "annotation.create",
      annotation: million,
      parent: attachment,
      values: { type: "ink", position: huge },
    },
  ]);
  at.holds(!refused.saved, "a million points are not stored", refused);
  await device.open(attachment);
  await device.view("i", 0, "1", 0);
  await at.becomesEqual(
    () => tab.locator(".reader-list li").count(),
    marks.length,
    "every annotation is in the list",
  );
  const shown = () =>
    tab.evaluate(
      () =>
        new Set(
          [...document.querySelectorAll<SVGElement>("[data-mark]")].map(
            (mark) => mark.dataset["mark"],
          ),
        ).size,
    );
  await at.becomesEqual(shown, 7, "what has a place is on the page");
  await at.becomesEqual(
    () => tab.getByText("Its place cannot be read").count(),
    6,
    "what has none says so",
  );
  at.holds(
    (await tab.evaluate(() => (window as { ran?: string[] }).ran ?? null)) === null,
    "no text ran as a script",
  );
  at.holds(
    (await tab.evaluate(() => document.querySelectorAll(".reader img, .reader script").length)) ===
      0,
    "a comment is text",
  );
  const colours = await tab.evaluate(() =>
    [...document.querySelectorAll(".mark-note")].map((mark) => mark.getAttribute("fill")),
  );
  at.holds(
    colours.every((colour) => /^#[0-9a-f]{6}$/i.test(colour ?? "")),
    "a colour is a colour",
    colours,
  );
  await device.picture("strange-annotations");
  const from = Date.now();
  const mine = await highlight(device, attachment, "columns");
  at.holds(
    mine !== undefined && Date.now() - from < bounds.marks,
    "the reader goes on",
    Date.now() - from,
  );
}

const longestPause = (tab: Tab, ms: number) =>
  tab.evaluate(async (ms) => {
    let most = 0;
    for (let from = performance.now(), last = from; last - from < ms; ) {
      await new Promise((done) => setTimeout(done, 10));
      const now = performance.now();
      most = Math.max(most, now - last - 10);
      last = now;
    }
    return Math.round(most);
  }, ms);

function watchMemory(device: Reader): { most(): Promise<number> } {
  let most = 0;
  let isWatching = true;
  const watching = (async () => {
    while (isWatching) {
      most = Math.max(most, device.memory());
      await sleep(50);
    }
  })();
  return {
    most: async () => {
      isWatching = false;
      await watching;
      return most;
    },
  };
}

async function swollenPicture(at: Trial): Promise<void> {
  const device = await new Reader(at).start(at.user);
  const attachment = await device.add("swollen");
  await device.closeBrowser();
  await device.launch();
  await device.loaded();
  await until(
    "the attachment on the device",
    async () => (await device.use("isHere", attachment)) !== undefined,
  );
  const before = device.memory();
  const watching = watchMemory(device);
  await device.open(attachment);
  await at.becomes(
    () => device.ink(0, "blue"),
    (picture) => picture !== null,
    "a picture with 1 GiB behind it is drawn",
  );
  const added = (await watching.most()) - before;
  at.holds(added < 1_000, "what is behind a picture takes no memory", added);
  numbers["MB for a picture with 1 GiB behind it"] = added;
}

async function withoutEnd(at: Trial): Promise<void> {
  at.expects(/Worker|out of memory/);
  const device = await new Reader(at).start(at.user);
  const { tab } = device;
  const attachment = await device.add("endless");
  await device.open(attachment);
  const before = device.memory();
  await tab.getByLabel("Zoom", { exact: true }).selectOption("page");
  await tab.getByLabel("Page number").fill("2");
  await tab.getByLabel("Page number").press("Enter");
  const watching = watchMemory(device);
  const late = longestPause(tab, 15_000);
  await tab.getByText(/^This page (takes too long|needs too much)/).waitFor();
  const most = await watching.most();
  const pause = await late;
  at.holds(pause < bounds.pause, "the client answers while a page draws", pause);
  at.holds(most - before < 1_200, "a page without an end takes a bounded memory", most - before);
  numbers["a page without an end"] = {
    "longest pause of the client, ms": pause,
    "MB before": before,
    "MB at the peak": most,
  };
  await device.picture("a-page-that-takes-too-long");
  await tab.getByLabel("Page number").fill("3");
  await tab.getByLabel("Page number").press("Enter");
  await until("the page after it", () =>
    tab.evaluate(
      () =>
        document.querySelector<HTMLElement>(`.page[data-page="2"]`)?.dataset["drawn"] !== undefined,
    ),
  );
  await tab.getByLabel("Page number").fill("1");
  await tab.getByLabel("Page number").press("Enter");
  await until("the page before it", () =>
    tab.evaluate(
      () =>
        document.querySelector<HTMLElement>(`.page[data-page="0"]`)?.dataset["drawn"] !== undefined,
    ),
  );
  await device.leave();
  await moreTime(at, device, attachment);
  await withoutConnection(at, device);
}

interface Clock {
  readonly waits: Map<number, { readonly ms: number; readonly run: () => void }>;
}

async function moreTime(at: Trial, device: Reader, attachment: RecordId): Promise<void> {
  const { tab } = device;
  await tab.evaluate(() => {
    const clock = window as unknown as Clock;
    const [set, clear] = [window.setTimeout.bind(window), window.clearTimeout.bind(window)];
    Object.assign(clock, { waits: new Map() });
    window.setTimeout = ((run: () => void, ms = 0) => {
      const id = set(run, ms);
      clock.waits.set(id, { ms, run });
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = (id) => {
      clock.waits.delete(Number(id));
      clear(id);
    };
  });
  const isTimed = (ms: number) =>
    tab.evaluate(
      (ms) => [...(window as unknown as Clock).waits.values()].some((wait) => wait.ms === ms),
      ms,
    );
  await device.open(attachment);
  await tab.getByLabel("Zoom", { exact: true }).selectOption("page");
  await sleep(1_000);
  await device.goTo("2");
  await until("the 20 seconds of a page", () => isTimed(20_000));
  await tab.evaluate(() => {
    for (const { ms, run } of [...(window as unknown as Clock).waits.values()]) {
      if (ms === 20_000) {
        run();
      }
    }
  });
  await tab.getByText("This page takes too long to draw.").waitFor();
  at.holds(!(await isTimed(60_000)), "a page has 20 seconds first");
  await tab.getByRole("button", { name: "Take more time" }).click();
  await until("three times as long for the page", () => isTimed(60_000));
  await tab.reload();
  await device.loaded();
}

async function withoutConnection(at: Trial, one: Reader): Promise<void> {
  const attachment = await one.add("endless", { pages: 3, bytes: 9_000_000 });
  const two = await new Reader(at).start(at.user);
  await two.open(attachment);
  await two.tab.getByLabel("Zoom", { exact: true }).selectOption("page");
  await two.tab.getByText(/is read from the server in parts/).waitFor();
  await sleep(1_000);
  await two.setOffline(true);
  await two.goTo("2");
  await two.tab.getByText(/^This page (takes too long|needs too much)/).waitFor();
  await two.goTo("3");
  await two.tab.getByText(/^The server does not answer/).waitFor();
  await two.setOffline(false);
  await two.tab.locator(`.page[data-page="2"][data-drawn]`).waitFor();
  await two.tab.getByText(/^The server does not answer/).waitFor({ state: "hidden" });
}

const middleOf = (all: readonly number[]) => {
  const sorted = all.toSorted((one, other) => one - other);
  const [least = 0, most = 0] = [sorted[0], sorted.at(-1)];
  const middle = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return `${Math.round(middle)} (${Math.round(least)} to ${Math.round(most)}, ${sorted.length} runs)`;
};

async function theNumbers(at: Trial): Promise<void> {
  const found = new Map<string, number[]>();
  const note = (what: string, n: number) => found.set(what, [...(found.get(what) ?? []), n]);
  const maker = await new Reader(at).start(at.user);
  const small = await maker.add("large", { pages: 10, bytes: 1_000_000 });
  const large = await maker.add("large", { pages: 1_000, bytes: 100_000_000 });
  const flat = await maker.add("large", { pages: 1_000, bytes: 100_000_000, isFlat: true });
  const marked = await maker.add("large", { pages: 300, bytes: 3_000_000 });
  for (let from = 0; from < marksOfMany; from += 100) {
    const drafts = [];
    for (let n = from; n < from + 100; n += 1) {
      const page = n % 300;
      const y = 600 - 14 * Math.floor(n / 300);
      const boxes = [[60, y, 200, 0, 0, 12]];
      drafts.push({
        type: "annotation.create" as const,
        annotation: await maker.use("newRecord"),
        parent: marked,
        values: {
          type: "highlight",
          color: "#30a46c",
          page: String(page + 1),
          order: `${String(page).padStart(6, "0")}|${String(n).padStart(6, "0")}|000100`,
          text: "The library keeps a copy of each paper",
          comment: n % 4 === 0 ? "A comment of one line" : "",
          position: JSON.stringify({ v: 1, file: long("ab", 32), parts: [{ page, boxes }] }),
        },
      });
    }
    const [first, ...more] = drafts;
    const answer = first && (await maker.use("edit", [first, ...more]));
    at.holds(answer?.saved === true, "the annotations are stored", answer);
  }
  await until(
    "the annotations at the server",
    async () => (await maker.use("state")).waiting === 0,
    "file",
  );
  await maker.closeBrowser();

  for (let run = 0; run < runs; run += 1) {
    const device = await new Reader(at).start(at.user);
    const { tab } = device;
    for (const attachment of [small, large, flat, marked]) {
      await until(
        "the attachments on the device",
        async () => (await device.use("isHere", attachment).catch(() => undefined)) !== undefined,
      );
    }
    await until(
      "the annotations on the device",
      async () => (await device.annotations(marked)).length >= marksOfMany,
      "file",
    );
    const digests = new Map<RecordId, string>();
    for (const attachment of [small, large, flat]) {
      digests.set(attachment, await device.use("digest", attachment));
    }
    const open = async (what: string, attachment: RecordId, delay: number | null) => {
      let [asked, bytes] = [0, 0];
      server.files.meet = async ({ method, url, headers }) => {
        if (method === "GET" && url?.includes(digests.get(attachment) ?? "none")) {
          const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.range ?? "") ?? [];
          asked += 1;
          bytes += to === undefined ? 0 : Number(to) - Number(from) + 1;
          await sleep(delay ?? 0);
        }
        return false;
      };
      const opening = tab.evaluate(async (attachment) => {
        const from = performance.now();
        const seen = (css: string) =>
          new Promise<number>((done) => {
            const look = () =>
              document.querySelector(css) === null
                ? requestAnimationFrame(look)
                : done(performance.now() - from);
            look();
          });
        window.readerOfTrial.open(attachment);
        return [await seen(".page[data-drawn]"), await seen("p.only-read")] as const;
      }, attachment);
      const [page, text] = await within(`${what}, run ${run}`, opening);
      note(`${what}: first page, ms`, page);
      note(`${what}: its letters, ms`, text);
      if (delay !== null) {
        note(`${what}: requests`, asked);
        note(`${what}: KB by range`, bytes / 1_000);
      }
      at.holds(asked > 0 === (delay !== null), "the bytes come from where the number says", {
        what,
        asked,
      });
      await device.leave();
      await sleep(500);
    };
    await open("1 MB, not on the device", small, 0);
    await open("1 MB, on the device", small, null);
    await open("100 MB, by range", large, 0);
    await open("100 MB, by range, 50 ms for each request", large, 50);
    await open("100 MB with a flat page tree, by range", flat, 0);
    server.files.meet = () => false;
    await device.use("open", large);
    await tab.getByRole("button", { name: "Keep offline" }).click({});
    await until(
      "the whole file on the device",
      async () => (await device.use("isHere", large)) === true,
    );
    await device.leave();
    await open("100 MB, on the device", large, null);

    await tab.reload();
    await device.loaded();
    await sleep(3_000);
    note("memory without the reader, MB", device.memory());
    await device.open(large);
    await sleep(2_000);
    note("memory with the first page, MB", device.memory());
    const scrolling = tab.evaluate(async () => {
      const from = performance.now();
      const pages = document.querySelector<HTMLElement>(".pages");
      for (let page = 0; pages !== null && page < 1_000; page += 1) {
        const find = () => pages.querySelector<HTMLElement>(`.page[data-page="${page}"]`);
        while (find()?.dataset["drawn"] === undefined) {
          await new Promise((done) => setTimeout(done, 5));
        }
        pages.scrollTop += (find()?.offsetHeight ?? 0) + 12;
        await new Promise((done) => requestAnimationFrame(done));
      }
      return performance.now() - from;
    });
    const scrolled = await within(`1,000 pages, run ${run}`, scrolling, "file");
    note("1,000 pages, seconds", scrolled / 1_000);
    note("memory after 1,000 pages, MB", device.memory());
    await sleep(5_000);
    note("memory 5 s later, MB", device.memory());
    await device.leave();
    await sleep(5_000);
    note("memory after the reader, MB", device.memory());

    note(
      "asking the store for 2,000 annotations, ms",
      await tab.evaluate(async (marked) => {
        const from = performance.now();
        await window.readerOfTrial.annotations(marked);
        return performance.now() - from;
      }, marked),
    );
    for (const [what, attachment] of [
      ["at most 24 other annotations", small],
      ["2,000 annotations", marked],
    ] as const) {
      await device.open(attachment);
      await device.view("1", 0, "1", 0);
      await device.pick("Highlight");
      for (let times = 0; times < 5; times += 1) {
        const edge = await tab.evaluate(() => {
          const seen = window as unknown as { ended: number };
          document.addEventListener("pointerup", () => (seen.ended = performance.now()), {
            capture: true,
            once: true,
          });
          document.querySelector(".mark-chosen")?.classList.remove("mark-chosen");
          const { left = 0, top = 0 } =
            document.querySelector(".page")?.getBoundingClientRect() ?? {};
          return [left, top] as const;
        });
        const matrix = matrixOf(letterPage, 0);
        const [y, scale] = [723 - 14 * times, 1];
        const spots = [62, 200, 320].map((x) => {
          const [a, b] = toScreen(matrix, [x, y]);
          return [edge[0] + a * scale, edge[1] + b * scale] as const;
        });
        const before = (await device.annotations(attachment)).length;
        await device.drag(spots);
        const marking = tab.evaluate(
          async (many) => {
            const { ended } = window as unknown as { ended: number };
            const until = async (holds: () => boolean) => {
              while (!holds()) {
                await new Promise((done) => setTimeout(done, 1));
              }
            };
            await until(() => performance.getEntriesByName("xotero:marked").length > many);
            const at = performance.getEntriesByName("xotero:marked").at(-1)?.startTime ?? 0;
            await until(() => document.querySelector(".mark-chosen") !== null);
            return [at - ended, performance.now() - ended] as const;
          },
          times + (attachment === marked ? 5 : 0),
        );
        const [stored, shown] = await within(`a highlight with ${what}, run ${run}`, marking);
        note(`a highlight with ${what}: stored, ms`, stored);
        note(`a highlight with ${what}: on the page, ms`, shown);
        await until(
          "the new annotation",
          async () => (await device.annotations(attachment)).length === before + 1,
        );
        await sleep(300);
      }
      await device.leave();
    }
    await device.closeBrowser();
  }
  const all = Object.fromEntries([...found].map(([what, all]) => [what, middleOf(all)]));
  numbers["numbers"] = {
    ...all,
    raw: Object.fromEntries([...found].map(([what, all]) => [what, all.map(Math.round)])),
  };
}

const scenarios: Partial<Record<Name, (at: Trial) => Promise<void>>> = {
  "each kind on each page": eachKind,
  "a finger": aFinger,
  "the keyboard": theKeyboard,
  "keys before the pages and the rights": keysInOrder,
  "the mouse": theMouse,
  "what a drag takes": whatADragTakes,
  "where the keys go": whereTheKeysGo,
  "a comment": aComment,
  "two devices": twoDevices,
  "a group": aGroup,
  "a kill": aKill,
  "a large file": aLargeFile,
  "another version": anotherVersion,
  "a hostile file": aHostileFile,
  "hostile annotations": hostileAnnotations,
  "a picture with much behind it": swollenPicture,
  "a file without an end": withoutEnd,
  ...(runs > 0 ? { numbers: theNumbers } : {}),
};
await stage.run(scenarios, (name) => new Trial(stage, name));
report(given, [stage], [JSON.stringify(numbers, null, 1)]);
