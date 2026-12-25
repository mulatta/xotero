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
import { nothing, type Parting } from "./parting.ts";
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
  { db, isDone, tell }: Store,
  { place, account, isStored, stop, quit, room, sessions, others, post, storing, stopBeat }: Around,
) {
  const { noteFull, complain } = room;

  const ended = Promise.withResolvers<"released" | Going>();
  let leaving: Going | null = null;
  let released = false;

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
  const lossesOfAll = async (): Promise<Parting | undefined> => {
    const theirs = await others.ask();
    return isDone() ? undefined : { ...own(), others: theirs };
  };
  const signOut = async ({ others: theirs, ...mine }: Parting): Promise<Parting | undefined> => {
    const left = await others.ask();
    if (isDone()) {
      return undefined;
    }
    const held = own();
    const isNew = Object.entries(left).some(([tab, its]) => hasMore(its, theirs[tab] ?? nothing));
    if (isNew || hasMore(held, mine)) {
      return { ...held, others: left };
    }
    await mark("signing out");
    if (isDone()) {
      return undefined;
    }
    const now = leaves(mine);
    if (now !== null) {
      await mark(null);
      return { ...now, others: left };
    }
    others.leave(theirs);
    void depart("signing out");
    return undefined;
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
    ended: ended.promise,
    resume,
    release,
    expel,
    lossesOfAll,
    signOut,
    losses: () => (isDone() ? nothing : own()),
    leave: (accepted: Losses) => {
      if (!isDone() && leaves(accepted) === null) {
        void depart("signing out");
      }
    },
  };
}
