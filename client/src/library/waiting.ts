import { useEffect, useRef, useState } from "react";
import type { Trouble } from "../host/tab.ts";
import { useAnswer } from "../ui/live.ts";
import { useDesk } from "./desk.ts";
import { blockedBy } from "./trouble.ts";

export function useStay(holds: boolean): void {
  useEffect(() => {
    if (!holds) {
      return;
    }
    const stay = (event: Event) => event.preventDefault();
    window.addEventListener("beforeunload", stay);
    return () => window.removeEventListener("beforeunload", stay);
  }, [holds]);
}

export function useIsOpen() {
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  return isOpen;
}

export function useTrouble() {
  const { client } = useDesk();
  const blocked = blockedBy(useAnswer(client, { ask: "state" }));
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [isEarly, setIsEarly] = useState(false);
  useEffect(() => {
    if (trouble?.why !== "busy") {
      return;
    }
    setIsEarly(true);
    const timer = setTimeout(() => setIsEarly(false), trouble.seconds * 1_000);
    return () => {
      clearTimeout(timer);
      setIsEarly(false);
    };
  }, [trouble]);
  return { trouble: blocked ?? trouble, canAsk: blocked === null && !isEarly, setTrouble };
}
