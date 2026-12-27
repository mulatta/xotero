import {
  type Going,
  going,
  hasMore,
  type Losses,
  leave,
  losses,
  session,
  unasked,
} from "../core/session.ts";
import { type AccountDir, erase, type Place } from "./disk.ts";
import type { Post, Setting, Store } from "./owner.ts";
import { hasNew, mayLeave, nothing, type Parting, type Texts, textsIn } from "./parting.ts";
import type { Room } from "./room.ts";
import type { Sessions } from "./session.ts";

const PARTING = 5_000;
const AGAIN = 5_000;

interface Around {
  readonly place: Place;
  readonly account: AccountDir;
  readonly isStored: boolean;
  readonly stop: AbortController;
  readonly quit: AbortController;
  readonly room: Room;
  readonly sessions: Sessions;
  readonly others: Setting["others"];
  readonly post: Post;
  storing(): Iterable<string>;
  stopBeat(): void;
}

export type Exit = ReturnType<typeof openExit>;

export function openExit(
  { db, isDone, tell, tellState }: Store,
  { place, account, isStored, stop, quit, room, sessions, others, post, storing, stopBeat }: Around,
) {
  const { noteFull, complain } = room;

  const ended = Promise.withResolvers<"released" | Going>();
  let leaving: Going | null = null;
  let released = false;
  let stayed = false;

  const release = () => {
    if (isDone()) {
      return;
    }
    stop.abort();
    sessions.hurry();
    const part = () => {
      if (leaving === null) {
        end();
        ended.resolve("released");
      }
    };
    if (sessions.refreshed === null && room.cleaning === null) {
      part();
    } else {
      const late = new Promise((resolve) => setTimeout(resolve, PARTING));
      void Promise.race([Promise.all([sessions.refreshed, room.cleaning]), late]).then(part);
    }
  };
  const end = () => {
    released = true;
    stop.abort();
    quit.abort();
    stopBeat();
    sessions.stopAsking();
    place.release();
  };
  const depart = async (how: Going) => {
    if (leaving !== null || released) {
      return;
    }
    leaving = how;
    tell(null);
    stop.abort();
    quit.abort();
    if (how === "signing out") {
      await sessions.endAll().catch(complain);
    }
    end();
    try {
      if (isStored) {
        await erase(account);
      }
    } catch (failure) {
      console.error(failure);
      setTimeout(() => ended.resolve("released"), AGAIN);
      return;
    }
    post({ is: "gone", life: db.life, why: how });
    ended.resolve(how);
  };
  const leaves = (accepted: Losses | "all"): Losses | null => {
    try {
      const { value } = db.change((tx) => leave(tx, accepted, storing()));
      return value === "leaving" ? null : value;
    } catch (failure) {
      if (!noteFull(failure)) {
        throw failure;
      }
      return accepted === "all" ? null : db.look((look) => unasked(look, accepted, storing()));
    }
  };
  const mark = (how: Going | null) => place.mark(how).catch(complain);
  const expel = async () => {
    await mark("deleted by order");
    if (leaving === null && !released) {
      leaves("all");
      void depart("deleted by order");
    }
  };
  const own = () => db.look((look) => losses(look, storing()));
  const lossesOfAll = async (tab: string): Promise<Parting | undefined> => {
    const asked = await others.ask();
    asked.close();
    return isDone() ? undefined : { tab, ...own(), others: asked.others, texts: asked.texts() };
  };
  const signOut = async (
    { others: theirs, texts, edits, files }: Parting,
    tab: string,
    press: string,
  ): Promise<Parting | undefined> => {
    const mine = { edits, files };
    const asked = await others.ask();
    const now = (): Parting => ({ tab, ...own(), others: asked.others, texts: asked.texts() });
    const isMore = () =>
      hasMore(own(), mine) ||
      hasNew(asked.texts(), texts) ||
      Object.entries(asked.others).some(([one, its]) => hasMore(its, theirs[one] ?? nothing));
    try {
      if (!isDone()) {
        await mark("signing out");
      }
      if (isDone()) {
        return undefined;
      }
      if (others.isWithdrawn(press) || isMore() || leaves(mine) !== null) {
        await mark(null);
        return now();
      }
      asked.leave(press, theirs);
      void depart("signing out");
      return undefined;
    } finally {
      asked.close();
    }
  };
  const follow = async (press: string, accepted: Losses, texts: Texts): Promise<boolean> => {
    if (isDone()) {
      return false;
    }
    const asked = await others.pages();
    asked.close();
    if (isDone()) {
      return false;
    }
    const isFree = Object.entries(textsIn(asked)).every(
      ([tab, held]) => held !== null && mayLeave(held, texts[tab]),
    );
    if (isFree && leaves(accepted) === null) {
      others.end(press, texts);
      void depart("signing out");
      return false;
    }
    if (!stayed) {
      stayed = true;
      tellState();
    }
    return true;
  };
  const resume = () => {
    const isEmpty = db.look(session).state === "none";
    const orderLeft = db.look(going) ?? (isEmpty ? place.going : null);
    if (orderLeft !== null) {
      void depart(orderLeft);
    } else if (place.going !== null) {
      void mark(null);
    }
  };

  return {
    get leaving() {
      return leaving;
    },
    get released() {
      return released;
    },
    get stayed() {
      return stayed;
    },
    ended: ended.promise,
    resume,
    release,
    expel,
    lossesOfAll,
    signOut,
    losses: () => (isDone() ? nothing : own()),
    follow,
  };
}
