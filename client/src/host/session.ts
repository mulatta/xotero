import { call, type Result } from "../api/call.ts";
import type { Calls, RefreshToken, RouteName, Tokens } from "../api/generated.ts";
import {
  after401,
  earlier,
  keepSession,
  noOrder,
  type Session,
  session,
  takePlace,
  unheard,
} from "../core/session.ts";
import type { DeviceMs } from "../core/time.ts";
import type { AccountDir } from "./disk.ts";
import type { Asks, Store } from "./owner.ts";
import type { Room } from "./room.ts";

const AGAIN = 5_000;
export const RETRY = 60_000;
const LOGOUT = 5_000;
const ORDER = 3_600_000;
const SOON = 30_000;
const none: Session = { state: "none" };

const waitAfter = (misses: number) => Math.min(1_000 * 2 ** misses, RETRY) * (1 + Math.random());

const soon = (stop: AbortSignal) => AbortSignal.any([stop, AbortSignal.timeout(SOON)]);

const sessionOf = (tokens: Tokens, at: number) =>
  ({
    state: "live",
    access: tokens.accessToken,
    refresh: tokens.refreshToken,
    until: (at + tokens.accessTokenExpiresIn * 1000) as DeviceMs,
  }) satisfies Session;

export async function accountOf(
  origin: string,
  { accessToken }: Tokens,
  stop: AbortSignal,
): Promise<AccountDir> {
  const result = await call({ origin, token: accessToken }, "libraries", {}, soon(stop));
  if (!result.ok) {
    throw new Error("the server did not list the libraries", { cause: result.failure });
  }
  const home = result.answer.libraries.find(({ kind }) => kind === "personal");
  if (home === undefined) {
    throw new Error("the account has no library of its own");
  }
  return home.id as string as AccountDir;
}

interface Around {
  readonly origin: string;
  readonly account: AccountDir;
  readonly stop: AbortSignal;
  readonly quit: AbortSignal;
  readonly room: Room;
  expel(): Promise<void>;
}

export type Sessions = ReturnType<typeof openSessions>;

