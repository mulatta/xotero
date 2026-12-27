import type { LibraryRow } from "../core/read/libraries.ts";
import type { StateAnswer } from "../core/read/state.ts";
import { type Accounts, accounts, fromLogin, hasCopy, leaving, toLogin } from "../host/accounts.ts";
import type { AccountDir } from "../host/disk.ts";
import { type Client, type Live, open } from "../host/tab.ts";
import { calmed, endPress } from "../ui/press.ts";
import type { Work } from "../ui/format.ts";
import { type Settings, settings } from "./settings.ts";

export type News =
  | {
      readonly is:
        | "refused"
        | "not reached"
        | "signed out"
        | "signed out of the tab"
        | "signed out beside a copy";
    }
  | { readonly is: "deleted"; readonly lost: Work };

interface Outside {
  readonly news: News | null;
  readonly isLeft?: boolean;
  readonly staying?: Live<number>;
}

export type Place =
  | { readonly at: "starting" }
  | { readonly at: "not set up"; readonly why: "missing" | "not reached" }
  | ({ readonly at: "sign in"; readonly canStore: boolean } & Outside)
  | ({ readonly at: "choose"; readonly here: readonly AccountDir[] } & Outside)
  | { readonly at: "shut"; readonly isReplaced: boolean; readonly reason: string }
  | {
      readonly at: "open";
      readonly client: Client;
      readonly state: Live<StateAnswer>;
      readonly libraries: Live<readonly LibraryRow[]>;
    };

const noLoss: Work = { changes: 0, files: 0 };
const SOON = 50;
const PATIENCE = 10_000;

