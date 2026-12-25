import type { Live } from "./tab.ts";

export type WhyNot = "not reached" | "another build" | "failed";
export type Part<T> =
  | { readonly at: "coming" }
  | { readonly at: "here"; readonly part: T }
  | { readonly at: "failed"; readonly why: WhyNot };

export interface Late<T> {
  readonly state: Live<Part<T>>;
  load(): Promise<void>;
}

const PATIENCE = 10_000;
const BUILD = /name="build" content="([^"]*)"/;

export const ownBuild = (): string =>
  document.querySelector<HTMLMetaElement>("meta[name=build]")?.content ?? "";

export async function whyNotLoaded(): Promise<WhyNot> {
  try {
    const signal = AbortSignal.timeout(PATIENCE);
    const answer = await fetch("/", { cache: "no-store", credentials: "omit", signal });
    const build = answer.ok ? BUILD.exec(await answer.text())?.[1] : undefined;
    if (build === undefined) {
      return "not reached";
    }
    return build === ownBuild() ? "failed" : "another build";
  } catch {
    return "not reached";
  }
}

export function late<T>(ask: () => Promise<T>): Late<T> {
  let state: Part<T> = { at: "coming" };
  let loading: Promise<void> | null = null;
  const changed = new Set<() => void>();
  const put = (next: Part<T>) => {
    state = next;
    for (const each of changed) {
      each();
    }
  };
  const load = async () => {
    if (state.at === "failed") {
      put({ at: "coming" });
    }
    try {
      put({ at: "here", part: await ask() });
    } catch (failure) {
      console.warn(failure);
      const why = await whyNotLoaded();
      loading = null;
      put({ at: "failed", why });
    }
  };
  return {
    state: {
      get: () => state,
      subscribe: (each) => {
        changed.add(each);
        return () => changed.delete(each);
      },
    },
    load: () => {
      loading ??= load();
      return loading;
    },
  };
}
