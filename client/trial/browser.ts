import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Limit, limits, within } from "./limits.ts";
import { childrenOf, killTree } from "./place.ts";

export interface Named {
  readonly name?: string | RegExp;
  readonly exact?: boolean;
}
export interface Upload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}
interface Click {
  readonly button?: "right";
  readonly modifiers?: string[];
}
export interface Locator {
  click(options?: Click): Promise<void>;
  dblclick(options?: Click): Promise<void>;
  hover(): Promise<void>;
  focus(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  check(): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  setInputFiles(files: readonly Upload[]): Promise<void>;
  dragTo(target: Locator): Promise<void>;
  waitFor(options?: {
    state?: "visible" | "hidden" | "attached" | "detached";
    timeout?: number;
  }): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  isEditable(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
  allInnerTexts(): Promise<string[]>;
  evaluate<R, A = undefined>(work: (element: HTMLElement, given: A) => R, given?: A): Promise<R>;
  first(): Locator;
  nth(n: number): Locator;
  filter(options: { hasText: string | RegExp }): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: Named): Locator;
  getByLabel(text: string | RegExp, options?: Named): Locator;
  getByText(text: string | RegExp, options?: Named): Locator;
}
export interface Download {
  suggestedFilename(): string;
  path(): Promise<string>;
}
interface Chooser {
  setFiles(files: readonly Upload[]): Promise<void>;
}
interface Dialog {
  type(): string;
  message(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}
export interface Tab extends Pick<Locator, "getByRole" | "getByLabel" | "getByText" | "locator"> {
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  goForward(): Promise<unknown>;
  reload(): Promise<unknown>;
  evaluate<R, A = undefined>(work: (given: A) => R, given?: A): Promise<Awaited<R>>;
  waitForFunction(work: () => boolean): Promise<unknown>;
  waitForURL(url: RegExp): Promise<void>;
  waitForEvent(event: "download"): Promise<Download>;
  waitForEvent(event: "popup"): Promise<Tab>;
  url(): string;
  addInitScript(script: () => void): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  setViewportSize(size: Size): Promise<void>;
  emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;
  on(event: "filechooser", heard: (chooser: Chooser) => void): void;
  on(event: "pageerror", heard: (error: Error) => void): void;
  on(event: "console", heard: (said: { type(): string; text(): string }) => void): void;
  on(event: "request", heard: (request: { url(): string }) => void): void;
  on(event: "dialog", heard: (dialog: Dialog) => void): void;
  on(event: "popup", heard: (tab: Tab) => void): void;
  readonly keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  readonly mouse: {
    move(x: number, y: number, options?: { steps: number }): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
    click(x: number, y: number, options?: { clickCount?: number }): Promise<void>;
    wheel(x: number, y: number): Promise<void>;
  };
  readonly touchscreen: { tap(x: number, y: number): Promise<void> };
  context(): Context;
  isClosed(): boolean;
  close(options?: { runBeforeUnload: boolean }): Promise<void>;
}
interface Session {
  send(method: string, given?: object): Promise<unknown>;
}
export interface Context {
  newPage(): Promise<Tab>;
  pages(): Tab[];
  newCDPSession(tab: Tab): Promise<Session>;
  waitForEvent(event: "page"): Promise<Tab>;
  addInitScript(script: () => void): Promise<void>;
  setOffline(isOffline: boolean): Promise<void>;
  route(url: string, heard: (route: { continue(): Promise<void> }) => void): Promise<void>;
  setDefaultTimeout(ms: number): void;
  on(event: "request", heard: (request: { url(): string }) => void): void;
  on(event: "console", heard: (said: { text(): string }) => void): void;
  close(): Promise<void>;
}
export interface Size {
  readonly width: number;
  readonly height: number;
}
interface Launcher {
  launchPersistentContext(profile: string, options: object): Promise<Context>;
}

declare global {
  interface Window {
    isOffline?: boolean;
  }
}

type BrowserName = "chromium" | "firefox";

export interface Browser {
  readonly name: BrowserName;
  launch(profile: string, options?: object): Promise<Context>;
}

// Playwright calls a click done even when the control moved away before the release and got no click.
function watchClicks(): void {
  const controls =
    "a, button, label, summary, tr, input[type=checkbox], input[type=radio], [role=menuitem], [role=option], [role=treeitem]";
  let last: { control: Element; name: string; x: number; y: number; isHit: boolean } | null = null;
  window.addEventListener(
    "mousedown",
    ({ button, target, clientX: x, clientY: y }) => {
      const control = button === 0 ? (target as Element).closest(controls) : null;
      const name = control?.getAttribute("aria-label") ?? control?.textContent?.trim();
      last = control && { control, name: name || control.tagName, x, y, isHit: false };
    },
    true,
  );
  window.addEventListener(
    "click",
    ({ target }) => {
      if (last?.control.contains(target as Node)) {
        last.isHit = true;
      }
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    ({ clientX, clientY }) => {
      const press = last;
      if (press?.x === clientX && press.y === clientY) {
        setTimeout(() => press.isHit || console.warn(`a click was lost: ${press.name}`));
      }
    },
    true,
  );
}

export const lostClickIn = (said: string): string | undefined =>
  /^a click was lost: (.*)/s.exec(said)?.[1]?.slice(0, 200);

export async function openBrowser(named: string): Promise<Browser> {
  const name = named === "firefox" ? "firefox" : "chromium";
  const driver = process.env["PLAYWRIGHT_DRIVER"];
  if (driver === undefined) {
    throw new Error("PLAYWRIGHT_DRIVER is not set");
  }
  const { default: playwright }: { default: Record<BrowserName, Launcher> } = await import(
    join(driver, "index.mjs")
  );
  return {
    name,
    launch: async (profile, options = {}) => {
      const context = await playwright[name].launchPersistentContext(profile, {
        headless: true,
        timeout: limits.start,
        args: name === "chromium" ? ["--no-sandbox"] : [],
        ...options,
      });
      context.setDefaultTimeout(limits.page);
      // Chromium calls itself offline in the sandbox of Nix, which has the loopback only.
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "onLine", { get: () => window.isOffline !== true });
      });
      await context.addInitScript(watchClicks);
      return context;
    },
  };
}

export const browsersOf = (profile: string): number[] =>
  childrenOf(process.pid).filter((pid) => argumentsOf(pid).some((one) => one.endsWith(profile)));

// Chromium writes its command line again, with spaces between the arguments.
function argumentsOf(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/);
  } catch {
    return [];
  }
}

export function killBrowser(profile: string): void {
  const own = browsersOf(profile);
  if (own.length !== 1) {
    throw new Error(`${own.length} browsers run with ${profile}`);
  }
  own.forEach(killTree);
}

export function askPage(
  tab: Tab,
  object: string,
  name: string,
  given: readonly unknown[],
  limit?: Limit,
): Promise<unknown> {
  const answer = tab.evaluate(
    ([object, name, given]) => {
      const all = window as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>;
      return all[object]?.[name]?.(...given);
    },
    [object, name, given] as const,
  );
  return within(name, answer, limit);
}
