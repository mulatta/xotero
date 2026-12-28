import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { live, stateWith } from "../../test/situations.ts";
import type { Tokens } from "../api/generated.ts";
import type { StateAnswer } from "../core/read/state.ts";
import type { Accounts, Login } from "../host/accounts.ts";
import type { AccountDir } from "../host/disk.ts";
import type { Client } from "../host/tab.ts";
import { type Here, home, here } from "../ui/address.ts";
import { calm, watchPresses } from "../ui/press.ts";
import { type Frame, frame, type Place } from "./place.ts";

const { host } = vi.hoisted(() => ({
  host: {
    accounts: vi.fn(),
    leaving: vi.fn(),
    hasCopy: vi.fn(),
    fromLogin: vi.fn(),
    toLogin: vi.fn(),
    open: vi.fn(),
  },
}));
vi.mock("../host/accounts.ts", () => host);
vi.mock("../host/tab.ts", () => host);

const [one, two] = ["one", "two"] as string[] as [AccountDir, AccountDir];
const tokens = { accessToken: "xoa", remember: true } as unknown as Tokens;

let kept: unknown;
let url: string;
let page: Here;
let storage: () => Promise<unknown>;
let state: ReturnType<typeof live<StateAnswer>>;
let ended: ReturnType<Client["ended"]>;
let staying: ReturnType<typeof live<number>>;
let client: Pick<Client, "watch" | "ended" | "close" | "staying">;

const device = (found: Partial<Accounts>, login: Login | null = null) => {
  host.accounts.mockResolvedValue({ here: [], deleted: false, ...found });
  host.leaving.mockResolvedValue([]);
  host.fromLogin.mockResolvedValue(login);
};

