import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Going } from "../core/session.ts";
import type { AccountDir } from "./disk.ts";
import { accounts, fromLogin, hasCopy, leaving, toLogin } from "./accounts.ts";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./tab.ts", () => ({ open }));

const server = "https://api.example";
const client = "https://client.example/app/";
const code = `xoc${"1".repeat(64)}`;
const granted = {
  accessToken: `xoa${"2".repeat(64)}`,
  accessTokenExpiresIn: 600,
  refreshToken: `xor${"3".repeat(64)}`,
  refreshTokenExpiresIn: 86_400,
  remember: false,
};

let page: URL;
let left: URL | null;
let window: EventTarget;
let kept: Map<string, string>;
let answer: () => Response | Promise<Response>;
let asked: { url: string; body: Record<string, string>; storage: number; page: string }[];

function visit(address: string): void {
  page = new URL(address);
  left = null;
}

beforeEach(() => {
  visit(client);
  kept = new Map();
  asked = [];
  answer = () => Response.json(granted);
  window = new EventTarget();
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
  vi.stubGlobal("location", {
    get origin() {
      return page.origin;
    },
    get pathname() {
      return page.pathname;
    },
    get search() {
      return page.search;
    },
    assign: (address: URL) => {
      left = address;
    },
  });
  vi.stubGlobal("history", {
    replaceState: (_: unknown, __: string, path: string) => {
      page = new URL(path, page);
    },
  });
  vi.stubGlobal("fetch", async (url: URL, { body }: RequestInit) => {
    const form = Object.fromEntries(new URLSearchParams(String(body)));
    asked.push({ url: String(url), body: form, storage: kept.size, page: String(page) });
    return answer();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  open.mockReset();
});

const asks = () => left?.searchParams ?? new URLSearchParams();
const comesBack = (state = asks().get("state"), given: string | null = code) =>
  visit(`${client}?${new URLSearchParams({ code: given ?? "", state: state ?? "" })}`);

describe("the login page of the server", () => {
  test("gets the challenge and the state, and no secret", async () => {
    visit(`${client}?old=1`);
    await toLogin(server);
    expect(`${left?.origin}${left?.pathname}`).toBe(`${server}/v1/auth/authorize`);
    const { state, code_challenge, ...rest } = Object.fromEntries(asks());
    expect(rest).toEqual({
      response_type: "code",
      redirect_uri: client,
      code_challenge_method: "S256",
    });
    const [stored = ""] = kept.values();
    const { verifier } = JSON.parse(stored);
    expect(verifier).toMatch(/^[\w-]{43}$/);
    expect(state).toMatch(/^[\w-]{43}$/);
    const digest = atob((code_challenge ?? "").replaceAll("-", "+").replaceAll("_", "/"));
    expect(Uint8Array.from(digest, (letter) => letter.charCodeAt(0))).toEqual(
      sha256(new TextEncoder().encode(verifier)),
    );
    expect(String(left)).not.toContain(verifier);
  });

  test("is asked with another state and another verifier each time", async () => {
    const seen = new Set<string>();
    for (let n = 0; n < 2; n += 1) {
      await toLogin(server);
      seen.add(asks().get("state") ?? "").add([...kept.values()][0] ?? "");
    }
    expect(seen.size).toBe(4);
  });

  test("brings back the tokens for the code and the verifier", async () => {
    await toLogin(server);
    const { verifier } = JSON.parse([...kept.values()][0] ?? "");
    comesBack();
    expect(await fromLogin(server)).toEqual({ tokens: granted });
    expect(asked).toEqual([
      {
        url: `${server}/v1/auth/token`,
        body: {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: client,
        },
        storage: 0,
        page: client,
      },
    ]);
  });

  test("leaves nothing that a reload of the page could send again", async () => {
    await toLogin(server);
    comesBack();
    answer = () => Promise.reject(new TypeError("no network"));
    expect(await fromLogin(server)).toEqual({ tokens: null, why: "not reached" });
    expect(String(page)).toBe(client);
    expect(await fromLogin(server)).toBe(null);
    expect(asked).toHaveLength(1);
  });

  test.each([
    ["the server refuses the code", 400, "refused"],
    ["the server is ill", 500, "not reached"],
    ["the server is busy", 503, "not reached"],
  ])("gives no tokens when %s", async (_, status, why) => {
    await toLogin(server);
    comesBack();
    answer = () => Response.json({ error: "invalid_grant" }, { status });
    expect(await fromLogin(server)).toEqual({ tokens: null, why });
  });

  test("cannot bring a code that this tab did not ask for", async () => {
    comesBack("a state of someone else");
    expect(await fromLogin(server)).toEqual({ tokens: null, why: "refused" });
    await toLogin(server);
    comesBack("a state of someone else");
    expect(await fromLogin(server)).toEqual({ tokens: null, why: "refused" });
    expect(String(page)).toBe(client);
    expect(kept.size).toBe(0);
    expect(asked).toEqual([]);
  });

  test("that the user left leaves no verifier behind", async () => {
    await toLogin(server);
    visit(client);
    expect(await fromLogin(server)).toBe(null);
    expect(kept.size).toBe(0);
  });

  test("that the user left by going back leaves no verifier behind", async () => {
    const shows = (persisted: boolean) =>
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
    await toLogin(server);
    shows(false);
    expect(kept.size).toBe(1);
    shows(true);
    expect(kept.size).toBe(0);
  });
});

type Tree = { [name: string]: Tree | null };
const gone: Tree = {};

function folder(tree: Tree): FileSystemDirectoryHandle {
  return {
    getDirectoryHandle: async (name: string, options?: FileSystemGetDirectoryOptions) => {
      if (options?.create) {
        throw new Error("looking writes nothing");
      }
      const found = tree[name];
      if (!found) {
        throw new DOMException("no such folder", "NotFoundError");
      }
      return folder(found);
    },
    keys: async function* () {
      if (tree === gone) {
        throw new DOMException("no such folder", "NotFoundError");
      }
      yield* Object.keys(tree);
    },
  } as unknown as FileSystemDirectoryHandle;
}

describe("the accounts of this device", () => {
  const place = (root: Tree) =>
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => folder(root) } });
  const copy = { database: {}, files: {} };

  test("are those with a copy", async () => {
    place({ xotero: { alice: copy, bob: { database: {} } } });
    expect(await accounts(server)).toEqual({ here: ["alice", "bob"], deleted: false });
    expect(open).not.toHaveBeenCalled();
  });

  test("are none before the first login, and looking writes nothing", async () => {
    place({});
    expect(await accounts(server)).toEqual({ here: [], deleted: false });
  });

  test("are none in a window that may not store files", async () => {
    const getDirectory = () => Promise.reject(new DOMException("private", "SecurityError"));
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    expect(await accounts(server)).toEqual({ here: [], deleted: false });
  });

  test.each<[string, Tree, Going]>([
    ["signed out", { ...copy, "signing out": null }, "signing out"],
    ["was told to delete its copy", { ...copy, "deleted by order": null }, "deleted by order"],
    ["lost its database already", { "signing out": null }, "signing out"],
    ["lost its database and the mark", {}, "signing out"],
  ])("leave out one that %s, and its deletion goes on", async (_, left, why) => {
    place({ xotero: { alice: copy, bob: left } });
    open.mockRejectedValue(Object.assign(new Error(why), { why }));
    const deleted = why === "deleted by order";
    expect(await accounts(server)).toEqual({ here: ["alice"], deleted });
    expect(open.mock.calls).toEqual([[{ account: "bob" }, server]]);
  });

  test.each([
    ["its database did not open", new DOMException("Unknown failure", "UnknownError")],
    ["a newer client wrote it", Object.assign(new Error("old"), { why: "another build" })],
  ])("hold one that was marked when %s", async (_, failure) => {
    place({ xotero: { bob: { ...copy, "deleted by order": null } } });
    open.mockRejectedValue(failure);
    expect(await accounts(server)).toEqual({ here: ["bob"], deleted: false });
  });

  test("name those whose deletion is not over", async () => {
    place({ xotero: { alice: copy, bob: { ...copy, "signing out": null }, carol: {} } });
    expect(await leaving()).toEqual(["bob", "carol"]);
  });

  test("have a copy only while it does not go", async () => {
    place({ xotero: { alice: copy, bob: { ...copy, "signing out": null } } });
    const all = ["alice", "bob", "carol"] as string[] as AccountDir[];
    expect(await Promise.all(all.map(hasCopy))).toEqual([true, false, false]);
  });

  test("leave out one that another tab deletes at this moment", async () => {
    place({ xotero: { alice: copy, bob: gone } });
    expect(await accounts(server)).toEqual({ here: ["alice"], deleted: false });
  });

  test("hold one that was marked and never told to go", async () => {
    place({ xotero: { alice: { ...copy, "deleted by order": null }, bob: copy } });
    const close = vi.fn();
    open.mockResolvedValue({ close });
    expect(await accounts(server)).toEqual({ here: ["alice", "bob"], deleted: false });
    expect(close).toHaveBeenCalled();
  });
});
