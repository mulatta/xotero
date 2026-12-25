import type { Asked, Contents, FromDesk, ToDesk, WorkName, Works } from "./desk.ts";
import { type WhyNot, whyNotLoaded } from "./late.ts";
import type { Linked, Live } from "./tab.ts";
import "./trusted.ts";

export type {
  Contents,
  Drawing,
  Goal,
  Heading,
  Link,
  Shape,
  Turn,
  Words,
} from "./desk.ts";

export type BookSource =
  | { readonly file: Blob }
  | { readonly size: number; readonly link: () => Promise<Linked> };

type NoLink = Extract<Linked, { url: null }>["why"];
export type Why =
  | "slow"
  | "heavy"
  | "broken"
  | "locked"
  | "closed"
  | Exclude<WhyNot, "failed">
  | NoLink;

export class NoAnswer extends Error {
  override name = "NoAnswer";
  readonly why: Why;

  constructor(why: Why, text: string = why) {
    super(text);
    this.why = why;
  }
}

interface BookState {
  readonly stuck: boolean;
  readonly lost: NoLink | null;
}

interface Opening {
  readonly password?: string | undefined;
  readonly signal?: AbortSignal;
  readonly onStuck?: (isStuck: boolean) => void;
}

export interface Order {
  readonly rank: number;
  readonly signal?: AbortSignal;
  readonly patience?: number;
}

type PageWork = Exclude<WorkName, "open">;

export interface Book {
  readonly contents: Contents;
  readonly state: Live<BookState>;
  ask<W extends PageWork>(
    what: W,
    given: Works[W]["given"],
    order: Order,
  ): Promise<Works[W]["answer"]>;
  take(file: Blob): void;
  close(): void;
}

interface Entry {
  readonly asked: Asked;
  readonly rank: number;
  readonly patience: number;
  readonly settle: (answer: Works[WorkName]["answer"]) => void;
  readonly fail: (failure: NoAnswer) => void;
}

export const PATIENCE = 20_000;
const AGAIN = 3_000;

const drop = (answer: Works[WorkName]["answer"]) => {
  if (typeof ImageBitmap !== "undefined" && answer instanceof ImageBitmap) {
    answer.close();
  }
};