beforeEach(() => {
  kept = null;
  url = "/";
  ended = null;
  staying = live(0);
  storage = async () => ({});
  state = live(stateWith({}));
  const libraries = live([{ kind: "personal", library: two }]);
  client = {
    watch: ((question: { ask: string }) =>
      question.ask === "state" ? state : libraries) as unknown as Client["watch"],
    ended: () => ended,
    staying: () => staying,
    close: vi.fn(),
  };
  host.open.mockImplementation(async () => client);
  vi.stubGlobal("fetch", async () => Response.json({ api: "https://api.example" }));
  vi.stubGlobal("navigator", { storage: { getDirectory: () => storage() } });
  vi.stubGlobal("history", {
    get state() {
      return kept;
    },
    replaceState: (given: unknown, _: string, next?: string) => {
      kept = given;
      url = next ?? url;
    },
    pushState: (given: unknown, _: string, next: string) => {
      kept = given;
      url = next;
    },
  });
  vi.stubGlobal("location", place());
  vi.stubGlobal("addEventListener", () => {});
});
const place = (more: object = {}) => ({
  ...more,
  pathname: "/",
  get search() {
    return new URL(url, "https://xotero.example").search;
  },
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function begun(): Promise<Frame> {
  page = here();
  const shown = frame(page);
  await shown.begin();
  return shown;
}
const opened = () => host.open.mock.calls.map(([who]) => who);

describe("the start", () => {
  test("of a device without an account asks for a login", async () => {
    device({});
    const { place } = await begun();
    expect(place.get()).toEqual({ at: "sign in", news: null, canStore: true });
  });

  test("of a window without a file system says that it cannot store a copy", async () => {
    device({});
    storage = () => Promise.reject(new DOMException("", "SecurityError"));
    const { place } = await begun();
    expect(place.get()).toMatchObject({ at: "sign in", canStore: false });
  });

  test("opens the only account", async () => {
    device({ here: [one] });
    const { place } = await begun();
    expect(place.get()).toMatchObject({ at: "open" });
    expect(opened()).toEqual([{ account: one }]);
  });

  test("asks which of two accounts to open, and opens the same one after a reload", async () => {
    device({ here: [one, two] });
    const shown = await begun();
    expect(shown.place.get()).toEqual({ at: "choose", news: null, here: [one, two] });
    await shown.open(two);
    expect(shown.place.get()).toMatchObject({ at: "open" });
    const again = await begun();
    expect(again.place.get()).toMatchObject({ at: "open" });
    expect(opened()).toEqual([{ account: two }, { account: two }]);
  });

  test("asks for the account after the user left the only one, and keeps the place until then", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", place({ reload }));
    device({ here: [one] });
    url = "/?in=trash";
    const left = await begun();
    left.leaveAccount();
    expect(reload).toHaveBeenCalled();
    expect(url).toBe("/?in=trash");
    expect(page.get().address).toEqual({ ...home(null), spot: "trash" });
    const shown = await begun();
    expect(shown.place.get()).toEqual({ at: "choose", news: null, here: [one] });
    expect(url).toBe("/");
    await shown.open(one);
    expect((await begun()).place.get()).toMatchObject({ at: "open" });
  });

  test("keeps the place of the page and of its steps when it remembers the account", async () => {
    device({ here: [one] });
    url = "/?in=trash";
    kept = { n: 2 };
    await begun();
    expect(kept).toEqual({ n: 2, account: one });
    expect(url).toBe("/?in=trash");
  });

  test("opens the only stored account at its first place after a reload of a tab without the box", async () => {
    device({ here: [one] });
    url = "/?in=trash";
    kept = { n: 2, account: "tab" };
    await begun();
    expect(page.get().address).toEqual(home(null));
    expect(url).toBe("/");
  });

  test("opens the next account at its first place after a sign-out in the same tab", async () => {
    state = live(stateWith({ stored: false }));
    device({}, { tokens });
    const shown = await begun();
    page.go({ ...home(null), spot: "trash" });
    device({ here: [one] });
    state.set(stateWith({ session: "none", stored: false }));
    await vi.waitFor(() => expect(shown.place.get()).toMatchObject({ at: "choose" }));
    expect(page.get().address).toEqual(home(null));
    expect(url).toBe("/");
    await shown.open(one);
    expect(page.get().address).toEqual(home(null));
  });

  test("opens the account of a login, and opens it again after a reload", async () => {
    device({ here: [one, two] }, { tokens });
    await begun();
    device({ here: [one, two] });
    const { place } = await begun();
    expect(place.get()).toMatchObject({ at: "open" });
    expect(opened()).toEqual([{ tokens }, { account: two }]);
  });

  test("keeps the box off in a window that cannot store a copy", async () => {
    device({}, { tokens });
    storage = () => Promise.reject(new DOMException("", "SecurityError"));
    await begun();
    expect(opened()).toEqual([{ tokens: { ...tokens, remember: false } }]);
  });

  test.each(["refused", "not reached"] as const)("says that a login was %s", async (why) => {
    device({}, { tokens: null, why });
    expect((await begun()).place.get()).toMatchObject({ at: "sign in", news: { is: why } });
    device({ here: [one] }, { tokens: null, why });
    expect((await begun()).place.get()).toMatchObject({ at: "choose", news: { is: why } });
  });

  test("says that a copy was deleted by order", async () => {
    device({ deleted: true });
    expect((await begun()).place.get()).toMatchObject({ news: { is: "deleted" } });
    device({ here: [one], deleted: true });
    expect((await begun()).place.get()).toMatchObject({
      at: "choose",
      news: { is: "deleted" },
    });
  });

  test("leaves for the login page only when the server answers", async () => {
    device({});
    const shown = await begun();
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (address: URL) => {
      asked.push(new URL(address).origin);
      throw new TypeError("no network");
    });
    expect(await shown.signIn()).toBe(false);
    expect(asked).toEqual(["https://api.example"]);
    expect(host.toLogin).not.toHaveBeenCalled();
    expect(shown.place.get()).toMatchObject({ at: "sign in", news: { is: "not reached" } });
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    expect(await shown.signIn()).toBe(true);
    expect(host.toLogin).toHaveBeenCalledWith("https://api.example");
  });

  test("says why the browser does not lead to the login page", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    device({});
    const refused = new DOMException("no storage", "QuotaExceededError");
    host.toLogin.mockRejectedValue(refused);
    const shown = await begun();
    expect(await shown.signIn()).toBe("refused");
    expect(shown.place.get()).toMatchObject({
      at: "shut",
      reason: "QuotaExceededError: no storage",
    });
    expect(said.mock.calls).toEqual([[refused]]);
    device({ here: [one] });
    const open = await begun();
    expect(await open.signIn()).toBe("refused");
    expect(open.place.get()).toMatchObject({ at: "open" });
    expect(said).toHaveBeenCalledTimes(2);
  });

  test("leaves an open account open when the server does not answer", async () => {
    device({ here: [one] });
    const shown = await begun();
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("no network")));
    expect(await shown.signIn()).toBe(false);
    expect(shown.place.get()).toMatchObject({ at: "open" });
  });

  test("says that the client is not set up", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    expect((await begun()).place.get()).toEqual({ at: "not set up", why: "missing" });
    expect(host.fromLogin).not.toHaveBeenCalled();
  });
});

