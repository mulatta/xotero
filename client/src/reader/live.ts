import { useMemo, useSyncExternalStore } from "react";
import type { Answer, Question } from "../core/read.ts";
import type { Client, Live } from "../host/tab.ts";

export const useLive = <T>({ subscribe, get }: Live<T>) =>
  useSyncExternalStore(subscribe, get, get);

export function useWatch<Q extends Question>(client: Client, question: Q): Answer<Q> | undefined {
  const key = JSON.stringify(question);
  const live = useMemo(() => client.watch(JSON.parse(key) as Q), [client, key]);
  return useLive(live);
}