export async function openBook(
  given: BookSource,
  { password, signal, onStuck }: Opening = {},
): Promise<Book> {
  let source = given;
  let queue: Entry[] = [];
  let running: Entry | null = null;
  let worker: Worker | null = null;
  let isClosed = signal?.aborted === true;
  let isFetching = false;
  let count = 0;
  let state: BookState = { stuck: false, lost: null };
  let [hasAddress, isSilent, isRestarting] = [true, false, false];
  const changed = new Set<() => void>();

  const tell = (lost: BookState["lost"]) => {
    state = { stuck: !hasAddress || isSilent, lost };
    onStuck?.(state.stuck);
    for (const each of changed) {
      each();
    }
  };

  let left = 0;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = () => {
    clearTimeout(timer);
    left -= performance.now() - since;
  };
  const resume = () => {
    since = performance.now();
    timer = setTimeout(() => crash("slow"), Math.max(0, left));
  };

  const post = (message: ToDesk) => worker?.postMessage(message);
  const run = (entry: Entry) => {
    running = entry;
    left = entry.patience;
    post(entry.asked);
    if (!isFetching) {
      resume();
    }
  };
  const next = () => {
    clearTimeout(timer);
    running = null;
    const [first] = queue.toSorted((one, other) => one.rank - other.rank);
    if (first !== undefined && !isClosed) {
      queue = queue.filter((entry) => entry !== first);
      run(first);
    }
  };
  const crash = (why: Why, cause = "") => {
    worker?.terminate();
    worker = null;
    clearTimeout(timer);
    const failed = running;
    running = null;
    console.warn(`The PDF worker ended at ${failed?.asked.do}: ${why}${cause && `, ${cause}`}`);
    failed?.fail(new NoAnswer(why));
    if (failed?.asked.do !== "open" && !isClosed) {
      restart();
    }
  };
  const restart = () => {
    const from = source;
    const isWanted = () => source === from && !isClosed;
    isRestarting = true;
    begin().catch((failure) => {
      if (!isWanted()) {
        return;
      }
      if (failure.why === "not reached") {
        hasAddress = false;
        tell(null);
        setTimeout(() => isWanted() && restart(), AGAIN);
        return;
      }
      isRestarting = false;
      for (const entry of queue) {
        entry.fail(failure);
      }
      queue = [];
    });
  };
  const take = (file: Blob) => {
    if (isClosed) {
      return;
    }
    source = { file };
    worker?.terminate();
    worker = null;
    clearTimeout(timer);
    if (running !== null && running.asked.do !== "open") {
      queue.unshift(running);
    }
    running = null;
    restart();
  };

  const wantAddress = async (): Promise<void> => {
    const asker = worker;
    const found = "file" in source ? null : await source.link();
    if (asker !== worker || isClosed || found === null) {
      return;
    }
    hasAddress = found.url !== null || found.why !== "not reached";
    tell(found.url === null && found.why !== "not reached" ? found.why : null);
    if (found.url !== null) {
      post({ do: "renew", url: found.url });
    } else if (found.why === "not reached") {
      setTimeout(() => asker === worker && void wantAddress(), AGAIN);
    } else if (running?.asked.do === "open") {
      crash(found.why);
    }
  };
  const hear = (message: FromDesk) => {
    if (message.is === "fetching") {
      isFetching = message.now;
      if (running !== null) {
        (isFetching ? pause : resume)();
      }
    } else if (message.is === "stuck") {
      isSilent = message.now;
      tell(state.lost);
    } else if (message.is === "wants address") {
      void wantAddress();
    } else if (running === null || message.id !== running.asked.id) {
      return;
    } else if (message.is === "failure" && message.why === "heavy") {
      crash("heavy");
    } else {
      const { settle, fail } = running;
      next();
      if (message.is === "answer") {
        settle(message.answer);
      } else {
        fail(new NoAnswer(message.why, message.text));
      }
    }
  };

  const begin = async (): Promise<Contents> => {
    const from = source;
    const link = "file" in from ? null : await from.link();
    if (isClosed || source !== from) {
      throw new NoAnswer("closed");
    }
    if (link?.url === null) {
      if (link.why !== "not reached") {
        tell(link.why);
      }
      throw new NoAnswer(link.why);
    }
    [hasAddress, isSilent, isFetching] = [true, false, false];
    tell(null);
    const started = new Worker(new URL("./pdf.ts", import.meta.url), { type: "module" });
    worker = started;
    let hasSpoken = false;
    started.onmessage = ({ data }: MessageEvent<unknown>) => {
      // The worker says when it is ready, and PDF.js greets whoever started it.
      if (started === worker && typeof data === "object" && data !== null && "is" in data) {
        hasSpoken = true;
        hear(data as FromDesk);
      }
    };
    started.onerror = (failure) => {
      failure.preventDefault();
      if (started !== worker) {
        return;
      }
      if (hasSpoken || failure.message) {
        crash("broken", failure.message);
        return;
      }
      void whyNotLoaded().then((why) => {
        if (started === worker) {
          crash(why === "failed" ? "broken" : why, "its script did not load");
        }
      });
    };
    started.onmessageerror = () => started === worker && crash("broken", "an unreadable answer");
    return new Promise((settle, fail) => {
      count += 1;
      run({
        asked: {
          do: "open",
          id: count,
          source: "file" in from ? from : { size: from.size, url: link?.url ?? "" },
          ...(password === undefined ? {} : { password }),
        },
        rank: 0,
        patience: PATIENCE,
        settle: settle as Entry["settle"],
        fail,
      });
    });
  };

  const close = () => {
    isClosed = true;
    clearTimeout(timer);
    worker?.terminate();
    worker = null;
    for (const entry of [...queue, ...(running === null ? [] : [running])]) {
      entry.fail(new NoAnswer("closed"));
    }
    queue = [];
    running = null;
  };

  let contents: Contents;
  signal?.addEventListener("abort", close);
  try {
    contents = await begin();
  } catch (failure) {
    close();
    throw failure;
  } finally {
    signal?.removeEventListener("abort", close);
  }

  return {
    contents,
    state: {
      get: () => state,
      subscribe: (each) => {
        changed.add(each);
        return () => changed.delete(each);
      },
    },
    ask: (what, given, { rank, signal, patience = PATIENCE }) =>
      new Promise((resolve, reject) => {
        const gone = () => new NoAnswer("closed");
        if (isClosed || signal?.aborted) {
          reject(gone());
          return;
        }
        count += 1;
        const entry: Entry = {
          asked: { do: what, id: count, ...given } as unknown as Asked,
          rank,
          patience,
          settle: (answer) => {
            if (signal?.aborted) {
              drop(answer);
            } else {
              resolve(answer as never);
            }
          },
          fail: reject,
        };
        signal?.addEventListener("abort", () => {
          queue = queue.filter((other) => other !== entry);
          reject(gone());
        });
        queue.push(entry);
        if (worker === null && !isRestarting) {
          restart();
        } else if (running === null && worker !== null) {
          next();
        }
      }),
    take,
    close,
  };
}