describe("an account that does not open", () => {
  const refusing = (why?: string) =>
    host.open.mockRejectedValue(Object.assign(new Error("no room"), { why }));

  test("because of the browser gives the reason", async () => {
    device({ here: [one] });
    refusing();
    expect((await begun()).place.get()).toEqual({
      at: "shut",
      isReplaced: false,
      reason: "Error: no room",
    });
  });

  test("because of a sign-out in another tab asks for a login and is no fault", async () => {
    device({ here: [one, two] });
    kept = { account: one };
    host.open.mockImplementation(async () => {
      device({});
      throw Object.assign(new Error("over"), { why: "signing out" });
    });
    expect((await begun()).place.get()).toEqual({ at: "sign in", news: null, canStore: true });
    expect(kept).toEqual({ n: 0 });
  });

  test("because a newer build runs says so", async () => {
    device({ here: [one] });
    refusing("another build");
    expect((await begun()).place.get()).toMatchObject({ at: "shut", isReplaced: true });
  });

  test("because a newer build took over at once says so", async () => {
    device({ here: [one] });
    state = live<StateAnswer>();
    ended = "another build";
    expect((await begun()).place.get()).toMatchObject({ at: "shut", isReplaced: true });
    expect(client.close).toHaveBeenCalled();
  });

  test("because it was deleted by order says so", async () => {
    device({ here: [one] });
    refusing("deleted by order");
    host.accounts.mockResolvedValueOnce({ here: [one], deleted: false });
    host.accounts.mockResolvedValueOnce({ here: [], deleted: false });
    expect((await begun()).place.get()).toMatchObject({
      at: "sign in",
      news: { is: "deleted" },
    });
  });
});

describe("a device whose accounts cannot be read", () => {
  const gone = () => new DOMException("the directory is gone", "NotFoundError");

  test("is asked again, because another tab may be deleting one", async () => {
    device({});
    host.accounts.mockRejectedValueOnce(gone());
    expect((await begun()).place.get()).toMatchObject({ at: "sign in" });
  });

  test("says so in the end", async () => {
    device({});
    host.accounts.mockRejectedValue(gone());
    expect((await begun()).place.get()).toEqual({
      at: "shut",
      isReplaced: false,
      reason: "NotFoundError: the directory is gone",
    });
  });
});