export function openSessions(
  { db, isDone, tellState, kept }: Store,
  { origin, account, stop, quit, room, expel }: Around,
) {
  const { noteFull, complain } = room;

  let tooOld = false;
  const stopTooOld = () => {
    tooOld = true;
    tellState();
  };
  const live = () => {
    const held = db.look(session);
    return held.state === "live" ? held : null;
  };
  const access = () => (isDone() ? null : (live()?.access ?? null));
  const maySend = () => {
    const held = live();
    return held !== null && held.refresh !== refreshing && db.look(unheard).length === 0;
  };
  const keep = (now: Session) => kept(db.change((tx) => keepSession(tx, now)));

  let refreshing: RefreshToken | null = null;
  let hurry = () => {};
  const pause = (wait: number) =>
    new Promise<void>((resolve) => {
      hurry = resolve;
      setTimeout(resolve, wait);
    });
  let refreshed: Promise<void> | null = null;
  const refresh = () => {
    const token = live()?.refresh ?? null;
    if (token !== null && token !== refreshing) {
      refreshing = token;
      refreshed = renew(token);
    }
  };
  const renew = async (token: RefreshToken) => {
    const isCurrent = () => !quit.aborted && !tooOld && live()?.refresh === token;
    const body = { refreshToken: token };
    let result: Result<Tokens> | null = null;
    for (let misses = 0; !isDone(); misses += 1) {
      try {
        if (!isCurrent()) {
          break;
        }
        result ??= await call({ origin, token: null }, "refresh", { body }, soon(quit));
        if (!isCurrent()) {
          break;
        }
        const refusal = !result.ok && result.failure.kind === "refused" ? result.failure : null;
        if (result.ok) {
          keep(sessionOf(result.answer, Date.now()));
        } else if (refusal?.status === 401 && after401(refusal.problem, none) === "erase") {
          await expel();
        } else if (refusal?.status === 401 || refusal?.status === 409) {
          keep({ state: "ended", refresh: token });
        } else if (refusal?.status === 426) {
          stopTooOld();
        } else {
          result = null;
          await pause(waitAfter(misses));
        }
      } catch (failure) {
        complain(failure);
        await pause(AGAIN);
      }
    }
    if (refreshing === token) {
      refreshing = null;
      refreshed = null;
    }
  };
  const signed = async <R extends RouteName>(
    route: R,
    request: Calls[R]["request"],
    signalOf = () => soon(stop),
  ): Promise<Result<Calls[R]["answer"]>> => {
    const ask = async () => {
      const result = await call({ origin, token: access() }, route, request, signalOf());
      const failure = result.ok ? null : result.failure;
      if (failure?.kind === "refused" && failure.status === 426 && !isDone()) {
        stopTooOld();
      }
      return result;
    };
    const result = await ask();
    if (!result.ok && result.failure.kind === "refused" && result.failure.status === 401) {
      refresh();
      await Promise.race([refreshed, new Promise((resolve) => setTimeout(resolve, SOON))]);
      return ask();
    }
    return result;
  };

  let askingAgain: ReturnType<typeof setTimeout> | undefined;
  let hearing: Promise<void> | null = null;
  let silent = 0;
  const hearOrder = (): Promise<void> => {
    hearing ??= askForOrders()
      .catch((failure) => {
        complain(failure);
        return false;
      })
      .then((isAnswered) => {
        hearing = null;
        if (!isDone()) {
          silent = isAnswered ? 0 : silent + 1;
          clearTimeout(askingAgain);
          askingAgain = setTimeout(hearOrder, isAnswered ? ORDER : waitAfter(silent));
        }
      });
    return hearing;
  };
  const askForOrders = async (): Promise<boolean> => {
    if (tooOld) {
      return true;
    }
    const held = db.look(session);
    const answers = await Promise.all([
      held.state !== "ended" || askForOrder(held.refresh, false),
      ...db.look(earlier).map(({ refresh }) => askForOrder(refresh, true)),
    ]);
    return answers.every((isAnswered) => isAnswered);
  };
  const askForOrder = async (refreshToken: RefreshToken, isEarlier: boolean): Promise<boolean> => {
    const [server, request] = [{ origin, token: null }, { body: { refreshToken } }];
    const signal = soon(quit);
    const logout = isEarlier ? await call(server, "logout", request, signal) : null;
    const result =
      logout === null || logout.ok ? await call(server, "refresh", request, signal) : logout;
    if (isDone()) {
      return true;
    }
    const refusal = !result.ok && result.failure.kind === "refused" ? result.failure : null;
    if (refusal?.status === 426) {
      stopTooOld();
      return true;
    }
    if (refusal?.status === 401 || refusal?.status === 409) {
      if (after401(refusal.problem, none) === "erase") {
        await expel();
      } else if (isEarlier) {
        kept(db.change((tx) => noOrder(tx, refreshToken)));
      }
      return true;
    }
    if (result.ok && !isEarlier) {
      keep(sessionOf(result.answer, Date.now()));
      return true;
    }
    return false;
  };

  let hasLogin = false;
  const loggedIn = async ({ tokens, at, isChecked }: Asks["login"]) => {
    const whose = isChecked
      ? account
      : await accountOf(origin, tokens, stop).catch((failure) => {
          if (isDone()) {
            return null;
          }
          throw failure;
        });
    if (isDone()) {
      return undefined;
    }
    if (whose !== account) {
      return "another account";
    }
    await hearing;
    if (isDone()) {
      return undefined;
    }
    const held = live();
    const given = sessionOf(tokens, at);
    try {
      if (held === null || held.until < given.until) {
        kept(db.change((tx) => takePlace(tx, given)));
      }
    } catch (failure) {
      if (noteFull(failure)) {
        hasLogin = true;
        return "disk full";
      }
      throw failure;
    }
    await hearOrder();
    if (isDone()) {
      return undefined;
    }
    hasLogin = true;
    return "done";
  };
  const endAll = async () => {
    const held = live();
    const open = [
      ...(held === null ? [] : [held.refresh]),
      ...db.look(unheard).map(({ refresh }) => refresh),
    ];
    const signal = AbortSignal.timeout(LOGOUT);
    await Promise.all(
      open.map((refreshToken) =>
        call({ origin, token: null }, "logout", { body: { refreshToken } }, signal),
      ),
    );
  };

  return {
    get isTooOld() {
      return tooOld;
    },
    get refreshed() {
      return refreshed;
    },
    get hasLogin() {
      return hasLogin;
    },
    live,
    access,
    maySend,
    stopTooOld,
    refresh,
    hurry: () => hurry(),
    signed,
    hearOrder,
    stopAsking: () => clearTimeout(askingAgain),
    loggedIn,
    endAll,
  };
}
