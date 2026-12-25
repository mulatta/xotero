import { useMemo, useSyncExternalStore } from "react";
import type { Answer, Question } from "../core/read.ts";
import type { Client, Live } from "../host/tab.ts";
import { calm } from "./press.ts";

export function useLive<T>(live: Live<T>): T | undefined {
  const { subscribe, get } = useMemo(() => calm(live), [live]);
  return useSyncExternalStore(subscribe, get, get);
}

export function useAnswer<Q extends Question>(client: Client, question: Q): Answer<Q> | undefined {
  const key = JSON.stringify(question);
  const live = useMemo(() => client.watch<Q>(JSON.parse(key)), [client, key]);
  return useLive(live);
}
