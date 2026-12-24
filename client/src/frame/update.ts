import type { Live } from "../host/tab.ts";
import type { Looks, Order, Word } from "../sw/words.ts";
import type { Stage } from "./notices.ts";

const AGAIN = 3_600_000;
const FREE_AGAIN = 250;

// The browser asks these listeners before a tab closes. A tab in which one objects is not free to load again.
export const isFree = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

export interface Updates {
  readonly stage: Live<Stage>;
  start(): () => void;
  store(): Promise<void>;
  look(): Promise<void>;
  take(): void;
}

export function updates(build: string, mayReload: () => boolean): Updates {
  const workers = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  let registration: ServiceWorkerRegistration | undefined;
  let isKept = false;
  let stage: Stage = "none";
  const changed = new Set<() => void>();
  const go = (next: Stage) => {
    if (next !== stage) {
      stage = next;
      for (const each of changed) {
        each();
      }
    }
  };
  const foundNothing = () => {
    if (stage === "looking") {
      go("none");
    }
  };
  const isHidden = () => document.visibilityState !== "visible";
  const order = (what: Order) => registration?.waiting?.postMessage(what);
  const offer = () => {
    if (registration?.waiting && registration.active) {
      go(stage === "taking" ? stage : "ready");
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
  const hold = (found: ServiceWorkerRegistration | undefined) => {
    if (found === undefined || found === registration) {
      return;
    }
    registration = found;
    const follow = () => {
      const { installing } = found;
      installing?.addEventListener("statechange", () => {
        if (installing.state === "installed") {
          offer();
        } else if (installing.state === "redundant") {
          foundNothing();
        }
      });
    };
    found.addEventListener("updatefound", follow);
    follow();
    offer();
  };
  const hear = ({ data: word, ports }: MessageEvent<Word>) => {
    if (word.is === "who looks") {
      const looks: Looks = { visible: !isHidden() };
      ports[0]?.postMessage(looks);
    } else if (word.build === build) {
      go("none");
    } else if (word.isFirst) {
      go("ready");
    } else {
      leave();
    }
  };
  // A browser drops a registration whose first worker did not install, and register() brings it back.
  const registered = () =>
    isKept ? workers?.register("/sw.js", { updateViaCache: "none" }) : workers?.getRegistration();
  const look = async () => {
    if (stage !== "none") {
      return;
    }
    go("looking");
    const found = await registered()?.catch(() => undefined);
    hold(found);
    if (found?.active) {
      await found.update().catch(() => {});
    }
    if (!found?.installing && !found?.waiting) {
      foundNothing();
    }
    offer();
  };

  return {
    stage: {
      get: () => stage,
      subscribe: (each) => {
        changed.add(each);
        return () => changed.delete(each);
      },
    },
    start: () => {
      workers?.addEventListener("message", hear);
      workers?.startMessages();
      void workers?.getRegistration().then(hold);
      document.addEventListener("visibilitychange", offer);
      window.addEventListener("online", look);
      const looking = setInterval(look, AGAIN);
      return () => {
        workers?.removeEventListener("message", hear);
        document.removeEventListener("visibilitychange", offer);
        window.removeEventListener("online", look);
        clearInterval(looking);
      };
    },
    store: async () => {
      isKept = true;
      hold(await registered());
    },
    look,
    take: () => {
      if (registration?.waiting) {
        go("taking");
        order("take");
      } else {
        location.reload();
      }
    },
  };
}
