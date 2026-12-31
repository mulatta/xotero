import { sweep } from "../core/copy.ts";
import { fresh, type Lane, lanes, learn, type Memory, next, type Signal } from "../core/sync.ts";
import type { DeviceMs, Moment, SteadyMs } from "../core/time.ts";
import type { Store } from "./owner.ts";
import { type Line, send } from "./send.ts";
import type { Sessions } from "./session.ts";

const SLICE = 100;
export const RETRY = 60_000;
const LISTED = 5_000;
const LONGEST = 2_147_483_647;

const moment = (): Moment => ({
  device: Date.now() as DeviceMs,
  steady: performance.now() as SteadyMs,
  chance: Math.random(),
  random: crypto.getRandomValues(new Uint8Array(10)),
});

interface Track {
  readonly lane: Lane;
  memory: Memory;
  busy: boolean;
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface Around {
  readonly line: Line;
  readonly sessions: Sessions;
  complain(failure: unknown): void;
  expel(): Promise<void>;
  listed(): void;
}

export type Sync = ReturnType<typeof openSync>;

export function openSync(
  { db, isDone, tell, kept }: Store,
  { line, sessions, complain, expel, listed }: Around,
) {
  const tracks = new Map<string, Track>();
  let waking: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    waking ??= setTimeout(runAll, 0);
  };
  const runAll = () => {
    waking = undefined;
    if (isDone() || sessions.isTooOld) {
      return;
    }
    let due: Lane[];
    try {
      if (!sessions.maySend()) {
        return;
      }
      due = lanes(db);
    } catch (failure) {
      complain(failure);
      setTimeout(wake, RETRY);
      return;
    }
    for (const lane of due) {
      const key = "library" in lane ? `${lane.of} ${lane.library}` : lane.of;
      const track = tracks.get(key) ?? { lane, memory: fresh, busy: false, again: false };
      tracks.set(key, track);
      if (!track.busy) {
        void run(track);
      }
    }
    sweepAll();
  };
  let waitForGroups: (() => void)[] = [];
  const newGroups = () =>
    new Promise<void>((resolve) => {
      waitForGroups.push(resolve);
      setTimeout(resolve, LISTED);
    });
  const run = async (track: Track) => {
    const wakeAfter = (wait: number) => {
      track.timer = setTimeout(runAll, Math.min(wait, LONGEST));
    };
    clearTimeout(track.timer);
    track.busy = true;
    try {
      const step = next(db, track.lane, track.memory, moment());
      tell(step.notice);
      const sent = send(step, line);
      if (!(sent instanceof Promise)) {
        track.busy = false;
        if (sent.wait !== null) {
          wakeAfter(sent.wait);
        }
        return;
      }
      const waiting = track.lane.of === "groups" ? waitForGroups.splice(0) : [];
      const exchange = await sent;
      if (isDone()) {
        return;
      }
      const learnt = learn(db, exchange, track.memory, moment());
      if (exchange.reply.kind === "answer") {
        waiting.forEach((goOn) => goOn());
        if (track.lane.of === "libraries") {
          listed();
        }
      } else {
        waitForGroups.push(...waiting);
      }
      const { memory, signal } = learnt.value;
      track.memory = track.again ? fresh : memory;
      track.again = false;
      track.busy = false;
      heed(signal);
      kept(learnt);
    } catch (failure) {
      track.busy = false;
      if (isDone()) {
        return;
      }
      complain(failure);
      wakeAfter(RETRY);
    }
  };
  const heed = (signal: Signal | null) => {
    if (signal === "refresh") {
      sessions.refresh();
    } else if (signal === "erase") {
      void expel().catch(complain);
    } else if (signal === "too old") {
      sessions.stopTooOld();
    } else if (signal === "ask libraries") {
      askLibraries();
    }
  };
  const askLibraries = () => {
    const track = tracks.get("libraries");
    if (track?.busy) {
      track.again = true;
    } else if (track !== undefined) {
      track.memory = fresh;
    }
  };
  const askAgain = () => {
    for (const track of tracks.values()) {
      track.memory = { ...track.memory, until: 0 as SteadyMs };
    }
    askLibraries();
  };

  let slice = SLICE;
  let sweeping = false;
  const sweepAll = (rest = 0) => {
    if (sweeping) {
      return;
    }
    sweeping = true;
    setTimeout(() => {
      sweeping = false;
      if (isDone()) {
        return;
      }
      try {
        const from = performance.now();
        const { value: isMore, notice } = db.change((tx) => sweep(tx, slice));
        const took = performance.now() - from;
        if (took > 100) {
          slice = Math.max(1, Math.floor(slice / 2));
        }
        tell(notice);
        if (isMore) {
          sweepAll(took);
        }
      } catch (failure) {
        complain(failure);
      }
    }, rest);
  };

  return { wake, newGroups, askLibraries, askAgain };
}
