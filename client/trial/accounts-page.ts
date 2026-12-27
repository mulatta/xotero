import type { LocalUpload } from "../src/core/ids.ts";
import type { Answer } from "../src/core/read.ts";
import { type Accounts, accounts, fromLogin, toLogin } from "../src/host/accounts.ts";
import type { AccountDir } from "../src/host/disk.ts";
import type { Client } from "../src/host/tab.ts";
import { opened } from "./page.ts";

type State = Answer<{ ask: "state" }>;
type Asked = Awaited<ReturnType<Client["losses"]>>;

export interface Begun extends Accounts {
  login: "none" | "done" | "refused" | "not reached";
  opened: "live" | "no account" | string;
}

let last: State | undefined;

async function names(folder: FileSystemDirectoryHandle, path = ""): Promise<string[]> {
  const found: string[] = [];
  try {
    for await (const [name, entry] of folder.entries()) {
      const here = `${path}/${name}`;
      found.push(here);
      if (entry instanceof FileSystemDirectoryHandle) {
        found.push(...(await names(entry, here)));
      }
    }
  } catch (failure) {
    if (Object(failure).name !== "NotFoundError") {
      throw failure;
    }
  }
  return found;
}

const texts = {
  open: 0,
  mark: 0,
  isSilent: false,
  afterAnswer: null as number | null,
  changed: new Set<() => void>(),
};

function setOpen(open: number): void {
  texts.open = open;
  texts.mark += 1;
  for (const each of texts.changed) {
    each();
  }
}

const held = () => {
  const { afterAnswer, open, mark } = texts;
  if (afterAnswer !== null) {
    texts.afterAnswer = null;
    queueMicrotask(() => setOpen(afterAnswer));
  }
  return { open, mark };
};

let decision = Promise.withResolvers<void>();

const device = {
  async begin(origin: string, choose?: AccountDir): Promise<Begun> {
    const login = await fromLogin(origin);
    const found = await accounts(origin);
    const account = choose ?? found.here[0];
    const who =
      login?.tokens != null ? { tokens: login.tokens } : account === undefined ? null : { account };
    const how = login === null ? "none" : login.tokens === null ? login.why : "done";
    if (who === null) {
      return { ...found, login: how, opened: "no account" };
    }
    try {
      await window.trial.open(who, origin);
    } catch (failure) {
      return { ...found, login: how, opened: String(Object(failure).why ?? failure) };
    }
    const state = opened().watch({ ask: "state" });
    state.subscribe(() => {
      last = state.get();
    });
    return { ...found, login: how, opened: "live" };
  },
  toLogin,
  state: () => last,
  losses: () => opened().losses(),
  signOut: (accepted: Asked) => opened().signOut(accepted),
  staying: () => opened().staying().get(),
  open: () => texts.open,
  holdDecision(): Promise<void> {
    decision = Promise.withResolvers();
    return new Promise((held) => {
      void navigator.locks.request("the decision", () => {
        held();
        return decision.promise;
      });
    });
  },
  releaseDecision: () => decision.resolve(),
  typed(open: number | "no answer", isAfterAnswer = false): void {
    texts.isSilent = open === "no answer";
    opened().typed({
      save: () => (texts.isSilent ? new Promise(() => {}) : Promise.resolve()),
      held,
      subscribe: (changed) => {
        texts.changed.add(changed);
        return () => texts.changed.delete(changed);
      },
    });
    if (isAfterAnswer && open !== "no answer") {
      texts.afterAnswer = open;
    } else {
      setOpen(open === "no answer" ? 0 : open);
    }
  },
  dismiss: (edits: Asked["edits"], files: LocalUpload[]) => opened().dismiss({ edits, files }),
  async storage(): Promise<string[]> {
    const root = await navigator.storage.getDirectory().catch(() => null);
    const databases = await indexedDB.databases();
    return [
      ...Object.keys(localStorage),
      ...Object.keys(sessionStorage),
      ...document.cookie.split(";").filter((cookie) => cookie !== ""),
      ...(await caches.keys()),
      ...databases.map(({ name }) => name ?? ""),
      ...(root === null ? [] : await names(root)),
    ];
  },
};

export type Device = typeof device;

declare global {
  interface Window {
    device: Device;
  }
}
window.device = device;
