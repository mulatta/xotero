import type { Client, Live } from "../host/tab.ts";
import type { Looks, Order, Word } from "../sw/words.ts";
import type { Stage } from "./notices.ts";

const AGAIN = 3_600_000;
const SOON = 2_000;
const FREE_AGAIN = 250;
const LATE = 10_000;
// The gate allows a first load 3 minutes.
const WITHOUT_LIST = 180_000;

// The browser asks these listeners before a tab closes. A tab in which one objects is not free to load again.
export const isFree = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

export interface Updates {
  readonly stage: Live<Stage>;
  readonly hasFiles: Live<boolean>;
  start(): () => void;
  store(): Promise<void>;
  look(isAsked?: boolean): Promise<void>;
  take(): void;
}

export function storeAfterList(
  updates: Pick<Updates, "store">,
  isOver: boolean,
  ended: Client["ended"],
): () => void {
  if (isOver) {
    void updates.store();
    return () => {};
  }
  const late = setTimeout(() => void updates.store(), WITHOUT_LIST);
  return () => {
    clearTimeout(late);
    if (ended() === "another copy") {
      void updates.store();
    }
  };
}

export function updates(build: string, mayReload: () => boolean): Updates {
  const workers = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  let registration: ServiceWorkerRegistration | undefined;
  let isKept = false;
  let pause = SOON;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let waits: ReturnType<typeof setTimeout>[] = [];
  let stage: Stage = "none";
  let hasFiles: boolean | undefined;
  const changed = new Set<() => void>();
  const tell = () => {
    for (const each of changed) {
      each();
    }
  };
  const subscribe = (each: () => void) => {
    changed.add(each);
    return () => changed.delete(each);
  };
  const go = (next: Stage) => {
    if (next !== stage) {
      stage = next;
      tell();
    }
  };
  const lookForFiles = () => {
    const now = registration?.active != null;
    if (now !== hasFiles) {
      hasFiles = now;
      tell();
    }
  };
  const foundNothing = () => {
    if (stage === "looking") {
      go("none");
    }
  };
  const isHidden = () => document.visibilityState !== "visible";
  const order = (what: Order) => registration?.waiting?.postMessage(what);
  // Chromium before 161 forgets the new worker when a request reaches the old one while it stops. The start of any worker reminds it.
  const remind = () => new Worker(new URL("./reminder.ts", import.meta.url), { type: "module" });
  const endWaits = () => {
    for (const each of waits) {
      clearTimeout(each);
    }
  };
  const offer = () => {
    if (registration?.waiting && registration.active) {
      go(stage === "taking" || stage === "late" ? stage : "ready");
      if (isHidden()) {
        order("take if nobody looks");
      }
    }
  };
  const leave = () => {
    if (!mayReload()) {
      go("ready");
    } else if (isFree()) {
      location.reload();
    } else {
      go("taking");
      setTimeout(leave, FREE_AGAIN);
    }
  };
  // A browser drops a registration whose first worker did not install, and register() brings it back.
  const failed = () => {
    if (retry === undefined) {
      retry = setTimeout(lookAgain, pause);
      pause = Math.min(2 * pause, AGAIN);
    }
  };
  const hold = (found: ServiceWorkerRegistration | undefined) => {
    if (found === undefined || found === registration) {
      return;
    }
    registration = found;
    const follow = () => {
      const { installing } = found;
      let isInstalled = false;
      installing?.addEventListener("statechange", () => {
        lookForFiles();
        if (installing.state === "installed") {
          isInstalled = true;
          offer();
        } else if (installing.state === "redundant") {
          foundNothing();
          if (!isInstalled) {
            console.warn(
              "A new service worker did not install. The browser will ask for it again.",
            );
          }
          if (!found.active) {
            failed();
          }
        }
      });
    };
    found.addEventListener("updatefound", follow);
    follow();
    lookForFiles();
    offer();
  };
  const hear = ({ data: word, ports }: MessageEvent<Word>) => {
    if (word.is === "active") {
      endWaits();
    }
    if (word.is === "who looks") {
      const looks: Looks = { visible: !isHidden() };
      ports[0]?.postMessage(looks);
    } else if (word.is === "not installed") {
      console.error(`The service worker did not install: ${word.why}`);
    } else if (word.build === build) {
      go("none");
    } else if (word.isFirst) {
      go("ready");
    } else {
      leave();
    }
  };
  const registered = async () => {
    clearTimeout(retry);
    retry = undefined;
    try {
      const found = isKept
        ? await workers?.register("/sw.js", { updateViaCache: "none" })
        : await workers?.getRegistration();
      hold(found);
      if (found && !found.installing && !found.waiting && !found.active) {
        failed();
      }
      return found;
    } catch (failure) {
      console.error(failure);
      failed();
      return undefined;
    }
  };
  const look = async (isAsked = false) => {
    isKept ||= isAsked;
    if (stage !== "none") {
      return;
    }
    go("looking");
    const found = await registered();
    if (found?.active) {
      await found.update().catch(console.warn);
    }
    if (!found?.installing && !found?.waiting) {
      foundNothing();
    }
    offer();
  };
  const lookAgain = () => void look();

  return {
    stage: { get: () => stage, subscribe },
    hasFiles: { get: () => hasFiles, subscribe },
    start: () => {
      workers?.addEventListener("message", hear);
      workers?.startMessages();
      void Promise.resolve(workers?.getRegistration()).then((found) => {
        hold(found);
        lookForFiles();
      });
      document.addEventListener("visibilitychange", offer);
      window.addEventListener("online", lookAgain);
      const looking = setInterval(lookAgain, AGAIN);
      return () => {
        workers?.removeEventListener("message", hear);
        document.removeEventListener("visibilitychange", offer);
        window.removeEventListener("online", lookAgain);
        clearInterval(looking);
        clearTimeout(retry);
        endWaits();
      };
    },
    store: async () => {
      isKept = true;
      await registered();
    },
    look,
    take: () => {
      if (registration?.waiting) {
        go("taking");
        endWaits();
        waits = [setInterval(remind, SOON), setTimeout(() => go("late"), LATE)];
        order("take");
      } else {
        location.reload();
      }
    },
  };
}