describe("the end of an open account", () => {
  const ending = async (more: Partial<StateAnswer>) => {
    state = live(stateWith({}));
    device({ here: [one] });
    const shown = await begun();
    device({});
    state.set(stateWith(more));
    await vi.waitFor(() => expect(shown.place.get()).toMatchObject({ at: "sign in" }));
    return shown.place.get();
  };

  test("by a sign-out", async () => {
    url = "/?in=trash";
    expect(await ending({ session: "none" })).toMatchObject({ news: { is: "signed out" } });
    expect(url).toBe("/");
    expect(await ending({ session: "none", stored: false })).toMatchObject({
      news: { is: "signed out of the tab" },
    });
    expect(kept).toEqual({ n: 0 });
  });

  test("by a sign-out shows the sign-in at once and counts the tabs that say later that they stay", async () => {
    const shown = (await ending({ session: "none" })) as Extract<Place, { at: "sign in" }>;
    expect(shown.staying?.get()).toBe(0);
    staying.set(2);
    expect(shown.staying?.get()).toBe(2);
  });

  test("by a sign-out does not wait for the end of a press", async () => {
    device({ here: [one] });
    const shown = await begun();
    const screen = calm(shown.place);
    screen.subscribe(() => {});
    const field = Object.assign(new EventTarget(), { closest: () => ({}) });
    watchPresses(field);
    field.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0 }));
    expect(screen.get()).toMatchObject({ at: "open" });
    device({});
    state.set(stateWith({ session: "none" }));
    expect(screen.get()).toMatchObject({ at: "starting" });
    await vi.waitFor(() => expect(screen.get()).toMatchObject({ at: "sign in" }));
  });

  test("does not come for a page that keeps a text after the sign-out", async () => {
    device({ here: [one] });
    const { place } = await begun();
    ended = "signing out";
    state.set(stateWith({ session: "ended" }));
    expect(place.get()).toMatchObject({ at: "open" });
  });

  test("by a sign-out without the box names the stored copy of the account that stays", async () => {
    const beside = async (here: AccountDir[]) => {
      state = live(stateWith({ stored: false }));
      device({}, { tokens });
      const shown = await begun();
      device({ here });
      state.set(stateWith({ session: "none", stored: false }));
      await vi.waitFor(() => expect(shown.place.get()).toMatchObject({ at: "choose" }));
      return shown.place.get();
    };
    expect(await beside([one, two])).toMatchObject({
      here: [one, two],
      news: { is: "signed out beside a copy" },
    });
    expect(await beside([one])).toMatchObject({ news: { is: "signed out of the tab" } });
  });

  test("can be told beforehand whether a stored copy stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    device({}, { tokens });
    const shown = await begun();
    host.hasCopy.mockImplementation(async (account) => account === two);
    expect(await shown.hasCopy()).toBe(true);
    host.hasCopy.mockRejectedValue(new Error("no answer of the disk"));
    expect(await shown.hasCopy()).toBe(false);
  });

  test("says so while the copy stays on the device, and tries to delete it again", async () => {
    vi.useFakeTimers();
    try {
      state = live(stateWith({}));
      device({ here: [one, two] });
      kept = { account: one };
      const shown = await begun();
      device({ here: [two] });
      host.leaving.mockResolvedValue([one]);
      state.set(stateWith({ session: "none" }));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(shown.place.get()).toMatchObject({ at: "choose", news: { is: "signed out" } });
      expect(shown.place.get()).not.toHaveProperty("isLeft");
      const { length } = host.accounts.mock.calls;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown.place.get()).toMatchObject({ at: "choose", isLeft: true });
      expect(host.accounts.mock.calls.length).toBeGreaterThan(length);
      host.leaving.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shown.place.get()).toMatchObject({ at: "choose", isLeft: false });
      const last = host.leaving.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host.leaving).toHaveBeenCalledTimes(last);
    } finally {
      vi.useRealTimers();
    }
  });

  test("before the page shows it", async () => {
    device({ here: [one] });
    state = live<StateAnswer>();
    host.open.mockImplementation(async () => {
      device({});
      setTimeout(() => state.set(stateWith({ session: "none" })), 1);
      return client;
    });
    const shown = await begun();
    await vi.waitFor(() =>
      expect(shown.place.get()).toMatchObject({ at: "sign in", news: { is: "signed out" } }),
    );
  });

  test("by an order names what was lost", async () => {
    const more = { session: "deleted", waiting: 2, undecided: 1, files: 3 } as const;
    expect(await ending(more)).toMatchObject({
      news: { is: "deleted", lost: { changes: 3, files: 3 } },
    });
  });

  test("is not the end of its session", async () => {
    device({ here: [one] });
    const { place } = await begun();
    state.set(stateWith({ session: "ended" }));
    expect(place.get()).toMatchObject({ at: "open" });
  });
});