export async function canStore(): Promise<boolean> {
  try {
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

// The state of the history belongs to one tab and outlives a reload, so an update opens the same account.
interface Kept {
  readonly account?: AccountDir;
  readonly isChoosing?: true;
}
const kept = (): Kept => Object(history.state);
const keep = (next: Kept) => history.replaceState(next, "");

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A device with nothing but a server of its own calls itself offline, so navigator.onLine does not tell.
async function answers(api: string): Promise<boolean> {
  const signal = AbortSignal.timeout(PATIENCE);
  try {
    await fetch(new URL("/health/live", api), { mode: "no-cors", cache: "no-store", signal });
    return true;
  } catch {
    return false;
  }
}

async function found(api: string, tries = 5): Promise<Accounts> {
  try {
    return await accounts(api);
  } catch (failure) {
    if (tries === 0) {
      throw failure;
    }
    await pause(SOON);
    return found(api, tries - 1);
  }
}

const homeOf = (libraries: Live<readonly LibraryRow[]>) =>
  libraries.get()?.find(({ kind }) => kind === "personal")?.library as string as
    | AccountDir
    | undefined;

type Who = Parameters<typeof open>[0];

export interface Frame {
  readonly place: Live<Place>;
  begin(): Promise<void>;
  signIn(): Promise<boolean | "refused">;
  open(account: AccountDir): Promise<void>;
  hasCopy(): Promise<boolean>;
  leaveAccount(): void;
}

export function frame(): Frame {
  let place: Place = { at: "starting" };
  let known: Settings | null = null;
  const changed = new Set<() => void>();
  const go = (next: Place) => {
    place = next;
    for (const each of changed) {
      each();
    }
  };
  const api = () => known?.api ?? "";
  const shut = (failure: unknown, isReplaced = false) =>
    go({ at: "shut", isReplaced, reason: String(failure) });
  const orShut = (work: Promise<void>): Promise<void> => work.catch((failure) => shut(failure));

  const rest = async (
    news: News | null,
    known?: Accounts,
    staying?: Live<number>,
  ): Promise<void> => {
    const { here, deleted } = known ?? (await found(api()));
    const said = news ?? (deleted ? { is: "deleted", lost: noLoss } : null);
    const outside: Outside = staying === undefined ? { news: said } : { news: said, staying };
    go(
      here.length > 0
        ? { at: "choose", ...outside, here }
        : { at: "sign in", ...outside, canStore: await canStore() },
    );
    void watchLeft(here).catch(console.error);
  };

  const watchLeft = async (here: readonly AccountDir[]): Promise<void> => {
    let shown = place;
    const gone = (await leaving()).filter((account) => !here.includes(account));
    for (let isLeft = gone.length > 0; isLeft; ) {
      await pause(PATIENCE);
      const still = await leaving();
      if (place !== shown || (shown.at !== "sign in" && shown.at !== "choose")) {
        return;
      }
      isLeft = gone.some((account) => still.includes(account));
      if (isLeft !== (shown.isLeft ?? false)) {
        shown = { ...shown, isLeft };
        go(shown);
      }
      if (isLeft) {
        await found(api());
      }
    }
  };

  const heed = (state: Live<StateAnswer>) => {
    const answer = state.get();
    const isOver = answer?.session === "none" || answer?.session === "deleted";
    if (!isOver || place.at !== "open" || place.state !== state) {
      return;
    }
    keep({});
    const { waiting, undecided, files, session, stored } = answer;
    const { client } = place;
    const home = homeOf(place.libraries);
    endPress();
    go({ at: "starting" });
    const end = async () => {
      const known = await found(api());
      const isBeside = !stored && home !== undefined && known.here.includes(home);
      const signedOut = isBeside ? "signed out beside a copy" : "signed out of the tab";
      await rest(
        session === "deleted"
          ? { is: "deleted", lost: { changes: waiting + undecided, files } }
          : { is: stored ? "signed out" : signedOut },
        known,
        client.staying(),
      );
    };
    void orShut(end());
  };

  const enter = async (who: Who): Promise<void> => {
    go({ at: "starting" });
    let client: Client;
    try {
      client = calmed(await open(who, api()));
    } catch (failure) {
      const { why } = Object(failure);
      if (why === "signing out" || why === "deleted by order") {
        keep({});
        await rest(why === "signing out" ? null : { is: "deleted", lost: noLoss });
      } else {
        shut(failure, why === "another build");
      }
      return;
    }
    const state = client.watch({ ask: "state" });
    const libraries = client.watch({ ask: "libraries" });
    const keepAccount = () => {
      const account = homeOf(libraries);
      if (account !== undefined && state.get()?.stored) {
        keep({ account });
      }
    };
    libraries.subscribe(keepAccount);
    state.subscribe(() => heed(state));
    while (state.get() === undefined) {
      const why = client.ended();
      if (why !== null) {
        client.close();
        shut(why, why === "another build");
        return;
      }
      await pause(SOON);
    }
    keepAccount();
    go({ at: "open", client, state, libraries });
    heed(state);
  };

  const begin = async (): Promise<void> => {
    go({ at: "starting" });
    const given = await settings();
    if (typeof given === "string") {
      go({ at: "not set up", why: given });
      return;
    }
    known = given;
    const login = await fromLogin(api());
    if (login !== null && login.tokens !== null) {
      const { tokens } = login;
      await enter({ tokens: { ...tokens, remember: tokens.remember && (await canStore()) } });
      return;
    }
    const all = await found(api());
    const { account, isChoosing } = kept();
    const next = all.here.find((one) => all.here.length === 1 || one === account);
    if (next === undefined || login !== null || all.deleted || isChoosing) {
      await rest(login === null ? null : { is: login.why }, all);
      return;
    }
    await enter({ account: next });
  };

  return {
    place: {
      get: () => place,
      subscribe: (each) => {
        changed.add(each);
        return () => changed.delete(each);
      },
    },
    begin: () => orShut(begin()),
    signIn: async () => {
      const isReached = await answers(api());
      if (isReached) {
        try {
          await toLogin(api());
        } catch (failure) {
          console.error(failure);
          if (place.at !== "open") {
            shut(failure);
          }
          return "refused";
        }
      } else if (place.at !== "open") {
        await orShut(rest({ is: "not reached" }));
      }
      return isReached;
    },
    open: (account) => {
      keep({ account });
      return orShut(enter({ account }));
    },
    hasCopy: async () => {
      const home = place.at === "open" ? homeOf(place.libraries) : undefined;
      try {
        return home !== undefined && (await hasCopy(home));
      } catch (failure) {
        console.error(failure);
        return false;
      }
    },
    // The browser asks the user first when a save has no answer yet.
    leaveAccount: () => {
      keep({ isChoosing: true });
      location.reload();
    },
  };
}
