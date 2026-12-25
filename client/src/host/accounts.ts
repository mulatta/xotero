import { call } from "../api/call.ts";
import type { Tokens } from "../api/generated.ts";
import type { Going } from "../core/session.ts";
import { copies } from "./copies.ts";
import type { AccountDir } from "./disk.ts";
import type { Refused } from "./owner.ts";
import { open } from "./tab.ts";

export type Login =
  | { readonly tokens: Tokens }
  | { readonly tokens: null; readonly why: "refused" | "not reached" };

export interface Accounts {
  readonly here: readonly AccountDir[];
  readonly deleted: boolean;
}

interface Asked {
  readonly state: string;
  readonly verifier: string;
}

const ASKED = "xotero:login";
const PATIENCE = 30_000;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const secret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const here = () => location.origin + location.pathname;

function takeAsked(): Asked | null {
  const asked = sessionStorage.getItem(ASKED);
  sessionStorage.removeItem(ASKED);
  return asked === null ? null : JSON.parse(asked);
}

export async function toLogin(origin: string): Promise<void> {
  const asked: Asked = { state: secret(), verifier: secret() };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(asked.verifier));
  const page = new URL("/v1/auth/authorize", origin);
  page.search = new URLSearchParams({
    response_type: "code",
    redirect_uri: here(),
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    state: asked.state,
  }).toString();
  sessionStorage.setItem(ASKED, JSON.stringify(asked));
  addEventListener("pageshow", ({ persisted }) => {
    if (persisted) {
      takeAsked();
    }
  });
  location.assign(page);
}

export async function fromLogin(origin: string): Promise<Login | null> {
  const asked = takeAsked();
  const given = new URLSearchParams(location.search);
  const [code, state] = [given.get("code"), given.get("state")];
  if (code === null || state === null) {
    return null;
  }
  history.replaceState(null, "", location.pathname);
  if (state !== asked?.state) {
    return { tokens: null, why: "refused" };
  }
  const body = {
    grant_type: "authorization_code",
    code,
    code_verifier: asked.verifier,
    redirect_uri: here(),
  } as const;
  const signal = AbortSignal.timeout(PATIENCE);
  const result = await call({ origin, token: null }, "token", { body }, signal);
  if (result.ok) {
    return { tokens: result.answer };
  }
  const isRefused = result.failure.kind === "refused" && result.failure.status < 500;
  return { tokens: null, why: isRefused ? "refused" : "not reached" };
}

async function whyGone(account: AccountDir, origin: string): Promise<Going | null> {
  try {
    const client = await open({ account }, origin);
    client.close();
    return null;
  } catch (failure) {
    const why = Object(failure).why as Refused | undefined;
    return why === "signing out" || why === "deleted by order" ? why : null;
  }
}

export async function leaving(): Promise<readonly AccountDir[]> {
  return (await copies()).filter(({ going }) => going !== null).map(({ account }) => account);
}

export const hasCopy = async (account: AccountDir): Promise<boolean> =>
  (await copies()).some((copy) => copy.account === account && copy.going === null);

export async function accounts(origin: string): Promise<Accounts> {
  const found = await copies();
  const gone = await Promise.all(
    found.map(({ account, going }) => going && whyGone(account, origin)),
  );
  return {
    here: found.filter((_, at) => gone[at] === null).map(({ account }) => account),
    deleted: gone.includes("deleted by order"),
  };
}
